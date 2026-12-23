const $ = (sel, root = document) => root.querySelector(sel)
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel))

const MODEL_DEFAULT = 'qwen2.5:7b'

const els = {}
let state = null
let activeRun = null
let lastRun = null
let pending = null
let currentView = 'run'
let profileDirty = false
let profileSignature = ''
let runFormFilled = false
let llmDirty = false
let interactionRenderedId = null
let interactionSubmitting = false
let logRunId = null
let logRendered = 0
let warmupBusy = false
let refreshing = false
let refreshQueued = false
let refreshTimer = null
let toastTimer = null
let eventSource = null

const VIEW_META = {
  run: {
    title: 'Run agent',
    subtitle: 'Find relevant jobs, score fit with your local model, and apply with your logged-in browser session.'
  },
  profile: {
    title: 'Profile & resume',
    subtitle: 'The agent only uses these facts to score jobs, answer screening questions and write cover notes.'
  },
  applications: {
    title: 'Applications',
    subtitle: 'Track every submission attempt and anything that needs your attention.'
  },
  settings: {
    title: 'Settings',
    subtitle: 'Choose your local Ollama model, manage browser logins and review how the agent stays safe.'
  }
}

const RUN_STATUS_LABELS = {
  idle: 'Idle',
  running: 'Running',
  waiting: 'Waiting for you',
  completed: 'Completed',
  stopped: 'Stopped',
  needs_login: 'Login needed',
  failed: 'Failed'
}

const JOB_STATUS_LABELS = {
  discovered: 'Queued',
  evaluating: 'Scoring',
  matched: 'Matched',
  prepared: 'Prepared',
  applying: 'Applying',
  waiting: 'Waiting',
  applied: 'Applied',
  skipped: 'Skipped',
  low_score: 'Low score',
  needs_attention: 'Needs attention',
  failed: 'Failed'
}

const MODE_LABELS = {
  review: 'Review before submit',
  auto: 'Auto-submit',
  prepare: 'Prepare only'
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]))
}

function safeUrl(value) {
  if (!value) return ''
  try {
    const url = new URL(String(value), window.location.origin)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href
  } catch {}
  return ''
}

function platformLabel(id) {
  if (id === 'linkedin') return 'LinkedIn'
  if (id === 'naukri') return 'Naukri'
  if (id === 'indeed') return 'Indeed'
  return id ? String(id) : 'Platform'
}

function modeLabel(mode) {
  return MODE_LABELS[mode] || mode || 'Review before submit'
}

function fmtClock(iso) {
  const date = iso ? new Date(iso) : new Date()
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

function fmtDateTime(iso) {
  const date = iso ? new Date(iso) : null
  if (!date || Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
}

function relativeTime(iso) {
  const date = iso ? new Date(iso) : null
  if (!date || Number.isNaN(date.getTime())) return ''
  const diff = Date.now() - date.getTime()
  if (diff < 60_000) return 'just now'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
  return `${Math.floor(diff / 86_400_000)}d ago`
}

function scoreClass(score) {
  if (score === null || score === undefined || Number.isNaN(Number(score))) return 'none'
  const value = Number(score)
  if (value >= 80) return 'high'
  if (value >= 65) return 'medium'
  return 'low'
}

function toast(message, tone = '') {
  if (!els.toast) return
  els.toast.textContent = message
  els.toast.className = `toast${tone ? ` ${tone}` : ''}`
  els.toast.classList.remove('hidden')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 5000)
}

async function api(path, { method = 'GET', body } = {}) {
  const options = { method, headers: {} }
  if (body !== undefined) {
    options.headers['content-type'] = 'application/json'
    options.body = JSON.stringify(body)
  }
  const response = await fetch(path, options)
  let data = null
  try {
    data = await response.json()
  } catch {}
  if (!response.ok) {
    throw new Error(data?.error || `Request failed (${response.status})`)
  }
  return data
}

function cacheElements() {
  const ids = [
    'server-meta', 'view-title', 'view-subtitle', 'toast',
    'pill-llm', 'pill-llm-text', 'pill-browser', 'pill-browser-text', 'pill-profile', 'pill-profile-text',
    'app-count', 'setup-banner',
    'run-form', 'run-keywords', 'run-location', 'run-linkedin', 'run-naukri', 'run-indeed', 'run-max',
    'run-min-score', 'run-min-score-val', 'run-mode', 'run-mode-hint', 'run-remote', 'run-easy',
    'start-run-btn', 'stop-run-btn', 'run-form-hint', 'run-model-chip',
    'active-run-status', 'active-run-empty', 'active-run-body', 'active-run-meta', 'run-stats',
    'interaction-panel', 'log-list', 'log-count',
    'jobs-list', 'jobs-summary',
    'resume-chip', 'resume-current', 'resume-file', 'resume-meta', 'profile-percent', 'profile-progress-fill',
    'profile-missing', 'add-answer-btn', 'screening-answers', 'save-profile-btn', 'profile-save-hint',
    'applications-list', 'applications-summary',
    'set-model', 'set-ollama-url', 'save-llm-btn', 'refresh-models-btn', 'warmup-btn', 'use-llm-btn',
    'warmup-status', 'ollama-chip', 'open-linkedin-btn', 'open-naukri-btn', 'open-indeed-btn', 'check-login-btn',
    'close-browser-btn', 'login-status', 'browser-chip', 'data-dir', 'clear-history-btn'
  ]
  for (const id of ids) els[id] = document.getElementById(id)
}

/* ---------- Navigation ---------- */

function switchView(view) {
  if (!VIEW_META[view]) return
  currentView = view
  for (const button of $$('.nav-item')) {
    button.classList.toggle('active', button.dataset.view === view)
  }
  for (const section of $$('.view')) {
    section.classList.toggle('hidden', section.id !== `view-${view}`)
  }
  els['view-title'].textContent = VIEW_META[view].title
  els['view-subtitle'].textContent = VIEW_META[view].subtitle
  if (view === 'profile') renderProfile()
  if (view === 'settings') renderSettings()
  if (view === 'run') renderActiveRun()
}

/* ---------- State loading ---------- */

function scheduleRefresh(delay = 120) {
  if (refreshTimer) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    refreshState().catch(() => undefined)
  }, delay)
}

