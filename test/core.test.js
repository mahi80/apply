import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  cleanText,
  deepMerge,
  extractJson,
  isAbortError,
  makeId,
  sleep,
  slugify,
  truncate,
  uniqueBy
} from '../src/util.js'
import {
  DEFAULT_PROFILE,
  DEFAULT_SETTINGS,
  defaultState,
  normalizeProfile,
  normalizeRunConfig,
  normalizeSettings,
  profileCompleteness
} from '../src/config.js'
import { Store } from '../src/store.js'
import { hasSeparateCountryCode, mapFieldFromProfile, pickOption } from '../src/forms.js'
import { RunManager } from '../src/agent.js'

test('util helpers handle common edge cases', () => {
  assert.equal(cleanText('  hello   world \r\n\n\n\nnext  '), 'hello world\n\nnext')
  assert.equal(slugify('Senior Software Engineer (Remote)'), 'senior-software-engineer-remote')
  assert.equal(slugify('   '), 'jobs')
  assert.equal(truncate('abcdefghij', 5), 'abcd…')
  assert.equal(truncate('abc', 10), 'abc')
  assert.match(makeId('run'), /^run_/)
  assert.equal(isAbortError(Object.assign(new Error('x'), { name: 'RunStoppedError' })), true)
  assert.equal(isAbortError(new Error('x')), false)
  assert.deepEqual(
    uniqueBy([{ id: 1, v: 'a' }, { id: 1, v: 'b' }, { id: 2, v: 'c' }], (item) => item.id),
    [{ id: 1, v: 'a' }, { id: 2, v: 'c' }]
  )
  const merged = deepMerge({ a: 1, nested: { x: 1, y: 2 } }, { nested: { y: 3 }, b: 2 })
  assert.deepEqual(merged, { a: 1, nested: { x: 1, y: 3 }, b: 2 })
})

test('extractJson parses plain, fenced and wrapped model output', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 })
  assert.deepEqual(extractJson('```json\n{"a":2}\n```'), { a: 2 })
  assert.deepEqual(extractJson('Here is the result: {"a":3,"b":{"c":true}} thanks'), { a: 3, b: { c: true } })
  assert.throws(() => extractJson('no json here'), /No JSON object/)
})

test('sleep resolves and can be aborted', async () => {
  await sleep(5)
  const controller = new AbortController()
  const pending = sleep(5000, controller.signal)
  controller.abort()
  await assert.rejects(pending, (error) => isAbortError(error))
})

test('profile completeness and normalization', () => {
  const empty = profileCompleteness(DEFAULT_PROFILE)
  assert.equal(empty.percent, 0)
  assert.equal(empty.resumeReady, false)
  assert.ok(empty.missing.includes('Full name'))

  const profile = normalizeProfile(
    {
      firstName: 'Asha',
      lastName: 'Rao',
      email: ' asha@example.com ',
      phone: '+91 9000000000',
      location: 'Pune',
      currentTitle: 'Backend Engineer',
      skills: 'Node.js, PostgreSQL',
      summary: 'Builds reliable services.',
      screeningAnswers: [
        { question: ' notice period ', answer: ' 30 days ' },
        { question: '', answer: 'ignored' },
        { question: 'shift', answer: ' ' }
      ]
    },
    DEFAULT_PROFILE
  )
  assert.equal(profile.fullName, 'Asha Rao')
  assert.equal(profile.email, 'asha@example.com')
  assert.deepEqual(profile.screeningAnswers, [{ question: 'notice period', answer: '30 days' }])
  const complete = profileCompleteness(profile)
  assert.equal(complete.percent, 100)
  assert.equal(complete.resumeReady, true)
  assert.deepEqual(complete.missing, [])
})

