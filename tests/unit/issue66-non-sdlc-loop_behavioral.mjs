// Issue #66 — unified Non-SDLC loop replay suite (T-1..T-13).
//
// Contract: .issues/66/non-sdlc-loop-contract.md §2/§3. Drives the REAL
// runUserTurn declined path (lib/orchestrate.mjs) against a local scripted
// OpenAI-compat stub server that ENFORCES the strict 32768 contract:
// rejects any request whose buffered estimate + max_tokens exceeds 32768
// with the real provider wording, and records every request body.
//
// Determinism / no-Laya: classifyUserIntent + JEV hot-path calls degrade
// through the real sidecar client, but this suite pins
// rt.layaOpts = {timeoutMs: 1} so every Laya call fails fast into the
// production heuristic fallback — laya_worker.py is NEVER spawned (the
// shared daemon is not started either: layaRequest with a 1ms budget
// cannot complete daemon boot, and queryLaya catches to heuristics).
// This is the same degradation contract production relies on when the
// worker is unavailable (lib/laya.mjs queryLaya catch -> heuristicAnswers).
//
// Run serial (memory guard parity with the issue66 harness):
//   node --test --test-concurrency=1 tests/unit/issue66-non-sdlc-loop_behavioral.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { openStore, closeStore, withTransaction } from '../../lib/store.mjs'
import { runUserTurn, buildSystemPrompt } from '../../lib/orchestrate.mjs'
import { estimateMessagesTokens } from '../../lib/openaiCompat.mjs'
import { getPhase } from '../../lib/workflow.mjs'
import { appendEntry, makeAssistantPayload, makeToolResultPayload, makeUserPayload } from '../../lib/transcript.mjs'

const CTX = 32768
const INPUT_BUDGET = CTX - 4096 - 1024 // 27648

// The node --test runner's stdin is non-TTY, which would trip the P-9
// non-interactive mutating-tool denial for every Write in this suite.
// These cells simulate an interactive operator whose answers flow through
// io.ask, so present a TTY; T-8's second half flips it off to exercise
// the real non-TTY denial path.
Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })

// --- stub server -------------------------------------------------------------
// script: array of steps, consumed in order per request. Step shapes:
//   { content, toolCalls?: [{name, arguments(string)}], finishReason? }  (native streaming SSE)
//   { content, finishReason? }                                          (XML/non-streaming text)
//   { content, nativeToolCalls?: [...] }                                (non-streaming tool_calls payload)
//   { errorStatus: 400, errorBody }                                     (HTTP error once)
//   { onRequest?: (body) => void }                                      (hook)
// The stub enforces: estInput + max_tokens <= 32768 else 400 with the real
// wording. It records {body, estInput, maxTokens, status}.
function startStub(provider, script) {
  const requests = []
  let stepIdx = 0
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    let body = {}
    try { body = JSON.parse(raw) } catch {}
    const est = estimateMessagesTokens(body.messages || [], body.tools || [])
    const maxTokens = body.max_tokens ?? 0
    requests.push({ body, est, maxTokens, stream: !!body.stream })
    const sendJson = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (est + maxTokens > CTX) {
      sendJson(400, { error: { message: `This model's maximum context length is ${CTX} tokens. However, you requested ${maxTokens} output tokens and your prompt contains at least ${est} input tokens.` } })
      return
    }
    const step = script[Math.min(stepIdx++, script.length - 1)] || { content: 'done' }
    if (step.onRequest) { try { step.onRequest(body) } catch {} }
    if (step.errorStatus) { sendJson(step.errorStatus, { error: { message: step.errorBody || 'error' } }); return }
    const wantStream = provider === 'openai_compatible' // nehanda -> non-streaming; others -> SSE
    if (wantStream && !step.nativeToolCalls) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunks = []
      if (step.toolCalls?.length) {
        for (const [i, tc] of step.toolCalls.entries()) {
          chunks.push({ choices: [{ delta: { tool_calls: [{ index: i, id: `call_${stepIdx}_${i}`, function: { name: tc.name, arguments: tc.arguments } }] } }] })
        }
      }
      if (step.content) chunks.push({ choices: [{ delta: { content: step.content } }] })
      chunks.push({ choices: [{ delta: {}, finish_reason: step.finishReason || (step.toolCalls?.length ? 'tool_calls' : 'stop') }] })
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    const message = { role: 'assistant', content: step.content || '' }
    if (step.nativeToolCalls) message.tool_calls = step.nativeToolCalls
    sendJson(200, { choices: [{ message, finish_reason: step.finishReason || (step.nativeToolCalls ? 'tool_calls' : 'stop') }], usage: { prompt_tokens: 100, completion_tokens: 50 } })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, port: server.address().port, url: `http://127.0.0.1:${server.address().port}/v1` }))
  })
}

