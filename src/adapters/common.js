import { cleanText, truncate } from '../util.js'
import { LoginRequiredError } from '../browser.js'
import { detectManualBlock } from '../forms.js'
import { ManualActionError } from '../errors.js'

export async function settle(page, ms = 1500) {
  await page.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => undefined)
  await page.waitForTimeout(ms)
}

export async function checkAuthAndBlock(page, platformLabel) {
  const url = page.url()
  if (/\/(login|nlogin\/login|authwall|signin)(?:\/|$|\?)/i.test(url) || /\/auth(?:\/|$|\?)/i.test(url)) {
    throw new LoginRequiredError(`${platformLabel} opened its login page. Please log in using "Open login browser".`)
  }
  const block = await detectManualBlock(page)
  if (block.blocked) throw new ManualActionError(`${platformLabel}: ${block.reason}`)
}

export async function bodyText(page, max = 12000) {
  const text = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '')
  return truncate(cleanText(text), max)
}

export async function firstText(page, selectors, max = 300) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first()
    if (await locator.count().catch(() => 0)) {
      const text = await locator.innerText({ timeout: 2500 }).catch(() => '')
      const clean = cleanText(text)
      if (clean) return truncate(clean, max)
    }
  }
  return ''
}

export async function longestText(page, selectors, minLength = 120) {
  const result = await page.evaluate(({ selectors, minLength }) => {
    const clean = (value) => String(value ?? '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      const style = window.getComputedStyle(el)
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
    }
    const candidates = []
    for (const selector of selectors) {
      for (const el of document.querySelectorAll(selector)) {
        if (!visible(el)) continue
        const text = clean(el.innerText || el.textContent)
        if (text.length >= minLength) candidates.push(text)
      }
    }
    if (!candidates.length) {
      const main = document.querySelector('main, [role="main"], article')
      if (main) candidates.push(clean(main.innerText))
      candidates.push(clean(document.body.innerText))
    }
    candidates.sort((a, b) => b.length - a.length)
    return candidates[0] || ''
  }, { selectors, minLength })
  return truncate(cleanText(result), 14000)
}

export function findPostedText(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').slice(0, 5000)
  const patterns = [
    /reposted\s+\d+\s+(?:minute|hour|day|week|month)s?\s+ago/i,
    /posted\s+\d+\s+(?:minute|hour|day|week|month)s?\s+ago/i,
    /\b\d+\s+(?:minute|hour|day)s?\s+ago\b/i,
    /\b\d+\s+weeks?\s+ago\b/i,
    /just posted|posted today/i
  ]
  for (const pattern of patterns) {
    const match = raw.match(pattern)
    if (match) return match[0]
  }
  return ''
}

export async function clickIfVisible(locator) {
  if (await locator.isVisible().catch(() => false)) {
    await locator.click({ timeout: 4000 }).catch(() => undefined)
    return true
  }
  return false
}

export function canonicalUrl(href, origin) {
  try {
    const url = new URL(href, origin)
    return `${url.origin}${url.pathname}`
  } catch {
    return String(href || '')
  }
}

export function firstNumberId(text, patterns) {
  for (const pattern of patterns) {
    const match = String(text || '').match(pattern)
    if (match?.[1]) return match[1]
  }
  return ''
}
