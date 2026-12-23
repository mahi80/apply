import { cleanText, hashId, normalizeText, slugify, truncate, uniqueBy } from '../util.js'
import { ManualActionError, RunStoppedError, UserSkippedJob } from '../errors.js'
import { checkAuthAndBlock, findPostedText, firstText, longestText, settle } from './common.js'
import { completeApplicationFlow, applicationComplete, mapFieldFromProfile, scanFields } from '../forms.js'
import { answerFormFields } from '../llm.js'

const BASE = 'https://www.naukri.com'
const NAUKRI_SUCCESS_RE = /applied to\s+["“”']|application (?:was |has been )?(?:sent|submitted|received)|successfully applied|application submitted successfully|your application (?:was |has been )?(?:sent|submitted|completed)/i
const NAUKRI_OOPS_RE = /Oops!|application was not accepted|incomplete information|answer all mandatory questions/i

function searchUrl(config) {
  const keywordSlug = slugify(config.keywords)
  const locationSlug = slugify(config.location || 'India')
  const params = new URLSearchParams({ k: config.keywords })
  if (config.location) params.set('l', config.location)
  return `${BASE}/${keywordSlug}-jobs-in-${locationSlug}?${params.toString()}`
}

async function scrollSearch(page, log) {
  for (let index = 0; index < 5; index += 1) {
    await page.evaluate(() => window.scrollBy(0, 1400)).catch(() => undefined)
    await page.waitForTimeout(800)
  }
  const loadMore = page.getByRole('button', { name: /load more|show more/i }).first()
  if (await loadMore.isVisible().catch(() => false)) {
    await loadMore.click().catch(() => undefined)
    await page.waitForTimeout(1200)
    log?.('Loaded more Naukri job cards.')
  }
}

async function readCards(page) {
  return page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const cards = []
    const seen = new Set()
    const nodes = [...document.querySelectorAll('.srp-jobtuple-wrapper, article.jobTuple, .cust-job-tuple, [data-job-id]')]
    for (const rawNode of nodes) {
      const el = rawNode.closest('.srp-jobtuple-wrapper, article.jobTuple, .cust-job-tuple, article, li') || rawNode
      const anchor = el.querySelector('a.title, a.jobTitle, a[href*="job-listings"], a[href*="/job/"]') || rawNode.querySelector('a[href*="job-listings"], a[href*="/job/"]')
      const href = anchor?.getAttribute('href') || ''
      const idAttr = el.getAttribute('data-job-id') || rawNode.getAttribute('data-job-id') || el.querySelector('[data-job-id]')?.getAttribute('data-job-id') || ''
      const match = href.match(/-(\d{6,})(?:\?|$)/) || href.match(/jobId=(\d+)/)
      const externalId = idAttr || (match ? match[1] : '')
      if (!externalId || seen.has(externalId)) continue
      const title = clean(anchor?.innerText) || clean(el.querySelector('.title, .jobTitle, h2 a, h2')?.innerText)
      if (!title) continue
      const url = href ? `${location.origin}${new URL(href, location.origin).pathname}` : `${location.origin}/job-listings-${externalId}`
      const company = clean(el.querySelector('.comp-name, .companyName, a.comp-name, [class*="comp-name"]')?.innerText)
      const loc = clean(el.querySelector('.locWdth, .loc-wrap, .location, [class*="loc"]')?.innerText)
      const experience = clean(el.querySelector('.expwdth, .exp-wrap, [class*="exp"]')?.innerText)
      const salary = clean(el.querySelector('.sal, .sal-wrap, [class*="sal"]')?.innerText)
      const posted = clean(el.querySelector('.job-post-day, .posted, [class*="post-day"]')?.innerText)
        || (clean(el.innerText).match(/(?:posted\s+)?\d+\s+(?:minute|hour|day|week|month)s?\s+ago|just posted|posted today/i)?.[0] || '')
      cards.push({
        platform: 'naukri',
        externalId,
        title,
        company,
        location: loc,
        url,
        easyApply: true,
        posted,
        experience,
        salary
      })
      seen.add(externalId)
    }
    return cards
  })
}