async function refreshState() {
  if (refreshing) {
    refreshQueued = true
    return
  }
  refreshing = true
  try {
    const payload = await api('/api/state')
    applyState(payload)
  } catch (error) {
    if (els['server-meta']) els['server-meta'].textContent = 'Server unreachable — is JobPilot running?'
    throw error
  } finally {
    refreshing = false
    if (refreshQueued) {
      refreshQueued = false
      scheduleRefresh(40)
    }
  }
}

function applyState(payload) {
  state = payload
  if (!state.browser) state.browser = {}
  if (!state.models) state.models = { list: [], error: null }
  if (state.activeRun) {
    activeRun = state.activeRun
    pending = activeRun.pending || null
  } else {
    activeRun = null
    pending = null
  }
  if (!pending) interactionRenderedId = null
  if (lastRun && (!state.runs[0] || state.runs[0].id !== lastRun.id)) lastRun = null
  renderAll()
}

function renderAll() {
  if (!state) return
  renderHeader()
  renderSetupBanner()
  renderRunForm()
  renderActiveRun()
  renderJobs()
  renderProfile()
  renderApplications()
  renderSettings()
}

/* ---------- Header & banner ---------- */

function setPill(id, textId, tone, text, title = '') {
  const pill = els[id]
  const label = els[textId]
  if (!pill || !label) return
  pill.className = `pill${tone ? ` ${tone}` : ''}`
  label.textContent = text
  pill.title = title || text
}

function renderHeader() {
  if (!state) return
  const settings = state.settings || {}
  const models = state.models || { list: [], error: null }
  const modelName = settings.model || MODEL_DEFAULT
  if (models.error) {
    setPill('pill-llm', 'pill-llm-text', 'bad', 'Ollama offline', models.error)
  } else if ((models.list || []).some((model) => model.name === modelName)) {
    setPill('pill-llm', 'pill-llm-text', 'ok', modelName, 'Local Ollama model is ready')
  } else if ((models.list || []).length) {
    setPill('pill-llm', 'pill-llm-text', 'warn', `${modelName} (missing)`, 'Model is not in the Ollama model list')
  } else {
    setPill('pill-llm', 'pill-llm-text', 'warn', modelName, 'Ollama model list has not loaded yet')
  }

  const browser = state.browser || {}
  if (browser.connected) {
    setPill(
      'pill-browser',
      'pill-browser-text',
      browser.headless ? 'warn' : 'ok',
      browser.headless ? 'Browser (headless)' : 'Browser ready',
      browser.headless ? 'Browser is running headless; sign-in pages will not be visible' : 'Browser session is open'
    )
  } else if (browser.lastError) {
    setPill('pill-browser', 'pill-browser-text', 'bad', 'Browser error', browser.lastError)
  } else {
    setPill('pill-browser', 'pill-browser-text', 'warn', 'Browser idle', 'Browser starts automatically when needed')
  }

  const ps = state.profileStatus || { percent: 0, missing: [] }
  if (ps.percent >= 100) {
    setPill('pill-profile', 'pill-profile-text', 'ok', 'Profile ready', 'All profile checks passed')
  } else if (ps.percent > 0) {
    setPill('pill-profile', 'pill-profile-text', 'warn', `Profile ${ps.percent}%`, `Missing: ${(ps.missing || []).join(', ')}`)
  } else {
    setPill('pill-profile', 'pill-profile-text', 'bad', 'Profile empty', 'Complete the profile before starting a run')
  }

  const server = state.server || {}
  if (els['server-meta']) {
    const started = server.startedAt ? ` · up since ${fmtDateTime(server.startedAt)}` : ''
    els['server-meta'].textContent = `http://${server.host || '127.0.0.1'}:${server.port || 4310}${started}`
  }
}

function renderSetupBanner() {
  if (!state) return
  const banner = els['setup-banner']
  const steps = []
  const ps = state.profileStatus || { percent: 0, missing: [] }
  if (ps.percent < 100) {
    const missing = (ps.missing || []).length ? ` — missing ${ps.missing.join(', ')}` : ''
    steps.push({ text: `Complete your profile${missing}`, label: 'Open profile', view: 'profile' })
  }
  if (!state.settings?.resumeFile) {
    steps.push({ text: 'Upload your resume (PDF, DOC or DOCX)', label: 'Open profile', view: 'profile' })
  }
  const enabledPlatforms = Object.entries(state.settings?.platforms || {})
    .filter(([, enabled]) => enabled)
    .map(([id]) => id)
  const lastLogin = state.settings?.lastLogin || {}
  const notLoggedIn = enabledPlatforms.filter((id) => !lastLogin[id]?.loggedIn)
  if (notLoggedIn.length) {
    steps.push({
      text: `Sign in to ${notLoggedIn.map(platformLabel).join(' and ')} in the browser`,
      label: 'Open settings',
      view: 'settings'
    })
  }
  if (!steps.length) {
    banner.classList.add('hidden')
    banner.innerHTML = ''
    return
  }
  banner.classList.remove('hidden')
  banner.innerHTML = `
    <h3>Before you start</h3>
    <div class="setup-steps">
      ${steps.map((step, index) => `
        <div class="setup-step">
          <div class="step-copy"><span class="step-num">${index + 1}</span><span>${esc(step.text)}</span></div>
          <button type="button" class="btn ghost small" data-goto="${esc(step.view)}">${esc(step.label)}</button>
        </div>`).join('')}
    </div>`
}

/* ---------- Run form & active run ---------- */

function updateMinScoreLabel() {
  els['run-min-score-val'].textContent = els['run-min-score'].value
}

function updateModeHint() {
  const mode = els['run-mode'].value
  const hints = {
    review: 'The agent fills the form and pauses so you can approve the final submit.',
    auto: 'Matched applications are filled and submitted automatically without pausing at the final gate.',
    prepare: 'No applications are submitted. You get scores, cover notes and a prepared list.'
  }
  els['run-mode-hint'].textContent = hints[mode] || ''
}

function renderRunModelChip() {
  if (!state || !els['run-model-chip']) return
  els['run-model-chip'].textContent = `Local model · ${state.settings?.model || MODEL_DEFAULT}`
  els['run-model-chip'].className = 'chip accent'
}

