import { cleanText, normalizeText } from './util.js'
import { answerFormFields, planPageAction } from './llm.js'
import { LoginRequiredError } from './browser.js'
import { ManualActionError, UserSkippedJob, RunStoppedError } from './errors.js'

const CONSENT_RE = /certify|confirm|agree|consent|acknowledge|terms|accurate|declaration|privacy policy|information is true/i
const COUNTRY_CODE_RE = /country.*code|phone.*code|dial(?:ing)?\s*code/i

export function hasSeparateCountryCode(fields) {
  return (fields || []).some((field) => COUNTRY_CODE_RE.test(normalizeText(field.label)))
}

export async function detectManualBlock(page) {
  const url = page.url()
  const text = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '')
  if (/\/checkpoint|\/challenge|\/captcha|\/authwall/i.test(url)) {
    return { blocked: true, reason: 'The site opened a security or login wall.' }
  }
  if (/verify you are human|security verification|solve the captcha|enter the characters|type (the )?(text|characters) (below|shown|in the image)|captcha cannot be empty|enter (the )?captcha|load new captcha|i['’]?m not a robot|unusual activity|confirm you.{0,3}re not a robot|two-factor authentication|enter the verification code|enter otp|verify your identity|access denied|request blocked|too many requests|rate limit exceeded|checking your browser/i.test(text)) {
    return { blocked: true, reason: 'The site is asking for a CAPTCHA, OTP or security verification.' }
  }
  return { blocked: false, reason: '' }
}

export async function dismissObstructions(page, log = () => {}) {
  const marked = await page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const visible = (el) => {
      if (!el) return false
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) return false
      const style = window.getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
    }
    document.querySelectorAll('[data-ja-dismiss]').forEach((el) => el.removeAttribute('data-ja-dismiss'))
    const bannerSelectors = [
      '[id*="cookie" i]', '[class*="cookie" i]', '[id*="consent" i]', '[class*="consent" i]',
      '[aria-label*="cookie" i]', '[aria-label*="consent" i]', '[class*="privacy-banner" i]',
      '[class*="gdpr" i]', '[id*="gdpr" i]', '[role="dialog"]', '[aria-modal="true"]', '.modal', '[class*="banner" i]'
    ]
    const containers = []
    const seen = new Set()
    for (const selector of bannerSelectors) {
      for (const el of document.querySelectorAll(selector)) {
        if (seen.has(el) || !visible(el)) continue
        seen.add(el)
        containers.push(el)
      }
    }
    const acceptRe = /^(accept|accept( all)?( cookies)?|allow( all)?( cookies)?|i agree( to all)?|agree( and continue)?|yes,? i agree|got it|understood|ok(ay)?|close|dismiss|allow essential( only)?|continue with essential only)$/i
    for (const container of containers.reverse()) {
      const text = clean(container.innerText).slice(0, 600)
      const isCookie = /cookie|consent|privacy preference|gdpr|tracking technologies/i.test(text)
      const isPromo = /newsletter|subscribe|special offer|promotion|don't miss|sign up for updates/i.test(text)
      const hasAppForm = Boolean(container.querySelector('input[type="file"], textarea')) || container.querySelectorAll('input:not([type="hidden"])').length > 3
      if (!isCookie && (hasAppForm || !isPromo)) continue
      const buttons = [...container.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a')].filter(visible)
      let choice = buttons.find((el) => acceptRe.test(clean(el.innerText || el.value || el.getAttribute('aria-label') || '')))
      if (!choice && (isCookie || isPromo)) {
        choice = buttons.find((el) => /^(close|dismiss|no thanks|not now|×|x)$/i.test(clean(el.innerText || el.getAttribute('aria-label') || '')))
      }
      if (choice) {
        choice.setAttribute('data-ja-dismiss', '1')
        return { text: clean(choice.innerText || choice.value || choice.getAttribute('aria-label') || 'close'), cookie: isCookie }
      }
    }
    return null
  }).catch(() => null)
  if (!marked) return false
  const locator = page.locator('[data-ja-dismiss="1"]').first()
  await locator.scrollIntoViewIfNeeded().catch(() => undefined)
  await locator.click({ timeout: 4000 }).catch(async () => {
    await locator.evaluate((el) => el.click()).catch(() => undefined)
  })
  await page.waitForTimeout(500).catch(() => undefined)
  log(`Dismissed ${marked.cookie ? 'cookie/consent' : 'promotional'} overlay ("${marked.text}").`)
  return true
}

async function loginGateInfo(page) {
  return page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const visible = (el) => {
      if (!el) return false
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) return false
      const style = window.getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden'
    }
    document.querySelectorAll('[data-ja-sso]').forEach((el) => el.removeAttribute('data-ja-sso'))
    const url = location.href
    const onGoogle = /accounts\.google\.com/i.test(url)
    const password = [...document.querySelectorAll('input[type="password"]')].some(visible)
    const ssoNodes = [...document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"]')]
      .filter(visible)
      .map((el) => ({ el, text: clean(el.innerText || el.value || el.getAttribute('aria-label') || '') }))
      .filter(({ text }) => text.length <= 70 && (/(sign in|sign up|continue|log in|login) with google/i.test(text) || /(sign in|continue) with gmail/i.test(text) || /sign in using google|google account|^google$/i.test(text)))
    if (ssoNodes.length) ssoNodes[0].el.setAttribute('data-ja-sso', '1')
    const bodyText = clean(document.body?.innerText || '').slice(0, 2500)
    const googleChallenge = onGoogle && /(enter your password|2-step verification|verification code|tap yes|check your phone|confirm your password|try another way)/i.test(bodyText)
    const loginPrompt = /(sign in to (continue|your account|apply)|log in to (continue|apply)|enter your password|sign in to your account|sign in or create an account|create an account to (continue|apply|view)|join now to apply|create an account to apply|please (sign in|log in) to (continue|apply)|login to apply)/i.test(bodyText)
    const signupPrompt = /(create (?:an |your )?account to (?:continue|apply|view|proceed)|sign up to (?:continue|apply|view|proceed)|register to (?:continue|apply|view|proceed)|new user\? (?:register|sign up))/i.test(bodyText)
    const loginUrl = /(?:^|\/)(login|signin|sign-in|sign_in|auth|sso|account\/login)(?:\/|$|\?)/i.test(location.pathname + location.search)
    const signupUrl = /(?:^|\/)(register|registration|signup|sign-up|sign_up|create-account|join)(?:\/|$|\?)/i.test(location.pathname + location.search)
    const signupCta = [...document.querySelectorAll('button, a, [role="button"]')]
      .some((el) => visible(el) && /^(create (?:an |your )?account|create account|sign up(?: free)?|register|join now|get started|new user\??)$/i.test(clean(el.innerText || el.getAttribute('aria-label') || '')))
    const dialogOpen = [...document.querySelectorAll('[role="dialog"], .modal, [class*="modal"], [class*="auth"]')].some(visible)
    const signupWall = signupUrl || signupPrompt || (signupCta && dialogOpen && (password || loginPrompt || ssoNodes.length > 0))
    const active = onGoogle || password || googleChallenge || loginPrompt || loginUrl || signupWall
    return {
      url,
      host: location.hostname,
      onGoogle,
      password,
      sso: ssoNodes.length > 0,
      googleChallenge,
      loginPrompt,
      signupPrompt,
      loginUrl,
      signupUrl,
      active
    }
  }).catch(() => ({ onGoogle: false, password: false, sso: false, googleChallenge: false, loginPrompt: false, signupPrompt: false, loginUrl: false, signupUrl: false, active: false, host: '' }))
}

async function googleNeedsHuman(active) {
  return active.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const visible = (el) => {
      if (!el) return false
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) return false
      const style = window.getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden'
    }
    const hasPassword = [...document.querySelectorAll('input[type="password"]')].some(visible)
    const text = clean(document.body?.innerText || '')
    return hasPassword || /(enter your password|2-step verification|verification code|tap yes|check your phone|confirm your password|try another way|verify it.s you)/i.test(text)
  }).catch(() => false)
}

async function driveGoogleAccount(active, profile) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await active.waitForTimeout(1500)
    if (!/accounts\.google\.com/i.test(active.url())) return { done: true, needsHuman: false }
    if (await googleNeedsHuman(active)) return { done: false, needsHuman: true }
    const email = String(profile?.email || '').trim()
    let clicked = false
    if (email) {
      const byAttr = active.locator(`[data-email="${email}"], [data-identifier="${email}"]`).first()
      if (await byAttr.count().catch(() => 0)) {
        await byAttr.click({ timeout: 5000 }).catch(() => undefined)
        clicked = true
      } else {
        const byText = active.getByText(email, { exact: false }).first()
        if (await byText.isVisible().catch(() => false)) {
          await byText.click({ timeout: 5000 }).catch(() => undefined)
          clicked = true
        }
      }
    }
    if (!clicked) {
      const account = active.locator('[data-email], [data-authuser], [role="link"]:has-text("@"), li:has-text("@")')
        .filter({ hasNotText: /use another account|add another account|remove an account/i })
        .first()
      if (await account.isVisible().catch(() => false)) {
        await account.click({ timeout: 5000 }).catch(() => undefined)
        clicked = true
      }
    }
    if (!clicked && email) {
      const emailInput = active.locator('input[type="email"], input[name="identifier"], input[autocomplete="username"]').first()
      if (await emailInput.isVisible().catch(() => false)) {
        await emailInput.fill(email, { timeout: 5000 }).catch(() => undefined)
        await active.waitForTimeout(400)
        const next = active.getByRole('button', { name: /^(next|continue)$/i }).first()
        if (await next.isVisible().catch(() => false)) {
          await next.click({ timeout: 5000 }).catch(() => undefined)
          clicked = true
        }
      }
    }
    if (!clicked && email) {
      const useAnother = active.getByText(/use another account/i).first()
      if (await useAnother.isVisible().catch(() => false)) {
        await useAnother.click({ timeout: 5000 }).catch(() => undefined)
        await active.waitForTimeout(900)
        const emailInput = active.locator('input[type="email"], input[name="identifier"]').first()
        if (await emailInput.isVisible().catch(() => false)) {
          await emailInput.fill(email, { timeout: 5000 }).catch(() => undefined)
          await active.waitForTimeout(300)
          const next = active.getByRole('button', { name: /^(next|continue)$/i }).first()
          if (await next.isVisible().catch(() => false)) {
            await next.click({ timeout: 5000 }).catch(() => undefined)
            clicked = true
          }
        }
      }
    }
    if (!clicked) {
      const button = active.getByRole('button', { name: /^(continue|next|allow|confirm|grant access)$/i }).first()
      if (await button.isVisible().catch(() => false)) {
        await button.click({ timeout: 5000 }).catch(() => undefined)
        clicked = true
      }
    }
    if (!clicked) break
    await active.waitForTimeout(2000)
  }
  await active.waitForTimeout(800)
  if (!/accounts\.google\.com/i.test(active.url())) return { done: true, needsHuman: false }
  return { done: false, needsHuman: await googleNeedsHuman(active) }
}