// --- workspace / rt ----------------------------------------------------------
let wsSeq = 0
function makeWs() {
  wsSeq++
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `issue66-nonsdlc-${process.pid}-${wsSeq}-`))
  const dbPath = path.join(dir, 'test.db')
  const conversationId = `conv-${process.pid}-${wsSeq}`
  const db = openStore(dbPath)
  withTransaction(db, () => {
    db.prepare(`INSERT OR IGNORE INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')`).run(conversationId, dir)
    db.prepare(`INSERT OR IGNORE INTO sessions(session_id, conversation_id) VALUES (?, ?)`).run(conversationId, conversationId)
  })
  return { dir, db, dbPath, conversationId, sessionId: conversationId }
}
function cleanupWs(ws) {
  try { closeStore(ws.dbPath) } catch {}
  fs.rmSync(ws.dir, { recursive: true, force: true })
}
function makeRt(ws, provider, baseUrl) {
  return {
    sessionId: ws.sessionId, conversationId: ws.conversationId, cwd: ws.dir,
    runtimeDbPath: null, bareMode: false,
    // Fabricated workspace instructions carrying a phase banner so T-2 can
    // prove declines never leak them (real platform AGENTS.md shape).
    onaInstructions: '# Project Instructions\n[CRITICAL] Begin every response with [CURRENT PHASE: 1 — EXPLORE].\nRule 0: always emit the phase banner.',
    layaOpts: { timeoutMs: 1 }, // fail-fast -> heuristics; NEVER spawns laya_worker
    settings: {
      permissions: { defaultMode: 'default' },
      model_config: {
        provider,
        model_id: provider === 'nehanda' ? 'nehanda_rag_synthesis_27b' : 'test-model',
        custom_model_name: provider === 'nehanda' ? null : 'test-model',
        base_url: baseUrl,
        api_key: 'stub-key',
        context_tokens: CTX,
      },
    },
  }
}
function makeIo(askImpl) {
  const asks = [], written = [], printed = [], toolResults = [], toolStarts = []
  const io = {
    ask: async (q) => { asks.push(q); return askImpl ? await askImpl(q) : 'y' },
    write: (c) => written.push(String(c)),
    println: (m) => printed.push(String(m)),
    spinner: { start() {}, update() {}, stop() {} },
    onToolStart: (name) => toolStarts.push(name),
    onToolResult: (name, content, isError) => toolResults.push({ name, content: String(content), isError }),
  }
  return { io, asks, written, printed, toolResults, toolStarts }
}
function transcriptText(db, sessionId) {
  return db.prepare(`SELECT payload_json FROM transcript_entries WHERE session_id = ? ORDER BY sequence ASC`).all(sessionId).map(r => r.payload_json).join('\n')
}
function assertPaired(db, sessionId) {
  const rows = db.prepare(`SELECT entry_type, payload_json FROM transcript_entries WHERE session_id = ? ORDER BY sequence ASC`).all(sessionId)
  const uses = new Set(), results = new Set()
  for (const r of rows) {
    const p = JSON.parse(r.payload_json)
    if (r.entry_type === 'assistant') for (const b of (p.content || [])) if (b?.type === 'tool_use' && b.id) uses.add(b.id)
    if (r.entry_type === 'tool_result' && p.tool_use_id) results.add(p.tool_use_id)
  }
  const orphanUses = [...uses].filter(id => !results.has(id))
  assert.equal(orphanUses.length, 0, `orphan tool_use without result: ${orphanUses.join(', ')}`)
}
function xmlCall(name, args) {
  return `[TOOL_CALL] ${JSON.stringify({ name, arguments: args })} [/TOOL_CALL]`
}
function nativeStep(name, argsObj, finishReason) {
  return { toolCalls: [{ name, arguments: JSON.stringify(argsObj) }], finishReason }
}

