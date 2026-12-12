// Issue #66 — Group 2 behavioral tests: Worker & Laya provisioning/tiering.
//
// Doc cites: .issues/66/test-plan.md §3 (this group's 27 rows; validation
// `node --test tests/unit/issue66-worker-laya_behavioral.mjs`) and the
// per-requirement headings in .issues/66/requirements.md (M-0.*, M-5b.*,
// CFG-*). Code cites are per-test comments with current production lines,
// verified fresh against the repo before writing (never SVG citations).
//
// Boundary (test-plan §2.5 option (a), §3 header): the REAL
// lib/scripts/laya_worker.py runs unmodified against a stub `laya` Python
// module on PYTHONPATH, driven either over the real sidecar
// (lib/laya_sidecar.mjs layaRequest/ensureLayaReady) or by direct stdio
// JSON-lines (harness runRealWorkerWithStub/workerRoundTrip below). This is
// the ONLY group permitted worker error-injection, and it is done purely
// through stub-module spec behaviours (preload TypeError, predict TypeError,
// tokenizer absence/lengths, first-call delays) transported over the real
// JSON-lines protocol. No JS-side predict-override seam is used anywhere.
//
// Harness fixture patches (patchStubModule): the G1 stub module is the test's
// own generated fixture; three gaps vs the real worker's expectations are
// patched in the FIXTURE ONLY (production code untouched):
//   1. The stub _Agent exposes `tokenizer` but the worker reads `agent.tok`
//      (lib/scripts/laya_worker.py:126) — add a `tok` alias (+ Agent.predict
//      surface the legacy fallback needs at worker:86).
//   2. The stub builds the same agent class for english and multilingual —
//      give english its own _EnglishAgent subclass (englishTokenizerAbsent).
//   3. _scripted logs state length but not the state, and checks TypeError
//      before sleeping — log the full state (M-5b.1 byte-identity) and make
//      delays precede TypeError with optional first-call-only semantics
//      (deadline cells M-5b.6/M-5b.11/CFG-05).
// Every patch asserts its anchor exists in the generated fixture, so a drift
// fails loudly here instead of silently testing the wrong stub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  REPO_ROOT,
  makeWorkspace,
  v2Events,
  makeController,
  makeStubLayaModule,
  readStubLayaCalls,
  withStubLayaModule,
  runRealWorkerWithStub,
  resetLayaSidecar,
  ensureLayaReady,
  layaRequest,
  loadLaya,
} from './issue66-harness.mjs'
import { queryLaya, EVIDENCE_QUESTIONS, GROUNDING_QUESTIONS } from '../../lib/laya.mjs'

// Sidecar resolvePython reads LAYA_PYTHON at spawn time (lib/laya_sidecar.mjs:33);
// pin it to a system python3 so the stub module — not real laya weights — is
// what the real worker imports, on any machine.
const SYS_PY = process.env.ISSUE66_SYSTEM_PYTHON || '/usr/bin/python3'
process.env.LAYA_PYTHON = SYS_PY
const SIDECAR_URL = pathToFileURL(path.join(REPO_ROOT, 'lib', 'laya_sidecar.mjs')).href
const ENSURE_SCRIPT = path.join(REPO_ROOT, 'lib', 'scripts', 'ensure-laya-env.sh')

const Q = {
  probe: {
    type: 'noul',
    instructions: 'Is the probe true?',
    criteria: { true: 'the probe holds', false: 'the probe does not hold' },
    labels: { true: 'probe-yes', false: 'probe-no' },
  },
}
const SMALL_STATE = 'issue66 small state for tier checks'
// 10,000 chars / 5,000 words: word count and tokenizer counts straddle 8192
// in opposite directions depending on the scripted tokenizer length.
const BIG_STATE = 'w '.repeat(5000)
const SUFF_ANSWERS = {
  sufficient: { noul: 0.9 },
  further_utility: { noul: 0.1 },
  missing_required: { noul: 0.1 },
  contradiction: { noul: 0.1 },
  usage: { windows: 1, state_tokens_dropped: 0 },
  routing: { model: 'multilingual' },
}
const PROVIDER_STUB = { setObserver() {} }

// --- stub-fixture patches (generated fixture only; see header) --------------
const AGENT_ANCHOR = [
  'class _Agent:',
  '    def __init__(self, *args, **kwargs):',
  '        self.kwargs = kwargs',
  '        self._tokenizer = None if _spec.get("tokenizerAbsent") else _Tokenizer()',
  '    @property',
  '    def tokenizer(self):',
  '        return self._tokenizer',
].join('\n')
const AGENT_REPLACEMENT = [
  'class _Agent:',
  '    def __init__(self, *args, **kwargs):',
  '        self.kwargs = kwargs',
  '        self._tokenizer = None if _spec.get("tokenizerAbsent") else _Tokenizer()',
  '        self.tok = self._tokenizer',
  '    def predict(self, state=None, questions=None, **kwargs):',
  '        _log({"call": "Agent.predict", "state_chars": len(str(state)), "kwargs": kwargs, "questions": questions})',
  '        return _spec.get("answers", {"result": "agent-predict-ok"})',
  '    def predict_long(self, state=None, questions=None, **kwargs):',
  '        _log({"call": "Agent.predict_long", "state_chars": len(str(state)), "kwargs": kwargs, "questions": questions})',
  '        return _spec.get("answers", {"result": "agent-predict_long-ok"})',
  '    @property',
  '    def tokenizer(self):',
  '        return self._tokenizer',
].join('\n')
const ENGLISH_CLASS = [
  'class _EnglishAgent(_Agent):',
  '    def __init__(self, *args, **kwargs):',
  '        super().__init__(*args, **kwargs)',
  '        if _spec.get("englishTokenizerAbsent"):',
  '            self._tokenizer = None',
  '            self.tok = None',
  '',
].join('\n')
const SCRIPTED_LOG_ANCHOR =
  '        _log({"call": "Router." + method, "state_chars": len(str(state)), "kwargs": kwargs, "questions": questions})'
const SCRIPTED_LOG_REPLACEMENT =
  '        _log({"call": "Router." + method, "state_chars": len(str(state)), "state": str(state), "kwargs": kwargs, "questions": questions})'
const DELAY_ANCHOR = [
  '        if _spec.get("typeErrorOn") == method:',
  '            raise TypeError("issue66 stub TypeError on " + method + " kwargs: " + ", ".join(sorted(kwargs)))',
  '        delay = (_spec.get("delaysMs") or {}).get(method)',
  '        if delay:',
  '            import time as _time',
  '            _time.sleep(float(delay) / 1000.0)',
].join('\n')
const DELAY_REPLACEMENT = [
  '        delay = (_spec.get("delaysMs") or {}).get(method)',
  '        if delay:',
  '            _seen = _spec.setdefault("_seenCalls", {})',
  '            _seen[method] = _seen.get(method, 0) + 1',
  '            if not _spec.get("delayFirstCallOnly") or _seen[method] == 1:',
  '                import time as _time',
  '                _time.sleep(float(delay) / 1000.0)',
  '        if _spec.get("typeErrorOn") == method:',
  '            raise TypeError("issue66 stub TypeError on " + method + " kwargs: " + ", ".join(sorted(kwargs)))',
].join('\n')