async function tryGoogleSso(page, { profile, askUser, log, screenshot, job }) {
  let gate = await loginGateInfo(page)
  let active = page
  let popup = null
  if (!gate.onGoogle && !gate.sso && gate.active) {
    const createAccount = page.locator('button, a, [role="button"]')
      .filter({ hasText: /^(create (?:an |your )?account|create account|sign up(?: free)?|register|join now|get started|new user\??)$/i })
      .first()
    if (await createAccount.isVisible().catch(() => false)) {
      log('Portal needs an account; opening its create-account/sign-up flow to continue with your signed-in Google session...')
      await createAccount.scrollIntoViewIfNeeded().catch(() => undefined)
      await createAccount.click({ timeout: 8000 }).catch(async () => {
        await createAccount.evaluate((el) => el.click()).catch(() => undefined)
      })
      await page.waitForTimeout(2000)
      gate = await loginGateInfo(page)
    }
  }
  if (gate.onGoogle) {
    active = page
  } else if (gate.sso) {
    log('Continuing with Google sign-in using the signed-in Edge session...')
    const popupPromise = page.waitForEvent('popup', { timeout: 6000 }).catch(() => null)
    const button = page.locator('[data-ja-sso="1"]').first()
    await button.scrollIntoViewIfNeeded().catch(() => undefined)
    await button.click({ timeout: 8000 }).catch(async () => {
      await button.evaluate((el) => el.click()).catch(() => undefined)
    })
    popup = await popupPromise
    await page.waitForTimeout(2200)
    if (popup && !popup.isClosed()) active = popup
    else if (/accounts\.google\.com/i.test(page.url())) active = page
    else {
      const still = await loginGateInfo(page)
      if (!still.password && !still.loginPrompt && !still.sso && !still.signupPrompt) return { progressed: true, skipped: false }
      return { progressed: false, skipped: false }
    }
  } else {
    return { progressed: false, skipped: false }
  }

  const result = await driveGoogleAccount(active, profile)
  if (result.done) {
    await page.waitForTimeout(1500)
    if (popup && !popup.isClosed() && !/accounts\.google\.com/i.test(popup.url())) {
      await popup.close().catch(() => undefined)
    }
    return { progressed: true, skipped: false }
  }
  if (result.needsHuman) {
    log('Google sign-in needs a password or verification code from you.')
    if (!askUser) return { progressed: false, skipped: false }
    const shot = screenshot ? await screenshot(active, 'google-signin') : null
    const decision = await askUser({
      type: 'approval',
      title: 'Google sign-in needs you',
      message: 'Google is asking for a password or verification code. Complete it in the Edge window, then click Continue.',
      job: job ? { id: job.id, title: job.title, company: job.company, platform: job.platform } : null,
      buttonLabel: 'Continue after Google sign-in',
      screenshot: shot?.url || null
    })
    if (decision.action !== 'approve') return { progressed: false, skipped: true }
    await page.waitForTimeout(2000)
    if (popup && !popup.isClosed() && !/accounts\.google\.com/i.test(popup.url())) {
      await popup.close().catch(() => undefined)
    }
    return { progressed: true, skipped: false }
  }
  return { progressed: false, skipped: false }
}

async function requestManualLogin(page, { askUser, log, screenshot, job }) {
  const host = new URL(page.url()).hostname
  if (!askUser) return false
  log(`Sign-in is needed on ${host}. Waiting for you to complete it in the Edge window.`)
  const shot = screenshot ? await screenshot(page, 'login-needed') : null
  const decision = await askUser({
    type: 'approval',
    title: 'Sign-in needed',
    message: `Sign in on ${host} in the Edge window (Google, email or SSO), then click Continue.`,
    job: job ? { id: job.id, title: job.title, company: job.company, platform: job.platform } : null,
    buttonLabel: 'Continue after sign-in',
    screenshot: shot?.url || null
  })
  if (decision.action !== 'approve') throw new UserSkippedJob('Skipped at sign-in step')
  await page.waitForTimeout(2500)
  return true
}

async function findRootLocator(page, rootHint) {
  if (rootHint) {
    const hinted = page.locator(rootHint).filter({ visible: true }).last()
    if (await hinted.count().catch(() => 0)) return hinted
  }
  return page.locator('body')
}

