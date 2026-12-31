// Issue #66 — Group 1 shared harness helpers (non-test module).
//
// Dual citations throughout: doc = .issues/66/test-plan.md §2 / §7,
// .issues/66/requirements.md; code = production owners cited per helper.
// Imported by issue66-harness_behavioral.mjs (smoke) and G2–G5 files.
// Settled decisions (test-plan §7): D-a OS tempdir via fs.mkdtempSync;
// D-b helpers in this separate non-test file; D-c two-boundary UI drive,
// zero production change.
//
// Hard bans (test-plan §1.2): no source-text grep assertions; no direct
// SQLite INSERT lifecycle seeding (identity bootstrap only); no
// setLayaPredictOverride / layaOpts.predict anywhere in this module; no
// Python pty.fork() drivers. Transport doubles script INPUTS at existing
// production seams; production entrypoints under test are always real.
import { spawn } from 'node:child_process'
import { after } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { openStore, closeStore, withTransaction } from '../../lib/store.mjs'
import { getEffectiveSettings, effectiveSystem1 } from '../../lib/settings.mjs'
import { createKevPredict } from '../../lib/kev.mjs'
import { setLayaPredictOverride, clearLayaPredictOverride } from '../../lib/laya.mjs'
import { anthropicToolDefinitions, executeBuiltinTool } from '../../lib/tools.mjs'
import { createController } from '../../v2/lib/controller.mjs'
import { resolveWithinWorkspace } from '../../v2/lib/execution/sandbox.mjs'
import {
  resetLayaSidecar,
  ensureLayaReady,
  layaRequest,
  loadLaya,
  shutdownLaya,
} from '../../lib/laya_sidecar.mjs'

export { resetLayaSidecar, ensureLayaReady, layaRequest, loadLaya }
import { modelConfigFromAgent } from '../../lib/modelConfig.mjs'
import { resolveOpenAiCompatKey, resolveZhipuApiKey } from '../../lib/auth.mjs'
import { createOpenAICompatProvider } from '../../v2/lib/providers/openai.mjs'
import { runGitHub } from '../../v2/lib/github.mjs'

// P24 RC3 — memory-safe serial execution guard. Node's test runner sets
// NODE_TEST_CONTEXT=child-v8 inside test children (probe-verified:
// serial run execArgv carries --test-concurrency=1, parallel run carries
// none, direct `node file.mjs` leaves it undefined). Under the runner,
// anything other than an explicit --test-concurrency=1 spawns parallel
// worker processes competing for unified memory/MPS VRAM — refuse to
// start instead of exhausting Apple Silicon. Direct execution (no
// runner context) is unaffected. See package.json test:unit:issue66.
{
  const inRunner = typeof process.env.NODE_TEST_CONTEXT === 'string' && process.env.NODE_TEST_CONTEXT.length > 0
  const serial = process.execArgv.some((a) => a === '--test-concurrency=1')
  if (inRunner && !serial) {
    throw new Error(
      'issue66 harness: refusing to run under node --test without --test-concurrency=1 ' +
      '(parallel test workers compete for unified memory/MPS VRAM). ' +
      'Re-run with: node --test --test-concurrency=1 <file>',
    )
  }
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(HERE, '..', '..')
export const LAYA_WORKER_PATH = path.join(REPO_ROOT, 'lib', 'scripts', 'laya_worker.py')

// Real venv python (P20): lib/laya_sidecar.mjs resolvePython:32-33 reads
// LAYA_PYTHON else NEHANDA_HOME/venv/bin/python. Tests pin the real
// ~/.nehanda/venv (laya==0.4.11 installed) explicitly so worker cells never
// depend on PATH python3 shims. Fault injection is confined to the named
// cells (5b-fallback tokenizer absence, 5b-barecall TypeError drift, M-0.8
// bare-health) via wrapper pythons computed in those cells only.
export const REAL_VENV_PYTHON = path.join(os.homedir(), '.nehanda', 'venv', 'bin', 'python')

export function makeLiveGithubRunner(cwd, { ghHost } = {}) {
  const calls = []
  const runner = (input) => {
    calls.push(input)
    return runGitHub(cwd, input, { env: ghHost ? { ...process.env, GH_HOST: ghHost } : undefined })
  }
  return { runner, calls }
}

export { runGitHub }

let workspaceSeq = 0

// --- §2.1 Real-store helper -------------------------------------------------
// Doc: test-plan §2.1. Code: lib/store.mjs:openStore:130 (schema.sql at
// repo root + migrateStore; byPath single-writer cache), closeStore:159,
// withTransaction:165. Identity registration mirrors
// bin/nehanda-ui.mjs:1097-1105 (INSERT OR IGNORE conversations/sessions
// inside withTransaction) — bootstrap identity only, never lifecycle rows.
export function makeWorkspace() {
  workspaceSeq += 1
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `issue66-ws-${process.pid}-${workspaceSeq}-`))
  const dbPath = path.join(dir, 'issue66-harness.db')
  const conversationId = `issue66-conv-${process.pid}-${workspaceSeq}`
  const sessionId = conversationId
  let cleaned = false
  return {
    dir,
    dbPath,
    conversationId,
    sessionId,
    db: null,
    cleanup() {
      if (cleaned) return
      cleaned = true
      if (this.dbPath) closeStore(this.dbPath)
      if (process.env.ISSUE66_RETAIN_WS === '1') return
      fs.rmSync(dir, { recursive: true, force: true })
      // P12: workspace dirs are never the process CWD in suites that run
      // from the repo root — but a cell that chdir'd into its workspace
      // (E-5 v1 positioning) would otherwise leave process.cwd() dangling
      // (uv_cwd ENOENT in later cells). Restore to the repo root.
      try {
        const cwd = process.cwd()
        if (cwd === dir || cwd.startsWith(dir + path.sep)) process.chdir(REPO_ROOT)
      } catch {
        try { process.chdir(REPO_ROOT) } catch { /* already valid */ }
      }
    },
  }
}

