import { FAILURE_LABELS } from './learning.js'

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeUrl(value) {
  const text = String(value || '').trim()
  return /^https?:\/\//i.test(text) ? text : ''
}

function formatTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(date)
}

function pill(status) {
  const value = String(status || 'unknown').toLowerCase()
  const cls = /applied|completed|resolved|met/.test(value)
    ? 'good'
    : /failed|needs_login|error|partial|interrupted/.test(value)
      ? 'bad'
      : /needs_attention|waiting|running|started|open/.test(value)
        ? 'warn'
        : 'muted'
  return `<span class="pill ${cls}">${esc(status || 'unknown')}</span>`
}

function jobTitle(row) {
  const title = esc(row.title || 'Untitled role')
  const company = row.company ? ` <span class="muted">· ${esc(row.company)}</span>` : ''
  const url = safeUrl(row.url)
  if (!url) return `<strong>${title}</strong>${company}`
  return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"><strong>${title}</strong></a>${company}`
}

function jobUrlLink(url) {
  const safe = safeUrl(url)
  if (!safe) return '<span class="muted">—</span>'
  const shown = safe.length > 76 ? `${safe.slice(0, 73)}…` : safe
  return `<a class="job-url" href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${esc(shown)}</a>`
}

function screenshotLink(url, label = 'screenshot') {
  const text = String(url || '')
  if (!text.startsWith('/screenshots/')) return '<span class="muted">—</span>'
  return `<a class="shot" href="${esc(text)}" target="_blank" rel="noopener"><img src="${esc(text)}" alt="${esc(label)}" loading="lazy"><span>${esc(label)}</span></a>`
}

function renderRuns(runs) {
  if (!runs?.length) return '<div class="empty">No runs recorded today yet.</div>'
  return `
    <div class="table-wrap"><table>
      <thead><tr><th>Started</th><th>Status</th><th>Platforms</th><th>Discovered</th><th>Evaluated</th><th>Applied</th><th>Skipped</th><th>Failed</th><th>Needs attention</th><th>Run</th></tr></thead>
      <tbody>
        ${runs.map((run) => {
          const platforms = Object.entries(run.config?.platforms || {}).filter(([, on]) => on).map(([id]) => id).join(', ')
          const stats = run.stats || {}
          return `<tr>
            <td>${esc(formatTime(run.startedAt))}</td>
            <td>${pill(run.status)}</td>
            <td>${esc(platforms || '—')}</td>
            <td>${esc(stats.discovered ?? 0)}</td>
            <td>${esc(stats.evaluated ?? 0)}</td>
            <td>${esc(stats.applied ?? 0)}</td>
            <td>${esc(stats.skipped ?? 0)}</td>
            <td>${esc(stats.failed ?? 0)}</td>
            <td>${esc(stats.needsAttention ?? 0)}</td>
            <td><code>${esc(run.id)}</code>${run.error ? `<div class="error-text">${esc(run.error)}</div>` : ''}</td>
          </tr>`
        }).join('')}
      </tbody>
    </table></div>`
}

function renderApplied(applied) {
  if (!applied?.length) return '<div class="empty">No verified applications submitted today yet.</div>'
  return `
    <div class="table-wrap"><table>
      <thead><tr><th>Submitted</th><th>Platform</th><th>Role</th><th>Job URL</th><th>Status</th><th>Mode</th><th>Screenshot</th></tr></thead>
      <tbody>
        ${applied.map((item) => `<tr>
          <td>${esc(formatTime(item.submittedAt))}</td>
          <td><span class="tag">${esc(item.platform || '')}</span></td>
          <td>${jobTitle(item)}</td>
          <td>${jobUrlLink(item.url)}</td>
          <td>${pill(item.status)}${item.verified ? ' <span class="muted">verified</span>' : ''}</td>
          <td>${esc(item.mode || '—')}</td>
          <td>${screenshotLink(item.screenshot, 'submitted')}</td>
        </tr>`).join('')}
      </tbody>
    </table></div>`
}