function renderRunForm() {
  if (!state) return
  renderRunModelChip()
  if (!runFormFilled) {
    const settings = state.settings || {}
    els['run-keywords'].value = settings.keywords || 'Software Engineer'
    els['run-location'].value = settings.location || ''
    els['run-linkedin'].checked = settings.platforms?.linkedin !== false
    els['run-naukri'].checked = settings.platforms?.naukri !== false
    els['run-indeed'].checked = settings.platforms?.indeed !== false
    els['run-max'].value = settings.maxJobsPerRun || 5
    els['run-min-score'].value = settings.minScore ?? 65
    els['run-mode'].value = settings.applyMode || 'auto'
    els['run-remote'].checked = Boolean(settings.remote)
    els['run-easy'].checked = settings.easyApplyOnly !== false
    updateMinScoreLabel()
    updateModeHint()
    runFormFilled = true
  }
}

function renderRunMeta(run) {
  const config = run.config || {}
  const platforms = Object.entries(config.platforms || {})
    .filter(([, enabled]) => enabled)
    .map(([id]) => platformLabel(id))
    .join(' + ')
  const parts = [
    `<span><strong>${esc(config.keywords || '')}</strong> in ${esc(config.location || 'Anywhere')}</span>`,
    `<span>Platforms: <strong>${esc(platforms || '—')}</strong></span>`,
    `<span>Mode: <strong>${esc(modeLabel(config.applyMode))}</strong></span>`,
    `<span>Started: <strong>${esc(fmtDateTime(run.startedAt))}</strong></span>`
  ]
  if (run.endedAt) parts.push(`<span>Ended: <strong>${esc(fmtDateTime(run.endedAt))}</strong></span>`)
  if (run.error) parts.push(`<span style="color:var(--amber)">${esc(run.error)}</span>`)
  els['active-run-meta'].innerHTML = parts.join('')
}

function renderStats(stats) {
  const s = stats || {}
  const cards = [
    ['Discovered', s.discovered || 0, ''],
    ['Evaluated', s.evaluated || 0, 'blue'],
    ['Matched', s.matched || 0, 'blue'],
    ['Applied', s.applied || 0, 'accent'],
    ['Skipped', s.skipped || 0, ''],
    ['Needs attention', s.needsAttention || 0, 'amber'],
    ['Failed', s.failed || 0, 'rose']
  ]
  els['run-stats'].innerHTML = cards
    .map(([label, value, tone]) => `
      <div class="stat${tone ? ` ${tone}` : ''}">
        <div class="stat-value">${esc(value)}</div>
        <div class="stat-label">${esc(label)}</div>
      </div>`)
    .join('')
}

function renderActiveRun() {
  if (!state) return
  const displayRun = activeRun || lastRun || state.runs?.[0] || null
  const status = activeRun ? activeRun.status : (displayRun?.status || 'idle')
  const statusEl = els['active-run-status']
  statusEl.textContent = RUN_STATUS_LABELS[status] || status
  statusEl.className = `run-status ${status}`

  const running = Boolean(activeRun)
  els['start-run-btn'].disabled = running
  els['start-run-btn'].textContent = running ? 'Run in progress' : 'Start run'
  els['stop-run-btn'].classList.toggle('hidden', !running)
  els['stop-run-btn'].disabled = false
  els['stop-run-btn'].textContent = 'Stop run'
  els['run-form-hint'].textContent = running
    ? 'You can keep this tab open — the run pauses whenever it needs a sign-in or an answer.'
    : ''

  els['active-run-empty'].classList.toggle('hidden', Boolean(displayRun))
  els['active-run-body'].classList.toggle('hidden', !displayRun)

  if (!displayRun) {
    logRunId = null
    logRendered = 0
    els['log-list'].innerHTML = ''
    els['log-count'].textContent = ''
    renderInteraction()
    return
  }

  renderRunMeta(displayRun)
  renderStats(displayRun.stats)
  renderInteraction()
  syncLogs(displayRun)
}

/* ---------- Interaction panel ---------- */

function renderInteraction() {
  const panel = els['interaction-panel']
  if (!panel) return
  if (!pending) {
    panel.classList.add('hidden')
    panel.innerHTML = ''
    interactionRenderedId = null
    interactionSubmitting = false
    return
  }
  panel.classList.remove('hidden')
  if (interactionRenderedId === pending.id) return
  interactionRenderedId = pending.id
  interactionSubmitting = false
  panel.classList.toggle('answer', pending.type === 'question')

  const job = pending.job
    ? `<div class="interaction-job">${esc(pending.job.title || '')}${pending.job.company ? ` · ${esc(pending.job.company)}` : ''}${pending.job.platform ? ` · ${esc(platformLabel(pending.job.platform))}` : ''}</div>`
    : ''
  const shot = pending.screenshot
    ? `<div class="interaction-shot"><img src="${esc(safeUrl(pending.screenshot))}" alt="Current application screen" /></div>`
    : ''

  if (pending.type === 'question') {
    const options = Array.isArray(pending.field?.options) ? pending.field.options : []
    const optionButtons = options.length
      ? `<div class="interaction-actions">${options.map((option) => `<button type="button" class="btn ghost small" data-answer-option="${esc(option)}">${esc(option)}</button>`).join('')}</div>`
      : ''
    const kindHint = pending.field?.kind === 'select' || pending.field?.kind === 'radio'
      ? `<div class="interaction-note">Choose one of: ${esc(options.join(', ') || 'the available options')} — click an option or type it below.</div>`
      : ''
    panel.innerHTML = `
      <div class="interaction-head">
        <span class="interaction-title">${esc(pending.title || 'Answer needed')}</span>
        <span class="chip blue">Question</span>
      </div>
      <div class="interaction-message">${esc(pending.message || pending.field?.label || '')}</div>
      ${job}
      ${kindHint}
      ${optionButtons}
      <div class="interaction-answer-row">
        <input id="interaction-answer" type="text" placeholder="Type your answer..." autocomplete="off" />
        <button type="button" class="btn primary" data-interaction-action="answer">Submit answer</button>
      </div>
      ${shot}
      <div class="interaction-note">The local model could not answer this confidently from your profile. Your answer is used only for this form.</div>
      <div class="interaction-actions">
        <button type="button" class="btn danger small" data-interaction-action="skip">Skip this job</button>
      </div>`
    const input = panel.querySelector('#interaction-answer')
    if (input) {
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          const value = input.value.trim()
          if (!value) return toast('Enter an answer first.', 'warn')
          submitInteraction('answer', value)
        }
      })
      setTimeout(() => input.focus(), 30)
    }
  } else {
    panel.innerHTML = `
      <div class="interaction-head">
        <span class="interaction-title">${esc(pending.title || 'Ready to submit')}</span>
        <span class="chip amber">Needs approval</span>
      </div>
      <div class="interaction-message">${esc(pending.message || 'The form is filled and waiting for your approval to submit.')}</div>
      ${job}
      ${shot}
      <div class="interaction-actions">
        <button type="button" class="btn primary" data-interaction-action="approve">${esc(pending.buttonLabel || 'Approve and submit')}</button>
        <button type="button" class="btn danger" data-interaction-action="skip">Skip this job</button>
      </div>
      <div class="interaction-note">Review the screenshot and the browser window before approving. Nothing is submitted until you click approve.</div>`
  }
}

