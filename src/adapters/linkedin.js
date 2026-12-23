import { cleanText, hashId, truncate, uniqueBy } from '../util.js'
import { UserSkippedJob } from '../errors.js'
import { checkAuthAndBlock, findPostedText, firstText, longestText, settle } from './common.js'
import { completeApplicationFlow } from '../forms.js'

const BASE = 'https://www.linkedin.com'

function searchUrl(config) {
  const location = /^dubai$/i.test(String(config.location || '').trim())
    ? 'Dubai, United Arab Emirates'
    : (config.location || 'India')
  const params = new URLSearchParams({
    keywords: config.keywords,
    location,
    sortBy: 'DD'
  })
  if (config.easyApplyOnly) params.set('f_AL', 'true')
  if (config.remote) params.set('f_WT', '2')
  return `${BASE}/jobs/search/?${params.toString()}`
}

async function scrollSearch(page, log) {
  for (let index = 0; index < 5; index += 1) {
    await page.evaluate(() => {
      const list = document.querySelector('.jobs-search-results-list, .scaffold-layout__list, [class*="jobs-search-results"]')
      if (list) list.scrollTop = list.scrollHeight
      window.scrollBy(0, 900)
    }).catch(() => undefined)
    await page.waitForTimeout(900)
  }
  const loadMore = page.getByRole('button', { name: /show more jobs|load more/i }).first()
  if (await loadMore.isVisible().catch(() => false)) {
    await loadMore.click().catch(() => undefined)
    await page.waitForTimeout(1200)
    log?.('Loaded more LinkedIn job cards.')
  }
}

async function readCards(page) {
  return page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const cards = []
    const seen = new Set()
    const add = (card) => {
      if (!card.externalId || seen.has(card.externalId) || !card.title) return
      seen.add(card.externalId)
      cards.push(card)
    }

    for (const el of document.querySelectorAll('[componentkey^="job-card-component-ref-"]')) {
      const externalId = String(el.getAttribute('componentkey') || '').replace('job-card-component-ref-', '').trim()
      if (!externalId || seen.has(externalId)) continue
      const button = el.closest('[role="button"]') || el.querySelector('[role="button"]') || el
      const raw = button.innerText || el.innerText || ''
      const isMeta = (line) => /^(·|easy apply|be an early applicant|actively reviewing applicants|viewed|verified job|posted .*ago|reposted .*ago|.*\bago)$/i.test(line)
        || /^\((verified job|easy apply)\)$/i.test(line)
      const posted = raw.split('\n').map(clean).find((line) => /(?:re)?posted\s+\d+\s+(?:minute|hour|day|week|month)s?\s+ago|just posted|posted today|\b\d+\s+(?:minute|hour|day|week)s?\s+ago/i.test(line)) || ''
      const lines = raw.split('\n').map(clean).filter((line) => line && !isMeta(line))
      const cleanTitle = (line) => clean(String(line || '').replace(/^Selected,\s*/i, '').replace(/\s*\((?:Verified job|Easy Apply)\)\s*$/i, ''))
      let title = cleanTitle(lines[0] || '')
      let idx = 1
      if (lines[idx] && cleanTitle(lines[idx]) === title) {
        idx += 1
      } else if (lines[idx] && title && cleanTitle(lines[idx]).startsWith(title)) {
        title = cleanTitle(lines[idx])
        idx += 1
      }
      let company = lines[idx] || ''
      let location = lines[idx + 1] || ''
      if (company && cleanTitle(company) === title) {
        idx += 1
        company = lines[idx] || ''
        location = lines[idx + 1] || ''
      }
      add({
        platform: 'linkedin',
        externalId,
        title,
        company,
        location,
        url: `https://www.linkedin.com/jobs/view/${externalId}/`,
        easyApply: /easy apply/i.test(raw),
        posted
      })
    }

    if (!cards.length) {
      const nodes = [...document.querySelectorAll('li[data-occludable-job-id], div[data-job-id], .job-card-container, li.scaffold-layout__list-item, li[data-job-id]')]
      for (const el of nodes) {
        const link = el.querySelector('a[href*="/jobs/view/"]') || el.querySelector('a.job-card-container__link') || el.querySelector('a.job-card-list__title')
        const href = link?.getAttribute('href') || ''
        const idAttr = el.getAttribute('data-job-id') || el.getAttribute('data-occludable-job-id') || el.querySelector('[data-job-id]')?.getAttribute('data-job-id') || ''
        const match = href.match(/\/jobs\/view\/(?:[^/]*-)?(\d+)/) || href.match(/currentJobId=(\d+)/)
        const externalId = idAttr || (match ? match[1] : '')
        if (!externalId || seen.has(externalId)) continue
        const title = clean(link?.innerText) || clean(el.querySelector('.job-card-list__title, .job-card-container__link strong, strong')?.innerText)
        if (!title) continue
        const company = clean(el.querySelector('.artdeco-entity-lockup__subtitle, .job-card-container__primary-description, .job-card-container__company-name')?.innerText)
        const location = clean(el.querySelector('.artdeco-entity-lockup__caption, .job-card-container__metadata-item, .job-card-container__metadata-wrapper li')?.innerText)
        const text = clean(el.innerText)
        const posted = text.match(/(?:re)?posted\s+\d+\s+(?:minute|hour|day|week)s?\s+ago|\b\d+\s+(?:minute|hour|day|week)s?\s+ago|just posted|posted today/i)?.[0] || ''
        const easyApply = /easy apply/i.test(text) || Boolean(el.querySelector('[aria-label*="Easy Apply" i]'))
        add({
          platform: 'linkedin',
          externalId,
          title,
          company,
          location,
          url: `https://www.linkedin.com/jobs/view/${externalId}/`,
          easyApply,
          posted
        })
      }
    }
    return cards
  })
}

