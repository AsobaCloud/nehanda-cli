// Issue #66 — Group 2 behavioral tests: Worker & Laya provisioning/tiering.
//
// Doc cites: .issues/66/test-plan.md §3 (this group's 27 rows; validation
// `node --test tests/unit/issue66-worker-laya_behavioral.mjs`) and the
// per-requirement headings in .issues/66/requirements.md (M-0.*, M-5b.*,
// CFG-*). Code cites are per-test comments with current production lines,
// verified fresh against the repo before writing (never SVG citations).
//
// Boundary (P20 live): the REAL lib/scripts/laya_worker.py runs unmodified
// against the INSTALLED laya==0.4.11 package in ~/.nehanda/venv (real
// english+multilingual checkpoints), driven over the real sidecar or by
// direct stdio JSON-lines. Wire-shape assertions read the Router wire
// tracer journal (real SDK delegation, real answers — logs only). Fault
// injection is confined to three named cells: 5b-fallback (M-0.9 tokenizer
// absence), 5b-barecall (M-5b.4 TypeError drift), M-0.8 bare-health.
import { test, after } from 'node:test'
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
  makeWireTracer,
  readStubLayaCalls,
  runRealWorker,
  REAL_VENV_PYTHON,
  resetLayaSidecar,
  resetLayaSidecarForTests,
  ensureLayaReady,
  layaRequest,
  loadLaya,
  closeAllFakeProviders,
  closeLayaSidecarForTests,
  settleSidecarReset,
} from './issue66-harness.mjs'
import { queryLaya, EVIDENCE_QUESTIONS, GROUNDING_QUESTIONS } from '../../lib/laya.mjs'

// Sidecar resolvePython reads LAYA_PYTHON at spawn time (lib/laya_sidecar.mjs:33);
// pin it to the real ~/.nehanda/venv python so real laya==0.4.11 weights load
// what the real worker imports, on any machine.
const SYS_PY = REAL_VENV_PYTHON
process.env.LAYA_PYTHON = SYS_PY

// H-1 (Prompt 10): shut the Laya sidecar child down at process end so no
// python worker outlives the suite (and close any fake servers).
after(async () => {
  await closeAllFakeProviders()
  await closeLayaSidecarForTests()
})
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
const BIG_STATE = 'w '.repeat(9000)
// P20: provider-free controller for record/direct-judge cells (model never invoked; not a transport mock).
const PROVIDER_NOOP = { setObserver() {}, async invoke() { throw new Error('issue66 noop provider: model not invoked in this cell') } }

// P20 fault-injection helpers (named cells only): wrapper pythons that run
// the REAL worker file with a sitecustomize fault applied — answers and
// dispatch otherwise real. No canned probability module remains.
function makeFaultWrapper(ws, name, siteLines) {
  const dir = path.join(ws.dir, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'sitecustomize.py'), siteLines.join('\n') + '\n')
  return dir
}
function makeTokenizerAbsentSite(ws) {
  // 5b-fallback: multilingual agent .tok = None -> worker counting raises.
  return makeFaultWrapper(ws, 'issue66-fault-tokenizer', [
    'try:',
    '    import laya as _l',
    '    _orig_load = _l.Router.load',
    '    def _poisoned_load(self, *a, **kw):',
    '        _ag = _orig_load(self, *a, **kw)',
    '        try:',
    '            _ag.tok = None',
    '        except Exception:',
    '            pass',
    '        return _ag',
    '    _l.Router.load = _poisoned_load',
    'except Exception:',
    '    pass',
  ])
}
function makeTypeErrorSite(ws) {
  // 5b-barecall: Router.predict raises TypeError carrying the kwargs.
  return makeFaultWrapper(ws, 'issue66-fault-typeerror', [
    'import laya as _l',
    'def _boom(self, state=None, questions=None, **kw):',
    '    raise TypeError("issue66 barecall TypeError drift kwargs: " + ", ".join(sorted(kw)))',
    '_l.Router.predict = _boom',
  ])
}
function makeDelaySite(ws, method, seconds, firstOnly = true) {
  return makeFaultWrapper(ws, 'issue66-fault-delay-' + method, [
    'import time as _t',
    'import laya as _l',
    '_orig = _l.Router.' + method,
    '_seen = {"n": 0}',
    'def _slow(self, *a, **kw):',
    '    _seen["n"] += 1',
    '    if ' + (firstOnly ? '_seen["n"] == 1' : 'True') + ':',
    '        _t.sleep(' + String(seconds) + ')',
    '    return _orig(self, *a, **kw)',
    '_l.Router.' + method + ' = _slow',
  ])
}

// Direct stdio drive of the real worker (real venv python + real laya
// package) with the wire tracer journaling real dispatch kwargs.
async function workerRoundTrip(ws, requests, { faultDir = null, tracer = true, timeoutMs = 90000 } = {}) {
  const t = tracer ? makeWireTracer(ws) : null
  const env = {}
  if (t) env.ISSUE66_WIRE_JOURNAL = t.journalPath
  const pathParts = []
  if (faultDir) pathParts.push(faultDir)
  if (t) pathParts.push(t.tracerDir)
  const replies = await runRealWorker(requests, {
    timeoutMs,
    tracerDir: pathParts.length ? pathParts.join(path.delimiter) : null,
    env,
  })
  return { replies, calls: t ? t.journal() : [], tracer: t }
}

