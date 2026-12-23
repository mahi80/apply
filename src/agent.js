import path from 'node:path'
import { adapters } from './adapters/index.js'
import { normalizeCompanyList, normalizeRunConfig } from './config.js'
import { evaluateJob, LlmError } from './llm.js'
import { LoginRequiredError } from './browser.js'
import { ManualActionError, RunStoppedError, UserSkippedJob } from './errors.js'
import { classifyFailure, shouldAutoRetry } from './learning.js'
import { jobFreshness, salaryBelowFloor, DEFAULT_MAX_POSTED_AGE_DAYS, DEFAULT_MIN_SALARY_LPA } from './jobRules.js'
import { dayKey } from './scheduler.js'
import { isAbortError, makeId, nowIso, randomBetween, sleep, uniqueBy } from './util.js'

function emptyStats() {
  return {
    discovered: 0,
    evaluated: 0,
    matched: 0,
    applied: 0,
    skipped: 0,
    failed: 0,
    needsAttention: 0
  }
}

function summarize(run) {
  if (!run) return null
  const { logs, ...rest } = run
  return { ...rest, logCount: logs?.length ?? 0 }
}

export class RunManager {
  constructor({ store, browser, broadcast, db = null }) {
    this.store = store
    this.browser = browser
    this.broadcast = broadcast
    this.db = db
    this.current = null
  }

  syncDb(method, ...args) {
    if (!this.db?.ready) return
    Promise.resolve(this.db[method](...args)).catch((error) => {
      console.error(`[db] ${method} failed: ${error.message}`)
    })
  }

  async captureShot(page, label) {
    if (!page) return null
    const shot = await this.browser.screenshot(page, label).catch(() => null)
    return shot?.url || null
  }

  isSkippedCompany(...values) {
    const list = normalizeCompanyList(this.store.state.settings.skipCompanies)
    if (!list.length) return false
    const names = list.map((name) => name.toLowerCase())
    return values.some((value) => {
      const text = String(value || '').toLowerCase().replace(/\s+/g, ' ').trim()
      if (!text) return false
      return names.some((name) => {
        if (name.endsWith('*')) {
          const prefix = name.slice(0, -1).trim()
          return Boolean(prefix) && text.startsWith(prefix)
        }
        return text === name || text.includes(name)
      })
    })
  }

  markSkippedCompanyJobs() {
    let changed = false
    for (const job of this.store.state.jobs) {
      if (job.status === 'applied' || job.status === 'skipped') continue
      if (!this.isSkippedCompany(job.company)) continue
      job.status = 'skipped'
      job.note = `Company is on the skip list (${job.company}).`
      job.error = null
      job.updatedAt = nowIso()
      this.syncDb('upsertJob', job)
      changed = true
    }
    if (changed) this.store.save()
  }

  noteFailure(job, run, message) {
    const classification = classifyFailure(message, { platform: job.platform })
    job.failureCategory = classification.category
    job.failureSuggestion = classification.suggestion
    job.failureRule = classification.autoRule
    job.updatedAt = nowIso()
    this.syncDb('recordFailure', job, run, message, classification)
    return classification
  }

  recordRetrySuccess(job, priorCategory, run, suggestion = null, autoRule = null) {
    const category = priorCategory || job.failureCategory
    if (!category) return
    this.log('info', `Feedback loop: retry succeeded for ${job.title} (${category}).`)
    this.syncDb('recordRetrySuccess', job, run, category, suggestion, autoRule)
  }

  retryCandidates(platformId, cards, config) {
    if (config.applyMode === 'prepare') return []
    const settings = this.store.state.settings
    const failed = this.store.state.jobs.filter(
      (job) => job.platform === platformId && ['failed', 'needs_attention'].includes(job.status) && !this.isSkippedCompany(job.company)
    )
    if (!failed.length) return []

    const forced = failed.filter((job) => job.retryRequested || job.forceRetry)
    const forcedCards = []
    for (const job of forced) {
      const key = job.externalId || job.url
      if (!key) continue
      const index = cards.findIndex((card) => (card.externalId || card.url) === key)
      if (index >= 0) cards.splice(index, 1)
      forcedCards.push({
        externalId: job.externalId,
        title: job.title,
        company: job.company,
        location: job.location,
        url: job.url,
        easyApply: job.easyApply,
        posted: job.posted,
        retry: true
      })
    }

    const autoRetry = config.applyMode === 'auto' && settings.autoRetryFailed !== false
    const auto = autoRetry
      ? failed
          .filter((job) => !forced.includes(job) && shouldAutoRetry(job))
          .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
          .slice(0, 4)
      : []
    const existingKeys = new Set(cards.map((card) => card.externalId || card.url))
    const autoCards = []
    for (const job of auto) {
      const key = job.externalId || job.url
      if (!key || existingKeys.has(key)) continue
      existingKeys.add(key)
      autoCards.push({
        externalId: job.externalId,
        title: job.title,
        company: job.company,
        location: job.location,
        url: job.url,
        easyApply: job.easyApply,
        posted: job.posted,
        retry: true
      })
    }
    return [...forcedCards, ...autoCards]
  }