async function submitInteraction(action, value) {
  if (!pending || interactionSubmitting) return
  interactionSubmitting = true
  const id = pending.id
  const buttons = $$('button', els['interaction-panel'])
  for (const button of buttons) button.disabled = true
  try {
    await api('/api/interaction', { method: 'POST', body: { id, action, value } })
    pending = null
    interactionRenderedId = null
    interactionSubmitting = false
    renderInteraction()
    toast(action === 'approve' ? 'Approved — submitting application.' : action === 'answer' ? 'Answer sent.' : 'Skipping this job.', 'ok')
  } catch (error) {
    interactionSubmitting = false
    for (const button of buttons) button.disabled = false
    toast(error.message, 'bad')
  }
}

/* ---------- Logs ---------- */

function appendLogLine(entry) {
  if (!entry || !els['log-list']) return
  const list = els['log-list']
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 50
  const line = document.createElement('div')
  const level = String(entry.level || 'info').toLowerCase()
  line.className = `log-line ${level}`
  line.innerHTML = `<span class="log-time">${esc(fmtClock(entry.at))}</span><span class="log-level">${esc(level)}</span><span class="log-msg">${esc(entry.message || '')}</span>`
  list.appendChild(line)
  while (list.children.length > 500) list.removeChild(list.firstChild)
  if (nearBottom) list.scrollTop = list.scrollHeight
}

function updateLogCount(count) {
  if (els['log-count']) els['log-count'].textContent = count ? `${count} line${count === 1 ? '' : 's'}` : ''
}

function syncLogs(run) {
  const logs = Array.isArray(run.logs) ? run.logs : []
  const switched = logRunId !== run.id
  if (switched) {
    logRunId = run.id
    logRendered = 0
    els['log-list'].innerHTML = ''
  }
  if (logs.length < logRendered) {
    logRendered = 0
    els['log-list'].innerHTML = ''
  }
  for (let index = logRendered; index < logs.length; index += 1) {
    appendLogLine(logs[index])
  }
  logRendered = logs.length
  updateLogCount(logRendered)
  if (switched && logs.length) els['log-list'].scrollTop = els['log-list'].scrollHeight
}

function handleLogEvent(runId, entry) {
  if (!activeRun || activeRun.id !== runId || !entry) return
  if (!Array.isArray(activeRun.logs)) activeRun.logs = []
  activeRun.logs.push(entry)
  if (activeRun.logs.length > 800) activeRun.logs = activeRun.logs.slice(-600)
  if (logRunId === runId && logRendered === activeRun.logs.length - 1) {
    appendLogLine(entry)
    logRendered = activeRun.logs.length
    updateLogCount(logRendered)
  } else {
    syncLogs(activeRun)
  }
}

/* ---------- Jobs ---------- */