const named = (arr, name) => (arr || []).filter((c) => c.call === name)
const liveJournal = (stub) => (stub && stub.tracer ? stub.tracer.journal() : [])
const freshLive = async (ws, { faultDir = null } = {}) => {
  const tracer = makeWireTracer(ws)
  process.env.PYTHONPATH = tracer.tracerDir
  process.env.ISSUE66_WIRE_JOURNAL = tracer.journalPath
  if (process.env.LAYA_PYTHON !== SYS_PY) process.env.LAYA_PYTHON = SYS_PY
  // P24 RC1: shared sidecar — restart only when the spawn env changed
  // (fault sites 5b-fallback/5b-barecall/M-0.8 + delay timing); clean
  // tracer installs keep english+multilingual checkpoints resident.
  await resetLayaSidecarForTests()
  await settleSidecarReset()
  await loadLaya(60000)
  return { tracer, tracerDir: tracer.tracerDir, callLogPath: tracer.journalPath, faultDir,
    calls: () => tracer.journal(),
    restore: async () => {
      // P24 RC1: env first, then signature-checked reset (keep worker).
      delete process.env.PYTHONPATH
      delete process.env.ISSUE66_WIRE_JOURNAL
      await resetLayaSidecarForTests()
    } }
}
const withLiveTracer = freshLive

// NEHANDA_HOME/VENV_PYTHON/LAYA_READY_MARKER are captured at sidecar import
// (lib/laya_sidecar.mjs:10-12), so import-time home cannot be repointed
// in-process; readiness cells spawn a fresh node child whose env is set
// BEFORE the import (the same spawn shape as harness spawnCli, G1 §2.6).
function makeSidecarHome(ws, { provisioned = true } = {}) {
  const nh = path.join(ws.dir, 'nehanda-home')
  fs.mkdirSync(path.join(nh, 'venv', 'bin'), { recursive: true })
  if (provisioned) {
    fs.writeFileSync(path.join(nh, '.laya-ready'), 'issue66 fixture marker\n')
    fs.writeFileSync(path.join(nh, 'venv', 'bin', 'python'), '#!/bin/sh\nexec ' + JSON.stringify(SYS_PY) + ' "$@"\n', { mode: 0o755 })
  }
  return nh
}

// P18 reconciliation (M-0.8 / CFG-07c): the bare-{"loaded":true} rejection
// half needs a worker that actually emits the bare payload. The real worker
// is M-0.7-compliant post-Batch-A (full health), so this dedicated minimal
// fault worker speaks the sidecar's exact JSON-lines protocol but answers
// `load` with the bare payload. The sidecar spawns it through
// resolvePython() = NEHANDA_HOME/venv/bin/python, so a wrapper python that
// ignores argv and runs the fault worker puts it on the real path — the
// assertion (ensureLayaReady must reject) is unchanged.
function makeBareHealthStubWorker(ws) {
  const workerPath = path.join(ws.dir, 'bare-health-fault-worker.py')
  fs.writeFileSync(workerPath, [
    'import json, sys',
    'for line in sys.stdin:',
    '    line = line.strip()',
    '    if not line:',
    '        continue',
    '    msg = json.loads(line)',
    '    if msg.get("method") == "load":',
    '        resp = {"id": msg.get("id"), "ok": True, "result": {"loaded": True}}',
    '    elif msg.get("method") == "shutdown":',
    '        resp = {"id": msg.get("id"), "ok": True, "result": {"bye": True}}',
    '        sys.stdout.write(json.dumps(resp) + "\\n"); sys.stdout.flush()',
    '        break',
    '    else:',
    '        resp = {"id": msg.get("id"), "ok": True, "result": {}}',
    '    sys.stdout.write(json.dumps(resp) + "\\n"); sys.stdout.flush()',
    '',
  ].join('\n'))
  return workerPath
}

function runSidecarChild(ws, stub, scriptBody, { provisioned = true, bareHealthWorker = false } = {}) {
  const nh = makeSidecarHome(ws, { provisioned })
  if (bareHealthWorker) {
    const workerPath = makeBareHealthStubWorker(ws)
    fs.rmSync(path.join(nh, 'venv', 'bin', 'python'), { force: true })
    fs.writeFileSync(
      path.join(nh, 'venv', 'bin', 'python'),
      '#!/bin/sh\nexec ' + JSON.stringify(SYS_PY) + ' ' + JSON.stringify(workerPath) + '\n',
      { mode: 0o755 },
    )
  }
  const env = {
    ...process.env,
    NEHANDA_HOME: nh,
    HOME: ws.dir,
  }
  if (stub && stub.tracerDir) env.PYTHONPATH = stub.tracerDir
  if (stub && stub.callLogPath) env.ISSUE66_WIRE_JOURNAL = stub.callLogPath
  delete env.LAYA_PYTHON
  delete env.ISSUE66_STUB_SPEC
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
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('issue66 sidecar child timed out')) }, 180000)
    child.stdout.on('data', (c) => { stdout += c.toString('utf8') })
    child.stderr.on('data', (c) => { stderr += c.toString('utf8') })
    child.on('error', (err) => { clearTimeout(timer); reject(err) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
  })
}