  get activeRun() {
    if (!this.current) return null
    return { ...this.current.run, pending: this.current.pending || null }
  }

  log(level, message) {
    if (!this.current) return
    const entry = this.store.addLog(this.current.run, level, message)
    this.store.save()
    this.broadcast('log', { runId: this.current.run.id, log: entry })
  }

  emitRun() {
    if (!this.current) return
    this.store.save()
    this.syncDb('upsertRun', this.current.run)
    this.broadcast('run', { run: summarize(this.current.run) })
  }

  emitJob(job) {
    this.store.save()
    this.syncDb('upsertJob', job)
    this.broadcast('job', { job })
    this.emitRun()
  }

  async start(input) {
    if (this.current) throw new Error('A run is already in progress.')
    const state = this.store.state
    const profile = state.profile
    const missing = []
    if (!String(profile.fullName || '').trim()) missing.push('full name')
    if (!String(profile.email || '').trim()) missing.push('email')
    if (!String(profile.phone || '').trim()) missing.push('phone')
    if (!String(profile.skills || '').trim() && !String(profile.summary || '').trim() && !String(profile.resumeText || '').trim()) {
      missing.push('skills, summary or resume text')
    }
    if (missing.length) throw new Error(`Complete your profile first: ${missing.join(', ')}.`)

    const settings = state.settings
    const config = normalizeRunConfig(input, settings)
    const platforms = Object.entries(config.platforms).filter(([, enabled]) => enabled).map(([id]) => id)
    if (!platforms.length) throw new Error('Select at least one platform.')

    const run = {
      id: makeId('run'),
      startedAt: nowIso(),
      endedAt: null,
      status: 'running',
      config,
      logs: [],
      warnings: [],
      error: null,
      stats: emptyStats()
    }
    state.runs.unshift(run)
    state.runs = state.runs.slice(0, 15)
    if (input?.syncSettings !== false) {
      state.settings.keywords = config.keywords
      state.settings.location = config.location
      state.settings.remote = config.remote
      state.settings.easyApplyOnly = config.easyApplyOnly
      state.settings.maxJobsPerRun = config.maxJobs
      state.settings.minScore = config.minScore
      state.settings.applyMode = config.applyMode
      state.settings.platforms = { ...config.platforms }
    }
    this.store.save()
    this.syncDb('upsertRun', run)
    this.current = {
      run,
      abort: new AbortController(),
      pending: null,
      resolvePending: null,
      rejectPending: null,
      askQueue: [],
      pages: new Set(),
      page: null
    }
    this.broadcast('run', { run: summarize(run) })
    this.execute(this.current).catch((error) => {
      this.log('error', `Unexpected run error: ${error.message}`)
    }).finally(() => {
      if (this.current?.run === run) {
        run.endedAt = run.endedAt || nowIso()
        this.current.pending = null
        this.current = null
        this.store.save()
        this.syncDb('upsertRun', run)
        this.broadcast('interaction', { interaction: null })
        this.broadcast('run', { run: summarize(run), activeRun: null })
      }
    })
    return summarize(run)
  }

  async stop() {
    if (!this.current) return { stopped: false }
    const active = this.current
    active.abort.abort()
    if (active.pending) {
      const reject = active.rejectPending
      active.pending = null
      active.resolvePending = null
      active.rejectPending = null
      active.run.status = 'running'
      this.broadcast('interaction', { interaction: null })
      reject?.(new RunStoppedError('Run stopped'))
    }
    this.log('warn', 'Stop requested. Finishing the current browser action...')
    return { stopped: true }
  }

  askUser(payload) {
    const active = this.current
    if (!active) return Promise.reject(new RunStoppedError('Run stopped'))
    if (!Array.isArray(active.askQueue)) active.askQueue = []
    return new Promise((resolve, reject) => {
      const show = () => {
        if (this.current !== active || active.abort.signal.aborted) {
          reject(new RunStoppedError('Run stopped'))
          this.showNextAsk(active)
          return
        }
        const id = makeId('ask')
        active.pending = { id, ...payload, createdAt: nowIso() }
        active.run.status = 'waiting'
        active.resolvePending = (decision) => {
          if (this.current !== active) return
          active.pending = null
          active.resolvePending = null
          active.rejectPending = null
          if (active.run.status === 'waiting') active.run.status = 'running'
          this.store.save()
          this.broadcast('interaction', { interaction: null })
          this.emitRun()
          resolve(decision)
          this.showNextAsk(active)
        }
        active.rejectPending = (error) => {
          active.pending = null
          active.resolvePending = null
          active.rejectPending = null
          reject(error)
          this.showNextAsk(active)
        }
        this.store.save()
        this.broadcast('interaction', { interaction: active.pending })
        this.emitRun()
      }
      if (!active.pending && active.askQueue.length === 0) show()
      else active.askQueue.push({ show, reject })
    })
  }

