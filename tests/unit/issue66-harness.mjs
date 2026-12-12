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
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { openStore, closeStore, withTransaction } from '../../lib/store.mjs'
import { anthropicToolDefinitions, executeBuiltinTool } from '../../lib/tools.mjs'
import { createController } from '../../v2/lib/controller.mjs'
import { resolveWithinWorkspace } from '../../v2/lib/execution/sandbox.mjs'
import {
  resetLayaSidecar,
  ensureLayaReady,
  layaRequest,
  loadLaya,
} from '../../lib/laya_sidecar.mjs'

export { resetLayaSidecar, ensureLayaReady, layaRequest, loadLaya }

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(HERE, '..', '..')
export const LAYA_WORKER_PATH = path.join(REPO_ROOT, 'lib', 'scripts', 'laya_worker.py')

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
      fs.rmSync(dir, { recursive: true, force: true })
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
export function v2Events(db, convId, type) {
  return db
    .prepare(
      `SELECT detail FROM events WHERE conversation_id = ? AND event_type = ? ORDER BY rowid ASC`,
    )
    .all(convId, 'v2_' + type)
    .map((row) => JSON.parse(row.detail))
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
  const io = {
    onToolStart() {},
    onToolResult() {},
    ...ioOverrides,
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
        io.onToolStart(tool.name, args)
        const result = await executeBuiltinTool(ws.db, { ...rt, v2ManagesMemory: true }, tool.name, args, io)
        if (tool.name === 'Glob' && !result.is_error && result.content.split('\n').length >= 100) {
          result.content += '\n[Results limited to 100. Narrow the search path or pattern to see more.]'
        }
        io.onToolResult(tool.name, result.content, result.is_error)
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

// --- §2.3 Local OpenAI-compatible HTTP endpoint ------------------------------
// Doc: test-plan §2.3. Code: v2/lib/providers/openai.mjs:1-58
// (createOpenAICompatProvider: POST {baseUrl}/chat/completions; request
// {model,messages,max_tokens,temperature,tools,tool_choice?}; response
// choices[0].message.{content,tool_calls[{id,function:{name,arguments}}]}).
// Tests build the REAL provider against this server; only the remote model
// is scripted (controlled-transport boundary).
export async function startFakeProvider(script = []) {
  const queue = [...script]
  const requests = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      let body = null
      try { body = JSON.parse(raw || '{}') } catch { body = { raw } }
      requests.push(body)
      if (req.method !== 'POST' || !String(req.url).split('?')[0].endsWith('/chat/completions')) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'issue66 fake provider: unknown route ' + req.method + ' ' + req.url }))
        return
      }
      const step = queue.shift()
      if (!step) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'issue66 fake provider: script exhausted (test bug)' }))
        return
      }
      if (step.httpStatus) {
        res.writeHead(step.httpStatus, { 'Content-Type': 'application/json' })
        res.end(typeof step.body === 'string' ? step.body : JSON.stringify(step.body || { error: 'scripted http error' }))
        return
      }
      const toolCalls = (step.toolCalls || []).map((tc, i) => ({
        id: tc.id || `call_issue66_${requests.length}_${i}`,
        type: 'function',
        function: {
          name: tc.name,
          arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {}),
        },
      }))
      const message = { role: 'assistant', content: step.content ?? null }
      if (toolCalls.length) message.tool_calls = toolCalls
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{
          message,
          finish_reason: step.completion || (toolCalls.length ? 'tool_calls' : 'stop'),
        }],
        usage: step.usage || { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
    },
  }
}