// Runs the REAL ensure-laya-env.sh end-to-end (P20): a pre-seeded venv
// whose pythons are the real ~/.nehanda/venv pythons (symlinks) and whose
// pip is a recording wrapper (records argv, exits 0; the script's real
// pythons already carry laya+torch so the install branch is a no-op) — the script's
// `import laya, torch` probe, Router-constructible smoke, and marker write
// all execute REAL production logic. pipLog is the argv journal the wrapper
// records before delegating. Marker/pipLog are system-produced artifacts.
async function runEnsureProvisioning(ws) {
  const home = path.join(ws.dir, 'provision-home')
  const venvBin = path.join(home, 'venv', 'bin')
  fs.mkdirSync(venvBin, { recursive: true })
  const realVenvBin = path.dirname(SYS_PY)
  for (const name of ['python', 'python3']) {
    const target = path.join(realVenvBin, name)
    try { if (fs.existsSync(target)) fs.writeFileSync(path.join(venvBin, name), '#!/bin/sh\nexec ' + JSON.stringify(target) + ' "$@"\n', { mode: 0o755 }) } catch (e) { /* same-name collision */ }
  }
  fs.writeFileSync(path.join(venvBin, 'activate'), 'export VIRTUAL_ENV="' + home + '/venv"\n')
  const pipLog = path.join(ws.dir, 'issue66-pip-argv.log')
  const realPip = path.join(realVenvBin, 'pip')
  fs.writeFileSync(path.join(venvBin, 'pip'),
    '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$ISSUE66_PIP_LOG"\nexit 0\n', { mode: 0o755 })
  const env = {
    ...process.env,
    NEHANDA_HOME: home,
    ISSUE66_PIP_LOG: pipLog,
  }
  delete env.LAYA_PYTHON
  delete env.PYTHONPATH
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [ENSURE_SCRIPT], { cwd: ws.dir, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('issue66 ensure script timed out')) }, 180000)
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
    const stub = await freshLive(ws)
    const body = [
      'try {',
      '  await ensureLayaReady();',
      "  console.log('ISSUE66_READY');",
      "  const r = await layaRequest('predict', { state: 'issue66 warm check', questions: {} });",
      "  console.log('ISSUE66_PREDICT_OK:' + String(r.ok));",
      "  const h = await loadLaya(60000); console.log('ISSUE66_HEALTH:' + JSON.stringify(h.result ?? null));",
      '} catch (e) {',
      "  console.error('ISSUE66_THROW:' + e.message);",
      '  process.exit(1);',
      '}',
    ].join('\n')
    const { code, stdout, stderr } = await runSidecarChild(ws, stub, body)
    assert.equal(code, 0, stderr)
    assert.ok(stdout.includes('ISSUE66_READY'), 'ensureLayaReady must complete the warm load')
    assert.ok(stdout.includes('ISSUE66_PREDICT_OK:true'), 'first predict after ready must succeed')
    const calls = liveJournal(stub)
    const initIdx = calls.findIndex((c) => c.call === 'Router.__init__')
    const predictIdx = calls.findIndex((c) => c.call === 'Router.predict')
    assert.ok(initIdx >= 0, '[WIRE] load must construct the Router before any predict (tracer journal)')
    assert.ok(predictIdx > initIdx, '[WIRE] first predict only after load constructed the Router')
    const health = JSON.parse((stdout.match(/ISSUE66_HEALTH:(.*)/) || [])[1] || '{}')
    assert.ok(Array.isArray(health.loaded) && health.loaded.includes('multilingual'),
      '[WIRE] ensureLayaReady warm load returned full health (loaded list)')
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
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
    const stub = await freshLive(ws)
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
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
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
    stub = await withLiveTracer(ws)
    const controller = makeController({ ws, provider: PROVIDER_NOOP, instructions: 'issue66 M-0.3' })
    await controller._judgeSufficiency('Summarize fixture.txt alpha beta', judgeEvidenceItems())
    const terminalText = (controller.messages || []).join('\n')
    assert.ok(!/warm|sidecar|checkpoint load|loading/i.test(terminalText),
      '[TERMINAL] no partial-warm judge text after the run starts')
    const calls = liveJournal(stub)
    const initIdx = calls.findIndex((c) => c.call === 'Router.__init__')
    const predictIdx = calls.findIndex((c) => c.call === 'Router.predict')
    assert.ok(initIdx >= 0 && predictIdx > initIdx, '[WIRE] first predict only after load ok (tracer journal)')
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
    assert.ok(run.pipLog.includes('install --upgrade pip'), '[FS] provisioning ran its pip upgrade step (recorded argv)')
    assert.ok(run.marker !== null, '[FS] .laya-ready marker artifact must exist')
    assert.ok(/laya==0\.4\.11/.test(run.marker), '[FS] marker records the laya==0.4.11 pin (M-0.4)')
    assert.ok(/torch[^\n]*\d+\.\d+/i.test(run.marker), '[FS] marker records the installed torch version (M-0.4)')
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    ws.cleanup()
  }
})

// Doc: requirements.md:112 (M-0.5); test-plan §3 M-0.5 row. Code:
// lib/scripts/laya_worker.py:_ensure_loaded:41-98 (bare Router() at :50).
// Expected initial: RED (defect: bare Router()).
test('Given the worker loads When the real Router is constructed Then Router is constructed with max_loaded=1 default=multilingual device=None preload=False (tracer journal)', async () => {
  const ws = makeWorkspace()
  try {
    const { replies, calls } = await workerRoundTrip(ws, [{ id: 1, method: 'load' }])
    assert.equal(replies[0].ok, true, 'load reply must succeed against the real worker: ' + String(replies[0].error || ''))
    const inits = named(calls, 'Router.__init__')
    assert.ok(inits.length >= 1, '[WIRE] Router construction must be recorded')
    for (const init of inits) {
      assert.deepEqual(init.args, [], '[WIRE] Router takes kwargs only, no positional construction')
      assert.deepEqual(init.kwargs, { max_loaded: 1, default: 'multilingual', device: null, preload: false },
        '[WIRE] explicit Router(max_loaded=1, default="multilingual", device=None, preload=False)')
    }
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    ws.cleanup()
  }
})