function renderFailed(failed) {
  if (!failed?.length) return '<div class="empty">No failures or attention items today.</div>'
  return `
    <div class="table-wrap"><table>
      <thead><tr><th>Updated</th><th>Platform</th><th>Role</th><th>Job URL</th><th>Status</th><th>Failure feedback</th><th>Screenshot</th><th>Retry</th></tr></thead>
      <tbody>
        ${failed.map((item) => {
          const label = FAILURE_LABELS[item.failureCategory] || item.failureCategory || 'unclassified'
          const retryBtn = `<button class="btn small" hx-post="/dashboard/retry/${encodeURIComponent(item.id)}" hx-target="#dashboard-live" hx-swap="outerHTML">Retry now</button>`
          return `<tr>
            <td>${esc(formatTime(item.updatedAt))}</td>
            <td><span class="tag">${esc(item.platform || '')}</span></td>
            <td>${jobTitle(item)}</td>
            <td>${jobUrlLink(item.url)}</td>
            <td>${pill(item.status)}</td>
            <td>
              <div><strong>${esc(label)}</strong> <span class="muted">retries: ${esc(item.retryCount ?? 0)}</span></div>
              <div class="error-text">${esc(item.error || item.note || 'No error text')}</div>
              ${item.failureSuggestion ? `<div class="hint">${esc(item.failureSuggestion)}</div>` : ''}
            </td>
            <td>${screenshotLink(item.screenshot, 'failure')}</td>
            <td>${retryBtn}</td>
          </tr>`
        }).join('')}
      </tbody>
    </table></div>`
}

function renderPatterns(patterns) {
  if (!patterns?.length) return '<div class="empty">No failure patterns learned yet. Failed tasks will appear here after a run.</div>'
  return `
    <div class="table-wrap"><table>
      <thead><tr><th>Failure pattern</th><th>Failures</th><th>Retry wins</th><th>Attempts</th><th>Success rate</th><th>Weight</th><th>Auto rule</th><th>Learned response</th></tr></thead>
      <tbody>
        ${patterns.map((item) => {
          const rate = item.attempts ? Math.round((item.successes / item.attempts) * 100) : 0
          return `<tr>
            <td><strong>${esc(FAILURE_LABELS[item.category] || item.category)}</strong></td>
            <td>${esc(item.failures)}</td>
            <td>${esc(item.successes)}</td>
            <td>${esc(item.attempts)}</td>
            <td>${esc(rate)}%</td>
            <td>${esc(Number(item.weight || 0).toFixed(2))}</td>
            <td><code>${esc(item.autoRule || '—')}</code></td>
            <td><div class="hint">${esc(item.suggestion || '—')}</div>${item.lastError ? `<div class="error-text">${esc(item.lastError)}</div>` : ''}</td>
          </tr>`
        }).join('')}
      </tbody>
    </table></div>`
}

function renderEvents(events) {
  if (!events?.length) return '<div class="empty">No failure feedback events yet.</div>'
  return `
    <div class="table-wrap"><table>
      <thead><tr><th>Time</th><th>Platform</th><th>Role</th><th>Pattern</th><th>Attempt</th><th>Outcome</th><th>Saved screenshot</th></tr></thead>
      <tbody>
        ${events.slice(0, 12).map((item) => `<tr>
          <td>${esc(formatTime(item.createdAt))}</td>
          <td><span class="tag">${esc(item.platform || '')}</span></td>
          <td>${jobTitle(item)}<div class="error-text">${esc(item.error || '')}</div></td>
          <td>${esc(FAILURE_LABELS[item.category] || item.category || '—')}</td>
          <td>${esc(item.attempt)}</td>
          <td>${pill(item.outcome)}</td>
          <td>${screenshotLink(item.screenshot, 'failure')}</td>
        </tr>`).join('')}
      </tbody>
    </table></div>`
}

function renderBatches(batches) {
  if (!batches?.length) return '<div class="empty">No daily batches yet.</div>'
  return `
    <div class="table-wrap"><table>
      <thead><tr><th>Day</th><th>#</th><th>Trigger</th><th>Started</th><th>Status</th><th>Target</th><th>Processed</th><th>Applied</th><th>Failed</th><th>Details</th></tr></thead>
      <tbody>
        ${batches.map((batch) => `<tr>
          <td>${esc(batch.day)}</td>
          <td>${esc(batch.attempt)}</td>
          <td>${esc(batch.trigger || '—')}</td>
          <td>${esc(formatTime(batch.startedAt))}</td>
          <td>${pill(batch.status)}</td>
          <td>${esc(batch.target)}</td>
          <td>${esc(batch.processed)}</td>
          <td>${esc(batch.applied)}</td>
          <td>${esc(batch.failed)}</td>
          <td>${batch.details?.errors?.length ? `<div class="error-text">${esc(batch.details.errors.join('; '))}</div>` : '<span class="muted">—</span>'}</td>
        </tr>`).join('')}
      </tbody>
    </table></div>`
}