export async function scanFields(page, rootHint = null) {
  return page.evaluate(({ rootHint }) => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const niceLabel = (value) => clean(value).replace(/\*+/g, '').replace(/\s+Required\s*$/i, '').trim()
    const visible = (el) => {
      if (!el) return false
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        const label = el.closest('label') || (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null)
        if (!label) return false
        const rect2 = label.getBoundingClientRect()
        return rect2.width > 0 && rect2.height > 0
      }
      const style = window.getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden'
    }
    const rawText = (node) => clean(node?.innerText || node?.textContent || '')
    const labelOf = (el) => {
      const aria = el.getAttribute('aria-label')
      if (aria && clean(aria)) return clean(aria)
      const labelledBy = el.getAttribute('aria-labelledby')
      if (labelledBy) {
        const text = labelledBy.split(/\s+/).map((id) => rawText(document.getElementById(id))).filter(Boolean).join(' ')
        if (text) return text
      }
      if (el.id) {
        const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`)
        if (label && !label.querySelector('input, select, textarea')) {
          const text = rawText(label)
          if (text) return text
        }
      }
      const wrap = el.closest('label')
      if (wrap) {
        const text = rawText(wrap)
        if (text) return text
      }
      const group = el.closest('.fb-dash-form-element, .jobs-easy-apply-form-element, [data-test-form-element], .form-group, .form-element, .field, .input-group, .ant-form-item')
      if (group) {
        const candidates = group.querySelectorAll('legend, label, .fb-dash-form-element__label, .jobs-easy-apply-form-element__label, [data-test-form-element-label], .form-label, .field-label, .control-label, .ant-form-item-label, span[class*="label"]')
        for (const candidate of candidates) {
          if (candidate.contains(el)) continue
          const text = rawText(candidate)
          if (text && text.length < 300) return text
        }
      }
      const prev = el.previousElementSibling
      if (prev && !prev.querySelector('input, select, textarea')) {
        const text = rawText(prev)
        if (text && text.length < 250) return text
      }
      if (el.getAttribute('placeholder')) return clean(el.getAttribute('placeholder'))
      return clean(el.getAttribute('name') || '')
    }
    const requiredOf = (el, rawLabel) => {
      if (el.required) return true
      if (el.getAttribute('aria-required') === 'true') return true
      if (el.closest('[aria-required="true"]')) return true
      const aria = el.getAttribute('aria-label') || ''
      if (/\brequired\b/i.test(aria)) return true
      if (/\*/.test(rawLabel || '') || /\brequired\b/i.test(rawLabel || '')) return true
      return false
    }
    const invalidOf = (el) => {
      if (el.getAttribute('aria-invalid') === 'true') return true
      try {
        if (el.matches(':invalid')) return true
      } catch {}
      const own = `${typeof el.className === 'string' ? el.className : ''} ${el.getAttribute('data-testid') || ''}`
      if (/(?:^|[-_ ])(invalid|error|has-error|is-invalid|input-error)/i.test(own)) return true
      const container = el.closest('.form-group, .form-element, .field, .fb-dash-form-element, .jobs-easy-apply-form-element, [data-test-form-element], .ant-form-item')
      return Boolean(container && container.querySelector('.error, .error-message, .field-error, .validation-error, [role="alert"], [class*="error" i]'))
    }

    document.querySelectorAll('[data-ja-id]').forEach((el) => el.removeAttribute('data-ja-id'))
    document.querySelectorAll('[data-ja-action]').forEach((el) => el.removeAttribute('data-ja-action'))

    const isSubscriptionForm = (el) => {
      const own = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('name') || ''}`
      if (/notifiedEmail|newsletter|subscribe|job[-_ ]?alert|jobnotif/i.test(own)) return true
      const text = clean(el.innerText || '').slice(0, 300)
      return /(sign up|subscribe|get).{0,30}(job alert|alerts|newsletter)|job alert/i.test(text)
    }
    const isSubscriptionInput = (el) => {
      const own = `${el.id || ''} ${el.getAttribute('name') || ''} ${typeof el.className === 'string' ? el.className : ''}`
      if (/notifiedEmail|newsletter|subscribe|job[-_ ]?alert|jobnotif/i.test(own)) return true
      return /your@email\.com|enter your email address/i.test(`${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''}`) && el.closest('form') && isSubscriptionForm(el.closest('form'))
    }

    let root = null
    if (rootHint) {
      const hinted = [...document.querySelectorAll(rootHint)].filter(visible)
      if (hinted.length) root = hinted[hinted.length - 1]
    }
    if (!root) {
      const selectors = ['.jobs-easy-apply-modal', '[data-testid="dialog-content"]', '[role="dialog"]', '[aria-modal="true"]', '.apply-modal', '.modal', '.apply-flow', '.apply-form', 'form']
      const seen = new Set()
      const candidates = []
      for (const selector of selectors) {
        for (const el of document.querySelectorAll(selector)) {
          if (seen.has(el) || !visible(el)) continue
          seen.add(el)
          if (isSubscriptionForm(el)) continue
          const inputs = [...el.querySelectorAll('input:not([type="hidden"]), textarea, select, [role="combobox"], [contenteditable="true"]')].filter(visible)
          if (!inputs.length) continue
          let score = inputs.length
          if (el.querySelector('input[type="file"]')) score += 4
          if (el.querySelector('input[type="email"]')) score += 2
          if (el.querySelector('textarea')) score += 2
          if (el.matches('form')) score += 1
          candidates.push({ el, score })
        }
      }
      if (candidates.length) {
        candidates.sort((a, b) => b.score - a.score)
        root = candidates[0].el
      }
    }
    if (!root) {
      const dialogs = [...document.querySelectorAll('.jobs-easy-apply-modal, [data-testid="dialog-content"], [role="dialog"], [aria-modal="true"], .apply-modal, .modal.show')].filter(visible)
      root = dialogs.length ? dialogs[dialogs.length - 1] : (document.querySelector('main') || document.body)
    }

    const fields = []
    let counter = 0
    let radioGroupCounter = 0

    let fileInputs = [...root.querySelectorAll('input[type="file"]')]
    if (!fileInputs.length) {
      fileInputs = [...document.querySelectorAll('input[type="file"]')].filter((el) => {
        if (el.closest('[data-ja-subscription], footer form')) return false
        const context = `${el.id || ''} ${el.name || ''} ${el.getAttribute('accept') || ''} ${el.getAttribute('aria-label') || ''} ${el.parentElement?.innerText || ''}`
        return /resume|cv|upload|attach/i.test(context)
      })
    }
    fileInputs.forEach((el, index) => {
      const id = `file_${index}`
      el.setAttribute('data-ja-id', id)
      const label = labelOf(el)
      fields.push({
        id,
        kind: 'file',
        label: niceLabel(label) || 'Resume upload',
        required: false,
        accept: el.getAttribute('accept') || '',
        multiple: Boolean(el.multiple)
      })
    })

    const radioEls = [...root.querySelectorAll('input[type="radio"]')].filter((el) => !el.disabled && visible(el))
    const radioGroups = new Map()
    for (const radio of radioEls) {
      const key = radio.name || `__unnamed_${radioGroups.size}`
      if (!radioGroups.has(key)) radioGroups.set(key, [])
      radioGroups.get(key).push(radio)
    }
    for (const [name, items] of radioGroups) {
      const container = items[0].closest('fieldset, .fb-dash-form-element, .jobs-easy-apply-form-element, [data-test-form-element], .form-group, .form-element, .field, .ant-form-item, .radio-group') || root
      let rawGroupLabel = ''
      const preferred = container.querySelector('legend, .fb-dash-form-element__label, .jobs-easy-apply-form-element__label, [data-test-form-element-label], .form-label, .field-label, .question-label, .ant-form-item-label, span[class*="label"]')
      if (preferred) rawGroupLabel = rawText(preferred)
      if (!rawGroupLabel) {
        const candidates = [...container.querySelectorAll('label')]
        for (const candidate of candidates) {
          if (candidate.contains(items[0])) continue
          const text = rawText(candidate)
          if (text && !items.some((item) => rawText(item.closest('label')) === text)) {
            rawGroupLabel = text
            break
          }
        }
      }
      if (!rawGroupLabel) rawGroupLabel = items[0].getAttribute('aria-label') || name || 'Choose an option'
      const options = items.map((radio, index) => {
        const id = `radio_${radioGroupCounter}_${index}`
        radio.setAttribute('data-ja-id', id)
        const optLabel = rawText(radio.closest('label')) || radio.getAttribute('aria-label') || radio.value || `Option ${index + 1}`
        return { id, value: radio.value, label: clean(optLabel), checked: radio.checked }
      })
      const current = options.find((option) => option.checked)?.label || ''
      const required = items.some((item) => requiredOf(item, rawText(item.closest('label')) || rawGroupLabel))
      const invalid = items.some((item) => invalidOf(item))
      fields.push({
        id: `radio_group_${radioGroupCounter}`,
        kind: 'radio',
        label: niceLabel(rawGroupLabel),
        name,
        required,
        invalid,
        options,
        currentValue: current
      })
      radioGroupCounter += 1
    }

    const customRadios = [...root.querySelectorAll('[role="radio"]')].filter((el) => {
      if (['INPUT'].includes(el.tagName)) return false
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false
      return visible(el)
    })
    const customRadioGroups = new Map()
    for (const radio of customRadios) {
      const key = radio.closest('[role="radiogroup"], fieldset, .form-group, .form-element, .field, .fb-dash-form-element, .jobs-easy-apply-form-element, [data-test-form-element], .ant-form-item') || root
      if (!customRadioGroups.has(key)) customRadioGroups.set(key, [])
      customRadioGroups.get(key).push(radio)
    }
    for (const [container, items] of customRadioGroups) {
      const groupEl = container.matches('[role="radiogroup"]') ? container : (container.querySelector('[role="radiogroup"]') || container)
      let rawGroupLabel = groupEl.getAttribute('aria-label') || ''
      if (!rawGroupLabel && groupEl.getAttribute('aria-labelledby')) {
        rawGroupLabel = groupEl.getAttribute('aria-labelledby').split(/\s+/).map((id) => rawText(document.getElementById(id))).filter(Boolean).join(' ')
      }
      if (!rawGroupLabel) {
        const preferred = container.querySelector('legend, .form-label, .field-label, .question-label, .fb-dash-form-element__label, .jobs-easy-apply-form-element__label, [data-test-form-element-label], [class*="label" i]')
        if (preferred && !preferred.contains(items[0])) rawGroupLabel = rawText(preferred)
      }
      if (!rawGroupLabel) rawGroupLabel = items[0].getAttribute('aria-label') || 'Choose an option'
      const options = items.map((radio, index) => {
        const id = `custom_radio_${radioGroupCounter}_${index}`
        radio.setAttribute('data-ja-id', id)
        return { id, value: radio.getAttribute('data-value') || clean(radio.innerText) || `Option ${index + 1}`, label: clean(radio.innerText || radio.getAttribute('aria-label') || `Option ${index + 1}`), checked: radio.getAttribute('aria-checked') === 'true' }
      })
      if (!options.length) continue
      const current = options.find((option) => option.checked)?.label || ''
      fields.push({
        id: `custom_radio_group_${radioGroupCounter}`,
        kind: 'radio',
        label: niceLabel(rawGroupLabel),
        name: `custom_${radioGroupCounter}`,
        required: requiredOf(items[0], rawGroupLabel),
        invalid: items.some((item) => invalidOf(item)),
        options,
        currentValue: current
      })
      radioGroupCounter += 1
    }

    const checkboxes = [...root.querySelectorAll('input[type="checkbox"], [role="checkbox"]')].filter((el) => {
      if (!['INPUT'].includes(el.tagName) && el.getAttribute('aria-checked') === 'true') return false
      return !el.disabled && el.getAttribute('aria-disabled') !== 'true' && visible(el)
    })
    checkboxes.forEach((el) => {
      const id = `checkbox_${counter++}`
      el.setAttribute('data-ja-id', id)
      const rawLabel = labelOf(el)
      const label = niceLabel(rawLabel)
      if (!label) return
      const checked = el.tagName === 'INPUT' ? el.checked : el.getAttribute('aria-checked') === 'true'
      fields.push({
        id,
        kind: 'checkbox',
        label,
        required: requiredOf(el, rawLabel),
        invalid: invalidOf(el),
        checked
      })
    })

    const selects = [...root.querySelectorAll('select')].filter((el) => !el.disabled && visible(el))
    selects.forEach((el) => {
      const id = `select_${counter++}`
      el.setAttribute('data-ja-id', id)
      const rawLabel = labelOf(el)
      const options = [...el.options].map((option) => ({ value: option.value, label: clean(option.textContent) }))
      const selected = options[el.selectedIndex]
      const placeholder = !el.value || /^(select|choose|please|--|none)/i.test(selected?.label || '')
      fields.push({
        id,
        kind: 'select',
        domId: el.id || '',
        name: el.name || '',
        label: niceLabel(rawLabel) || 'Select an option',
        required: requiredOf(el, rawLabel),
        invalid: invalidOf(el),
        options,
        currentValue: placeholder ? '' : el.value,
        selectedLabel: selected?.label || ''
      })
    })

    const customCombos = [...root.querySelectorAll('[role="combobox"]')].filter((el) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) return false
      if (el.disabled || el.getAttribute('aria-disabled') === 'true' || !visible(el)) return false
      if (el.hasAttribute('data-value')) return false
      return true
    })
    customCombos.forEach((el) => {
      const id = `combo_${counter++}`
      el.setAttribute('data-ja-id', id)
      const rawLabel = labelOf(el)
      const text = clean(el.innerText)
      const placeholder = !text || /^(select|choose|please|--)/i.test(text)
      fields.push({
        id,
        kind: 'combobox',
        label: niceLabel(rawLabel) || 'Select an option',
        required: requiredOf(el, rawLabel),
        invalid: invalidOf(el),
        currentValue: placeholder ? '' : text,
        displayValue: text
      })
    })

    const skipTypes = new Set(['hidden', 'file', 'radio', 'checkbox', 'submit', 'button', 'image', 'reset', 'password'])
    const textEls = [...root.querySelectorAll('input, textarea')].filter((el) => {
      if (el.disabled || el.readOnly || !visible(el)) return false
      if (isSubscriptionInput(el)) return false
      if (el.tagName === 'TEXTAREA') return true
      const type = (el.getAttribute('type') || 'text').toLowerCase()
      if (skipTypes.has(type) || type === 'search') return false
      return true
    })
    textEls.forEach((el) => {
      const id = `field_${counter++}`
      el.setAttribute('data-ja-id', id)
      const rawLabel = labelOf(el)
      const label = niceLabel(rawLabel) || clean(el.getAttribute('placeholder')) || clean(el.getAttribute('name')) || `Field ${counter}`
      const type = el.tagName === 'TEXTAREA' ? 'textarea' : (el.getAttribute('type') || 'text').toLowerCase()
      const value = String(el.value || '')
      fields.push({
        id,
        kind: 'text',
        domId: el.id || '',
        inputType: type,
        label,
        placeholder: clean(el.getAttribute('placeholder')),
        name: clean(el.getAttribute('name')),
        required: requiredOf(el, rawLabel),
        invalid: invalidOf(el),
        currentValue: value,
        maxLength: el.maxLength > 0 ? el.maxLength : 0
      })
    })

    const editableEls = [...root.querySelectorAll('[contenteditable="true"], [contenteditable=""]')].filter((el) => {
      if (!visible(el) || el.getAttribute('aria-disabled') === 'true') return false
      if (el.parentElement?.closest('[contenteditable="true"], [contenteditable=""]')) return false
      return true
    })
    editableEls.forEach((el) => {
      const id = `editable_${counter++}`
      el.setAttribute('data-ja-id', id)
      const rawLabel = labelOf(el)
      const label = niceLabel(rawLabel) || clean(el.getAttribute('data-placeholder')) || 'Field'
      fields.push({
        id,
        kind: 'text',
        contentEditable: true,
        inputType: el.getAttribute('role') === 'textbox' ? 'textbox' : 'contenteditable',
        label,
        required: requiredOf(el, rawLabel),
        invalid: invalidOf(el),
        currentValue: clean(el.innerText),
        maxLength: Number(el.getAttribute('maxlength')) || 0
      })
    })

    return {
      rootFound: root !== document.body,
      fields,
      rootText: clean(root.innerText).slice(0, 300)
    }
  }, { rootHint })
}

