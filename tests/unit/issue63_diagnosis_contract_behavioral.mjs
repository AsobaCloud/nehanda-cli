// #63: executable contract regressions against the production diagnosis helpers.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildDiagnoseUserMessage } from '../../lib/orchestrate.mjs'
import { validateDiagnosisReport } from '../../lib/sdlc-evidence.mjs'
import { setLayaPredictOverride, clearLayaPredictOverride } from '../../lib/laya.mjs'

const task = 'Make checkBoundary admit the value 100.'
const artifact = { kind: 'read', path: 'src/boundary.mjs', range: 'full', content: 'export function checkBoundary(value) { return value > 100 }', summary: 'The threshold is exclusive, but the task requires an inclusive boundary.' }
const report = (evidence, cause = 'checkBoundary uses a strict greater-than comparison instead of an inclusive comparison.') => `## Observed Behavior\ncheckBoundary rejects 100.\n## Expected Behavior\ncheckBoundary should admit 100.\n## Root Cause\n${cause}\n## Evidence\n${evidence}`
const validate = (text) => validateDiagnosisReport(null, {}, text, [artifact], { dispatched: [artifact] })

test('D3: Given a task-relative artifact summary, synthesis receives the summary and the original task', () => {
  const message = buildDiagnoseUserMessage([artifact], task)
  assert.ok(message.includes(task))
  assert.ok(message.includes(artifact.summary), 'Synthesis omitted the task-relative summary')
})

test('D2/D3: Given 23 summarized artifacts, a legacy character budget does not discard any findings', () => {
  const artifacts = Array.from({length:23}, (_, i) => ({kind:'read',path:`docs/source-${i}.md`,content: 'background\n'.repeat(1600) + `\nUnique causal finding ${i}: dependency ${i} must be corrected.`,summary:`Unique causal finding ${i}: dependency ${i} must be corrected.`}))
  const message = buildDiagnoseUserMessage(artifacts, task, {maxEvidenceChars:12000})
  const missing = artifacts.filter(a => !message.includes(a.summary)).map(a=>a.path)
  assert.deepEqual(missing, [], 'Every collected finding must reach synthesis; no arbitrary whole-artifact exclusion')
})

test('D5: Natural prose source attribution is accepted without bullet or verbatim quotation syntax', async () => {
  const result = await validate(report('The strict comparison in src/boundary.mjs explains why 100 is rejected.'))
  assert.equal(result.ok, true, result.reason)
})

test('D5: A natural quoted attribution is accepted without a dispatch-manifest substring gate', async () => {
  const result = await validate(report('- From `src/boundary.mjs`: "return value > 100".'))
  assert.equal(result.ok, true, result.reason)
})

test('D5: A valid root cause containing the word unknown is not rejected by a vocabulary blacklist', async () => {
  const result = await validate(report('- return value > 100', 'Although the caller is unknown, checkBoundary uses a strict comparison, rejecting exactly 100.'))
  assert.equal(result.ok, true, result.reason)
})

test('D5: A complete grounded report is accepted independently of Laya numerical scores', async () => {
  let calls = 0
  setLayaPredictOverride(async () => { calls++; return { answers: { causal_influence: { noul: 0.01 }, supports_evidence: { noul: 0.01 }, sufficient: { noul: 0.01 }, contradiction: { noul: 0.01 } } } })
  try {
    const result = await validate(report('- return value > 100'))
    assert.equal(result.ok, true, result.reason)
    assert.equal(calls, 0, 'Diagnosis acceptance must not call the Laya evaluator')
  } finally { clearLayaPredictOverride() }
})

test('D4/D5: An empty Evidence section remains incomplete', async () => {
  const result = await validate(report(''))
  assert.equal(result.ok, false)
  assert.ok(result.missing.includes('Evidence'))
})
