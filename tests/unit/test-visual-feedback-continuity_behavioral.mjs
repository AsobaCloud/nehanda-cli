#!/usr/bin/env node
/**
 * Behavioral RED/GREEN tests — Visual work feedback continuity (#59 / #23)
 *
 * Given/When/Then scenarios covering BOTH providers (OpenAI-compat & Anthropic)
 * and ALL CLI entrypoints/adapters (lib/orchestrate.mjs, lib/openaiCompat.mjs,
 * lib/app.mjs, lib/ui.mjs, bin/agent.mjs, bin/nehanda-ui.mjs):
 *
 * VF-1: Across OpenAI-compat and Anthropic SDLC runs with multi-iteration tool
 *       loops, phase transitions (explore -> diagnose -> create_issue), and an
 *       autonomous diagnose retry, io.spinner must be active with a concrete,
 *       non-'Thinking' work label before EVERY upstream LLM request (never stopped
 *       and left dead on request 2+, retries, or phase transitions).
 * VF-2: During buffered SDLC streaming, BOTH inline <think>...</think> inside
 *       delta.content AND Anthropic thinking_delta/text_delta/input_json_delta
 *       must emit live io.spinner.update(...) progress without leaking <think>
 *       into stored/gate diagnosis text.
 * VF-3: lib/app.mjs + bin/agent.mjs Ink adapter preserves loading continuity across
 *       intermediate io.spinner.stop() calls, renders updated spinner labels instead
 *       of hardcoded 'Thinking…', and exposes io.spinner.update.
 * VF-4: lib/ui.mjs Spinner updates labels in place while active (including via
 *       update(label) and start(newLabel)), bin/agent.mjs pipe io exposes
 *       spinner.update and tool progress callbacks, and bin/nehanda-ui.mjs does
 *       not persist transient token counts into lastSpinLabelRef.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore, closeStore } from '../../lib/store.mjs'
import { getPhase } from '../../lib/workflow.mjs'
import { Spinner } from '../../lib/ui.mjs'
import { streamOpenAIChatCompletion } from '../../lib/openaiCompat.mjs'
import { setLayaPredictOverride, clearLayaPredictOverride } from '../../lib/laya.mjs'
import {
  startMockLlmServer,
  makeOpenAiTextChunks,
  makeOpenAiToolCallChunks,
  makeAnthropicTextEvents,
  makeAnthropicToolCallEvents,
} from '../fixtures/mockLlmServer.mjs'

if (process.env.NEHANDA_TEST_TRANSPORT === 'fetch') {
  await import('../fixtures/anthropicFetchShim.mjs')
}
const { runUserTurn } = await import('../../lib/orchestrate.mjs')

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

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
    console.error(err?.message || err)
  }
}

function installLayaStub() {
  setLayaPredictOverride(async () => ({
    answers: {
      task_status: { choice: 'investigating', confidence: 0.9 },
      escalation_risk: { noul: 0.1 },
      episodic: { noul: 0.6 }, semantic: { noul: 0.7 }, procedural: { noul: 0.4 }, preference: { noul: 0.1 },
      need_semantic: { noul: 0.8 }, need_temporal: { noul: 0.3 }, need_causal: { noul: 0.3 }, need_entity: { noul: 0.5 },
      multi_hop: { noul: 0.2 }, recency_important: { noul: 0.7 },
      sufficient: { noul: 0.92 },
      further_utility: { noul: 0.1 },
      missing_required: { noul: 0.05 },
      contradiction: { noul: 0.02 },
      relevance: { noul: 0.9 }, relation_useful: { noul: 0.85 }, novelty: { noul: 0.4 }, supports_evidence: { noul: 0.85 },
      semantic_related: { noul: 0.85 }, causal_influence: { noul: 0.85 }, same_episode: { noul: 0.8 }, entity_equivalent: { noul: 0.8 },
    },
  }))
}

function makeRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'MAP.md'), '# MAP\n- engine: src/engine.mjs\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'src/engine.mjs'), [
    'export function computeThreshold(x) {',
    '  const limit = 10',
    '  return x >= limit',
    '}',
  ].join('\n'), 'utf8')
  const dbPath = path.join(dir, 'phase.db')
  const db = openStore(dbPath)
  db.prepare(`INSERT INTO conversations(id, project_dir, phase) VALUES ('conv1', ?, 'explore')`).run(dir)
  db.prepare(`INSERT INTO sessions(session_id, conversation_id) VALUES ('sess1', 'conv1')`).run()
  return { dir, dbPath, db }
}

function createSpinnerRecorder() {
  const events = []
  let active = false
  let label = null
  const spinner = {
    start(nextLabel) {
      active = true
      label = nextLabel ?? label
      events.push({ type: 'start', label })
    },
    update(nextLabel) {
      if (nextLabel != null) label = nextLabel
      events.push({ type: 'update', label, active })
    },
    stop() {
      active = false
      events.push({ type: 'stop', label })
    },
  }
  return {
    spinner,
    events,
    state: () => ({ active, label }),
    assertActive(tag) {
      assert.equal(active, true, `${tag}: spinner was NOT active at HTTP dispatch (last label=${JSON.stringify(label)})`)
      assert.ok(label && label !== 'Thinking', `${tag}: spinner must use a concrete non-'Thinking' label, got ${JSON.stringify(label)}`)
    },
  }
}

function makeAnthropicThinkingAndTextEvents(thinkingText, visibleText, model = 'claude-3-7-sonnet') {
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_t', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 20, output_tokens: 5 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thinkingText } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: visibleText } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 15 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
  ].join('')
}

function validDiagnosisMarkdown() {
  return [
    '## Observed Behavior',
    'computeThreshold returns true when x === 10 because >= includes 10 instead of strict >.',
    '',
    '## Expected Behavior',
    'computeThreshold should return false at boundary x === 10.',
    '',
    '## Root Cause',
    'src/engine.mjs line 3 uses >= instead of strict > comparison.',
    '',
    '## Evidence',
    '- `  return x >= limit`',
  ].join('\n')
}

await test('VF-1a (OpenAI-compat): spinner stays active with non-Thinking label before every loop request, diagnose retry, and phase transition', async () => {
  const { dir, dbPath, db } = makeRepo('vf1-oai-')
  const rec = createSpinnerRecorder()
  const requestSnapshots = []
  installLayaStub()
  const srv = await startMockLlmServer()

  const responders = [
    // 1. explore req 1 -> Read tool call
    makeOpenAiToolCallChunks('Read', { file_path: 'src/engine.mjs' }),
    // 2. explore req 2 -> completion text
    makeOpenAiTextChunks('Exploration complete.'),
    // 3. summarize turn for engine.mjs
    makeOpenAiTextChunks('src/engine.mjs checks x >= limit.'),
    // 4. diagnose req 1 -> malformed (triggers autonomous retry)
    makeOpenAiTextChunks('Still thinking without required sections.'),
    // 5. diagnose req 2 -> valid diagnosis
    makeOpenAiTextChunks(validDiagnosisMarkdown()),
    // 6. create_issue -> stop cleanly
    makeOpenAiTextChunks('Issue details prepared without sections so loop halts.'),
  ]
  for (const sse of responders) {
    srv.queueResponse(sse)
  }
  const outerFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const reqObj = typeof input === 'string' ? { url: input, body: init?.body } : input
    const urlStr = reqObj.url || ''
    if (urlStr.startsWith(srv.origin) && !urlStr.endsWith('/api/show')) {
      requestSnapshots.push({
        idx: requestSnapshots.length + 1,
        ...rec.state(),
        url: urlStr,
      })
    }
    return outerFetch(input, init)
  }

  const logs = []
  try {
    const rt = {
      sessionId: 'sess1', conversationId: 'conv1', runtimeDbPath: dbPath, cwd: dir,
      settings: { permissions: { defaultMode: 'default' }, model_config: { provider: 'openai_compatible', base_url: srv.baseUrl, custom_model_name: 'test-model', api_key: 'k' } },
    }
    const io = { println: (s) => logs.push(String(s)), write() {}, ask: async () => 'n', spinner: rec.spinner, onToolStart() {}, onToolResult() {} }
    await runUserTurn(db, rt, 'Fix computeThreshold boundary bug in src/engine.mjs', io)
    for (const snap of requestSnapshots) {
      assert.equal(snap.active, true, `OpenAI request #${snap.idx} dispatched with spinner STOPPED (last label=${JSON.stringify(snap.label)}, url=${snap.url})`)
      assert.ok(snap.label && snap.label !== 'Thinking', `OpenAI request #${snap.idx} used invalid spinner label ${JSON.stringify(snap.label)}`)
    }
    assert.ok(requestSnapshots.length >= 5, `Expected >=5 upstream requests, saw ${requestSnapshots.length}; phase=${getPhase(db, 'conv1')}; logs=${JSON.stringify(logs)}`)
    assert.equal(getPhase(db, 'conv1'), 'create_issue')
  } finally {
    globalThis.fetch = outerFetch
    clearLayaPredictOverride()
    await srv.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('VF-1b & VF-2b (Anthropic): spinner starts and stays active across requests/retries, and thinking_delta/text_delta emit live progress', async () => {
  const { dir, dbPath, db } = makeRepo('vf1-ant-')
  const rec = createSpinnerRecorder()
  const requestSnapshots = []
  installLayaStub()
  const prevUrl = process.env.ANTHROPIC_BASE_URL
  const prevKey = process.env.ANTHROPIC_API_KEY
  const srv = await startMockLlmServer()

  const responders = [
    makeAnthropicToolCallEvents('Read', { file_path: 'src/engine.mjs' }),
    makeAnthropicTextEvents('Exploration complete.'),
    makeAnthropicTextEvents('Summary: src/engine.mjs line 3 checks x >= limit.'),
    makeAnthropicThinkingAndTextEvents('analyzing boundary condition', 'incomplete diagnosis output'),
    makeAnthropicThinkingAndTextEvents('verifying exact comparison line', validDiagnosisMarkdown()),
    makeAnthropicTextEvents('Issue content drafted.'),
  ]
  for (const sse of responders) {
    srv.queueResponse(sse)
  }
  const outerFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input.url
    if (urlStr.startsWith(srv.origin)) {
      requestSnapshots.push({ idx: requestSnapshots.length + 1, ...rec.state(), url: urlStr })
    }
    return outerFetch(input, init)
  }

  const antLogs = []
  try {
    process.env.ANTHROPIC_BASE_URL = srv.baseUrl
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    const rt = {
      sessionId: 'sess1', conversationId: 'conv1', runtimeDbPath: dbPath, cwd: dir, bareMode: true,
      settings: { permissions: { defaultMode: 'default' }, model_config: { provider: 'anthropic', custom_model_name: 'claude-3-7-sonnet' } },
    }
    const io = { println: (s) => antLogs.push(String(s)), write() {}, ask: async () => 'n', spinner: rec.spinner, onToolStart() {}, onToolResult() {} }
    await runUserTurn(db, rt, 'Fix computeThreshold boundary bug in src/engine.mjs', io)
    for (const snap of requestSnapshots) {
      assert.equal(snap.active, true, `Anthropic request #${snap.idx} dispatched with spinner STOPPED (last label=${JSON.stringify(snap.label)})`)
      assert.ok(snap.label && snap.label !== 'Thinking', `Anthropic request #${snap.idx} used invalid spinner label ${JSON.stringify(snap.label)}`)
    }
    assert.ok(requestSnapshots.length >= 5, `Expected >=5 Anthropic requests, saw ${requestSnapshots.length}; phase=${getPhase(db, 'conv1')}; logs=${JSON.stringify(antLogs)}`)
    const updates = rec.events.filter(e => e.type === 'update').map(e => e.label)
    assert.ok(updates.some(u => /Thinking \(\d+ tokens\)/.test(String(u))),
      `Expected Anthropic thinking_delta to emit Thinking (N tokens) spinner update, got updates=${JSON.stringify(updates)}`)
  } finally {
    globalThis.fetch = outerFetch
    if (prevUrl === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = prevUrl
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey
    clearLayaPredictOverride()
    await srv.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('VF-2a (OpenAI-compat buffered streaming): inline <think> tags and buffered text in delta.content emit live spinner updates without leaking traces', async () => {
  const rec = createSpinnerRecorder()
  rec.spinner.start('Diagnosing')
  const srv = await startMockLlmServer()
  srv.queueResponse(makeOpenAiTextChunks('## Observed Behavior\nBug found.', {
    thinkText: 'first second third fourth',
  }))

  try {
    const out = await streamOpenAIChatCompletion({
      baseUrl: srv.baseUrl,
      apiKey: 'k',
      model: 'test-model',
      messages: [{ role: 'user', content: 'diagnose' }],
      tools: [],
      io: { write() {}, println() {}, spinner: rec.spinner },
      bufferOutput: true,
    })
    const updates = rec.events.filter(e => e.type === 'update').map(e => e.label)
    assert.ok(updates.some(u => /Thinking \(\d+ tokens\)/.test(String(u))),
      `Expected inline <think> inside delta.content to update spinner with token progress, got updates=${JSON.stringify(updates)}`)
    assert.ok(updates.some(u => /\(\d+ tokens\)/.test(String(u)) && !/Thinking/.test(String(u))),
      `Expected buffered response tokens after </think> to update spinner progress too, got updates=${JSON.stringify(updates)}`)
    assert.ok(!String(out.bufferedText || '').includes('<think>'), 'Raw <think> must still be stripped from bufferedText')
    assert.match(String(out.bufferedText || ''), /Bug found\./)
  } finally {
    await srv.close()
  }
})

await test('VF-3 (bin/agent.mjs + lib/app.mjs Ink adapter): preserves loading across intermediate stop(), updates visible label, and supports spinner.update', async () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'lib/app.mjs'), 'utf8')
  const agentSrc = fs.readFileSync(path.join(ROOT, 'bin/agent.mjs'), 'utf8')

  assert.ok(!appSrc.includes("isLoading ? e(Spinner, { label: 'Thinking\\u2026' }) : null"),
    'lib/app.mjs must render dynamic spinner label rather than ignoring orchestrator updates with hardcoded Thinking…')
  const inkIoIdx = agentSrc.indexOf('const io = {')
  const inkIoSnippet = agentSrc.slice(inkIoIdx, inkIoIdx + 1200)
  assert.ok(inkIoSnippet.includes('update:') || inkIoSnippet.includes('update('),
    'bin/agent.mjs Ink io.spinner must implement update(label)')
  assert.ok(!/spinner:\s*\{[^}]*stop:\s*\(\)\s*=>\s*\{\s*app\.stopLoading\(\)\s*\}/.test(inkIoSnippet),
    'bin/agent.mjs Ink io.spinner.stop() must not permanently shut off app loading mid-turn')
})

await test('VF-4 (lib/ui.mjs Spinner + pipe io + nehanda-ui lastSpinLabelRef hygiene)', async () => {
  const written = []
  const sp = new Spinner({ write: (s) => written.push(s) })
  sp.start('Exploring')
  assert.equal(sp.currentLabel(), 'Exploring')
  sp.start('Diagnosing')
  assert.equal(sp.currentLabel(), 'Diagnosing', 'Spinner.start(newLabel) while active must update label')
  assert.equal(typeof sp.update, 'function', 'Spinner must expose update(label)')
  sp.update('Thinking (7 tokens)…')
  assert.equal(sp.currentLabel(), 'Thinking (7 tokens)…')
  sp.stop()

  const agentSrc = fs.readFileSync(path.join(ROOT, 'bin/agent.mjs'), 'utf8')
  const pipeIdx = agentSrc.indexOf('async function mainPipe(')
  const pipeIoSnippet = agentSrc.slice(pipeIdx, pipeIdx + 1200)
  assert.ok(pipeIoSnippet.includes('update:') || pipeIoSnippet.includes('spinner.update'),
    'bin/agent.mjs pipe io.spinner must expose update(label)')

  const nehandaUiSrc = fs.readFileSync(path.join(ROOT, 'bin/nehanda-ui.mjs'), 'utf8')
  const spinBlock = nehandaUiSrc.slice(nehandaUiSrc.indexOf('bridge.updateSpinner'), nehandaUiSrc.indexOf('bridge.updateSpinner') + 300)
  assert.ok(/Thinking \(/.test(spinBlock),
    'bin/nehanda-ui.mjs must not latch transient Thinking (N tokens) counters into sticky lastSpinLabelRef')
})

console.log(`\n${passed} passed, ${failed} failed`)