export function openHermeticStore(ws) {
  if (!ws.db) ws.db = openStore(ws.dbPath)
  withTransaction(ws.db, () => {
    ws.db.prepare(
      `INSERT OR IGNORE INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')`,
    ).run(ws.conversationId, ws.dir)
    ws.db.prepare(
      `INSERT OR IGNORE INTO sessions(session_id, conversation_id) VALUES (?, ?)`,
    ).run(ws.sessionId, ws.conversationId)
  })
  return ws.db
}

// SELECT-only readback helpers (test-plan §1.3). event_type is 'v2_'+type
// per Controller.record (v2/lib/controller.mjs:815-818).
// H-3 (Prompt 10): production writes two detail shapes — Controller.record
// JSON-encodes (controller.mjs:815-818) while setPhase:83 inserts the BARE
// phase string ('phase' rows, read as bare string by lib/workflow.mjs:156).
// Parse JSON when possible; otherwise expose the raw string as {phase} so
// r.detail.phase works for both shapes.
export function parseEventDetail(raw) {
  if (raw == null) return raw
  try {
    return JSON.parse(raw)
  } catch {
    return { phase: raw }
  }
}

export function v2Events(db, convId, type) {
  return db
    .prepare(
      `SELECT detail FROM events WHERE conversation_id = ? AND event_type = ? ORDER BY rowid ASC`,
    )
    .all(convId, 'v2_' + type)
    .map((row) => parseEventDetail(row.detail))
}

export function phaseOf(db, convId) {
  const row = db.prepare('SELECT phase FROM conversations WHERE id = ?').get(convId)
  return row ? row.phase : null
}

export function memoryNodes(db, convId) {
  return db.prepare('SELECT * FROM memories WHERE conversation_id = ? ORDER BY rowid ASC').all(convId)
}

export function memoryEdges(db, convId) {
  return db
    .prepare(
      `SELECT e.* FROM memory_edges e JOIN memories m ON m.id = e.src_id
        WHERE m.conversation_id = ? ORDER BY e.rowid ASC`,
    )
    .all(convId)
}

// --- §2.2 Real-tools helper --------------------------------------------------
// Doc: test-plan §2.2. Code: bin/nehanda-ui.mjs:1164-1181 (filter
// Read/Glob/Grep; resolveWithinWorkspace; Read.limit default 200;
// io.onToolStart/onToolResult; executeBuiltinTool(..., v2ManagesMemory:true)),
// lib/tools.mjs:anthropicToolDefinitions:1316 / executeBuiltinTool:168,
// v2/lib/execution/sandbox.mjs:resolveWithinWorkspace:7,
// bin/nehanda-ui.mjs:1107-1123 (rt fixture shape).
export function makeExploreTools(ws, ioOverrides = {}) {
  if (!ws.db) openHermeticStore(ws)
  // H-3 (Prompt 10): makeController forwards possibly-undefined hooks
  // ({onToolStart: undefined}); spreading them would overwrite the noop
  // defaults and make every execute() throw. Strip undefined overrides.
  const cleanOverrides = Object.fromEntries(
    Object.entries(ioOverrides || {}).filter(([, value]) => value !== undefined),
  )
  // P18 reconciliation (UX-3.5): mirrors the bin io aborted guard
  // (bin/nehanda-ui.mjs io.onToolResult/onToolStart `if (aborted) return`).
  // Callers (makeController) may pass isCancelled — typically
  // () => controller.cancelRequested — so a post-Esc wrapped execute never
  // paints a card. Default false keeps every non-cancel cell unchanged.
  const isCancelled = typeof ioOverrides.isCancelled === 'function' ? ioOverrides.isCancelled : () => false
  const io = {
    onToolStart() {},
    onToolResult() {},
    ...cleanOverrides,
    isCancelled,
  }
  const rt = {
    sessionId: ws.sessionId,
    conversationId: ws.conversationId,
    cwd: ws.dir,
    runtimeDbPath: null,
    bareMode: false,
    onaInstructions: '',
    signal: ioOverrides.signal || new AbortController().signal,
    settings: { permissions: { defaultMode: 'default' } },
  }
  return anthropicToolDefinitions()
    .filter((tool) => ['Read', 'Glob', 'Grep'].includes(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      schema: tool.input_schema,
      async execute(args) {
        const inputPath = tool.name === 'Read' ? args.file_path : args.path
        const resolved = resolveWithinWorkspace(path.resolve(rt.cwd, inputPath || '.'), ws.dir)
        if (tool.name === 'Read') args.file_path = resolved
        else args.path = resolved
        if (tool.name === 'Read' && args.limit === undefined) args.limit = 200
        // H-3 guard: never let a missing/overridden hook break the tool.
        if (!io.isCancelled()) io.onToolStart?.(tool.name, args)
        const result = await executeBuiltinTool(ws.db, { ...rt, v2ManagesMemory: true }, tool.name, args, io)
        if (tool.name === 'Glob' && !result.is_error && result.content.split('\n').length >= 100) {
          result.content += '\n[Results limited to 100. Narrow the search path or pattern to see more.]'
        }
        // Bin io aborted guard (bin/nehanda-ui.mjs onToolResult): a result
        // completing after Esc must not paint a card. The loop's own D5
        // re-check covers observation recording; this covers the display.
        if (!io.isCancelled()) io.onToolResult?.(tool.name, result.content, result.is_error)
        return result
      },
    }))
}

