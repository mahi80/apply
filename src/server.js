import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { Store } from './store.js'
import { BrowserManager } from './browser.js'
import { RunManager } from './agent.js'
import { JobDb } from './db.js'
import { DailyScheduler, dayKey } from './scheduler.js'
import { dashboardPage, dashboardLive } from './dashboard.js'
import { classifyFailure } from './learning.js'
import { listModels, warmupModel } from './llm.js'
import { normalizeProfile, normalizeSettings, profileCompleteness } from './config.js'
import { nowIso } from './util.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PUBLIC_DIR = path.join(ROOT, 'public')
const DATA_DIR = process.env.JOBAGENT_DATA || path.join(ROOT, 'data')
const PORT = Number(process.env.PORT || 4310)
const HOST = process.env.HOST || '127.0.0.1'

const store = new Store(DATA_DIR)
await store.init()
let backfilled = false
for (const job of store.state.jobs) {
  if (['evaluating', 'matched', 'applying'].includes(job.status)) {
    job.status = 'failed'
    job.error = 'Previous run was interrupted before completion.'
    job.note = job.error
    job.updatedAt = nowIso()
    backfilled = true
  }
  if (!['failed', 'needs_attention'].includes(job.status)) continue
  const classification = classifyFailure(job.error || job.note || '', { platform: job.platform })
  if (!job.failureCategory) {
    job.failureCategory = classification.category
    job.failureSuggestion = classification.suggestion
    job.failureRule = classification.autoRule
    backfilled = true
  }
  if (!Number.isFinite(Number(job.retryCount))) {
    job.retryCount = 0
    backfilled = true
  }
}
if (backfilled) await store.saveNow()

let runsNormalized = false
for (const run of store.state.runs) {
  if (run.status === 'running' || run.status === 'waiting') {
    run.status = 'stopped'
    run.endedAt = run.endedAt || nowIso()
    run.error = 'Service restarted before this run completed.'
    runsNormalized = true
    continue
  }
  if (run.status === 'needs_login') {
    const runText = [
      run.error || '',
      ...(run.warnings || []),
      ...(run.logs || []).map((entry) => (typeof entry === 'string' ? entry : entry?.message || ''))
    ].join(' ')
    if (/Could not connect to Windows Edge|connectOverCDP|Timeout \d+ms exceeded|net::ERR_|page\.goto:|ECONNREFUSED|ECONNRESET|socket hang up/i.test(runText)) {
      run.status = 'failed'
      run.error = 'Login check failed because the browser or network was unreachable; sign-in was not verified.'
      run.warnings = [...(run.warnings || []), 'Reclassified from needs_login to failed because the browser/network check itself failed.']
      runsNormalized = true
    }
  }
}
const lastLogin = store.state.settings.lastLogin || {}
for (const [platformId, login] of Object.entries(lastLogin)) {
  if (!login || login.loggedIn !== false) continue
  if (login.connectionError || login.checkFailed || /Timeout \d+ms exceeded|net::ERR_|connectOverCDP|ECONNREFUSED|ECONNRESET|socket hang up/i.test(login.reason || '')) {
    lastLogin[platformId] = null
    runsNormalized = true
  }
}
store.state.settings.lastLogin = lastLogin
if (runsNormalized) await store.saveNow()

const sseClients = new Set()
function broadcast(type, payload = {}) {
  const message = `data: ${JSON.stringify({ type, ...payload })}\n\n`
  for (const res of sseClients) {
    try {
      res.write(message)
    } catch {
      sseClients.delete(res)
    }
  }
}

const browser = new BrowserManager({
  dataDir: store.dataDir,
  screenshotsDir: store.screenshotsDir,
  profileDir: store.profileDir,
  log: (message) => console.log(`[browser] ${message}`)
})
const db = new JobDb({ dataDir: store.dataDir, log: (message) => console.log(`[db] ${message}`) })
await db.init()
if (db.ready) await db.importState(store.state)
const runs = new RunManager({ store, browser, broadcast, db })
const scheduler = new DailyScheduler({
  store,
  runs,
  db,
  broadcast,
  log: (message) => console.log(`[scheduler] ${message}`)
})
scheduler.start()

