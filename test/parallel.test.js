import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

const root = new URL('../src/', import.meta.url)
const { RunManager } = await import(new URL('agent.js', root))
const { adapters } = await import(new URL('adapters/index.js', root))
const { DEFAULT_PROFILE, DEFAULT_SETTINGS, defaultState, normalizeRunConfig, normalizeSettings } = await import(new URL('config.js', root))

test('parallel agents and company skip list normalize safely', () => {
  const settings = normalizeSettings(
    { parallelAgents: 99, skipCompanies: 'Coforge, coforge\n Infosys ; ' },
    DEFAULT_SETTINGS
  )
  assert.equal(settings.parallelAgents, 10)
  assert.deepEqual(settings.skipCompanies, ['Coforge', 'Infosys'])
  assert.equal(normalizeSettings({ parallelAgents: 0 }, DEFAULT_SETTINGS).parallelAgents, 1)
  assert.deepEqual(normalizeSettings({ skipCompanies: '' }, DEFAULT_SETTINGS).skipCompanies, [])
  assert.equal(normalizeRunConfig({}, settings).parallelAgents, 10)
  assert.equal(normalizeRunConfig({ parallelAgents: 4 }, settings).parallelAgents, 4)
})

test('company skip list supports prefix patterns', () => {
  const state = defaultState()
  state.settings = normalizeSettings({ skipCompanies: ['Coforge', 'Intui*'] }, DEFAULT_SETTINGS)
  const runs = new RunManager({ store: { state }, browser: {}, broadcast: () => {} })
  assert.equal(runs.isSkippedCompany('Intuitive Surgical'), true)
  assert.equal(runs.isSkippedCompany('Intuit'), true)
  assert.equal(runs.isSkippedCompany('intui labs'), true)
  assert.equal(runs.isSkippedCompany('Coforge Limited'), true)
  assert.equal(runs.isSkippedCompany('Acme Intuitive'), false)
})

test('browser connection failure is reported as failure, not needs_login', async () => {
  const state = defaultState()
  state.profile = {
    ...structuredClone(DEFAULT_PROFILE),
    fullName: 'Asha Rao',
    email: 'asha@example.com',
    phone: '+91 9000000000',
    skills: 'Agentic AI'
  }
  const previousLogin = { platform: 'linkedin', loggedIn: true, reason: 'Session active', checkedAt: '2026-12-23T00:00:00.000Z' }
  state.settings.lastLogin = { linkedin: previousLogin }
  const store = {
    state,
    dataDir: '.',
    screenshotsDir: '.',
    resumesDir: '.',
    addLog(run, level, message) {
      const entry = { at: new Date().toISOString(), level, message }
      run.logs.push(entry)
      return entry
    },
    save() {},
    saveNow() {},
    flush() {}
  }
  const browser = {
    async checkPlatformLogin() {
      return { platform: 'linkedin', loggedIn: false, connectionError: true, reason: 'Timeout 15000ms exceeded', checkedAt: new Date().toISOString() }
    },
    status() {
      return { connected: false }
    }
  }
  const runs = new RunManager({ store, browser, broadcast: () => {} })
  const summary = await runs.start({
    platforms: { linkedin: true },
    maxJobs: 1,
    applyMode: 'auto',
    syncSettings: false
  })
  const deadline = Date.now() + 3000
  while (runs.current && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  const run = state.runs.find((item) => item.id === summary.id)
  assert.equal(run.status, 'failed')
  assert.match(run.error, /Browser connection failed for LinkedIn/)
  assert.equal(state.settings.lastLogin.linkedin, previousLogin)
})

test('run manager processes jobs with a parallel worker pool and skips Coforge', async () => {
  const llm = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        message: {
          content: JSON.stringify({ score: 92, verdict: 'apply', reasons: ['Strong fit'], missingSkills: [], coverNote: 'Strong fit for this role.' })
        },
        total_duration: 1000000
      }))
    })
  })
  await new Promise((resolve) => llm.listen(0, '127.0.0.1', resolve))
  const llmUrl = `http://127.0.0.1:${llm.address().port}`

  const originalAdapter = adapters.linkedin
  let active = 0
  let maxActive = 0
  const fakeCards = []
  for (let index = 0; index < 10; index += 1) {
    fakeCards.push({ externalId: `ok${index}`, title: `AI Engineer ${index}`, company: `Acme ${index}`, location: 'Remote', url: `https://example.com/job/ok${index}` })
  }
  for (let index = 0; index < 2; index += 1) {
    fakeCards.push({ externalId: `cof${index}`, title: `AI Architect ${index}`, company: 'Coforge Limited', location: 'Noida', url: `https://example.com/job/cof${index}` })
  }
  adapters.linkedin = {
    id: 'linkedin',
    label: 'LinkedIn',
    async search() {
      return fakeCards
    },
    async openJob(_page, job) {
      await new Promise((resolve) => setTimeout(resolve, 15))
      return {
        title: job.title,
        company: job.company,
        location: job.location,
        description: `Job description for ${job.title} with agentic AI, Python and leadership requirements.`,
        easyApply: true,
        canApply: true
      }
    },
    async apply() {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 120))
      active -= 1
      return { status: 'applied', verified: true, note: 'Application submitted.' }
    }
  }

  try {
    const state = defaultState()
    state.profile = {
      ...structuredClone(DEFAULT_PROFILE),
      fullName: 'Asha Rao',
      email: 'asha@example.com',
      phone: '+91 9000000000',
      location: 'Pune',
      currentTitle: 'AI Leader',
      skills: 'Agentic AI, Python, Data Science',
      summary: 'Leads AI delivery teams.'
    }
    state.settings = normalizeSettings(
      {
        model: 'qwen2.5:7b',
        ollamaUrl: llmUrl,
        applyMode: 'auto',
        minScore: 50,
        maxJobsPerRun: 10,
        parallelAgents: 10,
        delayMinMs: 2000,
        delayMaxMs: 2000,
        skipCompanies: ['Coforge'],
        easyApplyOnly: false,
        autoRetryFailed: true,
        platforms: { linkedin: true, naukri: false, indeed: false }
      },
      DEFAULT_SETTINGS
    )
    state.jobs.push({
      id: 'job_old_coforge',
      platform: 'linkedin',
      externalId: 'oldcof',
      title: 'Old Coforge Role',
      company: 'Coforge',
      status: 'failed',
      error: 'Previous failure',
      retryCount: 0,
      updatedAt: new Date().toISOString()
    })
    const store = {
      state,
      dataDir: '.',
      screenshotsDir: '.',
      resumesDir: '.',
      logs: [],
      addLog(run, level, message) {
        const entry = { at: new Date().toISOString(), level, message }
        run.logs.push(entry)
        this.logs.push(message)
        return entry
      },
      save() {},
      saveNow() {},
      flush() {}
    }
    let closedTabs = 0
    const browser = {
      async checkPlatformLogin() {
        return { platform: 'linkedin', loggedIn: true, reason: 'Session active', checkedAt: new Date().toISOString() }
      },
      async newPage() {
        let closed = false
        return {
          isClosed: () => closed,
          close: async () => {
            if (!closed) closedTabs += 1
            closed = true
          },
          on: () => undefined
        }
      },
      async fileExists() {
        return false
      },
      async screenshot() {
        return null
      },
      status() {
        return { connected: true }
      }
    }
    const runs = new RunManager({ store, browser, broadcast: () => {} })
    const summary = await runs.start({
      keywords: 'Generative AI Forward Deployed Engineer',
      location: 'India',
      platforms: { linkedin: true },
      maxJobs: 10,
      minScore: 50,
      applyMode: 'auto',
      syncSettings: false
    })
    assert.equal(summary.config.parallelAgents, 10)
    const deadline = Date.now() + 5000
    while (runs.current && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(runs.current, null)
    const run = state.runs.find((item) => item.id === summary.id)
    assert.equal(run.status, 'completed')
    assert.equal(run.stats.applied, 10)
    assert.ok(maxActive >= 8, `expected parallel workers, max active was ${maxActive}`)
    assert.equal(state.jobs.filter((job) => job.company.includes('Coforge') && job.status === 'applied').length, 0)
    assert.equal(state.jobs.find((job) => job.id === 'job_old_coforge').status, 'skipped')
    assert.equal(state.jobs.filter((job) => job.externalId.startsWith('cof')).length, 0)
    assert.ok(store.logs.some((line) => line.includes('Skipped 2 job(s) from Coforge Limited')))
    assert.ok(store.logs.some((line) => line.includes('Launching 10 parallel agent(s)')))
    assert.ok(closedTabs >= 10, `expected applied job tabs to close, closed ${closedTabs}`)
    assert.equal(
      store.logs.filter((line) => line.includes('closed application tab after successful submission')).length,
      10
    )
  } finally {
    adapters.linkedin = originalAdapter
    await new Promise((resolve) => llm.close(resolve))
  }
})

