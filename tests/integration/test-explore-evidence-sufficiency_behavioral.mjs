#!/usr/bin/env node
/**
 * #59 — Exploration evidence sufficiency, >20 productive requests, stagnation,
 * interruption/resume, and JEV parity (AC-E1, AC-E2, AC-E3, AC-E4, AC-E5, AC-9).
 *
 * TDD: Must fail (RED) before production implementation, pass (GREEN) after.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
if (process.env.NEHANDA_TEST_TRANSPORT === 'fetch') await import('../fixtures/anthropicFetchShim.mjs')
const { openStore, closeStore } = await import('../../lib/store.mjs')
const { runUserTurn } = await import('../../lib/orchestrate.mjs')
const { getPhase, canTransition } = await import('../../lib/workflow.mjs')
const { ingestObservation } = await import('../../lib/jev_write.mjs')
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

function layaAnswers(sufficient = 0.05) {
  return {
    answers: {
      task_status: { choice: 'investigating', confidence: 0.9 },
      escalation_risk: { noul: 0.1 },
      episodic: { noul: 0.6 }, semantic: { noul: 0.7 }, procedural: { noul: 0.4 }, preference: { noul: 0.1 },
      need_semantic: { noul: 0.8 }, need_temporal: { noul: 0.3 }, need_causal: { noul: 0.3 }, need_entity: { noul: 0.5 },
      multi_hop: { noul: 0.2 }, recency_important: { noul: 0.7 },
      sufficient: { noul: sufficient },
      further_utility: { noul: 1 - sufficient },
      missing_required: { noul: 1 - sufficient },
      contradiction: { noul: 0.02 },
      relevance: { noul: 0.9 }, relation_useful: { noul: 0.7 }, novelty: { noul: 0.4 }, supports_evidence: { noul: 0.8 },
      semantic_related: { noul: 0.7 }, causal_influence: { noul: 0.3 }, same_episode: { noul: 0.6 }, entity_equivalent: { noul: 0.8 },
    },
  }
}

function createTestRepo(cwd) {
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'docs/unrelated.md'), '# Unrelated Notes\nNothing about boundary checks.\n')
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), `export function checkBoundary(value) {
  // BUG: Should be >= 100 for inclusive boundary
  if (value > 100) return true
  return false
}
`)
  fs.writeFileSync(path.join(cwd, 'src/processor.mjs'), `import { checkBoundary } from './boundary.mjs'

export function processValue(value) {
  return checkBoundary(value) ? 'accepted' : 'rejected'
}
`)
}

setLayaPredictOverride(async (stateText) => {
  const s = String(stateText || '')
  if (s.startsWith('Exploration Sufficiency Assessment')) return layaAnswers(0.92)
  return layaAnswers(0.05)
})
process.on('exit', clearLayaPredictOverride)

await test('AC-E1: Gate rejects explore completion declaration when no files were read', async () => {
  const { dir, dbPath } = tmpDb('e1-no-files-')
  const cwd = path.join(dir, 'project')
  createTestRepo(cwd)

  const db = openStore(dbPath)
  const cid = 'e1-no-files-conv'
  const sid = 'e1-no-files-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  // Model falsely declares exploration complete with zero reads
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))

  const printed = []
  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  const io = { println: (m) => printed.push(String(m || '')), write: () => {}, ask: async () => 'y' }

  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs so 100 is admitted', io)

    assert.equal(getPhase(db, cid), 'explore', 'Gate must reject advancement and remain in explore with absent evidence')
    const completeEvent = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'exploration_complete'`).get(cid)
    assert.equal(completeEvent, undefined, 'Must NOT record exploration_complete without sufficient evidence')
    assert.ok(
      printed.some(line => /unmet|insufficient|missing|evidence/i.test(line)),
      `Must record/report specific unmet evidence requirement, got: ${JSON.stringify(printed)}`
    )
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-E1 (Amendment 1): Filename/symbol match alone cannot establish sufficiency when Laya assesses missing required evidence', async () => {
  const { dir, dbPath } = tmpDb('e1-laya-suff-')
  const cwd = path.join(dir, 'project')
  createTestRepo(cwd)

  const db = openStore(dbPath)
  const cid = 'e1-laya-conv'
  const sid = 'e1-laya-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  // Laya says evidence is NOT sufficient on the first read even though filename matches task,
  // then says sufficient once both src/boundary.mjs and src/processor.mjs are in state.
  setLayaPredictOverride(async (stateText) => {
    const hasBoth = String(stateText || '').includes('processor.mjs') && String(stateText || '').includes('boundary.mjs')
    return layaAnswers(hasBoth ? 0.92 : 0.15)
  })

  const mock = await startMockLlmServer()
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/boundary.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/processor.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('incomplete'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs and processValue in src/processor.mjs', io)
    const reqs = mock.requests.filter(r => /\/chat\/completions/.test(r.url))
    assert.ok(reqs.length >= 4, `Laya insufficient assessment must block premature completion after boundary.mjs alone; got ${reqs.length} requests`)
    assert.equal(getPhase(db, cid), 'diagnose', 'Should advance once Laya/JEV assesses sufficiency')
  } finally {
    setLayaPredictOverride(async (stateText) => {
      const s = String(stateText || '')
      if (s.startsWith('Exploration Sufficiency Assessment')) return layaAnswers(0.92)
      return layaAnswers(0.05)
    })
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-E1: Gate rejects explore completion with only unrelated file read and continues targeted retrieval', async () => {
  const { dir, dbPath } = tmpDb('e1-unrelated-')
  const cwd = path.join(dir, 'project')
  createTestRepo(cwd)

  const db = openStore(dbPath)
  const cid = 'e1-unrelated-conv'
  const sid = 'e1-unrelated-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  // Model reads an unrelated file, declares complete, then when rejected retrieves the actual target + dependency
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'docs/unrelated.md' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/boundary.mjs' }))
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/processor.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  // Keep diagnose from succeeding accidentally if it enters diagnose
  mock.queueResponse(makeOpenAiTextChunks('incomplete'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs and processValue in src/processor.mjs', io)

    // Should have continued retrieval to read src/boundary.mjs and src/processor.mjs before advancing
    const reqs = mock.requests.filter(r => /\/chat\/completions/.test(r.url))
    assert.ok(reqs.length >= 4, `Gate must reject premature completion after unrelated read and continue targeted retrieval; got ${reqs.length} requests`)
    assert.equal(getPhase(db, cid), 'diagnose', 'Should advance to diagnose only after reading task-relevant files')

    const completeEvent = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'exploration_complete' ORDER BY id DESC LIMIT 1`).get(cid)
    assert.ok(completeEvent, 'exploration_complete event must exist')
    const detail = JSON.parse(completeEvent.detail)
    assert.equal(detail.sufficient, true, 'exploration_complete must record evidence-backed sufficiency decision')
    assert.ok(Array.isArray(detail.files) && detail.files.some(f => f.includes('boundary.mjs')), 'Recorded evidence must include task target')
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-E1: Bare event or confidence score alone cannot satisfy canTransition(explore->diagnose)', async () => {
  const { dir, dbPath } = tmpDb('e1-bare-event-')
  const cwd = path.join(dir, 'project')
  createTestRepo(cwd)

  const db = openStore(dbPath)
  const cid = 'e1-bare-conv'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'explore')").run(cid, cwd)

  try {
    db.prepare(`INSERT INTO events (conversation_id, event_type, detail) VALUES (?, 'exploration_complete', ?)`).run(
      cid, JSON.stringify({ basis: 'explore_gate', files: [], confidence: 0.99 })
    )
    assert.equal(
      canTransition(db, cid, 'diagnose'),
      false,
      'An event, empty file list, or confidence score alone must NOT authorize explore -> diagnose'
    )
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-E2 (OpenAI-compat): >20 productive requests (25) permitted with decisive evidence at request 23', async () => {
  const { dir, dbPath } = tmpDb('e2-oai-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  const files = []
  for (let i = 1; i <= 25; i++) {
    const rel = `src/mod_${i}.mjs`
    files.push(rel)
    const body = i === 23
      ? `export function checkBoundary(value) {\n  if (value > 100) return true\n  return false\n}\n`
      : `export const mod${i} = ${i}\n`
    fs.writeFileSync(path.join(cwd, rel), body)
  }

  const db = openStore(dbPath)
  const cid = 'e2-oai-conv'
  const sid = 'e2-oai-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  for (const rel of files) {
    mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: rel }))
  }
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('incomplete'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  let readsDone = 0
  const io = {
    println: () => {},
    write: () => {},
    ask: async () => 'y',
    onToolResult: (name, _c, isErr) => { if (name === 'Read' && !isErr) readsDone++ },
  }

  try {
    await runUserTurn(db, rt, 'Find checkBoundary in src/mod_23.mjs and fix inclusive 100 check', io)

    assert.equal(readsDone, 25, `All 25 distinct productive reads must execute without a 20-request ceiling; got ${readsDone}`)
    const satEvent = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type IN ('saturation', 'explore_request_budget_exhausted')`).get(cid)
    assert.equal(satEvent, undefined, 'Productive exploration must NOT hit a fixed 20-request saturation ceiling')
    assert.equal(getPhase(db, cid), 'diagnose', 'Should reach diagnose after productive exploration establishes sufficiency')
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-E2 (Anthropic): >20 productive requests (25) permitted with decisive evidence at request 23', async () => {
  const { dir, dbPath } = tmpDb('e2-anth-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  const files = []
  for (let i = 1; i <= 25; i++) {
    const rel = `src/anth_${i}.mjs`
    files.push(rel)
    const body = i === 23
      ? `export function checkBoundary(value) {\n  if (value > 100) return true\n  return false\n}\n`
      : `export const anth${i} = ${i}\n`
    fs.writeFileSync(path.join(cwd, rel), body)
  }

  const db = openStore(dbPath)
  const cid = 'e2-anth-conv'
  const sid = 'e2-anth-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  for (const rel of files) {
    mock.queueResponse(makeAnthropicToolCallEvents('Read', { file_path: rel }))
  }
  mock.queueResponse(makeAnthropicTextEvents('Exploration complete.'))
  mock.queueResponse(makeAnthropicTextEvents('incomplete'))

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
  let readsDone = 0
  const io = {
    println: () => {},
    write: () => {},
    ask: async () => 'y',
    onToolResult: (name, _c, isErr) => { if (name === 'Read' && !isErr) readsDone++ },
  }

  try {
    await runUserTurn(db, rt, 'Find checkBoundary in src/anth_23.mjs and fix inclusive 100 check', io)

    assert.equal(readsDone, 25, `Anthropic path must allow all 25 productive reads; got ${readsDone}`)
    const satEvent = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type IN ('saturation', 'explore_request_budget_exhausted')`).get(cid)
    assert.equal(satEvent, undefined, 'Anthropic path must NOT hit fixed 20-request ceiling')
    assert.equal(getPhase(db, cid), 'diagnose', 'Anthropic path must advance to diagnose after sufficiency')
  } finally {
    if (prevBase === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = prevBase
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-E3: Repeated MAP reads without sufficiency suppress duplicate and do NOT auto-handoff to diagnose', async () => {
  const { dir, dbPath } = tmpDb('e3-stagnation-')
  const cwd = path.join(dir, 'project')
  createTestRepo(cwd)
  fs.writeFileSync(path.join(cwd, 'MAP.md'), '# MAP\nboundary: src/boundary.mjs\n')

  const db = openStore(dbPath)
  const cid = 'e3-stagnation-conv'
  const sid = 'e3-stagnation-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  for (let i = 0; i < 6; i++) {
    mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'MAP.md' }))
  }
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  let mapSuccess = 0
  let mapAttempts = 0
  const printed = []
  const io = {
    println: (m) => printed.push(String(m || '')),
    write: () => {},
    ask: async () => 'y',
    onToolStart: (name, inp) => { if (name === 'Read' && /MAP\.md/.test(inp?.file_path || '')) mapAttempts++ },
    onToolResult: (name, _c, err) => { if (name === 'Read' && !err) mapSuccess++ },
  }

  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs', io)

    assert.equal(mapSuccess, 1, 'Only one successful MAP.md read allowed')
    assert.ok(mapAttempts <= 2, `Duplicate MAP attempts must stay <= 2, got ${mapAttempts}`)
    assert.equal(getPhase(db, cid), 'explore', 'Insufficient repeated MAP must NOT auto-handoff to diagnose')
    assert.ok(printed.some(l => /blocker|stagnant|insufficient|missing/i.test(l)), 'Must surface specific blocker/unmet requirement')
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-E4: Cancellation retains evidence, stays in explore without false completion, and resume reuses evidence', async () => {
  const { dir, dbPath } = tmpDb('e4-abort-resume-')
  const cwd = path.join(dir, 'project')
  createTestRepo(cwd)

  const db = openStore(dbPath)
  const cid = 'e4-abort-conv'
  const sid = 'e4-abort-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/boundary.mjs' }))
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/processor.mjs' }))

  const controller = new AbortController()
  let readCount = 0
  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath, signal: controller.signal,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  const io = {
    println: () => {},
    write: () => {},
    ask: async () => 'y',
    onToolResult: (name, _c, isErr) => {
      if (name === 'Read' && !isErr) {
        readCount++
        if (readCount === 1) controller.abort()
      }
    },
  }

  try {
    try {
      await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs and processValue in src/processor.mjs', io)
    } catch (e) {
      if (e?.name !== 'AbortError') throw e
    }

    assert.equal(getPhase(db, cid), 'explore', 'Interrupted explore must remain in explore')
    const completeBefore = db.prepare(`SELECT 1 FROM events WHERE conversation_id = ? AND event_type = 'exploration_complete'`).get(cid)
    assert.equal(completeBefore, undefined, 'Interrupted explore must NOT emit exploration_complete')
    const retained = db.prepare(`SELECT COUNT(*) as n FROM transcript_entries WHERE session_id = ? AND entry_type = 'tool_result'`).get(sid).n
    assert.equal(retained, 1, 'Retained evidence from before abort must remain persisted')

    // Resume on same conversation: read remaining dependency and complete
    delete rt.signal
    mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/processor.mjs' }))
    mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
    mock.queueResponse(makeOpenAiTextChunks('incomplete'))

    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs and processValue in src/processor.mjs', {
      println: () => {}, write: () => {}, ask: async () => 'y',
    })

    assert.equal(getPhase(db, cid), 'diagnose', 'Resumed explore reusing retained src/boundary.mjs + new src/processor.mjs should advance to diagnose')
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-E5: Summary-only JEV memory with high confidence cannot bypass filesystem retrieval', async () => {
  const { dir, dbPath } = tmpDb('e5-jev-summary-')
  const cwd = path.join(dir, 'project')
  createTestRepo(cwd)

  const db = openStore(dbPath)
  const cid = 'e5-jev-conv'
  const sid = 'e5-jev-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  // High confidence from Laya, but summary-only synthetic memory (not verbatim source)
  setLayaPredictOverride(async () => layaAnswers(0.96))
  await ingestObservation(db, {
    sessionId: sid,
    conversationId: cid,
    title: 'Summary of boundary check',
    text: 'Summary: boundary module handles limit checks around 100.',
    provenance: 'summary_only',
    filePaths: ['src/boundary.mjs'],
    layaOpts: { timeoutMs: 50 },
  })

  const mock = await startMockLlmServer()
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/boundary.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('incomplete'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
    layaOpts: { timeoutMs: 50 },
  }
  const toolResults = []
  const io = {
    println: () => {}, write: () => {}, ask: async () => 'y',
    onToolResult: (_n, content) => toolResults.push(String(content || '')),
  }

  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs', io)

    assert.equal(
      toolResults.some(c => c.includes('filesystem Read bypassed')),
      false,
      'Summary-only JEV memory must NOT bypass filesystem Read even with 0.96 confidence'
    )
    assert.equal(
      toolResults.some(c => c.includes('if (value > 100) return true')),
      true,
      'Must retrieve actual verbatim source code from disk'
    )
  } finally {
    setLayaPredictOverride(async (stateText) => {
  const s = String(stateText || '')
  if (s.startsWith('Exploration Sufficiency Assessment')) return layaAnswers(0.92)
  return layaAnswers(0.05)
})
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
