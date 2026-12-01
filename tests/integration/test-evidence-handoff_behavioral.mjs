#!/usr/bin/env node
/**
 * #59 — Evidence handoff: source types (Read, Grep, Glob, MCP/JEV), preservation
 * beyond 3k/6k/10k and across ranges/compaction/both providers, and task fidelity
 * (AC-1, AC-2, AC-3, AC-9).
 *
 * TDD: Must fail (RED) before production implementation, pass (GREEN) after.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
if (process.env.NEHANDA_TEST_TRANSPORT === 'fetch') await import('../fixtures/anthropicFetchShim.mjs')
const { openStore, closeStore } = await import('../../lib/store.mjs')
const { runUserTurn, extractFilesRead, buildDiagnoseUserMessage } = await import('../../lib/orchestrate.mjs')
const { compactConversation } = await import('../../lib/compact.mjs')
const { getPhase } = await import('../../lib/workflow.mjs')
const { appendEntry, makeAssistantPayload, makeToolResultPayload } = await import('../../lib/transcript.mjs')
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

setLayaPredictOverride(async (stateText) => {
  const isSufficiency = String(stateText || '').startsWith('Exploration Sufficiency Assessment')
  return {
    answers: {
      task_status: { choice: 'investigating', confidence: 0.9 },
      escalation_risk: { noul: 0.1 },
      episodic: { noul: 0.6 }, semantic: { noul: 0.7 }, procedural: { noul: 0.4 }, preference: { noul: 0.1 },
      need_semantic: { noul: 0.8 }, need_temporal: { noul: 0.3 }, need_causal: { noul: 0.3 }, need_entity: { noul: 0.5 },
      multi_hop: { noul: 0.2 }, recency_important: { noul: 0.7 },
      sufficient: { noul: isSufficiency ? 0.92 : 0.05 },
      further_utility: { noul: isSufficiency ? 0.1 : 0.95 },
      missing_required: { noul: isSufficiency ? 0.05 : 0.95 },
      contradiction: { noul: 0.02 },
      relevance: { noul: 0.9 }, relation_useful: { noul: 0.7 }, novelty: { noul: 0.4 }, supports_evidence: { noul: 0.8 },
      semantic_related: { noul: 0.7 }, causal_influence: { noul: 0.3 }, same_episode: { noul: 0.6 }, entity_equivalent: { noul: 0.8 },
    },
  }
})
process.on('exit', clearLayaPredictOverride)

function diagnosePromptMessage(req) {
  const msgs = req?.body?.messages || []
  const diag = [...msgs].reverse().find(m => {
    const s = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')
    return s.includes('DIAGNOSE:')
  })
  return diag ? (typeof diag.content === 'string' ? diag.content : JSON.stringify(diag.content)) : ''
}

await test('AC-1: Diagnosis handoff preserves Read, Grep, and Glob findings (distinguishing sources, not summaries)', async () => {
  const { dir, dbPath } = tmpDb('ac1-sources-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), `export function checkBoundary(value) {\n  if (value > 100) return true\n  return false\n}\n`)
  fs.writeFileSync(path.join(cwd, 'src/caller.mjs'), `import { checkBoundary } from './boundary.mjs'\nexport const run = (v) => checkBoundary(v)\n`)

  const db = openStore(dbPath)
  const cid = 'ac1-sources-conv'
  const sid = 'ac1-sources-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  mock.queueResponse(makeOpenAiToolCallChunks('Glob', { pattern: 'src/*.mjs' }))
  mock.queueResponse(makeOpenAiToolCallChunks('Grep', { pattern: 'checkBoundary', output_mode: 'content' }))
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/boundary.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('Summary of boundary.mjs'))
  mock.queueResponse(makeOpenAiTextChunks('incomplete'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/boundary.mjs and check callers', io)
    assert.equal(getPhase(db, cid), 'diagnose')

    const diagReq = mock.requests.filter(r => /\/chat\/completions/.test(r.url)).pop()
    const diagText = diagnosePromptMessage(diagReq)
    assert.ok(diagText.includes('if (value > 100) return true'), 'Diagnose handoff message must include Read source code')
    assert.ok(diagText.includes('caller.mjs'), 'Diagnose handoff message must include Grep/Glob caller finding')
    assert.ok(!diagText.includes('In 4-6 sentences'), 'Must not substitute LLM summarization prompt')
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-2 (OpenAI-compat): Final provider request preserves evidence beyond 10k chars and later targeted Read ranges', async () => {
  const { dir, dbPath } = tmpDb('ac2-oai-full-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })

  const headerLines = Array.from({ length: 180 }, (_, i) => `// header line ${i + 1}: ${'a'.repeat(55)}`).join('\n')
  const lateDefect = `export function lateTarget(value) {\n  if (value > 100) return 'EXACT_LATE_DEFECT_MARKER'\n  return 'ok'\n}`
  fs.writeFileSync(path.join(cwd, 'src/large-boundary.mjs'), `${headerLines}\n${lateDefect}\n`)

  const db = openStore(dbPath)
  const cid = 'ac2-oai-conv'
  const sid = 'ac2-oai-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  // First range: header; second range: late defect beyond 10k chars
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/large-boundary.mjs', offset: 0, limit: 15 }))
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/large-boundary.mjs', offset: 175, limit: 20 }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  mock.queueResponse(makeOpenAiTextChunks('Summary of large-boundary.mjs'))
  mock.queueResponse(makeOpenAiTextChunks('incomplete'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  try {
    await runUserTurn(db, rt, 'Fix lateTarget in src/large-boundary.mjs', io)
    assert.equal(getPhase(db, cid), 'diagnose')

    const diagReq = mock.requests.filter(r => /\/chat\/completions/.test(r.url)).pop()
    const diagText = diagnosePromptMessage(diagReq)
    assert.ok(diagText.includes('EXACT_LATE_DEFECT_MARKER'), 'Diagnose handoff in final OpenAI-compat request must preserve later range beyond 10k chars')
    assert.ok(diagText.includes('header line 1:'), 'Diagnose handoff in final OpenAI-compat request must preserve earlier range too')
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-2 (Anthropic): Final provider request preserves >10k evidence through compaction', async () => {
  const { dir, dbPath } = tmpDb('ac2-anth-full-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })

  const padding = Array.from({ length: 200 }, (_, i) => `// pad ${i + 1}: ${'b'.repeat(55)}`).join('\n')
  const lateDefect = `export function anthTarget(v) { return v > 100 ? 'ANTH_LATE_DEFECT' : 'ok' }`
  fs.writeFileSync(path.join(cwd, 'src/anth-large.mjs'), `${padding}\n${lateDefect}\n`)

  const db = openStore(dbPath)
  const cid = 'ac2-anth-conv'
  const sid = 'ac2-anth-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  mock.queueResponse(makeAnthropicToolCallEvents('Read', { file_path: 'src/anth-large.mjs' }))
  mock.queueResponse(makeAnthropicTextEvents('Exploration complete.'))
  mock.queueResponse(makeAnthropicTextEvents('Summary of anth-large.mjs'))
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
  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  try {
    await runUserTurn(db, rt, 'Fix anthTarget in src/anth-large.mjs', io)
    assert.equal(getPhase(db, cid), 'diagnose')

    const diagReq = mock.requests.filter(r => /\/messages/.test(r.url)).pop()
    const diagText = diagnosePromptMessage(diagReq)
    assert.ok(diagText.includes('ANTH_LATE_DEFECT'), 'Final Anthropic diagnose request must retain >10k evidence through buildJevSystem2Messages')
  } finally {
    if (prevBase === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = prevBase
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-2/AC-3 (Compaction fallback & task fidelity): Fallback compaction retains original task, diagnostic question, and source evidence', async () => {
  const { dir, dbPath } = tmpDb('ac2-fallback-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(cwd, { recursive: true })
  const db = openStore(dbPath)
  const cid = 'ac2-fallback-conv'
  const sid = 'ac2-fallback-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'diagnose')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  try {
    const taskPrompt = 'Fix inclusive boundary check at 100 in src/boundary.mjs (#59)'
    const lateCode = '// pad\n'.repeat(600) + 'if (value > 100) return "FALLBACK_EVIDENCE_LINE"\n'
    appendEntry(db, sid, 'user', { _t: 'user', content: [{ type: 'text', text: taskPrompt }] })
    appendEntry(db, sid, 'assistant', makeAssistantPayload([{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'src/boundary.mjs' } }]))
    appendEntry(db, sid, 'tool_result', makeToolResultPayload('r1', lateCode, false))
    appendEntry(db, sid, 'user', { _t: 'user', content: [{ type: 'text', text: buildDiagnoseUserMessage([{ path: 'src/boundary.mjs', content: lateCode }], taskPrompt) }] })

    // Force JEV collapse to fail so fallback summarizer runs
    db.prepare('DROP TABLE laya_jev_state').run()
    let capturedSummarizerInput = ''
    await compactConversation(db, {
      sessionId: sid,
      conversationId: cid,
      cwd,
      settings: {},
      layaOpts: { timeoutMs: 50 },
    }, async (text) => {
      capturedSummarizerInput = text
      return `Summary preserving FALLBACK_EVIDENCE_LINE for ${taskPrompt}`
    }, () => {})

    assert.ok(capturedSummarizerInput.includes('FALLBACK_EVIDENCE_LINE'), 'Fallback compaction must preserve source evidence beyond 200 chars')
    assert.ok(capturedSummarizerInput.includes(taskPrompt), 'Fallback compaction must retain original user task')
    assert.ok(capturedSummarizerInput.includes('core reasons why the requested state'), 'Fallback compaction must retain core diagnostic question')
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('AC-2 (Amendment 2): Distinguishes authoritative evidence store from final dispatch manifest under tight context budget', async () => {
  const { dir, dbPath } = tmpDb('ac2-manifest-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  const alphaPad = '// alpha padding\n'.repeat(120)
  fs.writeFileSync(path.join(cwd, 'src/alpha.mjs'), `${alphaPad}export const ALPHA_LINE = 'alpha-marker-value'\n`)
  fs.writeFileSync(path.join(cwd, 'src/beta.mjs'), `export function checkBoundary(value) {\n  if (value > 100) return true\n  return false\n}\n`)

  const db = openStore(dbPath)
  const cid = 'ac2-manifest-conv'
  const sid = 'ac2-manifest-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const mock = await startMockLlmServer()
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/alpha.mjs' }))
  mock.queueResponse(makeOpenAiToolCallChunks('Read', { file_path: 'src/beta.mjs' }))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  // Diagnose attempt 1 cites alpha (not in tight dispatched prompt if omitted/budgeted) OR valid beta
  mock.queueResponse(makeOpenAiTextChunks('incomplete'))

  const rt = {
    sessionId: sid, conversationId: cid, cwd, runtimeDbPath: dbPath,
    settings: { permissions: { defaultMode: 'default' }, model_config: {
      provider: 'openai_compatible', custom_model_name: 'test', base_url: mock.baseUrl, api_key: 'test',
    } },
  }
  const io = { println: () => {}, write: () => {}, ask: async () => 'y' }

  try {
    await runUserTurn(db, rt, 'Fix checkBoundary in src/beta.mjs', io)
    const manifestEvt = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'diagnose_dispatch_manifest' ORDER BY id DESC LIMIT 1`).get(cid)
    assert.ok(manifestEvt, 'Final post-compaction dispatch manifest must be persisted')
    const manifest = JSON.parse(manifestEvt.detail)
    assert.ok(Array.isArray(manifest.dispatched) && manifest.dispatched.length > 0, 'Dispatch manifest must record dispatched evidence entries')
    assert.ok(manifest.authoritativeCount >= manifest.dispatched.length, 'Authoritative store count must be tracked distinctly from dispatched manifest')
  } finally {
    await mock.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