let modelsCache = { at: null, list: [], error: null }
let lastWarmup = null

async function refreshModels() {
  try {
    const list = await listModels(store.state.settings)
    modelsCache = { at: nowIso(), list, error: null }
  } catch (error) {
    modelsCache = { at: nowIso(), list: modelsCache.list || [], error: error.message }
  }
  broadcast('models', { models: modelsCache })
  return modelsCache
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body)
  })
  res.end(body)
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(html)
}

async function readForm(req, limit = 64 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw new Error('Request body is too large.')
    chunks.push(chunk)
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
}

function localDashboardData() {
  const state = store.state
  const day = dayKey()
  const sameDay = (value) => {
    if (!value) return false
    const date = new Date(value)
    return !Number.isNaN(date.getTime()) && dayKey(date) === day
  }
  const runsToday = state.runs.filter((run) => sameDay(run.startedAt))
  const appliedToday = state.applications
    .filter((item) => item.status === 'applied' && sameDay(item.submittedAt || item.createdAt))
    .map((item) => ({ ...item, submittedAt: item.submittedAt || item.createdAt }))
  const failedToday = state.jobs
    .filter((job) => ['failed', 'needs_attention'].includes(job.status) && sameDay(job.updatedAt))
    .map((job) => ({ ...job, updatedAt: job.updatedAt }))
  const processedByPlatform = {}
  for (const job of state.jobs) {
    if (!sameDay(job.lastProcessedAt)) continue
    processedByPlatform[job.platform] = (processedByPlatform[job.platform] || 0) + 1
  }
  const processed = Object.values(processedByPlatform).reduce((sum, count) => sum + count, 0)
  return {
    day,
    processed,
    processedByPlatform,
    counts: {
      processed,
      applied: appliedToday.length,
      failed: failedToday.length,
      runs: runsToday.length,
      openFailures: failedToday.length
    },
    appliedToday,
    failedToday,
    runsToday,
    patterns: [],
    failureEvents: [],
    batches: []
  }
}

async function dashboardData() {
  const base = {
    settings: store.state.settings,
    activeRun: runs.activeRun,
    batchRunning: scheduler.batchRunning,
    scheduler: scheduler.status(),
    generatedAt: nowIso(),
    dbReady: db.ready
  }
  if (!db.ready) {
    return {
      ...base,
      ...localDashboardData(),
      dbError: db.error || 'PostgreSQL is not connected.',
      localFallback: true
    }
  }
  try {
    const data = await db.getDashboard(dayKey())
    return { ...base, ...data, dbError: null, localFallback: false }
  } catch (error) {
    return {
      ...base,
      ...localDashboardData(),
      dbError: `Dashboard query failed: ${error.message}`,
      localFallback: true
    }
  }
}

async function readJson(req, limit = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limit) {
        reject(new Error('Request body is too large.'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('Invalid JSON body.'))
      }
    })
    req.on('error', reject)
  })
}

function statePayload() {
  const state = store.state
  return {
    profile: state.profile,
    settings: state.settings,
    jobs: state.jobs,
    applications: state.applications,
    runs: state.runs.map((run) => ({ ...run, logs: (run.logs || []).slice(-250) })),
    activeRun: runs.activeRun,
    models: modelsCache,
    lastWarmup,
    browser: browser.status(),
    profileStatus: profileCompleteness(state.profile),
    scheduler: scheduler.status(),
    dbReady: db.ready,
    server: {
      port: PORT,
      host: HOST,
      dataDir: store.dataDir,
      startedAt: SERVER_STARTED_AT
    }
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8'
}

async function serveFile(res, filePath) {
  try {
    const data = await readFile(filePath)
    const ext = path.extname(filePath).toLowerCase()
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-store' : 'public, max-age=300'
    })
    res.end(data)
  } catch {
    sendJson(res, 404, { error: 'Not found' })
  }
}

