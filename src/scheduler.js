import { sleep } from './util.js'

const TIME_ZONE = 'Asia/Kolkata'
const MAX_PER_RUN = 30
const MAX_BATCHES_PER_DAY = 3
const MAX_PASSES_PER_PLATFORM = 4
const DAILY_WINDOW_MINUTES = 180

export function dayKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date)
}

function localMinutes(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit'
  }).formatToParts(date)
  const hour = Number(parts.find((part) => part.type === 'hour')?.value || 0)
  const minute = Number(parts.find((part) => part.type === 'minute')?.value || 0)
  return hour * 60 + minute
}

function parseHHMM(value, fallback = '09:00') {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim())
  if (!match) return parseHHMM(fallback)
  const hour = Math.min(23, Math.max(0, Number(match[1])))
  const minute = Math.min(59, Math.max(0, Number(match[2])))
  return hour * 60 + minute
}

function selectedPlatforms(settings, platform = null) {
  if (platform) return [platform]
  return Object.entries(settings.platforms || {})
    .filter(([, enabled]) => enabled)
    .map(([id]) => id)
}

function progressFor(daily, target, platforms) {
  const byPlatform = daily?.byPlatform && typeof daily.byPlatform === 'object' ? daily.byPlatform : {}
  const processedByPlatform = {}
  let remaining = 0
  let processed = 0
  for (const id of platforms) {
    const count = Number(byPlatform[id] || 0)
    processedByPlatform[id] = count
    processed += count
    remaining += Math.max(0, target - count)
  }
  return { processed, processedByPlatform, remaining, totalTarget: target * platforms.length }
}

export class DailyScheduler {
  constructor({ store, runs, db, broadcast = () => {}, log = () => {} }) {
    this.store = store
    this.runs = runs
    this.db = db
    this.broadcast = broadcast
    this.log = log
    this.batchRunning = false
    this.batchPromise = null
    this.stopRequested = false
    this.timer = null
    this.tickRunning = false
  }

  start() {
    if (this.timer) return
    this.timer = setInterval(() => {
      this.tick().catch((error) => this.log(`scheduler tick failed: ${error.message}`))
    }, 60000)
    this.timer.unref?.()
    setTimeout(() => {
      this.tick().catch((error) => this.log(`scheduler startup tick failed: ${error.message}`))
    }, 5000).unref?.()
  }

  stopTimer() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  nextRunLabel(settings = this.store.state.settings, now = new Date()) {
    if (settings.dailyEnabled === false) return 'Paused'
    const schedule = parseHHMM(settings.dailyTime || '09:00')
    const nowMin = localMinutes(now)
    const time = settings.dailyTime || '09:00'
    return nowMin < schedule ? `Today ${time} IST` : `Tomorrow ${time} IST`
  }

  status() {
    const settings = this.store.state.settings
    return {
      batchRunning: this.batchRunning,
      stopRequested: this.stopRequested,
      dailyEnabled: settings.dailyEnabled !== false,
      dailyTime: settings.dailyTime || '09:00',
      dailyTarget: Number(settings.dailyTarget || 50),
      dailyTargetPerPlatform: Number(settings.dailyTarget || 50),
      autoRetryFailed: settings.autoRetryFailed !== false,
      nextRun: this.nextRunLabel(settings),
      lastError: this.lastError || null
    }
  }

  async tick() {
    if (this.tickRunning || this.batchRunning || this.runs.current) return
    if (!this.db?.ready) return
    const settings = this.store.state.settings
    if (settings.dailyEnabled === false) return
    const now = new Date()
    const nowMin = localMinutes(now)
    const schedule = parseHHMM(settings.dailyTime || '09:00')
    if (nowMin < schedule || nowMin > schedule + DAILY_WINDOW_MINUTES) return
    const day = dayKey(now)
    const target = Number(settings.dailyTarget || 50)
    const platforms = selectedPlatforms(settings)
    if (!platforms.length) return
    const daily = await this.db.getDailyState(day)
    const progress = progressFor(daily, target, platforms)
    if (progress.remaining <= 0) return
    if (Number(daily.batchCount || 0) >= MAX_BATCHES_PER_DAY) return
    this.tickRunning = true
    try {
      this.log(`Daily schedule reached for ${day}; starting batch (${progress.remaining} job(s) remaining toward ${target} per platform).`)
      await this.trigger({ trigger: 'schedule' })
    } finally {
      this.tickRunning = false
    }
  }

  async trigger({ trigger = 'manual', platform = null } = {}) {
    if (!this.db?.ready) throw new Error(this.db?.error || 'PostgreSQL is not connected.')
    if (this.batchRunning) throw new Error('A daily batch is already running.')
    if (this.runs.current) throw new Error('A run is already in progress. Wait for it to finish or stop it first.')

    const settings = this.store.state.settings
    const target = Number(settings.dailyTarget || 50)
    const day = dayKey()
    const platforms = selectedPlatforms(settings, platform)
    if (!platforms.length) throw new Error('Select at least one platform in settings first.')
    const daily = await this.db.getDailyState(day)
    const progress = progressFor(daily, target, platforms)
    if (this.batchRunning) throw new Error('A daily batch is already running.')
    if (this.runs.current) throw new Error('A run is already in progress.')
    if (progress.remaining <= 0) {
      return {
        started: false,
        alreadyMet: true,
        day,
        target,
        totalTarget: progress.totalTarget,
        processed: progress.processed,
        processedByPlatform: progress.processedByPlatform,
        remaining: 0
      }
    }

    this.batchRunning = true
    this.stopRequested = false
    this.lastError = null
    const attempt = Number(daily.batchCount || 0) + 1
    this.batchPromise = this.runBatch({
      day,
      target,
      totalTarget: progress.totalTarget,
      processed: progress.processed,
      remaining: progress.remaining,
      platforms,
      trigger,
      attempt
    })
      .catch((error) => {
        this.lastError = error.message
        this.log(`Daily batch failed: ${error.message}`)
      })
      .finally(() => {
        this.batchRunning = false
        this.batchPromise = null
      })
    return {
      started: true,
      day,
      target,
      totalTarget: progress.totalTarget,
      processed: progress.processed,
      processedByPlatform: progress.processedByPlatform,
      remaining: progress.remaining,
      platforms,
      attempt
    }
  }