// --- T-1 Consent ×1 ----------------------------------------------------------
test('T-1 consent exactly once; decline never authorizes', async () => {
  const provider = 'nehanda'
  const stub = await startStub(provider, [{ content: 'plain answer' }])
  try {
    // (a) with opts: io.ask must NOT be called inside runUserTurn.
    const ws = makeWs()
    const rt = makeRt(ws, provider, stub.url)
    const { io, asks, written } = makeIo()
    await runUserTurn(ws.db, rt, 'hello', io, { skipSdlcPrompt: true })
    assert.equal(asks.length, 0, 'skipSdlcPrompt turn must ask 0 times')
    assert.equal(getPhase(ws.db, ws.conversationId), 'idle')
    assert.ok(written.join('').includes('plain answer'))
    cleanupWs(ws)

    // (b) no opts + ask answers n: exactly 1 ask, phase stays idle, no records.
    const ws2 = makeWs()
    const rt2 = makeRt(ws2, provider, stub.url)
    const h = makeIo(async () => 'n')
    await runUserTurn(ws2.db, rt2, 'hello again', h.io)
    assert.equal(h.asks.length, 1)
    assert.ok(h.asks[0].includes('Use SDLC workflow'))
    assert.equal(getPhase(ws2.db, ws2.conversationId), 'idle')
    const phases = ws2.db.prepare(`SELECT COUNT(*) AS c FROM events WHERE conversation_id = ? AND event_type LIKE '%phase%'`).get(ws2.conversationId).c
    assert.equal(phases, 0)
    cleanupWs(ws2)
  } finally { stub.server.close() }
})

// --- T-2 Prompt isolation ----------------------------------------------------
test('T-2 declined wire prompt has zero phase/task-context leakage; governed control keeps AGENTS verbatim', async () => {
  const stub = await startStub('nehanda', [{ content: 'ok' }])
  try {
    const ws = makeWs()
    const rt = makeRt(ws, 'nehanda', stub.url)
    const { io } = makeIo()
    await runUserTurn(ws.db, rt, 'summarize fixture.txt', io, { skipSdlcPrompt: true })
    assert.ok(stub.requests.length >= 1)
    for (const r of stub.requests) {
      const sys = (r.body.messages || []).filter(m => m.role === 'system').map(m => m.content).join('\n')
      assert.ok(!sys.includes('[CURRENT PHASE:'), 'banner leaked')
      assert.ok(!sys.includes('[TASK CONTEXT'), 'task-context leaked')
      assert.ok(!sys.includes('Rule 0'), 'AGENTS rule leaked')
      assert.ok(!sys.includes('[ISSUE WORKFLOW POLICY]'))
      assert.ok(!sys.includes('[RECORDED ISSUE]'))
      assert.ok(sys.includes('[SDLC DISABLED]'))
      assert.ok(sys.includes('SEARCH/REPLACE'))
    }
    // Governed control: buildSystemPrompt WITHOUT the declined flag keeps
    // the workspace instructions verbatim and the issue policy present.
    const governed = buildSystemPrompt(ws.dir, 'nehanda', 'm', 'idle', ws && rt.onaInstructions, null, { task_domain: 'code_review', task_scope: 'single_file', requires_domain_context: false }, {})
    assert.ok(governed.includes('[CURRENT PHASE:'))
    assert.ok(governed.includes('[ISSUE WORKFLOW POLICY]'))
    assert.ok(!governed.includes('[SDLC DISABLED]'))
    assert.ok(governed.includes('[TASK CONTEXT'))
    cleanupWs(ws)
  } finally { stub.server.close() }
})

