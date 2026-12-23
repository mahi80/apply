import { chromium } from 'playwright-core'
import { mkdir, access } from 'node:fs/promises'
import path from 'node:path'
import { nowIso, slugify } from './util.js'

export const LOGIN_URLS = {
  linkedin: 'https://www.linkedin.com/login',
  naukri: 'https://www.naukri.com/nlogin/login',
  indeed: 'https://secure.indeed.com/auth?hl=en&co=IN&service=my'
}

function normalizePlatform(platform) {
  const key = String(platform || '').toLowerCase()
  return key in LOGIN_URLS ? key : 'linkedin'
}

export class LoginRequiredError extends Error {
  constructor(message) {
    super(message)
    this.name = 'LoginRequiredError'
  }
}

export class BrowserManager {
  constructor({ dataDir, screenshotsDir, profileDir, log = () => {} }) {
    this.dataDir = dataDir
    this.screenshotsDir = screenshotsDir
    this.profileDir = profileDir
    this.context = null
    this.browser = null
    this.launching = null
    this.headless = null
    this.lastError = null
    this.startedAt = null
    this.log = log
    this.cdpUrl = String(process.env.JOBAGENT_CDP_URL || '').trim()
  }

  displayAvailable() {
    return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
  }

  isConnected() {
    return Boolean(this.context)
  }

  status() {
    const pages = this.context
      ? this.context.pages().filter((page) => !page.isClosed()).map((page) => page.url())
      : []
    return {
      connected: Boolean(this.context),
      headless: this.headless,
      engine: this.cdpUrl ? 'windows-edge' : 'chromium',
      startedAt: this.startedAt,
      pages,
      lastError: this.lastError,
      profileDir: this.profileDir
    }
  }

  async ensureBrowser({ headless = false, force = false } = {}) {
    if (this.context && !force) {
      return this.context
    }
    if (this.launching) return this.launching
    if (this.cdpUrl) {
      this.launching = this.connectCdp()
        .catch((error) => {
          this.lastError = error.message
          this.context = null
          this.browser = null
          this.headless = null
          throw new Error(`Could not connect to Windows Edge at ${this.cdpUrl}: ${error.message}`)
        })
        .finally(() => {
          this.launching = null
        })
      return this.launching
    }
    this.launching = this.launch(headless || !this.displayAvailable())
      .catch(async (error) => {
        if (!headless && this.displayAvailable()) {
          this.log(`Headful browser launch failed (${error.message}); retrying headless.`)
          return this.launch(true)
        }
        throw error
      })
      .finally(() => {
        this.launching = null
      })
    return this.launching
  }