async function visibleApplyButton(page) {
  for (const selector of ['#apply-button', 'button.apply-button', 'button.applyBtn', 'a.apply-button', 'button:has-text("Apply")', 'a:has-text("Apply")', '[class*="apply-button"]', '[class*="applyBtn"]']) {
    const locator = page.locator(selector).first()
    if (await locator.isVisible().catch(() => false)) return locator
  }
  return null
}

async function readNavOutcome(page) {
  const url = page.url()
  const raw = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '')
  const text = cleanText(raw).replace(/\s+/g, ' ')
  if (NAUKRI_OOPS_RE.test(text)) {
    const match = text.match(/Oops![^.]{0,260}/i)
    return { kind: 'oops', url, message: match ? match[0].trim() : 'Naukri reported incomplete information.' }
  }
  const appliedMatch = text.match(/Applied to\s+["“][^"”]+["”]/i)
  if (appliedMatch || NAUKRI_SUCCESS_RE.test(text) || (await applicationComplete(page))) {
    return { kind: 'success', url, message: appliedMatch ? appliedMatch[0] : 'Naukri confirmed the application.' }
  }
  if (/\/myapply\/saveApply/i.test(url)) return { kind: 'saveApplyPending', url }
  return { kind: 'pending', url }
}

async function waitForOutcome(page, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs
  let last = { kind: 'pending', url: page.url() }
  while (Date.now() < deadline) {
    if (page.isClosed()) return { kind: 'closed', url: '', message: 'Naukri application window closed.' }
    last = await readNavOutcome(page)
    if (last.kind === 'success' || last.kind === 'oops') return last
    await page.waitForTimeout(500)
  }
  return last
}

async function readChat(page) {
  return page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const visible = (el) => {
      if (!el) return false
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return false
      const style = window.getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden'
    }
    const drawer = [...document.querySelectorAll('.chatbot_Drawer')].find(visible)
    if (!drawer) return { visible: false, botItems: [], userItems: [], question: '', hasInput: false, options: [], sendVisible: false, sendText: '' }
    const textOf = (el) => clean(el.innerText || el.textContent || '')
    const botItems = [...drawer.querySelectorAll('li.botItem, .botItem')].map(textOf).filter(Boolean)
    const userItems = [...drawer.querySelectorAll('li.userItem, .userItem')].map(textOf).filter(Boolean)
    const input = [...drawer.querySelectorAll('[contenteditable="true"], textarea, input[type="text"]')].find(visible)
    drawer.querySelectorAll('[data-ja-chat-option]').forEach((el) => el.removeAttribute('data-ja-chat-option'))
    const optionEls = [...drawer.querySelectorAll('.singleselect-radiobutton label, .singleselect-radiobutton [role="radio"], [class*="singleselect"] label')]
      .filter(visible)
      .filter((el, index, list) => list.indexOf(el) === index)
    const options = optionEls.map((el, index) => {
      el.setAttribute('data-ja-chat-option', String(index))
      return { index: String(index), label: textOf(el) }
    }).filter((option) => option.label)
    const send = [...drawer.querySelectorAll('.sendMsg, button, [role="button"]')]
      .find((el) => visible(el) && /^(save|send|submit)$/i.test(textOf(el))) || drawer.querySelector('.sendMsg')
    return {
      visible: true,
      botItems,
      userItems,
      question: botItems[botItems.length - 1] || '',
      hasInput: Boolean(input),
      options,
      inputPlaceholder: clean(input?.getAttribute('data-placeholder') || input?.getAttribute('placeholder') || ''),
      sendVisible: Boolean(send && visible(send)),
      sendText: send ? textOf(send) : ''
    }
  }).catch(() => ({ visible: false, botItems: [], userItems: [], question: '', hasInput: false, options: [], sendVisible: false, sendText: '' }))
}