function jobCardHtml(job) {
  const statusKey = job.status || 'discovered'
  const statusLabel = JOB_STATUS_LABELS[statusKey] || statusKey
  const tone = scoreClass(job.score)
  const scoreText = job.score === null || job.score === undefined
    ? (statusKey === 'evaluating' ? '…' : '—')
    : job.score
  const url = safeUrl(job.url)
  const shot = safeUrl(job.screenshot)
  const reasons = (job.reasons || []).map((reason) => `<span class="reason">${esc(reason)}</span>`).join('')
  const missing = (job.missingSkills || []).length
    ? `<div class="job-detail-row"><strong>Gaps:</strong> ${esc(job.missingSkills.join(', '))}</div>`
    : ''
  const description = String(job.description || '')
  const descriptionBlock = description
    ? `<div class="job-detail-row">${esc(description.slice(0, 1400))}${description.length > 1400 ? '…' : ''}</div>`
    : ''
  const hasDetails = Boolean(job.coverNote || missing || descriptionBlock)
  const details = hasDetails
    ? `<details class="job-details"><summary>Cover note, gaps &amp; description</summary>${job.coverNote ? `<p class="cover-note">${esc(job.coverNote)}</p>` : ''}${missing}${descriptionBlock}</details>`
    : ''
  const extra = [job.salary, job.experience, job.posted].filter(Boolean).map((value) => esc(value)).join(' · ')
  const links = [
    url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open job</a>` : '',
    shot ? `<a href="${esc(shot)}" target="_blank" rel="noopener noreferrer">Screenshot</a>` : ''
  ].filter(Boolean).join('')
  const message = job.error && statusKey !== 'applied'
    ? `<span class="job-message">${esc(job.error)}</span>`
    : (job.note ? `<span>${esc(job.note)}</span>` : `<span>Updated ${esc(relativeTime(job.updatedAt))}</span>`)

  return `
    <article class="job-card">
      <div class="job-top">
        <div class="job-score ${tone}">${esc(scoreText)}</div>
        <div class="job-main">
          <div class="job-badges">
            <span class="badge ${esc(job.platform || '')}">${esc(platformLabel(job.platform))}</span>
            <span class="badge status-${esc(statusKey)}">${esc(statusLabel)}</span>
            ${job.verdict ? `<span class="badge">Model: ${esc(job.verdict)}</span>` : ''}
          </div>
          <h3 class="job-title">${esc(job.title || 'Untitled role')}</h3>
          <div class="job-sub">${esc(job.company || 'Unknown company')}${job.location ? ` · ${esc(job.location)}` : ''}</div>
          ${extra ? `<div class="job-extra">${extra}</div>` : ''}
        </div>
      </div>
      ${reasons ? `<div class="job-reasons">${reasons}</div>` : ''}
      ${details}
      <div class="job-foot">
        ${message}
        <div class="job-links">${links}</div>
      </div>
    </article>`
}

function renderJobs() {
  if (!state) return
  const jobs = [...(state.jobs || [])].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  const applied = jobs.filter((job) => job.status === 'applied').length
  const attention = jobs.filter((job) => job.status === 'needs_attention').length
  els['jobs-summary'].textContent = jobs.length
    ? `${jobs.length} job${jobs.length === 1 ? '' : 's'} · ${applied} applied${attention ? ` · ${attention} need attention` : ''}`
    : ''
  if (!jobs.length) {
    els['jobs-list'].innerHTML = '<div class="empty-state">Jobs will appear here once a run starts.</div>'
    return
  }
  els['jobs-list'].innerHTML = jobs.slice(0, 120).map(jobCardHtml).join('')
}

/* ---------- Profile ---------- */

function profileSignatureOf(profile) {
  try {
    return JSON.stringify(profile || {})
  } catch {
    return ''
  }
}

function setProfileHint(text) {
  if (els['profile-save-hint']) els['profile-save-hint'].textContent = text
}

function addScreeningRow(question = '', answer = '', focus = false) {
  const list = els['screening-answers']
  const empty = list.querySelector('.screening-empty')
  if (empty && list.querySelector('.screening-row')) empty.remove()
  if (!list.querySelector('.screening-row')) list.innerHTML = ''
  const row = document.createElement('div')
  row.className = 'screening-row'
  row.innerHTML = `
    <input class="sa-question" type="text" placeholder="Question keyword (e.g. notice period)" value="${esc(question)}" />
    <input class="sa-answer" type="text" placeholder="Your answer (e.g. 30 days)" value="${esc(answer)}" />
    <button type="button" class="btn ghost small sa-remove">Remove</button>`
  row.querySelector('.sa-remove').addEventListener('click', () => {
    row.remove()
    profileDirty = true
    setProfileHint('Unsaved changes')
    if (!list.querySelector('.screening-row')) {
      list.innerHTML = '<div class="screening-empty">No saved screening answers yet.</div>'
    }
  })
  list.appendChild(row)
  if (focus) row.querySelector('.sa-question').focus()
}

function populateProfile(profile) {
  for (const input of $$('[data-profile-key]')) {
    const key = input.dataset.profileKey
    input.value = profile?.[key] ?? ''
  }
  const list = els['screening-answers']
  list.innerHTML = ''
  const answers = Array.isArray(profile?.screeningAnswers) ? profile.screeningAnswers : []
  if (!answers.length) {
    list.innerHTML = '<div class="screening-empty">No saved screening answers yet.</div>'
    return
  }
  for (const item of answers) addScreeningRow(item.question || '', item.answer || '')
}

function collectProfile() {
  const profile = {}
  for (const input of $$('[data-profile-key]')) {
    profile[input.dataset.profileKey] = input.value.trim()
  }
  profile.screeningAnswers = $$('#screening-answers .screening-row')
    .map((row) => ({
      question: row.querySelector('.sa-question')?.value.trim() || '',
      answer: row.querySelector('.sa-answer')?.value.trim() || ''
    }))
    .filter((item) => item.question && item.answer)
  return profile
}

function renderProfileMeta() {
  if (!state) return
  const settings = state.settings || {}
  const ps = state.profileStatus || { percent: 0, missing: [] }
  const resumeName = settings.resumeName || ''
  els['resume-chip'].textContent = settings.resumeFile ? (resumeName || 'Resume uploaded') : 'No file'
  els['resume-chip'].className = `chip${settings.resumeFile ? ' accent' : ''}`
  els['resume-current'].innerHTML = settings.resumeFile
    ? `Current file: <strong>${esc(resumeName || settings.resumeFile)}</strong> · stored locally`
    : 'No resume uploaded yet.'

  els['profile-percent'].textContent = `${ps.percent || 0}%`
  els['profile-percent'].className = `chip${ps.percent >= 100 ? ' accent' : ''}`
  els['profile-progress-fill'].style.width = `${ps.percent || 0}%`
  const missing = ps.missing || []
  els['profile-missing'].innerHTML = missing.length
    ? missing.map((item) => `<span class="missing-chip">${esc(item)}</span>`).join('')
    : '<span class="chip accent">All profile checks passed</span>'
}

function renderProfile() {
  if (!state) return
  const sig = profileSignatureOf(state.profile)
  if (!profileDirty || sig !== profileSignature) {
    populateProfile(state.profile)
    profileSignature = sig
    profileDirty = false
    setProfileHint('')
  }
  renderProfileMeta()
}

async function saveProfile() {
  const button = els['save-profile-btn']
  const profile = collectProfile()
  button.disabled = true
  setProfileHint('Saving...')
  try {
    const response = await api('/api/profile', { method: 'PUT', body: profile })
    state.profile = response.profile
    state.profileStatus = response.profileStatus
    profileDirty = false
    profileSignature = profileSignatureOf(response.profile)
    renderProfile()
    renderHeader()
    renderSetupBanner()
    if (typeof response.profileStatus?.percent === 'number') {
      toast(`Profile saved (${response.profileStatus.percent}% complete).`, 'ok')
    } else {
      toast('Profile saved.', 'ok')
    }
  } catch (error) {
    setProfileHint(`Save failed: ${error.message}`)
    toast(error.message, 'bad')
  } finally {
    button.disabled = false
  }
}

function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('Could not read the file.'))
    reader.readAsDataURL(file)
  })
}

async function uploadResume(file) {
  if (!file) return
  if (file.size > 12 * 1024 * 1024) {
    toast('Resume must be under 12 MB.', 'bad')
    return
  }
  els['resume-meta'].textContent = `Uploading ${file.name}...`
  try {
    const dataBase64 = await readFileBase64(file)
    const response = await api('/api/resume', { method: 'POST', body: { name: file.name, dataBase64 } })
    els['resume-meta'].textContent = `Uploaded ${response.resumeName} (${Math.max(1, Math.round((response.size || 0) / 1024))} KB)`
    toast('Resume uploaded.', 'ok')
    await refreshState()
  } catch (error) {
    els['resume-meta'].textContent = `Upload failed: ${error.message}`
    toast(error.message, 'bad')
  }
}

/* ---------- Applications ---------- */

function renderApplications() {
  if (!state) return
  const apps = state.applications || []
  const submitted = apps.filter((item) => item.status === 'applied').length
  els['app-count'].textContent = String(apps.length)
  els['applications-summary'].textContent = apps.length
    ? `${apps.length} record${apps.length === 1 ? '' : 's'} · ${submitted} submitted`
    : ''
  if (!apps.length) {
    els['applications-list'].innerHTML = '<div class="empty-state">No applications yet. Start a run to see results here.</div>'
    return
  }
  els['applications-list'].innerHTML = apps.map((item) => {
    const statusKey = item.status || 'needs_attention'
    const label = JOB_STATUS_LABELS[statusKey] || statusKey
    const url = safeUrl(item.url)
    const shot = safeUrl(item.screenshot)
    const links = [
      url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open job</a>` : '',
      shot ? `<a href="${esc(shot)}" target="_blank" rel="noopener noreferrer">Screenshot</a>` : ''
    ].filter(Boolean).join('')
    return `
      <div class="application-row">
        <div class="application-top">
          <div>
            <div class="application-title">${esc(item.title || 'Untitled role')}</div>
            <div class="application-sub">${esc(item.company || 'Unknown company')} · ${esc(platformLabel(item.platform))}${item.score !== null && item.score !== undefined ? ` · Match ${esc(item.score)}` : ''}</div>
          </div>
          <span class="badge status-${esc(statusKey)}">${esc(label)}</span>
        </div>
        ${item.note ? `<div class="application-note">${esc(item.note)}</div>` : ''}
        <div class="application-meta">
          <span>${esc(modeLabel(item.mode))}</span>
          <span>${item.submittedAt ? `Submitted ${esc(fmtDateTime(item.submittedAt))}` : 'Not submitted'}</span>
          ${item.verified ? '<span>Submission confirmed</span>' : ''}
        </div>
        ${links ? `<div class="job-links" style="margin-top:8px">${links}</div>` : ''}
      </div>`
  }).join('')
}