// --- T-3 Core replay: 8 reads + 2500-token Write + closing -------------------
test('T-3 eight reads + large Write + closing summary under strict 32768', async () => {
  const fileBody = Array.from({ length: 600 }, (_, i) => `line ${i + 1} alpha beta gamma delta evidence row`).join('\n')
  // ~2500-token Write payload: ~9000 chars of dense prose.
  const bigContent = Array.from({ length: 180 }, (_, i) => `Finding ${i + 1}: the evidence establishes alpha beta gamma delta with citation ${i}`).join('\n')
  assert.ok(bigContent.length > 8000)

  for (const provider of ['nehanda', 'openai_compatible']) {
    const ws = makeWs()
    for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(ws.dir, `src${i}.txt`), fileBody)
    const steps = []
    for (let i = 1; i <= 8; i++) {
      steps.push(provider === 'nehanda'
        ? { content: xmlCall('Read', { file_path: `src${i}.txt` }) }
        : nativeStep('Read', { file_path: `src${i}.txt` }))
    }
    steps.push(provider === 'nehanda'
      ? { content: xmlCall('Write', { file_path: 'report.md', content: bigContent }) }
      : nativeStep('Write', { file_path: 'report.md', content: bigContent }))
    steps.push({ content: 'Wrote report.md from the eight sources.' })
    const stub = await startStub(provider, steps)
    try {
      const rt = makeRt(ws, provider, stub.url)
      const { io, written, printed } = makeIo()
      await runUserTurn(ws.db, rt, 'Read src1..src8 and write report.md summarizing them', io, { skipSdlcPrompt: true })
      // Strict window: stub 400 counter implied by completion + explicit est checks.
      for (const r of stub.requests) {
        assert.ok(r.est <= INPUT_BUDGET, `${provider}: est ${r.est} > ${INPUT_BUDGET}`)
        assert.ok(r.maxTokens >= 4096, `${provider}: max_tokens ${r.maxTokens} < 4096`)
        assert.ok(r.est + r.maxTokens <= CTX)
        // role:'system' only at messages[0] (strict servers 400 otherwise).
        assert.equal(r.body.messages[0]?.role, 'system', `${provider}: first message must be the sole system prompt`)
        assert.ok(r.body.messages.slice(1).every(m => m.role !== 'system'), `${provider}: mid-conversation system message rejected by strict servers`)
      }
      // Post-write closing request carries the user-role nudge naming the path.
      const postWrite = stub.requests[stub.requests.length - 1]
      assert.ok(postWrite.body.messages.slice(1).some(m => m.role === 'user' && String(m.content).includes('[System note: File written to report.md')), `${provider}: post-write nudge must be a role:user note naming the path`)
      const fileText = fs.readFileSync(path.join(ws.dir, 'report.md'), 'utf8')
      assert.equal(fileText, bigContent, `${provider}: file must be byte-identical`)
      assert.ok(written.join('').includes('Wrote report.md'), `${provider}: closing painted`)
      // Deterministic receipt: exact path surfaced independent of model prose.
      assert.ok(printed.join('\n').includes('✓ Written: report.md'), `${provider}: deterministic saved-file receipt missing`)
      assertPaired(ws.db, ws.sessionId)
    } finally { stub.server.close(); cleanupWs(ws) }
  }
})

// --- T-4 Truncated native Write ----------------------------------------------
test('T-4 truncated native Write is fed back with remedy, then clean re-emit lands', async () => {
  const ws = makeWs()
  const truncatedArgs = '{"file_path":"out.md","content":"partial finding alpha be'
  const steps = [
    { toolCalls: [{ name: 'Write', arguments: truncatedArgs }] },
    nativeStep('Write', { file_path: 'out.md', content: 'complete finding alpha beta gamma' }),
    { content: 'done writing' },
  ]
  const stub = await startStub('openai_compatible', steps)
  try {
    const rt = makeRt(ws, 'openai_compatible', stub.url)
    const { io } = makeIo()
    await runUserTurn(ws.db, rt, 'write out.md', io, { skipSdlcPrompt: true })
    const tx = transcriptText(ws.db, ws.sessionId)
    assert.ok(tx.includes('arguments could not be parsed'), 'parse-error feedback missing')
    assert.ok(tx.includes('truncated JSON'))
    assert.ok(tx.includes('Re-emit the complete call'))
    assert.equal(fs.readFileSync(path.join(ws.dir, 'out.md'), 'utf8'), 'complete finding alpha beta gamma')
    assertPaired(ws.db, ws.sessionId)
  } finally { stub.server.close(); cleanupWs(ws) }
})