export function pickOption(options, answer) {
  if (!Array.isArray(options) || options.length === 0) return null
  if (answer === null || answer === undefined || answer === '') return null
  const norm = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9+]+/g, '')
  const answerText = String(answer).trim()
  const answerNorm = norm(answerText)
  if (!answerNorm) return null

  for (const option of options) {
    if (norm(option.value) === answerNorm || norm(option.label) === answerNorm) return option
  }
  if (typeof answer === 'boolean' || /^(yes|no|true|false|y|n)$/i.test(answerText)) {
    const wantsYes = typeof answer === 'boolean' ? answer : /^(yes|true|y)$/i.test(answerText)
    const pattern = wantsYes ? /^(yes|true|y)\b/i : /^(no|false|n)\b/i
    const match = options.find((option) => pattern.test(String(option.label || '').trim()) || pattern.test(String(option.value || '').trim()))
    if (match) return match
  }
  const contains = options.filter((option) => {
    const label = norm(option.label)
    return label && answerNorm.length >= 2 && (label.includes(answerNorm) || answerNorm.includes(label))
  })
  if (contains.length === 1) return contains[0]
  if (contains.length > 1) {
    contains.sort((a, b) => norm(a.label).length - norm(b.label).length)
    return contains[0]
  }

  const numbers = (text) => (String(text).match(/\d+(?:\.\d+)?/g) || []).map(Number)
  const answerNumbers = numbers(answerText)
  if (answerNumbers.length === 1) {
    const raw = answerNumbers[0]
    const candidates = [raw]
    if (raw >= 100000) candidates.push(raw / 100000)
    if (raw >= 1000 && raw < 100000) candidates.push(raw / 1000)
    for (const candidate of candidates) {
      const plusMatches = []
      for (const option of options) {
        const label = String(option.label || '')
        const nums = numbers(label)
        if (!nums.length) continue
        if (nums.length === 1 && !/\+/.test(label) && Math.abs(candidate - nums[0]) < 0.001) return option
        if (nums.length >= 2) {
          const min = Math.min(nums[0], nums[1])
          const max = Math.max(nums[0], nums[1])
          if (candidate >= min && candidate <= max) return option
        } else if (nums.length === 1 && /\+/.test(label) && candidate >= nums[0]) {
          plusMatches.push({ option, threshold: nums[0] })
        }
      }
      if (plusMatches.length) {
        plusMatches.sort((a, b) => b.threshold - a.threshold)
        return plusMatches[0].option
      }
    }
  }
  return null
}

function splitName(fullName) {
  const parts = cleanText(fullName).split(' ').filter(Boolean)
  if (!parts.length) return { first: '', last: '' }
  if (parts.length === 1) return { first: parts[0], last: '' }
  return { first: parts[0], last: parts.slice(1).join(' ') }
}

