import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyFailure, shouldAutoRetry } from '../src/learning.js'
import { dashboardLive } from '../src/dashboard.js'
import { DEFAULT_SETTINGS, normalizeSettings } from '../src/config.js'

test('failure classification maps common failures to learned rules', () => {
  assert.equal(classifyFailure('Please solve the CAPTCHA').category, 'captcha_or_verification')
  assert.equal(classifyFailure('Security verification required').autoRule, 'pause_platform')
  assert.equal(classifyFailure('Session expired while opening the job').category, 'login_required')
  assert.equal(classifyFailure('The portal did not show an application form after repeated "Next" clicks.').category, 'portal_external_or_redirect')
  assert.equal(classifyFailure('Could not read the job description from the page.').category, 'page_structure')
  assert.equal(classifyFailure('Ollama error 500 for chosen model').category, 'llm_error')
  assert.equal(classifyFailure('page.goto: net::ERR_TIMED_OUT').category, 'timeout_or_network')
  assert.equal(classifyFailure('Please enter a valid phone number').category, 'form_validation')
  assert.equal(classifyFailure('something strange happened').category, 'other')
})

test('auto retry policy stops on pause categories, unsupported status and retry cap', () => {
  const captcha = { status: 'needs_attention', failureCategory: 'captcha_or_verification', error: 'CAPTCHA', retryCount: 0 }
  assert.equal(shouldAutoRetry(captcha), false)
  assert.equal(shouldAutoRetry({ ...captcha, retryRequested: true }), true)
  const form = { status: 'failed', failureCategory: 'form_validation', error: 'validation', retryCount: 1 }
  assert.equal(shouldAutoRetry(form), true)
  assert.equal(shouldAutoRetry({ ...form, retryCount: 2 }), false)
  assert.equal(shouldAutoRetry({ ...form, status: 'applied' }), false)
})

test('dashboard settings normalize daily scheduler fields', () => {
  const settings = normalizeSettings(
    { dailyEnabled: false, dailyTime: '7:5', dailyTarget: 999, autoRetryFailed: false },
    DEFAULT_SETTINGS
  )
  assert.equal(settings.dailyEnabled, false)
  assert.equal(settings.dailyTime, '09:00')
  assert.equal(settings.dailyTarget, 200)
  assert.equal(settings.autoRetryFailed, false)
  const good = normalizeSettings({ dailyTime: '08:30', dailyTarget: 50 }, DEFAULT_SETTINGS)
  assert.equal(good.dailyTime, '08:30')
  assert.equal(good.dailyTarget, 50)
  assert.deepEqual(good.locations, ['India', 'Dubai'])
  assert.equal(good.minSalaryLpa, 60)
  assert.equal(good.maxPostedAgeDays, 7)
})

test('daily scheduler targets 50 jobs per platform with max 30 per run', async () => {
  const counters = { linkedin: 0, naukri: 0, indeed: 0 }
  const calls = []
  let finished = null
  const store = {
    state: {
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        keywords: 'Generative AI Forward Deployed Engineer',
        location: 'India',
        locations: ['India', 'Dubai'],
        dailyTarget: 50,
        dailyEnabled: true,
        autoRetryFailed: true,
        platforms: { linkedin: true, naukri: true, indeed: true }
      }
    }
  }
  const runs = {
    current: null,
    async start(input) {
      calls.push(input)
      const platformId = Object.entries(input.platforms).find(([, enabled]) => enabled)?.[0]
      counters[platformId] += Number(input.maxJobs || 0)
      return { id: `run_${calls.length}` }
    },
    async stop() {
      return { stopped: false }
    }
  }
  const db = {
    ready: true,
    error: null,
    async getDailyProcessed(day, platform = null) {
      if (platform) return counters[platform] || 0
      return Object.values(counters).reduce((sum, value) => sum + value, 0)
    },
    async getDailyState() {
      return {
        processed: Object.values(counters).reduce((sum, value) => sum + value, 0),
        byPlatform: { ...counters },
        applied: 0,
        failed: 0,
        batchCount: 0,
        lastBatch: null
      }
    },
    async startBatch() {
      return 7
    },
    async finishBatch(id, result) {
      finished = { id, ...result }
    }
  }
  const { DailyScheduler } = await import('../src/scheduler.js')
  const scheduler = new DailyScheduler({ store, runs, db, broadcast: () => {}, log: () => {} })
  const result = await scheduler.trigger({ trigger: 'manual' })
  assert.equal(result.started, true)
  assert.equal(result.remaining, 150)
  assert.equal(result.totalTarget, 150)
  await scheduler.batchPromise
  assert.equal(calls.length, 6)
  assert.deepEqual(calls.map((call) => call.maxJobs), [30, 20, 30, 20, 30, 20])
  assert.deepEqual(calls.filter((call) => call.platforms.linkedin).length, 2)
  assert.deepEqual(calls.filter((call) => call.platforms.naukri).length, 2)
  assert.deepEqual(calls.filter((call) => call.platforms.indeed).length, 2)
  assert.equal(calls[0].syncSettings, false)
  assert.deepEqual(calls[0].locations, ['India', 'Dubai'])
  assert.equal(calls[0].minSalaryLpa, 60)
  assert.equal(calls[0].maxPostedAgeDays, 7)
  assert.deepEqual(counters, { linkedin: 50, naukri: 50, indeed: 50 })
  assert.equal(finished.status, 'completed')
  assert.equal(finished.processed, 150)
})

test('dashboard fragment uses htmx polling and escapes untrusted content', () => {
  const html = dashboardLive({
    day: '2026-12-23',
    processed: 5,
    dbReady: true,
    settings: { dailyEnabled: true, dailyTime: '09:00', dailyTarget: 50, autoRetryFailed: true },
    scheduler: { nextRun: 'Tomorrow 09:00 IST' },
    counts: { applied: 1, failed: 1, runs: 2, openFailures: 1 },
    appliedToday: [
      {
        id: 'app1',
        platform: 'linkedin',
        title: '<script>alert(1)</script>',
        company: 'Acme',
        url: 'javascript:alert(1)',
        status: 'applied',
        verified: true,
        mode: 'auto',
        screenshot: '/screenshots/x.png',
        submittedAt: '2026-12-23T10:00:00.000Z'
      }
    ],
    failedToday: [
      {
        id: 'job_1',
        platform: 'naukri',
        title: 'AI Lead',
        company: 'Beta',
        url: 'https://example.com/job',
        status: 'failed',
        error: 'validation <bad>',
        screenshot: '/screenshots/f.png',
        failureCategory: 'form_validation',
        failureSuggestion: 'retry',
        retryCount: 1,
        updatedAt: '2026-12-23T10:05:00.000Z'
      }
    ],
    runsToday: [],
    patterns: [],
    failureEvents: [],
    batches: []
  })
  assert.match(html, /id="dashboard-live"/)
  assert.match(html, /hx-get="\/dashboard\/live"/)
  assert.match(html, /hx-trigger="every 8s/)
  assert.match(html, /hx-post="\/dashboard\/retry\/job_1"/)
  assert.match(html, /Job URL/)
  assert.ok(html.includes('href="https://example.com/job"'))
  assert.ok(!html.includes('<script>alert(1)</script>'))
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(!html.includes('href="javascript:'))
})
