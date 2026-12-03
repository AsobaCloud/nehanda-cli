#!/usr/bin/env node
/**
 * #59 — Grounded diagnosis validation, autonomous correction, consistent response
 * contract (including reasoning models), and task isolation (AC-4, AC-7, AC-8, AC-9).
 *
 * TDD: Must fail (RED) before production implementation, pass (GREEN) after.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
if (process.env.NEHANDA_TEST_TRANSPORT === 'fetch') await import('../fixtures/anthropicFetchShim.mjs')
const { openStore, closeStore } = await import('../../lib/store.mjs')
const { runUserTurn, diagnoseGate } = await import('../../lib/orchestrate.mjs')
const { getPhase, setPhase, canTransition } = await import('../../lib/workflow.mjs')
const { appendEntry, makeToolResultPayload, makeAssistantPayload } = await import('../../lib/transcript.mjs')
const { setLayaPredictOverride, clearLayaPredictOverride } = await import('../../lib/laya.mjs')
const {
  startMockLlmServer,
  makeOpenAiTextChunks,
  makeOpenAiToolCallChunks,
  makeAnthropicTextEvents,
  makeAnthropicToolCallEvents,
} = await import('../fixtures/mockLlmServer.mjs')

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

function makeOpenAiReasoningTextChunks(reasoning, content) {
  return [
    `data: ${JSON.stringify({ id: 'r1', model: 'nemotron', choices: [{ delta: { reasoning_content: reasoning }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'r1', model: 'nemotron', choices: [{ delta: { content }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'r1', model: 'nemotron', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 20 } })}\n\n`,
    'data: [DONE]\n\n',
  ].join('')
}

setLayaPredictOverride(async (stateText) => {
  const s = String(stateText || '')
  const isSufficiency = s.startsWith('Exploration Sufficiency Assessment')
  const isDiagnosisCausal = s.startsWith('Diagnosis Claim:') && s.includes('if (value > 100) return true')
  const pass = isSufficiency || isDiagnosisCausal
  return {
    answers: {
      task_status: { choice: 'investigating', confidence: 0.9 },
      escalation_risk: { noul: 0.1 },
      episodic: { noul: 0.6 }, semantic: { noul: 0.7 }, procedural: { noul: 0.4 }, preference: { noul: 0.1 },
      need_semantic: { noul: 0.8 }, need_temporal: { noul: 0.3 }, need_causal: { noul: 0.3 }, need_entity: { noul: 0.5 },
      multi_hop: { noul: 0.2 }, recency_important: { noul: 0.7 },
      sufficient: { noul: pass ? 0.92 : 0.05 },
      further_utility: { noul: pass ? 0.1 : 0.95 },
      missing_required: { noul: pass ? 0.05 : 0.95 },
      contradiction: { noul: 0.02 },
      relevance: { noul: 0.9 }, relation_useful: { noul: 0.7 }, novelty: { noul: 0.4 },
      supports_evidence: { noul: isDiagnosisCausal ? 0.9 : 0.1 },
      semantic_related: { noul: 0.7 },
      causal_influence: { noul: isDiagnosisCausal ? 0.9 : 0.1 },
      same_episode: { noul: 0.6 }, entity_equivalent: { noul: 0.8 },
    },
  }
})
process.on('exit', clearLayaPredictOverride)

await test('AC-4: Rejects unrelated non-causal citation >= 8 chars and stale citations', async () => {
  const { dir, dbPath } = tmpDb('ac4-neg-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  const sourceCode = `export function checkBoundary(value) {
  if (value > 100) return true
  return false
}

export function unrelatedHelper() {
  return 'unrelated-helper-string'
}`
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), sourceCode)

  const db = openStore(dbPath)
  const cid = 'ac4-neg-conv'
  const sid = 'ac4-neg-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'diagnose')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  try {
    appendEntry(db, sid, 'assistant', makeAssistantPayload([{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'src/boundary.mjs' } }]))
    appendEntry(db, sid, 'tool_result', makeToolResultPayload('r1', sourceCode, false))

    const unrelated = `## Observed Behavior
checkBoundary rejects 100.
## Expected Behavior
checkBoundary admits 100.
## Root Cause
checkBoundary uses > 100 instead of >= 100.
## Evidence
- return 'unrelated-helper-string'`

    assert.equal(await diagnoseGate(db, { sessionId: sid, conversationId: cid, cwd }, { println: () => {} }, unrelated), false,
      'Must reject diagnosis citing only unrelated non-causal line >= 8 chars')
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-7 (OpenAI-compat): Autonomous retry recovers from empty/malformed diagnosis without operator intervention', async () => {
  const { dir, dbPath } = tmpDb('ac7-oai-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), `export function checkBoundary(value) {\n  if (value > 100) return true\n  return false\n}\n`)

  const db = openStore(dbPath)
  const cid = 'ac7-oai-conv'
  const sid = 'ac7-oai-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  // Explore
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/boundary.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  // Summary response for 1 file read
  mock.queueResponse(makeOpenAiTextChunks('Summary of src/boundary.mjs'))
  // Diagnose attempt 1: malformed / missing sections
  mock.queueResponse(makeOpenAiTextChunks('I think value > 100 is wrong.'))
  // Diagnose attempt 2 (autonomous retry): valid diagnosis
  mock.queueResponse(makeOpenAiTextChunks(`## Observed Behavior
checkBoundary rejects 100.
## Expected Behavior
checkBoundary should admit 100.
## Root Cause
if (value > 100) uses > instead of >= 100.
## Evidence
- if (value > 100) return true`))
  // create_issue reply so loop can stop cleanly at create_issue
  mock.queueResponse(makeOpenAiTextChunks('incomplete issue'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs', io)

    const diagReqs = mock.requests.filter(r => /\/chat\/completions/.test(r.url) && JSON.stringify(r.body?.messages || []).includes('DIAGNOSE:'))
    assert.ok(diagReqs.length >= 2, `Must autonomously dispatch retry after malformed diagnosis; got ${diagReqs.length} diagnose requests`)
    assert.equal(getPhase(db, cid), 'create_issue', 'OpenAI-compat loop must autonomously retry diagnosis and advance to create_issue')
    const diagEvent = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'diagnosis_recorded'`).get(cid)
    assert.ok(diagEvent, 'Recovered diagnosis must be recorded')

    // Verify retry request included actionable feedback and retained task/evidence
    const retryReqBody = JSON.stringify(diagReqs[diagReqs.length - 1]?.body || {})
    assert.ok(/observed behavior|expected behavior|root cause|evidence/i.test(retryReqBody), 'Autonomous retry must send actionable validation feedback')
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-7 (Anthropic): Autonomous retry recovers from invalid diagnosis without breaking loop', async () => {
  const { dir, dbPath } = tmpDb('ac7-anth-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), `export function checkBoundary(value) {\n  if (value > 100) return true\n  return false\n}\n`)

  const db = openStore(dbPath)
  const cid = 'ac7-anth-conv'
  const sid = 'ac7-anth-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  mock.queueResponse(makeAnthropicToolCallEvents('Read', { file_path: 'src/boundary.mjs' }))
  mock.queueResponse(makeAnthropicTextEvents('Exploration complete.'))
  mock.queueResponse(makeAnthropicTextEvents('Summary of src/boundary.mjs'))
  mock.queueResponse(makeAnthropicTextEvents('')) // empty attempt 1
  mock.queueResponse(makeAnthropicTextEvents(`## Observed Behavior
checkBoundary rejects 100.
## Expected Behavior
checkBoundary should admit 100.
## Root Cause
if (value > 100) uses > instead of >= 100.
## Evidence
- if (value > 100) return true`))
  mock.queueResponse(makeAnthropicTextEvents('incomplete issue'))

  const prevBase = process.env.ANTHROPIC_BASE_URL
  const prevKey = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_BASE_URL = mock.origin
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test'

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath, bareMode: true,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'anthropic', custom_model_name: 'claude-3-7-sonnet',
    } },
  }
  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs', io)
    const diagReqs = mock.requests.filter(r => /\/messages/.test(r.url) && JSON.stringify(r.body?.messages || []).includes('DIAGNOSE:'))
    assert.ok(diagReqs.length >= 2, `Anthropic loop must autonomously retry malformed/empty diagnosis; got ${diagReqs.length} diagnose requests`)
    assert.equal(getPhase(db, cid), 'create_issue', 'Anthropic loop must autonomously retry diagnosis and advance to create_issue')
  } finally {
    if (prevBase === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = prevBase
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-8: Reasoning-capable provider responses handled without forcing think:false', async () => {
  const { dir, dbPath } = tmpDb('ac8-think-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), `export function checkBoundary(value) {\n  if (value > 100) return true\n  return false\n}\n`)

  const db = openStore(dbPath)
  const cid = 'ac8-think-conv'
  const sid = 'ac8-think-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/boundary.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('Summary of src/boundary.mjs'))
  mock.queueResponse(makeOpenAiReasoningTextChunks(
    'Internal chain of thought checking boundary condition...',
    `## Observed Behavior
checkBoundary rejects 100.
## Expected Behavior
checkBoundary admits 100.
## Root Cause
if (value > 100) uses > instead of >= 100.
## Evidence
- if (value > 100) return true`
  ))
  mock.queueResponse(makeOpenAiTextChunks('incomplete issue'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'nvidia/nemotron-3-ultra', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs', io)

    const chatReqs = mock.requests.filter(r => /\/chat\/completions/.test(r.url))
    const diagReq = chatReqs.find(r => JSON.stringify(r.body?.messages || []).includes('EXPLORATION EVIDENCE'))
    assert.ok(diagReq, 'Must have dispatched diagnose request')
    assert.notEqual(diagReq.body?.think, false, 'Must NOT force think:false in diagnose requests by default')
    assert.equal(getPhase(db, cid), 'create_issue', 'Reasoning-capable diagnosis response must be accepted')
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-9: Task isolation - prior task completion events cannot authorize a new task in the same conversation', async () => {
  const { dir, dbPath } = tmpDb('ac9-iso-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), `export function checkBoundary(v) { return v > 100 }\n`)
  fs.writeFileSync(path.join(cwd, 'src/other.mjs'), `export function otherTask(x) { return x - 1 }\n`)

  const db = openStore(dbPath)
  const cid = 'ac9-iso-conv'
  const sid = 'ac9-iso-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  try {
    // Task 1 artifacts and events in same conversation
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'exploration_complete', ?)`).run(
      cid, JSON.stringify({ sufficient: true, files: ['src/boundary.mjs'], task: 'Task 1' })
    )
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'diagnosis_recorded', ?)`).run(
      cid, JSON.stringify({ diagnosis: 'Task 1 diagnosis', references: ['return v > 100'], status: 'confirmed' })
    )
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'phase', 'explore')`).run(cid)
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'phase', 'diagnose')`).run(cid)
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'phase', 'create_issue')`).run(cid)

    // Task 2 re-enters explore cleanly
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'phase', 'explore')`).run(cid)
    db.prepare(`UPDATE conversations SET phase = 'explore' WHERE id = ?`).run(cid)

    assert.equal(
      canTransition(db, cid, 'diagnose'),
      false,
      'Task 2 in explore must NOT be authorized by Task 1 exploration_complete event'
    )

    // Force into diagnose for Task 2 without Task 2 diagnosis
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'phase', 'diagnose')`).run(cid)
    db.prepare(`UPDATE conversations SET phase = 'diagnose' WHERE id = ?`).run(cid)

    assert.equal(
      canTransition(db, cid, 'create_issue'),
      false,
      'Task 2 in diagnose must NOT be authorized by Task 1 diagnosis_recorded event'
    )
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-7 (Amendment 3): Progressive diagnosis recovery exceeds 3 attempts without fixed ceiling; stagnation stops recoverably', async () => {
  const { dir, dbPath } = tmpDb('ac7-progress-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), `export function checkBoundary(value) {\n  if (value > 100) return true\n  return false\n}\n`)

  // Part A: 4 progressive attempts succeed (no arbitrary maxRetries=3 ceiling)
  const db = openStore(dbPath)
  const cid = 'ac7-prog-conv'
  const sid = 'ac7-prog-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/boundary.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('Summary'))
  // Attempt 1: empty
  mock.queueResponse(makeOpenAiTextChunks(''))
  // Attempt 2: has Observed Behavior only (progress!)
  mock.queueResponse(makeOpenAiTextChunks('## Observed Behavior\ncheckBoundary rejects 100.'))
  // Attempt 3: adds Expected + Root Cause, missing Evidence (progress!)
  mock.queueResponse(makeOpenAiTextChunks('## Observed Behavior\ncheckBoundary rejects 100.\n## Expected Behavior\nAdmit 100.\n## Root Cause\nUses > 100 instead of >= 100.'))
  // Attempt 4: adds valid Evidence -> accepted!
  mock.queueResponse(makeOpenAiTextChunks(`## Observed Behavior
checkBoundary rejects 100.
## Expected Behavior
checkBoundary admits 100.
## Root Cause
if (value > 100) uses > instead of >= 100.
## Evidence
- if (value > 100) return true`))
  mock.queueResponse(makeOpenAiTextChunks('incomplete issue'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs', io)
    assert.equal(getPhase(db, cid), 'create_issue', 'Progressive diagnosis recovery across 4 attempts must succeed without fixed 3-retry ceiling')
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // Part B: Repeated identical no-progress failures halt as stagnant in diagnose
  const { dir: dir2, dbPath: dbPath2 } = tmpDb('ac7-stag-')
  const cwd2 = path.join(dir2, 'project')
  fs.mkdirSync(path.join(cwd2, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd2, 'src/boundary.mjs'), `export function checkBoundary(value) {\n  if (value > 100) return true\n  return false\n}\n`)
  const db2 = openStore(dbPath2)
  const cid2 = 'ac7-stag-conv', sid2 = 'ac7-stag-sess'
  db2.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid2, cwd2)
  db2.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid2, cid2)
  const mock2 = await startMockLlmServer()
  mock2.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/boundary.mjs' }))
  mock2.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock2.queueResponse(makeOpenAiTextChunks('Summary'))
  for (let i = 0; i < 6; i++) {
    mock2.queueResponse(makeOpenAiTextChunks('Not a valid diagnosis format.'))
  }
  const printed2 = []
  const rt2 = {
    sessionId: sid2, conversationId: cid2, cwd: cwd2, runtimeDbPath: dbPath2,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock2.baseUrl, api_key: 'test',
    } },
  }
  try {
    await runUserTurn(db2, rt2, 'Fix checkBoundary in src/boundary.mjs', { println: m => printed2.push(String(m || '')), write: () => {}, ask: async () => 'y' })
    assert.equal(getPhase(db2, cid2), 'diagnose', 'Stagnant diagnosis must remain recoverably in diagnose')
    const diagReqs = mock2.requests.filter(r => /\/chat\/completions/.test(r.url) && JSON.stringify(r.body?.messages || []).includes('DIAGNOSE:'))
    assert.ok(diagReqs.length >= 2 && diagReqs.length < 6, `Stagnation detection must stop repeated identical failures instead of looping endlessly; got ${diagReqs.length} requests`)
    assert.ok(printed2.some(l => /stagnant|no progress|recoverable/i.test(l)), 'Must report recoverable stagnation status in diagnose')
  } finally {
    await mock2.close()
    closeStore(dbPath2)
    fs.rmSync(dir2, { recursive: true, force: true })
  }
})

await test('AC-7 (Amendment 3): Operator-configured resource limit suspends diagnose without authorizing completion', async () => {
  const { dir, dbPath } = tmpDb('ac7-limit-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), `export function checkBoundary(value) {\n  if (value > 100) return true\n  return false\n}\n`)
  const db = openStore(dbPath)
  const cid = 'ac7-limit-conv', sid = 'ac7-limit-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/boundary.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('Summary'))
  mock.queueResponse(makeOpenAiTextChunks('## Observed Behavior\nOnly observed.'))
  mock.queueResponse(makeOpenAiTextChunks(`## Observed Behavior\ncheckBoundary rejects 100.\n## Expected Behavior\nAdmit 100.\n## Root Cause\nUses > 100.\n## Evidence\n- if (value > 100) return true`))

  const printed = []
  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: {
      permissions: { defaultMode: 'default' },
      resource_limits: { max_diagnose_requests: 1 },
      model_config: { provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test' },
    },
  }
  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs', { println: m => printed.push(String(m || '')), write: () => {}, ask: async () => 'y' })
    assert.equal(getPhase(db, cid), 'diagnose', 'Operator resource limit must suspend in diagnose without authorizing phase completion')
    const diagEvent = db.prepare(`SELECT 1 FROM events WHERE conversation_id = ? AND event_type = 'diagnosis_recorded'`).get(cid)
    assert.equal(diagEvent, undefined, 'Must NOT record diagnosis completion when suspended by resource limit')
    assert.ok(printed.some(l => /limit|budget|suspend|blocked/i.test(l)), 'Must report operator resource limit suspension')
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