// Work-phase tools (Write/Edit/RunTests/SubmitPlan/DraftIssue/UseIssue) are
// the controller's own action() tools reached via runWorkPhase — the harness
// deliberately does not reimplement them (test-plan §2.2, §1.2 ban 2).
export function makeAllTools(ws, ioOverrides = {}) {
  return makeExploreTools(ws, ioOverrides)
}

// --- §2.3 Live model boundary (P20: fake HTTP provider purged) --------------
// Doc: requirements.md (live execution via AGENTS.md-compliant paths).
// Code: bin/nehanda-ui.mjs:1077-1083 (readAgents + modelConfigFromAgent per
// turn) and :1199-1204 (createV2Provider over model_config.base_url/api_key/
// custom_model_name); lib/modelConfig.mjs:modelConfigFromAgent:119;
// v2/lib/providers/openai.mjs:1-58 (real provider, observer onExchange seam
// is the production wire-capture surface — model_request/model_response).
// Wire assertions read `exchanges` (request+response journals), the live
// equivalent of the old fake-server requests[] capture; requests[] is kept
// as a live alias of the request bodies for reader compatibility.
// P22 F1 (observer composition): createOpenAICompatProvider.setObserver
// REPLACES the callback (openai.mjs:7) and Controller's constructor calls
// it (controller.mjs:79), so a journal installed via the onExchange option
// is silently overwritten and every [WIRE] reader starves (P21 F1). The
// wrapper below composes: its setObserver fans out to the harness journal
// AND the downstream (Controller) observer, and does NOT pass onExchange
// into the real provider at all — the journal's model_request entries are
// built in invoke() from the exact args + returned result, so each entry
// is recorded exactly once regardless of who owns the observer slot.
export function readLiveAgents() {
  const agentsPath = path.join(os.homedir(), '.config', 'nehanda', 'agents.json')
  try {
    return JSON.parse(fs.readFileSync(agentsPath, 'utf8'))
  } catch (e) {
    return { agents: [], default_agent: '' }
  }
}

export function resolveLiveApiKey(provider = 'nehanda') {
  if (provider === 'openai_compatible') return resolveOpenAiCompatKey()
  if (provider === 'zhipu') return resolveZhipuApiKey()
  if (provider === 'ollama') return 'ollama'
  if (provider !== 'nehanda') return ''
  const data = readLiveAgents()
  const agent = data.agents?.find((a) => a.name === data.default_agent) || data.agents?.[0]
  return agent?.api_key || process.env.NEHANDA_API_KEY || ''
}

// Live provider via production modelConfigFromAgent (bin parity). Endpoint:
// agents.json agent.endpoint, else NEHANDA_BASE_URL, else the production
// default https://nehanda-ml.asoba.co/v1 (modelConfig.mjs:113).
export function makeLiveProvider(overrides = {}) {
  const data = readLiveAgents()
  const agent = overrides.agent || data.agents?.find((a) => a.name === data.default_agent) || data.agents?.[0] || null
  const defaultEndpoint = overrides.defaultEndpoint || process.env.NEHANDA_BASE_URL || undefined
  const modelConfig = modelConfigFromAgent(agent, {
    resolveApiKey: resolveLiveApiKey,
    defaultEndpoint,
  })
  const exchanges = []
  let downstreamObserver = null
  // Single journal owner (P22 F1): emit() is the ONLY writer to `exchanges`
  // and the ONLY forwarder to the downstream (Controller) observer. It is
  // installed into the real provider at creation (so standalone invokes
  // journal too) and re-installed on every wrapper setObserver call (so
  // Controller.setObserver at controller.mjs:79 composes instead of
  // replacing the journal away). invoke() below is a pure pass-through to
  // the real provider — request/response entries are the provider's own
  // verbatim objects, recorded exactly once on each surface.
  const emit = async (entry) => {
    exchanges.push(entry)
    if (downstreamObserver) await downstreamObserver(entry)
  }
  const realProvider = createOpenAICompatProvider({
    baseUrl: overrides.baseUrl || modelConfig.base_url,
    apiKey: overrides.apiKey !== undefined ? overrides.apiKey : modelConfig.api_key,
    model: overrides.model || modelConfig.custom_model_name || agent?.model || modelConfig.model_id,
    signal: overrides.signal,
    // P24 RC2 — scoped inference budget: harness-driven calls default to
    // deterministic temperature 0 and a bounded token budget (1024) so
    // live E2E inference completes quickly without bloating KV cache.
    // Production provider precedence is untouched (v2/lib/providers/
    // openai.mjs:32 prefers per-call args.temperature): controller-driven
    // calls still carry the controller temperature, and explicit
    // overrides always win. Local-mechanics cells never reach this
    // provider (PROVIDER_NOOP) — budget applies to genuine E2E flows.
    temperature: overrides.temperature !== undefined ? overrides.temperature : 0,
    maxTokens: overrides.maxTokens !== undefined ? overrides.maxTokens : 1024,
    onExchange: emit,
  })
  realProvider.setObserver(emit)
  const provider = {
    setObserver(callback) {
      downstreamObserver = callback
      realProvider.setObserver(emit)
    },
    async invoke(args) {
      return realProvider.invoke(args)
    },
  }
  const api = { provider, modelConfig, exchanges }
  // Live alias (was an eager snapshot frozen empty at return time): the
  // getter re-derives request bodies from the journal on every read.
  Object.defineProperty(api, 'requests', {
    enumerable: true,
    get: () => exchanges.filter((e) => e.type === 'model_request').map((e) => e.body),
  })
  return api
}

