/**
 * #59 — Diagnose phase behavioral test: model must output valid diagnosis format.
 * TDD: This test exercises the diagnose phase with a mocked model that outputs
 * reasoning tokens then the diagnosis format.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { runUserTurn } from '../../lib/orchestrate.mjs'
import { getPhase } from '../../lib/workflow.mjs'
import { startMockLlmServer, makeOpenAiTextChunks, makeOpenAiToolCallChunks } from '../fixtures/mockLlmServer.mjs'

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

await test('DIAG-BEHAVIOR-1: diagnose phase outputs valid format with verbatim evidence', async () => {
  const { dir, dbPath } = tmpDb('diag-behav-1-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(cwd, { recursive: true })
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src/service.mjs'), `export function calculate(x) {
  return x * 2;
}

// Boundary check - should be inclusive per spec
if (x >= 100) return x;
`)

  const db = openStore(dbPath)
  const cid = 'diag-behav-1-conv'
  const sid = 'diag-behav-1-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()

  // Turn 1: Explore - read the file, then complete, then summary
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/service.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('Summary of src/service.mjs'))

  // Turn 2: Diagnose - model outputs reasoning then diagnosis
  // Simulate reasoning tokens followed by diagnosis output
  mock.queueResponse(makeOpenAiTextChunks(`Thinking... The boundary check uses >= 100 which should be inclusive.
  
## Observed Behavior
The boundary check rejects values >= 100 using an exclusive comparison.

## Expected Behavior
The boundary check should admit values equal to 100 (inclusive boundary).

## Root Cause
The condition 'if (x >= 100) return x' uses >= which excludes 100, but the comment says "inclusive per spec".

## Evidence
- // Boundary check - should be inclusive per spec
- if (x >= 100) return x;`))
  mock.queueResponse(makeOpenAiTextChunks('incomplete issue'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: {
      permissions: { defaultMode: 'default' },
      model_config: { provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test' }
    }
  }

  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  // Run autonomous explore -> diagnose -> create_issue turn
  await runUserTurn(db, rt, 'Fix boundary at 100 (#59)', io)

  // Verify diagnosis was recorded
  const diagnosisEvent = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'diagnosis_recorded'`).get(cid)
  assert.ok(diagnosisEvent, 'diagnosis_recorded event should exist')

  const diagnosis = JSON.parse(diagnosisEvent.detail)
  assert.equal(diagnosis.status, 'confirmed', 'Diagnosis should be confirmed')
  assert.ok(diagnosis.diagnosis.includes('## Observed Behavior'), 'Should have Observed Behavior section')
  assert.ok(diagnosis.diagnosis.includes('## Expected Behavior'), 'Should have Expected Behavior section')
  assert.ok(diagnosis.diagnosis.includes('## Root Cause'), 'Should have Root Cause section')
  assert.ok(diagnosis.diagnosis.includes('## Evidence'), 'Should have Evidence section')
  assert.ok(diagnosis.diagnosis.includes('if (x >= 100) return x'), 'Evidence should contain verbatim line from file')

  // Verify phase advanced to create_issue
  assert.equal(getPhase(db, cid), 'create_issue', 'Should advance to create_issue after valid diagnosis')

  mock.close()
  closeStore(dbPath)
  fs.rmSync(dir, { recursive: true, force: true })
})

await test('DIAG-BEHAVIOR-2: diagnose phase rejects incomplete diagnosis', async () => {
  const { dir, dbPath } = tmpDb('diag-behav-2-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src/service.mjs'), `export function calculate(x) {\n  if (x > 100) return x\n  return 0\n}\n`)

  const db = openStore(dbPath)
  const cid = 'diag-behav-2-conv'
  const sid = 'diag-behav-2-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()

  // Turn 1: Explore with real file read
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/service.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('Summary of src/service.mjs'))

  // Turn 2: Diagnose - model outputs incomplete diagnosis repeatedly (stagnates in diagnose)
  mock.queueResponse(makeOpenAiTextChunks(`This is not a proper diagnosis. I think the issue is somewhere.`))
  mock.queueResponse(makeOpenAiTextChunks(`This is not a proper diagnosis. I think the issue is somewhere.`))
  mock.queueResponse(makeOpenAiTextChunks(`This is not a proper diagnosis. I think the issue is somewhere.`))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: {
      permissions: { defaultMode: 'default' },
      model_config: { provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test' }
    }
  }

  const io = { println: (msg) => console.log(msg), write: () => {}, ask: async () => 'y' }

  await runUserTurn(db, rt, 'Fix something', io)

  // Should remain in diagnose phase
  assert.equal(getPhase(db, cid), 'diagnose', 'Should remain in diagnose phase with incomplete diagnosis')

  const diagnosisEvent = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'diagnosis_recorded'`).get(cid)
  assert.equal(diagnosisEvent, undefined, 'No diagnosis should be recorded')

  mock.close()
  closeStore(dbPath)
  fs.rmSync(dir, { recursive: true, force: true })
})

await test('DIAG-BEHAVIOR-3: diagnose phase rejects diagnosis with evidence not in file content', async () => {
  const { dir, dbPath } = tmpDb('diag-behav-3-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(cwd, { recursive: true })
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src/config.mjs'), `export const LIMIT = 50`)

  const db = openStore(dbPath)
  const cid = 'diag-behav-3-conv'
  const sid = 'diag-behav-3-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()

  // Turn 1: Explore
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/config.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('Summary of src/config.mjs'))

  // Turn 2: Diagnose - model cites evidence not in file
  mock.queueResponse(makeOpenAiTextChunks(`## Observed Behavior
Limit is 50
## Expected Behavior
Limit should be 100
## Root Cause
Wrong constant value
## Evidence
- export const LIMIT = 100`))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: {
      permissions: { defaultMode: 'default' },
      model_config: { provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test' }
    }
  }

  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  await runUserTurn(db, rt, 'Fix limit', io)

  // Should remain in diagnose phase
  assert.equal(getPhase(db, cid), 'diagnose', 'Should remain in diagnose phase with hallucinated evidence')

  const diagnosisEvent = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'diagnosis_recorded'`).get(cid)
  assert.equal(diagnosisEvent, undefined, 'No diagnosis should be recorded')

  mock.close()
  closeStore(dbPath)
  fs.rmSync(dir, { recursive: true, force: true })
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1