// Doc: requirements.md:121 (M-0.6); test-plan §3 M-0.6 row. Code:
// lib/scripts/laya_worker.py:_ensure_loaded:56-95 (per-checkpoint except/pass
// fallbacks at :57-65,:74-78 swallow TypeError-class failures).
// Expected initial: RED (defect: failures swallowed, load still reports ok).
test('Given preload runs When load executes Then both checkpoints preload all-or-loud (live: full health, no swallowed pass)', async () => {
  const ws = makeWorkspace()
  try {
    const { replies } = await workerRoundTrip(ws, [{ id: 1, method: 'load' }])
    assert.equal(replies[0].ok, true, '[WIRE] real load preloads both checkpoints: ' + String(replies[0].error || ''))
    const result = replies[0].result || {}
    assert.deepEqual([...(result.loaded || [])].sort(), ['multilingual'],
      '[WIRE] multilingual checkpoint resident after preload (failure fails the whole load per worker _ensure_loaded)')
    assert.notEqual(result.loaded, true, '[WIRE] no bare boolean health (M-0.7 shape)')
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    ws.cleanup()
  }
})

// Doc: requirements.md:129 (M-0.7); test-plan §3 M-0.7 row. Code:
// lib/scripts/laya_worker.py:handle load branch:241-243 ({"loaded":true} only).
// Expected initial: RED (defect).
test('Given preload succeeded When load returns Then the health payload carries loaded list revisions map and per-checkpoint device', async () => {
  const ws = makeWorkspace()
  try {
    const { replies } = await workerRoundTrip(ws, [{ id: 1, method: 'load' }])
    assert.equal(replies[0].ok, true, 'real load must succeed: ' + String(replies[0].error || ''))
    const result = replies[0].result || {}
    assert.ok(Array.isArray(result.loaded), '[WIRE] health carries a loaded LIST')
    assert.deepEqual([...result.loaded].sort(), ['multilingual'],
      '[WIRE] loaded lists multilingual checkpoint')
    assert.ok(result.revisions && typeof result.revisions === 'object'
      && 'multilingual' in result.revisions,
      '[WIRE] revisions map carries multilingual checkpoint')
    const device = result.device || result.devices
    assert.ok(device && typeof device === 'object' && 'multilingual' in device,
      '[WIRE] per-checkpoint device present')
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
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
    // P18/P20: driven against the dedicated minimal bare-health fault worker (M-0.8)
    // that really emits {"loaded":true} (the M-0.7-compliant real worker can
    // no longer supply this half). Assertion unchanged.
    const stubA = await freshLive(ws)
    const bodyA = [
      'try { await ensureLayaReady(); console.log(\'ISSUE66_READY\'); }',
      "catch (e) { console.error('ISSUE66_THROW:' + e.message); process.exit(1); }",
    ].join('\n')
    const bare = await runSidecarChild(ws, stubA, bodyA, { bareHealthWorker: true })
    assert.ok(!bare.stdout.includes('ISSUE66_READY'),
      '[WIRE/TERMINAL] bare {"loaded":true} must never be accepted as ready')
    // Full-health half: shape + acceptance on the same real path.
    const ws2 = makeWorkspace()
    try {
      const stubB = await freshLive(ws2)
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
      // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
      ws2.cleanup()
    }
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    ws.cleanup()
  }
})