// --- T-5 Truncated XML Write (brace repair is tagged, not silent) ------------
test('T-5 truncated XML Write cannot execute silently partial', async () => {
  const ws = makeWs()
  // Truncated mid-string: JSON unparseable even after closer-append
  // (unterminated string) -> rejected + fed back; clean re-emit executes.
  const broken = `[TOOL_CALL] {"name": "Write", "arguments": {"file_path": "o.md", "content": "unterminated alpha [/TOOL_CALL]`
  const steps = [
    { content: broken },
    { content: xmlCall('Write', { file_path: 'o.md', content: 'clean content here' }) },
    { content: 'finished' },
  ]
  const stub = await startStub('nehanda', steps)
  try {
    const rt = makeRt(ws, 'nehanda', stub.url)
    const { io } = makeIo()
    await runUserTurn(ws.db, rt, 'write o.md', io, { skipSdlcPrompt: true })
    const tx = transcriptText(ws.db, ws.sessionId)
    assert.ok(tx.includes('could not be parsed'), 'rejected feedback missing')
    assert.equal(fs.readFileSync(path.join(ws.dir, 'o.md'), 'utf8'), 'clean content here')
    // The file on disk must be the clean re-emit — never the partial body.
    assert.ok(!fs.readFileSync(path.join(ws.dir, 'o.md'), 'utf8').includes('unterminated'))
    assertPaired(ws.db, ws.sessionId)
  } finally { stub.server.close(); cleanupWs(ws) }
})

// --- T-6 Alias + unknown -----------------------------------------------------
test('T-6 XML WriteFile aliases to Write; unknown tool rejected pre-prompt with feedback', async () => {
  const ws = makeWs()
  const steps = [
    { content: xmlCall('WriteFile', { path: 'aliased.md', content: 'alias landed' }) },
    { content: xmlCall('Frobnicate', { x: 1 }) },
    { content: 'all done' },
  ]
  const stub = await startStub('nehanda', steps)
  try {
    const rt = makeRt(ws, 'nehanda', stub.url)
    const { io, asks } = makeIo()
    await runUserTurn(ws.db, rt, 'write aliased.md', io, { skipSdlcPrompt: true })
    assert.equal(fs.readFileSync(path.join(ws.dir, 'aliased.md'), 'utf8'), 'alias landed')
    const tx = transcriptText(ws.db, ws.sessionId)
    assert.ok(tx.includes('could not be parsed (unknown tool Frobnicate)'), 'unknown feedback missing')
    // Allow prompt fired only for the real Write, never for Frobnicate.
    assert.ok(asks.some(q => q.includes('Allow Write')), `asks: ${asks.join('|')}`)
    assert.ok(!asks.some(q => q.includes('Frobnicate')))
    assertPaired(ws.db, ws.sessionId)
  } finally { stub.server.close(); cleanupWs(ws) }
})

// --- T-7 Length-finish salvage -----------------------------------------------
test('T-7 length finish salvages with explicit truncation feedback and one retry', async () => {
  const ws = makeWs()
  const steps = [
    { toolCalls: [{ name: 'Write', arguments: '{"file_path":"len.md","content":"cut of' }], finishReason: 'length' },
    nativeStep('Write', { file_path: 'len.md', content: 'salvaged in full' }),
    { content: 'recovered' },
  ]
  const stub = await startStub('openai_compatible', steps)
  try {
    const rt = makeRt(ws, 'openai_compatible', stub.url)
    const { io } = makeIo()
    await runUserTurn(ws.db, rt, 'write len.md', io, { skipSdlcPrompt: true })
    const tx = transcriptText(ws.db, ws.sessionId)
    assert.ok(
      tx.includes('may be truncated') || tx.includes('arguments could not be parsed'),
      'length truncation feedback missing',
    )
    assert.equal(fs.readFileSync(path.join(ws.dir, 'len.md'), 'utf8'), 'salvaged in full')
    assertPaired(ws.db, ws.sessionId)
  } finally { stub.server.close(); cleanupWs(ws) }
})