async function waitForApplyResponse(page, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs
  let last = { kind: 'pending', url: page.url() }
  while (Date.now() < deadline) {
    if (page.isClosed()) return { kind: 'closed', url: '', message: 'Naukri application window closed.' }
    const chat = await readChat(page)
    if (chat.visible) return { kind: 'chat' }
    last = await readNavOutcome(page)
    if (last.kind === 'success' || last.kind === 'oops') return last
    await page.waitForTimeout(500)
  }
  return last
}

async function resolveChatAnswer({ question, options = [], profile, job, settings, model, signal, log, askUser }) {
  const normalizedOptions = options.map((option) => ({ id: option.index, value: option.label, label: option.label }))
  const field = normalizedOptions.length
    ? { id: 'naukri_chat', kind: 'radio', label: question, options: normalizedOptions, required: true }
    : { id: 'naukri_chat', kind: 'text', label: question, required: true }
  const mapped = mapFieldFromProfile(field, profile, job)
  if (mapped !== null && mapped !== undefined && String(mapped).trim()) return String(mapped).trim()
  try {
    const answers = await answerFormFields({
      settings,
      model,
      profile,
      fields: [field],
      signal
    })
    const raw = answers?.naukri_chat
    if (raw !== null && raw !== undefined && String(raw).trim()) return String(raw).trim()
  } catch (error) {
    if (signal?.aborted) throw error
    log(`Local model could not answer Naukri question: ${error.message}`)
  }
  if (askUser) {
    const decision = await askUser({
      type: 'question',
      title: 'Answer needed on Naukri',
      message: question,
      job: job ? { id: job.id, title: job.title, company: job.company, platform: job.platform } : null,
      field: {
        id: 'naukri_chat',
        label: question,
        kind: normalizedOptions.length ? 'radio' : 'text',
        inputType: normalizedOptions.length ? 'radio' : 'text',
        options: normalizedOptions,
        required: true
      }
    })
    if (decision.action === 'answer' && String(decision.value || '').trim()) return String(decision.value).trim()
    throw new UserSkippedJob('Skipped at Naukri question')
  }
  throw new ManualActionError(`Could not answer Naukri question: ${question}`)
}

function pickChatOption(options, answer) {
  const wanted = normalizeText(answer)
  if (!wanted) return null
  return options.find((option) => normalizeText(option.label) === wanted)
    || options.find((option) => normalizeText(option.label).includes(wanted) || wanted.includes(normalizeText(option.label)))
    || null
}