const SERVER_STARTED_AT = nowIso()

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const pathname = decodeURIComponent(url.pathname)

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        startedAt: SERVER_STARTED_AT,
        activeRun: Boolean(runs.current),
        browserConnected: browser.isConnected()
      })
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no'
      })
      res.write(': connected\n\n')
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      return sendJson(res, 200, statePayload())
    }

    if (req.method === 'PUT' && pathname === '/api/profile') {
      const body = await readJson(req)
      store.state.profile = normalizeProfile(body, store.state.profile)
      await store.saveNow()
      broadcast('state', {})
      return sendJson(res, 200, { profile: store.state.profile, profileStatus: profileCompleteness(store.state.profile) })
    }

    if (req.method === 'PUT' && pathname === '/api/settings') {
      const body = await readJson(req)
      store.state.settings = normalizeSettings(body, store.state.settings)
      await store.saveNow()
      broadcast('state', {})
      return sendJson(res, 200, { settings: store.state.settings })
    }

    if (req.method === 'POST' && pathname === '/api/resume') {
      const body = await readJson(req)
      const originalName = path.basename(String(body?.name || 'resume.pdf')).replace(/[^\w.\- ()]+/g, '_')
      const ext = path.extname(originalName).toLowerCase()
      if (!['.pdf', '.doc', '.docx', '.rtf', '.txt'].includes(ext)) {
        return sendJson(res, 400, { error: 'Resume must be a PDF, DOC, DOCX, RTF or TXT file.' })
      }
      const raw = String(body?.dataBase64 || '').replace(/^data:[^;]+;base64,/, '')
      if (!raw) return sendJson(res, 400, { error: 'No resume data received.' })
      const buffer = Buffer.from(raw, 'base64')
      if (!buffer.length) return sendJson(res, 400, { error: 'Resume file is empty.' })
      if (buffer.length > 12 * 1024 * 1024) return sendJson(res, 400, { error: 'Resume file must be under 12 MB.' })
      await mkdir(store.resumesDir, { recursive: true })
      const storedName = `resume-${Date.now()}${ext}`
      const target = path.join(store.resumesDir, storedName)
      await writeFile(target, buffer)
      const previous = store.state.settings.resumeFile
      store.state.settings.resumeFile = storedName
      store.state.settings.resumeName = originalName
      if (previous && previous !== storedName) {
        await unlink(path.join(store.resumesDir, previous)).catch(() => undefined)
      }
      await store.saveNow()
      broadcast('state', {})
      return sendJson(res, 200, {
        ok: true,
        resumeName: originalName,
        resumeFile: storedName,
        size: buffer.length
      })
    }

    if (req.method === 'POST' && pathname === '/api/browser/open') {
      const body = await readJson(req).catch(() => ({}))
      const result = await browser.openLogin(body?.platform || 'linkedin')
      broadcast('browser', { browser: browser.status() })
      return sendJson(res, 200, { ok: true, ...result, browser: browser.status() })
    }

    if (req.method === 'POST' && pathname === '/api/browser/check') {
      const body = await readJson(req).catch(() => ({}))
      const platforms = body?.platform ? [body.platform] : ['linkedin', 'naukri', 'indeed']
      const results = {}
      for (const platform of platforms) {
        results[platform] = await browser.checkPlatformLogin(platform)
      }
      store.state.settings.lastLogin = { ...(store.state.settings.lastLogin || {}), ...results }
      await store.saveNow()
      broadcast('login', { results })
      broadcast('state', {})
      return sendJson(res, 200, { ok: true, results, browser: browser.status() })
    }

    if (req.method === 'POST' && pathname === '/api/browser/close') {
      await browser.closeBrowser()
      broadcast('browser', { browser: browser.status() })
      return sendJson(res, 200, { ok: true, browser: browser.status() })
    }

    if (req.method === 'GET' && pathname === '/api/models') {
      const models = await refreshModels()
      return sendJson(res, 200, models)
    }

    if (req.method === 'POST' && pathname === '/api/ollama/warmup') {
      const body = await readJson(req).catch(() => ({}))
      const model = String(body?.model || store.state.settings.model || 'qwen2.5:7b')
      try {
        lastWarmup = { ...(await warmupModel({ settings: store.state.settings, model })), at: nowIso(), error: null }
        broadcast('warmup', { lastWarmup })
        return sendJson(res, 200, { ok: true, ...lastWarmup })
      } catch (error) {
        lastWarmup = { at: nowIso(), error: error.message, model }
        broadcast('warmup', { lastWarmup })
        return sendJson(res, 400, { ok: false, error: error.message })
      }
    }

    if (req.method === 'POST' && pathname === '/api/runs') {
      const body = await readJson(req).catch(() => ({}))
      try {
        const run = await runs.start(body)
        return sendJson(res, 200, { ok: true, run })
      } catch (error) {
        return sendJson(res, 400, { error: error.message })
      }
    }

    if (req.method === 'POST' && pathname === '/api/runs/stop') {
      const result = await runs.stop()
      return sendJson(res, 200, { ok: true, ...result })
    }

    if (req.method === 'POST' && pathname === '/api/interaction') {
      const body = await readJson(req).catch(() => ({}))
      try {
        const result = runs.respond(body?.id, body)
        return sendJson(res, 200, result)
      } catch (error) {
        return sendJson(res, 400, { error: error.message })
      }
    }

    if (req.method === 'POST' && pathname === '/api/history/clear') {
      if (runs.current) return sendJson(res, 409, { error: 'Stop the active run before clearing history.' })
      store.state.jobs = []
      store.state.applications = []
      store.state.runs = []
      await store.saveNow()
      broadcast('state', {})
      return sendJson(res, 200, { ok: true })
    }

    if (req.method === 'GET' && (pathname === '/dashboard' || pathname === '/dashboard/')) {
      return sendHtml(res, 200, dashboardPage(await dashboardData()))
    }

    if (req.method === 'GET' && pathname === '/dashboard/live') {
      return sendHtml(res, 200, dashboardLive(await dashboardData()))
    }

    if (req.method === 'POST' && pathname === '/dashboard/run') {
      let message
      try {
        const result = await scheduler.trigger({ trigger: 'manual' })
        message = result.started
          ? `Daily batch started: ${result.remaining} job(s) remaining toward ${result.target} per platform (${result.totalTarget} total).`
          : `Daily targets already met today (${Object.entries(result.processedByPlatform || {}).map(([id, count]) => `${id} ${count}/${result.target}`).join(', ') || `${result.processed}/${result.totalTarget}`}).`
      } catch (error) {
        message = error.message
      }
      return sendHtml(res, 200, dashboardLive(await dashboardData(), message))
    }

    if (req.method === 'POST' && pathname === '/dashboard/stop') {
      let message
      try {
        const result = await scheduler.stop()
        message = result.stopped || result.batchRunning ? 'Stop requested for the active run/batch.' : 'No active run or batch to stop.'
      } catch (error) {
        message = error.message
      }
      return sendHtml(res, 200, dashboardLive(await dashboardData(), message))
    }

    if (req.method === 'POST' && pathname.startsWith('/dashboard/retry/')) {
      const jobId = decodeURIComponent(pathname.slice('/dashboard/retry/'.length))
      const job = store.state.jobs.find((item) => item.id === jobId)
      let message
      if (!job) {
        message = 'Job not found.'
      } else if (!['failed', 'needs_attention'].includes(job.status)) {
        message = `Job is not failed or waiting for attention (${job.status}).`
      } else {
        job.retryRequested = true
        job.forceRetry = true
        job.retryCount = 0
        job.updatedAt = nowIso()
        await store.saveNow()
        await db.upsertJob(job).catch(() => undefined)
        if (runs.current || scheduler.batchRunning) {
          message = `Retry queued for ${job.title}; it will run next.`
        } else if (store.state.settings.applyMode === 'prepare') {
          message = 'Retry queued, but prepare-only mode will not submit.'
        } else {
          try {
            const settings = store.state.settings
            const platformConfig = {
              linkedin: job.platform === 'linkedin',
              naukri: job.platform === 'naukri',
              indeed: job.platform === 'indeed'
            }
            const run = await runs.start({
              keywords: settings.keywords,
              location: settings.location,
              platforms: platformConfig,
              maxJobs: 1,
              minScore: settings.minScore,
              applyMode: settings.applyMode,
              remote: settings.remote,
              easyApplyOnly: settings.easyApplyOnly,
              syncSettings: false
            })
            message = `Retry run started for ${job.title} (${run.id}).`
          } catch (error) {
            message = `Retry queued, but could not start a run: ${error.message}`
          }
        }
      }
      return sendHtml(res, 200, dashboardLive(await dashboardData(), message))
    }

    if (req.method === 'POST' && pathname === '/dashboard/config') {
      const form = await readForm(req)
      const current = store.state.settings
      store.state.settings = normalizeSettings(
        {
          ...current,
          dailyEnabled: form.has('dailyEnabled'),
          dailyTime: form.get('dailyTime') || current.dailyTime,
          dailyTarget: form.get('dailyTarget') || current.dailyTarget,
          locations: form.has('locations') ? form.get('locations') : current.locations,
          searchQueries: form.has('searchQueries') ? form.get('searchQueries') : current.searchQueries,
          minSalaryLpa: form.has('minSalaryLpa') ? form.get('minSalaryLpa') : current.minSalaryLpa,
          maxPostedAgeDays: form.has('maxPostedAgeDays') ? form.get('maxPostedAgeDays') : current.maxPostedAgeDays,
          parallelAgents: form.get('parallelAgents') || current.parallelAgents,
          skipCompanies: form.has('skipCompanies') ? form.get('skipCompanies') : current.skipCompanies,
          autoRetryFailed: form.has('autoRetryFailed')
        },
        current
      )
      await store.saveNow()
      broadcast('state', {})
      return sendHtml(res, 200, dashboardLive(await dashboardData(), 'Daily scheduler settings saved.'))
    }

    if (req.method === 'GET' && pathname.startsWith('/screenshots/')) {
      const name = path.basename(pathname.slice('/screenshots/'.length))
      return serveFile(res, path.join(store.screenshotsDir, name))
    }

    if (req.method === 'GET' && pathname === '/vendor/htmx.min.js') {
      return serveFile(res, path.join(PUBLIC_DIR, 'vendor', 'htmx.min.js'))
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'index.html'))
    }
    if (req.method === 'GET' && (pathname === '/app.js' || pathname === '/styles.css')) {
      return serveFile(res, path.join(PUBLIC_DIR, path.basename(pathname)))
    }
    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204)
      return res.end()
    }

    sendJson(res, 404, { error: 'Not found' })
  } catch (error) {
    if (!res.headersSent) sendJson(res, 500, { error: error.message || 'Server error' })
    else res.end()
  }
})

const heartbeat = setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(': ping\n\n')
    } catch {
      sseClients.delete(res)
    }
  }
}, 20000)

server.listen(PORT, HOST, () => {
  console.log(`JobPilot listening on http://${HOST}:${PORT}`)
  refreshModels().catch(() => undefined)
})

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`Received ${signal}, shutting down...`)
  clearInterval(heartbeat)
  scheduler.stopTimer()
  try {
    await runs.stop()
  } catch {}
  await store.flush().catch(() => undefined)
  await browser.closeBrowser().catch(() => undefined)
  await db.close().catch(() => undefined)
  for (const res of sseClients) {
    try {
      res.end()
    } catch {}
  }
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('uncaughtException', (error) => {
  console.error('[uncaughtException]', error)
})
process.on('unhandledRejection', (error) => {
  console.error('[unhandledRejection]', error)
})