  showNextAsk(active) {
    if (!active || active.pending) return
    const queue = Array.isArray(active.askQueue) ? active.askQueue : []
    if (this.current !== active || active.abort.signal.aborted) {
      while (queue.length) queue.shift().reject(new RunStoppedError('Run stopped'))
      return
    }
    const next = queue.shift()
    if (next) next.show()
  }

  respond(interactionId, payload) {
    const active = this.current
    if (!active?.pending) throw new Error('There is no pending question or approval.')
    if (interactionId && active.pending.id !== interactionId) throw new Error('This prompt is no longer active.')
    const action = String(payload?.action || '').toLowerCase()
    if (!['approve', 'skip', 'answer'].includes(action)) throw new Error('Invalid response action.')
    if (action === 'answer' && (payload?.value === undefined || payload?.value === null || String(payload.value).trim() === '')) {
      throw new Error('Enter an answer before submitting.')
    }
    const resolve = active.resolvePending
    if (!resolve) throw new Error('The agent is not waiting for input.')
    resolve({ action, value: payload?.value })
    return { ok: true }
  }

  findJob(platformId, card) {
    const state = this.store.state
    return state.jobs.find(
      (item) =>
        item.platform === platformId &&
        ((card.externalId && item.externalId === card.externalId) || (card.url && item.url === card.url))
    )
  }

  claimTask(env, queue) {
    while (queue.length) {
      if (env.signal.aborted || env.llmError || env.processed >= env.config.maxJobs) return null
      const index = queue.findIndex((task) => !env.platformBlocked.has(task.platformId))
      if (index < 0) return null
      const [task] = queue.splice(index, 1)
      const existing = this.findJob(task.platformId, task.card)
      if (existing && (existing.status === 'applied' || existing.application?.status === 'applied')) {
        this.log('info', `Skipping already applied job: ${existing.title}${existing.company ? ` at ${existing.company}` : ''}.`)
        continue
      }
      if (
        existing &&
        !task.card.retry &&
        existing.lastProcessedAt &&
        dayKey(new Date(existing.lastProcessedAt)) === dayKey()
      ) {
        continue
      }
      if (this.isSkippedCompany(task.card.company)) continue
      return task
    }
    return null
  }

  pausePlatform(env, platformId, adapter, reason) {
    if (env.platformBlocked.has(platformId)) return
    env.platformBlocked.add(platformId)
    this.log('warn', `${adapter.label}: pausing new jobs for this run (${reason}).`)
  }