/* ---------- Settings ---------- */

function renderWarmup() {
  if (!state || warmupBusy) return
  const box = els['warmup-status']
  const last = state.lastWarmup
  if (!last) {
    box.className = 'inline-status'
    box.textContent = 'Warm up loads the model into memory so the first job evaluation is fast. Cold loads can take 10–120 seconds.'
    return
  }
  if (last.error) {
    box.className = 'inline-status bad'
    box.textContent = `Warm-up failed: ${last.error}`
    return
  }
  const seconds = last.elapsedMs ? (last.elapsedMs / 1000).toFixed(1) : '?'
  const loadSeconds = last.loadMs ? (last.loadMs / 1000).toFixed(1) : '?'
  box.className = 'inline-status ok'
  box.textContent = `Model ${last.model || ''} is ready (${seconds}s total, ${loadSeconds}s load). Reply: ${last.response || 'ok'}. Last warmed ${relativeTime(last.at)}.`
}

function renderModels(force = false) {
  if (!state) return
  const cache = state.models || { list: [], error: null }
  const settings = state.settings || {}
  const saved = settings.model || MODEL_DEFAULT
  const list = cache.list || []
  const names = list.map((model) => model.name)
  if (saved && !names.includes(saved)) names.unshift(saved)
  if (!names.length) names.push(saved)
  const signature = JSON.stringify([names, saved])
  const select = els['set-model']
  if (force || select.dataset.sig !== signature) {
    const previous = llmDirty ? select.value : saved
    select.innerHTML = names.map((name) => {
      const info = list.find((model) => model.name === name)
      const meta = info ? [info.parameterSize, info.quantization].filter(Boolean).join(' ') : 'not in Ollama list'
      return `<option value="${esc(name)}">${esc(name)}${meta ? ` — ${esc(meta)}` : ''}</option>`
    }).join('')
    select.value = names.includes(previous) ? previous : (names.includes(saved) ? saved : names[0])
    select.dataset.sig = signature
  } else if (!llmDirty) {
    select.value = saved
  }
  if (!llmDirty || !els['set-ollama-url'].value) {
    els['set-ollama-url'].value = settings.ollamaUrl || 'http://127.0.0.1:11434'
  }
  const chip = els['ollama-chip']
  if (cache.error) {
    chip.textContent = 'Ollama offline'
    chip.className = 'chip rose'
    chip.title = cache.error
  } else {
    chip.textContent = `${list.length} model${list.length === 1 ? '' : 's'}`
    chip.className = 'chip accent'
    chip.title = `Checked ${relativeTime(cache.at)}`
  }
}

function renderLoginStatus() {
  if (!state) return
  const last = state.settings?.lastLogin || {}
  els['login-status'].innerHTML = ['linkedin', 'naukri', 'indeed'].map((platform) => {
    const item = last[platform]
    let chip = '<span class="chip">Not checked</span>'
    if (item) {
      chip = item.loggedIn
        ? '<span class="chip accent">Signed in</span>'
        : '<span class="chip amber">Sign in needed</span>'
    }
    const reason = item?.reason ? ` — ${esc(item.reason)}` : ''
    const when = item?.checkedAt ? ` (${esc(relativeTime(item.checkedAt))})` : ''
    return `<div class="login-platform"><span><strong>${esc(platformLabel(platform))}</strong>${reason}${when}</span>${chip}</div>`
  }).join('')
}

function renderBrowserBits() {
  if (!state) return
  const browser = state.browser || {}
  const chip = els['browser-chip']
  if (browser.connected) {
    chip.textContent = browser.headless ? 'Connected · headless' : 'Connected · visible'
    chip.className = `chip ${browser.headless ? 'amber' : 'accent'}`
  } else if (browser.lastError) {
    chip.textContent = 'Launch error'
    chip.className = 'chip rose'
    chip.title = browser.lastError
  } else {
    chip.textContent = 'Not started'
    chip.className = 'chip'
  }
  els['data-dir'].textContent = state.server?.dataDir || '—'
}

function renderSettings() {
  if (!state) return
  renderModels()
  renderWarmup()
  renderLoginStatus()
  renderBrowserBits()
}

/* ---------- Actions ---------- */

