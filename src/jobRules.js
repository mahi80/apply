const DAY_MS = 24 * 60 * 60 * 1000

export const DEFAULT_MAX_POSTED_AGE_DAYS = 7
export const DEFAULT_MIN_SALARY_LPA = 60

function ageFromDate(date, now = new Date()) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null
  return Math.max(0, Math.floor((now.getTime() - date.getTime()) / DAY_MS))
}

export function parsePostedAgeDays(text, now = new Date()) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim()
  if (!raw) return null
  const lower = raw.toLowerCase()
  if (/just posted|posted (?:just )?now|few seconds ago|moments? ago|just now|\btoday\b/.test(lower)) return 0
  if (/\byesterday\b/.test(lower)) return 1
  if (/30\+\s*days|more than a month/.test(lower)) return 30
  if (/\blast week\b/.test(lower)) return 7
  if (/\blast month\b/.test(lower)) return 30
  const unitMatch = lower.match(/(\d+|an?|one)\s*(minute|hour|day|week|month)s?\s*ago/)
  if (unitMatch) {
    const amount = /^\d+$/.test(unitMatch[1]) ? Number(unitMatch[1]) : 1
    const unit = unitMatch[2]
    if (unit === 'minute' || unit === 'hour') return 0
    if (unit === 'day') return amount
    if (unit === 'week') return amount * 7
    if (unit === 'month') return amount * 30
  }
  const shortMatch = lower.match(/\b(\d+)\s*([mhdw])\b/)
  if (shortMatch) {
    const amount = Number(shortMatch[1])
    const unit = shortMatch[2]
    if (unit === 'm' || unit === 'h') return 0
    if (unit === 'd') return amount
    if (unit === 'w') return amount * 7
  }
  if (/^\s*\d+\s*$/.test(lower)) return Number(lower)
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 }
  const dayMonth = lower.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*,?\s*(\d{4})?\b/)
  if (dayMonth) {
    const day = Number(dayMonth[1])
    const year = dayMonth[3] ? Number(dayMonth[3]) : now.getUTCFullYear()
    return ageFromDate(new Date(Date.UTC(year, months[dayMonth[2]], day)), now)
  }
  const monthDay = lower.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/)
  if (monthDay) {
    const day = Number(monthDay[2])
    const year = monthDay[3] ? Number(monthDay[3]) : now.getUTCFullYear()
    return ageFromDate(new Date(Date.UTC(year, months[monthDay[1]], day)), now)
  }
  const numeric = lower.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})\b/)
  if (numeric) {
    let year = Number(numeric[3])
    if (year < 100) year += 2000
    const day = Number(numeric[1])
    const month = Number(numeric[2])
    return ageFromDate(new Date(Date.UTC(year, month - 1, day)), now)
  }
  return null
}

export function jobFreshness(posted, maxAgeDays = DEFAULT_MAX_POSTED_AGE_DAYS, now = new Date()) {
  const limit = Number.isFinite(Number(maxAgeDays)) ? Number(maxAgeDays) : DEFAULT_MAX_POSTED_AGE_DAYS
  const ageDays = parsePostedAgeDays(posted, now)
  if (ageDays === null) return { ageDays: null, fresh: null, known: false, maxAgeDays: limit }
  return { ageDays, fresh: ageDays < limit, known: true, maxAgeDays: limit }
}

const FOREIGN_RATES_TO_INR = [
  { code: 'AED', ratio: 22.7, re: /\baed\b|dirham/i },
  { code: 'USD', ratio: 85, re: /\busd\b|\$/i },
  { code: 'EUR', ratio: 100, re: /€|\beur\b|euros?/i },
  { code: 'GBP', ratio: 110, re: /£|\bgbp\b|pounds?/i }
]

function extractNumbers(text) {
  const matches = String(text).match(/\d[\d,]*(?:\.\d+)?/g) || []
  return matches.map((value) => Number(value.replace(/,/g, ''))).filter((value) => Number.isFinite(value))
}

export function parseSalaryMaxLpa(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim()
  if (!raw) return null
  if (/not disclosed|undisclosed|competitive|negotiable|best in industry/i.test(raw) && !/\d/.test(raw)) return null
  const numbers = extractNumbers(raw)
  if (!numbers.length) return null
  const max = Math.max(...numbers)
  const lower = raw.toLowerCase()
  const hasMonth = /(?:per\s*month|monthly|a month|\/month|\/mo\b|\bpm\b)/i.test(lower)
  const hasYear = /(?:per\s*(?:year|annum)|annual|yearly|a year|\/yr|\/year|\bpa\b)/i.test(lower)
  const indian = /₹|rs\.?|inr|rupee|lpa|lakhs?|lacs?|lakh|crore|\bcr\b/i.test(lower)
  if (indian) {
    if (/\b(?:crore|crores|cr)\b/i.test(lower) && !/lpa|lakhs?|lacs?/i.test(lower)) return max * 100
    if (/\blpa\b|lakhs?|lacs?|lakh/i.test(lower)) return max
    if (hasMonth && max <= 99999) return (max * 12) / 100000
    if (max >= 100000) return max / 100000
    return null
  }
  for (const currency of FOREIGN_RATES_TO_INR) {
    if (!currency.re.test(raw)) continue
    let annual = max
    if (hasYear && !hasMonth) annual = max
    else if (hasMonth) annual = max * 12
    else annual = lower.includes(currency.code.toLowerCase()) || /\$|€|£/.test(raw)
      ? (max >= 50000 ? max : max * 12)
      : max
    const lpa = (annual * currency.ratio) / 100000
    return Math.round(lpa * 10) / 10
  }
  if (/\blpa\b|lakhs?|lacs?/i.test(lower)) return max
  if (hasMonth && max <= 999999) return (max * 12) / 100000
  if (max >= 100000) return max / 100000
  return null
}

export function salaryBelowFloor(salaryText, minLpa = DEFAULT_MIN_SALARY_LPA) {
  const floor = Number.isFinite(Number(minLpa)) ? Number(minLpa) : DEFAULT_MIN_SALARY_LPA
  const maxLpa = parseSalaryMaxLpa(salaryText)
  if (maxLpa === null) return { below: false, maxLpa: null, floor }
  return { below: maxLpa <= floor, maxLpa, floor }
}