  async execute(active) {
    const { run, abort } = active
    const signal = abort.signal
    const config = run.config
    const state = this.store.state
    const settings = state.settings
    const profile = state.profile
    const platforms = Object.entries(config.platforms).filter(([, enabled]) => enabled).map(([id]) => id)
    const concurrency = Math.max(1, Math.min(config.maxJobs, Number(config.parallelAgents || 10)))

    try {
      this.log(
        'info',
        `Starting run on ${platforms.map((id) => adapters[id]?.label || id).join(', ')} with model ${settings.model} and ${concurrency} parallel agent(s).`
      )
      if (config.applyMode === 'review') this.log('info', 'Review mode: each application waits for your approval before submitting.')
      if (config.applyMode === 'auto') this.log('warn', 'Auto-submit mode: matched applications will be submitted without pausing for approval.')
      if (config.applyMode === 'prepare') this.log('info', 'Prepare-only mode: jobs will be scored and cover notes generated, but nothing will be submitted.')

      let resumePath = null
      if (settings.resumeFile) {
        const candidate = path.join(this.store.resumesDir, settings.resumeFile)
        if (await this.browser.fileExists(candidate)) resumePath = candidate
        else this.log('warn', `Saved resume file "${settings.resumeName || settings.resumeFile}" is missing from disk. Re-upload it in Profile.`)
      }
      if (!resumePath && config.applyMode !== 'prepare') {
        this.log('warn', 'No resume file is uploaded. Applications that ask for a resume upload will pause for you.')
      }

      this.markSkippedCompanyJobs()

      const loginMissing = []
      const loginFailedPlatforms = new Set()
      const browserFailedPlatforms = new Set()
      const platformBlocked = new Set()
      const platformQueues = []

      for (const platformId of platforms) {
        if (signal.aborted) throw new RunStoppedError('Run stopped')
        const adapter = adapters[platformId]
        this.log('info', `Checking ${adapter.label} login...`)
        const login = await this.browser.checkPlatformLogin(platformId)
        if (login.connectionError || login.checkFailed) {
          browserFailedPlatforms.add(platformId)
          const phase = login.connectionError ? 'browser connection failed' : 'login page check failed'
          run.warnings.push(`${adapter.label} ${phase}: ${login.reason}`)
          this.log('error', `${adapter.label} ${phase} while checking login (${login.reason}). Login status was not verified; retrying the run is safe.`)
          this.emitRun()
          continue
        }
        state.settings.lastLogin = { ...(state.settings.lastLogin || {}), [platformId]: login }
        this.store.save()
        this.broadcast('login', { platform: platformId, login })
        if (!login.loggedIn) {
          loginMissing.push(adapter.label)
          loginFailedPlatforms.add(platformId)
          run.warnings.push(`${adapter.label} login required: ${login.reason}`)
          this.log('error', `${adapter.label} is not logged in (${login.reason}). Open the login browser and sign in first.`)
          this.emitRun()
          continue
        }
        this.log('info', `${adapter.label} session is active.`)

        const page = await this.browser.newPage()
        try {
          const cards = uniqueBy(
            await adapter.search(page, config, { log: (message) => this.log('info', message), signal }),
            (card) => card.externalId || card.url
          )
          const allowedCards = []
          const skippedCompanies = new Map()
          for (const card of cards) {
            if (this.isSkippedCompany(card.company)) {
              skippedCompanies.set(card.company, (skippedCompanies.get(card.company) || 0) + 1)
              continue
            }
            allowedCards.push(card)
          }
          for (const [company, count] of skippedCompanies) {
            this.log('info', `Skipped ${count} job(s) from ${company}: company is on the skip list.`)
          }
          const maxAgeDays = config.maxPostedAgeDays ?? DEFAULT_MAX_POSTED_AGE_DAYS
          let staleSkipped = 0
          const freshCards = []
          for (const card of allowedCards) {
            const freshness = jobFreshness(card.posted, maxAgeDays, new Date())
            if (freshness.fresh === false) {
              staleSkipped += 1
              continue
            }
            freshCards.push(card)
          }
          allowedCards.length = 0
          allowedCards.push(...freshCards)
          if (staleSkipped) {
            this.log('info', `Skipped ${staleSkipped} listing(s) on ${adapter.label} that were ${maxAgeDays}+ days old.`)
          }
          const retryCards = this.retryCandidates(platformId, allowedCards, config).filter((card) => !this.isSkippedCompany(card.company))
          if (retryCards.length) {
            allowedCards.unshift(...retryCards)
            this.log('info', `Feedback loop: queued ${retryCards.length} failed task(s) for retry on ${adapter.label}.`)
          }
          run.stats.discovered += allowedCards.length
          this.emitRun()
          if (!allowedCards.length) {
            const where = Array.isArray(config.locations) && config.locations.length ? config.locations.join(', ') : config.location
            this.log('warn', `No eligible jobs found on ${adapter.label} for "${config.keywords}" in "${where}".`)
            continue
          }
          platformQueues.push(allowedCards.map((card) => ({ platformId, adapter, card })))
        } catch (error) {
          if (isAbortError(error) || error instanceof RunStoppedError) throw new RunStoppedError('Run stopped')
          if (error instanceof LoginRequiredError) {
            loginMissing.push(adapter.label)
            loginFailedPlatforms.add(platformId)
            run.warnings.push(`${adapter.label} login required: ${error.message}`)
            this.log('error', `${adapter.label} session is not logged in while searching: ${error.message}`)
            this.emitRun()
            continue
          }
          run.warnings.push(`${adapter.label} search failed: ${error.message}`)
          this.log('error', `${adapter.label} search failed: ${error.message}`)
          this.emitRun()
        } finally {
          await page.close().catch(() => undefined)
        }
      }

      const interleaved = []
      const remaining = platformQueues.map((list) => [...list])
      let added = true
      while (added) {
        added = false
        for (const list of remaining) {
          if (list.length) {
            interleaved.push(list.shift())
            added = true
          }
        }
      }
      const queue = []
      const seenKeys = new Set()
      for (const task of interleaved) {
        const key = `${task.platformId}:${task.card.externalId || task.card.url}`
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
        queue.push(task)
      }

      const env = {
        config,
        settings,
        profile,
        resumePath,
        signal,
        platformBlocked,
        loginFailedPlatforms,
        processed: 0,
        llmFailures: 0,
        llmError: null,
        workerErrors: []
      }

      if (queue.length && !signal.aborted) {
        const workerCount = Math.min(concurrency, queue.length)
        this.log('info', `Launching ${workerCount} parallel agent(s) for ${queue.length} queued job(s), max ${config.maxJobs} jobs this run.`)
        await Promise.all(
          Array.from({ length: workerCount }, (_, index) => this.runWorker(active, env, queue, index + 1))
        )
      }

      if (signal.aborted) {
        run.status = 'stopped'
      } else if (env.llmError) {
        run.status = 'failed'
        run.error = env.llmError.message
        this.log('error', run.error)
      } else if (loginFailedPlatforms.size && loginFailedPlatforms.size + browserFailedPlatforms.size >= platforms.length) {
        run.status = 'needs_login'
        const labels = [...loginFailedPlatforms].map((id) => adapters[id]?.label || id)
        run.error = `Login required for ${loginMissing.length ? loginMissing.join(' and ') : labels.join(' and ')}. Use "Open login browser", sign in, then start the run again.`
        this.log('error', run.error)
      } else if (browserFailedPlatforms.size && loginFailedPlatforms.size + browserFailedPlatforms.size >= platforms.length) {
        run.status = 'failed'
        const labels = [...browserFailedPlatforms].map((id) => adapters[id]?.label || id)
        run.error = `Browser connection failed for ${labels.join(' and ')}. Windows Edge was unreachable over CDP; login was not checked, so retry the run once Edge is responsive.`
        this.log('error', run.error)
      } else if (env.workerErrors.length >= concurrency && run.stats.evaluated === 0 && run.stats.applied === 0) {
        run.status = 'failed'
        run.error = `All parallel agents failed: ${env.workerErrors[0]}`
        this.log('error', run.error)
      } else {
        run.status = 'completed'
        this.log('info', `Run complete. Applied: ${run.stats.applied}, needs attention: ${run.stats.needsAttention}, skipped: ${run.stats.skipped}, failed: ${run.stats.failed}.`)
      }
    } catch (error) {
      if (isAbortError(error) || error instanceof RunStoppedError) {
        run.status = 'stopped'
        this.log('warn', 'Run stopped.')
      } else if (error instanceof LoginRequiredError) {
        run.status = 'needs_login'
        run.error = error.message
        this.log('error', error.message)
      } else {
        run.status = 'failed'
        run.error = error.message
        this.log('error', error.message)
      }
    } finally {
      run.endedAt = nowIso()
      this.store.save()
      this.syncDb('upsertRun', run)
      this.broadcast('run', { run: summarize(run) })
    }
  }