// --- T-8 Denial --------------------------------------------------------------
test('T-8 Allow denial feeds back, paints a card, writes nothing', async () => {
  const ws = makeWs()
  const steps = [
    { content: xmlCall('Write', { file_path: 'nope.md', content: 'must not land' }) },
    { content: 'Understood, not writing.' },
  ]
  const stub = await startStub('nehanda', steps)
  try {
    const rt = makeRt(ws, 'nehanda', stub.url)
    const { io, toolResults } = makeIo(async () => 'n')
    await runUserTurn(ws.db, rt, 'write nope.md', io, { skipSdlcPrompt: true })
    assert.ok(!fs.existsSync(path.join(ws.dir, 'nope.md')))
    const tx = transcriptText(ws.db, ws.sessionId)
    assert.ok(tx.includes('User denied permission.'))
    assert.ok(toolResults.some(r => r.content.includes('User denied permission.')), 'denial card missing')
    assertPaired(ws.db, ws.sessionId)
  } finally { stub.server.close(); cleanupWs(ws) }

  // Second half (I-12/P-9): with a genuinely non-TTY stdin and no io.ask
  // affordance, mutating tools are denied by default (visible card) —
  // NEHANDA_AUTO_APPROVE=1 is the explicit opt-in.
  const ws2 = makeWs()
  const stub2 = await startStub('nehanda', [
    { content: xmlCall('Write', { file_path: 'headless.md', content: 'must not land headless' }) },
    { content: 'acknowledged' },
  ])
  const prevTTY = process.stdin.isTTY
  const prevEnv = process.env.NEHANDA_AUTO_APPROVE
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true })
    delete process.env.NEHANDA_AUTO_APPROVE
    const rt2 = makeRt(ws2, 'nehanda', stub2.url)
    const h = makeIo()
    h.io.ask = undefined // no bridge: the askHuman non-TTY branch owns the decision
    await runUserTurn(ws2.db, rt2, 'write headless.md', h.io, { skipSdlcPrompt: true })
    assert.ok(!fs.existsSync(path.join(ws2.dir, 'headless.md')), 'non-TTY Write must be denied by default')
    assert.ok(h.printed.join('\n').includes('non-interactive'), 'visible denial notice missing')
    assert.ok(h.toolResults.some(r => r.content.includes('User denied permission.')))
    assertPaired(ws2.db, ws2.sessionId)
  } finally {
    Object.defineProperty(process.stdin, 'isTTY', { value: prevTTY, configurable: true })
    if (prevEnv === undefined) delete process.env.NEHANDA_AUTO_APPROVE; else process.env.NEHANDA_AUTO_APPROVE = prevEnv
    stub2.server.close(); cleanupWs(ws2)
  }
})

// --- T-9 Abort mid-batch pairing ---------------------------------------------
test('T-9 abort mid-batch pairs the remainder; next request validates', async () => {
  const ws = makeWs()
  const ac = new AbortController()
  let requestCount = 0
  const steps = [
    {
      toolCalls: [
        { name: 'Read', arguments: JSON.stringify({ file_path: 'a.txt' }) },
        { name: 'Read', arguments: JSON.stringify({ file_path: 'b.txt' }) },
      ],
      onRequest: () => { requestCount++ },
    },
    { content: 'second turn answer' },
  ]
  fs.writeFileSync(path.join(ws.dir, 'a.txt'), 'alpha')
  fs.writeFileSync(path.join(ws.dir, 'b.txt'), 'beta')
  const stub = await startStub('openai_compatible', steps)
  try {
    const rt = makeRt(ws, 'openai_compatible', stub.url)
    rt.signal = ac.signal
    const { io } = makeIo(async (q) => {
      // Abort during the first execution's prompt window: cancel remainder.
      ac.abort()
      const e = new Error('aborted'); e.name = 'AbortError'; throw e
    })
    // Reads are auto-allowed (no prompt) — force an ask by using Write batch instead.
    // Rebuild: batch of two Writes; abort on first Allow.
    stub.requests.length = 0
    const steps2 = [
      {
        toolCalls: [
          { name: 'Write', arguments: JSON.stringify({ file_path: 'w1.md', content: 'one' }) },
          { name: 'Write', arguments: JSON.stringify({ file_path: 'w2.md', content: 'two' }) },
        ],
      },
      { content: 'after abort turn' },
    ]
    void steps2 // exercised via fresh stub below for a clean script
    const stub2 = await startStub('openai_compatible', [
      {
        toolCalls: [
          { name: 'Write', arguments: JSON.stringify({ file_path: 'w1.md', content: 'one' }) },
          { name: 'Write', arguments: JSON.stringify({ file_path: 'w2.md', content: 'two' }) },
        ],
      },
      { content: 'after abort turn' },
    ])
    try {
      const rt2 = makeRt(ws, 'openai_compatible', stub2.url)
      const ac2 = new AbortController()
      rt2.signal = ac2.signal
      const h = makeIo(async () => { ac2.abort(); const e = new Error('aborted'); e.name = 'AbortError'; throw e })
      let threw = false
      try { await runUserTurn(ws.db, rt2, 'write both', h.io, { skipSdlcPrompt: true }) } catch { threw = true }
      assert.ok(threw, 'abort must propagate')
      assertPaired(ws.db, ws.sessionId)
      // Next turn: fresh signal; stub pairing validation = every tool_call
      // in history has a following tool result (Paired assert) and the
      // request goes through (no 400 from the stub).
      const rt3 = makeRt(ws, 'openai_compatible', stub2.url)
      const h3 = makeIo()
      await runUserTurn(ws.db, rt3, 'continue please', h3.io, { skipSdlcPrompt: true })
      assert.ok(h3.written.join('').includes('after abort turn'))
      assertPaired(ws.db, ws.sessionId)
    } finally { stub2.server.close() }
  } finally { stub.server.close(); cleanupWs(ws) }
})

