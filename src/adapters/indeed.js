import { cleanText, hashId, truncate, uniqueBy } from '../util.js'
import { UserSkippedJob } from '../errors.js'
import { checkAuthAndBlock, findPostedText, longestText, settle } from './common.js'
import { completeApplicationFlow } from '../forms.js'

const BASE = 'https://in.indeed.com'

function searchUrl(config) {
  const location = config.location || 'India'
  const base = /dubai|uae|united arab|emirates/i.test(location) ? 'https://ae.indeed.com' : BASE
  const params = new URLSearchParams({
    q: config.keywords,
    l: location,
    sort: 'date'
  })
  if (config.remote) params.set('sc', '0kf:attr(DSQF7)')
  return `${base}/jobs?${params.toString()}`
}

async function scrollSearch(page, log) {
  for (let index = 0; index < 5; index += 1) {
    await page.evaluate(() => window.scrollBy(0, 1400)).catch(() => undefined)
    await page.waitForTimeout(800)
  }
  const more = page.getByRole('button', { name: /load more jobs|more jobs/i }).first()
  if (await more.isVisible().catch(() => false)) {
    await more.click().catch(() => undefined)
    await page.waitForTimeout(1200)
    log?.('Loaded more Indeed job cards.')
  }
}

async function readCards(page) {
  return page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const cards = []
    const seen = new Set()
    const nodes = [...document.querySelectorAll('div.job_seen_beacon, li.css-5lfssm, div[data-testid="slider_container"], div.cardOutline, [data-jk]')]
    for (const node of nodes) {
      const root = node.closest('div.job_seen_beacon, li, div.cardOutline, div[data-testid="slider_container"], [data-jk]') || node
      const link = root.querySelector('a.jcs-JobTitle, h2 a, a[href*="viewjob"], a[href*="/rc/clk"], a[href*="jk="]')
      const href = link?.getAttribute('href') || ''
      const jk = root.getAttribute('data-jk') || root.querySelector('[data-jk]')?.getAttribute('data-jk') || href.match(/[?&]jk=([a-zA-Z0-9]+)/)?.[1] || ''
      if (!jk || seen.has(jk)) continue
      const title = clean(link?.innerText || root.querySelector('h2 span[title]')?.getAttribute('title') || root.querySelector('h2')?.innerText)
      if (!title) continue
      const company = clean(root.querySelector('[data-testid="company-name"], .companyName, span[data-testid="company-name"], .css-63koeb')?.innerText)
      const locText = clean(root.querySelector('[data-testid="text-location"], .companyLocation, .css-1p0sjhy')?.innerText)
      const salaryNodes = [...root.querySelectorAll('[data-testid="attribute_snippet_testid"], .salary-snippet-container, [class*="salary"]')]
      const salaryRe = /(?:₹|rs\.?|inr|\$|€|£)\s?[\d,.]|\d[\d,.]*\s*(?:lpa|lakhs?|per year|per month|per hour|a year|a month|an hour|annum)/i
      const salary = salaryNodes.map((el) => clean(el.innerText)).find((text) => salaryRe.test(text)) || ''
      const text = clean(root.innerText)
      const posted = clean(root.querySelector('[data-testid="myJobsStateDate"], .date, span[class*="date"]')?.innerText)
        || (text.match(/just posted|posted (?:today|\d+\s+(?:minute|hour|day|week)s?\s+ago)|\b\d+\s+(?:minute|hour|day|week)s?\s+ago/i)?.[0] || '')
      cards.push({
        platform: 'indeed',
        externalId: jk,
        title,
        company,
        location: locText,
        url: `${window.location.origin}/viewjob?jk=${jk}`,
        easyApply: /easily apply/i.test(text),
        posted,
        salary
      })
      seen.add(jk)
    }
    return cards
  })
}

async function markApplyButton(page) {
  return page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const visible = (el) => {
      if (!el) return false
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return false
      const style = window.getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden'
    }
    document.querySelectorAll('[data-ja-indeed-apply]').forEach((el) => el.removeAttribute('data-ja-indeed-apply'))
    const candidates = [...document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"]')]
      .filter((el) => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true')
      .map((el) => ({ el, text: clean(el.innerText || el.value || el.getAttribute('aria-label') || '') }))
      .filter(({ text }) => text && text.length <= 80)
    const preferred = [...document.querySelectorAll('[data-testid="viewjob-indeed-apply"], [data-testid="indeedApplyButton"], button.indeed-apply-button, #indeedApplyButton')]
      .filter(visible)
      .map((el) => ({ el, text: clean(el.innerText || el.value || el.getAttribute('aria-label') || '') }))
      .find(({ text }) => /apply/i.test(text))
    const exact = candidates.find(({ text }) => /^(apply now|apply|apply on company site|continue to apply|apply with indeed|indeed apply|easily apply|apply on indeed|apply with your indeed resume)$/i.test(text))
    const broad = candidates.find(({ text }) => /apply now|apply on company site|easily apply|apply with indeed/i.test(text) && !/sign in|save job|save|report|cancel|close|not interested/i.test(text))
    const match = preferred || exact || broad
    if (!match) return null
    match.el.setAttribute('data-ja-indeed-apply', '1')
    return { text: match.text }
  })
}