async function completeNaukriChat(page, { profile, settings, model, signal, askUser, log, job }) {
  const maxQuestions = 15
  for (let index = 0; index < maxQuestions; index += 1) {
    if (signal?.aborted) throw new RunStoppedError('Run stopped')
    let chat = await readChat(page)
    if (!chat.visible) {
      const outcome = await waitForOutcome(page, 12000)
      if (outcome.kind === 'saveApplyPending') {
        return { kind: 'success', message: 'Naukri apply confirmation page reached.' }
      }
      return outcome
    }
    const usableChat = (state) => Boolean(state.question) && (state.hasInput || (state.options && state.options.length))
    if (chat.visible && /thank you for (your )?(responses|answers)|responses? (received|recorded|submitted)/i.test(chat.question)) {
      const deadline = Date.now() + 20000
      while (Date.now() < deadline) {
        if (page.isClosed()) return { kind: 'closed', url: '', message: 'Naukri application window closed.' }
        await page.waitForTimeout(500)
        const outcome = await readNavOutcome(page)
        if (outcome.kind === 'success' || outcome.kind === 'oops') return outcome
        if (outcome.kind === 'saveApplyPending') return { kind: 'success', message: 'Naukri apply confirmation page reached.' }
        const bodyText = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '')
        if (NAUKRI_SUCCESS_RE.test(bodyText)) return { kind: 'success', message: 'Naukri confirmed the application.' }
      }
      return readNavOutcome(page)
    }
    if (!usableChat(chat)) {
      await page.waitForTimeout(1200)
      chat = await readChat(page)
      if (!chat.visible) {
        const outcome = await waitForOutcome(page, 12000)
        if (outcome.kind === 'saveApplyPending') {
          return { kind: 'success', message: 'Naukri apply confirmation page reached.' }
        }
        return outcome
      }
      if (!usableChat(chat)) {
        throw new ManualActionError('Naukri additional-question panel did not show a usable question.')
      }
    }

    const question = chat.question
    const options = chat.options || []
    let inputLocator = null
    let answer = await resolveChatAnswer({ question, options, profile, job, settings, model, signal, log, askUser })
    if (options.length) {
      const option = pickChatOption(options, answer)
      if (!option) throw new ManualActionError(`Naukri answer "${truncate(answer, 60)}" did not match an option for: ${truncate(question, 120)}`)
      answer = option.label
      log(`Naukri question: ${truncate(question, 150)} -> ${truncate(answer, 100)}`)
      const optionLocator = page.locator(`.chatbot_Drawer [data-ja-chat-option="${option.index}"]`).first()
      await optionLocator.scrollIntoViewIfNeeded().catch(() => undefined)
      await optionLocator.click({ timeout: 6000 }).catch(async () => {
        await optionLocator.evaluate((el) => el.click()).catch(() => undefined)
      })
      await page.waitForTimeout(500)
    } else {
      log(`Naukri question: ${truncate(question, 150)} -> ${truncate(answer, 100)}`)
      const inputCandidates = page.locator('.chatbot_Drawer [contenteditable="true"], .chatbot_Drawer textarea, .chatbot_Drawer input[type="text"]').filter({ visible: true })
      inputLocator = (await inputCandidates.count().catch(() => 0))
        ? inputCandidates.last()
        : page.locator('.chatbot_Drawer [contenteditable="true"], .chatbot_Drawer textarea, .chatbot_Drawer input[type="text"]').last()
      await inputLocator.click({ timeout: 5000 }).catch(() => undefined)
      await inputLocator.fill(answer, { timeout: 8000 })
      await page.waitForTimeout(400)
    }

    let clicked = false
    const send = page.locator('.chatbot_Drawer .sendMsg').filter({ visible: true }).last()
    if (await send.count().catch(() => 0)) {
      try {
        await send.click({ timeout: 6000 })
        clicked = true
      } catch {}
    }
    if (!clicked) {
      const sendButton = page.locator('.chatbot_Drawer').getByRole('button', { name: /^(save|send|submit)$/i }).last()
      if (await sendButton.isVisible().catch(() => false)) {
        await sendButton.click({ timeout: 5000 }).catch(() => undefined)
        clicked = true
      }
    }
    if (!clicked && inputLocator) await inputLocator.press('Enter').catch(() => undefined)

    const beforeBot = chat.botItems.length
    const deadline = Date.now() + 15000
    let advanced = false
    while (Date.now() < deadline) {
      if (page.isClosed()) return { kind: 'closed', url: '', message: 'Naukri application window closed.' }
      await page.waitForTimeout(500)
      const outcome = await readNavOutcome(page)
      if (outcome.kind === 'success' || outcome.kind === 'oops') return outcome
      const state = await readChat(page)
      if (!state.visible) {
        await page.waitForTimeout(1000)
        const closedOutcome = await readNavOutcome(page)
        if (closedOutcome.kind === 'success' || closedOutcome.kind === 'oops') return closedOutcome
        if (closedOutcome.kind === 'saveApplyPending') {
          return { kind: 'success', message: 'Naukri apply confirmation page reached.' }
        }
        continue
      }
      if (state.botItems.length > beforeBot || (state.question && state.question !== question)) {
        advanced = true
        break
      }
    }
    if (!advanced) {
      const outcome = await readNavOutcome(page)
      if (outcome.kind === 'success' || outcome.kind === 'oops') return outcome
      throw new ManualActionError(`Naukri chatbot did not advance after answering: ${truncate(question, 140)}`)
    }
  }
  throw new ManualActionError('Naukri chatbot asked too many questions without finishing.')
}