  async connectCdp() {
    let browser = null
    let lastError = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        browser = await chromium.connectOverCDP(this.cdpUrl, { timeout: 15000 })
        break
      } catch (error) {
        lastError = error
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)))
        }
      }
    }
    if (!browser) throw lastError
    const context = browser.contexts()[0]
    if (!context) {
      await browser.close().catch(() => undefined)
      throw new Error('No browser context is available over CDP.')
    }
    context.setDefaultTimeout(15000)
    context.setDefaultNavigationTimeout(45000)
    this.browser = browser
    this.context = context
    this.headless = false
    this.startedAt = nowIso()
    this.lastError = null
    browser.on('disconnected', () => {
      if (this.browser === browser) {
        this.browser = null
        this.context = null
        this.headless = null
      }
    })
    this.log('Attached to Windows Edge via CDP (visible).')
    return context
  }

  async launch(headless) {
    await mkdir(this.profileDir, { recursive: true })
    await mkdir(this.screenshotsDir, { recursive: true })
    if (this.context) {
      await this.context.close().catch(() => undefined)
      this.context = null
    }
    const args = [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--window-size=1440,960'
    ]
    const env = {
      ...process.env,
      DISPLAY: process.env.DISPLAY || ':0',
      WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || 'wayland-0'
    }
    const options = {
      headless,
      viewport: headless ? { width: 1440, height: 960 } : null,
      locale: 'en-IN',
      timezoneId: 'Asia/Kolkata',
      acceptDownloads: true,
      args,
      env
    }
    if (process.env.JOBAGENT_CHROME_PATH) options.executablePath = process.env.JOBAGENT_CHROME_PATH
    try {
      const context = await chromium.launchPersistentContext(this.profileDir, options)
      context.setDefaultTimeout(15000)
      context.setDefaultNavigationTimeout(45000)
      this.context = context
      this.headless = headless
      this.startedAt = nowIso()
      this.lastError = null
      context.on('close', () => {
        if (this.context === context) {
          this.context = null
          this.headless = null
        }
      })
      this.log(`Browser ready (${headless ? 'headless' : 'visible'}).`)
      return context
    } catch (error) {
      this.lastError = error.message
      this.context = null
      this.headless = null
      throw new Error(`Could not launch Chromium: ${error.message}`)
    }
  }

  async closeBrowser() {
    if (this.launching) {
      await this.launching.catch(() => undefined)
    }
    if (this.browser) {
      await this.browser.close().catch(() => undefined)
      this.browser = null
    }
    if (this.context) {
      if (!this.cdpUrl) await this.context.close().catch(() => undefined)
      this.context = null
      this.headless = null
    }
  }

  async openLogin(platform = 'linkedin') {
    const key = normalizePlatform(platform)
    const context = await this.ensureBrowser({ headless: false })
    const page = await context.newPage()
    await page.goto(LOGIN_URLS[key], { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => undefined)
    await page.waitForTimeout(1200)
    await page.bringToFront().catch(() => undefined)
    return { platform: key, url: page.url(), title: await page.title().catch(() => '') }
  }

  async checkPlatformLogin(platform) {
    const key = normalizePlatform(platform)
    let context
    try {
      context = await this.ensureBrowser({ headless: false })
    } catch (error) {
      return { platform: key, loggedIn: false, connectionError: true, reason: error.message, checkedAt: nowIso() }
    }
    const page = await context.newPage()
    try {
      if (key === 'linkedin') {
        await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 45000 })
        await page.waitForTimeout(2500)
        const url = page.url()
        const text = await page.locator('body').innerText({ timeout: 6000 }).catch(() => '')
        if (/\/(login|authwall|checkpoint|signup)/i.test(url)) {
          return { platform: key, loggedIn: false, reason: 'LinkedIn asks for sign in', checkedAt: nowIso() }
        }
        if (/security verification|captcha|verify you are human/i.test(text)) {
          return { platform: key, loggedIn: false, reason: 'LinkedIn security check needs attention', checkedAt: nowIso() }
        }
        if (/Start a post|My Network|Messaging|Jobs/i.test(text) && !/Sign in to LinkedIn|Join LinkedIn/i.test(text)) {
          return { platform: key, loggedIn: true, reason: 'Session active', checkedAt: nowIso() }
        }
        if (/Sign in|Join now/i.test(text)) {
          return { platform: key, loggedIn: false, reason: 'Sign-in page shown', checkedAt: nowIso() }
        }
        return { platform: key, loggedIn: true, reason: 'Feed loaded', checkedAt: nowIso() }
      }

      if (key === 'indeed') {
        await page.goto('https://in.indeed.com/', { waitUntil: 'domcontentloaded', timeout: 45000 })
        await page.waitForTimeout(2600)
        const url = page.url()
        const text = await page.locator('body').innerText({ timeout: 6000 }).catch(() => '')
        if (/captcha|verify you are human|security verification/i.test(text)) {
          return { platform: key, loggedIn: false, reason: 'Indeed security check needs attention', checkedAt: nowIso() }
        }
        const state = await page.evaluate(() => {
          const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
          const visible = (el) => {
            if (!el) return false
            const rect = el.getBoundingClientRect()
            if (rect.width === 0 || rect.height === 0) return false
            const style = window.getComputedStyle(el)
            return style.display !== 'none' && style.visibility !== 'hidden'
          }
          const nodes = [...document.querySelectorAll('a, button, [role="button"]')].filter(visible)
          const texts = nodes.map((el) => clean(el.innerText || el.getAttribute('aria-label') || ''))
          const hasSignIn = texts.some((text) => /^sign in$/i.test(text))
          const hasAccount = nodes.some((el) => /account|my jobs|my resumes|signed in|sign out/i.test(`${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-testid') || ''} ${clean(el.innerText)}`))
          return { hasSignIn, hasAccount, hasSignOutText: /sign out/i.test(clean(document.body?.innerText || '')) }
        }).catch(() => ({ hasSignIn: false, hasAccount: false, hasSignOutText: false }))
        if (/\/auth|\/login|\/signin/i.test(url)) {
          return { platform: key, loggedIn: false, reason: 'Indeed asks for sign in', checkedAt: nowIso() }
        }
        if (state.hasSignIn && !state.hasAccount && !state.hasSignOutText) {
          return { platform: key, loggedIn: false, reason: 'Indeed shows the Sign in link', checkedAt: nowIso() }
        }
        if (state.hasAccount || state.hasSignOutText) {
          return { platform: key, loggedIn: true, reason: 'Indeed session active', checkedAt: nowIso() }
        }
        if (/sign in to indeed|continue with google|ready to take the next step/i.test(text)) {
          return { platform: key, loggedIn: false, reason: 'Indeed sign-in page shown', checkedAt: nowIso() }
        }
        return { platform: key, loggedIn: !state.hasSignIn, reason: state.hasSignIn ? 'Sign in to Indeed' : 'Indeed page loaded', checkedAt: nowIso() }
      }

      await page.goto('https://www.naukri.com/mnjuser/profile', { waitUntil: 'domcontentloaded', timeout: 45000 })
      await page.waitForTimeout(3000)
      const url = page.url()
      const text = await page.locator('body').innerText({ timeout: 6000 }).catch(() => '')
      if (/nlogin\/login|\/login/i.test(url)) {
        return { platform: key, loggedIn: false, reason: 'Naukri asks for sign in', checkedAt: nowIso() }
      }
      if (/captcha|verify you are human|security verification/i.test(text)) {
        return { platform: key, loggedIn: false, reason: 'Naukri security check needs attention', checkedAt: nowIso() }
      }
      if (/login to apply|sign in to|enter your email|password/i.test(text) && !/profile|resume|headline/i.test(text)) {
        return { platform: key, loggedIn: false, reason: 'Sign-in form shown', checkedAt: nowIso() }
      }
      return { platform: key, loggedIn: true, reason: 'Profile page loaded', checkedAt: nowIso() }
    } catch (error) {
      return { platform: key, loggedIn: false, checkFailed: true, reason: error.message, checkedAt: nowIso() }
    } finally {
      await page.close().catch(() => undefined)
    }
  }

  async newPage() {
    const context = await this.ensureBrowser({ headless: false })
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    page.setDefaultNavigationTimeout(45000)
    return page
  }

  async screenshot(page, label = 'screen') {
    await mkdir(this.screenshotsDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const unique = Math.random().toString(36).slice(2, 8)
    const file = `${stamp}-${unique}-${slugify(label).slice(0, 48)}.png`
    const absolute = path.join(this.screenshotsDir, file)
    try {
      await page.screenshot({ path: absolute, fullPage: false, timeout: 10000 })
      return { url: `/screenshots/${file}`, file: absolute }
    } catch {
      return null
    }
  }

  async fileExists(filePath) {
    try {
      await access(filePath)
      return true
    } catch {
      return false
    }
  }
}
