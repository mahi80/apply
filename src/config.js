export const DEFAULT_PROFILE = {
  fullName: '',
  firstName: '',
  lastName: '',
  email: '',
  phone: '',
  location: '',
  address: '',
  city: '',
  postalCode: '',
  country: 'India',
  linkedinUrl: '',
  githubUrl: '',
  portfolioUrl: '',
  currentTitle: '',
  currentCompany: '',
  totalExperienceYears: '',
  currentCtc: '',
  expectedCtc: '',
  noticePeriodDays: '30',
  workAuthorization: 'Yes',
  requiresSponsorship: 'No',
  willingToRelocate: 'Yes',
  availability: '',
  skills: '',
  summary: '',
  resumeText: '',
  education: [],
  screeningAnswers: [],
  skillExperienceYears: {
    'Agentic AI': '3',
    'Generative AI': '3',
    'LLM/RAG': '3',
    'LangChain/LangGraph/MCP': '3',
    'MLOps': '3'
  }
}

export const DEFAULT_SETTINGS = {
  model: 'qwen2.5:7b',
  ollamaUrl: 'http://127.0.0.1:11434',
  applyMode: 'auto',
  minScore: 65,
  maxJobsPerRun: 5,
  delayMinMs: 15000,
  delayMaxMs: 30000,
  parallelAgents: 10,
  skipCompanies: ['Coforge', 'Intui*'],
  easyApplyOnly: true,
  remote: false,
  keywords: 'Software Engineer',
  searchQueries: [],
  location: 'India',
  locations: ['India', 'Dubai'],
  minSalaryLpa: 60,
  maxPostedAgeDays: 7,
  platforms: { linkedin: true, naukri: true, indeed: true },
  dailyEnabled: true,
  dailyTime: '09:00',
  dailyTarget: 50,
  autoRetryFailed: true,
  resumeName: null,
  resumeFile: null,
  lastLogin: { linkedin: null, naukri: null, indeed: null }
}

export function defaultState() {
  return {
    version: 1,
    settings: structuredClone(DEFAULT_SETTINGS),
    profile: structuredClone(DEFAULT_PROFILE),
    jobs: [],
    applications: [],
    runs: []
  }
}

export function profileCompleteness(profile) {
  const checks = [
    ['Full name', profile?.fullName],
    ['Email', profile?.email],
    ['Phone', profile?.phone],
    ['Location', profile?.location || profile?.city],
    ['Current title', profile?.currentTitle],
    ['Skills', profile?.skills],
    ['Summary or resume text', profile?.summary || profile?.resumeText]
  ]
  const done = checks.filter(([, value]) => String(value ?? '').trim()).length
  const missing = checks.filter(([, value]) => !String(value ?? '').trim()).map(([label]) => label)
  return {
    done,
    total: checks.length,
    percent: Math.round((done / checks.length) * 100),
    missing,
    resumeReady: Boolean(profile?.fullName && profile?.email && profile?.phone)
  }
}