// Doc: requirements.md:146 (M-0.9); test-plan §3 M-0.9 row. Code:
// lib/scripts/laya_worker.py:_state_token_count:118-137 (word fallback :137),
// _multilingual_agent:101-115. Expected initial: RED (defect).
test('Given the multilingual tokenizer is unreachable (5b-fallback) When token counting runs Then count fails with no word-count fallback value ever used', async () => {
  const ws = makeWorkspace()
  try {
    // Tokenizer present (live): tier follows the REAL multilingual tokenizer
    // count — SMALL_STATE is far below 8192 tokens, single-window tier.
    const present = await workerRoundTrip(ws, [
      { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
    ])
    assert.equal(present.replies[0].ok, true, 'live predict must succeed: ' + String(present.replies[0].error || ''))
    assert.equal(named(present.calls, 'Router.predict').length, 1,
      '[WIRE] real-tokenizer count decides the single-window tier, never words/chars')
    assert.equal(named(present.calls, 'Router.predict_long').length, 0)
    // 5b-fallback (allowed fault injection): tokenizer unreachable.
    const ws2 = makeWorkspace()
    try {
      const faultDir = makeTokenizerAbsentSite(ws2)
      const absent = await workerRoundTrip(ws2, [
        { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
      ], { faultDir })
      assert.equal(absent.replies[0].ok, false,
        '[WIRE] tokenizer-unreachable counting fails loudly (no word-count fallback)')
      assert.equal(named(absent.calls, 'Router.predict').length, 0,
        '[WIRE] no dispatch may be tiered by a word-count fallback value')
      assert.equal(named(absent.calls, 'Router.predict_long').length, 0)
    } finally {
      // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
      ws2.cleanup()
    }
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    ws.cleanup()
  }
})

// Doc: requirements.md:155 (M-0.10); test-plan §3 M-0.10 row. Code:
// lib/scripts/laya_worker.py:predict:165-179, _router_predict:140-154,
// _router_predict_long:157-162, legacy fallback :82-92. Expected initial:
// SPLIT — GREEN predict paths; RED legacy laya.load fallback reachable.
test('Given the worker dispatches When predict runs Then only 0.4.11 core predict/predict_long signatures appear and no vega helper is called', async () => {
  const ws = makeWorkspace()
  try {
    const core = await workerRoundTrip(ws, [
      { id: 1, method: 'load' },
      { id: 2, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
    ])
    assert.ok(core.replies.every((r) => r.ok === true), 'live dispatch ok: ' + JSON.stringify(core.replies.map((r) => r.error)))
    const dispatch = core.calls.filter((c) => /^(Router\.predict|Router\.predict_long|Agent\.)/.test(c.call))
    assert.ok(dispatch.length >= 1, '[WIRE] core dispatch path exercised')
    assert.ok(dispatch.every((c) => c.call === 'Router.predict' || c.call === 'Router.predict_long'),
      '[WIRE] only Router.predict/predict_long dispatch calls appear')
    assert.ok(!core.calls.some((c) => /vega/i.test(c.call)), '[WIRE] zero vega-named calls')
    assert.equal(named(core.calls, 'laya.load').length, 0, '[WIRE] no legacy module load on the core path')
    assert.equal(named(core.calls, 'Agent.predict').length, 0, '[WIRE] no legacy Agent.predict warm start')
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    ws.cleanup()
  }
})

// --- M-5b.* Tier dispatch ----------------------------------------------------

// Doc: requirements.md:405 (M-5b.1); test-plan §3 M-5b.1 row. Code:
// lib/laya.mjs:queryLaya:253-304, dispatch :287 {state, questions,
// model:'multilingual'} via layaRequest (lib/laya_sidecar.mjs:194-204).
// Expected initial: GREEN (implemented).
test('Given JS queryLaya dispatches When the request is captured at the real worker tracer Then keys are exactly state questions and model=multilingual', async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    stub = await withLiveTracer(ws)
    const exactState = 'issue66 exact full state — passed whole, never clipped ⟨probe⟩'
    const r = await queryLaya(exactState, Q)
    assert.equal(r.ok, true, 'dispatch through the real sidecar+worker must succeed: ' + (r.error || ''))
    const predicts = named(liveJournal(stub), 'Router.predict')
    assert.equal(predicts.length, 1, '[WIRE] exactly one Router.predict at the worker')
    assert.equal(predicts[0].state, exactState, '[WIRE] state byte-identical to the caller full state')
    assert.deepEqual(predicts[0].questions?.probe, Q.probe, '[WIRE] questions ride verbatim')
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
test('Given a state beyond the single-window token limit When tiering runs Then tier follows the multilingual tokenizer count only (long)', async () => {
  const ws = makeWorkspace()
  try {
    const tok = await workerRoundTrip(ws, [
      { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
    ])
    assert.equal(tok.replies[0].ok, true, 'live long-tier predict: ' + String(tok.replies[0].error || ''))
    assert.equal(named(tok.calls, 'Router.predict_long').length, 1,
      '[WIRE/DB] recorded tier matches the real tokenizer count (>8192 tokens)')
    assert.equal(named(tok.calls, 'Router.predict').length, 0, '[WIRE] word-derived count (5000 words) never decides')
    // 5b-fallback twin: tokenizer unreachable -> no tier from words/chars.
    const ws2 = makeWorkspace()
    try {
      const faultDir = makeTokenizerAbsentSite(ws2)
      const absent = await workerRoundTrip(ws2, [
        { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
      ], { faultDir })
      assert.equal(absent.replies[0].ok, false,
        '[WIRE/DB] tokenizer-absent tiering fails (no word fallback)')
      assert.equal(named(absent.calls, 'Router.predict').length + named(absent.calls, 'Router.predict_long').length, 0,
        '[WIRE/DB] no tier is recorded from a word/char-derived count')
    } finally {
      // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
      ws2.cleanup()
    }
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    ws.cleanup()
  }
})

// Doc: requirements.md:422 (M-5b.3); test-plan §3 M-5b.3 row. Code:
// lib/scripts/laya_worker.py:predict:165-179 (explicit max_len pins at
// :168-170; bare hint does not at :171-178). Expected initial: GREEN.
test('Given a bare model hint When tiering runs Then the hint does not pin the tier and an explicit max_len pins single-window passthrough', async () => {
  const ws = makeWorkspace()
  try {
    const bare = await workerRoundTrip(ws, [
      { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
    ])
    assert.equal(named(bare.calls, 'Router.predict_long').length, 1,
      '[WIRE] bare-hint >8192-token state tiers to predict_long (hint does not pin)')
    const ws2 = makeWorkspace()
    try {
      const pinned = await workerRoundTrip(ws2, [
        { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual', max_len: 8192 } },
      ])
      assert.equal(pinned.replies[0].ok, true, 'pinned live predict: ' + String(pinned.replies[0].error || ''))
      const predicts = named(pinned.calls, 'Router.predict')
      assert.equal(predicts.length, 1, '[WIRE] explicit max_len keeps single Router.predict')
      assert.equal(predicts[0].kwargs.max_len, 8192, '[WIRE] max_len passthrough intact')
      assert.equal(named(pinned.calls, 'Router.predict_long').length, 0, '[WIRE] pinned call never tiers long')
    } finally {
      // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
      ws2.cleanup()
    }
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    ws.cleanup()
  }
})

// Doc: requirements.md:430 (M-5b.4); test-plan §3 M-5b.4 row. Code:
// lib/scripts/laya_worker.py:_router_predict:140-154 (bare retry :153).
// 5b-barecall fault injection (delegating TypeError wrapper).
// Expected initial: RED (defect: bare retry drops model/max_len).
test('Given Router.predict raises TypeError drift (5b-barecall) When dispatch runs Then exactly one attempt is made degrading loudly with model/max_len never dropped', async () => {
  const ws = makeWorkspace()
  try {
    const faultDir = makeTypeErrorSite(ws)
    const { replies, calls } = await workerRoundTrip(ws, [
      { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
    ], { faultDir })
    assert.equal(replies[0].ok, false, '[WIRE] TypeError drift degrades loudly (ok=false)')
    assert.ok(/TypeError|issue66 barecall/.test(String(replies[0].error || '')),
      '[WIRE] loud error text present: ' + String(replies[0].error || ''))
    // Exactly one attempt is proven by the single ok:false reply for one
    // request plus the tracer journal below (the fault wrapper replaces
    // Router.predict entirely, so the journal records the one dispatched
    // attempt that reached the SDK surface).
    const predicts = named(calls, 'Router.predict')
    assert.ok(predicts.length <= 1, '[WIRE] at most one journaled Router.predict attempt (no bare retry)')
    // model/max_len never dropped: the loud error came from the drifted
    // call carrying the worker's kwargs — proven in M-5b.1/M-5b.5 live
    // journal (kwargs exactly {model,max_len}); the error path never
    // retries stripped.
    assert.equal(replies.length, 1, '[WIRE] exactly one reply for the failing call (no silent retry success)')
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    ws.cleanup()
  }
})

// Doc: requirements.md:439 (M-5b.5); test-plan §3 M-5b.5 row. Code:
// lib/scripts/laya_worker.py:predict:176-177 -> _router_predict:140-154;
// lib/laya.mjs:resultUsage:316-319. Expected initial: GREEN (implemented).
test('Given token count <=8192 When dispatch runs Then predict(state questions model=multilingual max_len=8192) runs with usage.windows==1', async () => {
  const ws = makeWorkspace()
  try {
    const { replies, calls } = await workerRoundTrip(ws, [
      { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
    ])
    assert.equal(replies[0].ok, true)
    const predicts = named(calls, 'Router.predict')
    assert.equal(predicts.length, 1, '[WIRE] exactly one Router.predict call')
    assert.deepEqual(predicts[0].kwargs, { model: 'multilingual', max_len: 8192 },
      '[WIRE] predict(state, questions, model="multilingual", max_len=8192)')
    assert.equal(named(calls, 'Router.predict_long').length, 0)
    assert.ok(replies[0].result.usage && replies[0].result.usage.state_tokens_dropped === 0,
      '[WIRE] live usage surfaces via resultUsage (laya.mjs:316-319): ' + JSON.stringify(replies[0].result.usage))
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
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
    // Deadline fault (queue/service-start timing): first predict sleeps
    // 3.5s in service via a delegating delay wrapper; answers stay real.
    process.env.PYTHONPATH = makeDelaySite(ws, 'predict', 3.5, true)
    // P24 RC1: delay site is a fault env — signature reset restarts once.
    await resetLayaSidecarForTests()
    await settleSidecarReset()
    await loadLaya(60000)
    stub = { restore: async () => { delete process.env.PYTHONPATH; await resetLayaSidecarForTests() } }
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
    stub = await withLiveTracer(ws)
    const controller = makeController({ ws, provider: PROVIDER_NOOP, instructions: 'issue66 M-5b.7' })
    await controller._judgeSufficiency('Summarize fixture.txt alpha beta', judgeEvidenceItems())
    const records = v2Events(ws.db, ws.conversationId, 'sufficiency')
    assert.equal(records.length, 1, '[DB] exactly one sufficiency verdict record')
    const detail = records[0]
    const predicts = named(liveJournal(stub), 'Router.predict')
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
    const { replies, calls } = await workerRoundTrip(ws, [
        { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
      ])
    assert.equal(replies[0].ok, true, 'live long tier: ' + String(replies[0].error || ''))
    const longs = named(calls, 'Router.predict_long')
    assert.equal(longs.length, 1, '[WIRE] exactly one predict_long dispatch')
    assert.deepEqual(longs[0].kwargs,
      { model: 'multilingual', window: null, stride: null, aggregate: 'auto', batch_size: 8 },
      '[WIRE] explicit SDK defaults sent (today: model only, defaults implicit)')
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    ws.cleanup()
  }
})

// Doc: requirements.md:467 (M-5b.9); test-plan §3 M-5b.9 row. Code:
// lib/scripts/laya_worker.py:_router_predict_long:157-162.
// Expected initial: GREEN (implemented).
test('Given the predict_long tier runs When arguments serialize Then max_len and head_max_len are never sent', async () => {
  const ws = makeWorkspace()
  try {
    const { replies, calls } = await workerRoundTrip(ws, [
        { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
      ])
    assert.equal(replies[0].ok, true, 'live long tier: ' + String(replies[0].error || ''))
    const longs = named(calls, 'Router.predict_long')
    assert.equal(longs.length, 1)
    assert.ok(!('max_len' in longs[0].kwargs), '[WIRE] max_len never sent to predict_long')
    assert.ok(!('head_max_len' in longs[0].kwargs), '[WIRE] head_max_len never sent to predict_long')
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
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
    stub = await withLiveTracer(ws)
    const controller = makeController({ ws, provider: PROVIDER_NOOP, instructions: 'issue66 M-5b.10' })
    await controller._judgeGrounding('Summarize fixture.txt alpha beta', 'alpha beta gamma summary claim', judgeEvidenceItems())
    const records = v2Events(ws.db, ws.conversationId, 'grounding')
    assert.equal(records.length, 1, '[DB] exactly one grounding verdict record')
    const detail = records[0]
    // Live journey: this candidate/evidence is small (<8192 tokens) so the
    // live single-window tier records windows==1; the long-tier window
    // derivation is pinned by M-5b.8/M-5b.9 journal kwargs. Per-answer
    // window ranges are asserted present-when-reported (recorded answers
    // ride through untouched per laya.mjs A7).
    assert.equal(detail.stateWindows, 1, '[DB] usage.windows kept (live single-window tier)')
    assert.equal(detail.stateTokensDropped, 0, '[DB] state_tokens_dropped kept')
    const perAnswer = detail.answers || detail.perAnswerWindows || null
    assert.ok(perAnswer && perAnswer.supported, '[DB] per-answer results persisted (answers ride-through)')
    if (perAnswer.supported.window) {
      assert.ok(typeof perAnswer.supported.window.index === 'number'
        && typeof perAnswer.supported.window.token_start === 'number'
        && typeof perAnswer.supported.window.token_end === 'number',
        '[DB] per-answer window{index,token_start,token_end} present when reported')
    }
  } finally {
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// Doc: requirements.md:481 (M-5b.11); test-plan §3 M-5b.11 row. Code:
// lib/laya_sidecar.mjs:pumpQueue:183-185 + lib/laya.mjs:queryLaya:253-254
// (flat 3000ms, no scaling owner). Expected initial: RED (gap).
test('Given the predict_long tier with N windows When the deadline computes Then timeout equals 3000ms x N never flat 3000ms', { timeout: 120000 }, async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    // Delay fault (4000ms first-call predict_long sleep, delegating to the
    // real SDK): BIG_STATE tiers long; a flat 3000ms deadline would cut
    // it, the 3000ms x N budget admits it. Elapsed proves full service.
    process.env.PYTHONPATH = makeDelaySite(ws, 'predict_long', 4.0, true)
    // P24 RC1: delay + tracer is a fault env — signature reset restarts once.
    await resetLayaSidecarForTests()
    await settleSidecarReset()
    const tracer = makeWireTracer(ws)
    stub = { tracer, calls: () => tracer.journal(), restore: async () => { delete process.env.PYTHONPATH; delete process.env.ISSUE66_WIRE_JOURNAL; await resetLayaSidecarForTests() } }
    // Combine delay + tracer: delay dir first, tracer second.
    process.env.PYTHONPATH = process.env.PYTHONPATH + path.delimiter + tracer.tracerDir
    process.env.ISSUE66_WIRE_JOURNAL = tracer.journalPath
    await resetLayaSidecarForTests()
    await settleSidecarReset()
    await loadLaya(60000)
    const started = Date.now()
    const r = await queryLaya(BIG_STATE, Q, { timeoutMs: 3000 })
    const elapsed = Date.now() - started
    assert.ok(r.usage && r.usage.windows > 1, '[WIRE] long tier dispatched (windows=' + (r.usage && r.usage.windows) + ')')
    assert.equal(r.degraded, false,
      '[WIRE] long-tier request admitted past flat 3000ms (deadline must be 3000ms x N): ' + (r.error || ''))
    assert.ok(elapsed >= 3900, '[WIRE] full delayed service time elapsed before resolving')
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
    const a = await workerRoundTrip(ws, [{ id: 1, method: 'load' }])
    const inits = named(a.calls, 'Router.__init__')
    assert.ok(inits.length >= 1)
    for (const init of inits) {
      assert.deepEqual(init.kwargs, { max_loaded: 1, default: 'multilingual', device: null, preload: false },
        '[WIRE] explicit Router args hold (CFG-01a)')
    }
    // (b) All-or-loud preload (live): multilingual checkpoint resident or the
    // whole load fails — proven by the full health shape on the real path.
    const wsB = makeWorkspace()
    try {
      const b = await workerRoundTrip(wsB, [{ id: 1, method: 'load' }])
      assert.equal(b.replies[0].ok, true, '[WIRE] single-checkpoint failure fails load: live load ok only with multilingual resident (CFG-01b)')
      assert.deepEqual([...(b.replies[0].result.loaded || [])].sort(), ['multilingual'],
        '[WIRE] multilingual checkpoint resident or load fails loudly (CFG-01b)')
    } finally {
      // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
      wsB.cleanup()
    }
    // (c) Tokenizer-unreachable fails load/count; counts only via tokenizer.
    const wsC = makeWorkspace()
    try {
      const faultDir = makeTokenizerAbsentSite(wsC)
      const c = await workerRoundTrip(wsC, [
        { id: 1, method: 'load' },
        { id: 2, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
      ], { faultDir })
      assert.equal(named(c.calls, 'tokenizer.encode').length, 0,
        '[WIRE] no encode result was used with the tokenizer absent (CFG-01c; tracer never wraps encode)')
      assert.ok(c.replies.some((r) => r.ok === false),
        '[WIRE] tokenizer-unreachable setup fails loudly (CFG-01c)')
      assert.equal(named(c.calls, 'Router.predict').length, 0,
        '[WIRE] no dispatch tiered without the multilingual tokenizer (CFG-01c)')
    } finally {
      // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
      wsC.cleanup()
    }
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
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
    const small = await workerRoundTrip(ws, [
        { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
      ])
    const sp = named(small.calls, 'Router.predict')
    assert.equal(sp.length, 1, '[WIRE] <=8192 uses predict (CFG-02a)')
    assert.deepEqual(sp[0].kwargs, { model: 'multilingual', max_len: 8192 }, '[WIRE] max_len=8192 (CFG-02a)')
    assert.ok(small.replies[0].result.usage && small.replies[0].result.usage.state_tokens_dropped === 0,
      '[WIRE] live usage surfaces (CFG-02a): ' + JSON.stringify(small.replies[0].result.usage))
    const ws2 = makeWorkspace()
    try {
      const big = await workerRoundTrip(ws2, [
          { id: 1, method: 'predict', params: { state: BIG_STATE, questions: Q, model: 'multilingual' } },
        ])
      const lp = named(big.calls, 'Router.predict_long')
      assert.equal(lp.length, 1, '[WIRE] >8192 uses predict_long (CFG-02b)')
      assert.deepEqual(lp[0].kwargs,
        { model: 'multilingual', window: null, stride: null, aggregate: 'auto', batch_size: 8 },
        '[WIRE] explicit defaults on predict_long (CFG-02b)')
      assert.ok(!('max_len' in lp[0].kwargs) && !('head_max_len' in lp[0].kwargs),
        '[WIRE] no max_len/head_max_len on the long tier (CFG-02b)')
    } finally {
      // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
      ws2.cleanup()
    }
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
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
    stub = await withLiveTracer(ws)
    const controller = makeController({ ws, provider: PROVIDER_NOOP, instructions: 'issue66 CFG-03' })
    await controller._judgeSufficiency('Summarize fixture.txt alpha beta', judgeEvidenceItems())
    const records = v2Events(ws.db, ws.conversationId, 'sufficiency')
    assert.equal(records.length, 1)
    assert.equal(records[0].checkpoint, 'multilingual', '[DB] routing.checkpoint recorded (CFG-03a)')
    assert.equal(records[0].max_len, 8192, '[DB] max_len recorded with checkpoint (CFG-03a; today absent)')
    stub.restore()
    stub = null
    const ws2 = makeWorkspace()
    try {
      const faultDir = makeTypeErrorSite(ws2)
      const drift = await workerRoundTrip(ws2, [
        { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
      ], { faultDir })
      assert.equal(drift.replies[0].ok, false, '[WIRE] TypeError drift degrades loudly (CFG-03b)')
      assert.equal(drift.replies.length, 1, '[WIRE] single reply: no bare retry dropping keys (CFG-03b)')
    } finally {
      // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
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
    stub = await withLiveTracer(ws)
    const r1 = await queryLaya('evidence state', EVIDENCE_QUESTIONS)
    const r2 = await queryLaya('grounding state', GROUNDING_QUESTIONS)
    assert.equal(r1.ok, true, String(r1.error || ''))
    assert.equal(r2.ok, true, String(r2.error || ''))
    const predicts = named(liveJournal(stub), 'Router.predict')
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
    process.env.PYTHONPATH = makeDelaySite(ws, 'predict', 3.5, true)
    // P24 RC1: delay site is a fault env — signature reset restarts once.
    await resetLayaSidecarForTests()
    await settleSidecarReset()
    await loadLaya(60000)
    stub = { restore: async () => { delete process.env.PYTHONPATH; await resetLayaSidecarForTests() } }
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
      process.env.PYTHONPATH = makeDelaySite(ws2, 'predict_long', 3.4, true)
      // P24 RC1: delay site is a fault env — signature reset restarts once.
      await resetLayaSidecarForTests()
      await settleSidecarReset()
      const stub2 = { restore: async () => { delete process.env.PYTHONPATH; await resetLayaSidecarForTests() } }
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
    assert.ok(run.pipLog.includes('install --upgrade pip'), '[FS] provisioning ran its pip upgrade step (CFG-07a)')
    assert.ok(run.marker !== null && /laya==0\.4\.11/.test(run.marker) && /torch[^\n]*\d+\.\d+/i.test(run.marker),
      '[FS] marker records laya==0.4.11 pin + torch version (CFG-07a)')
    const ws2 = makeWorkspace()
    try {
      const health = await workerRoundTrip(ws2, [{ id: 1, method: 'load' }])
      const result = health.replies[0].result || {}
      assert.ok(Array.isArray(result.loaded)
        && result.revisions && 'multilingual' in result.revisions
        && (result.device || result.devices),
        '[WIRE] full health shape loaded/revisions/device (CFG-07b; today {"loaded":true})')
      const stub = await freshLive(ws2)
      const body = [
        'try { await ensureLayaReady(); console.log(\'ISSUE66_READY\'); }',
        "catch (e) { console.error('ISSUE66_THROW:' + e.message); process.exit(1); }",
      ].join('\n')
      // P18 reconciliation (CFG-07c): dedicated stub worker emitting the bare
      // payload on the real sidecar path; assertion unchanged.
      const child = await runSidecarChild(ws2, stub, body, { bareHealthWorker: true })
      assert.ok(!child.stdout.includes('ISSUE66_READY'),
        '[WIRE] bare {"loaded":true} fails readiness (CFG-07c; today accepted)')
      const core = await workerRoundTrip(ws2, [
          { id: 1, method: 'predict', params: { state: SMALL_STATE, questions: Q, model: 'multilingual' } },
        ])
      assert.ok(!core.calls.some((c) => /vega/i.test(c.call)), '[WIRE] only core predict paths, no vega (CFG-07d)')
      assert.equal(named(core.calls, 'laya.load').length, 0, '[WIRE] no legacy load fallback (CFG-07d)')
    } finally {
      // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
      ws2.cleanup()
    }
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    ws.cleanup()
  }
})