function localPhone(phone, country) {
  const digits = String(phone ?? '').replace(/\D/g, '')
  if (!digits) return ''
  const dial = /india/i.test(country || '') || /^91\d{10}$/.test(digits) ? '91' : ''
  if (dial && digits.startsWith(dial) && digits.length === dial.length + 10) return digits.slice(dial.length)
  if (digits.length > 10) return digits.slice(-10)
  return digits
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function yesNoLocationAnswer(field, profile) {
  if (field?.kind !== 'radio' || !Array.isArray(field.options)) return null
  const labels = field.options.map((option) => normalizeText(option.label))
  if (!labels.includes('yes') || !labels.includes('no')) return null
  const label = normalizeText(field.label)
  if (!/\b(residing|resident|reside|living|located|locating|based)\b/.test(label)) return null
  const places = [profile?.country, profile?.city].map((value) => normalizeText(value)).filter(Boolean)
  if (!places.length) return null
  const mentions = places.some((place) => new RegExp(`(^|[^a-z0-9])${escapeRegex(place)}([^a-z0-9]|$)`, 'i').test(label))
  return mentions ? 'Yes' : 'No'
}

function parseInrAnnual(text) {
  const raw = String(text || '').replace(/,/g, '')
  const lakh = raw.match(/(\d+(?:\.\d+)?)\s*(?:lpa|lakhs?|lacs?)\b/i)
  if (lakh) return Number(lakh[1]) * 100000
  const crore = raw.match(/(\d+(?:\.\d+)?)\s*(?:crores?|cr)\b/i)
  if (crore) return Number(crore[1]) * 10000000
  const grouped = raw.match(/(?:₹|inr|rs\.?)\s*(\d+(?:\.\d+)?)/i)
  if (grouped) return Number(grouped[1])
  const bare = raw.match(/\b(\d{6,9})\b/)
  if (bare) return Number(bare[1])
  return 0
}

function expectedSalaryAnswer(label, profile) {
  const expected = String(profile?.expectedCtc || '').trim()
  if (!expected) return null
  const asksEur = /\b(eur|euros?)\b|€/i.test(label)
  const asksUsd = /\b(usd|dollars?)\b|\$/i.test(label)
  const asksInr = /\b(inr|rupees?|rs\.?|lpa|lakhs?)\b|₹/i.test(label)
  if (asksEur && !asksInr) {
    if (/(?:eur|euro|€)/i.test(expected)) return expected
    const inr = parseInrAnnual(expected)
    if (inr) return `EUR ${Math.round(inr / 100).toLocaleString('en-US')} per year (minimum)`
    return null
  }
  if (asksUsd && !asksInr) {
    if (/(?:usd|dollars?|\$)/i.test(expected)) return expected
    const inr = parseInrAnnual(expected)
    if (inr) return `USD ${Math.round(inr / 85).toLocaleString('en-US')} per year (minimum)`
    return null
  }
  if (/\b(eur|euros?|usd|dollars?|gbp|pounds?)\b|€|\$|£/i.test(expected) && asksInr) return null
  if (/\b(eur|euros?|usd|dollars?|gbp|pounds?|aed|sgd|cad|aud)\b/i.test(label) && !asksInr) return null
  return expected
}

function isOpenAnswerField(field) {
  if (field?.kind !== 'text') return false
  const type = String(field.inputType || 'text').toLowerCase()
  if (['email', 'tel', 'number', 'date', 'url', 'password'].includes(type)) return false
  const label = normalizeText(field.label)
  if (!label) return false
  if (field.inputType === 'textarea') {
    return /\?/.test(label) || /^(what|describe|tell|explain|how|why|share|provide|list|outline|summari[sz]e|walk me through|give)\b/i.test(label) || /(experience with|worked on|built|achievements?|responsibilities|cover letter|additional information|anything else|motivation)/i.test(label)
  }
  return /\?/.test(label) || /^(what|describe|tell|explain|how|why|share|provide|list|outline|summari[sz]e|walk me through|give)\b/i.test(label)
}

const MODERN_AI_SKILL_RE = /\b(agentic(?: ai)?|ai agents?|autonomous agents?|multi[- ]?agents?|agent frameworks?|langchain|langgraph|crewai|autogen|semantic kernel|mcp|model context protocol|openai agents|google adk|a2a|generative ai|genai|gen ai|llms?|large language models?|rag|retrieval[- ]augmented generation|prompt engineering|prompting|fine[- ]?tuning|lora|qlora|peft|vector (?:db|database|store)s?|embeddings?|mlops|mlflow|kubeflow|sagemaker|vertex ai|azure ai foundry|azure ai studio|bedrock|vllm|ollama|copilot studio|openai|anthropic|claude|chatgpt)\b/i

function skillYearsAnswer(question, profile) {
  const text = normalizeText(question)
  if (!text) return null
  const overrides = profile?.skillExperienceYears && typeof profile.skillExperienceYears === 'object'
    ? Object.entries(profile.skillExperienceYears)
    : []
  for (const [skill, years] of overrides) {
    const aliases = String(skill || '').split(/[\/,|]+/).map((item) => normalizeText(item)).filter(Boolean)
    if (aliases.some((alias) => alias.length >= 2 && text.includes(alias))) {
      const value = String(years ?? '').trim()
      if (value) return value
    }
  }
  if (MODERN_AI_SKILL_RE.test(text)) return '3'
  return null
}

export function mapFieldFromProfile(field, profile, job = null, options = {}) {
  const label = normalizeText(field.label)
  const hint = normalizeText(`${field.label} ${field.placeholder || ''} ${field.name || ''}`)
  if (!label && !hint) return null
  const answers = Array.isArray(profile?.screeningAnswers) ? profile.screeningAnswers : []
  for (const item of answers) {
    const question = normalizeText(item.question)
    if (!question) continue
    if (label.includes(question) || (label.length >= 5 && question.includes(label))) {
      return item.answer
    }
  }
  if (field.kind === 'checkbox') {
    if (field.checked) return true
    if (CONSENT_RE.test(label)) return true
    return null
  }
  const locationAnswer = yesNoLocationAnswer(field, profile)
  if (locationAnswer) return locationAnswer
  const skillYears = skillYearsAnswer(label, profile) ?? skillYearsAnswer(hint, profile)
  if (skillYears) return skillYears
  const nameParts = splitName(profile?.fullName)
  const hasCompanyHint = /company|employer|organisation|organization/.test(label)
  const educationList = Array.isArray(profile?.education) ? profile.education : []
  const domRef = `${field.domId || ''} ${field.name || ''}`
  const educationIndex = Number(domRef.match(/education(?:Data)?[\[._-]?(\d+)/i)?.[1])
  const educationEntry = Number.isInteger(educationIndex) ? educationList[educationIndex] : educationList[0]
  const rules = [
    [/e-?mail/, profile?.email],
    [/country.*code|phone.*code|dial(?:ing)?\s*code/, /india/i.test(profile?.country || '') ? '+91' : ''],
    [/(phone|mobile|contact number|telephone)/, options.separateCountryCode ? localPhone(profile?.phone, profile?.country) : profile?.phone],
    [/first name|given name/, profile?.firstName || nameParts.first],
    [/last name|surname|family name/, profile?.lastName || nameParts.last],
    [/^(full name|your name|name|candidate name)$/, profile?.fullName],
    [/postal|pin ?code|zip ?code|zip/, profile?.postalCode],
    [/linkedin/, profile?.linkedinUrl],
    [/github/, profile?.githubUrl],
    [/portfolio|personal website|website/, profile?.portfolioUrl],
    [/notice period/, profile?.noticePeriodDays],
    [/expected (ctc|salary|compensation)|desired (ctc|salary|compensation)|salary expectation/, expectedSalaryAnswer(label, profile)],
    [/current (ctc|salary|compensation)/, profile?.currentCtc],
    [/total (work |professional )?(experience|exp)|overall (work |professional )?(experience|exp)|^(how many )?years of (work |professional |total )?experience( do you have)?\??$|experience in years/, profile?.totalExperienceYears],
    [/authoriz|legally (allowed|eligible)|right to work|eligible to work/, profile?.workAuthorization],
    [/sponsor/, profile?.requiresSponsorship],
    [/metaview|interview.*(transcri|record)|consent.*(transcri|record)/, 'Yes'],
    [/relocat|willing to (move|travel)|open to relocate/, profile?.willingToRelocate],
    [/current (company|employer)|present company/, profile?.currentCompany],
    [/current (title|role|designation)|job title|designation/, profile?.currentTitle],
    [/start date|available from|availability|joining/, profile?.availability],
    [/^city$|current city|city of residence/, profile?.city || profile?.location],
    [/^address$|address line|street address|residential address|postal address/, profile?.address || profile?.location],
    [/device type/, 'Mobile'],
    [/how did you hear|hear about us|source of application|referral source/, job?.platform === 'naukri' ? 'Naukri' : job?.platform === 'indeed' ? 'Indeed' : job ? 'LinkedIn' : null],
    [/current location|location|based in/, profile?.location || profile?.city],
    [/tax residence|tax residen|tax country/, profile?.country],
    [/^country$|country of residence/, profile?.country],
    [/school( or university)?|university|college|institute$|institution/, educationEntry?.school],
    [/^degree$|degree (level|earned)|highest (degree|qualification|education)/, educationEntry?.degree],
    [/field of study|major|specialization|specialisation|discipline/, educationEntry?.fieldOfStudy],
    [/graduat|passing year|completion year|year of (passing|graduation)/, educationEntry?.year]
  ]
  for (const [pattern, value] of rules) {
    if (pattern.test(label) || pattern.test(hint)) {
      const text = String(value ?? '').trim()
      if (text) return text
    }
  }
  if (hasCompanyHint && profile?.currentCompany && !/company (website|url|email|phone|address|size|industry|type|location)/.test(label)) {
    return profile.currentCompany
  }
  return null
}

function truthyAnswer(value) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  const text = normalizeText(value)
  return ['yes', 'true', '1', 'y', 'agree', 'i agree', 'confirmed'].includes(text)
}

async function applyComboboxAnswer(page, field, value) {
  const locator = page.locator(`[data-ja-id="${field.id}"]`).first()
  const wanted = typeof value === 'object' && value ? String(value.label || value.value || '') : String(value ?? '')
  if (!wanted.trim()) return false
  const current = cleanText(await locator.innerText().catch(() => ''))
  if (current && normalizeText(current) === normalizeText(wanted)) return true
  const collectOptions = () => page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      const style = window.getComputedStyle(el)
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
    }
    document.querySelectorAll('[data-ja-option]').forEach((el) => el.removeAttribute('data-ja-option'))
    return [...document.querySelectorAll('[role="option"]')].filter(visible).map((el, index) => {
      el.setAttribute('data-ja-option', String(index))
      return { index: String(index), label: clean(el.innerText || el.getAttribute('aria-label') || '') }
    }).filter((option) => option.label)
  }).catch(() => [])
  await locator.scrollIntoViewIfNeeded().catch(() => undefined)
  await locator.click({ timeout: 8000 }).catch(async () => {
    await locator.evaluate((el) => el.click()).catch(() => undefined)
  })
  await page.waitForTimeout(450)
  let options = await collectOptions()
  if (!options.length) {
    const input = locator.locator('input').first()
    const typeTarget = (await input.count().catch(() => 0)) ? input : locator
    await typeTarget.click({ timeout: 3000 }).catch(() => undefined)
    await typeTarget.pressSequentially?.(wanted.slice(0, 40), { delay: 25 }).catch(() => undefined)
    await page.waitForTimeout(650)
    options = await collectOptions()
  }
  if (!options.length) {
    await locator.press('Escape').catch(() => page.keyboard.press('Escape').catch(() => undefined))
    return false
  }
  let match = pickOption(options, wanted)
  if (!match && /country|residence|resid/i.test(field.label || '')) {
    const notListed = options.find((option) => /not listed|other|none of/i.test(option.label))
    if (notListed) match = notListed
  }
  if (!match) {
    const query = normalizeText(wanted)
    const partial = options.filter((option) => {
      const label = normalizeText(option.label)
      return query && label && (label.includes(query.slice(0, 8)) || query.includes(label.slice(0, 8)))
    })
    if (partial.length === 1) match = partial[0]
  }
  if (!match) {
    await locator.press('Escape').catch(() => page.keyboard.press('Escape').catch(() => undefined))
    await page.waitForTimeout(200)
    return false
  }
  const optionLocator = page.locator(`[data-ja-option="${match.index}"]`).first()
  await optionLocator.click({ timeout: 6000 }).catch(async () => {
    await optionLocator.evaluate((el) => el.click()).catch(() => undefined)
  })
  await page.waitForTimeout(450)
  return true
}

async function applyAnswer(page, field, value) {
  if (field.kind === 'combobox') return applyComboboxAnswer(page, field, value)
  const selector = `[data-ja-id="${field.id}"]`
  const locator = page.locator(selector).first()
  if (field.kind === 'text') {
    let text = typeof value === 'string' ? value : String(value ?? '')
    if (field.maxLength > 0 && text.length > field.maxLength) text = text.slice(0, field.maxLength)
    if (!text) return false
    try {
      await locator.scrollIntoViewIfNeeded().catch(() => undefined)
      await locator.fill(text, { timeout: 8000 })
      return true
    } catch {
      if (field.contentEditable) {
        try {
          await locator.click({ timeout: 5000 })
          await locator.evaluate((el) => {
            if (el.isContentEditable) {
              el.focus()
              const range = document.createRange()
              range.selectNodeContents(el)
              const selection = window.getSelection()
              selection?.removeAllRanges()
              selection?.addRange(range)
            }
          })
          await page.keyboard.type(text)
          return true
        } catch {
          return false
        }
      }
      return false
    }
  }
  if (field.kind === 'select') {
    const option = value && typeof value === 'object' ? value : pickOption(field.options, value)
    if (!option) return false
    await locator.selectOption({ value: option.value }).catch(async () => {
      await locator.selectOption({ label: option.label })
    })
    return true
  }
  if (field.kind === 'radio') {
    const option = value && typeof value === 'object' ? value : pickOption(field.options, value)
    if (!option) return false
    const radio = page.locator(`[data-ja-id="${option.id}"]`).first()
    await radio.scrollIntoViewIfNeeded().catch(() => undefined)
    try {
      await radio.check({ force: true, timeout: 6000 })
    } catch {
      await radio.evaluate((el) => {
        el.click()
      })
    }
    return true
  }
  if (field.kind === 'checkbox') {
    if (!truthyAnswer(value)) return false
    await locator.scrollIntoViewIfNeeded().catch(() => undefined)
    try {
      await locator.check({ force: true, timeout: 6000 })
    } catch {
      await locator.evaluate((el) => {
        el.click()
      })
    }
    return true
  }
  return false
}