export function normalizeProfile(input, current) {
  const source = input && typeof input === 'object' ? input : {}
  const next = { ...structuredClone(current ?? DEFAULT_PROFILE) }
  for (const key of Object.keys(DEFAULT_PROFILE)) {
    if (['screeningAnswers', 'education', 'skillExperienceYears'].includes(key)) continue
    if (key in source) next[key] = String(source[key] ?? '').trim()
  }
  if (source.skillExperienceYears && typeof source.skillExperienceYears === 'object' && !Array.isArray(source.skillExperienceYears)) {
    const merged = { ...(next.skillExperienceYears || {}) }
    for (const [skill, years] of Object.entries(source.skillExperienceYears).slice(0, 30)) {
      const key = String(skill ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
      const value = String(years ?? '').trim().slice(0, 20)
      if (key && value) merged[key] = value
      else if (key) delete merged[key]
    }
    next.skillExperienceYears = merged
  }
  if (Array.isArray(source.education)) {
    next.education = source.education
      .map((item) => ({
        school: String(item?.school ?? '').trim(),
        degree: String(item?.degree ?? '').trim(),
        fieldOfStudy: String(item?.fieldOfStudy ?? '').trim(),
        year: String(item?.year ?? '').trim()
      }))
      .filter((item) => item.school || item.degree || item.fieldOfStudy)
  }
  if (!next.fullName && (next.firstName || next.lastName)) {
    next.fullName = `${next.firstName} ${next.lastName}`.trim()
  }
  if (Array.isArray(source.screeningAnswers)) {
    next.screeningAnswers = source.screeningAnswers
      .map((item) => ({
        question: String(item?.question ?? '').trim(),
        answer: String(item?.answer ?? '').trim()
      }))
      .filter((item) => item.question && item.answer)
  }
  return next
}

export function normalizeCompanyList(value) {
  const items = Array.isArray(value) ? value : String(value ?? '').split(/[,\n;]+/)
  const seen = new Set()
  const result = []
  for (const item of items) {
    const clean = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
    const key = clean.toLowerCase()
    if (!clean || seen.has(key)) continue
    seen.add(key)
    result.push(clean)
    if (result.length >= 50) break
  }
  return result
}

export function normalizeLocationList(value) {
  const items = Array.isArray(value) ? value : String(value ?? '').split(/[,;\n]+/)
  const seen = new Set()
  const result = []
  for (const item of items) {
    const clean = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
    const key = clean.toLowerCase()
    if (!clean || seen.has(key)) continue
    seen.add(key)
    result.push(clean)
    if (result.length >= 10) break
  }
  return result
}

export function normalizeQueryList(value) {
  const items = Array.isArray(value) ? value : String(value ?? '').split(/[;\n]+/)
  const seen = new Set()
  const result = []
  for (const item of items) {
    const clean = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
    const key = clean.toLowerCase()
    if (!clean || seen.has(key)) continue
    seen.add(key)
    result.push(clean)
    if (result.length >= 8) break
  }
  return result
}

export function normalizeSettings(input, current) {
  const source = input && typeof input === 'object' ? input : {}
  const next = structuredClone(current ?? DEFAULT_SETTINGS)
  const stringKeys = ['model', 'ollamaUrl', 'keywords', 'location', 'dailyTime', 'resumeName', 'resumeFile']
  for (const key of stringKeys) {
    if (key in source) next[key] = String(source[key] ?? '').trim()
  }
  if (!/^\d{1,2}:\d{2}$/.test(next.dailyTime || '')) next.dailyTime = '09:00'
  if (['review', 'auto', 'prepare'].includes(source.applyMode)) next.applyMode = source.applyMode
  const numeric = [
    ['minScore', 0, 100],
    ['maxJobsPerRun', 1, 30],
    ['parallelAgents', 1, 10],
    ['dailyTarget', 1, 200],
    ['minSalaryLpa', 0, 500],
    ['maxPostedAgeDays', 1, 30],
    ['delayMinMs', 2000, 300000],
    ['delayMaxMs', 2000, 300000]
  ]
  for (const [key, min, max] of numeric) {
    if (key in source) {
      const value = Number(source[key])
      if (Number.isFinite(value)) next[key] = Math.min(max, Math.max(min, Math.round(value)))
    }
  }
  if ('locations' in source) next.locations = normalizeLocationList(source.locations)
  if (!Array.isArray(next.locations) || !next.locations.length) {
    next.locations = normalizeLocationList([next.location, ...DEFAULT_SETTINGS.locations].filter(Boolean))
  }
  if (!next.locations.length) next.locations = [...DEFAULT_SETTINGS.locations]
  if ('searchQueries' in source) next.searchQueries = normalizeQueryList(source.searchQueries)
  if (!Array.isArray(next.searchQueries)) next.searchQueries = []
  if (next.minSalaryLpa === undefined) next.minSalaryLpa = DEFAULT_SETTINGS.minSalaryLpa
  if (next.maxPostedAgeDays === undefined) next.maxPostedAgeDays = DEFAULT_SETTINGS.maxPostedAgeDays
  if (next.delayMaxMs < next.delayMinMs) next.delayMaxMs = next.delayMinMs
  for (const key of ['easyApplyOnly', 'remote', 'dailyEnabled', 'autoRetryFailed']) {
    if (key in source) next[key] = Boolean(source[key])
  }
  if (source.platforms && typeof source.platforms === 'object') {
    next.platforms = {
      linkedin: source.platforms.linkedin !== false,
      naukri: source.platforms.naukri !== false,
      indeed: source.platforms.indeed !== false
    }
  }
  if ('skipCompanies' in source) next.skipCompanies = normalizeCompanyList(source.skipCompanies)
  if (!Array.isArray(next.skipCompanies)) next.skipCompanies = normalizeCompanyList(DEFAULT_SETTINGS.skipCompanies)
  if (source.lastLogin && typeof source.lastLogin === 'object') {
    next.lastLogin = { ...next.lastLogin, ...source.lastLogin }
  }
  return next
}

export function normalizeRunConfig(input, settings) {
  const source = input && typeof input === 'object' ? input : {}
  const platforms = source.platforms && typeof source.platforms === 'object'
    ? { linkedin: Boolean(source.platforms.linkedin), naukri: Boolean(source.platforms.naukri), indeed: Boolean(source.platforms.indeed) }
    : { ...(settings?.platforms ?? { linkedin: true, naukri: true, indeed: true }) }
  if (!platforms.linkedin && !platforms.naukri && !platforms.indeed) platforms.linkedin = true
  const minScore = Number.isFinite(Number(source.minScore))
    ? Number(source.minScore)
    : Number(settings?.minScore ?? 65)
  const maxJobs = Number.isFinite(Number(source.maxJobs))
    ? Number(source.maxJobs)
    : Number(settings?.maxJobsPerRun ?? 5)
  const delayMinMs = Number.isFinite(Number(source.delayMinMs))
    ? Number(source.delayMinMs)
    : Number(settings?.delayMinMs ?? 15000)
  const delayMaxMs = Number.isFinite(Number(source.delayMaxMs))
    ? Number(source.delayMaxMs)
    : Number(settings?.delayMaxMs ?? 30000)
  const normalizedDelayMin = Math.min(300000, Math.max(2000, Math.round(delayMinMs)))
  const normalizedDelayMax = Math.max(normalizedDelayMin, Math.min(300000, Math.max(2000, Math.round(delayMaxMs))))
  const parallelAgents = Number.isFinite(Number(source.parallelAgents))
    ? Number(source.parallelAgents)
    : Number(settings?.parallelAgents ?? 10)
  const applyMode = ['review', 'auto', 'prepare'].includes(source.applyMode)
    ? source.applyMode
    : (settings?.applyMode ?? 'auto')
  const location = String(source.location ?? settings?.location ?? 'India').trim()
  const locations = normalizeLocationList(
    source.locations ?? settings?.locations ?? [location]
  )
  if (!locations.length) locations.push(location || 'India')
  const keywords = String(source.keywords ?? settings?.keywords ?? 'Software Engineer').trim() || 'Software Engineer'
  const searchQueries = normalizeQueryList(
    source.searchQueries ?? settings?.searchQueries ?? []
  )
  if (!searchQueries.length) searchQueries.push(keywords)
  const minSalaryLpa = Number.isFinite(Number(source.minSalaryLpa ?? settings?.minSalaryLpa))
    ? Number(source.minSalaryLpa ?? settings?.minSalaryLpa)
    : 60
  const maxPostedAgeDays = Number.isFinite(Number(source.maxPostedAgeDays ?? settings?.maxPostedAgeDays))
    ? Number(source.maxPostedAgeDays ?? settings?.maxPostedAgeDays)
    : 7
  return {
    keywords,
    searchQueries,
    location,
    locations,
    minSalaryLpa: Math.min(500, Math.max(0, Math.round(minSalaryLpa))),
    maxPostedAgeDays: Math.min(30, Math.max(1, Math.round(maxPostedAgeDays))),
    platforms,
    remote: source.remote === undefined ? Boolean(settings?.remote) : Boolean(source.remote),
    easyApplyOnly: source.easyApplyOnly === undefined ? settings?.easyApplyOnly !== false : Boolean(source.easyApplyOnly),
    maxJobs: Math.min(30, Math.max(1, Math.round(maxJobs))),
    minScore: Math.min(100, Math.max(0, Math.round(minScore))),
    delayMinMs: normalizedDelayMin,
    delayMaxMs: normalizedDelayMax,
    parallelAgents: Math.min(10, Math.max(1, Math.round(parallelAgents))),
    applyMode
  }
}