async function readSalary(page) {
  return page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const nodes = [...document.querySelectorAll('[data-testid="attribute_snippet_testid"], [data-testid="structured-job-summary"], #salaryInfoAndJobType, .salary-snippet-container, [class*="salary"]')]
    const texts = nodes.map((el) => clean(el.innerText)).filter(Boolean)
    const salaryRe = /(?:₹|rs\.?|inr|\$|€|£)\s?[\d,.]|\d[\d,.]*\s*(?:lpa|lakhs?|per year|per month|per hour|a year|a month|an hour|annum)/i
    return texts.find((text) => salaryRe.test(text)) || ''
  }).catch(() => '')
}

async function readDescription(page) {
  const text = await page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      const style = window.getComputedStyle(el)
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
    }
    const selectors = [
      '.react-native-html-content.simple-job-description-html',
      '.simple-job-description-html',
      '#jobDescriptionText',
      '[data-testid="jobDescriptionText"]',
      '.jobsearch-JobComponent-description',
      '.jobsearch-jobDescriptionText',
      '[class*="jobDescription"]',
      '[data-testid="viewjob-job-content"]'
    ]
    for (const selector of selectors) {
      for (const el of document.querySelectorAll(selector)) {
        if (!visible(el)) continue
        const cleaned = clean(el.innerText || el.textContent)
        if (cleaned.length >= 80) return cleaned
      }
    }
    return ''
  }).catch(() => '')
  if (text) return truncate(cleanText(text), 14000)
  return longestText(page, ['.react-native-html-content', 'article', 'main'], 120)
}