test('settings and run config normalization clamp unsafe values', () => {
  const settings = normalizeSettings(
    {
      model: ' qwen2.5:14b ',
      applyMode: 'auto',
      minScore: 140,
      maxJobsPerRun: 0,
      delayMinMs: 90000,
      delayMaxMs: 1000,
      platforms: { linkedin: false, naukri: true },
      easyApplyOnly: false
    },
    DEFAULT_SETTINGS
  )
  assert.equal(settings.model, 'qwen2.5:14b')
  assert.equal(settings.applyMode, 'auto')
  assert.equal(settings.minScore, 100)
  assert.equal(settings.maxJobsPerRun, 1)
  assert.equal(settings.delayMinMs, 90000)
  assert.equal(settings.delayMaxMs, 90000)
  assert.deepEqual(settings.platforms, { linkedin: false, naukri: true, indeed: true })
  assert.equal(DEFAULT_SETTINGS.applyMode, 'auto')
  assert.equal(settings.easyApplyOnly, false)
  assert.equal(settings.ollamaUrl, DEFAULT_SETTINGS.ollamaUrl)

  const config = normalizeRunConfig(
    {
      keywords: '  ',
      location: ' Bangalore ',
      platforms: { linkedin: false, naukri: false },
      maxJobs: 99,
      minScore: -5,
      applyMode: 'prepare',
      remote: true,
      easyApplyOnly: false
    },
    settings
  )
  assert.equal(config.keywords, 'Software Engineer')
  assert.equal(config.location, 'Bangalore')
  assert.deepEqual(config.platforms, { linkedin: true, naukri: false, indeed: false })
  assert.equal(config.maxJobs, 30)
  assert.equal(config.minScore, 0)
  assert.equal(config.applyMode, 'prepare')
  assert.equal(config.remote, true)
  assert.equal(config.easyApplyOnly, false)
  assert.equal(config.delayMinMs, 90000)
  assert.equal(config.delayMaxMs, 90000)
})

test('pickOption matches exact, yes/no, substring and numeric options', () => {
  const yesNo = [
    { value: 'Y', label: 'Yes' },
    { value: 'N', label: 'No' }
  ]
  assert.equal(pickOption(yesNo, 'yes').value, 'Y')
  assert.equal(pickOption(yesNo, true).value, 'Y')
  assert.equal(pickOption(yesNo, 'No').value, 'N')
  assert.equal(pickOption(yesNo, false).value, 'N')
  assert.equal(pickOption([{ value: '1', label: '30 days' }, { value: '2', label: '60 days' }], '30 days').value, '1')
  assert.equal(pickOption([{ value: 'a', label: '2-4 years' }, { value: 'b', label: '5+ years' }], '3').value, 'a')
  assert.equal(pickOption([{ value: 'a', label: '5+ years' }, { value: 'b', label: '8+ years' }], '9').value, 'b')
  assert.equal(pickOption([{ value: 'a', label: 'Immediate' }, { value: 'b', label: '30 Days' }], 'immediate').value, 'a')
  assert.equal(pickOption([], 'yes'), null)
  assert.equal(pickOption(yesNo, ''), null)
  assert.equal(pickOption(yesNo, 'maybe'), null)
})

test('mapFieldFromProfile maps profile facts and never invents unknown answers', () => {
  const profile = normalizeProfile(
    {
      fullName: 'Asha Rao',
      email: 'asha@example.com',
      phone: '+91 9000000000',
      location: 'Pune, Maharashtra',
      city: 'Pune',
      country: 'India',
      linkedinUrl: 'https://linkedin.com/in/asha',
      currentCompany: 'Acme Labs',
      currentTitle: 'Senior Backend Engineer',
      totalExperienceYears: '7',
      currentCtc: '18 LPA',
      expectedCtc: '24 LPA',
      noticePeriodDays: '30',
      workAuthorization: 'Yes',
      requiresSponsorship: 'No',
      willingToRelocate: 'Yes',
      availability: '30 days',
      screeningAnswers: [{ question: 'willing to work night shifts', answer: 'No' }],
      education: [
        { school: 'State Technical University', degree: 'Masters of Business Administration', fieldOfStudy: 'Business Administration/Management', year: '2015' },
        { school: 'National Institute of Technology', degree: 'Bachelor of Engineering', fieldOfStudy: 'Mechanical Engineering', year: '2002' }
      ]
    },
    DEFAULT_PROFILE
  )

  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Email address' }, profile), 'asha@example.com')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Mobile number' }, profile), '+91 9000000000')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Phone number' }, profile, null, { separateCountryCode: true }), '9000000000')
  assert.equal(hasSeparateCountryCode([{ label: 'Phone country code' }, { label: 'Mobile phone number' }]), true)
  assert.equal(hasSeparateCountryCode([{ label: 'Phone number' }]), false)
  assert.equal(mapFieldFromProfile({ kind: 'select', label: 'Phone country code' }, profile), '+91')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Phone country code' }, profile, null, { separateCountryCode: true }), '+91')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'School or University', domId: 'educationData[0].schoolName' }, profile), 'State Technical University')
  assert.equal(mapFieldFromProfile({ kind: 'select', label: 'Degree', domId: 'educationData[1].degree' }, profile), 'Bachelor of Engineering')
  assert.equal(mapFieldFromProfile({ kind: 'select', label: 'Field of study', domId: 'educationData[1].fieldOfStudy' }, profile), 'Mechanical Engineering')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Notice period' }, profile), '30')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Expected CTC' }, profile), '24 LPA')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Total experience (years)' }, profile), '7')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'LinkedIn profile URL' }, profile), 'https://linkedin.com/in/asha')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Current company' }, profile), 'Acme Labs')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Company name' }, profile), 'Acme Labs')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Company website' }, profile), null)
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Are you willing to work night shifts?' }, profile), 'No')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'What is your favourite database?' }, profile), null)
  assert.equal(mapFieldFromProfile({ kind: 'checkbox', label: 'I agree to the privacy policy', checked: false }, profile), true)
  assert.equal(mapFieldFromProfile({ kind: 'checkbox', label: 'I agree to the privacy policy', checked: true }, profile), true)
  assert.equal(mapFieldFromProfile({ kind: 'checkbox', label: 'Subscribe to job alerts', checked: false }, profile), null)
})