export async function fillFormFields(page, fields, opts) {
  const { profile, settings, model, askUser, signal, log = () => {}, screenshot = null, job = null, formErrors = '', forceRefill = false } = opts
  const pending = []
  const separateCountryCode = hasSeparateCountryCode(fields)
  for (const field of fields) {
    if (field.kind === 'file') continue
    if (field.kind === 'checkbox' && field.checked) continue
    if (field.kind === 'checkbox' && !field.required && !CONSENT_RE.test(normalizeText(field.label))) continue

    const raw = mapFieldFromProfile(field, profile, job, { separateCountryCode })
    const retryField = forceRefill || Boolean(field.invalid)
    const prefilled = !retryField && (field.kind === 'text'
      ? Boolean(String(field.currentValue || '').trim())
      : (field.kind === 'select' || field.kind === 'radio' || field.kind === 'combobox')
        ? Boolean(field.currentValue)
        : false)
    if (prefilled) {
      if ((field.kind === 'radio' || field.kind === 'select' || field.kind === 'combobox') && raw !== null && raw !== undefined && String(raw).trim() !== '') {
        let value = raw
        let same = false
        if (field.kind === 'select' || field.kind === 'radio') {
          const option = pickOption(field.options, raw)
          if (option) {
            const currentLabel = field.kind === 'select' ? (field.selectedLabel || field.currentValue) : field.currentValue
            same = normalizeText(option.label) === normalizeText(currentLabel)
            value = option
          }
        } else {
          same = normalizeText(raw) === normalizeText(field.currentValue || field.displayValue || '')
        }
        if (!same) {
          const applied = await applyAnswer(page, field, value)
          if (applied) continue
        }
      }
      continue
    }
    if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
      let value = raw
      if (field.kind === 'select' || field.kind === 'radio') {
        const option = pickOption(field.options, raw)
        if (!option) {
          pending.push(field)
          continue
        }
        value = option
      }
      const applied = await applyAnswer(page, field, value)
      if (applied) continue
    }
    const askable = field.required || field.kind === 'checkbox' || ['radio', 'select', 'combobox'].includes(field.kind) || isOpenAnswerField(field)
    if (askable) pending.push(field)
  }

  const resolved = new Map()
  for (const field of fields) resolved.set(field.id, null)

  const llmFields = pending.filter((field) => field.kind !== 'checkbox')
  if (llmFields.length) {
    log(`Asking local model ${model} to answer ${llmFields.length} field(s).`)
    let llmAnswers = {}
    try {
      llmAnswers = await answerFormFields({ settings, model, profile, fields: llmFields, signal, formErrors })
    } catch (error) {
      if (signal?.aborted) throw error
      log(`Local model could not answer fields: ${error.message}`)
    }
    const normalizedAnswers = {}
    for (const [key, value] of Object.entries(llmAnswers || {})) normalizedAnswers[String(key).toLowerCase()] = value
    for (const field of llmFields) {
      const raw = llmAnswers?.[field.id] ?? normalizedAnswers[field.id.toLowerCase()]
      if (raw === null || raw === undefined || raw === '') continue
      let value = raw
      if (field.kind === 'select' || field.kind === 'radio') {
        const option = pickOption(field.options, raw)
        if (!option) continue
        value = option
      }
      resolved.set(field.id, value)
    }
  }

  const unknownRequired = []
  const filledLabels = []
  for (const field of pending) {
    let value = resolved.get(field.id)
    if (field.kind === 'checkbox') {
      const raw = mapFieldFromProfile(field, profile, job)
      if (raw === true) value = true
    }
    if (value === null || value === undefined || value === '') {
      if (field.required) {
        unknownRequired.push(field)
      }
      continue
    }
    const applied = await applyAnswer(page, field, value)
    if (applied) filledLabels.push(field.label)
  }

  for (const field of unknownRequired) {
    if (!askUser) throw new ManualActionError(`Required field needs an answer: ${field.label}`)
    let answered = false
    for (let attempt = 0; attempt < 2 && !answered; attempt += 1) {
      const shot = screenshot ? await screenshot(page, 'question') : null
      const options = field.options?.map((option) => option.label).filter(Boolean) ?? []
      const decision = await askUser({
        type: 'question',
        title: 'Answer needed to continue',
        message: field.label,
        job: job ? { id: job.id, title: job.title, company: job.company, platform: job.platform } : null,
        field: {
          id: field.id,
          label: field.label,
          kind: field.kind,
          inputType: field.inputType || 'text',
          options,
          required: Boolean(field.required)
        },
        screenshot: shot?.url || null
      })
      if (decision.action !== 'answer') throw new UserSkippedJob('Skipped at required question')
      const rawValue = decision.value
      if (field.kind === 'select' || field.kind === 'radio') {
        const option = pickOption(field.options, rawValue)
        if (!option) {
          field.label = `${field.label} (choose one of: ${options.join(', ')})`
          continue
        }
        const applied = await applyAnswer(page, field, option)
        if (applied) answered = true
      } else {
        const applied = await applyAnswer(page, field, rawValue)
        if (applied) answered = true
      }
    }
    if (!answered) throw new ManualActionError(`Could not apply the answer for: ${field.label}`)
    filledLabels.push(field.label)
  }

  return { filled: filledLabels, unknown: unknownRequired.map((field) => field.label) }
}

export async function uploadResume(page, fields, resumePath) {
  const fileFields = fields.filter((field) => field.kind === 'file')
  if (!fileFields.length) return false
  const scored = fileFields
    .map((field) => {
      let score = 0
      if (/resume|cv/i.test(field.label)) score += 3
      if (/pdf|doc/i.test(field.accept || '')) score += 2
      if (!field.multiple) score += 1
      return { field, score }
    })
    .sort((a, b) => b.score - a.score)
  const field = scored[0].field
  const locator = page.locator(`[data-ja-id="${field.id}"]`).first()
  await locator.setInputFiles(resumePath, { timeout: 10000 })
  await page.waitForTimeout(1400)
  return true
}

export async function findActionButton(page, rootHint = null) {
  return page.evaluate(({ rootHint }) => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return false
      const style = window.getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden'
    }
    let root = null
    if (rootHint) {
      const hinted = [...document.querySelectorAll(rootHint)].filter(visible)
      if (hinted.length) root = hinted[hinted.length - 1]
    }
    if (!root) {
      const selectors = ['.jobs-easy-apply-modal', '[data-testid="dialog-content"]', '[role="dialog"]', '[aria-modal="true"]', '.apply-modal', '.modal', '.apply-flow', '.apply-form', 'form']
      const seen = new Set()
      const candidates = []
      for (const selector of selectors) {
        for (const el of document.querySelectorAll(selector)) {
          if (seen.has(el) || !visible(el)) continue
          seen.add(el)
          const inputs = [...el.querySelectorAll('input:not([type="hidden"]), textarea, select, [role="combobox"], [contenteditable="true"]')].filter(visible)
          if (!inputs.length) continue
          let score = inputs.length
          if (el.querySelector('input[type="file"]')) score += 4
          if (el.querySelector('input[type="email"]')) score += 2
          if (el.querySelector('textarea')) score += 2
          if (el.matches('form')) score += 1
          candidates.push({ el, score })
        }
      }
      if (candidates.length) {
        candidates.sort((a, b) => b.score - a.score)
        root = candidates[0].el
      }
    }
    if (!root) {
      const dialogs = [...document.querySelectorAll('.jobs-easy-apply-modal, [data-testid="dialog-content"], [role="dialog"], [aria-modal="true"], .apply-modal, .modal.show')].filter(visible)
      root = dialogs.length ? dialogs[dialogs.length - 1] : document.body
    }
    document.querySelectorAll('[data-ja-action]').forEach((el) => el.removeAttribute('data-ja-action'))
    const exclude = /^(cancel|close|dismiss|back|previous|save( and continue later)?$|upload|choose file|add|remove|edit|delete|skip|not now|later|apply with linkedin|apply filters?|filter|search|sign in|log in|login|sign up|register|create account)$/i
    const classify = (text) => {
      const value = clean(text).replace(/\s*[→›>]+\s*$/, '')
      if (/^submit( (your )?application)?$|^send application$|^finish( application)?$|^complete( your)? application$|^submit profile$/i.test(value) || /submit (?:your )?application/i.test(value)) return 'submit'
      if (/^review( and submit| & submit| (your )?application)?$/i.test(value) || /^review (?:and|&) submit/i.test(value)) return 'review'
      if (/^(next|next step|next step →|continue|continue to next step|proceed|save and continue|save & continue|save and proceed|autofill with resume|use my resume|use saved resume|import resume)$/i.test(value)) return 'next'
      if (/^(easy apply|apply|apply now|apply for this job|apply for this position|apply to this job|apply on company (?:website|site)|apply on company site|apply with naukri|apply with resume|apply with indeed|quick apply|i['’]?m interested|start application|begin application)$/i.test(value)) return 'apply'
      return 'unknown'
    }
    const order = { submit: 1, review: 2, next: 3, apply: 4, unknown: 5 }
    const findBest = (scope) => {
      const candidates = [...scope.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"], a')]
        .filter((el) => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true')
        .map((el) => {
          const text = clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '')
          return { el, text }
        })
        .filter(({ text }) => text && text.length <= 60)
      const eligible = candidates.filter(({ text }) => !exclude.test(text))
      let match = null
      for (const candidate of eligible) {
        const kind = classify(candidate.text)
        if (kind === 'unknown') continue
        if (!match || order[kind] < order[match.kind]) match = { ...candidate, kind }
      }
      return match
    }
    let best = findBest(root)
    if (!best && root !== document.body) best = findBest(document.body)
    if (!best) return null
    best.el.setAttribute('data-ja-action', '1')
    return { selector: '[data-ja-action="1"]', text: best.text, kind: best.kind }
  }, { rootHint })
}

export async function clickAction(page, action) {
  const locator = page.locator(action.selector).first()
  await locator.scrollIntoViewIfNeeded().catch(() => undefined)
  try {
    await locator.click({ timeout: 10000 })
  } catch {
    await locator.evaluate((el) => el.click())
  }
}

export async function applicationComplete(page) {
  const text = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '')
  return /application (?:was |has been )?(?:sent|submitted|received|completed)|your application (?:was |has been )?(?:sent|submitted|received|completed)|thank(?:s| you) for applying|application submitted successfully|application successfully submitted|successfully submitted (?:your )?application|form submitted successfully|applied successfully|successfully applied|application sent successfully|application received|we(?:'ve| have) received your application|application (?:is )?complete|you(?:'ve| have) (?:already )?applied|already applied (?:to|for|on)|applied to\s+["“”']/i.test(text)
}

async function applyDialogOpen(page) {
  return page.evaluate(() => {
    const selectors = ['.jobs-easy-apply-modal', '[data-testid="dialog-content"]', '.jobs-easy-apply-content', '.apply-modal', '.modal.show', '[data-test-modal]']
    return selectors.some((selector) => [...document.querySelectorAll(selector)].some((el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }))
  })
}

async function stepFingerprint(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.jobs-easy-apply-modal, [data-testid="dialog-content"], [role="dialog"], .apply-modal, .modal.show, main, body') || document.body
    const values = [...root.querySelectorAll('input, textarea, select')]
      .map((el) => `${el.name || el.id || el.type}=${el.value ?? ''}:${el.checked ?? ''}`)
      .join('|')
    return `${location.pathname}|${String(root.innerText || '').slice(0, 1400)}|${values.slice(0, 1000)}`
  })
}