function renderLiveBody(data, message) {
  const settings = data.settings || {}
  const scheduler = data.scheduler || {}
  const target = Number(settings.dailyTarget || 50)
  const processed = Number(data.processed ?? data.counts?.processed ?? 0)
  const processedByPlatform = data.processedByPlatform || {}
  const enabledPlatforms = Object.entries(settings.platforms || {})
    .filter(([, enabled]) => enabled)
    .map(([id]) => id)
  const platformCount = enabledPlatforms.length || 1
  const totalTarget = target * platformCount
  const remainingTotal = enabledPlatforms.length
    ? enabledPlatforms.reduce((sum, id) => sum + Math.max(0, target - Number(processedByPlatform[id] || 0)), 0)
    : Math.max(0, target - processed)
  const allTargetsMet = enabledPlatforms.length
    ? enabledPlatforms.every((id) => Number(processedByPlatform[id] || 0) >= target)
    : processed >= target
  const applied = Number(data.counts?.applied ?? 0)
  const failed = Number(data.counts?.failed ?? 0)
  const percent = totalTarget > 0 ? Math.min(100, Math.round((processed / totalTarget) * 100)) : 0
  const platformSummary = enabledPlatforms.length
    ? enabledPlatforms.map((id) => `${id} ${Number(processedByPlatform[id] || 0)}/${target}`).join(' · ')
    : ''
  const activeRun = data.activeRun
  const busy = Boolean(activeRun || data.batchRunning)
  const dbBadge = data.dbReady ? '<span class="pill good">PostgreSQL connected</span>' : '<span class="pill bad">PostgreSQL unavailable</span>'
  const schedulerOn = settings.dailyEnabled !== false
  const banner = message ? `<div class="banner">${esc(message)}</div>` : ''
  const dbWarning = data.dbError
    ? `<div class="banner bad">${esc(data.dbError)}${data.localFallback ? ' Showing JSON-state fallback counts.' : ''}</div>`
    : ''

  return `<div id="dashboard-live" hx-get="/dashboard/live" hx-trigger="every 8s [!document.hidden]" hx-swap="outerHTML">
    ${banner}${dbWarning}
    <div class="cards">
      <div class="card metric">
        <div class="label">Daily job target (${esc(target)} per platform)</div>
        <div class="big">${esc(processed)} <span class="muted">/ ${esc(totalTarget)}</span></div>
        <div class="progress"><span style="width:${percent}%"></span></div>
        ${platformSummary ? `<div class="muted">${esc(platformSummary)}</div>` : ''}
        <div class="muted">${allTargetsMet ? 'All platform targets met for today' : `${remainingTotal} more unique job(s) needed today`}</div>
      </div>
      <div class="card metric">
        <div class="label">Applied today</div>
        <div class="big good-text">${esc(applied)}</div>
        <div class="muted">Verified or submitted links below</div>
      </div>
      <div class="card metric">
        <div class="label">Failed / needs attention</div>
        <div class="big bad-text">${esc(failed)}</div>
        <div class="muted">${esc(data.counts?.openFailures ?? 0)} open feedback event(s)</div>
      </div>
      <div class="card metric">
        <div class="label">Runs today</div>
        <div class="big">${esc(data.counts?.runs ?? 0)}</div>
        <div class="muted">${dbBadge}</div>
      </div>
    </div>

    <div class="card controls">
      <div class="row">
        <div>
          <div class="label">Scheduler</div>
          <div><strong>${schedulerOn ? 'Enabled' : 'Paused'}</strong> · daily at ${esc(settings.dailyTime || '09:00')} IST · next: ${esc(scheduler.nextRun || '—')}</div>
          <div class="muted">Daily batch targets ${esc(target)} jobs on each enabled platform, up to 30 jobs per run, with ${esc(settings.parallelAgents || 10)} parallel agent(s), locations: ${esc((settings.locations || [settings.location || 'India']).join(', '))}, queries: ${esc((settings.searchQueries?.length ? settings.searchQueries : [settings.keywords]).join('; '))}. ${data.batchRunning ? 'Batch is running now.' : ''}</div>
        </div>
        <div class="actions">
          <button class="btn primary" hx-post="/dashboard/run" hx-target="#dashboard-live" hx-swap="outerHTML" ${busy ? 'disabled' : ''}>Run daily batch now</button>
          <button class="btn danger" hx-post="/dashboard/stop" hx-target="#dashboard-live" hx-swap="outerHTML" ${busy || scheduler.batchRunning ? '' : 'disabled'}>Stop active run</button>
        </div>
      </div>
      ${activeRun ? `<div class="hint">Active run: <code>${esc(activeRun.id)}</code> · ${pill(activeRun.status)} · ${esc(activeRun.config?.keywords || '')}</div>` : ''}
      <form class="config" hx-post="/dashboard/config" hx-target="#dashboard-live" hx-swap="outerHTML">
        <label><input type="checkbox" name="dailyEnabled" ${schedulerOn ? 'checked' : ''}> Daily scheduler</label>
        <label>Time (IST) <input type="time" name="dailyTime" value="${esc(settings.dailyTime || '09:00')}"></label>
        <label>Target per platform <input type="number" name="dailyTarget" min="1" max="200" value="${esc(target)}"></label>
        <label>Locations <input type="text" name="locations" value="${esc((settings.locations || [settings.location || 'India']).join(', '))}" placeholder="India, Dubai"></label>
        <label>Search queries <textarea name="searchQueries" rows="2" placeholder="One query per line; defaults to keywords">${esc((settings.searchQueries || []).join('\n'))}</textarea></label>
        <label>Min salary (LPA) <input type="number" name="minSalaryLpa" min="0" max="500" value="${esc(settings.minSalaryLpa ?? 60)}"></label>
        <label>Max age (days) <input type="number" name="maxPostedAgeDays" min="1" max="30" value="${esc(settings.maxPostedAgeDays ?? 7)}"></label>
        <label>Parallel agents <input type="number" name="parallelAgents" min="1" max="10" value="${esc(settings.parallelAgents || 10)}"></label>
        <label>Skip companies <input type="text" name="skipCompanies" value="${esc((settings.skipCompanies || []).join(', '))}" placeholder="Coforge, Intui*"></label>
        <label><input type="checkbox" name="autoRetryFailed" ${settings.autoRetryFailed !== false ? 'checked' : ''}> Auto-retry failed tasks</label>
        <button class="btn small" type="submit">Save daily config</button>
      </form>
    </div>

    <div class="card">
      <h2>Today's runs</h2>
      ${renderRuns(data.runsToday)}
    </div>

    <div class="card">
      <h2>Applied today — task links</h2>
      ${renderApplied(data.appliedToday)}
    </div>

    <div class="card">
      <h2>Failed / needs attention — screenshots saved</h2>
      <div class="muted small-note">Auto mode retries eligible failed tasks up to 2 times on the next run; CAPTCHA/login blocks pause until manual action. Saved screenshots stay linked here.</div>
      ${renderFailed(data.failedToday)}
    </div>

    <div class="card">
      <h2>Failure feedback loop</h2>
      <div class="muted small-note">Every failed task is classified using its error/page context and saved screenshot record. Retry outcomes update pattern success rates and auto-rules (feedback policy, not model fine-tuning).</div>
      ${renderPatterns(data.patterns)}
    </div>

    <div class="card">
      <h2>Recent failure feedback events</h2>
      ${renderEvents(data.failureEvents)}
    </div>

    <div class="card">
      <h2>Daily batches</h2>
      ${renderBatches(data.batches)}
    </div>
  </div>`
}