// Worker reads agent.tok (laya_worker.py:126), english needs its own agent
// class, and wire assertions need the full state text (M-5b.1).
const BASE_PATCHES = [
  [SCRIPTED_LOG_ANCHOR, SCRIPTED_LOG_REPLACEMENT],
  [DELAY_ANCHOR, DELAY_REPLACEMENT],
  [AGENT_ANCHOR, AGENT_REPLACEMENT],
  ['class Router:', ENGLISH_CLASS + 'class Router:'],
  [
    '            self._agents[name] = _Agent()',
    [
      '            if name == "english":',
      '                self._agents[name] = _EnglishAgent()',
      '            else:',
      '                self._agents[name] = _Agent()',
    ].join('\n'),
  ],
]
// The worker swallows only (AttributeError, TypeError) from preload
// (laya_worker.py:57) and per-checkpoint load() failures (:64,:77); a
// TypeError-class preload failure is therefore the swallowed-failure surface.
const PRELOAD_TYPEERROR_PATCH = [
  [
    '            raise RuntimeError("issue66 stub preload failure: " + str(failing))',
    '            raise TypeError("issue66 stub preload failure: " + str(failing))',
  ],
]
const ROUTER_INIT_TYPEERROR_PATCH = [
  [
    '        _log({"call": "Router.__init__", "args": [str(a) for a in args], "kwargs": kwargs})',
    [
      '        _log({"call": "Router.__init__", "args": [str(a) for a in args], "kwargs": kwargs})',
      '        if _spec.get("routerInitTypeError"):',
      '            raise TypeError("issue66 stub legacy Router()")',
    ].join('\n'),
  ],
]

function patchStubModule(stub, patches) {
  // Reads/writes ONLY the stub fixture this test generated in its own temp
  // workspace (test-plan §1.2 ban-1 fixture exception) — never production source.
  const modulePath = path.join(stub.stubDir, 'laya.py')
  let src = fs.readFileSync(modulePath, 'utf8')
  for (const [anchor, replacement] of patches) {
    assert.ok(src.includes(anchor), 'issue66 stub fixture anchor missing: ' + anchor.slice(0, 70))
    src = src.replace(anchor, replacement)
  }
  fs.writeFileSync(modulePath, src)
  return stub
}

function freshStub(ws, spec = {}, patches = BASE_PATCHES) {
  const stub = makeStubLayaModule(ws, spec)
  if (patches.length) patchStubModule(stub, patches)
  fs.rmSync(stub.callLogPath, { force: true })
  return stub
}

function withPatchedStub(ws, spec = {}, patches = BASE_PATCHES) {
  const stub = withStubLayaModule(ws, spec)
  if (patches.length) patchStubModule(stub, patches)
  fs.rmSync(stub.callLogPath, { force: true })
  return stub
}

const stubCalls = (stub) => readStubLayaCalls(stub.callLogPath)
const named = (calls, name) => calls.filter((c) => c.call === name)

// Direct stdio drive of the real worker against a fresh patched stub module.
async function workerRoundTrip(ws, spec, patches, requests) {
  const stub = freshStub(ws, spec, patches)
  const replies = await runRealWorkerWithStub(stub, requests, { timeoutMs: 30000 })
  return { stub, replies, calls: stubCalls(stub) }
}

// NEHANDA_HOME/VENV_PYTHON/LAYA_READY_MARKER are captured at sidecar import
// (lib/laya_sidecar.mjs:10-12), so import-time home cannot be repointed
// in-process; readiness cells spawn a fresh node child whose env is set
// BEFORE the import (the same spawn shape as harness spawnCli, G1 §2.6).
function makeSidecarHome(ws, { provisioned = true } = {}) {
  const nh = path.join(ws.dir, 'nehanda-home')
  fs.mkdirSync(path.join(nh, 'venv', 'bin'), { recursive: true })
  if (provisioned) {
    fs.writeFileSync(path.join(nh, '.laya-ready'), 'issue66 fixture marker\n')
    fs.symlinkSync(SYS_PY, path.join(nh, 'venv', 'bin', 'python'))
  }
  return nh
}

function runSidecarChild(ws, stub, scriptBody, { provisioned = true } = {}) {
  const nh = makeSidecarHome(ws, { provisioned })
  const env = {
    ...process.env,
    NEHANDA_HOME: nh,
    HOME: ws.dir,
    PYTHONPATH: stub.stubDir,
    ISSUE66_STUB_SPEC: stub.specPath,
  }
  delete env.LAYA_PYTHON
  const script =
    'import { ensureLayaReady, layaRequest, loadLaya } from ' + JSON.stringify(SIDECAR_URL) + ';\n' + scriptBody
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ws.dir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('issue66 sidecar child timed out')) }, 45000)
    child.stdout.on('data', (c) => { stdout += c.toString('utf8') })
    child.stderr.on('data', (c) => { stderr += c.toString('utf8') })
    child.on('error', (err) => { clearTimeout(timer); reject(err) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
  })
}

// Runs the REAL ensure-laya-env.sh against a pre-seeded fake venv: a stub pip
// records its argv and materializes a fake torch module on the laya install,
// so provisioning completes with no network and no real downloads. The
// marker and pip log are artifacts the system produced (allowed FS reads).
async function runEnsureProvisioning(ws) {
  const stub = freshStub(ws, {})
  const home = path.join(ws.dir, 'provision-home')
  const venvBin = path.join(home, 'venv', 'bin')
  fs.mkdirSync(venvBin, { recursive: true })
  fs.symlinkSync(SYS_PY, path.join(venvBin, 'python'))
  fs.writeFileSync(path.join(venvBin, 'activate'), '')
  const pipLog = path.join(ws.dir, 'issue66-pip-argv.log')
  const pipStub = [
    '#!/bin/sh',
    'printf \'%s\\n\' "$*" >> "$ISSUE66_PIP_LOG"',
    'case "$*" in',
    '  *laya==0.4.11*)',
    "    printf '%s\\n' '__version__ = \"0.0.0-issue66-torch-stub\"' 'class _Mps:' '    @staticmethod' '    def is_available():' '        return False' 'class _Backends:' '    mps = _Mps()' 'backends = _Backends()' > \"$ISSUE66_STUB_DIR/torch.py\"",
    '    ;;',
    'esac',
    'exit 0',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(venvBin, 'pip'), pipStub, { mode: 0o755 })
  const env = {
    ...process.env,
    NEHANDA_HOME: home,
    PYTHONPATH: stub.stubDir,
    ISSUE66_PIP_LOG: pipLog,
    ISSUE66_STUB_DIR: stub.stubDir,
  }
  delete env.LAYA_PYTHON
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [ENSURE_SCRIPT], { cwd: ws.dir, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('issue66 ensure script timed out')) }, 60000)
    child.stdout.on('data', (c) => { stdout += c.toString('utf8') })
    child.stderr.on('data', (c) => { stderr += c.toString('utf8') })
    child.on('error', (err) => { clearTimeout(timer); reject(err) })
    child.on('close', (code) => {
      clearTimeout(timer)
      const markerPath = path.join(home, '.laya-ready')
      resolve({
        code,
        stdout,
        stderr,
        marker: fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8') : null,
        pipLog: fs.existsSync(pipLog) ? fs.readFileSync(pipLog, 'utf8') : '',
      })
    })
  })
}

function judgeEvidenceItems() {
  return [{
    tool: 'Read',
    args: { file_path: 'fixture.txt' },
    result: { content: 'alpha beta gamma delta epsilon zeta', is_error: false },
  }]
}

// --- M-0.* Step 0 provisioning/load ------------------------------------------

