import { createHash, randomBytes } from 'node:crypto'

export function nowIso() {
  return new Date().toISOString()
}

export function makeId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
}

export function sleep(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      cleanup()
      const error = new Error('Run stopped')
      error.name = 'RunStoppedError'
      reject(error)
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    if (signal?.aborted) {
      cleanup()
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function randomBetween(min, max) {
  const low = Number.isFinite(min) ? min : 0
  const high = Number.isFinite(max) ? Math.max(max, low) : low
  return Math.round(low + Math.random() * (high - low))
}

export function truncate(value, max) {
  const text = String(value ?? '')
  if (!Number.isFinite(max) || text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

export function cleanText(value) {
  return String(value ?? '')
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function normalizeText(value) {
  return cleanText(value).toLowerCase()
}

export function slugify(value) {
  return (
    String(value ?? '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '') || 'jobs'
  )
}

export function hashId(value, length = 12) {
  return createHash('sha1').update(String(value ?? '')).digest('hex').slice(0, length)
}

export function stripCodeFences(text) {
  let value = String(text ?? '').trim()
  if (value.startsWith('```')) {
    value = value.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  }
  return value.trim()
}

export function extractJson(text) {
  const stripped = stripCodeFences(text)
  try {
    return JSON.parse(stripped)
  } catch {
    const start = stripped.indexOf('{')
    const end = stripped.lastIndexOf('}')
    if (start >= 0 && end > start) {
      return JSON.parse(stripped.slice(start, end + 1))
    }
    throw new Error('No JSON object found in model response')
  }
}

export function asString(value, fallback = '') {
  if (value === null || value === undefined) return fallback
  return String(value).trim()
}

export function asStringArray(value) {
  if (!Array.isArray(value)) return []
  return value.map((item) => asString(item)).filter(Boolean).slice(0, 12)
}

export function clampNumber(value, min, max, fallback) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

export function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base
  const result = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      result[key] &&
      typeof result[key] === 'object' &&
      !Array.isArray(result[key])
    ) {
      result[key] = deepMerge(result[key], value)
    } else {
      result[key] = value
    }
  }
  return result
}

export function uniqueBy(items, keyFn) {
  const seen = new Set()
  const out = []
  for (const item of items) {
    const key = keyFn(item)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

export function isAbortError(error) {
  return error?.name === 'RunStoppedError' || error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
}