async function startRun(event) {
  event?.preventDefault()
  if (activeRun) return toast('A run is already in progress.', 'warn')
  const keywords = els['run-keywords'].value.trim()
  const platforms = {
    linkedin: els['run-linkedin'].checked,
    naukri: els['run-naukri'].checked,
    indeed: els['run-indeed'].checked
  }
  if (!platforms.linkedin && !platforms.naukri && !platforms.indeed) return toast('Select at least one platform.', 'warn')
  if (!keywords) return toast('Enter role keywords first.', 'warn')
  const body = {
    keywords,
    location: els['run-location'].value.trim(),
    platforms,
    maxJobs: Number(els['run-max'].value) || 5,
    minScore: Number(els['run-min-score'].value) || 0,
    applyMode: els['run-mode'].value,
    remote: els['run-remote'].checked,
    easyApplyOnly: els['run-easy'].checked
  }
  const hint = els['run-form-hint']
  hint.textContent = 'Starting run...'
  els['start-run-btn'].disabled = true
  try {
    const response = await api('/api/runs', { method: 'POST', body })
    if (activeRun?.id === response.run.id) {
      activeRun = { ...activeRun, ...response.run, logs: activeRun.logs || [] }
    } else {
      activeRun = { ...response.run, logs: [] }
    }
    lastRun = null
    pending = null
    interactionRenderedId = null
    renderActiveRun()
    renderSetupBanner()
    toast('Run started.', 'ok')
    scheduleRefresh(300)
  } catch (error) {
    toast(error.message, 'bad')
    hint.textContent = error.message
    renderActiveRun()
  }
}

async function stopRun() {
  const button = els['stop-run-btn']
  button.disabled = true
  button.textContent = 'Stopping...'
  try {
    await api('/api/runs/stop', { method: 'POST', body: {} })
    toast('Stop requested — finishing current browser action.', 'warn')
    scheduleRefresh(500)
  } catch (error) {
    button.disabled = false
    button.textContent = 'Stop run'
    toast(error.message, 'bad')
  }
}

async function saveLlmSettings(withRefresh = false) {
  const model = els['set-model'].value
  const ollamaUrl = els['set-ollama-url'].value.trim()
  try {
    const response = await api('/api/settings', { method: 'PUT', body: { model, ollamaUrl } })
    state.settings = response.settings
    llmDirty = false
    renderHeader()
    renderRunModelChip()
    renderModels(true)
    toast('LLM settings saved.', 'ok')
    if (withRefresh) await refreshModels()
  } catch (error) {
    toast(error.message, 'bad')
  }
}

async function refreshModels() {
  const button = els['refresh-models-btn']
  button.disabled = true
  try {
    const result = await api('/api/models')
    if (state) state.models = result
    renderModels(true)
    renderHeader()
    toast(result.error ? `Ollama: ${result.error}` : `Found ${(result.list || []).length} local model(s).`, result.error ? 'bad' : 'ok')
  } catch (error) {
    toast(error.message, 'bad')
  } finally {
    button.disabled = false
  }
}

async function warmupSelectedModel() {
  if (warmupBusy) return
  warmupBusy = true
  const button = els['warmup-btn']
  button.disabled = true
  const box = els['warmup-status']
  box.className = 'inline-status warn'
  box.textContent = `Loading ${els['set-model'].value} into memory... Cold loads can take 10–120 seconds.`
  try {
    const result = await api('/api/ollama/warmup', { method: 'POST', body: { model: els['set-model'].value } })
    warmupBusy = false
    if (state) {
      const { ok, ...rest } = result
      state.lastWarmup = { ...rest, at: rest.at || new Date().toISOString(), error: null }
    }
    renderWarmup()
    toast('Model is warm and ready.', 'ok')
  } catch (error) {
    warmupBusy = false
    box.className = 'inline-status bad'
    box.textContent = `Warm-up failed: ${error.message}`
    if (state) state.lastWarmup = { error: error.message, at: new Date().toISOString(), model: els['set-model'].value }
    toast(error.message, 'bad')
  } finally {
    button.disabled = false
  }
}

async function openLogin(platform) {
  const button = platform === 'linkedin'
    ? els['open-linkedin-btn']
    : platform === 'naukri'
      ? els['open-naukri-btn']
      : els['open-indeed-btn']
  button.disabled = true
  const original = button.textContent
  button.textContent = 'Opening...'
  try {
    const result = await api('/api/browser/open', { method: 'POST', body: { platform } })
    if (state && result.browser) state.browser = result.browser
    renderBrowserBits()
    renderHeader()
    toast(`${platformLabel(platform)} login opened in the browser. Sign in on the laptop screen, then click "Check login status".`, 'ok')
    scheduleRefresh(500)
  } catch (error) {
    toast(error.message, 'bad')
  } finally {
    button.disabled = false
    button.textContent = original
  }
}

async function checkLogins() {
  const button = els['check-login-btn']
  button.disabled = true
  const previous = els['login-status'].innerHTML
  els['login-status'].innerHTML = '<div class="login-platform"><span>Checking LinkedIn, Naukri and Indeed sessions in the browser...</span><span class="chip amber">Working</span></div>'
  try {
    const response = await api('/api/browser/check', { method: 'POST', body: {} })
    if (state) {
      state.settings.lastLogin = { ...(state.settings.lastLogin || {}), ...(response.results || {}) }
      if (response.browser) state.browser = response.browser
    }
    renderLoginStatus()
    renderBrowserBits()
    renderHeader()
    renderSetupBanner()
    const summary = Object.entries(response.results || {})
      .map(([platform, result]) => `${platformLabel(platform)}: ${result.loggedIn ? 'signed in' : 'not signed in'}`)
      .join(' · ')
    toast(summary || 'Login status checked.', summary.includes('not signed in') ? 'warn' : 'ok')
  } catch (error) {
    els['login-status'].innerHTML = previous
    toast(error.message, 'bad')
  } finally {
    button.disabled = false
  }
}

async function closeBrowser() {
  const button = els['close-browser-btn']
  button.disabled = true
  try {
    const response = await api('/api/browser/close', { method: 'POST', body: {} })
    if (state) state.browser = response.browser || {}
    renderBrowserBits()
    renderHeader()
    toast('Browser closed.', 'ok')
  } catch (error) {
    toast(error.message, 'bad')
  } finally {
    button.disabled = false
  }
}

async function clearHistory() {
  if (!window.confirm('Clear all job history, applications and runs? Your profile, resume and browser logins are kept.')) return
  const button = els['clear-history-btn']
  button.disabled = true
  try {
    await api('/api/history/clear', { method: 'POST', body: {} })
    lastRun = null
    await refreshState()
    toast('Job history cleared.', 'ok')
  } catch (error) {
    toast(error.message, 'bad')
  } finally {
    button.disabled = false
  }
}

/* ---------- Event binding ---------- */