  async runBatch({ day, target, totalTarget, processed: processedBefore, remaining, platforms, trigger, attempt }) {
    const settings = this.store.state.settings
    const batchId = await this.db.startBatch({ day, target: totalTarget, attempt, trigger })
    const runIds = []
    const errors = []
    this.log(
      `Daily batch #${attempt} started for ${day}: target ${target} job(s) per platform (${platforms.join(', ')}), ${remaining} remaining.`
    )
    this.broadcast('daily', { status: 'started', day, target, totalTarget, attempt })

    try {
      for (const platformId of platforms) {
        if (this.stopRequested) break
        for (let pass = 0; pass < MAX_PASSES_PER_PLATFORM; pass += 1) {
          if (this.stopRequested) break
          if (this.runs.current) {
            while (this.runs.current && !this.stopRequested) await sleep(2000)
          }
          if (this.stopRequested) break
          const processedPlatform = await this.db.getDailyProcessed(day, platformId)
          const need = target - processedPlatform
          if (need <= 0) {
            this.log(`Daily batch: ${platformId} already met (${processedPlatform}/${target}).`)
            break
          }
          const maxJobs = Math.min(MAX_PER_RUN, need)
          const platformConfig = {
            linkedin: platformId === 'linkedin',
            naukri: platformId === 'naukri',
            indeed: platformId === 'indeed'
          }
          try {
            const run = await this.runs.start({
              keywords: settings.keywords,
              location: settings.location,
              locations: settings.locations,
              minSalaryLpa: settings.minSalaryLpa,
              maxPostedAgeDays: settings.maxPostedAgeDays,
              platforms: platformConfig,
              remote: settings.remote,
              easyApplyOnly: settings.easyApplyOnly,
              maxJobs,
              minScore: settings.minScore,
              applyMode: settings.applyMode,
              syncSettings: false
            })
            runIds.push(run.id)
            this.log(`Daily batch running ${platformId} pass ${pass + 1} (up to ${maxJobs} jobs, ${processedPlatform}/${target} done, run ${run.id}).`)
            while (this.runs.current && !this.stopRequested) {
              await sleep(2000)
            }
            if (this.stopRequested) {
              await this.runs.stop().catch(() => undefined)
              while (this.runs.current) await sleep(500)
              break
            }
            const afterPlatform = await this.db.getDailyProcessed(day, platformId)
            this.log(`Daily batch progress after ${platformId} pass ${pass + 1}: ${afterPlatform}/${target} jobs processed today.`)
            if (afterPlatform <= processedPlatform) {
              this.log(`Daily batch: ${platformId} produced no new unique jobs on pass ${pass + 1}; moving on.`)
              break
            }
          } catch (error) {
            errors.push(`${platformId}: ${error.message}`)
            this.log(`Daily batch skipped ${platformId}: ${error.message}`)
            if (/profile first|at least one platform/i.test(error.message)) {
              this.stopRequested = true
            }
            break
          }
        }
      }
    } finally {
      const finalState = await this.db.getDailyState(day).catch(() => ({ processed: 0, applied: 0, failed: 0, byPlatform: {} }))
      const byPlatform = {}
      let finalProcessed = 0
      for (const platformId of platforms) {
        const count = await this.db.getDailyProcessed(day, platformId).catch(() => 0)
        byPlatform[platformId] = Number(count || 0)
        finalProcessed += byPlatform[platformId]
      }
      if (!finalProcessed && finalState.processed) finalProcessed = Number(finalState.processed || 0)
      const allMet = platforms.every((platformId) => Number(byPlatform[platformId] || 0) >= target)
      const status = this.stopRequested
        ? 'stopped'
        : allMet
          ? 'completed'
          : 'partial'
      const remainingByPlatform = Object.fromEntries(
        platforms.map((platformId) => [platformId, Math.max(0, target - Number(byPlatform[platformId] || 0))])
      )
      await this.db
        .finishBatch(batchId, {
          status,
          processed: finalProcessed,
          applied: Number(finalState.applied || 0),
          failed: Number(finalState.failed || 0),
          details: {
            runs: runIds,
            errors,
            targetPerPlatform: target,
            processedByPlatform: byPlatform,
            remainingByPlatform,
            stopped: this.stopRequested
          }
        })
        .catch((error) => this.log(`Could not finalize daily batch: ${error.message}`))
      const summary = platforms.map((platformId) => `${platformId} ${byPlatform[platformId] || 0}/${target}`).join(', ')
      this.log(`Daily batch finished: ${status}, ${summary}${errors.length ? `, ${errors.length} platform error(s)` : ''}.`)
      this.broadcast('daily', {
        status,
        day,
        processed: finalProcessed,
        target: totalTarget,
        targetPerPlatform: target,
        processedByPlatform: byPlatform,
        applied: Number(finalState.applied || 0),
        failed: Number(finalState.failed || 0),
        errors
      })
    }
  }

  async stop() {
    this.stopRequested = true
    const result = await this.runs.stop()
    return { stopped: result.stopped || this.batchRunning, batchRunning: this.batchRunning }
  }
}