  async runWorker(active, env, queue, workerId) {
    const { signal, config } = env
    let page = null
    const ownedPages = new Set()
    const trackPage = (target) => {
      if (!target || ownedPages.has(target)) return
      ownedPages.add(target)
      active.pages?.add(target)
      target.on?.('popup', (popup) => trackPage(popup))
    }
    try {
      page = await this.browser.newPage()
      trackPage(page)
      while (!signal.aborted && !env.llmError && env.processed < config.maxJobs) {
        const task = this.claimTask(env, queue)
        if (!task) break
        env.processed += 1
        const processedIndex = env.processed
        let outcome = { status: 'failed' }
        try {
          if (!page || page.isClosed()) {
            page = await this.browser.newPage()
            trackPage(page)
          }
          outcome = await this.processTask(active, env, task, page, processedIndex)
        } catch (error) {
          if (isAbortError(error) || error instanceof RunStoppedError) {
            const stuck = this.findJob(task.platformId, task.card)
            if (stuck && ['evaluating', 'matched', 'applying'].includes(stuck.status)) {
              stuck.status = 'failed'
              stuck.error = 'Run stopped before completion.'
              stuck.note = stuck.error
              stuck.updatedAt = nowIso()
              this.emitJob(stuck)
            }
            break
          }
          const message = error.message || 'Unknown worker error'
          env.workerErrors.push(message)
          this.log('error', `Agent ${workerId}: ${message}`)
          const job = this.findJob(task.platformId, task.card)
          if (job && ['evaluating', 'matched', 'applying'].includes(job.status)) {
            job.status = 'failed'
            job.error = message
            job.screenshot = await this.captureShot(page, `agent-${task.platformId}`)
            active.run.stats.failed += 1
            this.noteFailure(job, active.run, message)
            job.updatedAt = nowIso()
            this.emitJob(job)
          }
        }
        if (signal.aborted) break
        if (outcome?.status === 'applied') {
          const closing = [...ownedPages]
          ownedPages.clear()
          for (const owned of closing) {
            active.pages?.delete(owned)
            await owned.close().catch(() => undefined)
          }
          page = null
          this.log('info', `Agent ${workerId}: closed application tab after successful submission.`)
        }
        if (env.processed < config.maxJobs && outcome?.status !== 'failed' && !env.llmError) {
          const waitMs = randomBetween(config.delayMinMs, config.delayMaxMs)
          this.log('info', `Agent ${workerId} waiting ${Math.round(waitMs / 1000)}s before the next job (gentle pacing)...`)
          await sleep(waitMs, signal)
        }
      }
    } catch (error) {
      if (!isAbortError(error) && !(error instanceof RunStoppedError)) {
        const message = `could not open browser tab: ${error.message}`
        env.workerErrors.push(message)
        this.log('error', `Agent ${workerId}: ${message}`)
      }
    } finally {
      for (const owned of [...ownedPages]) {
        active.pages?.delete(owned)
        await owned.close().catch(() => undefined)
      }
    }
  }

