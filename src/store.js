import { mkdir, readFile, rename, writeFile, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { deepMerge, nowIso } from './util.js'
import { DEFAULT_PROFILE, DEFAULT_SETTINGS, defaultState } from './config.js'

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.dbPath = path.join(dataDir, 'db.json')
    this.screenshotsDir = path.join(dataDir, 'screenshots')
    this.resumesDir = path.join(dataDir, 'resumes')
    this.profileDir = path.join(dataDir, 'chrome-profile')
    this.state = defaultState()
    this.saveTimer = null
    this.writeChain = Promise.resolve()
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true })
    await mkdir(this.screenshotsDir, { recursive: true })
    await mkdir(this.resumesDir, { recursive: true })
    await mkdir(this.profileDir, { recursive: true })
    try {
      const raw = JSON.parse(await readFile(this.dbPath, 'utf8'))
      this.state = this.normalizeLoaded(raw)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        const backup = `${this.dbPath}.corrupt-${Date.now()}`
        await copyFile(this.dbPath, backup).catch(() => undefined)
      }
      this.state = defaultState()
      await this.saveNow()
    }
    return this.state
  }

  normalizeLoaded(raw) {
    const base = defaultState()
    const state = deepMerge(base, raw && typeof raw === 'object' ? raw : {})
    state.settings = deepMerge(DEFAULT_SETTINGS, state.settings)
    state.profile = deepMerge(DEFAULT_PROFILE, state.profile)
    if (!Array.isArray(state.profile.screeningAnswers)) state.profile.screeningAnswers = []
    if (!Array.isArray(state.jobs)) state.jobs = []
    if (!Array.isArray(state.applications)) state.applications = []
    if (!Array.isArray(state.runs)) state.runs = []
    return state
  }

  save() {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.saveNow().catch(() => undefined)
    }, 150)
  }

  saveNow() {
    this.writeChain = this.writeChain.then(async () => {
      const tmp = `${this.dbPath}.tmp`
      await writeFile(tmp, JSON.stringify(this.state, null, 2), 'utf8')
      await rename(tmp, this.dbPath)
    })
    return this.writeChain
  }

  update(mutator) {
    const result = mutator(this.state)
    this.save()
    return result
  }

  async flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    await this.saveNow()
  }

  trimRunLogs(run, limit = 400) {
    if (run && Array.isArray(run.logs) && run.logs.length > limit) {
      run.logs = run.logs.slice(-limit)
    }
    return run
  }

  addLog(run, level, message) {
    const entry = { at: nowIso(), level, message: String(message ?? '') }
    run.logs.push(entry)
    this.trimRunLogs(run)
    return entry
  }
}
