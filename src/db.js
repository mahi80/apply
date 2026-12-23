import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Pool } from 'pg'
import { nowIso } from './util.js'

const TIME_ZONE = 'Asia/Kolkata'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id text PRIMARY KEY,
  started_at timestamptz,
  ended_at timestamptz,
  status text,
  config jsonb,
  stats jsonb,
  warnings jsonb,
  error text,
  log_count integer DEFAULT 0,
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS jobs (
  id text PRIMARY KEY,
  platform text,
  external_id text,
  title text,
  company text,
  location text,
  url text,
  score integer,
  verdict text,
  status text,
  note text,
  error text,
  screenshot text,
  run_id text,
  application jsonb,
  discovered_at timestamptz,
  evaluated_at timestamptz,
  updated_at timestamptz,
  failure_category text,
  failure_suggestion text,
  retry_count integer DEFAULT 0,
  retry_requested boolean DEFAULT false,
  last_processed_at timestamptz,
  last_retry_at timestamptz
);
CREATE INDEX IF NOT EXISTS jobs_last_processed_idx ON jobs (last_processed_at);
CREATE INDEX IF NOT EXISTS jobs_status_updated_idx ON jobs (status, updated_at);
CREATE INDEX IF NOT EXISTS jobs_platform_idx ON jobs (platform);