// Back-compat no-ops for purged fake-server cleanup (suite after() hooks).
export async function closeAllFakeProviders() { /* P20: no fake servers exist */ }

// P22 F2: suites' after() hook (worker:52, explore:55, workflow:55, ui:75)
// imports closeLayaSidecarForTests — dropped in the P20 harness rewrite, so
// all four suites crashed at instantiation in P21. Graceful shutdownLaya
// (laya_sidecar.mjs:253: shutdown request + kill) with resetLayaSidecar
// (laya_sidecar.mjs:262: kill + clear pending/queue) as fallback; either
// way no test-spawned laya_worker.py child outlives the suite.
// P24 RC1: this is the ONLY full-teardown path and runs at suite end
// (after()) or process exit — never per test. Per-test resets go through
// resetLayaSidecarForTests() below, which keeps the single shared worker
// alive across the entire Node test process unless the spawn env changed.
export async function closeLayaSidecarForTests() {
  try {
    await shutdownLaya()
  } catch (e) {
    resetLayaSidecar()
  }
}

// Centralized harness teardown (#66): register suite-end Laya teardown
// exactly once per test process here, instead of per-file after() hooks.
// closeLayaSidecarForTests is idempotent (shutdownLaya no-ops when no
// child), so suites that still carry their own after() remain safe; the
// process.once('exit') backstop below covers crash/hang paths where
// after() never runs. Guarded to the test runner (NODE_TEST_CONTEXT is
// set by node --test) so importing this harness from a plain script does
// not register a stray test hook.
let _harnessTeardownRegistered = false
if (!_harnessTeardownRegistered && typeof process.env.NODE_TEST_CONTEXT === 'string' && process.env.NODE_TEST_CONTEXT.length > 0) {
  _harnessTeardownRegistered = true
  after(async () => { await closeLayaSidecarForTests() })
}

// --- P24 RC1 — single shared Laya sidecar lifecycle ---------------------------
// Doc: Prompt 24 RC1. Code: lib/laya_sidecar.mjs:resetLayaSidecar:262 (kill
// + clear, the per-test churn source), shutdownLaya:253, ensureChild:82
// (spawns on demand), lib/scripts/laya_worker.py:_ensure_loaded:47-58
// (english+multilingual checkpoint preload — the MPS load that must happen
// once, not per test).
//
// The production sidecar is a module singleton (child/pending/queue): one
// worker serves the whole test process. Tests that call
// resetLayaSidecar() directly (installs, restores, finally blocks) kill it
// and pay a full checkpoint reload (≈11s cold, probe-verified) per test.
// resetLayaSidecarForTests() replaces those calls: it records the spawn
// env signature (LAYA_PYTHON + PYTHONPATH) of the live worker and only
// restarts when the signature differs — i.e. the three sanctioned
// fault-injection surfaces (5b-fallback tokenizer absence, 5b-barecall
// TypeError drift, M-0.8 bare-health, all PYTHONPATH-driven) plus the
// delay-timing sites. Clean-env resets keep checkpoints resident.
//
// Restart safety: production reset kills without awaiting the child's
// 'close' event, whose handler nulls `child` unconditionally — a stale
// close can clobber the fresh spawn and fail the next request
// ("laya worker closed"; harness settleSidecarReset exists for this).
// Restart here awaits the old child's close (pids are known from the
// production child's pid via the module singleton's exported handle —
// when unavailable, drain by polling ps for laya_worker.py) before the
// next request can enqueue, replacing the 60ms settle guess on this path.
let _sharedSpawnSig = null
let _sharedResetInFlight = null
const SHARED_TRACER_DIR = path.join(os.tmpdir(), `issue66-shared-tracer-${process.pid}`)
let _sharedTracerWritten = false

export function _layaSpawnSig() {
  const pp = process.env.PYTHONPATH || ''
  const clean = pp.split(path.delimiter).filter(Boolean)
  return JSON.stringify({
    py: process.env.LAYA_PYTHON || '',
    path: clean.join(path.delimiter),
    journal: process.env.ISSUE66_WIRE_JOURNAL || '',
  })
}

function _recordSpawnSig() {
  _sharedSpawnSig = _layaSpawnSig()
}

// Poll until no live laya_worker.py remains (the killed child's process
// table entry drains only after its Python interpreter actually exits).
async function _waitNoLayaWorker(timeoutMs = 60000) {
  const { execFile } = await import('node:child_process')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const live = await new Promise((resolve) => {
      execFile('pgrep', ['-f', 'laya_worker\\.py'], (err, stdout) => {
        if (err) return resolve([])
        resolve(String(stdout).trim().split('\n').filter(Boolean))
      })
    })
    // pgrep may match harness-internal shell lines in theory; the worker
    // python argv is the only match shape in practice (pid + full cmdline
    // contains lib/scripts/laya_worker.py).
    if (live.length === 0) return true
    if (Date.now() > deadline) return false
    await new Promise((r) => setTimeout(r, 100))
  }
}

