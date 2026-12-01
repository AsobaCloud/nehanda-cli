/**
 * #59 — Diagnose gate grounded validation & heading/reasoning acceptance (AC-4, AC-8).
 * TDD: Must fail (RED) before production changes, pass (GREEN) after.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { appendEntry, makeToolResultPayload, makeAssistantPayload } from '../../lib/transcript.mjs'
import { diagnoseGate, buildDiagnoseUserMessage } from '../../lib/orchestrate.mjs'
import { setLayaPredictOverride, clearLayaPredictOverride } from '../../lib/laya.mjs'

let passed = 0
let failed = 0

async function test(label, fn) {
  process.stdout.write(`\n${label}: `)
  try {
    await fn()
    passed += 1
    console.log('PASS')
  } catch (err) {
    failed += 1
    process.exitCode = 1
    console.error('FAIL')
    console.error(err?.stack || err?.message || err)
  }
}

function tmpDb(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return { dir, dbPath: path.join(dir, 'phase.db') }
}

await test('DIAG-GATE-1 (AC-4): gate accepts valid diagnosis citing evidence beyond 3,000 chars', async () => {
  const { dir, dbPath } = tmpDb('diag-gate-1-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })

  const longContent = '// pad\n'.repeat(700) + '\nexport const LATE_CAUSAL_LINE = "value > 100";\n' + '// tail\n'.repeat(200)
  fs.writeFileSync(path.join(cwd, 'src/large.mjs'), longContent)

  const db = openStore(dbPath)
  const cid = 'diag-gate-1-conv'
  const sid = 'diag-gate-1-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'diagnose')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  try {
    appendEntry(db, sid, 'assistant', makeAssistantPayload([{
      type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'src/large.mjs' }
    }]))
    appendEntry(db, sid, 'tool_result', makeToolResultPayload('tool-1', longContent, false))

    const userMessage = buildDiagnoseUserMessage([{ path: 'src/large.mjs', content: longContent }], 'Fix LATE_CAUSAL_LINE')
    assert.ok(userMessage.includes('LATE_CAUSAL_LINE'), 'Dispatched diagnose message must include line beyond 3,000 chars')

    const diagnosis = `## Observed Behavior
LATE_CAUSAL_LINE rejects 100.
## Expected Behavior
LATE_CAUSAL_LINE should admit >= 100.
## Root Cause
src/large.mjs uses > 100 instead of >= 100 in LATE_CAUSAL_LINE.
## Evidence
- export const LATE_CAUSAL_LINE = "value > 100";`

    const io = { println: () => {} }
    const rt = { sessionId: sid, conversationId: cid, cwd }
    const result = await diagnoseGate(db, rt, io, diagnosis)

    assert.equal(result, true, 'Gate must accept valid diagnosis citing evidence beyond 3,000 chars')
    const diagEvent = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'diagnosis_recorded'`).get(cid)
    assert.ok(diagEvent, 'Diagnosis event must be recorded')
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('DIAG-GATE-2 (AC-4): gate rejects synthetic truncation markers and unrelated non-causal lines >= 8 chars', async () => {
  const { dir, dbPath } = tmpDb('diag-gate-2-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })

  const sourceCode = `export function checkBoundary(value) {
  if (value > 100) return true
  return false
}

export function unrelatedHelper() {
  return 'unrelated-helper-value'
}`
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), sourceCode)

  const db = openStore(dbPath)
  const cid = 'diag-gate-2-conv'
  const sid = 'diag-gate-2-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'diagnose')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  try {
    appendEntry(db, sid, 'assistant', makeAssistantPayload([{
      type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'src/boundary.mjs' }
    }]))
    appendEntry(db, sid, 'tool_result', makeToolResultPayload('tool-1', sourceCode, false))

    const rt = { sessionId: sid, conversationId: cid, cwd }
    const io = { println: () => {} }

    const nonCausalDiagnosis = `## Observed Behavior
checkBoundary rejects 100.
## Expected Behavior
checkBoundary should admit 100.
## Root Cause
checkBoundary uses > 100 instead of >= 100.
## Evidence
- return 'unrelated-helper-value'`

    assert.equal(
      await diagnoseGate(db, rt, io, nonCausalDiagnosis),
      false,
      'Gate must reject diagnosis whose only citation is an unrelated non-causal line'
    )

    const markerDiagnosis = `## Observed Behavior
File was truncated.
## Expected Behavior
Full file read.
## Root Cause
The file was truncated in the prompt.
## Evidence
- ... [truncated]`

    assert.equal(
      await diagnoseGate(db, rt, io, markerDiagnosis),
      false,
      'Gate must reject synthetic truncation marker as evidence'
    )
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('DIAG-GATE-3 (AC-8): parser accepts semantic equivalent headings and strips reasoning traces', async () => {
  const { dir, dbPath } = tmpDb('diag-gate-3-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  const sourceCode = `export function checkBoundary(value) {
  if (value > 100) return true
  return false
}`
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), sourceCode)

  const db = openStore(dbPath)
  const cid = 'diag-gate-3-conv'
  const sid = 'diag-gate-3-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'diagnose')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  try {
    appendEntry(db, sid, 'assistant', makeAssistantPayload([{
      type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'src/boundary.mjs' }
    }]))
    appendEntry(db, sid, 'tool_result', makeToolResultPayload('tool-1', sourceCode, false))

    const rt = { sessionId: sid, conversationId: cid, cwd }
    const io = { println: () => {} }

    const variantDiagnosis = `<think>Let me analyze checkBoundary carefully.</think>
### Observed Behavior
checkBoundary rejects 100.
### Expected Behavior
checkBoundary should admit 100.
### Root Cause
if (value > 100) uses > instead of >=.
## Evidence (verbatim lines from the file content provided above)
- \`if (value > 100) return true\``

    const ok = await diagnoseGate(db, rt, io, variantDiagnosis)
    assert.equal(ok, true, 'Gate must accept semantic equivalent headings (### / parenthetical Evidence) and backticked verbatim line')

    const row = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'diagnosis_recorded'`).get(cid)
    assert.ok(row, 'diagnosis_recorded must be stored')
    const detail = JSON.parse(row.detail)
    assert.ok(!detail.diagnosis.includes('<think>'), 'Reasoning trace must not be persisted as diagnosis content')
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('DIAG-GATE-4 (Amendment 2): causal grounding uses Laya/semantic assessment rather than lexical overlap', async () => {
  const { dir, dbPath } = tmpDb('diag-gate-4-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })

  // Non-causal helper intentionally shares lexical tokens ("checkBoundary", "value", "100")!
  const sourceCode = `export function checkBoundary(value) {
  if (value > 100) return true
  return false
}

export function formatBoundaryLabel() {
  return 'checkBoundary value 100 helper'
}`
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), sourceCode)

  const db = openStore(dbPath)
  const cid = 'diag-gate-4-conv'
  const sid = 'diag-gate-4-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'diagnose')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  setLayaPredictOverride(async (stateText) => {
    const s = String(stateText || '')
    const citesDefect = s.includes('if (value > 100) return true')
    return {
      answers: {
        sufficient: { noul: citesDefect ? 0.92 : 0.15 },
        missing_required: { noul: citesDefect ? 0.05 : 0.85 },
        further_utility: { noul: citesDefect ? 0.1 : 0.8 },
        contradiction: { noul: 0.02 },
        causal_influence: { noul: citesDefect ? 0.9 : 0.1 },
        supports_evidence: { noul: citesDefect ? 0.9 : 0.1 },
        semantic_related: { noul: citesDefect ? 0.9 : 0.4 },
        same_episode: { noul: 0.8 },
        entity_equivalent: { noul: citesDefect ? 0.9 : 0.2 },
      },
    }
  })

  try {
    appendEntry(db, sid, 'assistant', makeAssistantPayload([{
      type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'src/boundary.mjs' }
    }]))
    appendEntry(db, sid, 'tool_result', makeToolResultPayload('tool-1', sourceCode, false))

    const rt = { sessionId: sid, conversationId: cid, cwd }
    const io = { println: () => {} }

    const lexicalOverlapOnly = `## Observed Behavior
checkBoundary rejects value 100.
## Expected Behavior
checkBoundary should admit value 100.
## Root Cause
checkBoundary uses > 100 instead of >= 100.
## Evidence
- return 'checkBoundary value 100 helper'`

    assert.equal(
      await diagnoseGate(db, rt, io, lexicalOverlapOnly),
      false,
      'Must reject non-causal citation even when it shares lexical tokens (checkBoundary, value, 100)'
    )
  } finally {
    clearLayaPredictOverride()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