CREATE TABLE IF NOT EXISTS applications (
  id text PRIMARY KEY,
  job_id text,
  run_id text,
  platform text,
  title text,
  company text,
  url text,
  score integer,
  status text,
  verified boolean DEFAULT false,
  mode text,
  submitted_at timestamptz,
  screenshot text,
  note text,
  created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS applications_submitted_idx ON applications (submitted_at);
CREATE INDEX IF NOT EXISTS applications_status_idx ON applications (status);

CREATE TABLE IF NOT EXISTS failure_events (
  id text PRIMARY KEY,
  job_id text,
  run_id text,
  platform text,
  title text,
  company text,
  url text,
  category text,
  error text,
  screenshot text,
  status text,
  attempt integer DEFAULT 1,
  outcome text DEFAULT 'open',
  suggestion text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS failure_events_job_idx ON failure_events (job_id);
CREATE INDEX IF NOT EXISTS failure_events_created_idx ON failure_events (created_at DESC);

CREATE TABLE IF NOT EXISTS failure_patterns (
  category text PRIMARY KEY,
  attempts integer DEFAULT 0,
  successes integer DEFAULT 0,
  failures integer DEFAULT 0,
  weight double precision DEFAULT 0.3333,
  suggestion text,
  auto_rule text,
  last_error text,
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS daily_batches (
  id bigserial PRIMARY KEY,
  day date NOT NULL,
  attempt integer NOT NULL DEFAULT 1,
  trigger text,
  started_at timestamptz DEFAULT now(),
  completed_at timestamptz,
  status text DEFAULT 'running',
  target integer,
  processed integer DEFAULT 0,
  applied integer DEFAULT 0,
  failed integer DEFAULT 0,
  details jsonb
);
CREATE INDEX IF NOT EXISTS daily_batches_day_idx ON daily_batches (day, started_at DESC);
`

function number(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function iso(value) {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

async function loadConnectionString(dataDir) {
  if (process.env.JOBPILOT_DATABASE_URL) return process.env.JOBPILOT_DATABASE_URL.trim()
  try {
    const text = await readFile(path.join(dataDir, 'pg.env'), 'utf8')
    const line = text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item.startsWith('JOBPILOT_DATABASE_URL='))
    return line ? line.slice('JOBPILOT_DATABASE_URL='.length).trim() : null
  } catch {
    return null
  }
}

export class JobDb {
  constructor({ dataDir, log = () => {} }) {
    this.dataDir = dataDir
    this.log = log
    this.pool = null
    this.ready = false
    this.error = null
  }

  async init() {
    const connectionString = await loadConnectionString(this.dataDir)
    if (!connectionString) {
      this.error = 'JOBPILOT_DATABASE_URL is not configured.'
      this.log(this.error)
      return false
    }
    try {
      this.pool = new Pool({
        connectionString,
        max: 4,
        connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 30000
      })
      this.pool.on('error', (error) => {
        this.log(`PostgreSQL pool error: ${error.message}`)
      })
      await this.pool.query('SELECT 1')
      await this.pool.query(SCHEMA)
      await this.pool.query(
        "UPDATE daily_batches SET status = 'interrupted', completed_at = COALESCE(completed_at, now()) WHERE status = 'running'"
      )
      this.ready = true
      this.error = null
      this.log('PostgreSQL connected.')
      return true
    } catch (error) {
      this.ready = false
      this.error = error.message
      this.log(`PostgreSQL unavailable: ${error.message}`)
      await this.pool?.end().catch(() => undefined)
      this.pool = null
      return false
    }
  }

  async query(text, params = []) {
    if (!this.ready || !this.pool) return { rows: [], rowCount: 0 }
    return this.pool.query(text, params)
  }

  async close() {
    const pool = this.pool
    this.pool = null
    this.ready = false
    if (pool) await pool.end().catch(() => undefined)
  }

  async importState(state) {
    if (!this.ready) return
    for (const run of [...(state.runs || [])].reverse()) {
      await this.upsertRun(run).catch((error) => this.log(`import run failed: ${error.message}`))
    }
    for (const job of [...(state.jobs || [])].reverse()) {
      await this.upsertJob(job).catch((error) => this.log(`import job failed: ${error.message}`))
    }
    for (const application of [...(state.applications || [])].reverse()) {
      await this.upsertApplication(application).catch((error) => this.log(`import application failed: ${error.message}`))
    }
  }

  async upsertRun(run) {
    if (!this.ready || !run?.id) return
    await this.query(
      `INSERT INTO runs (id, started_at, ended_at, status, config, stats, warnings, error, log_count, updated_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9,now())
       ON CONFLICT (id) DO UPDATE SET
         started_at = COALESCE(EXCLUDED.started_at, runs.started_at),
         ended_at = COALESCE(EXCLUDED.ended_at, runs.ended_at),
         status = EXCLUDED.status,
         config = EXCLUDED.config,
         stats = EXCLUDED.stats,
         warnings = EXCLUDED.warnings,
         error = EXCLUDED.error,
         log_count = EXCLUDED.log_count,
         updated_at = now()`,
      [
        run.id,
        iso(run.startedAt),
        iso(run.endedAt),
        run.status || null,
        JSON.stringify(run.config || {}),
        JSON.stringify(run.stats || {}),
        JSON.stringify(run.warnings || []),
        run.error || null,
        Array.isArray(run.logs) ? run.logs.length : 0
      ]
    )
  }

  async upsertJob(job) {
    if (!this.ready || !job?.id) return
    const score = Number.isFinite(Number(job.score)) ? Math.round(Number(job.score)) : null
    await this.query(
      `INSERT INTO jobs (
         id, platform, external_id, title, company, location, url, score, verdict, status, note, error,
         screenshot, run_id, application, discovered_at, evaluated_at, updated_at,
         failure_category, failure_suggestion, retry_count, retry_requested, last_processed_at, last_retry_at
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19,$20,$21,$22,$23,$24)
       ON CONFLICT (id) DO UPDATE SET
         platform = EXCLUDED.platform,
         external_id = EXCLUDED.external_id,
         title = EXCLUDED.title,
         company = EXCLUDED.company,
         location = EXCLUDED.location,
         url = EXCLUDED.url,
         score = EXCLUDED.score,
         verdict = EXCLUDED.verdict,
         status = EXCLUDED.status,
         note = EXCLUDED.note,
         error = EXCLUDED.error,
         screenshot = EXCLUDED.screenshot,
         run_id = EXCLUDED.run_id,
         application = EXCLUDED.application,
         discovered_at = COALESCE(jobs.discovered_at, EXCLUDED.discovered_at),
         evaluated_at = COALESCE(EXCLUDED.evaluated_at, jobs.evaluated_at),
         updated_at = COALESCE(EXCLUDED.updated_at, jobs.updated_at),
         failure_category = EXCLUDED.failure_category,
         failure_suggestion = EXCLUDED.failure_suggestion,
         retry_count = EXCLUDED.retry_count,
         retry_requested = EXCLUDED.retry_requested,
         last_processed_at = COALESCE(EXCLUDED.last_processed_at, jobs.last_processed_at),
         last_retry_at = COALESCE(EXCLUDED.last_retry_at, jobs.last_retry_at)`,
      [
        job.id,
        job.platform || null,
        job.externalId || null,
        job.title || null,
        job.company || null,
        job.location || null,
        job.url || null,
        score,
        job.verdict || null,
        job.status || null,
        job.note || null,
        job.error || null,
        job.screenshot || job.application?.screenshot || null,
        job.runId || null,
        job.application ? JSON.stringify(job.application) : null,
        iso(job.discoveredAt),
        iso(job.evaluatedAt),
        iso(job.updatedAt) || nowIso(),
        job.failureCategory || null,
        job.failureSuggestion || null,
        number(job.retryCount),
        Boolean(job.retryRequested || job.forceRetry),
        iso(job.lastProcessedAt),
        iso(job.lastRetryAt)
      ]
    )
  }

  async upsertApplication(application) {
    if (!this.ready || !application?.id) return
    const score = Number.isFinite(Number(application.score)) ? Math.round(Number(application.score)) : null
    await this.query(
      `INSERT INTO applications (
         id, job_id, run_id, platform, title, company, url, score, status, verified, mode, submitted_at, screenshot, note
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         verified = EXCLUDED.verified,
         mode = EXCLUDED.mode,
         submitted_at = EXCLUDED.submitted_at,
         screenshot = EXCLUDED.screenshot,
         note = EXCLUDED.note`,
      [
        application.id,
        application.jobId || null,
        application.runId || null,
        application.platform || null,
        application.title || null,
        application.company || null,
        application.url || null,
        score,
        application.status || null,
        Boolean(application.verified),
        application.mode || null,
        iso(application.submittedAt),
        application.screenshot || null,
        application.note || null
      ]
    )
  }

  async recordFailure(job, run, message, classification) {
    if (!this.ready || !job?.id) return
    const id = `fail_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const attempt = number(job.retryCount) + 1
    await this.upsertJob(job)
    await this.query(
      `INSERT INTO failure_events (
         id, job_id, run_id, platform, title, company, url, category, error, screenshot, status, attempt, outcome, suggestion
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'open',$13)`,
      [
        id,
        job.id,
        run?.id || null,
        job.platform || null,
        job.title || null,
        job.company || null,
        job.url || null,
        classification.category,
        String(message || '').slice(0, 2000),
        job.screenshot || null,
        job.status || null,
        attempt,
        classification.suggestion || null
      ]
    )
    await this.query(
      `INSERT INTO failure_patterns (category, attempts, successes, failures, weight, suggestion, auto_rule, last_error, updated_at)
       VALUES ($1, 1, 0, 1, 0.3333, $2, $3, $4, now())
       ON CONFLICT (category) DO UPDATE SET
         attempts = failure_patterns.attempts + 1,
         failures = failure_patterns.failures + 1,
         weight = (failure_patterns.successes + 1.0) / (failure_patterns.attempts + 3.0),
         suggestion = EXCLUDED.suggestion,
         auto_rule = EXCLUDED.auto_rule,
         last_error = EXCLUDED.last_error,
         updated_at = now()`,
      [classification.category, classification.suggestion, classification.autoRule, String(message || '').slice(0, 1000)]
    )
  }

  async recordRetrySuccess(job, run, category, suggestion = null, autoRule = null) {
    if (!this.ready || !job?.id || !category) return
    await this.query(
      "UPDATE failure_events SET outcome = 'resolved', updated_at = now() WHERE job_id = $1 AND outcome = 'open'",
      [job.id]
    )
    await this.query(
      `INSERT INTO failure_patterns (category, attempts, successes, failures, weight, suggestion, auto_rule, updated_at)
       VALUES ($1, 1, 1, 0, 0.6667, $2, $3, now())
       ON CONFLICT (category) DO UPDATE SET
         successes = failure_patterns.successes + 1,
         attempts = failure_patterns.attempts + 1,
         weight = (failure_patterns.successes + 2.0) / (failure_patterns.attempts + 3.0),
         suggestion = COALESCE(EXCLUDED.suggestion, failure_patterns.suggestion),
         auto_rule = COALESCE(EXCLUDED.auto_rule, failure_patterns.auto_rule),
         updated_at = now()`,
      [category, suggestion, autoRule]
    )
  }

  async getPatterns() {
    const { rows } = await this.query(
      'SELECT category, attempts, successes, failures, weight, suggestion, auto_rule, last_error, updated_at FROM failure_patterns ORDER BY attempts DESC'
    )
    return rows
  }

  async getDailyProcessed(day, platform = null) {
    if (platform) {
      const { rows } = await this.query(
        `SELECT count(*)::int AS processed FROM jobs
         WHERE platform = $3
           AND last_processed_at IS NOT NULL
           AND (last_processed_at AT TIME ZONE $2)::date = $1::date`,
        [day, TIME_ZONE, platform]
      )
      return number(rows[0]?.processed)
    }
    const { rows } = await this.query(
      `SELECT count(*)::int AS processed FROM jobs
       WHERE last_processed_at IS NOT NULL
         AND (last_processed_at AT TIME ZONE $2)::date = $1::date`,
      [day, TIME_ZONE]
    )
    return number(rows[0]?.processed)
  }

  async getDailyProcessedByPlatform(day) {
    const { rows } = await this.query(
      `SELECT platform, count(*)::int AS processed FROM jobs
       WHERE last_processed_at IS NOT NULL
         AND (last_processed_at AT TIME ZONE $2)::date = $1::date
       GROUP BY platform`,
      [day, TIME_ZONE]
    )
    const byPlatform = {}
    for (const row of rows) byPlatform[row.platform] = number(row.processed)
    return byPlatform
  }

  async getDailyState(day) {
    if (!this.ready) return { processed: 0, byPlatform: {}, applied: 0, failed: 0, batchCount: 0, lastBatch: null }
    const [processed, processedByPlatform, applied, failed, batches] = await Promise.all([
      this.getDailyProcessed(day),
      this.getDailyProcessedByPlatform(day),
      this.query(
        `SELECT count(*)::int AS count FROM applications
         WHERE status = 'applied'
           AND (COALESCE(submitted_at, created_at) AT TIME ZONE $2)::date = $1::date`,
        [day, TIME_ZONE]
      ),
      this.query(
        `SELECT count(*)::int AS count FROM jobs
         WHERE status IN ('failed','needs_attention')
           AND (updated_at AT TIME ZONE $2)::date = $1::date`,
        [day, TIME_ZONE]
      ),
      this.query('SELECT * FROM daily_batches WHERE day = $1::date ORDER BY started_at DESC LIMIT 1', [day])
    ])
    const countRows = await this.query('SELECT count(*)::int AS count FROM daily_batches WHERE day = $1::date', [day])
    return {
      processed,
      byPlatform: processedByPlatform,
      applied: number(applied.rows[0]?.count),
      failed: number(failed.rows[0]?.count),
      batchCount: number(countRows.rows[0]?.count),
      lastBatch: batches.rows[0] || null
    }
  }

  async startBatch({ day, target, attempt, trigger }) {
    if (!this.ready) throw new Error('PostgreSQL is not connected.')
    const { rows } = await this.query(
      `INSERT INTO daily_batches (day, attempt, trigger, status, target, details)
       VALUES ($1::date, $2, $3, 'running', $4, $5::jsonb)
       RETURNING id`,
      [day, attempt, trigger, target, JSON.stringify({ runs: [] })]
    )
    return rows[0]?.id
  }

  async finishBatch(id, { status, processed, applied, failed, details }) {
    if (!this.ready || !id) return
    await this.query(
      `UPDATE daily_batches
       SET status = $2, processed = $3, applied = $4, failed = $5, details = $6::jsonb, completed_at = now()
       WHERE id = $1`,
      [id, status, processed, applied, failed, JSON.stringify(details || {})]
    )
  }

  async getDashboard(day) {
    if (!this.ready) throw new Error(this.error || 'PostgreSQL is not connected.')
    const [
      processed,
      processedByPlatform,
      appliedCount,
      failedCount,
      applied,
      failed,
      runs,
      patterns,
      failureEvents,
      batches
    ] = await Promise.all([
      this.getDailyProcessed(day),
      this.getDailyProcessedByPlatform(day),
      this.query(
        `SELECT count(*)::int AS count FROM applications
         WHERE status = 'applied'
           AND (COALESCE(submitted_at, created_at) AT TIME ZONE $2)::date = $1::date`,
        [day, TIME_ZONE]
      ),
      this.query(
        `SELECT count(*)::int AS count FROM jobs
         WHERE status IN ('failed','needs_attention')
           AND (updated_at AT TIME ZONE $2)::date = $1::date`,
        [day, TIME_ZONE]
      ),
      this.query(
        `SELECT id, job_id, run_id, platform, title, company, url, score, status, verified, mode, submitted_at, screenshot, note
         FROM applications
         WHERE status = 'applied'
           AND (COALESCE(submitted_at, created_at) AT TIME ZONE $2)::date = $1::date
         ORDER BY submitted_at DESC NULLS LAST, created_at DESC
         LIMIT 100`,
        [day, TIME_ZONE]
      ),
      this.query(
        `SELECT id, platform, title, company, location, url, score, status, note, error, screenshot, run_id,
                failure_category, failure_suggestion, retry_count, retry_requested, last_retry_at, updated_at
         FROM jobs
         WHERE status IN ('failed','needs_attention')
           AND (updated_at AT TIME ZONE $2)::date = $1::date
         ORDER BY updated_at DESC
         LIMIT 100`,
        [day, TIME_ZONE]
      ),
      this.query(
        `SELECT id, started_at, ended_at, status, config, stats, warnings, error, log_count
         FROM runs
         WHERE (started_at AT TIME ZONE $2)::date = $1::date
         ORDER BY started_at DESC
         LIMIT 40`,
        [day, TIME_ZONE]
      ),
      this.getPatterns(),
      this.query(
        `SELECT id, job_id, run_id, platform, title, company, url, category, error, screenshot, status, attempt, outcome, suggestion, created_at
         FROM failure_events
         ORDER BY created_at DESC
         LIMIT 40`
      ),
      this.query(
        `SELECT id, day, attempt, trigger, started_at, completed_at, status, target, processed, applied, failed, details
         FROM daily_batches
         ORDER BY started_at DESC
         LIMIT 15`
      )
    ])

    return {
      day,
      processed,
      processedByPlatform,
      counts: {
        processed,
        applied: number(appliedCount.rows[0]?.count),
        failed: number(failedCount.rows[0]?.count),
        runs: runs.rows.length,
        openFailures: failureEvents.rows.filter((row) => row.outcome === 'open').length
      },
      appliedToday: applied.rows.map((row) => ({
        ...row,
        score: row.score == null ? null : number(row.score),
        submittedAt: iso(row.submitted_at)
      })),
      failedToday: failed.rows.map((row) => ({
        ...row,
        score: row.score == null ? null : number(row.score),
        retryCount: number(row.retry_count),
        failureCategory: row.failure_category,
        failureSuggestion: row.failure_suggestion,
        retryRequested: Boolean(row.retry_requested),
        lastRetryAt: iso(row.last_retry_at),
        updatedAt: iso(row.updated_at)
      })),
      runsToday: runs.rows.map((row) => ({
        id: row.id,
        startedAt: iso(row.started_at),
        endedAt: iso(row.ended_at),
        status: row.status,
        config: row.config || {},
        stats: row.stats || {},
        warnings: row.warnings || [],
        error: row.error,
        logCount: number(row.log_count)
      })),
      patterns: patterns.map((row) => ({
        category: row.category,
        attempts: number(row.attempts),
        successes: number(row.successes),
        failures: number(row.failures),
        weight: Number(row.weight || 0),
        suggestion: row.suggestion,
        autoRule: row.auto_rule,
        lastError: row.last_error,
        updatedAt: iso(row.updated_at)
      })),
      failureEvents: failureEvents.rows.map((row) => ({
        ...row,
        attempt: number(row.attempt),
        createdAt: iso(row.created_at)
      })),
      batches: batches.rows.map((row) => ({
        id: Number(row.id),
        day: row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day || '').slice(0, 10),
        attempt: number(row.attempt),
        trigger: row.trigger,
        startedAt: iso(row.started_at),
        completedAt: iso(row.completed_at),
        status: row.status,
        target: number(row.target),
        processed: number(row.processed),
        applied: number(row.applied),
        failed: number(row.failed),
        details: row.details || {}
      }))
    }
  }
}