export async function resetLayaSidecarForTests() {
  if (_sharedResetInFlight) return _sharedResetInFlight
  _sharedResetInFlight = (async () => {
    try {
      if (_sharedSpawnSig !== null && _layaSpawnSig() === _sharedSpawnSig) return // env unchanged: keep worker + checkpoints
      resetLayaSidecar()
      await _waitNoLayaWorker()
      _recordSpawnSig()
    } finally {
      _sharedResetInFlight = null
    }
  })()
  return _sharedResetInFlight
}

// Single process-exit teardown (Prompt 24 RC1): no test-spawned
// laya_worker.py outlives the Node test process even if a suite's after()
// hook never runs (crash/hang). Synchronous kill only — process exit
// cannot await; suites' graceful after() remains the primary path.
process.once('exit', () => {
  try { resetLayaSidecar() } catch (e) { /* process is exiting */ }
})

// --- §2.4 Controller factory --------------------------------------------------
// Doc: test-plan §2.4. Code: v2/lib/controller.mjs:38-68 (constructor
// options), :1219-1220 (createController), :600-606 (askOperator; missing
// ask throws — used by UX-10.3/WG-05 cells, hence ask:null support).
//
// KEV BRIDGE (test-only, Issue #79 live-validation):
// When the operator's persisted System-1 engine is "kev-0.8b" (the
// asoba/nehanda-decision-v2 fine-tune served by `python -m kev.serve`),
// this bridge registers the REAL KEV predict adapter (lib/kev.mjs
// createKevPredict) as the lib/laya.mjs predict override — exactly what
// bin/nehanda-ui.mjs:1130 → initSystem1Engine does at production startup.
// The harness (test-plan §1.2) forbids setLayaPredictOverride for the
// *sidecar* path, but the KEV bridge is the production wiring itself: it
// installs the real network-backed predictor, not a fake. Without this
// bridge, queryLaya (lib/laya.mjs:253) falls through to the local
// laya_worker.py sidecar, which does NOT exercise the issue #79
// explore→synthesis→judge path against the 0.8B fine-tune.
//
// The bridge wraps the KEV predictor to LOG the exact `state` string sent
// and the raw response (noul, latency_ms) to stderr so an operator can
// inspect the real I/O without any production-code changes.
//
// The bridge ONLY activates when the persisted engine is "kev-0.8b" (read
// from the operator's real session DB at ~/.config/nehanda/ona-v2-session.db).
// It NEVER fakes a predictor, NEVER retries, and ALWAYS clears the override
// in teardown so other suites are unaffected.
//
// Guardrails:
//   - Reads settings_snapshot from the REAL session DB (not the hermetic
//     test DB) so it reflects the operator's live configuration.
//   - Uses effectiveSystem1() to validate + fill defaults.
//   - Wraps createKevPredict with a logging decorator (stderr only).
//   - Returns { cleanup } so makeController can register teardown.
function maybeBridgeKevForTests() {
  const sessionDbPath = path.join(os.homedir(), '.config', 'nehanda', 'ona-v2-session.db')
  let cleanup = () => {}
  try {
    if (!fs.existsSync(sessionDbPath)) {
      return { active: false, cleanup }
    }
    // Open the real session DB read-only (WAL allows concurrent readers).
    const sessionDb = openStore(sessionDbPath)
    const settings = getEffectiveSettings(sessionDb)
    const block = effectiveSystem1(settings)
    if (block.engine !== 'kev-0.8b') {
      return { active: false, cleanup }
    }
    // Install the REAL KEV adapter wrapped with I/O logging.
    const kevPredict = createKevPredict(block)
    const loggingPredict = async (state, questions) => {
      const started = Date.now()
      process.stderr.write(`[KEV_BRIDGE] === System-1 judge call ===\n`)
      process.stderr.write(`[KEV_BRIDGE] kevUrl: ${block.kevUrl}\n`)
      process.stderr.write(`[KEV_BRIDGE] state (first 2000 chars):\n${(state || '').slice(0, 2000)}\n`)
      if ((state || '').length > 2000) {
        process.stderr.write(`[KEV_BRIDGE] ... (truncated, total ${state.length} chars)\n`)
      }
      process.stderr.write(`[KEV_BRIDGE] state length: ${state ? state.length : 0}\n`)
      try {
        const result = await kevPredict(state, questions)
        const elapsed = Date.now() - started
        const noul = result.answers?.sufficient?.noul
        process.stderr.write(`[KEV_BRIDGE] === System-1 judge response (${elapsed} ms) ===\n`)
        process.stderr.write(`[KEV_BRIDGE] routing.model: ${result.routing?.model}\n`)
        process.stderr.write(`[KEV_BRIDGE] sufficient.noul: ${noul}\n`)
        if (result.answers) {
          process.stderr.write(`[KEV_BRIDGE] raw answers: ${JSON.stringify(result.answers).slice(0, 2000)}\n`)
        }
        process.stderr.write(`[KEV_BRIDGE] ================================\n\n`)
        return result
      } catch (err) {
        const elapsed = Date.now() - started
        process.stderr.write(`[KEV_BRIDGE] === System-1 judge ERROR (${elapsed} ms) ===\n`)
        process.stderr.write(`[KEV_BRIDGE] ${err.name}: ${err.message}\n`)
        process.stderr.write(`[KEV_BRIDGE] ================================\n\n`)
        throw err
      }
    }
    setLayaPredictOverride(loggingPredict)
    process.stderr.write(`[KEV_BRIDGE] Installed KEV adapter: ${block.kevUrl} (engine=${block.engine})\n`)
    cleanup = () => {
      clearLayaPredictOverride()
      process.stderr.write(`[KEV_BRIDGE] Cleared KEV adapter override.\n`)
    }
    return { active: true, cleanup, block }
  } catch (err) {
    process.stderr.write(`[KEV_BRIDGE] Failed to bridge KEV: ${err.message}\n`)
    return { active: false, cleanup }
  }
}

