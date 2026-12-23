# JobPilot — Local AI job agent

A local-first job application agent for **LinkedIn**, **Naukri**, and **Indeed**. It searches jobs, scores fit with a local Ollama model, writes tailored cover notes, fills application forms, and submits using a real browser profile you are already signed into.

Everything runs on your own machine: the dashboard, browser profile, resume, job history, and model calls stay local. Only the job site you apply on receives your application data.

## Features

- Searches LinkedIn, Naukri, and Indeed across multiple search queries and locations.
- Reads each job description and asks a local Ollama model for a match score, verdict, reasons, skill gaps, and a cover note grounded in your profile.
- Applies freshness and compensation rules before evaluating: posts older than the configured age limit or with a stated salary below the configured floor are skipped.
- Supports a company skip list with exact names and prefix wildcards (for example `Intui*`).
- Runs a parallel worker pool over page tabs, each worker owning its own page/popups.
- Applies through a persistent browser profile: Chromium via Playwright or an existing Windows Edge/Chrome session over CDP.
- Fills forms from your profile first, then asks the local model for unresolved required questions, and pauses when unsure.
- Handles LinkedIn Easy Apply, Naukri apply flows, Indeed flows, and external company portals where supported.
- Attempts account creation through an existing Google session where a portal offers Google SSO. It never stores passwords and never bypasses CAPTCHA, OTP, 2FA, or password prompts.
- Defaults to **review mode**: it fills the form, takes a screenshot, and waits for approval before submitting. **Auto-submit** is optional.
- Daily scheduler targets a configurable number of jobs **per platform**, with per-platform progress, automatic retries, and failure classification.
- htmx + PostgreSQL dashboard showing daily runs, applied jobs, failed/needs-attention jobs with clickable URLs and screenshots, and configuration controls.

## Requirements

- Node.js 20+ (tested on Node 22 and 24)
- Ollama running locally with a chat model (for example `qwen2.5:7b`)
- A Chromium-based browser. Either:
  - Install Playwright Chromium with `npx playwright-core install chromium`, or
  - Set `JOBAGENT_CHROME_PATH` to an existing Chromium/Chrome executable, or
  - Set `JOBAGENT_CDP_URL` to a running browser's DevTools endpoint (for example Windows Edge with `--remote-debugging-port=9222`).
- Optional: PostgreSQL for the dashboard mirror. Without it, the dashboard still works from local `data/db.json`.

## Setup

```bash
git clone https://github.com/mahi80/apply.git
cd apply
npm install
npm test
npm start
```

The server listens on `127.0.0.1:4310` by default. Open the dashboard at `http://127.0.0.1:4310`.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4310` | Dashboard/API port |
| `HOST` | `127.0.0.1` | Bind address; keep localhost-only |
| `JOBAGENT_DATA` | `./data` | State, resume, screenshots, browser profile, optional `pg.env` |
| `JOBAGENT_CHROME_PATH` | — | Custom Chromium/Chrome executable path |
| `JOBAGENT_CDP_URL` | — | Connect to an existing browser over Chrome DevTools Protocol |
| `JOBAGENT_LLM_CONCURRENCY` | `2` | Max concurrent requests to Ollama |
| `JOBPILOT_DATABASE_URL` | — | PostgreSQL connection string (can also live in `data/pg.env`) |

## First-time setup in the dashboard

1. **Profile & resume** — fill personal and professional details, skills, summary, education, optional resume text, and recurring screening answers. Upload a resume (PDF/DOC/DOCX/RTF/TXT).
2. **Settings → Local LLM** — choose your Ollama model and click **Warm up model**.
3. **Settings → Browser logins** — sign in to LinkedIn, Naukri, and Indeed manually in the visible browser window (complete OTP/CAPTCHA yourself), then click **Check login status**.
4. **Scheduler settings** — set daily time, target per platform, locations, search queries, minimum salary (LPA), maximum posting age (days), parallel agents, skip companies, and auto-retry.
5. Start a manual run or let the daily scheduler run.

## Apply modes

- **Review before submit** — fills the form and waits for approval before clicking submit.
- **Prepare only** — scores jobs and writes cover notes; never opens or submits applications.
- **Auto-submit** — submits matched applications without pausing. Use only if you are comfortable with that.

## Safety and privacy

- Passwords, OTPs, and 2FA codes are never stored or typed by the agent. Sign in manually in the browser profile.
- No CAPTCHA, OTP, or security-check bypass. If one appears, the job is flagged for attention with a screenshot.
- Form answers come from your profile, saved screening answers, conservative skill-year heuristics, or the local model constrained to profile facts.
- The dashboard binds to localhost only.
- `data/` (state, resume, screenshots, browser profiles, database env) is gitignored and never committed.
- The failure feedback loop is rule-based classification, retry scheduling, and pattern weighting — not model fine-tuning or vision-based learning.

## Data layout

- `data/db.json` — profile, settings, jobs, applications, runs
- `data/resumes/` — uploaded resume
- `data/screenshots/` — review and attention screenshots
- `data/chrome-profile/` — persistent browser session
- `data/pg.env` — optional PostgreSQL connection config (contains credentials; gitignored)

## Tests

```bash
npm test        # unit tests
npm run smoke   # offline real-browser form flow test (needs Chromium/Chrome)
```

For the smoke test when only Chrome is installed, set `JOBAGENT_CHROME_PATH` to its executable.

## Important notes

- LinkedIn, Naukri, and Indeed may restrict automated activity in their terms of service. Use the tool on your own account, at your own discretion, with conservative limits.
- Job sites change their DOM regularly. When a flow is not recognised, the job is marked **Needs attention** with a screenshot so you can finish it manually.
- Verify a small run in review mode on your own machine before enabling auto-submit.