// --- T-10 Loop degeneration guard --------------------------------------------
test('T-10 duplicate reads are blocked and forced synthesis converges', async () => {
  const ws = makeWs()
  fs.writeFileSync(path.join(ws.dir, 'same.txt'), 'evidence body '.repeat(50))
  const readStep = () => nativeStep('Read', { file_path: 'same.txt' })
  // Step 4 is the forced-synthesis turn: only Write/Edit are offered
  // (asserted via the recorded request), and the stub lands the deliverable.
  const synthStep = nativeStep('Write', { file_path: 'synth.md', content: 'synthesized deliverable' })
  const steps = [readStep(), readStep(), readStep(), readStep(), synthStep, { content: 'synthesis complete' }]
  const stub = await startStub('openai_compatible', steps)
  try {
    const rt = makeRt(ws, 'openai_compatible', stub.url)
    const { io, toolResults } = makeIo()
    await runUserTurn(ws.db, rt, 'read same.txt and write synth.md', io, { skipSdlcPrompt: true })
    assert.ok(toolResults.some(r => r.content.includes('Repeated identical')), `blocker missing: ${toolResults.map(r => r.content).join('|')}`)
    // Forced-synthesis restriction actually engaged: the LAST request
    // (the one that executed the Write) offered only Write/Edit tools.
    const writeIdx = stub.requests.map((r, i) => ((r.body.tools || []).some(t => t.function?.name === 'Write') ? i : -1)).filter(i => i >= 0).pop()
    const offeredNames = (stub.requests[writeIdx]?.body.tools || []).map(t => t.function?.name)
    assert.deepEqual([...new Set(offeredNames)].sort(), ['Edit', 'Write'], `forced-synthesis tools: ${offeredNames.join(',')}`)
    assert.equal(fs.readFileSync(path.join(ws.dir, 'synth.md'), 'utf8'), 'synthesized deliverable')
    assert.ok(stub.requests.length < 10, `requests ${stub.requests.length}`)
    assertPaired(ws.db, ws.sessionId)
  } finally { stub.server.close(); cleanupWs(ws) }
})