export function dashboardLive(data, message = '') {
  return renderLiveBody(data, message)
}

export function dashboardPage(data, message = '') {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>JobPilot Daily Control</title>
  <script src="/vendor/htmx.min.js"></script>
  <style>
    :root { color-scheme: dark; --bg:#0b1220; --panel:#121c2f; --panel2:#17233a; --line:#263650; --text:#e7eefb; --muted:#92a4bf; --good:#39d98a; --bad:#ff6b6b; --warn:#f5b84b; --accent:#7cb7ff; }
    * { box-sizing: border-box; }
    body { margin:0; background:linear-gradient(180deg,#08101d,#0d1628 45%,#0b1220); color:var(--text); font:14px/1.45 Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
    a { color:var(--accent); text-decoration:none; }
    a:hover { text-decoration:underline; }
    header { position:sticky; top:0; z-index:5; display:flex; align-items:center; justify-content:space-between; gap:16px; padding:16px 24px; border-bottom:1px solid var(--line); background:rgba(8,16,29,.88); backdrop-filter:blur(10px); }
    header h1 { margin:0; font-size:19px; letter-spacing:.2px; }
    header .meta { color:var(--muted); font-size:12px; text-align:right; }
    main { max-width:1440px; margin:0 auto; padding:22px 24px 60px; }
    .cards { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:14px; margin-bottom:16px; }
    .card { background:rgba(18,28,47,.92); border:1px solid var(--line); border-radius:14px; padding:16px; margin-bottom:16px; box-shadow:0 10px 30px rgba(0,0,0,.16); }
    .metric .label, .label { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.08em; }
    .big { font-size:30px; font-weight:750; margin:6px 0 8px; }
    .muted { color:var(--muted); }
    .good-text { color:var(--good); } .bad-text { color:var(--bad); }
    .progress { height:9px; background:#24324c; border-radius:999px; overflow:hidden; margin:8px 0; }
    .progress span { display:block; height:100%; background:linear-gradient(90deg,#4f8cff,#39d98a); border-radius:999px; }
    .controls .row { display:flex; justify-content:space-between; gap:20px; align-items:center; flex-wrap:wrap; }
    .actions { display:flex; gap:10px; flex-wrap:wrap; }
    .btn { border:1px solid var(--line); color:var(--text); background:var(--panel2); border-radius:9px; padding:9px 14px; font-weight:650; cursor:pointer; }
    .btn:hover { border-color:#4a6694; }
    .btn:disabled { opacity:.45; cursor:not-allowed; }
    .btn.primary { background:#2f6fe4; border-color:#4a83ef; }
    .btn.danger { background:#4a2330; border-color:#7c3d4f; }
    .btn.small { padding:6px 10px; font-size:12px; }
    .config { display:flex; flex-wrap:wrap; gap:14px; align-items:center; padding-top:14px; margin-top:14px; border-top:1px solid var(--line); }
    .config label { display:flex; align-items:center; gap:6px; color:#c8d5ea; }
    .config input[type="time"], .config input[type="number"], .config input[type="text"], .config textarea { background:#0e1728; color:var(--text); border:1px solid var(--line); border-radius:7px; padding:6px 8px; }
    .config textarea { width:260px; font:inherit; resize:vertical; }
    .config input[type="number"] { width:82px; }
    .config input[type="text"] { width:180px; }
    .job-url { display:inline-block; max-width:320px; overflow-wrap:anywhere; font-size:12px; line-height:1.35; }
    h2 { margin:0 0 12px; font-size:16px; }
    .table-wrap { overflow-x:auto; border:1px solid var(--line); border-radius:10px; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th, td { padding:10px 11px; border-bottom:1px solid #203049; text-align:left; vertical-align:top; }
    th { background:#162238; color:#b9c8de; font-size:11px; text-transform:uppercase; letter-spacing:.06em; white-space:nowrap; }
    tr:last-child td { border-bottom:0; }
    tr:hover td { background:rgba(124,183,255,.04); }
    .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:700; text-transform:lowercase; border:1px solid transparent; }
    .pill.good { background:rgba(57,217,138,.13); color:#75e7ad; border-color:rgba(57,217,138,.28); }
    .pill.bad { background:rgba(255,107,107,.13); color:#ff9b9b; border-color:rgba(255,107,107,.28); }
    .pill.warn { background:rgba(245,184,75,.13); color:#ffd284; border-color:rgba(245,184,75,.28); }
    .pill.muted { background:rgba(146,164,191,.12); color:#b8c7dc; border-color:rgba(146,164,191,.2); }
    .tag { display:inline-block; padding:2px 7px; border-radius:6px; background:#1c2b45; color:#bfd2ee; font-size:11px; }
    .error-text { color:#ff9f9f; font-size:12px; margin-top:3px; max-width:680px; overflow-wrap:anywhere; }
    .hint { color:#a9bddb; font-size:12px; margin-top:3px; max-width:680px; }
    .small-note { font-size:12px; margin:-6px 0 12px; }
    .empty { color:var(--muted); padding:14px; border:1px dashed var(--line); border-radius:9px; background:rgba(10,18,32,.35); }
    .banner { padding:11px 14px; border-radius:10px; margin-bottom:14px; border:1px solid rgba(124,183,255,.35); background:rgba(79,140,255,.12); color:#d8e8ff; }
    .banner.bad { border-color:rgba(255,107,107,.35); background:rgba(255,107,107,.1); color:#ffd0d0; }
    .shot { display:inline-flex; flex-direction:column; gap:4px; font-size:11px; }
    .shot img { width:120px; max-height:76px; object-fit:cover; border:1px solid var(--line); border-radius:7px; background:#08101d; }
    code { background:#0d1729; border:1px solid #22324c; border-radius:5px; padding:1px 5px; font-size:12px; color:#bcd3f2; }
    @media (max-width:980px) { .cards { grid-template-columns:repeat(2,minmax(0,1fr)); } }
    @media (max-width:620px) { .cards { grid-template-columns:1fr; } main { padding:16px; } header { padding:14px 16px; } }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>JobPilot Daily Control</h1>
      <div class="meta">Live runs, applied links, failures and feedback loop</div>
    </div>
    <div class="meta">
      <a href="/">← Main app</a><br>
      ${esc(data.day || '')} · Updated ${esc(formatTime(data.generatedAt))}
    </div>
  </header>
  <main>
    ${renderLiveBody(data, message)}
  </main>
</body>
</html>`
}