export const indeedAdapter = {
  id: 'indeed',
  label: 'Indeed',
  loginUrl: 'https://secure.indeed.com/auth?hl=en&co=IN&service=my',

  async search(page, config, ctx = {}) {
    const locations = Array.isArray(config.locations) && config.locations.length
      ? config.locations
      : [config.location || 'India']
    const queries = Array.isArray(config.searchQueries) && config.searchQueries.length
      ? config.searchQueries
      : [config.keywords]
    const cards = []
    let lastError = null
    for (const query of queries) for (const location of locations) {
      const url = searchUrl({ ...config, keywords: query, location })
      ctx.log?.(`Searching Indeed (${query} / ${location}): ${url}`)
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 })
        await settle(page, 3000)
        await checkAuthAndBlock(page, 'Indeed')
        await page.waitForSelector('div.job_seen_beacon, a.jcs-JobTitle, div[data-testid="slider_container"]', { timeout: 18000 }).catch(() => undefined)
        await scrollSearch(page, ctx.log)
        cards.push(...await readCards(page))
      } catch (error) {
        if (error?.name === 'LoginRequiredError' || error?.name === 'ManualActionError') throw error
        lastError = error
        ctx.log?.(`Indeed search failed for ${query} / ${location}: ${error.message}`)
      }
    }
    if (!cards.length && lastError) throw lastError
    const unique = uniqueBy(cards, (card) => card.externalId || hashId(card.url))
    ctx.log?.(`Indeed search returned ${unique.length} card(s) across ${queries.length} query(ies) x ${locations.join(', ')}.`)
    return unique
  },

  async openJob(page, job, ctx = {}) {
    await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await settle(page, 2400)
    await checkAuthAndBlock(page, 'Indeed')

    const rawTitle = await page.evaluate(() => {
      const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
      const selectors = ['h1.jobsearch-JobInfoHeader-title', '[data-testid="jobsearch-JobInfoHeader-title"]', 'h1']
      for (const selector of selectors) {
        const el = [...document.querySelectorAll(selector)].find((node) => clean(node.innerText))
        if (el) return clean(el.innerText).replace(/\s+-\s+job post\s*$/i, '')
      }
      return ''
    }).catch(() => '')
    const company = await page.evaluate(() => {
      const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
      const selectors = ['[data-testid="inlineHeader-companyName"]', '[data-testid="inlineHeader-companyName"] a', '[data-testid="company-name"]', '.jobsearch-InlineCompanyRating-companyHeader a', '.css-1saizt3']
      for (const selector of selectors) {
        for (const el of document.querySelectorAll(selector)) {
          const text = clean(el.innerText)
          if (text) return text
        }
      }
      return ''
    }).catch(() => '')
    const loc = await page.evaluate(() => {
      const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
      const selectors = ['[data-testid="inlineHeader-companyLocation"]', '[data-testid="job-location"]', '[data-testid="text-location"]', '.jobsearch-JobInfoHeader-subtitle']
      for (const selector of selectors) {
        for (const el of document.querySelectorAll(selector)) {
          const text = clean(el.innerText)
          if (text) return text
        }
      }
      return ''
    }).catch(() => '')
    const description = await readDescription(page)
    const fullText = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '')
    const posted = findPostedText(fullText) || job.posted || ''
    const button = await markApplyButton(page)
    const salary = await readSalary(page)
    const easyApply = Boolean(button && /easily apply|apply now|apply with indeed|indeed apply/i.test(button.text) && !/company site/i.test(button.text))
    const closed = /This job has expired|no longer accepting applications|This job is no longer available|job has been removed/i.test(fullText)
    const alreadyApplied = /You've applied to this job|You have applied to this job|Applied with Indeed|Already applied for this job/i.test(fullText) || (button ? /^(applied|already applied)/i.test(button.text) : false)
    return {
      title: cleanText(rawTitle) || job.title,
      company: cleanText(company) || job.company,
      location: cleanText(loc) || job.location,
      description,
      easyApply,
      canApply: Boolean(button),
      closed,
      alreadyApplied,
      salary,
      posted
    }
  },

  async apply(page, job, ctx = {}) {
    const { log = () => {}, mode = 'auto', signal, askUser, profile, settings, model, resumePath, screenshot } = ctx
    if (job.url && page.url().split('?')[0] !== job.url.split('?')[0]) {
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 })
      await settle(page, 2200)
    } else {
      await page.bringToFront().catch(() => undefined)
    }
    await checkAuthAndBlock(page, 'Indeed')

    const fullText = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '')
    if (/You've applied to this job|You have applied to this job|Applied with Indeed|Already applied for this job/i.test(fullText)) {
      return { status: 'applied', verified: true, note: 'Indeed shows this job was already applied to.' }
    }
    if (/This job has expired|no longer accepting applications|This job is no longer available|job has been removed/i.test(fullText)) {
      throw new UserSkippedJob('Indeed job is no longer available.')
    }

    const buttonInfo = await markApplyButton(page)
    if (!buttonInfo) {
      const shot = screenshot ? await screenshot(page, 'no-apply') : null
      return {
        status: 'needs_attention',
        verified: false,
        note: 'No Apply button was found on the Indeed job page. You may need to apply manually.',
        screenshot: shot?.url || null
      }
    }
    if (/^applied|already applied/i.test(buttonInfo.text)) {
      return { status: 'applied', verified: true, note: 'Indeed shows this job was already applied to.' }
    }

    log(`Clicking Indeed "${buttonInfo.text}"...`)
    const popupPromise = page.waitForEvent('popup', { timeout: 6000 }).catch(() => null)
    const button = page.locator('[data-ja-indeed-apply="1"]').first()
    await button.scrollIntoViewIfNeeded().catch(() => undefined)
    await button.click({ timeout: 10000 }).catch(async () => {
      await button.evaluate((el) => el.click()).catch(() => undefined)
    })
    const popup = await popupPromise
    await page.waitForTimeout(1800).catch(() => undefined)

    let active = page
    if (popup && !popup.isClosed()) {
      active = popup
      await active.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => undefined)
      await active.waitForTimeout(1200).catch(() => undefined)
    } else {
      await active.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => undefined)
      await active.waitForTimeout(1000).catch(() => undefined)
    }
    if (active.isClosed()) {
      return { status: 'applied', verified: false, note: 'Indeed application window closed after clicking Apply.' }
    }

    const host = new URL(active.url()).hostname
    const onIndeed = host.includes('indeed.com')
    if (!onIndeed) log(`Indeed opened ${host}; continuing on the company application portal.`)
    const result = await completeApplicationFlow(active, {
      profile,
      settings,
      model,
      mode,
      resumePath,
      askUser,
      log,
      signal,
      screenshot,
      job,
      platform: onIndeed ? 'Indeed' : `${job.company || host} portal`,
      rootHint: onIndeed ? '[role="dialog"], .ia-BasePage, #smartapply, .indeed-apply-widget, [data-testid="indeed-apply-widget"], main' : null,
      jobLabel: `${truncate(job.title, 80)}${job.company ? ` at ${job.company}` : ''}`
    })
    if (result.status === 'applied' && active !== page) await active.close().catch(() => undefined)
    return result
  }
}