test('Store persists normalized state atomically and reloads it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'jobagent-store-'))
  try {
    const store = new Store(dir)
    await store.init()
    store.state.profile.fullName = 'Test User'
    store.state.settings.model = 'qwen2.5:7b'
    store.state.jobs.push({ id: 'job_1', title: 'Engineer' })
    const run = { id: 'run_1', logs: [], status: 'running' }
    for (let index = 0; index < 420; index += 1) {
      store.addLog(run, 'info', `line ${index}`)
    }
    assert.equal(run.logs.length, 400)
    assert.equal(run.logs[0].message, 'line 20')
    await store.flush()

    const raw = JSON.parse(await readFile(path.join(dir, 'db.json'), 'utf8'))
    assert.equal(raw.profile.fullName, 'Test User')
    assert.equal(raw.jobs.length, 1)

    const reloaded = new Store(dir)
    await reloaded.init()
    assert.equal(reloaded.state.profile.fullName, 'Test User')
    assert.equal(reloaded.state.settings.model, 'qwen2.5:7b')
    assert.equal(reloaded.state.jobs[0].title, 'Engineer')
    assert.deepEqual(reloaded.state.profile.screeningAnswers, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RunManager approval flow resolves on approve and rejects on stop', async () => {
  const events = []
  const store = {
    state: defaultState(),
    dataDir: os.tmpdir(),
    screenshotsDir: os.tmpdir(),
    resumesDir: os.tmpdir(),
    addLog(run, level, message) {
      const entry = { at: new Date().toISOString(), level, message }
      run.logs.push(entry)
      return entry
    },
    save() {},
    saveNow() {},
    flush() {}
  }
  const browser = { status: () => ({ connected: false }) }
  const runs = new RunManager({ store, browser, broadcast: (type, payload) => events.push({ type, payload }) })
  runs.current = {
    run: { id: 'run_test', status: 'running', logs: [], stats: {} },
    abort: new AbortController(),
    pending: null,
    resolvePending: null,
    rejectPending: null,
    page: null
  }

  const askPromise = runs.askUser({ type: 'approval', title: 'Ready to submit', message: 'Approve?' })
  assert.equal(runs.activeRun.status, 'waiting')
  assert.equal(runs.activeRun.pending.type, 'approval')
  assert.ok(events.some((event) => event.type === 'interaction' && event.payload.interaction?.title === 'Ready to submit'))

  assert.throws(() => runs.respond('wrong_id', { action: 'approve' }), /no longer active/)
  assert.throws(() => runs.respond(runs.current.pending.id, { action: 'explode' }), /Invalid response action/)
  const pendingId = runs.current.pending.id
  assert.deepEqual(runs.respond(pendingId, { action: 'approve' }), { ok: true })
  const decision = await askPromise
  assert.deepEqual(decision, { action: 'approve', value: undefined })
  assert.equal(runs.current.pending, null)

  const secondPromise = runs.askUser({ type: 'question', message: 'Notice period?' })
  assert.throws(() => runs.respond(runs.current.pending.id, { action: 'answer', value: '  ' }), /Enter an answer/)
  await runs.stop()
  await assert.rejects(secondPromise, (error) => isAbortError(error))
})

test('defaultState returns independent deep copies', () => {
  const first = defaultState()
  const second = defaultState()
  first.settings.platforms.linkedin = false
  first.profile.screeningAnswers.push({ question: 'x', answer: 'y' })
  assert.equal(second.settings.platforms.linkedin, true)
  assert.equal(second.profile.screeningAnswers.length, 0)
})