async function errorText(page) {
  return page.evaluate(() => {
    const nodes = [...document.querySelectorAll('.artdeco-inline-feedback__message, [role="alert"], .error, .error-message, .form-error, .field-error, .validation-error')]
    return nodes
      .map((el) => String(el.innerText || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(' | ')
  }).catch(() => '')
}

const guardedPages = new WeakSet()

function attachPageGuards(page) {
  if (!page || guardedPages.has(page) || typeof page.on !== 'function') return
  guardedPages.add(page)
  page.on('dialog', async (dialog) => {
    try {
      await dialog.accept()
    } catch {}
  })
}

async function clickAndAdopt(page, clickFn, waitMs, log = () => {}) {
  attachPageGuards(page)
  const context = typeof page.context === 'function' ? page.context() : null
  const known = context ? new Set(context.pages()) : new Set()
  let popupPromise = Promise.resolve(null)
  if (typeof page.waitForEvent === 'function') {
    popupPromise = page.waitForEvent('popup', { timeout: waitMs }).catch(() => null)
  }
  await clickFn()
  await page.waitForTimeout(650).catch(() => undefined)
  const popup = await popupPromise
  let target = page
  if (popup && !popup.isClosed()) {
    target = popup
  } else if (context) {
    const fresh = context.pages().filter((candidate) => !candidate.isClosed() && !known.has(candidate))
    if (fresh.length) target = fresh[fresh.length - 1]
  }
  attachPageGuards(target)
  if (target !== page) log('Switched to the newly opened tab.')
  await target.waitForLoadState?.('domcontentloaded', { timeout: 10000 }).catch(() => undefined)
  return target
}

const UNSAFE_SMART_ACTION_RE = /\b(submit|send application|withdraw|delete|remove|cancel|decline|reject|skip|back|previous|log ?out|sign ?out|sign ?in|log ?in|sign ?up|register|create account|new account|pay|purchase|checkout|home|dashboard|apply filters?|filter)\b/i
const SAFE_SMART_ACTION_RE = /(apply|continue|next|proceed|start|begin|review|autofill|resume|import|save|accept|allow|agree|got it|understood|ok|upload|attach|fill|complete|open|view application|show|expand|more)/i

async function trySmartAction(page, { settings, model, job, log = () => {}, signal }) {
  const snapshot = await page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    const visible = (el) => {
      if (!el) return false
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return false
      const style = window.getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
    }
    document.querySelectorAll('[data-ja-smart]').forEach((el) => el.removeAttribute('data-ja-smart'))
    const nodes = [...document.querySelectorAll('button, [role="button"], a[href], input[type="button"], input[type="submit"], [role="menuitem"], [role="tab"]')]
      .filter((el) => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true')
    const controls = []
    const seen = new Set()
    for (const el of nodes) {
      const label = clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '')
      if (!label || label.length > 80) continue
      const href = el.tagName === 'A' ? clean(el.getAttribute('href') || '').slice(0, 120) : ''
      const key = `${label}|${el.tagName}|${href}`
      if (seen.has(key)) continue
      seen.add(key)
      const id = String(controls.length)
      el.setAttribute('data-ja-smart', id)
      controls.push({ id, label, tag: el.tagName.toLowerCase(), href: href || undefined })
      if (controls.length >= 35) break
    }
    const errors = [...document.querySelectorAll('[role="alert"], .error, .error-message, .field-error, .validation-error')]
      .map((el) => clean(el.innerText))
      .filter(Boolean)
      .slice(0, 3)
      .join(' | ')
    return {
      title: clean(document.title).slice(0, 200),
      url: location.href.slice(0, 300),
      text: clean(document.body?.innerText || '').slice(0, 3500),
      errors: errors.slice(0, 600),
      controls
    }
  }).catch(() => null)
  if (!snapshot || !snapshot.controls.length) return { clicked: false, page, reason: 'No candidate controls found.' }
  let planned
  try {
    planned = await planPageAction({ settings, model, job, snapshot, signal })
  } catch (error) {
    if (signal?.aborted) throw new RunStoppedError('Run stopped')
    log(`Smart page planner unavailable: ${error.message}`)
    return { clicked: false, page, reason: error.message }
  }
  const actionId = String(planned.actionId || '').trim()
  if (!actionId) return { clicked: false, page, reason: planned.reason || 'The model found no safe action.' }
  const control = snapshot.controls.find((item) => String(item.id) === actionId)
  if (!control) return { clicked: false, page, reason: `Ignored unknown control id "${actionId}".` }
  const label = cleanText(control.label)
  if (UNSAFE_SMART_ACTION_RE.test(label) || !SAFE_SMART_ACTION_RE.test(label)) {
    log(`Smart page planner suggested unsafe control "${label}"; ignored.`)
    return { clicked: false, page, reason: `Unsafe action "${label}" rejected.` }
  }
  const locator = page.locator(`[data-ja-smart="${actionId}"]`).first()
  if (!(await locator.isVisible().catch(() => false))) return { clicked: false, page, reason: 'Chosen control disappeared.' }
  log(`Smart fallback: choosing "${label}"${planned.reason ? ` (${planned.reason})` : ''}.`)
  const target = await clickAndAdopt(page, async () => {
    await locator.scrollIntoViewIfNeeded().catch(() => undefined)
    await locator.click({ timeout: 8000 }).catch(async () => {
      await locator.evaluate((el) => el.click()).catch(() => undefined)
    })
  }, 2500, log)
  return { clicked: true, page: target, reason: planned.reason || '' }
}

