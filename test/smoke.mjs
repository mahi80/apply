import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { completeApplicationFlow, detectManualBlock } from '../src/forms.js'
import { DEFAULT_PROFILE, normalizeProfile } from '../src/config.js'

const APPLY_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Smoke apply</title></head>
<body>
<main>
  <h1>Apply for Senior Engineer</h1>
  <form id="apply-form" class="apply-form">
    <label>Full name * <input id="name" name="name" required /></label>
    <label>Email * <input id="email" name="email" type="email" required /></label>
    <label>Phone * <input id="phone" name="phone" required /></label>
    <label>Notice period (days) * <input id="notice" name="notice" required /></label>
    <label>Resume * <input id="resume" name="resume" type="file" accept=".pdf,.doc,.docx" required /></label>
    <button type="submit">Submit application</button>
  </form>
</main>
<script>
document.getElementById('apply-form').addEventListener('submit', (event) => {
  event.preventDefault()
  const data = new FormData(event.target)
  window.__submitted = Object.fromEntries([...data.entries()].map(([key, value]) => [key, typeof value === 'string' ? value : value.name]))
  document.body.innerHTML = '<div class="success">Thank you for applying! Your application was submitted.</div>'
})
</script>
</body></html>`

const QUESTION_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Smoke question</title></head>
<body>
<main>
  <h1>Quick apply</h1>
  <form class="apply-form">
    <label>Full name * <input id="name" name="name" required /></label>
    <label>Which team do you prefer? * <input id="team" name="team" required /></label>
    <button type="submit">Submit application</button>
  </form>
</main>
<script>
document.querySelector('form').addEventListener('submit', (event) => {
  event.preventDefault()
  const data = new FormData(event.target)
  window.__submitted = Object.fromEntries([...data.entries()])
  document.body.innerHTML = '<div class="success">Your application was submitted.</div>'
})
</script>
</body></html>`

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/chat') {
    req.resume()
    req.on('end', () => {
      const body = JSON.stringify({ message: { role: 'assistant', content: '{}' }, done: true })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(body)
    })
    return
  }
  if (req.url === '/apply') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(APPLY_PAGE)
    return
  }
  if (req.url === '/question') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(QUESTION_PAGE)
    return
  }
  res.writeHead(404)
  res.end('not found')
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
const baseUrl = `http://127.0.0.1:${port}`
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'jobagent-smoke-'))
const resumePath = path.join(tempDir, 'resume.pdf')
await writeFile(resumePath, '%PDF-1.4\n% smoke test resume\n')

const profile = normalizeProfile(
  {
    fullName: 'Asha Rao',
    firstName: 'Asha',
    lastName: 'Rao',
    email: 'asha@example.com',
    phone: '+91 9000000000',
    location: 'Pune',
    noticePeriodDays: '30',
    skills: 'Node.js, PostgreSQL',
    summary: 'Backend engineer'
  },
  DEFAULT_PROFILE
)
const settings = { ollamaUrl: baseUrl, model: 'smoke-model' }

let browser
try {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.JOBAGENT_CHROME_PATH || undefined,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  })
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await context.newPage()
  await page.goto(`${baseUrl}/apply`, { waitUntil: 'domcontentloaded' })

  const logs = []
  const screenshot = async (target, label) => {
    const file = path.join(tempDir, `${label.replace(/[^a-z0-9_-]/gi, '_')}.png`)
    await target.screenshot({ path: file })
    return { url: `/screenshots/${path.basename(file)}`, file }
  }

  const approvals = []
  const result = await completeApplicationFlow(page, {
    profile,
    settings,
    model: 'smoke-model',
    mode: 'review',
    resumePath,
    job: { id: 'job_1', title: 'Senior Engineer', company: 'Acme', platform: 'linkedin' },
    platform: 'LinkedIn',
    log: (message) => logs.push(message),
    screenshot,
    askUser: async (payload) => {
      approvals.push(payload)
      return { action: 'approve' }
    }
  })
  if (result.status !== 'applied' || !result.verified) {
    throw new Error(`Expected verified application, got: ${JSON.stringify(result)}\nLogs:\n${logs.join('\n')}`)
  }
  if (approvals.length !== 1 || approvals[0].type !== 'approval') {
    throw new Error(`Expected exactly one approval prompt, got: ${JSON.stringify(approvals.map((item) => item.type))}`)
  }
  if (!approvals[0].screenshot) throw new Error('Approval prompt did not include a screenshot URL')
  const submitted = await page.evaluate(() => window.__submitted)
  if (submitted.name !== 'Asha Rao' || submitted.email !== 'asha@example.com' || submitted.phone !== '+91 9000000000' || submitted.notice !== '30') {
    throw new Error(`Form values were not filled from profile: ${JSON.stringify(submitted)}`)
  }
  if (submitted.resume !== 'resume.pdf') {
    throw new Error(`Resume was not uploaded: ${JSON.stringify(submitted)}`)
  }
  console.log('PASS apply flow:', JSON.stringify({ status: result.status, verified: result.verified, submitted, logs: logs.length }))

  await page.goto(`${baseUrl}/question`, { waitUntil: 'domcontentloaded' })
  const questions = []
  const questionResult = await completeApplicationFlow(page, {
    profile,
    settings,
    model: 'smoke-model',
    mode: 'review',
    resumePath,
    job: { id: 'job_2', title: 'Platform Engineer', company: 'Acme', platform: 'naukri' },
    platform: 'Naukri',
    log: (message) => logs.push(message),
    screenshot,
    askUser: async (payload) => {
      if (payload.type === 'question') {
        questions.push(payload)
        return { action: 'answer', value: 'Payments Platform' }
      }
      return { action: 'approve' }
    }
  })
  if (questionResult.status !== 'applied' || !questionResult.verified) {
    throw new Error(`Expected verified question-flow application, got: ${JSON.stringify(questionResult)}\nLogs:\n${logs.join('\n')}`)
  }
  if (!questions.length || !/Which team/i.test(questions[0].message)) {
    throw new Error(`Expected a question for the unknown required field, got: ${JSON.stringify(questions.map((item) => item.message))}`)
  }
  const questionSubmitted = await page.evaluate(() => window.__submitted)
  if (questionSubmitted.team !== 'Payments Platform' || questionSubmitted.name !== 'Asha Rao') {
    throw new Error(`Question answer was not applied to the form: ${JSON.stringify(questionSubmitted)}`)
  }
  console.log('PASS question flow:', JSON.stringify({ status: questionResult.status, team: questionSubmitted.team, questions: questions.length }))

  await page.setContent('<html><body><h1>Security verification</h1><p>Please verify you are human to continue.</p></body></html>')
  const block = await detectManualBlock(page)
  if (!block.blocked) throw new Error('CAPTCHA/security wall was not detected')
  console.log('PASS manual block detection:', block.reason)

  await context.close()
} finally {
  if (browser) await browser.close().catch(() => undefined)
  server.close()
  await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
}