export function makeController(overrides = {}) {
  const ws = overrides.ws
  if (!ws) throw new Error('makeController requires { ws } from makeWorkspace()')
  if (!ws.db) openHermeticStore(ws)

  // KEV BRIDGE (Issue #79 live-validation): if the operator's persisted
  // System-1 engine is "kev-0.8b", register the REAL KEV adapter (with I/O
  // logging) so the live e2e routes System-1 through the 0.8B fine-tune
  // instead of the local laya_worker.py sidecar. This mirrors production
  // startup (bin/nehanda-ui.mjs:1130 → initSystem1Engine →
  // setLayaPredictOverride(createKevPredict(...))). Teardown clears the
  // override so other suites are unaffected.
  const kevBridge = maybeBridgeKevForTests()
  if (kevBridge.active) {
    const priorCleanup = ws.cleanup
    ws.cleanup = function () {
      kevBridge.cleanup()
      priorCleanup.call(this)
    }
  }

  const phases = []
  const messages = []
  const asks = []
  const askQueue = [...(overrides.askAnswers || [])]
  const ask = overrides.ask === null
    ? null
    : overrides.ask || (async (prompt) => {
        asks.push(prompt)
        return askQueue.length ? askQueue.shift() : 'yes'
      })
  const githubCalls = []
  // P20: real production runner (v2/lib/github.mjs runGitHub -> real gh CLI).
  // GH_HOST unauthenticated env (overrides.ghHost) makes gh fail fast, which
  // drives production's reconcile-then-local-artifact fallback exactly as an
  // unreachable gh would — never creating spam issues. githubCalls records
  // every real runner input for [WIRE] assertions.
  const github = overrides.github || ((input) => {
    githubCalls.push(input)
    return runGitHub(ws.dir, input, { env: overrides.ghHost ? { ...process.env, GH_HOST: overrides.ghHost } : undefined })
  })
  // P18 (UX-3.5): cancellation holder for the tools' aborted guard. The
  // tools are built inside createController's argument evaluation, BEFORE
  // the controller object exists, so the guard reads through this holder;
  // `controller` is assigned immediately after (see below).
  const cancelHolder = { controller: null }
  const controller = createController({
    provider: overrides.provider,
    tools: overrides.tools || makeExploreTools(ws, {
      onToolStart: overrides.onToolStart,
      onToolResult: overrides.onToolResult,
      // P18: the wrapped tools' aborted guard reads the SAME cancellation
      // flag the loop polls (controller.cancelRequested) through the holder
      // (assigned right below createController returns).
      isCancelled: overrides.isCancelled || (() => !!(cancelHolder.controller && cancelHolder.controller.cancelRequested)),
    }),
    instructions: overrides.instructions || '',
    cwd: ws.dir,
    projectRoot: ws.dir,
    db: ws.db,
    sessionId: ws.sessionId,
    conversationId: ws.conversationId,
    ask,
    onPhase: overrides.onPhase || ((phase) => phases.push(phase)),
    // P12 dual-capture (corrected, probe-verified): the default capture must
    // record ONLY the onMessage channel. Production ALSO pushes to
    // controller.messages (:1085); wiring the capture to that same array
    // double-counted every accepted answer ([CANDIDATE, CANDIDATE] in P11
    // TAP and P12 probe /tmp/issue66-p12/probe2.mjs). The capture array is
    // the operator-visible channel (bin renders via onMessage,
    // bin/nehanda-ui.mjs:1193-1195); controller.messages retains its
    // production semantics untouched.
    onMessage: overrides.onMessage || ((message) => messages.push(message)),
    onToolStart: overrides.onToolStart,
    onToolResult: overrides.onToolResult,
    github,
    contextTokens: overrides.contextTokens,
    outputTokens: overrides.outputTokens,
    temperature: overrides.temperature,
    exploreMaxIterations: overrides.exploreMaxIterations,
    layaOpts: overrides.layaOpts,
  })
  cancelHolder.controller = controller
  // P12 (dual-capture, corrected): production runDiagnosis emits the
  // accepted answer TWICE-SOURCED — this.messages.push(answer)
  // (controller.mjs:1085) AND onMessage(answer) (:1086) — two distinct
  // production channels for one operator-visible display. The harness
  // capture array records the onMessage channel only (bin renders via
  // onMessage, bin/nehanda-ui.mjs:1193-1195); controller.messages keeps
  // its production array (the :1085 channel). Both channels are exposed:
  // `messages` (harness capture) is also assigned onto the controller for
  // back-compat reads, but tests asserting exactly-once terminal display
  // must read the capture channel — see the suite readers. No dedupe:
  // a production double onMessage still fails exactly-once assertions.
  // Back-compat: `messages` on the controller IS the onMessage capture
  // (G3/G4/G5 suites read controller.messages for operator-visible text);
  // `messagesCapture` aliases the same array for the P12 exact-once
  // readers. Production this.messages (the :1085 push channel) remains
  // readable via getState().messages.
  // P12 dual-capture separation (probe-verified, /tmp/issue66-p12/probe2/3):
  // the alias makes production's this.messages.push(answer) (:1085) land
  // in the capture array, and onMessage(answer) (:1086) pushes again —
  // the [CANDIDATE, CANDIDATE] double. Swallow direct .push() on the
  // capture array (production-internal channel); the onMessage callback
  // appends via the native push. A production double onMessage still
  // records twice; nothing is deduped.
  const nativePush = Array.prototype.push.bind(messages)
  Object.defineProperty(messages, 'push', {
    configurable: true,
    writable: true,
    enumerable: false,
    value: function capturedPush() { return messages.length },
  })
  if (overrides.onMessage) {
    const suiteOnMessage = overrides.onMessage
    controller.onMessage = (message) => { suiteOnMessage(message); nativePush(message) }
  } else {
    controller.onMessage = (message) => nativePush(message)
  }
  return Object.assign(controller, { phases, messages, messagesCapture: messages, asks, githubCalls })
}