export async function completeApplicationFlow(page, opts) {
  const {
    profile,
    settings,
    model,
    mode = 'review',
    resumePath,
    askUser,
    log = () => {},
    signal,
    screenshot = null,
    job = null,
    platform = '',
    rootHint = null,
    jobLabel = ''
  } = opts
  let uploaded = false
  let stalled = 0
  let noFormNext = 0
  let lastFingerprint = ''
  let loginAttempts = 0
  let applyClicks = 0
  let lastApplyUrl = ''
  let validationRetries = 0
  let smartRetries = 0
  let pendingFormErrors = ''
  let forceRefillNext = false
  const maxSteps = 16
  attachPageGuards(page)

  for (let step = 0; step < maxSteps; step += 1) {
    if (signal?.aborted) throw new RunStoppedError('Run stopped')
    if (await dismissObstructions(page, log).catch(() => false)) {
      await page.waitForTimeout(350).catch(() => undefined)
    }
    const gate = await loginGateInfo(page)
    if (gate.active) {
      if (loginAttempts >= 3) {
        throw new LoginRequiredError('Sign-in is still required. Please sign in in the browser and retry.')
      }
      loginAttempts += 1
      const ssoResult = await tryGoogleSso(page, { profile, askUser, log, screenshot, job })
      if (ssoResult.skipped) throw new UserSkippedJob('Skipped at Google sign-in step')
      if (ssoResult.progressed) {
        await page.waitForTimeout(1500)
        continue
      }
      const manual = await requestManualLogin(page, { askUser, log, screenshot, job })
      if (!manual) {
        throw new LoginRequiredError('The site requires sign-in. Please log in in the browser and retry.')
      }
      await page.waitForTimeout(1000)
      continue
    }
    if (/\/(login|nlogin\/login|authwall)/i.test(page.url())) {
      throw new LoginRequiredError('The site redirected to its login page. Please log in in the browser.')
    }
    const block = await detectManualBlock(page)
    if (block.blocked) throw new ManualActionError(block.reason)
    if (await applicationComplete(page)) {
      return { status: 'applied', verified: true, note: 'Submission confirmed', step }
    }

    const earlyAction = await findActionButton(page, rootHint).catch(() => null)
    if (earlyAction && earlyAction.kind === 'apply') {
      const currentUrl = page.url()
      if (currentUrl === lastApplyUrl) applyClicks += 1
      else {
        lastApplyUrl = currentUrl
        applyClicks = 1
      }
      if (applyClicks >= 4) {
        throw new ManualActionError('The portal kept showing an "Apply" button without opening an application form.')
      }
      log(`Step ${step + 1}: apply button "${earlyAction.text}"`)
      page = await clickAndAdopt(page, () => clickAction(page, earlyAction), 2800, log)
      await page.waitForTimeout(1000).catch(() => undefined)
      if (page.isClosed()) {
        throw new ManualActionError('The job page closed when opening the application.')
      }
      await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => undefined)
      continue
    }

    await page.waitForTimeout(700)
    const scan = await scanFields(page, rootHint)
    const fields = scan.fields || []

    const fileField = fields.find((field) => field.kind === 'file')
    if (fileField && !uploaded) {
      if (!resumePath) {
        throw new ManualActionError('This application asks for a resume upload, but no resume file is set in the profile.')
      }
      log(`Uploading resume for ${jobLabel || job?.title || 'application'}...`)
      await uploadResume(page, fields, resumePath)
      uploaded = true
      await page.waitForTimeout(1200)
      continue
    }

    if (fields.filter((field) => field.kind !== 'file').length) {
      const errorsBefore = cleanText(await errorText(page).catch(() => ''))
      const result = await fillFormFields(page, fields, {
        profile,
        settings,
        model,
        askUser,
        signal,
        log,
        screenshot,
        job,
        formErrors: pendingFormErrors || errorsBefore,
        forceRefill: forceRefillNext
      })
      pendingFormErrors = ''
      forceRefillNext = false
      if (result.filled.length) {
        log(`Filled ${result.filled.length} field(s): ${result.filled.slice(0, 6).join(', ')}`)
        await page.waitForTimeout(350)
      }
    }

    let action = await findActionButton(page, rootHint)
    if (!action) {
      await page.waitForTimeout(2500)
      if (signal?.aborted) throw new RunStoppedError('Run stopped')
      if (await applicationComplete(page)) {
        return { status: 'applied', verified: true, note: 'Submission confirmed', step }
      }
      if (!fields.length) {
        const lateScan = await scanFields(page, rootHint)
        if ((lateScan.fields || []).length) continue
      }
      action = await findActionButton(page, rootHint)
      if (!action) {
        if (smartRetries < 3) {
          smartRetries += 1
          const smart = await trySmartAction(page, { settings, model, job, log, signal })
          if (smart.clicked) {
            page = smart.page
            await page.waitForTimeout(800).catch(() => undefined)
            if (page.isClosed()) {
              return { status: 'applied', verified: false, note: 'The application window closed after a smart action.', step }
            }
            const afterSmartBlock = await detectManualBlock(page)
            if (afterSmartBlock.blocked) throw new ManualActionError(afterSmartBlock.reason)
            if (await applicationComplete(page)) {
              return { status: 'applied', verified: true, note: 'Submission confirmed', step }
            }
            lastFingerprint = ''
            stalled = 0
            continue
          }
        }
        const shot = screenshot ? await screenshot(page, `no-action-${platform}`) : null
        return {
          status: 'needs_attention',
          verified: false,
          note: 'No next or submit button was found on the application page.',
          screenshot: shot?.url || null
        }
      }
    }

    log(`Step ${step + 1}: ${action.kind} button "${action.text}"`)
    const nonFileFieldCount = fields.filter((field) => field.kind !== 'file').length
    if (action.kind === 'next' && nonFileFieldCount === 0 && !uploaded) {
      noFormNext += 1
      if (noFormNext >= 4) {
        if (smartRetries < 3) {
          smartRetries += 1
          const smart = await trySmartAction(page, { settings, model, job, log, signal })
          if (smart.clicked) {
            page = smart.page
            await page.waitForTimeout(800).catch(() => undefined)
            if (page.isClosed()) {
              return { status: 'applied', verified: false, note: 'The application window closed after a smart action.', step }
            }
            const afterSmartBlock = await detectManualBlock(page)
            if (afterSmartBlock.blocked) throw new ManualActionError(afterSmartBlock.reason)
            if (await applicationComplete(page)) {
              return { status: 'applied', verified: true, note: 'Submission confirmed', step }
            }
            noFormNext = 0
            lastFingerprint = ''
            stalled = 0
            continue
          }
        }
        throw new ManualActionError('The portal did not show an application form after repeated "Next" clicks.')
      }
    } else {
      noFormNext = 0
    }

    if (action.kind === 'submit') {
      if (mode === 'auto') {
        log(`Auto-submitting application for ${jobLabel || job?.title || 'job'}...`)
      } else {
        const shot = screenshot ? await screenshot(page, `review-${platform}`) : null
        const decision = await askUser({
          type: 'approval',
          title: 'Ready to submit',
          message: `${job?.title || 'This job'}${job?.company ? ` at ${job.company}` : ''}. The form is filled and waiting for your approval to submit.`,
          job: job ? { id: job.id, title: job.title, company: job.company, platform: job.platform } : null,
          buttonLabel: 'Approve and submit',
          screenshot: shot?.url || null
        })
        if (decision.action !== 'approve') throw new UserSkippedJob('Skipped at review step')
      }
      const beforeFingerprint = await stepFingerprint(page).catch(() => '')
      const beforeUrl = page.url()
      page = await clickAndAdopt(page, () => clickAction(page, action), 2500, log)
      if (page.isClosed()) {
        return { status: 'applied', verified: false, note: 'Submit clicked and the application window closed.', step }
      }
      await page.waitForTimeout(1500).catch(() => undefined)
      if (page.isClosed()) {
        return { status: 'applied', verified: false, note: 'Submit clicked and the application window closed.', step }
      }
      await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => undefined)
      await page.waitForTimeout(1200).catch(() => undefined)
      if (page.isClosed()) {
        return { status: 'applied', verified: false, note: 'Submit clicked and the application window closed.', step }
      }
      const afterBlock = await detectManualBlock(page)
      if (afterBlock.blocked) throw new ManualActionError(afterBlock.reason)
      const confirmed = await applicationComplete(page)
      const errors = await errorText(page)
      const shot = screenshot ? await screenshot(page, `submitted-${platform}`) : null
      if (confirmed) {
        return { status: 'applied', verified: true, note: 'Submission confirmed', screenshot: shot?.url || null, step }
      }
      const stillOpen = await applyDialogOpen(page).catch(() => false)
      const remaining = await findActionButton(page, rootHint).catch(() => null)
      const sameSubmit = Boolean(remaining && remaining.kind === 'submit' && cleanText(remaining.text) === cleanText(action.text))
      const afterFingerprint = await stepFingerprint(page).catch(() => '')
      if (stillOpen || sameSubmit) {
        if (validationRetries < 2 && errors) {
          validationRetries += 1
          pendingFormErrors = cleanText(errors)
          forceRefillNext = true
          stalled = 0
          lastFingerprint = ''
          log(`Validation message after submit (${pendingFormErrors || 'invalid fields'}); re-answering affected fields.`)
          continue
        }
        return {
          status: 'needs_attention',
          verified: false,
          note: `Submit was clicked but the form still appears open.${errors ? ` Page message: ${errors}` : ''}`,
          screenshot: shot?.url || null,
          step
        }
      }
      if (page.url() !== beforeUrl || afterFingerprint !== beforeFingerprint) {
        return {
          status: 'applied',
          verified: false,
          note: 'Submit clicked and the page changed; confirmation was not detected. Verify in the browser.',
          screenshot: shot?.url || null,
          step
        }
      }
      return {
        status: 'applied',
        verified: false,
        note: 'Submit clicked and the application dialog closed.',
        screenshot: shot?.url || null,
        step
      }
    }

    const fingerprint = await stepFingerprint(page)
    page = await clickAndAdopt(page, () => clickAction(page, action), 1000, log)
    if (page.isClosed()) {
      return { status: 'applied', verified: false, note: 'The application window closed.', step }
    }
    await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined)
    await page.waitForTimeout(500).catch(() => undefined)
    if (page.isClosed()) {
      return { status: 'applied', verified: false, note: 'The application window closed.', step }
    }
    const afterBlock = await detectManualBlock(page)
    if (afterBlock.blocked) throw new ManualActionError(afterBlock.reason)
    if (await applicationComplete(page)) {
      return { status: 'applied', verified: true, note: 'Submission confirmed', step }
    }
    const nextFingerprint = await stepFingerprint(page)
    const errorsAfter = cleanText(await errorText(page).catch(() => ''))
    if (nextFingerprint === fingerprint) {
      stalled += 1
    } else {
      stalled = 0
      validationRetries = 0
      smartRetries = 0
    }
    lastFingerprint = nextFingerprint
    let invalidNow = false
    if (stalled >= 1 && !errorsAfter) {
      const postScan = await scanFields(page, rootHint).catch(() => ({ fields: [] }))
      invalidNow = (postScan.fields || []).some((field) => field.invalid)
    }
    if (stalled >= 1 && (errorsAfter || invalidNow) && validationRetries < 2) {
      validationRetries += 1
      pendingFormErrors = errorsAfter
      forceRefillNext = true
      stalled = 0
      log(`Validation message (${errorsAfter || 'invalid fields'}); re-answering affected fields.`)
      continue
    }
    if (stalled >= 2) {
      if (smartRetries < 3) {
        smartRetries += 1
        const smart = await trySmartAction(page, { settings, model, job, log, signal })
        if (smart.clicked) {
          page = smart.page
          await page.waitForTimeout(800).catch(() => undefined)
          if (page.isClosed()) {
            return { status: 'applied', verified: false, note: 'The application window closed after a smart action.', step }
          }
          const afterSmartBlock = await detectManualBlock(page)
          if (afterSmartBlock.blocked) throw new ManualActionError(afterSmartBlock.reason)
          if (await applicationComplete(page)) {
            return { status: 'applied', verified: true, note: 'Submission confirmed', step }
          }
          lastFingerprint = ''
          stalled = 0
          continue
        }
      }
      throw new ManualActionError(
        `The form did not advance after clicking "${action.text}".${errorsAfter ? ` Page message: ${errorsAfter}` : ''}`
      )
    }
  }
  throw new ManualActionError('The application flow did not finish within the step limit.')
}