// --- §2.4 Controller factory --------------------------------------------------
// Doc: test-plan §2.4. Code: v2/lib/controller.mjs:38-68 (constructor
// options), :1219-1220 (createController), :600-606 (askOperator; missing
// ask throws — used by UX-10.3/WG-05 cells, hence ask:null support).
export function makeController(overrides = {}) {
  const ws = overrides.ws
  if (!ws) throw new Error('makeController requires { ws } from makeWorkspace()')
  if (!ws.db) openHermeticStore(ws)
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
  const github = overrides.github || (async (input) => {
    githubCalls.push(input)
    const scripted = (overrides.githubResults || []).shift()
    if (scripted instanceof Error) throw scripted
    return scripted || { issueNumber: 6601, number: 6601, url: 'https://example.invalid/issues/6601' }
  })
  const controller = createController({
    provider: overrides.provider,
    tools: overrides.tools || makeExploreTools(ws, {
      onToolStart: overrides.onToolStart,
      onToolResult: overrides.onToolResult,
    }),
    instructions: overrides.instructions || '',
    cwd: ws.dir,
    projectRoot: ws.dir,
    db: ws.db,
    sessionId: ws.sessionId,
    conversationId: ws.conversationId,
    ask,
    onPhase: overrides.onPhase || ((phase) => phases.push(phase)),
    onMessage: overrides.onMessage || ((message) => messages.push(message)),
    onToolStart: overrides.onToolStart,
    onToolResult: overrides.onToolResult,
    github,
    contextTokens: overrides.contextTokens,
    outputTokens: overrides.outputTokens,
    temperature: overrides.temperature,
    layaOpts: overrides.layaOpts,
  })
  return Object.assign(controller, { phases, messages, asks, githubCalls })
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

// --- §2.5 Real-Laya-sidecar / stub-worker helpers ----------------------------
// Doc: test-plan §2.5 (option (a) everywhere). Code:
// lib/laya_sidecar.mjs:7 (WORKER_PATH fixed, NOT env-overridable — hence the
// stub-laya-module-on-PYTHONPATH mechanism below, never a worker-path seam),
// :10-12 (NEHANDA_HOME/VENV_PYTHON/LAYA_READY_MARKER captured at module
// load — fresh NEHANDA_HOME must be set before the sidecar is imported in a
// child process; in-process tests use LAYA_PYTHON + resetLayaSidecar()),
// :32-33 (resolvePython: LAYA_PYTHON wins), :90-99 (spawn shape),
// :194-204 (layaRequest), :227-241 (resetLayaSidecar).
// lib/scripts/laya_worker.py:1-261 runs UNMODIFIED against the stub module.
export function makeStubLayaModule(ws, spec = {}) {
  const stubDir = path.join(ws.dir, 'stub-laya-pkg')
  fs.mkdirSync(stubDir, { recursive: true })
  const callLogPath = path.join(ws.dir, 'stub-laya-calls.jsonl')
  const specPath = path.join(stubDir, 'issue66-stub-spec.json')
  fs.writeFileSync(specPath, JSON.stringify(spec))
  const moduleSource = [
    'import json, os',
    `_spec = json.load(open(os.environ.get("ISSUE66_STUB_SPEC", ${JSON.stringify(specPath)})))`,
    `_log_path = _spec.get("callLogPath") or ${JSON.stringify(callLogPath)}`,
    'def _log(entry):',
    '    with open(_log_path, "a", encoding="utf-8") as fh:',
    '        fh.write(json.dumps(entry, default=str) + "\\n")',
    'class _Tokenizer:',
    '    def encode(self, text, **kwargs):',
    '        _log({"call": "tokenizer.encode", "chars": len(str(text))})',
    '        lengths = _spec.get("tokenizerLengths") or {}',
    '        key = str(len(str(text)))',
    '        if key in lengths:',
    '            return [0] * int(lengths[key])',
    '        if "defaultTokenCount" in _spec:',
    '            return [0] * int(_spec["defaultTokenCount"])',
    '        return list(str(text))',
    'class _Agent:',
    '    def __init__(self, *args, **kwargs):',
    '        self.kwargs = kwargs',
    '        self._tokenizer = None if _spec.get("tokenizerAbsent") else _Tokenizer()',
    '    @property',
    '    def tokenizer(self):',
    '        return self._tokenizer',
    '    def encode(self, text, **kwargs):',
    '        return self._tokenizer.encode(text, **kwargs)',
    'class Router:',
    '    def __init__(self, *args, **kwargs):',
    '        _log({"call": "Router.__init__", "args": [str(a) for a in args], "kwargs": kwargs})',
    '        self.kwargs = kwargs',
    '        self._agents = {}',
    '        for name in ("english", "multilingual"):',
    '            self._agents[name] = _Agent()',
    '    def preload(self, names):',
    '        _log({"call": "Router.preload", "names": list(names)})',
    '        failing = _spec.get("preloadFail")',
    '        if failing and failing in list(names):',
    '            raise RuntimeError("issue66 stub preload failure: " + str(failing))',
    '        return True',
    '    def load(self, name=None, **kwargs):',
    '        _log({"call": "Router.load", "name": name, "kwargs": kwargs})',
    '        return self._agents.get("multilingual")',
    '    def get_agent(self, name=None, **kwargs):',
    '        return self._agents.get(name or "multilingual")',
    '    def _scripted(self, method, state, questions, kwargs):',
    '        _log({"call": "Router." + method, "state_chars": len(str(state)), "kwargs": kwargs, "questions": questions})',
    '        if _spec.get("typeErrorOn") == method:',
    '            raise TypeError("issue66 stub TypeError on " + method + " kwargs: " + ", ".join(sorted(kwargs)))',
    '        delay = (_spec.get("delaysMs") or {}).get(method)',
    '        if delay:',
    '            import time as _time',
    '            _time.sleep(float(delay) / 1000.0)',
    '        return _spec.get("answers", {"result": method + "-ok"})',
    '    def predict(self, state=None, questions=None, **kwargs):',
    '        return self._scripted("predict", state, questions, kwargs)',
    '    def predict_long(self, state=None, questions=None, **kwargs):',
    '        return self._scripted("predict_long", state, questions, kwargs)',
    'def load(*args, **kwargs):',
    '    _log({"call": "laya.load", "args": [str(a) for a in args], "kwargs": kwargs})',
    '    return (_spec.get("loadedAgents") or {}).get("multilingual") or _Agent()',
    'class Agent(_Agent):',
    '    pass',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(stubDir, 'laya.py'), moduleSource)
  return { stubDir, callLogPath, specPath }
}

export function readStubLayaCalls(callLogPath) {
  if (!fs.existsSync(callLogPath)) return []
  return fs.readFileSync(callLogPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

// withStubLayaModule(spec): arrange env so the REAL sidecar spawns the REAL
// worker with the stub laya module. Sets LAYA_PYTHON (system python3 —
// resolvePython env wins, sidecar:33; no venv provisioning needed) and
// PYTHONPATH (inherited by the spawned child via sidecar spawn env spread,
// sidecar:101). Caller must resetLayaSidecar() in teardown. Returns the
// stub handle plus a restore() that undoes the env mutation exactly.
export function withStubLayaModule(ws, spec = {}) {
  const stub = makeStubLayaModule(ws, spec)
  const prevPython = process.env.LAYA_PYTHON
  const prevPythonPath = process.env.PYTHONPATH
  const prevSpec = process.env.ISSUE66_STUB_SPEC
  process.env.LAYA_PYTHON = process.env.ISSUE66_SYSTEM_PYTHON || '/usr/bin/python3'
  process.env.PYTHONPATH = prevPythonPath ? `${stub.stubDir}${path.delimiter}${prevPythonPath}` : stub.stubDir
  process.env.ISSUE66_STUB_SPEC = stub.specPath
  resetLayaSidecar()
  return {
    ...stub,
    calls: () => readStubLayaCalls(stub.callLogPath),
    restore() {
      resetLayaSidecar()
      if (prevPython === undefined) delete process.env.LAYA_PYTHON; else process.env.LAYA_PYTHON = prevPython
      if (prevPythonPath === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = prevPythonPath
      if (prevSpec === undefined) delete process.env.ISSUE66_STUB_SPEC; else process.env.ISSUE66_STUB_SPEC = prevSpec
    },
  }
}

// Direct stdio drive of the real worker (G2 cells): spawn python3 real
// worker with stub module on PYTHONPATH, send JSON-lines, collect replies.
export function runRealWorkerWithStub(stub, requests, { timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.LAYA_PYTHON || '/usr/bin/python3', [LAYA_WORKER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONPATH: stub.stubDir,
        ISSUE66_STUB_SPEC: stub.specPath,
      },
    })
    let buffer = ''
    const replies = []
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`issue66 runRealWorkerWithStub timed out after ${timeoutMs}ms`))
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

// --- §2.6 UI-drive helpers (used by G5; exported here in G1) -----------------
// Doc: test-plan §2.6 / §7 D-c. Code: bin/nehanda-ui.mjs has no exports
// (handlers at :574-602, onSubmit :1051, onPhase template :1192,
// warm-or-exit :1251-1262); v2/bin/cli.mjs:1-3 (NEHANDA_V2 + dynamic
// import); lib/ui.mjs:241,282,296,352 (pure helpers — G5 imports directly).
export function spawnCli({ cwd, home, baseUrl } = {}) {
  const tempHome = home || fs.mkdtempSync(path.join(os.tmpdir(), 'issue66-home-'))
  const env = {
    ...process.env,
    HOME: tempHome,
    NEHANDA_HOME: path.join(tempHome, '.nehanda'),
  }
  if (baseUrl) env.NEHANDA_BASE_URL = baseUrl
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'v2', 'bin', 'cli.mjs')], {
    cwd: cwd || REPO_ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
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