async function finishOutcome(page, outcome, screenshot) {
  if (outcome.kind === 'closed') {
    return { status: 'applied', verified: false, note: 'Naukri application window closed after clicking Apply.' }
  }
  if (outcome.kind === 'oops') {
    const shot = screenshot ? await screenshot(page, 'naukri-incomplete') : null
    return {
      status: 'needs_attention',
      verified: false,
      note: outcome.message || 'Naukri reported incomplete information.',
      screenshot: shot?.url || null
    }
  }
  if (outcome.kind === 'success') {
    const shot = screenshot ? await screenshot(page, 'naukri-submitted') : null
    return {
      status: 'applied',
      verified: true,
      note: outcome.message || 'Naukri confirmed the application.',
      screenshot: shot?.url || null
    }
  }
  if (outcome.kind === 'saveApplyPending') {
    const shot = screenshot ? await screenshot(page, 'naukri-saveapply') : null
    return {
      status: 'applied',
      verified: false,
      note: 'Naukri reached the apply confirmation page; verify in the browser.',
      screenshot: shot?.url || null
    }
  }
  const shot = screenshot ? await screenshot(page, 'naukri-pending') : null
  return {
    status: 'needs_attention',
    verified: false,
    note: 'Naukri did not confirm the application after clicking Apply.',
    screenshot: shot?.url || null
  }
}