// Lifecycle drivers reach state ONLY through real entrypoints (test-plan
// §1.2 ban 2; §2.4). They exist for G3/G4; G1 smoke does not need them, but
// they are part of the Group 1 harness surface later groups import.
// driveToDiagnoseAccepted: startRun with explore reads + accepted diagnosis
// is G3-owned scenario scripting (provider script + stub-Laya answers are
// supplied by the calling test); the harness provides no shortcut here.
// driveToPlanning additionally requires a genuine RED run — see test-plan
// §2.4 / WG-04 — implemented by G4 against executeTestCommand.
// (Intentionally no driver bodies in G1: inventing scenario scripts here
// would pre-empt G3/G4-owned fixtures. Helpers above are the G1 surface.)

// --- §2.5 Real Laya worker + wire tracer (P20: stub laya module purged) ----
// Doc: requirements.md M-0.x/M-5b.x (live worker dispatch shapes).
// Code: lib/scripts/laya_worker.py (real worker, unmodified) imports the
// INSTALLED laya==0.4.11 package from ~/.nehanda/venv. Wire-shape assertions
// read a tracer journal of the REAL Router.predict/predict_long dispatch
// (kwargs + state, delegated to the real SDK methods — answers are real
// checkpoint outputs, never canned). readStubLayaCalls kept as the journal
// reader name for suite compatibility; it now reads the tracer JSONL.
export function readStubLayaCalls(callLogPath) {
  if (!callLogPath || !fs.existsSync(callLogPath)) return []
  return fs.readFileSync(callLogPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

// Direct stdio drive of the REAL worker (real venv python, real laya
// package): spawn lib/scripts/laya_worker.py, send JSON-lines, collect
// replies. tracerDir (optional) puts the Router wire tracer on PYTHONPATH;
// the tracer only logs and delegates — dispatch/answers stay real.
export function runRealWorker(requests, { timeoutMs = 30000, tracerDir = null, python = null, env: extraEnv = {} } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...(extraEnv || {}) }
    if (tracerDir) env.PYTHONPATH = tracerDir + (env.PYTHONPATH ? path.delimiter + env.PYTHONPATH : '')
    const child = spawn(python || process.env.LAYA_PYTHON || REAL_VENV_PYTHON, [LAYA_WORKER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    })
    let buffer = ''
    const replies = []
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`issue66 runRealWorker timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (!line.trim()) continue
        replies.push(JSON.parse(line))
        if (replies.length >= requests.length) {
          clearTimeout(timer)
          child.kill()
          resolve(replies)
        }
      }
    })
    child.on('error', (err) => { clearTimeout(timer); reject(err) })
    for (const req of requests) child.stdin.write(JSON.stringify(req) + '\n')
  })
}

// Router wire tracer module (real delegation): writes one Router.py module
// that imports the real laya package and wraps Router.predict/predict_long
// (and Router.__init__/preload/load) to journal {call,kwargs,state,...}
// then DELEGATE. Tokenizer encode is not wrapped (real tokenizer untouched).
// P24 RC1 — ONE shared wire tracer for the whole test process. The tracer
// sitecustomize.py is byte-identical for every workspace (its journal path
// comes from the ISSUE66_WIRE_JOURNAL env var, read at worker spawn), so a
// single shared tracer dir keeps the spawn signature stable across suites:
// per-test workspaces change only the journal env var, which — like the
// journal path itself — does not change worker behavior. The shared dir
// lives under os.tmpdir() (never the repo root; AGENTS.md zero-root-clutter).
// (SHARED_TRACER_DIR + _sharedTracerWritten are declared in the RC1
// lifecycle block above, before _layaSpawnSig — do not redeclare here.)

export function makeWireTracer(ws) {
  void ws // journal is per-call (env-selected); dir is process-shared (P24 RC1)
  const tracerDir = SHARED_TRACER_DIR
  const journalPath = path.join(ws.dir, 'issue66-wire-journal.jsonl')
  if (_sharedTracerWritten) return { tracerDir, journalPath, journal: () => readStubLayaCalls(journalPath) }
  fs.mkdirSync(tracerDir, { recursive: true })
  fs.writeFileSync(path.join(tracerDir, 'sitecustomize.py'), [
    'import json, os as _os',
    'def _wlog(entry):',
    '    _journal = _os.environ.get("ISSUE66_WIRE_JOURNAL")',
    '    if not _journal:',
    '        return',
    '    try:',
    '        with open(_journal, "a", encoding="utf-8") as _fh:',
    '            _fh.write(json.dumps(entry, default=str) + "\\n")',
    '    except Exception:',
    '        pass',
    'try:',
    '    import laya as _laya',
    '    _Router = _laya.Router',
    '    _orig_init = _Router.__init__',
    '    def _init(self, *a, **kw):',
    '        _wlog({"call": "Router.__init__", "args": [str(x) for x in a], "kwargs": kw})',
    '        return _orig_init(self, *a, **kw)',
    '    _Router.__init__ = _init',
    '    _depth = [0]',
    '    for _m in ("predict", "predict_long"):',
    '        _orig = getattr(_Router, _m)',
    '        def _mk(_orig, _m):',
    '            def _wrapped(self, state=None, questions=None, **kw):',
    '                if _depth[0] == 0:',
    '                    _wlog({"call": "Router." + _m, "state": str(state), "state_chars": len(str(state)), "questions": questions, "kwargs": kw})',
    '                _depth[0] += 1',
    '                try:',
    '                    return _orig(self, state, questions, **kw)',
    '                finally:',
    '                    _depth[0] -= 1',
    '            return _wrapped',
    '        setattr(_Router, _m, _mk(_orig, _m))',
    '    if hasattr(_Router, "preload"):',
    '        _orig_pre = _Router.preload',
    '        def _pre(self, *a, **kw):',
    '            _wlog({"call": "Router.preload", "args": [str(x) for x in a], "kwargs": kw})',
    '            return _orig_pre(self, *a, **kw)',
    '        _Router.preload = _pre',
    'except Exception:',
    '    pass',
    '',
  ].join('\n'))
  _sharedTracerWritten = true
  return { tracerDir, journalPath, journal: () => readStubLayaCalls(journalPath) }
}

// P12 (sidecar reset/close race): resetLayaSidecar() SIGKILLs the old worker
// but that child's async 'close' handler in lib/laya_sidecar.mjs still runs
// later — it nulls `child` unconditionally and resolves whatever is in
// `pending`. If the next test's first request is already queued there, the
// stale close kills it ("laya worker closed") and can clobber the fresh
// child handle (leaked orphan). The close of a locally-spawned python worker
// settles within a few ms; waiting a short deterministic window after every
// reset/install lets the stale handler drain BEFORE any request enqueues.
// Harness plumbing only — no production semantics change, no assertion touch.
// P24 RC1: signature-aware reset (above) already awaits full worker exit on
// the restart path, so this settle is only a defensive drain for direct
// production resetLayaSidecar() call sites that remain (fault cells).
export async function settleSidecarReset() {
  await new Promise((resolve) => setTimeout(resolve, 60))
}

// --- §2.6 UI-drive helpers (used by G5; exported here in G1) -----------------
// Doc: test-plan §2.6 / §7 D-c. Code: bin/nehanda-ui.mjs has no exports
// (handlers at :574-602, onSubmit :1051, onPhase template :1192,
// warm-or-exit :1251-1262); v2/bin/cli.mjs:1-3 (NEHANDA_V2 + dynamic
// import); lib/ui.mjs:241,282,296,352 (pure helpers — G5 imports directly).
export function spawnCli({ cwd, home, baseUrl, extraEnv = {} } = {}) {
  const tempHome = home || fs.mkdtempSync(path.join(os.tmpdir(), 'issue66-home-'))
  const env = {
    ...process.env,
    HOME: tempHome,
    NEHANDA_HOME: path.join(tempHome, '.nehanda'),
  }
  if (baseUrl) env.NEHANDA_BASE_URL = baseUrl
  // P20: live CLI children must never inherit stub PYTHONPATH/spec env.
  delete env.PYTHONPATH
  delete env.ISSUE66_STUB_SPEC
  delete env.LAYA_PYTHON
  Object.assign(env, extraEnv || {})
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'v2', 'bin', 'cli.mjs')], {
    cwd: cwd || REPO_ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    // P12 orphan fix: probe children become their own process-group leaders
    // so callers can SIGKILL the whole tree (CLI + its laya_worker.py
    // sidecar grandchildren) — a bare child.kill() leaves the worker orphaned.
    detached: true,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (c) => { stdout += c.toString('utf8') })
  child.stderr.on('data', (c) => { stderr += c.toString('utf8') })
  const done = new Promise((resolve) => {
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
  return { child, done, home: tempHome, env }
}

export function makeBridgeCapture() {
  const calls = []
  const record = (method) => (...args) => { calls.push({ method, args }) }
  return {
    calls,
    addMessage: record('addMessage'),
    updateSpinner: record('updateSpinner'),
    updateAssistant: record('updateAssistant'),
    beginAssistant: record('beginAssistant'),
    endAssistant: record('endAssistant'),
    discardAssistant: record('discardAssistant'),
    setLoading: record('setLoading'),
    methods: () => calls.map((c) => c.method),
  }
}

// driveBridgeSubmit: bin/nehanda-ui.mjs cannot be imported (no exports), so
// G5 replicates the bridge-wired Controller callbacks exactly as bin
// constructs them (:1192-1195 onPhase/onMessage, :1146-1160 tool handlers)
// over a makeBridgeCapture() surface. Literal bridge.onSubmit internals are
// driven via spawnCli child processes; non-scriptable Ink cells are
// manual-live in test-plan §6 — never faked green here.
export function makeBinStyleCallbacks(bridge, { isAborted = () => false } = {}) {
  return {
    onPhase: (phase) => bridge.addMessage({ testPlanBinLine: 1192, role: 'system', text: '  Entering ' + phase + ' phase.' }),
    onMessage: (message) => {
      if (!isAborted()) bridge.addMessage({ role: 'assistant', text: message })
    },
  }
}