// --- T-11 Context exhaustion convergence -------------------------------------
test('T-11 exhaustion converges inside budget and never ships over-budget', async () => {
  const ws = makeWs()
  // Seed: user + 10 huge tool results (~19k chars each) + newest ~40k chars.
  appendEntry(ws.db, ws.sessionId, 'user', makeUserPayload('seeded exhaustion probe'))
  for (let i = 0; i < 10; i++) {
    appendEntry(ws.db, ws.sessionId, 'assistant', makeAssistantPayload([{ type: 'tool_use', id: `seed-${i}`, name: 'Read', input: { file_path: `s${i}.txt` } }]))
    appendEntry(ws.db, ws.sessionId, 'tool_result', makeToolResultPayload(`seed-${i}`, `Read s${i}.txt: 400 lines.\n---\n` + 'x'.repeat(19000), false), `seed-${i}`)
  }
  appendEntry(ws.db, ws.sessionId, 'assistant', makeAssistantPayload([{ type: 'tool_use', id: 'seed-new', name: 'Read', input: { file_path: 'big.txt' } }]))
  appendEntry(ws.db, ws.sessionId, 'tool_result', makeToolResultPayload('seed-new', 'Read big.txt: 900 lines.\n---\n' + 'y'.repeat(40000), false), 'seed-new')
  const stub = await startStub('nehanda', [{ content: 'exhaustion survived' }])
  try {
    const rt = makeRt(ws, 'nehanda', stub.url)
    const { io } = makeIo()
    await runUserTurn(ws.db, rt, 'summarize the seeded evidence', io, { skipSdlcPrompt: true })
    assert.ok(stub.requests.length >= 1, 'a (fitted) request must be sent, never a doomed one')
    for (const r of stub.requests) {
      assert.ok(r.est <= INPUT_BUDGET, `est ${r.est} > ${INPUT_BUDGET}`)
      assert.ok(r.est + r.maxTokens <= CTX)
    }
  } finally { stub.server.close(); cleanupWs(ws) }
})

// --- T-12 Provider 400 overflow retry ----------------------------------------
test('T-12 provider overflow 400 retries exactly once and completes', async () => {
  const ws = makeWs()
  const steps = [
    { errorStatus: 400, errorBody: 'This model\'s maximum context length is 32768 tokens. However, you requested 8192 output tokens and your prompt contains at least 30000 input tokens' },
    { content: 'recovered after overflow retry' },
  ]
  const stub = await startStub('nehanda', steps)
  try {
    const rt = makeRt(ws, 'nehanda', stub.url)
    const { io, printed, written } = makeIo()
    await runUserTurn(ws.db, rt, 'hello', io, { skipSdlcPrompt: true })
    assert.ok(printed.join('\n').includes('overflow'), 'retry notice missing')
    assert.ok(written.join('').includes('recovered after overflow retry'))
    assert.equal(stub.requests.length, 2, `expected exactly 2 requests, got ${stub.requests.length}`)
  } finally { stub.server.close(); cleanupWs(ws) }
})

// --- T-13 Governed regression --------------------------------------------------
test('T-13 governed prompts byte-identical shape; explore gate still resolves', async () => {
  const ws = makeWs()
  // Governed idle prompt (no declined flag) — snapshot-shape asserts only
  // (no source-text grep): the builder output carries the issue policy,
  // task context, and no SDLC-disabled marker.
  const withIntent = buildSystemPrompt(ws.dir, 'nehanda', 'm', 'idle', '# AGENTS body [CURRENT PHASE: 1]', null, { task_domain: 'code_review', task_scope: 'single_file', requires_domain_context: false }, { issue: { number: 66, url: 'u', file: 'f' } })
  assert.ok(withIntent.includes('[CURRENT PHASE:'))
  assert.ok(withIntent.includes('[TASK CONTEXT'))
  assert.ok(withIntent.includes('[ISSUE WORKFLOW POLICY]'))
  assert.ok(withIntent.includes('[RECORDED ISSUE]'))
  assert.ok(!withIntent.includes('[SDLC DISABLED]'))
  // Explore prompt shape unchanged (phase builder) and carries no declined marker.
  const explore = buildSystemPrompt(ws.dir, 'nehanda', 'm', 'explore', '# AGENTS', null, null, {})
  assert.ok(!explore.includes('[SDLC DISABLED]'))
  assert.ok(explore.length > 0)
  // A governed-accept turn still flips idle -> explore via the in-turn gate.
  const stub = await startStub('nehanda', [{ content: 'explore prose' }])
  try {
    const rt = makeRt(ws, 'nehanda', stub.url)
    const { io, asks } = makeIo(async () => 'y')
    await runUserTurn(ws.db, rt, 'investigate the handler', io)
    assert.equal(asks.length, 1)
    assert.equal(getPhase(ws.db, ws.conversationId), 'explore')
  } finally { stub.server.close() }
  cleanupWs(ws)
})