test('concurrent askUser prompts are queued instead of overwriting each other', async () => {
  const store = {
    state: defaultState(),
    dataDir: '.',
    screenshotsDir: '.',
    resumesDir: '.',
    addLog(run, level, message) {
      const entry = { at: new Date().toISOString(), level, message }
      run.logs.push(entry)
      return entry
    },
    save() {},
    saveNow() {},
    flush() {}
  }
  const runs = new RunManager({ store, browser: { status: () => ({ connected: false }) }, broadcast: () => {} })
  runs.current = {
    run: { id: 'run_queue', status: 'running', logs: [], stats: {} },
    abort: new AbortController(),
    pending: null,
    resolvePending: null,
    rejectPending: null,
    askQueue: [],
    pages: new Set()
  }
  const first = runs.askUser({ type: 'approval', title: 'First prompt' })
  const second = runs.askUser({ type: 'approval', title: 'Second prompt' })
  assert.equal(runs.current.pending.title, 'First prompt')
  runs.respond(runs.current.pending.id, { action: 'approve' })
  assert.deepEqual(await first, { action: 'approve', value: undefined })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(runs.current.pending.title, 'Second prompt')
  runs.respond(runs.current.pending.id, { action: 'skip' })
  assert.deepEqual(await second, { action: 'skip', value: undefined })
})

test('llm chat queue caps concurrent Ollama requests', async () => {
  let active = 0
  let maxActive = 0
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      setTimeout(() => {
        active -= 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: { content: '{"ok":true}' }, total_duration: 1000000 }))
      }, 40)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const previous = process.env.JOBAGENT_LLM_CONCURRENCY
  process.env.JOBAGENT_LLM_CONCURRENCY = '2'
  try {
    const { chatJson } = await import(new URL('llm.js', root))
    const settings = { ollamaUrl: url }
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) => chatJson({ settings, model: 'qwen2.5:7b', system: 'sys', user: `job ${index}`, timeoutMs: 5000 }))
    )
    assert.equal(results.length, 6)
    assert.equal(results[0].ok, true)
    assert.equal(maxActive, 2)
  } finally {
    if (previous === undefined) delete process.env.JOBAGENT_LLM_CONCURRENCY
    else process.env.JOBAGENT_LLM_CONCURRENCY = previous
    await new Promise((resolve) => server.close(resolve))
  }
})