  async processTask(active, env, task, page, processedIndex) {
    const { run } = active
    const { config, settings, profile, resumePath, signal } = env
    const { platformId, adapter, card } = task
    const state = this.store.state

    let job = this.findJob(platformId, card)
    const priorStatus = job?.status || null
    const wasFailureRetry = ['failed', 'needs_attention'].includes(priorStatus)
    const priorFailureError = wasFailureRetry ? String(job?.error || job?.note || '') : ''
    const priorFailureInfo = wasFailureRetry ? classifyFailure(priorFailureError, { platform: platformId }) : null
    const priorFailureCategory = wasFailureRetry ? (job?.failureCategory || priorFailureInfo.category) : null
    const priorFailureSuggestion = wasFailureRetry ? (job?.failureSuggestion || priorFailureInfo.suggestion) : null
    const priorFailureRule = wasFailureRetry ? (job?.failureRule || priorFailureInfo.autoRule) : null
    const forcedRetry = Boolean(job?.retryRequested || job?.forceRetry)

    if (!job) {
      job = {
        id: makeId('job'),
        platform: platformId,
        externalId: card.externalId || '',
        title: card.title || 'Untitled role',
        company: card.company || '',
        location: card.location || '',
        url: card.url || '',
        description: '',
        easyApply: card.easyApply !== false,
        salary: card.salary || '',
        experience: card.experience || '',
        posted: card.posted || '',
        score: null,
        verdict: '',
        reasons: [],
        missingSkills: [],
        coverNote: '',
        status: 'discovered',
        note: '',
        error: null,
        application: null,
        screenshot: null,
        failureCategory: null,
        failureSuggestion: null,
        failureRule: null,
        retryCount: 0,
        lastRetryAt: null,
        lastProcessedAt: null,
        retryRequested: false,
        forceRetry: false,
        runId: run.id,
        discoveredAt: nowIso(),
        updatedAt: nowIso()
      }
      state.jobs.unshift(job)
      state.jobs = state.jobs.slice(0, 500)
      this.store.save()
    } else {
      job.runId = run.id
      job.error = null
      job.screenshot = null
      job.updatedAt = nowIso()
      if (wasFailureRetry) {
        job.retryCount = forcedRetry ? 0 : Number(job.retryCount || 0) + 1
        job.lastRetryAt = nowIso()
        job.retryRequested = false
        job.forceRetry = false
        this.log('info', `Feedback loop: retrying ${job.title} after ${priorFailureCategory || 'earlier failure'} (attempt ${job.retryCount + 1}).`)
      }
    }

    this.log('info', `[${adapter.label} ${processedIndex}/${config.maxJobs}] Reviewing: ${job.title}${job.company ? ` at ${job.company}` : ''}`)
    job.status = 'evaluating'
    job.note = ''
    this.emitJob(job)

    let details
    try {
      details = await adapter.openJob(page, job, { log: (message) => this.log('info', message), signal })
    } catch (error) {
      if (isAbortError(error) || error instanceof RunStoppedError) throw new RunStoppedError('Run stopped')
      if (error instanceof LoginRequiredError) {
        job.status = 'needs_attention'
        job.error = error.message
        job.note = 'Session expired while opening the job. Log in again and rerun.'
        job.screenshot = await this.captureShot(page, `open-${platformId}`)
        run.stats.needsAttention += 1
        this.noteFailure(job, run, error.message)
        this.log('error', `${job.title}: ${error.message}`)
        env.loginFailedPlatforms.add(platformId)
        this.pausePlatform(env, platformId, adapter, 'session expired')
        this.emitJob(job)
        return { status: job.status }
      }
      if (error instanceof ManualActionError) {
        job.status = 'needs_attention'
        job.error = error.message
        job.screenshot = await this.captureShot(page, `open-${platformId}`)
        run.stats.needsAttention += 1
        const classification = this.noteFailure(job, run, error.message)
        this.log('error', `${job.title}: ${error.message}`)
        if (classification.autoRule === 'pause_platform') this.pausePlatform(env, platformId, adapter, classification.category)
        this.emitJob(job)
        return { status: job.status }
      }
      job.status = 'failed'
      job.error = error.message
      job.screenshot = await this.captureShot(page, `open-${platformId}`)
      run.stats.failed += 1
      this.noteFailure(job, run, error.message)
      this.log('error', `Could not open ${job.title}: ${error.message}`)
      this.emitJob(job)
      return { status: job.status }
    }

    Object.assign(job, {
      title: details.title || job.title,
      company: details.company || job.company,
      location: details.location || job.location,
      description: details.description || job.description,
      easyApply: details.easyApply !== false,
      canApply: details.canApply,
      salary: details.salary || job.salary,
      experience: details.experience || job.experience,
      posted: details.posted || job.posted,
      updatedAt: nowIso()
    })

    if (this.isSkippedCompany(job.company, details.company)) {
      job.status = 'skipped'
      job.note = `Company is on the skip list (${details.company || job.company}).`
      job.error = null
      run.stats.skipped += 1
      this.log('info', `${job.title}: skipped because ${job.company} is on the company skip list.`)
      job.updatedAt = nowIso()
      this.emitJob(job)
      return { status: job.status }
    }

    const freshness = jobFreshness(job.posted, config.maxPostedAgeDays ?? DEFAULT_MAX_POSTED_AGE_DAYS)
    job.postedAgeDays = freshness.ageDays
    if (freshness.fresh === false) {
      job.status = 'skipped'
      job.note = `Job is ${freshness.ageDays} day(s) old (only jobs less than ${freshness.maxAgeDays} days old are applied).`
      job.error = null
      job.lastProcessedAt = nowIso()
      job.updatedAt = nowIso()
      this.store.save()
      run.stats.skipped += 1
      this.log('info', `${job.title}: skipped because it is older than ${freshness.maxAgeDays} days (${job.posted}).`)
      this.emitJob(job)
      return { status: job.status }
    }

    const salaryCheck = salaryBelowFloor(job.salary, config.minSalaryLpa ?? DEFAULT_MIN_SALARY_LPA)
    if (salaryCheck.below) {
      job.status = 'skipped'
      job.note = `Salary is at or below ${salaryCheck.floor} LPA (${job.salary}).`
      job.error = null
      job.lastProcessedAt = nowIso()
      job.updatedAt = nowIso()
      this.store.save()
      run.stats.skipped += 1
      this.log('info', `${job.title}: skipped because stated salary is below the ${salaryCheck.floor} LPA floor (${job.salary}).`)
      this.emitJob(job)
      return { status: job.status }
    }

    job.lastProcessedAt = nowIso()
    job.updatedAt = nowIso()
    this.store.save()
    this.broadcast('job', { job })

    if (details.alreadyApplied) {
      job.status = 'applied'
      job.note = 'Already applied on the platform.'
      job.application = { status: 'applied', verified: true, note: job.note, submittedAt: nowIso(), mode: 'existing' }
      run.stats.skipped += 1
      if (priorFailureCategory) this.recordRetrySuccess(job, priorFailureCategory, run, priorFailureSuggestion, priorFailureRule)
      job.failureCategory = null
      job.failureSuggestion = null
      job.failureRule = null
      job.retryCount = 0
      this.log('info', `${job.title}: already applied.`)
      this.emitJob(job)
      return { status: job.status }
    }
    if (details.closed) {
      job.status = 'skipped'
      job.note = 'Job is closed or no longer accepting applications.'
      run.stats.skipped += 1
      this.log('info', `${job.title}: closed, skipping.`)
      this.emitJob(job)
      return { status: job.status }
    }
    if (platformId === 'linkedin' && config.easyApplyOnly && details.easyApply === false) {
      job.status = 'skipped'
      job.note = 'Not an Easy Apply job (filter enabled).'
      run.stats.skipped += 1
      this.log('info', `${job.title}: not Easy Apply, skipping.`)
      this.emitJob(job)
      return { status: job.status }
    }
    if (!String(job.description || '').trim()) {
      job.status = 'failed'
      job.error = 'Could not read the job description from the page.'
      job.screenshot = await this.captureShot(page, `failed-${platformId}`)
      run.stats.failed += 1
      this.noteFailure(job, run, job.error)
      this.log('error', `${job.title}: ${job.error}`)
      this.emitJob(job)
      return { status: job.status }
    }

    run.stats.evaluated += 1
    this.log('info', `Scoring fit with ${settings.model}...`)
    let evaluation
    try {
      evaluation = await evaluateJob({ settings, model: settings.model, profile, job, signal })
      env.llmFailures = 0
    } catch (error) {
      if (isAbortError(error) || error instanceof RunStoppedError) throw new RunStoppedError('Run stopped')
      env.llmFailures += 1
      job.status = 'failed'
      job.error = error.message
      job.screenshot = await this.captureShot(page, `score-${platformId}`)
      run.stats.failed += 1
      this.noteFailure(job, run, error.message)
      this.log('error', `Scoring failed for ${job.title}: ${error.message}`)
      this.emitJob(job)
      if (env.llmFailures >= 3) {
        env.llmError = new LlmError(`Local model is not responding correctly: ${error.message}`)
      }
      return { status: job.status }
    }

    Object.assign(job, {
      score: evaluation.score,
      verdict: evaluation.verdict,
      reasons: evaluation.reasons,
      missingSkills: evaluation.missingSkills,
      coverNote: evaluation.coverNote,
      evaluatedAt: nowIso(),
      updatedAt: nowIso()
    })
    this.log('info', `Match ${job.score}/100 (${job.verdict}): ${job.title}${job.company ? ` at ${job.company}` : ''}`)
    if (job.reasons.length) this.log('info', `Why: ${job.reasons.slice(0, 3).join('; ')}`)

    const shouldApply = evaluation.verdict !== 'skip' && evaluation.score >= config.minScore
    if (!shouldApply) {
      job.status = 'skipped'
      job.note = `Below threshold (${job.score} < ${config.minScore}) or model recommended skip.`
      run.stats.skipped += 1
      this.log('info', `Skipping ${job.title}: ${job.note}`)
      this.emitJob(job)
      return { status: job.status }
    }

    job.status = 'matched'
    run.stats.matched += 1
    this.emitJob(job)

    if (config.applyMode === 'prepare') {
      job.status = 'prepared'
      job.note = 'Cover note prepared. Submission is disabled in prepare-only mode.'
      this.log('info', `Prepared application notes for ${job.title}.`)
      this.emitJob(job)
      return { status: job.status }
    }

    job.status = 'applying'
    this.emitJob(job)
    this.log('info', `Starting application flow for ${job.title}${job.company ? ` at ${job.company}` : ''}...`)
    let applicationRecord = null
    try {
      const result = await adapter.apply(page, job, {
        config,
        profile,
        settings,
        model: settings.model,
        mode: config.applyMode,
        resumePath,
        askUser: (payload) => this.askUser(payload),
        log: (message) => this.log('info', message),
        signal,
        screenshot: (p, label) => this.browser.screenshot(p, label),
        job
      })
      if (result.status === 'applied') {
        job.status = 'applied'
        job.note = result.note || 'Application submitted.'
        job.application = {
          status: 'applied',
          verified: Boolean(result.verified),
          note: job.note,
          screenshot: result.screenshot || null,
          submittedAt: nowIso(),
          mode: config.applyMode
        }
        run.stats.applied += 1
        if (priorFailureCategory) this.recordRetrySuccess(job, priorFailureCategory, run, priorFailureSuggestion, priorFailureRule)
        job.failureCategory = null
        job.failureSuggestion = null
        job.failureRule = null
        job.retryCount = 0
        job.retryRequested = false
        job.forceRetry = false
        this.log('info', `Applied: ${job.title}${job.company ? ` at ${job.company}` : ''}${result.verified ? ' (confirmed)' : ' (submit clicked)'}.`)
      } else {
        job.status = 'needs_attention'
        job.note = result.note || 'This application needs manual attention.'
        job.error = job.note
        job.screenshot = result.screenshot || await this.captureShot(page, `attention-${platformId}`)
        job.application = {
          status: 'needs_attention',
          verified: false,
          note: job.note,
          screenshot: job.screenshot,
          submittedAt: null,
          mode: config.applyMode
        }
        run.stats.needsAttention += 1
        this.noteFailure(job, run, job.note)
        this.log('warn', `Needs attention: ${job.title} — ${job.note}`)
      }
      applicationRecord = {
        id: makeId('app'),
        jobId: job.id,
        platform: job.platform,
        title: job.title,
        company: job.company,
        url: job.url,
        score: job.score,
        status: job.application.status,
        verified: Boolean(job.application.verified),
        mode: config.applyMode,
        submittedAt: job.application.submittedAt,
        screenshot: job.application.screenshot,
        note: job.application.note
      }
    } catch (error) {
      if (isAbortError(error) || error instanceof RunStoppedError) throw new RunStoppedError('Run stopped')
      if (error instanceof LoginRequiredError) {
        job.status = 'needs_attention'
        job.error = error.message
        job.note = 'Session expired during application. Log in again and rerun.'
        job.screenshot = await this.captureShot(page, `attention-${platformId}`)
        job.updatedAt = nowIso()
        run.stats.needsAttention += 1
        this.noteFailure(job, run, error.message)
        this.log('error', `${job.title}: ${error.message}`)
        env.loginFailedPlatforms.add(platformId)
        this.pausePlatform(env, platformId, adapter, 'session expired')
        this.emitJob(job)
        return { status: job.status }
      }
      if (error instanceof UserSkippedJob) {
        job.status = 'skipped'
        job.note = error.message
        run.stats.skipped += 1
        this.log('warn', `Skipped ${job.title}: ${error.message}`)
      } else if (error instanceof ManualActionError) {
        job.status = 'needs_attention'
        job.error = error.message
        job.note = error.message
        job.screenshot = await this.captureShot(page, `attention-${platformId}`)
        run.stats.needsAttention += 1
        const classification = this.noteFailure(job, run, error.message)
        this.log('error', `${job.title} needs attention: ${error.message}`)
        if (classification.autoRule === 'pause_platform') this.pausePlatform(env, platformId, adapter, classification.category)
        applicationRecord = {
          id: makeId('app'),
          jobId: job.id,
          platform: job.platform,
          title: job.title,
          company: job.company,
          url: job.url,
          score: job.score,
          status: 'needs_attention',
          verified: false,
          mode: config.applyMode,
          submittedAt: null,
          screenshot: job.screenshot,
          note: error.message
        }
      } else {
        job.status = 'failed'
        job.error = error.message
        job.screenshot = await this.captureShot(page, `failed-${platformId}`)
        run.stats.failed += 1
        this.noteFailure(job, run, error.message)
        this.log('error', `Application failed for ${job.title}: ${error.message}`)
      }
    }

    if (applicationRecord) {
      state.applications.unshift(applicationRecord)
      state.applications = state.applications.slice(0, 300)
      this.syncDb('upsertApplication', { ...applicationRecord, runId: run.id })
    }
    job.updatedAt = nowIso()
    this.emitJob(job)
    return { status: job.status }
  }
}