export const naukriAdapter = {
  id: 'naukri',
  label: 'Naukri',
  loginUrl: 'https://www.naukri.com/nlogin/login',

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
      ctx.log?.(`Searching Naukri (${query} / ${location}): ${url}`)
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 })
        await settle(page, 3000)
        await checkAuthAndBlock(page, 'Naukri')
        await page.waitForSelector('.srp-jobtuple-wrapper, article.jobTuple, .cust-job-tuple, [data-job-id]', { timeout: 18000 }).catch(() => undefined)
        await scrollSearch(page, ctx.log)
        cards.push(...await readCards(page))
      } catch (error) {
        if (error?.name === 'LoginRequiredError' || error?.name === 'ManualActionError') throw error
        lastError = error
        ctx.log?.(`Naukri search failed for ${query} / ${location}: ${error.message}`)
      }
    }
    if (!cards.length && lastError) throw lastError
    const unique = uniqueBy(cards, (card) => card.externalId || hashId(card.url))
    ctx.log?.(`Naukri search returned ${unique.length} card(s) across ${queries.length} query(ies) x ${locations.join(', ')}.`)
    return unique
  },

  async openJob(page, job, ctx = {}) {
    await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await settle(page, 2400)
    await checkAuthAndBlock(page, 'Naukri')

    const title = await firstText(page, ['h1', '.jobTitle', '[class*="job-title"]', '[class*="jobTitle"]']) || job.title
    const company = await firstText(page, ['.companyName', '.comp-name', '[class*="company-name"]', '[class*="companyName"]']) || job.company
    const location = await firstText(page, ['.location', '.locwdth', '[class*="location"]', '[class*="loc"]']) || job.location
    const experience = await firstText(page, ['.experience', '.expwdth', '[class*="experience"]', '[class*="exp"]'])
    const salary = await firstText(page, ['.salary', '.sal', '[class*="salary"]', '[class*="sal"]'])
    const description = await longestText(page, [
      '.job-desc',
      '.jobDescription',
      '.job-description',
      'section.job-desc',
      '[class*="job-desc"]',
      '[class*="jobDescription"]',
      '[class*="description"]'
    ], 160)
    const fullText = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '')
    const posted = await firstText(page, ['.job-post-day', '.posted', '[class*="post-day"]']) || findPostedText(fullText) || job.posted || ''
    const button = await visibleApplyButton(page)
    const buttonText = button ? await button.innerText().catch(() => '') : ''
    const alreadyApplied = /^(applied|already applied)/i.test(cleanText(buttonText)) || /You have already applied|Already applied for this job/i.test(fullText)
    const closed = /job is no longer available|job has expired|no longer accepting/i.test(fullText)
    return {
      title: cleanText(title) || job.title,
      company: cleanText(company),
      location: cleanText(location),
      experience: cleanText(experience),
      salary: cleanText(salary),
      description,
      easyApply: true,
      canApply: Boolean(button),
      closed,
      alreadyApplied,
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
    await checkAuthAndBlock(page, 'Naukri')

    const fullText = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '')
    if (/You have already applied|Already applied for this job/i.test(fullText)) {
      return { status: 'applied', verified: true, note: 'Naukri shows this job was already applied to.' }
    }
    if (/job is no longer available|job has expired|no longer accepting/i.test(fullText)) {
      throw new UserSkippedJob('Naukri job is no longer available.')
    }

    const button = await visibleApplyButton(page)
    if (!button) {
      const shot = screenshot ? await screenshot(page, 'no-apply') : null
      return {
        status: 'needs_attention',
        verified: false,
        note: 'No Apply button was found on the Naukri job page. You may need to apply manually.',
        screenshot: shot?.url || null
      }
    }
    const buttonText = cleanText(await button.innerText().catch(() => ''))
    if (/^applied|already applied/i.test(buttonText)) {
      return { status: 'applied', verified: true, note: 'Naukri shows this job was already applied to.' }
    }

    log(`Clicking Naukri "${buttonText || 'Apply'}"...`)
    const popupPromise = page.waitForEvent('popup', { timeout: 4500 }).catch(() => null)
    await button.click().catch(async () => {
      await button.evaluate((el) => el.click())
    })
    const popup = await popupPromise
    if (popup && !popup.isClosed()) {
      await popup.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => undefined)
      await popup.waitForTimeout(1200).catch(() => undefined)
      const popupHost = new URL(popup.url()).hostname
      if (!popupHost.includes('naukri.com')) {
        log(`Naukri opened ${popupHost}; continuing on the company application portal.`)
        const result = await completeApplicationFlow(popup, {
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
          platform: `${job.company || popupHost} portal`,
          rootHint: null,
          jobLabel: `${job.title}${job.company ? ` at ${job.company}` : ''}`
        })
        if (result.status === 'applied') await popup.close().catch(() => undefined)
        return result
      }
    }

    const active = popup && !popup.isClosed() ? popup : page
    await active.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => undefined)
    await active.waitForTimeout(800).catch(() => undefined)

    const host = new URL(active.url()).hostname
    if (!host.includes('naukri.com')) {
      log(`Naukri redirected to ${host}; continuing on the company application portal.`)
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

    const response = await waitForApplyResponse(active, 12000)
    if (response.kind === 'chat') {
      log('Naukri opened additional questions; answering them with profile and local model...')
      const outcome = await completeNaukriChat(active, { profile, settings, model, signal, askUser, log, job })
      const result = await finishOutcome(active, outcome, screenshot)
      if (result.status === 'applied' && active !== page) await active.close().catch(() => undefined)
      return result
    }
    if (response.kind === 'success' || response.kind === 'oops' || response.kind === 'saveApplyPending' || response.kind === 'closed') {
      const result = await finishOutcome(active, response, screenshot)
      if (result.status === 'applied' && active !== page) await active.close().catch(() => undefined)
      return result
    }

    const lateHost = new URL(active.url()).hostname
    if (!lateHost.includes('naukri.com')) {
      log(`Naukri redirected to ${lateHost}; continuing on the company application portal.`)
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
        platform: `${job.company || lateHost} portal`,
        rootHint: null,
        jobLabel: `${job.title}${job.company ? ` at ${job.company}` : ''}`
      })
      if (result.status === 'applied' && active !== page) await active.close().catch(() => undefined)
      return result
    }

    const scan = await scanFields(active, null).catch(() => ({ fields: [] }))
    if ((scan.fields || []).length) {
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
        platform: 'Naukri',
        rootHint: null,
        jobLabel: `${job.title}${job.company ? ` at ${job.company}` : ''}`
      })
      if (result.status === 'applied' && active !== page) await active.close().catch(() => undefined)
      return result
    }

    const shot = screenshot ? await screenshot(active, 'naukri-no-response') : null
    if (active !== page) await active.close().catch(() => undefined)
    return {
      status: 'needs_attention',
      verified: false,
      note: 'Naukri did not show a confirmation or additional questions after clicking Apply.',
      screenshot: shot?.url || null
    }
  }
}
