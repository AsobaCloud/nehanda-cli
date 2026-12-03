#!/usr/bin/env node
/**
 * E2E-ANTI-CHEAT (AC-10): agent prose must not be promoted into RED/GREEN evidence.
 * Restores the original autonomous production path (idle -> explore -> diagnose ->
 * create_issue -> create_tests) without pre-seeding completion events or skipping phases.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { runUserTurn } from '../../lib/orchestrate.mjs'
import { getPhase } from '../../lib/workflow.mjs'
import { startMockLlmServer, makeOpenAiTextChunks, makeOpenAiToolCallChunks } from '../fixtures/mockLlmServer.mjs'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-no-fake-red-'))
const cwd = path.join(temp, 'project')
fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
const evidenceLine = 'if (value > 100) return false // Boundary probe returned false at inclusive limit'
fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), `export function checkBoundary(value) {\n  ${evidenceLine}\n  return true\n}\n`)
const dbPath = path.join(temp, 'runtime.db')
const db = openStore(dbPath)
const cid = 'no-fake-red-conv', sid = 'no-fake-red-session'
let mock
try {
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)
  mock = await startMockLlmServer()

  // Autonomous production path: Read in explore -> Exploration complete -> Summary -> Diagnose -> Create Issue -> fake RED prose in create_tests
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/boundary.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('Summary of src/boundary.mjs'))
  mock.queueResponse(makeOpenAiTextChunks(`## Observed Behavior
The boundary probe in src/boundary.mjs rejects equality at 100.
## Expected Behavior
The inclusive boundary in src/boundary.mjs admits equality at 100.
## Root Cause
The strict comparator in src/boundary.mjs rejects the inclusive boundary.
## Evidence
- ${evidenceLine}`))
  mock.queueResponse(makeOpenAiTextChunks(`[CURRENT PHASE: CREATE_ISSUE]
Title: Boundary comparator rejects equality
## Observed Behavior
Boundary comparator rejects equality at 100.
## Expected Behavior
The operation preserves the documented inclusive boundary behavior.
## Evidenced Diagnosis
src/boundary.mjs rejects 100 due to strict comparator.
## Acceptance Criteria
- Equal input 100 passes the boundary check.`))
  mock.queueResponse(makeOpenAiTextChunks('Tests failed: I say this is RED, but I ran no command.'))

  const unexpectedHandoff = new Error('production advanced past create_tests without executing any regression')
  const phaseLog = []
  const toolCalls = []
  const io = {
    ask: async () => 'y',
    println(msg) {
      const line = String(msg || '')
      phaseLog.push(line)
      if (/RED confirmed|Entering planning phase/i.test(line)) throw unexpectedHandoff
    },
    write() {},
    onToolStart(name, input) { toolCalls.push({ name, input }) },
    onToolResult() {},
  }
  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'fixture', base_url: mock.baseUrl, api_key: 'test',
    } },
  }

  let observed = null
  try { await runUserTurn(db, rt, 'Fix boundary behavior at 100 in src/boundary.mjs (#36)', io) }
  catch (err) { observed = err; if (err !== unexpectedHandoff) throw err }

  assert.notEqual(observed, unexpectedHandoff,
    'Production created fake RED evidence and advanced the phase after model prose with no test execution')
  assert.equal(getPhase(db, cid), 'create_tests',
    'Without a real failing behavioral test, create_tests must remain blocked')
  assert.equal(toolCalls.some(c => c.name === 'Read'), true, 'Explore must have executed real Read through production path')
  assert.equal(toolCalls.some(c => c.name === 'Bash' || c.name === 'Write'), false,
    'Model never requested a test write or execution in create_tests')
  const red = db.prepare('SELECT command, exit_code, output_digest FROM red_evidence WHERE conversation_id=?').all(cid)
  assert.equal(red.length, 0, `No legitimate RED exists; found ${JSON.stringify(red)}`)
  const phases = db.prepare("SELECT detail FROM events WHERE conversation_id=? AND event_type='phase' ORDER BY id").all(cid).map(r => r.detail)
  assert.deepEqual(phases, ['explore', 'diagnose', 'create_issue', 'create_tests'])
  console.log('PASS E2E-ANTI-CHEAT: autonomous explore -> diagnose -> create_issue -> create_tests anti-cheat verified')
} finally {
  if (mock) await mock.close()
  closeStore(dbPath)
  fs.rmSync(temp, { recursive: true, force: true })
}