// Doc: requirements.md:80 (M-0.1); test-plan §3 M-0.1 row. Code:
// lib/laya_sidecar.mjs:ensureLayaReady:128-160 -> loadLaya(60_000):207-210 ->
// layaRequest("load"):194-204. Expected initial: GREEN (implemented).
test('Given no run has begun When ensureLayaReady() boots the sidecar Then a load method (60s) completes before any predict and no ping precedes it', async () => {
  const ws = makeWorkspace()
  try {
    const stub = freshStub(ws, { answers: { result: 'warm-ok' } })
    const body = [
      'try {',
      '  await ensureLayaReady();',
      "  console.log('ISSUE66_READY');",
      "  const r = await layaRequest('predict', { state: 'issue66 warm check', questions: {} });",
      "  console.log('ISSUE66_PREDICT_OK:' + String(r.ok));",
      '} catch (e) {',
      "  console.error('ISSUE66_THROW:' + e.message);",
      '  process.exit(1);',
      '}',
    ].join('\n')
    const { code, stdout, stderr } = await runSidecarChild(ws, stub, body)
    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes('ISSUE66_READY'), 'ensureLayaReady must complete the warm load')
    assert.ok(stdout.includes('ISSUE66_PREDICT_OK:true'), 'first predict after ready must succeed')
    const calls = stubCalls(stub)
    const initIdx = calls.findIndex((c) => c.call === 'Router.__init__')
    const predictIdx = calls.findIndex((c) => c.call === 'Router.predict')
    assert.ok(initIdx >= 0, '[WIRE] load must construct the Router before any predict')
    assert.ok(predictIdx > initIdx, '[WIRE] first predict only after load constructed the Router')
    assert.ok(!calls.some((c) => c.call.includes('ping')), '[WIRE] no ping precedes the load')
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:87 (M-0.2); test-plan §3 M-0.2 row. Code:
// lib/laya_sidecar.mjs:134-144 (throw naming the ensure script, :139) and
// bin/nehanda-ui.mjs:1252-1258 (catch -> exit 1; the exit-code half is owned
// by G5/UX-1.3 — this child replicates the bin catch shape at the sidecar
// boundary). Expected initial: GREEN throw+text+exit here; the single
// terminal instruction block half is G5's RED (plan SPLIT).
test('Given Laya is not provisioned When ensureLayaReady() runs Then it throws naming ensure-laya-env.sh and the child entry exits 1 with zero task rows', async () => {
  const ws = makeWorkspace()
  try {
    const stub = freshStub(ws, {})
    const body = [
      'try { await ensureLayaReady(); console.log(\'ISSUE66_READY\'); }',
      "catch (e) { console.error('ISSUE66_THROW:' + e.message); process.exit(1); }",
    ].join('\n')
    const { code, stdout, stderr } = await runSidecarChild(ws, stub, body, { provisioned: false })
    assert.equal(code, 1, '[TERMINAL] unprovisioned entry must exit 1 (bin catch shape, bin:1258)')
    assert.ok(!stdout.includes('ISSUE66_READY'), '[TERMINAL] readiness must never be signalled')
    assert.ok(stderr.includes('ISSUE66_THROW:'), '[TERMINAL] the throw must surface, not be swallowed')
    assert.ok(stderr.includes('ensure-laya-env.sh'), '[TERMINAL] throw text names the provisioning script')
    assert.ok(stderr.includes('bash '), '[TERMINAL] throw text carries the runnable bash instruction')
    // [DB] zero task rows: no run began against this hermetic store.
    const { openHermeticStore } = await import('./issue66-harness.mjs')
    const db = openHermeticStore(ws)
    assert.equal(v2Events(db, ws.conversationId, 'task').length, 0, '[DB] aborted startup records no v2_task row')
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:96 (M-0.3); test-plan §3 M-0.3 row. Code:
// bin/nehanda-ui.mjs:1251-1262 (warm before render) +
// v2/lib/controller.mjs:_judgeSufficiency:258-266 (first judge dispatch).
// Expected initial: GREEN (implemented).
test('Given Step 0 passed When the first judge dispatch runs Then no partial-warm judge output or error appears after the run starts', async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    fs.writeFileSync(path.join(ws.dir, 'fixture.txt'), 'alpha beta gamma delta epsilon zeta\n')
    stub = withPatchedStub(ws, { answers: SUFF_ANSWERS })
    const controller = makeController({ ws, provider: PROVIDER_STUB, instructions: 'issue66 M-0.3' })
    await controller._judgeSufficiency('Summarize fixture.txt alpha beta', judgeEvidenceItems())
    const terminalText = (controller.messages || []).join('\n')
    assert.ok(!/warm|sidecar|checkpoint load|loading/i.test(terminalText),
      '[TERMINAL] no partial-warm judge text after the run starts')
    const calls = stubCalls(stub)
    const initIdx = calls.findIndex((c) => c.call === 'Router.__init__')
    const predictIdx = calls.findIndex((c) => c.call === 'Router.predict')
    assert.ok(initIdx >= 0 && predictIdx > initIdx, '[WIRE] first predict only after load ok')
    assert.ok(!calls.some((c) => c.call.includes('ping')), '[WIRE] no ping on the first judge path')
  } finally {
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// Doc: requirements.md:104 (M-0.4); test-plan §3 M-0.4 row. Code:
// lib/scripts/ensure-laya-env.sh:31 (pin), :39 (versions on stderr only),
// :55 (marker gets a timestamp only). Expected initial: RED (defect bracket:
// pin half GREEN via the stub pip argv log, marker half RED).
test('Given NEHANDA_HOME is a temp dir When ensure-laya-env.sh provisioning completes Then the marker records laya==0.4.11 and the torch version', async () => {
  const ws = makeWorkspace()
  try {
    const run = await runEnsureProvisioning(ws)
    assert.equal(run.code, 0, 'provisioning script must complete against the seeded venv: ' + run.stderr)
    assert.ok(run.pipLog.includes('laya==0.4.11'), '[FS] pip argv pins laya==0.4.11')
    assert.ok(run.marker !== null, '[FS] .laya-ready marker artifact must exist')
    assert.ok(/0\.4\.11/.test(run.marker), '[FS] marker records the laya version (today: timestamp only)')
    assert.ok(/torch[^\n]*\d+\.\d+/i.test(run.marker), '[FS] marker records the torch version (today: timestamp only)')
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:112 (M-0.5); test-plan §3 M-0.5 row. Code:
// lib/scripts/laya_worker.py:_ensure_loaded:41-98 (bare Router() at :50).
// Expected initial: RED (defect: bare Router()).
test('Given the stub laya Router records construction When the worker loads Then Router is constructed with max_loaded=2 default=multilingual device=None preload=False', async () => {
  const ws = makeWorkspace()
  try {
    const { replies, calls } = await workerRoundTrip(ws, {}, BASE_PATCHES, [{ id: 1, method: 'load' }])
    assert.equal(replies[0].ok, true, 'load reply must succeed against the stub Router')
    const inits = named(calls, 'Router.__init__')
    assert.ok(inits.length >= 1, '[WIRE] Router construction must be recorded')
    for (const init of inits) {
      assert.deepEqual(init.args, [], '[WIRE] Router takes kwargs only, no positional construction')
      assert.deepEqual(init.kwargs, { max_loaded: 2, default: 'multilingual', device: null, preload: false },
        '[WIRE] explicit Router(max_loaded=2, default="multilingual", device=None, preload=False)')
    }
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:121 (M-0.6); test-plan §3 M-0.6 row. Code:
// lib/scripts/laya_worker.py:_ensure_loaded:56-95 (per-checkpoint except/pass
// fallbacks at :57-65,:74-78 swallow TypeError-class failures).
// Expected initial: RED (defect: failures swallowed, load still reports ok).
test('Given the stub Router preload fails for one checkpoint When load runs Then the whole load fails loudly with no swallowed pass', async () => {
  const ws = makeWorkspace()
  try {
    const patches = [...BASE_PATCHES, ...PRELOAD_TYPEERROR_PATCH]
    const { replies } = await workerRoundTrip(ws, { preloadFail: 'multilingual' }, patches, [{ id: 1, method: 'load' }])
    assert.equal(replies[0].ok, false, '[WIRE] single-checkpoint preload failure must fail the whole load')
    assert.ok(!replies[0].result || replies[0].result.loaded !== true,
      '[WIRE] no {"loaded":true} success may follow a swallowed failure')
    assert.ok(String(replies[0].error || '').includes('multilingual'),
      '[WIRE] loud failure names the failed checkpoint')
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:129 (M-0.7); test-plan §3 M-0.7 row. Code:
// lib/scripts/laya_worker.py:handle load branch:241-243 ({"loaded":true} only).
// Expected initial: RED (defect).
test('Given preload succeeded When load returns Then the health payload carries loaded list revisions map and per-checkpoint device', async () => {
  const ws = makeWorkspace()
  try {
    const { replies } = await workerRoundTrip(ws, {}, BASE_PATCHES, [{ id: 1, method: 'load' }])
    assert.equal(replies[0].ok, true)
    const result = replies[0].result || {}
    assert.ok(Array.isArray(result.loaded), '[WIRE] health carries a loaded LIST')
    assert.deepEqual([...result.loaded].sort(), ['english', 'multilingual'],
      '[WIRE] loaded lists both checkpoints')
    assert.ok(result.revisions && typeof result.revisions === 'object'
      && 'english' in result.revisions && 'multilingual' in result.revisions,
      '[WIRE] revisions map carries both checkpoints')
    const device = result.device || result.devices
    assert.ok(device && typeof device === 'object' && 'english' in device && 'multilingual' in device,
      '[WIRE] per-checkpoint device present')
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:136 (M-0.8); test-plan §3 M-0.8 row. Code:
// lib/laya_sidecar.mjs:ensureLayaReady:151 (accepts bare true). The worker
// hardcodes the bare-true payload (laya_worker.py:243), so no seam can inject
// a full-health payload without a production change; both halves therefore
// drive the real ensureLayaReady/worker and fail today on the bare shape.
// Expected initial: RED (defect inverted).
test('Given a bare {"loaded":true} health payload When ensureLayaReady() checks readiness Then readiness fails and full health passes', async () => {
  const ws = makeWorkspace()
  try {
    // Bare-true half: the current worker payload must be REJECTED.
    const stubA = freshStub(ws, {})
    const bodyA = [
      'try { await ensureLayaReady(); console.log(\'ISSUE66_READY\'); }',
      "catch (e) { console.error('ISSUE66_THROW:' + e.message); process.exit(1); }",
    ].join('\n')
    const bare = await runSidecarChild(ws, stubA, bodyA)
    assert.ok(!bare.stdout.includes('ISSUE66_READY'),
      '[WIRE/TERMINAL] bare {"loaded":true} must never be accepted as ready')
    // Full-health half: shape + acceptance on the same real path.
    const ws2 = makeWorkspace()
    try {
      const stubB = freshStub(ws2, {})
      const bodyB = [
        'try {',
        '  const r = await loadLaya(60000);',
        "  console.log('ISSUE66_LOAD:' + JSON.stringify(r.result ?? null));",
        '  await ensureLayaReady();',
        "  console.log('ISSUE66_READY');",
        '} catch (e) {',
        "  console.error('ISSUE66_THROW:' + e.message);",
        '  process.exit(1);',
        '}',
      ].join('\n')
      const full = await runSidecarChild(ws2, stubB, bodyB)
      const line = full.stdout.split('\n').find((l) => l.startsWith('ISSUE66_LOAD:'))
      assert.ok(line, 'load result must be observable from the child')
      const result = JSON.parse(line.slice('ISSUE66_LOAD:'.length))
      assert.ok(Array.isArray(result.loaded) && result.revisions && (result.device || result.devices),
        '[WIRE] full health = loaded list + revisions + per-checkpoint device')
      assert.ok(full.stdout.includes('ISSUE66_READY'), '[WIRE] full health passes readiness')
    } finally {
      resetLayaSidecar()
      ws2.cleanup()
    }
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:146 (M-0.9); test-plan §3 M-0.9 row. Code:
// lib/scripts/laya_worker.py:_state_token_count:118-137 (word fallback :137),
// _multilingual_agent:101-115. Expected initial: RED (defect).
test('Given the stub agent has no tokenizer When token counting runs Then load/count fails with no word-count fallback value ever used', async () => {
  const ws = makeWorkspace()
  try {
    // Tokenizer present: the recorded count/tier follows encode(), here a
    // 10,000-char state scripted to 100 tokens (single-window tier).
    const specPresent = { tokenizerLengths: { '10000': 100 }, answers: { result: 'tok-present' } }
    const present = await workerRoundTrip(ws, specPresent, BASE_PATCHES, [
      { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
    ])
    assert.equal(present.replies[0].ok, true)
    assert.ok(named(present.calls, 'tokenizer.encode').length >= 1,
      '[WIRE] counting runs through the multilingual tokenizer encode')
    assert.equal(named(present.calls, 'Router.predict').length, 1,
      '[WIRE] tokenizer count (100) decides the single-window tier, never words/chars')
    assert.equal(named(present.calls, 'Router.predict_long').length, 0)
    // Tokenizer absent: load/count must fail; no word-derived tier may decide.
    const ws2 = makeWorkspace()
    try {
      const absent = await workerRoundTrip(ws2, { tokenizerAbsent: true, answers: { result: 'tok-absent' } }, BASE_PATCHES, [
        { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
      ])
      assert.equal(absent.replies[0].ok, false,
        '[WIRE] tokenizer-unreachable counting fails loudly (today: word fallback at worker:137)')
      assert.equal(named(absent.calls, 'Router.predict').length, 0,
        '[WIRE] no dispatch may be tiered by a word-count fallback value')
      assert.equal(named(absent.calls, 'Router.predict_long').length, 0)
    } finally {
      resetLayaSidecar()
      ws2.cleanup()
    }
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:155 (M-0.10); test-plan §3 M-0.10 row. Code:
// lib/scripts/laya_worker.py:predict:165-179, _router_predict:140-154,
// _router_predict_long:157-162, legacy fallback :82-92. Expected initial:
// SPLIT — GREEN predict paths; RED legacy laya.load fallback reachable.
test('Given stub Router/agent record every call When predict and predict_long dispatch Then only predict/predict_long (0.4.11 core) are called and no vega helper appears', async () => {
  const ws = makeWorkspace()
  try {
    const spec = { tokenizerLengths: { '10000': 9000 }, answers: { result: 'core-ok' } }
    const core = await workerRoundTrip(ws, spec, BASE_PATCHES, [
      { id: 1, method: 'load' },
      { id: 2, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
      { id: 3, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
    ])
    assert.ok(core.replies.every((r) => r.ok === true), 'both tiers dispatch ok against the stub')
    const dispatch = core.calls.filter((c) => /^(Router\.predict|Router\.predict_long|Agent\.)/.test(c.call))
    assert.ok(dispatch.length >= 2, '[WIRE] both core dispatch paths exercised')
    assert.ok(dispatch.every((c) => c.call === 'Router.predict' || c.call === 'Router.predict_long'),
      '[WIRE] only Router.predict/predict_long dispatch calls appear')
    assert.ok(!core.calls.some((c) => /vega/i.test(c.call)), '[WIRE] zero vega-named calls')
    assert.equal(named(core.calls, 'laya.load').length, 0, '[WIRE] no legacy module load on the core path')
    // Legacy shape: a Router whose construction always TypeErrors must NOT
    // fall through to the pre-0.4.11 module-level load/agent warm path.
    const ws2 = makeWorkspace()
    try {
      const legacy = await workerRoundTrip(ws2, { routerInitTypeError: true, answers: { result: 'legacy' } },
        [...BASE_PATCHES, ...ROUTER_INIT_TYPEERROR_PATCH], [{ id: 1, method: 'load' }])
      const calls = legacy.calls
      assert.equal(named(calls, 'laya.load').length, 0,
        '[WIRE] legacy laya.load("convaiinnovations/laya") fallback (worker:85) must be unreachable')
      assert.equal(named(calls, 'Agent.predict').length, 0,
        '[WIRE] legacy Agent.predict warm start (worker:86) must be unreachable')
      assert.equal(legacy.replies[0].ok, false, '[WIRE] legacy-shape load fails loudly instead of degrading tiers')
    } finally {
      resetLayaSidecar()
      ws2.cleanup()
    }
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// --- M-5b.* Tier dispatch ----------------------------------------------------

// Doc: requirements.md:405 (M-5b.1); test-plan §3 M-5b.1 row. Code:
// lib/laya.mjs:queryLaya:253-304, dispatch :287 {state, questions,
// model:'multilingual'} via layaRequest (lib/laya_sidecar.mjs:194-204).
// Expected initial: GREEN (implemented).
test('Given JS queryLaya dispatches When the request is captured at the stub worker Then keys are exactly state questions and model=multilingual', async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    stub = withPatchedStub(ws, { answers: SUFF_ANSWERS })
    const exactState = 'issue66 exact full state — passed whole, never clipped ⟨probe⟩'
    const r = await queryLaya(exactState, Q)
    assert.equal(r.ok, true, 'dispatch through the real sidecar+worker must succeed: ' + (r.error || ''))
    const predicts = named(stubCalls(stub), 'Router.predict')
    assert.equal(predicts.length, 1, '[WIRE] exactly one Router.predict at the worker')
    assert.equal(predicts[0].state, exactState, '[WIRE] state byte-identical to the caller full state')
    assert.deepEqual(predicts[0].questions, Q, '[WIRE] questions ride verbatim')
    assert.deepEqual(Object.keys(predicts[0].kwargs).sort(), ['max_len', 'model'],
      '[WIRE] worker-side kwargs are exactly model+max_len (none dropped, none extra)')
    assert.equal(predicts[0].kwargs.model, 'multilingual', '[WIRE] model=="multilingual"')
  } finally {
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// Doc: requirements.md:414 (M-5b.2); test-plan §3 M-5b.2 row. Code:
// lib/scripts/laya_worker.py:_state_token_count:118-137 + predict:176-178.
// Expected initial: RED (defect bracket: tokenizer-present half GREEN,
// tokenizer-absent word-fallback half RED).
test('Given a state whose word count and tokenizer count straddle 8192 When tiering runs Then tier follows the multilingual tokenizer count only', async () => {
  const ws = makeWorkspace()
  try {
    // Words say 5,000 (single tier) but tokenizer says 9,000 (long tier).
    const tok = await workerRoundTrip(ws, { tokenizerLengths: { '10000': 9000 }, answers: { result: 'tok-tier' } }, BASE_PATCHES, [
      { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
    ])
    assert.equal(tok.replies[0].ok, true)
    assert.equal(named(tok.calls, 'Router.predict_long').length, 1,
      '[WIRE/DB] recorded tier matches the tokenizer count boundary (9000 > 8192)')
    assert.equal(named(tok.calls, 'Router.predict').length, 0, '[WIRE] word-derived count (5000) never decides')
    // Same state, tokenizer absent: tiering must fail, never fall back to words.
    const ws2 = makeWorkspace()
    try {
      const absent = await workerRoundTrip(ws2, { tokenizerAbsent: true, answers: { result: 'word-tier' } }, BASE_PATCHES, [
        { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
      ])
      assert.equal(absent.replies[0].ok, false,
        '[WIRE/DB] tokenizer-absent tiering fails (today: word fallback decides at worker:137)')
      assert.equal(named(absent.calls, 'Router.predict').length + named(absent.calls, 'Router.predict_long').length, 0,
        '[WIRE/DB] no tier is recorded from a word/char-derived count')
    } finally {
      resetLayaSidecar()
      ws2.cleanup()
    }
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:422 (M-5b.3); test-plan §3 M-5b.3 row. Code:
// lib/scripts/laya_worker.py:predict:165-179 (explicit max_len pins at
// :168-170; bare hint does not at :171-178). Expected initial: GREEN.
test('Given a bare model hint When tiering runs Then the hint does not pin the tier and an explicit max_len pins single-window passthrough', async () => {
  const ws = makeWorkspace()
  try {
    const spec = { tokenizerLengths: { '10000': 9000 }, answers: { result: 'tier-pin' } }
    const bare = await workerRoundTrip(ws, spec, BASE_PATCHES, [
      { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
    ])
    assert.equal(named(bare.calls, 'Router.predict_long').length, 1,
      '[WIRE] bare-hint >8192-token state tiers to predict_long (hint does not pin)')
    const ws2 = makeWorkspace()
    try {
      const fresh = freshStub(ws2, spec)
      const pinned = await runRealWorkerWithStub(fresh, [
        { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual', max_len: 8192 } },
      ], { timeoutMs: 30000 })
      assert.equal(pinned[0].ok, true)
      const calls = stubCalls(fresh)
      const predicts = named(calls, 'Router.predict')
      assert.equal(predicts.length, 1, '[WIRE] explicit max_len keeps single Router.predict')
      assert.equal(predicts[0].kwargs.max_len, 8192, '[WIRE] max_len passthrough intact')
      assert.equal(named(calls, 'Router.predict_long').length, 0, '[WIRE] pinned call never tiers long')
    } finally {
      resetLayaSidecar()
      ws2.cleanup()
    }
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:430 (M-5b.4); test-plan §3 M-5b.4 row. Code:
// lib/scripts/laya_worker.py:_router_predict:140-154 (bare retry :153).
// Explicit worker error-injection sub-case (stub spec typeErrorOn).
// Expected initial: RED (defect: bare retry drops model/max_len).
test('Given stub Router.predict raises TypeError on kwargs When dispatch runs Then exactly one attempt is made degrading loudly with model/max_len never dropped', async () => {
  const ws = makeWorkspace()
  try {
    const { replies, calls } = await workerRoundTrip(ws, { typeErrorOn: 'predict' }, BASE_PATCHES, [
      { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
    ])
    assert.equal(replies[0].ok, false, '[WIRE] TypeError drift degrades loudly (ok=false)')
    assert.ok(String(replies[0].error || '').length > 0, '[WIRE] loud error text present')
    const predicts = named(calls, 'Router.predict')
    assert.equal(predicts.length, 1,
      '[WIRE] exactly one attempt for the failing call (today: bare retry at worker:153 makes two)')
    assert.equal(predicts[0].kwargs.model, 'multilingual', '[WIRE] model never dropped')
    assert.equal(predicts[0].kwargs.max_len, 8192, '[WIRE] max_len never dropped')
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:439 (M-5b.5); test-plan §3 M-5b.5 row. Code:
// lib/scripts/laya_worker.py:predict:176-177 -> _router_predict:140-154;
// lib/laya.mjs:resultUsage:316-319. Expected initial: GREEN (implemented).
test('Given token count <=8192 When dispatch runs Then predict(state questions model=multilingual max_len=8192) runs with usage.windows==1', async () => {
  const ws = makeWorkspace()
  try {
    const answers = { result: 'single-ok', usage: { windows: 1, state_tokens_dropped: 0 }, routing: { model: 'multilingual' } }
    const { replies, calls } = await workerRoundTrip(ws, { answers }, BASE_PATCHES, [
      { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
    ])
    assert.equal(replies[0].ok, true)
    const predicts = named(calls, 'Router.predict')
    assert.equal(predicts.length, 1, '[WIRE] exactly one Router.predict call')
    assert.deepEqual(predicts[0].kwargs, { model: 'multilingual', max_len: 8192 },
      '[WIRE] predict(state, questions, model="multilingual", max_len=8192)')
    assert.equal(named(calls, 'Router.predict_long').length, 0)
    assert.equal(replies[0].result.usage.windows, 1, '[WIRE] usage.windows==1 surfaces via resultUsage (laya.mjs:316-319)')
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:446 (M-5b.6); test-plan §3 M-5b.6 row. Code:
// lib/laya_sidecar.mjs:pumpQueue:166-192, service-start timer :183-185,
// DEFAULT_TIMEOUT_MS :9 (3000). Expected initial: GREEN mechanism
// (plan SPLIT note: judge-caller timeout scaling is M-5b.11's RED half).
test('Given two queued predict requests When the second enters service Then its 3000ms deadline starts at service-start excluding queue wait', { timeout: 30000 }, async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    // First predict sleeps 3500ms in service; the queued second must still
    // resolve because its 3000ms budget starts at service-start (~3.0s in),
    // while the first times out at its own 3000ms of service time.
    stub = withPatchedStub(ws, { delaysMs: { predict: 3500 }, delayFirstCallOnly: true, answers: { result: 'queued-ok' } })
    const order = []
    const p1 = layaRequest('predict', { state: 'first', questions: Q, model: 'multilingual' }, 3000)
      .then((r) => { order.push('first'); return r })
    const p2 = layaRequest('predict', { state: 'second', questions: Q, model: 'multilingual' }, 3000)
      .then((r) => { order.push('second'); return r })
    const [r1, r2] = await Promise.all([p1, p2])
    assert.deepEqual(order, ['first', 'second'], '[WIRE] queued requests settle in service order')
    assert.equal(r1.ok, false, '[WIRE] first request times out at 3000ms of service time')
    assert.ok(/timeout after 3000ms/.test(String(r1.error || '')), '[WIRE] timeout error names the 3000ms budget')
    assert.equal(r2.ok, true, '[WIRE] second resolves ok despite >3000ms total wait (queue excluded): ' + String(r2.error || ''))
  } finally {
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// Doc: requirements.md:452 (M-5b.7); test-plan §3 M-5b.7 row. Code:
// v2/lib/controller.mjs:_judgeSufficiency:263 record + lib/laya.mjs
// resultRouting:321-324. Expected initial: SPLIT RED (checkpoint recorded
// from routing.model; max_len NOT recorded).
test('Given a single-tier dispatch completed When the verdict is recorded Then routing.checkpoint==multilingual with the max_len actually sent', async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    fs.writeFileSync(path.join(ws.dir, 'fixture.txt'), 'alpha beta gamma delta epsilon zeta\n')
    stub = withPatchedStub(ws, { answers: SUFF_ANSWERS })
    const controller = makeController({ ws, provider: PROVIDER_STUB, instructions: 'issue66 M-5b.7' })
    await controller._judgeSufficiency('Summarize fixture.txt alpha beta', judgeEvidenceItems())
    const records = v2Events(ws.db, ws.conversationId, 'sufficiency')
    assert.equal(records.length, 1, '[DB] exactly one sufficiency verdict record')
    const detail = records[0]
    const predicts = named(stubCalls(stub), 'Router.predict')
    assert.equal(predicts[0].kwargs.max_len, 8192, '[WIRE] max_len actually sent on the wire')
    assert.equal(detail.checkpoint, 'multilingual', '[DB] routing.checkpoint=="multilingual" recorded')
    assert.equal(detail.max_len, 8192, '[DB] max_len recorded equal to the wire value (today: absent)')
  } finally {
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// Doc: requirements.md:460 (M-5b.8); test-plan §3 M-5b.8 row. Code:
// lib/scripts/laya_worker.py:predict:178 -> _router_predict_long:157-162
// (model only today). Expected initial: RED (explicit-defaults half).
test('Given token count >8192 When dispatch runs Then predict_long is called with model=multilingual window=None stride=None aggregate=auto batch_size=None', async () => {
  const ws = makeWorkspace()
  try {
    const { replies, calls } = await workerRoundTrip(ws,
      { tokenizerLengths: { '10000': 9000 }, answers: { result: 'long-ok' } }, BASE_PATCHES, [
        { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
      ])
    assert.equal(replies[0].ok, true)
    const longs = named(calls, 'Router.predict_long')
    assert.equal(longs.length, 1, '[WIRE] exactly one predict_long dispatch')
    assert.deepEqual(longs[0].kwargs,
      { model: 'multilingual', window: null, stride: null, aggregate: 'auto', batch_size: null },
      '[WIRE] explicit SDK defaults sent (today: model only, defaults implicit)')
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:467 (M-5b.9); test-plan §3 M-5b.9 row. Code:
// lib/scripts/laya_worker.py:_router_predict_long:157-162.
// Expected initial: GREEN (implemented).
test('Given the predict_long tier runs When arguments serialize Then max_len and head_max_len are never sent', async () => {
  const ws = makeWorkspace()
  try {
    const { replies, calls } = await workerRoundTrip(ws,
      { tokenizerLengths: { '10000': 9000 }, answers: { result: 'long-ok' } }, BASE_PATCHES, [
        { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
      ])
    assert.equal(replies[0].ok, true)
    const longs = named(calls, 'Router.predict_long')
    assert.equal(longs.length, 1)
    assert.ok(!('max_len' in longs[0].kwargs), '[WIRE] max_len never sent to predict_long')
    assert.ok(!('head_max_len' in longs[0].kwargs), '[WIRE] head_max_len never sent to predict_long')
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:474 (M-5b.10); test-plan §3 M-5b.10 row. Code:
// lib/laya.mjs:resultUsage:316-319 + v2/lib/controller.mjs:_judgeGrounding:285.
// Expected initial: SPLIT RED (windows/dropped surfaced; per-answer window{}
 // not persisted).
test('Given predict_long completed When results record Then usage.windows per-answer window ranges and state_tokens_dropped are all kept', async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    fs.writeFileSync(path.join(ws.dir, 'fixture.txt'), 'alpha beta gamma delta epsilon zeta\n')
    const win = { index: 0, token_start: 0, token_end: 4096 }
    const answers = {
      supported: { noul: 0.9, window: win },
      unsupported_claim: { noul: 0.1, window: win },
      contradicts: { noul: 0.1, window: win },
      usage: { windows: 3, state_tokens_dropped: 0 },
      routing: { model: 'multilingual' },
    }
    stub = withPatchedStub(ws, { answers })
    const controller = makeController({ ws, provider: PROVIDER_STUB, instructions: 'issue66 M-5b.10' })
    await controller._judgeGrounding('Summarize fixture.txt alpha beta', 'alpha beta gamma summary claim', judgeEvidenceItems())
    const records = v2Events(ws.db, ws.conversationId, 'grounding')
    assert.equal(records.length, 1, '[DB] exactly one grounding verdict record')
    const detail = records[0]
    assert.equal(detail.stateWindows, 3, '[DB] usage.windows kept')
    assert.equal(detail.stateTokensDropped, 0, '[DB] state_tokens_dropped kept')
    const perAnswer = detail.answers || detail.perAnswerWindows || null
    assert.ok(perAnswer && perAnswer.supported && perAnswer.supported.window,
      '[DB] per-answer window{index,token_start,token_end} persisted for every answer (today: absent)')
    assert.deepEqual(perAnswer.supported.window, win, '[DB] window range consistent with the wire result')
  } finally {
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// Doc: requirements.md:481 (M-5b.11); test-plan §3 M-5b.11 row. Code:
// lib/laya_sidecar.mjs:pumpQueue:183-185 + lib/laya.mjs:queryLaya:253-254
// (flat 3000ms, no scaling owner). Expected initial: RED (gap).
test('Given the predict_long tier with N windows When the deadline computes Then timeout equals 3000ms x N never flat 3000ms', { timeout: 30000 }, async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    // 9,000 tokens => N ≈ ceil((9000-1024)/512)+1 = 17 windows => 51,000ms
    // budget; a 3,400ms stub service time must be admitted, which a flat
    // 3000ms deadline would cut off.
    stub = withPatchedStub(ws, {
      tokenizerLengths: { '10000': 9000 },
      delaysMs: { predict_long: 3400 },
      answers: { result: 'long-slow-ok', usage: { windows: 17, state_tokens_dropped: 0 }, routing: { model: 'multilingual' } },
    })
    const started = Date.now()
    const r = await queryLaya(BIG_STATE, Q, { timeoutMs: 3000 })
    const elapsed = Date.now() - started
    assert.equal(named(stubCalls(stub), 'Router.predict_long').length, 1, '[WIRE] long tier dispatched')
    assert.equal(r.degraded, false,
      '[WIRE] long-tier request admitted past flat 3000ms (deadline must be 3000ms x N): ' + (r.error || ''))
    assert.ok(elapsed >= 3300, '[WIRE] full stub service time elapsed before resolving')
  } finally {
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// --- CFG-* composites ---------------------------------------------------------

// Doc: requirements.md:1613 (CFG-01); test-plan §3 CFG-01 row. Code:
// lib/scripts/laya_worker.py:_ensure_loaded:41-98 +
// _state_token_count:118-137. Composite of M-0.5/M-0.6/M-0.9.
// Expected initial: RED (defect composite).
test('Given the worker loads When router preload and tokenizer setup run Then explicit Router args all-or-loud preload and multilingual-tokenizer counting hold', async () => {
  const ws = makeWorkspace()
  try {
    // (a) Explicit Router args.
    const a = await workerRoundTrip(ws, {}, BASE_PATCHES, [{ id: 1, method: 'load' }])
    const inits = named(a.calls, 'Router.__init__')
    assert.ok(inits.length >= 1)
    for (const init of inits) {
      assert.deepEqual(init.kwargs, { max_loaded: 2, default: 'multilingual', device: null, preload: false },
        '[WIRE] explicit Router args hold (CFG-01a)')
    }
    // (b) All-or-loud preload: one checkpoint failure fails the load.
    const wsB = makeWorkspace()
    try {
      const b = await workerRoundTrip(wsB, { preloadFail: 'multilingual' },
        [...BASE_PATCHES, ...PRELOAD_TYPEERROR_PATCH], [{ id: 1, method: 'load' }])
      assert.equal(b.replies[0].ok, false, '[WIRE] single-checkpoint preload failure fails load (CFG-01b)')
    } finally {
      resetLayaSidecar()
      wsB.cleanup()
    }
    // (c) Tokenizer-unreachable fails load/count; counts only via tokenizer.
    const wsC = makeWorkspace()
    try {
      const c = await workerRoundTrip(wsC, { tokenizerAbsent: true, answers: { result: 'cfg01c' } }, BASE_PATCHES, [
        { id: 1, method: 'load' },
        { id: 2, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
      ])
      assert.equal(named(c.calls, 'tokenizer.encode').length, 0,
        '[WIRE] no encode ran with the tokenizer absent (CFG-01c)')
      assert.ok(c.replies.some((r) => r.ok === false),
        '[WIRE] tokenizer-unreachable setup fails loudly (CFG-01c)')
      assert.equal(named(c.calls, 'Router.predict').length, 0,
        '[WIRE] no dispatch tiered without the multilingual tokenizer (CFG-01c)')
    } finally {
      resetLayaSidecar()
      wsC.cleanup()
    }
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:1622 (CFG-02); test-plan §3 CFG-02 row. Code:
// lib/scripts/laya_worker.py:predict:165-179 + _router_predict_long:157-162.
// Composite of M-5b.5/M-5b.8/M-5b.9. Expected initial: SPLIT RED
// (single tier GREEN; long-tier explicit defaults RED).
test('Given token counts on both sides of 8192 When tier dispatch runs Then <=8192 uses predict max_len=8192 windows==1 and >8192 uses predict_long explicit defaults without max_len/head_max_len', async () => {
  const ws = makeWorkspace()
  try {
    const small = await workerRoundTrip(ws,
      { answers: { result: 'cfg02-small', usage: { windows: 1 }, routing: { model: 'multilingual' } } }, BASE_PATCHES, [
        { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
      ])
    const sp = named(small.calls, 'Router.predict')
    assert.equal(sp.length, 1, '[WIRE] <=8192 uses predict (CFG-02a)')
    assert.deepEqual(sp[0].kwargs, { model: 'multilingual', max_len: 8192 }, '[WIRE] max_len=8192 (CFG-02a)')
    assert.equal(small.replies[0].result.usage.windows, 1, '[WIRE] usage.windows==1 (CFG-02a)')
    const ws2 = makeWorkspace()
    try {
      const big = await workerRoundTrip(ws2,
        { tokenizerLengths: { '10000': 9000 }, answers: { result: 'cfg02-big' } }, BASE_PATCHES, [
          { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
        ])
      const lp = named(big.calls, 'Router.predict_long')
      assert.equal(lp.length, 1, '[WIRE] >8192 uses predict_long (CFG-02b)')
      assert.deepEqual(lp[0].kwargs,
        { model: 'multilingual', window: null, stride: null, aggregate: 'auto', batch_size: null },
        '[WIRE] explicit defaults on predict_long (CFG-02b)')
      assert.ok(!('max_len' in lp[0].kwargs) && !('head_max_len' in lp[0].kwargs),
        '[WIRE] no max_len/head_max_len on the long tier (CFG-02b)')
    } finally {
      resetLayaSidecar()
      ws2.cleanup()
    }
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})

// Doc: requirements.md:1632 (CFG-03); test-plan §3 CFG-03 row. Code:
// lib/scripts/laya_worker.py:_router_predict:148-154 +
// v2/lib/controller.mjs:_judgeSufficiency:263. Composite of M-5b.4/M-5b.7.
// Expected initial: RED (defect composite).
test('Given dispatch on either tier When sending recording and TypeError paths run Then checkpoint+max_len record and no bare retry ever drops model/max_len', async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    fs.writeFileSync(path.join(ws.dir, 'fixture.txt'), 'alpha beta gamma delta epsilon zeta\n')
    stub = withPatchedStub(ws, { answers: SUFF_ANSWERS })
    const controller = makeController({ ws, provider: PROVIDER_STUB, instructions: 'issue66 CFG-03' })
    await controller._judgeSufficiency('Summarize fixture.txt alpha beta', judgeEvidenceItems())
    const records = v2Events(ws.db, ws.conversationId, 'sufficiency')
    assert.equal(records.length, 1)
    assert.equal(records[0].checkpoint, 'multilingual', '[DB] routing.checkpoint recorded (CFG-03a)')
    assert.equal(records[0].max_len, 8192, '[DB] max_len recorded with checkpoint (CFG-03a; today absent)')
    stub.restore()
    stub = null
    const ws2 = makeWorkspace()
    try {
      const drift = await workerRoundTrip(ws2, { typeErrorOn: 'predict' }, BASE_PATCHES, [
        { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
      ])
      assert.equal(drift.replies[0].ok, false, '[WIRE] TypeError drift degrades loudly (CFG-03b)')
      assert.equal(named(drift.calls, 'Router.predict').length, 1,
        '[WIRE] exactly one attempt, no bare retry dropping keys (CFG-03b)')
    } finally {
      resetLayaSidecar()
      ws2.cleanup()
    }
  } finally {
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// Doc: requirements.md §7 (CFG-04); test-plan §3 CFG-04 row. Code:
// lib/laya.mjs:EVIDENCE_QUESTIONS:108-133, GROUNDING_QUESTIONS:489-508,
// queryLaya:287. Expected initial: GREEN (implemented).
test('Given judge questions dispatch When payloads serialize Then every question carries criteria true/false distinct neutral labels with head_max_len and min_confidence omitted', async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    stub = withPatchedStub(ws, { answers: SUFF_ANSWERS })
    const r1 = await queryLaya('evidence state', EVIDENCE_QUESTIONS)
    const r2 = await queryLaya('grounding state', GROUNDING_QUESTIONS)
    assert.equal(r1.ok, true, String(r1.error || ''))
    assert.equal(r2.ok, true, String(r2.error || ''))
    const predicts = named(stubCalls(stub), 'Router.predict')
    assert.equal(predicts.length, 2, '[WIRE] both judge question sets dispatched')
    for (const call of predicts) {
      assert.ok(!('head_max_len' in call.kwargs) && !('min_confidence' in call.kwargs),
        '[WIRE] head_max_len/min_confidence omitted from dispatch kwargs')
      for (const [name, q] of Object.entries(call.questions)) {
        assert.equal(q.type, 'noul', `[WIRE] verbatim "noul" type preserved (${name})`)
        assert.ok(q.criteria && typeof q.criteria.true === 'string' && q.criteria.true.length > 0,
          `[WIRE] criteria.true present (${name})`)
        assert.ok(typeof q.criteria.false === 'string' && q.criteria.false.length > 0,
          `[WIRE] criteria.false present (${name})`)
        assert.ok(q.labels && q.labels.true !== q.labels.false,
          `[WIRE] distinct neutral labels true!=false (${name})`)
        assert.ok(!('head_max_len' in q) && !('min_confidence' in q),
          `[WIRE] omitted keys absent from question ${name}`)
      }
    }
  } finally {
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// Doc: requirements.md:1651 (CFG-05); test-plan §3 CFG-05 row. Code:
// lib/laya_sidecar.mjs:pumpQueue:183-185 + lib/laya.mjs:queryLaya:253-254.
// Composite of M-5b.6/M-5b.11. Expected initial: RED (gap composite;
// single-tier service-start half GREEN, long-tier scaling half RED).
test('Given predict_long with N windows/T tokens When deadlines set Then deadline is 3000ms x N (N≈ceil((T-1024)/512)+1) while single-window stays flat 3000ms service-start', { timeout: 30000 }, async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    // Single-window twin: queue wait excluded, flat 3000ms service budget.
    stub = withPatchedStub(ws, { delaysMs: { predict: 3500 }, delayFirstCallOnly: true, answers: { result: 'cfg05-single' } })
    const p1 = layaRequest('predict', { state: 'first', questions: Q, model: 'multilingual' }, 3000)
    const p2 = layaRequest('predict', { state: 'second', questions: Q, model: 'multilingual' }, 3000)
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.ok, false, '[WIRE] first single-window request times out at 3000ms service (CFG-05a)')
    assert.equal(r2.ok, true, '[WIRE] queued single-window request budget starts at service-start (CFG-05a)')
    stub.restore()
    stub = null
    // Long tier: 9,000 tokens => N=17 => 51,000ms; 3,400ms service admitted.
    const ws2 = makeWorkspace()
    try {
      const stub2 = withPatchedStub(ws2, {
        tokenizerLengths: { '10000': 9000 },
        delaysMs: { predict_long: 3400 },
        answers: { result: 'cfg05-long', usage: { windows: 17 }, routing: { model: 'multilingual' } },
      })
      try {
        const r = await queryLaya(BIG_STATE, Q, { timeoutMs: 3000 })
        assert.equal(r.degraded, false,
          '[WIRE] long-tier deadline is 3000ms x N, never flat 3000ms (CFG-05b): ' + (r.error || ''))
      } finally {
        stub2.restore()
      }
    } finally {
      ws2.cleanup()
    }
  } finally {
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// Doc: requirements.md:1672 (CFG-07); test-plan §3 CFG-07 row. Code:
// lib/scripts/ensure-laya-env.sh:31,39,55 + laya_worker.py:handle:241-243 +
// lib/laya_sidecar.mjs:ensureLayaReady:151. Composite of M-0.4/M-0.7/M-0.8/
// M-0.10. Expected initial: RED (defect composite; bare-true inverted).
test('Given provisioning and load When marker and health are produced Then laya==0.4.11 marker records laya+torch loaded/revisions/device present and bare {"loaded":true} fails readiness', async () => {
  const ws = makeWorkspace()
  try {
    const run = await runEnsureProvisioning(ws)
    assert.equal(run.code, 0, 'provisioning completes: ' + run.stderr)
    assert.ok(run.pipLog.includes('laya==0.4.11'), '[FS] pin laya==0.4.11 (CFG-07a)')
    assert.ok(run.marker !== null && /0\.4\.11/.test(run.marker) && /torch[^\n]*\d+\.\d+/i.test(run.marker),
      '[FS] marker records laya+torch versions (CFG-07a; today timestamp only)')
    const ws2 = makeWorkspace()
    try {
      const health = await workerRoundTrip(ws2, {}, BASE_PATCHES, [{ id: 1, method: 'load' }])
      const result = health.replies[0].result || {}
      assert.ok(Array.isArray(result.loaded)
        && result.revisions && 'multilingual' in result.revisions
        && (result.device || result.devices),
        '[WIRE] full health shape loaded/revisions/device (CFG-07b; today {"loaded":true})')
      const stub = freshStub(ws2, {})
      const body = [
        'try { await ensureLayaReady(); console.log(\'ISSUE66_READY\'); }',
        "catch (e) { console.error('ISSUE66_THROW:' + e.message); process.exit(1); }",
      ].join('\n')
      const child = await runSidecarChild(ws2, stub, body)
      assert.ok(!child.stdout.includes('ISSUE66_READY'),
        '[WIRE] bare {"loaded":true} fails readiness (CFG-07c; today accepted)')
      const core = await workerRoundTrip(ws2,
        { tokenizerLengths: { '10000': 9000 }, answers: { result: 'cfg07-core' } }, BASE_PATCHES, [
          { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
        ])
      assert.ok(!core.calls.some((c) => /vega/i.test(c.call)), '[WIRE] only core predict paths, no vega (CFG-07d)')
      assert.equal(named(core.calls, 'laya.load').length, 0, '[WIRE] no legacy load fallback (CFG-07d)')
    } finally {
      resetLayaSidecar()
      ws2.cleanup()
    }
  } finally {
    resetLayaSidecar()
    ws.cleanup()
  }
})
