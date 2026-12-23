import test from 'node:test'
import assert from 'node:assert/strict'
import { mapFieldFromProfile } from '../src/forms.js'
import { jobFreshness, parsePostedAgeDays, parseSalaryMaxLpa, salaryBelowFloor } from '../src/jobRules.js'
import { DEFAULT_PROFILE, DEFAULT_SETTINGS, normalizeRunConfig, normalizeSettings } from '../src/config.js'

test('skill-specific experience years stay conservative and never reuse total career years', () => {
  const profile = {
    ...structuredClone(DEFAULT_PROFILE),
    totalExperienceYears: '16',
    skillExperienceYears: { 'Agentic AI': '3', 'LangGraph/MCP': '3' }
  }
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'How many years of experience do you have with Agentic AI?' }, profile), '3')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Years of experience with LangChain and RAG' }, profile), '3')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Years of experience with LangGraph and MCP' }, profile), '3')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Total work experience' }, profile), '16')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'Overall professional experience' }, profile), '16')
  assert.equal(mapFieldFromProfile({ kind: 'text', label: 'How many years of experience do you have?' }, profile), '16')
})

test('posting age parser detects fresh and stale jobs', () => {
  const now = new Date('2026-12-23T12:00:00Z')
  assert.equal(parsePostedAgeDays('Just posted', now), 0)
  assert.equal(parsePostedAgeDays('3 days ago', now), 3)
  assert.equal(parsePostedAgeDays('Reposted 2 days ago', now), 2)
  assert.equal(parsePostedAgeDays('1 week ago', now), 7)
  assert.equal(parsePostedAgeDays('23 Dec 2026', now), 0)
  assert.equal(parsePostedAgeDays('15 Dec 2026', now), 8)
  assert.equal(jobFreshness('3 days ago', 7, now).fresh, true)
  assert.equal(jobFreshness('6 days ago', 7, now).fresh, true)
  assert.equal(jobFreshness('7 days ago', 7, now).fresh, false)
  assert.equal(jobFreshness('1 week ago', 7, now).fresh, false)
  assert.equal(jobFreshness('', 7, now).known, false)
})

test('salary parser enforces the above 60 LPA floor only when salary is stated', () => {
  assert.equal(salaryBelowFloor('Not disclosed').below, false)
  assert.equal(salaryBelowFloor('').below, false)
  assert.equal(salaryBelowFloor('₹ 45-70 LPA').below, false)
  assert.equal(salaryBelowFloor('₹ 40-60 LPA').below, true)
  assert.equal(salaryBelowFloor('₹40,00,000 - ₹55,00,000 per year').below, true)
  assert.equal(salaryBelowFloor('₹70,00,000 per year').below, false)
  assert.equal(salaryBelowFloor('₹ 40,000 - 60,000 a month').below, true)
  assert.equal(salaryBelowFloor('AED 20,000 a month').below, true)
  assert.equal(salaryBelowFloor('AED 25,000 per month').below, false)
  assert.equal(salaryBelowFloor('USD 5000 per month').below, true)
  assert.equal(salaryBelowFloor('USD 8,000 per month').below, false)
  assert.equal(parseSalaryMaxLpa('₹ 75 LPA'), 75)
})

test('run config carries locations, salary floor and freshness threshold from settings', () => {
  const settings = normalizeSettings({}, DEFAULT_SETTINGS)
  const run = normalizeRunConfig({}, settings)
  assert.deepEqual(run.locations, ['India', 'Dubai'])
  assert.equal(run.minSalaryLpa, 60)
  assert.equal(run.maxPostedAgeDays, 7)
  const custom = normalizeRunConfig(
    { locations: 'India, Dubai; Remote', minSalaryLpa: 70, maxPostedAgeDays: 5 },
    settings
  )
  assert.deepEqual(custom.locations, ['India', 'Dubai', 'Remote'])
  assert.equal(custom.minSalaryLpa, 70)
  assert.equal(custom.maxPostedAgeDays, 5)
})