function bindNavigation() {
  for (const button of $$('.nav-item')) {
    button.addEventListener('click', () => switchView(button.dataset.view))
  }
  els['setup-banner'].addEventListener('click', (event) => {
    const button = event.target.closest('[data-goto]')
    if (button) switchView(button.dataset.goto)
  })
}

function bindRunForm() {
  els['run-form'].addEventListener('submit', startRun)
  els['stop-run-btn'].addEventListener('click', stopRun)
  els['run-min-score'].addEventListener('input', updateMinScoreLabel)
  els['run-mode'].addEventListener('change', updateModeHint)
  els['interaction-panel'].addEventListener('click', (event) => {
    const optionButton = event.target.closest('[data-answer-option]')
    if (optionButton) {
      event.preventDefault()
      submitInteraction('answer', optionButton.dataset.answerOption)
      return
    }
    const button = event.target.closest('[data-interaction-action]')
    if (!button) return
    const action = button.dataset.interactionAction
    if (action === 'answer') {
      const value = els['interaction-panel'].querySelector('#interaction-answer')?.value.trim()
      if (!value) return toast('Enter an answer first.', 'warn')
      submitInteraction('answer', value)
    } else if (action === 'approve' || action === 'skip') {
      submitInteraction(action)
    }
  })
}

function bindProfile() {
  els['view-profile'].addEventListener('input', (event) => {
    if (event.target.matches('[data-profile-key], .sa-question, .sa-answer')) {
      profileDirty = true
      setProfileHint('Unsaved changes')
    }
  })
  els['add-answer-btn'].addEventListener('click', () => {
    if (els['screening-answers'].querySelector('.screening-empty')) els['screening-answers'].innerHTML = ''
    addScreeningRow('', '', true)
    profileDirty = true
    setProfileHint('Unsaved changes')
  })
  els['save-profile-btn'].addEventListener('click', saveProfile)
  els['resume-file'].addEventListener('change', (event) => {
    const file = event.target.files?.[0]
    uploadResume(file).finally(() => {
      event.target.value = ''
    })
  })
}

function bindSettings() {
  els['set-model'].addEventListener('change', () => { llmDirty = true })
  els['set-ollama-url'].addEventListener('input', () => { llmDirty = true })
  els['save-llm-btn'].addEventListener('click', () => saveLlmSettings(false))
  els['use-llm-btn'].addEventListener('click', () => saveLlmSettings(true))
  els['refresh-models-btn'].addEventListener('click', refreshModels)
  els['warmup-btn'].addEventListener('click', warmupSelectedModel)
  els['open-linkedin-btn'].addEventListener('click', () => openLogin('linkedin'))
  els['open-naukri-btn'].addEventListener('click', () => openLogin('naukri'))
  els['open-indeed-btn'].addEventListener('click', () => openLogin('indeed'))
  els['check-login-btn'].addEventListener('click', checkLogins)
  els['close-browser-btn'].addEventListener('click', closeBrowser)
  els['clear-history-btn'].addEventListener('click', clearHistory)
}

/* ---------- SSE ---------- */

function upsertJob(job) {
  if (!state || !job) return
  if (!Array.isArray(state.jobs)) state.jobs = []
  const index = state.jobs.findIndex((item) => item.id === job.id)
  if (index >= 0) state.jobs[index] = job
  else state.jobs.unshift(job)
}

function handleEvent(data) {
  if (!data || typeof data !== 'object') return
  const type = data.type

  if (type === 'state') {
    scheduleRefresh(150)
    return
  }

  if (type === 'log') {
    handleLogEvent(data.runId, data.log)
    return
  }

  if (type === 'run') {
    if ('activeRun' in data) {
      if (data.activeRun) {
        activeRun = {
          ...data.activeRun,
          logs: activeRun?.id === data.activeRun.id ? (activeRun.logs || data.activeRun.logs || []) : (data.activeRun.logs || [])
        }
        pending = activeRun.pending || null
      } else {
        if (activeRun && data.run) {
          lastRun = { ...activeRun, ...data.run, pending: null, logs: activeRun.logs || [] }
        }
        activeRun = null
        pending = null
        interactionRenderedId = null
        scheduleRefresh(60)
      }
    } else if (data.run) {
      if (!activeRun || activeRun.id !== data.run.id) {
        activeRun = { ...data.run, logs: data.run.logs || [] }
      } else {
        activeRun = { ...activeRun, ...data.run, logs: activeRun.logs || [] }
      }
    }
    renderActiveRun()
    return
  }

  if (type === 'job') {
    upsertJob(data.job)
    renderJobs()
    return
  }

  if (type === 'interaction') {
    pending = data.interaction || null
    if (!pending) interactionRenderedId = null
    renderInteraction()
    return
  }

  if (type === 'approval' || type === 'question') {
    pending = data
    renderInteraction()
    return
  }

  if (type === 'browser') {
    if (state) state.browser = data.browser || {}
    renderHeader()
    renderBrowserBits()
    return
  }

  if (type === 'models') {
    if (state) state.models = data.models || { list: [], error: null }
    renderModels()
    renderHeader()
    return
  }

  if (type === 'warmup') {
    if (state) state.lastWarmup = data.lastWarmup || null
    renderWarmup()
    return
  }

  if (type === 'login') {
    if (state) {
      const incoming = data.results || (data.platform ? { [data.platform]: data.login } : {})
      state.settings.lastLogin = { ...(state.settings.lastLogin || {}), ...incoming }
    }
    renderLoginStatus()
    renderSetupBanner()
    scheduleRefresh(200)
  }
}

function connectEvents() {
  if (!('EventSource' in window)) return
  eventSource = new EventSource('/api/events')
  eventSource.onopen = () => {
    scheduleRefresh(80)
  }
  eventSource.onmessage = (event) => {
    try {
      handleEvent(JSON.parse(event.data))
    } catch {}
  }
  eventSource.onerror = () => {
    if (els['server-meta']) els['server-meta'].textContent = 'Server connection lost — retrying...'
  }
}

/* ---------- Boot ---------- */

async function init() {
  cacheElements()
  bindNavigation()
  bindRunForm()
  bindProfile()
  bindSettings()
  connectEvents()
  try {
    await refreshState()
  } catch {
    toast('Could not reach the JobPilot server. Is it running?', 'bad')
  }
  setInterval(() => {
    if (!document.hidden) refreshState().catch(() => undefined)
  }, 30000)
}

init()