export const linkedinAdapter = {
  id: 'linkedin',
  label: 'LinkedIn',
  loginUrl: 'https://www.linkedin.com/login',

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
      ctx.log?.(`Searching LinkedIn (${query} / ${location}): ${url}`)
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 })
        await settle(page, 2500)
        await checkAuthAndBlock(page, 'LinkedIn')
        await page.waitForSelector('[componentkey^="job-card-component-ref-"], li[data-occludable-job-id], div[data-job-id], .job-card-container, .scaffold-layout__list-item', { timeout: 18000 }).catch(() => undefined)
        await scrollSearch(page, ctx.log)
        cards.push(...await readCards(page))
      } catch (error) {
        if (error?.name === 'LoginRequiredError' || error?.name === 'ManualActionError') throw error
        lastError = error
        ctx.log?.(`LinkedIn search failed for ${query} / ${location}: ${error.message}`)
      }
    }
    if (!cards.length && lastError) throw lastError
    const unique = uniqueBy(cards, (card) => card.externalId || hashId(card.url))
    ctx.log?.(`LinkedIn search returned ${unique.length} card(s) across ${queries.length} query(ies) x ${locations.join(', ')}.`)
    return unique
  },

  async openJob(page, job, ctx = {}) {
    await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await settle(page, 2400)
    await checkAuthAndBlock(page, 'LinkedIn')

    const seeMore = page.locator('button.show-more-less-html__button, button:has-text("see more")').first()
    if (await seeMore.isVisible().catch(() => false)) {
      await seeMore.click({ timeout: 3000 }).catch(() => undefined)
      await page.waitForTimeout(600)
    }

    const title = await firstText(page, [
      '.job-details-jobs-unified-top-card__job-title',
      '.jobs-unified-top-card__job-title',
      'h1'
    ]) || job.title
    const company = await firstText(page, [
      '.job-details-jobs-unified-top-card__company-name',
      '.jobs-unified-top-card__company-name',
      '.job-details-jobs-unified-top-card__primary-description-container a',
      'a[href*="/company/"]'
    ]) || job.company
    const location = await firstText(page, [
      '.job-details-jobs-unified-top-card__primary-description-container .tvm__text',
      '.job-details-jobs-unified-top-card__bullet',
      '.jobs-unified-top-card__bullet',
      '.job-details-jobs-unified-top-card__workplace-type'
    ]) || job.location
    const aboutDescription = await page.evaluate(() => {
      const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
      const heading = [...document.querySelectorAll('h2')].find((el) => /^about the job$/i.test(clean(el.innerText)))
      if (!heading) return ''
      const read = (el) => clean(el?.innerText || '').replace(/^about the job\s*/i, '')
      let node = heading.parentElement
      if (!node) return ''
      let text = read(node)
      if (text.length < 120 && node.nextElementSibling) text = read(node.nextElementSibling)
      return text
    }).catch(() => '')
    const legacyDescription = await longestText(page, [
      '.jobs-description__content',
      '.jobs-box__html-content',
      '#job-details',
      '.jobs-description-content__text',
      '.jobs-description',
      '[class*="jobs-description"]'
    ], 160)
    const description = aboutDescription.length >= 120 ? aboutDescription : legacyDescription
    const text = truncate(description, 14000)
    const fullText = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '')
    const posted = findPostedText(fullText) || job.posted || ''

    const easyApplyButton = page.getByRole('button', { name: /easy apply/i }).first()
    const applyButton = page.getByRole('button', { name: /^apply/i }).first()
    const easyApply = await easyApplyButton.isVisible().catch(() => false)
    const canApply = easyApply || await applyButton.isVisible().catch(() => false)
    const closed = /No longer accepting applications/i.test(fullText)
    const alreadyApplied = /You have already applied|Already applied on|Applied \d+ (?:day|week|month|hour)s? ago/i.test(fullText)

    return {
      title: cleanText(title) || job.title,
      company: cleanText(company),
      location: cleanText(location),
      description: text,
      easyApply,
      canApply,
      closed,
      alreadyApplied,
      salary: '',
      posted
    }
  },

  async apply(page, job, ctx = {}) {
    const { log = () => {}, mode = 'review', signal, askUser, profile, settings, model, resumePath, screenshot } = ctx
    if (job.url && page.url().split('?')[0] !== job.url.split('?')[0]) {
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 })
      await settle(page, 2000)
    } else {
      await page.bringToFront().catch(() => undefined)
    }
    await checkAuthAndBlock(page, 'LinkedIn')
    const fullText = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '')
    if (/You have already applied|Already applied on/i.test(fullText)) {
      return { status: 'applied', verified: true, note: 'LinkedIn shows this job was already applied to.' }
    }
    if (/No longer accepting applications/i.test(fullText)) {
      throw new UserSkippedJob('LinkedIn job is no longer accepting applications.')
    }

    const easyApplyButton = page.getByRole('button', { name: /easy apply/i }).first()
    const easyVisible = await easyApplyButton.isVisible().catch(() => false)
    if (!easyVisible) {
      if (ctx.config?.easyApplyOnly) throw new UserSkippedJob('Not an Easy Apply job.')
      const applyButton = page.getByRole('button', { name: /^apply/i }).or(page.getByRole('link', { name: /^apply/i })).first()
      if (await applyButton.isVisible().catch(() => false)) {
        const popupPromise = page.waitForEvent('popup', { timeout: 4500 }).catch(() => null)
        await applyButton.click().catch(async () => {
          await applyButton.evaluate((el) => el.click()).catch(() => undefined)
        })
        const popup = await popupPromise
        await page.waitForTimeout(2200)
        const active = popup && !popup.isClosed() ? popup : page
        await active.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => undefined)
        await active.waitForTimeout(1800)
        const host = new URL(active.url()).hostname
        if (!host.includes('linkedin.com')) {
          log(`LinkedIn opened ${host}; continuing on the company application portal.`)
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
            platform: `${job.company || host} portal`,
            rootHint: null,
            jobLabel: `${job.title}${job.company ? ` at ${job.company}` : ''}`
          })
          if (result.status === 'applied' && active !== page) await active.close().catch(() => undefined)
          return result
        }
        const go = active.locator('a[href*="externalApply"], a:has-text("Apply on company website"), button:has-text("Apply on company website"), a:has-text("Continue to application"), button:has-text("Continue to application")').first()
        if (await go.isVisible().catch(() => false)) {
          const secondPopup = active.waitForEvent('popup', { timeout: 6000 }).catch(() => null)
          await go.click().catch(() => undefined)
          const popup2 = await secondPopup
          await active.waitForTimeout(2500)
          const dest = popup2 && !popup2.isClosed() ? popup2 : active
          await dest.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => undefined)
          const destHost = new URL(dest.url()).hostname
          if (!destHost.includes('linkedin.com')) {
            log(`LinkedIn redirected to ${destHost}; continuing on the company application portal.`)
            const result = await completeApplicationFlow(dest, {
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
              platform: `${job.company || destHost} portal`,
              rootHint: null,
              jobLabel: `${job.title}${job.company ? ` at ${job.company}` : ''}`
            })
            if (result.status === 'applied' && dest !== page && dest !== active) await dest.close().catch(() => undefined)
            return result
          }
        }
      }
      throw new UserSkippedJob('No Easy Apply button was found on this LinkedIn job.')
    }

    log('Clicking Easy Apply...')
    await easyApplyButton.click()
    await page.waitForTimeout(2000)

    const result = await completeApplicationFlow(page, {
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
      platform: 'LinkedIn',
      rootHint: '.jobs-easy-apply-modal, [role="dialog"]',
      jobLabel: `${job.title}${job.company ? ` at ${job.company}` : ''}`
    })

    if (result.status === 'applied') {
      await page.keyboard.press('Escape').catch(() => undefined)
      await page.waitForTimeout(700)
    }
    return result
  }
}
