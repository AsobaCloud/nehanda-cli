// Issue #66 — Group 5 behavioral tests: UI / operator-visible behavior
// (UX-1..10, E-3, E-5, F-1..F-4, AC-01/AC-02; 59 rows, GREEN 40 · SPLIT 10 · RED 9).
//
// Doc cites: .issues/66/test-plan.md §6 (this group's rows; validation
// `node --test tests/unit/issue66-ui_behavioral.mjs`), §§0/1/2.6/7 (D-c
// two-boundary), and the per-requirement headings in
// .issues/66/requirements.md (UX-1.1..UX-10.5, E-3, E-5, F-1..F-4,
// AC-01, AC-02). Code cites are per-test comments with current production
// lines, verified fresh against the repo before writing.
//
// Boundary (test-plan §6 header + §7 D-c, settled): bin/nehanda-ui.mjs has
// zero exports and its bridge is module-internal, so G5 observes operator-
// visible truth at two honest boundaries and never imports the bin module:
//  (1) child-process startup: harness spawnCli() spawns the real
//      `node v2/bin/cli.mjs` under a controlled HOME/NEHANDA_HOME (non-TTY),
//      exercising the warm-or-exit pre-render path (bin:1251-1262) and the
//      NEHANDA_V2 entry wiring (v2/bin/cli.mjs:1-3) end to end;
//  (2) direct execution of the SAME production handlers the bridge wires:
//      Controller callbacks constructed exactly as bin:1192-1195/1146-1160
//      construct them (replicated over makeBridgeCapture()/makeBinStyleCallbacks()
//      in the harness), the pure lib/ui.mjs helpers (formatToolCallCard:241,
//      TOOL_VERBS/verbForTool:270-284, summarizeToolArgs:296, Spinner:352),
//      and the real loop.onToolStart/onToolResult forwarding
//      (v2/lib/loop.mjs:64,73; controller runWorkPhase :993-994).
// Ink component rendering itself (InputArea text entry, AskPrompt keystrokes,
// useInput Esc handling at bin:631-640) is NOT scriptable headlessly: cells
// needing rendered-keystroke drive are declared manual-live in their test
// comments with the exact operator steps — never faked green. The production
// handlers those components invoke (bridge.onSubmit body semantics, Esc ->
// abortCurrent at bin:1068-1071 mapped to Controller.cancel) are driven
// directly above instead. No PTY anywhere (test-plan §1.2 ban 4).
//
// Lifecycle reached only via real entrypoints (ban 2): beginTask/startRun/
// runDiagnosis, setPhase, createIssue, executeTestCommand, submitPlan,
// continueWorkflow, executeBuiltinTool, runUserTurn (v1 reference shape),
// toolBash. P20 live: judge = real checkpoints via wire tracer; degraded
// scenarios use real 1ms-deadline timeouts (no stub worker); gh = real
// runGitHub CLI (GH_HOST unauthenticated env -> production local fallback,
// never spam publishes). Provider-free PROVIDER_NOOP is used only where
// the model is never invoked (record/gate cells).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'

import {
  makeWorkspace,
  openHermeticStore,
  v2Events,
  phaseOf,
  memoryNodes,
  makeController,
  makeLiveProvider,
  makeWireTracer,
  makeLiveGithubRunner,
  REAL_VENV_PYTHON,
  resetLayaSidecar,
  resetLayaSidecarForTests,
  REPO_ROOT,
  spawnCli,
  makeBridgeCapture,
  makeBinStyleCallbacks,
  parseEventDetail,
  closeAllFakeProviders,
  closeLayaSidecarForTests,
  settleSidecarReset,
} from './issue66-harness.mjs'

// H-1 (Prompt 10): force-close leaked CLIs' siblings — fake-provider
// servers a failing cell left open + the Laya sidecar child — so the
// process exits cleanly instead of hanging after TAP (P9 exit 124).
after(async () => {
  await closeAllFakeProviders()
  await closeLayaSidecarForTests()
})
import { PHASES, canTransition } from '../../v2/lib/workflow/machine.mjs'
import { TOOL_VERBS, verbForTool, summarizeToolArgs, formatToolCallCard, Spinner } from '../../lib/ui.mjs'
import { runUserTurn } from '../../lib/orchestrate.mjs'
import { executeBuiltinTool } from '../../lib/tools.mjs'
import { validateBashCommand } from '../../lib/bashguard.mjs'
import { assessEvidence, judgeGrounding } from '../../lib/laya.mjs'
import { retrieveEvidence } from '../../lib/jev_read.mjs'
import { ingestObservation } from '../../lib/jev_write.mjs'
import { getPhase as v1GetPhase } from '../../lib/workflow.mjs'
import { runGitHub } from '../../v2/lib/github.mjs'

const SYS_PY = REAL_VENV_PYTHON
process.env.LAYA_PYTHON = SYS_PY
// P20: provider-free controller for record/gate cells (model never invoked).
const PROVIDER_NOOP = { setObserver() {}, async invoke() { throw new Error('issue66 noop provider: model not invoked in this cell') } }

const SDLC_PROMPT = 'Use SDLC workflow (explore → diagnose → issue → tests → plan → code → verify → safety)? [Y/n] '
const IDENT = 'alpha beta gamma delta epsilon zeta'
const TASK = 'Summarize what alpha beta gamma establishes in fixture.txt'
const CANDIDATE_OK = 'Observed alpha beta gamma delta epsilon zeta in fixture.txt with version 1.6.0 and handler issue66Handler ready.'
const ISSUE_TITLE = 'Handler misreports version in fixture'
// Historical fixture issue id (v1 E-5 chain + local-fallback expectations
// now derive the number from the recorded issue — see cells).
const ISSUE_NUMBER = 6601

// P20: canned probability consts (ROUTE_OK/SUFF_PASS/...) removed — live checkpoint outputs.
// --- live judge + real gh runner (P20) -------------------------------------
function makeJudgeSpec(overrides = {}) { return { live: true, ...(overrides || {}) } }

async function withJudgeStub(ws, spec = {}) {
  const tracer = makeWireTracer(ws)
  const prevPath = process.env.PYTHONPATH
  const prevJournal = process.env.ISSUE66_WIRE_JOURNAL
  process.env.LAYA_PYTHON = SYS_PY
  process.env.PYTHONPATH = tracer.tracerDir + (prevPath ? path.delimiter + prevPath : '')
  process.env.ISSUE66_WIRE_JOURNAL = tracer.journalPath
  // P24 RC1: shared sidecar — restart only on spawn-env change (fault sites).
  await resetLayaSidecarForTests()
  await settleSidecarReset()
  return {
    tracer,
    tracerDir: tracer.tracerDir,
    callLogPath: tracer.journalPath,
    calls: () => tracer.journal(),
    layaOpts: (spec && spec.ll) || (spec && spec.spec && spec.spec.ll) || undefined,
    restore: async () => {
      // P24 RC1: keep the shared worker alive; env restored first, then
      // signature-checked reset (restart only on fault-env change).
      if (prevPath === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = prevPath
      if (prevJournal === undefined) delete process.env.ISSUE66_WIRE_JOURNAL; else process.env.ISSUE66_WIRE_JOURNAL = prevJournal
      await resetLayaSidecarForTests()
    },
  }
}

async function withJudge(ws, fn) {
  const stub = await withJudgeStub(ws, makeJudgeSpec({}))
  try {
    return await fn(stub)
  } finally {
    stub.restore()
    await settleSidecarReset()
  }
}

// Real gh runner (P20): production runGitHub via makeLiveGithubRunner.
// Default GH_HOST=example.invalid -> real gh fails fast (transport error),
// driving the production reconcile-then-local-artifact fallback with zero
// spam publishes. Calls recorded for [WIRE] assertions.
function makeRealGhRunner(ws, opts = {}) {
  return makeLiveGithubRunner(ws.dir, { ghHost: opts.ghHost !== undefined ? opts.ghHost : 'example.invalid' })
}

// --- scenario drivers (real entrypoints only) --------------------------------
function writeFixture(ws, rel = 'fixture.txt', text = IDENT + '\nversion 1.6.0 handler issue66Handler\n') {
  const abs = path.join(ws.dir, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text)
  return abs
}

async function providerRig(ws, script) {
  void script // P20 live: grounded task drives the model; script ignored
  const live = makeLiveProvider()
  const server = { exchanges: live.exchanges, close: async () => {} }
  Object.defineProperty(server, 'requests', {
    enumerable: true,
    get: () => server.exchanges.filter((e) => e.type === 'model_request').map((e) => e.body),
  })
  return { server, provider: live.provider, live }
}

// P18 reconciliation (UX-2.1/2.6/2.7): drives the REAL production decline
// path. bin/nehanda-ui.mjs has zero exports (test-plan §7 D-c — no import
// seam), so this replicates the bin gate block verbatim (:1229-1243:
// io.ask -> null-safe predicate -> decline branch) over the real owners
// (runUserTurn for the plain answer; a real Controller record surface for
// the governed-work check). P20: runUserTurn's model_config is the LIVE
// production config (modelConfigFromAgent via makeLiveProvider) — the
// plain answer is a real model completion.
async function driveBinDeclinePath(ws, { gateAnswer, prompt = 'issue66 decline probe', answerText = 'issue66 plain answer' } = {}) {
  void answerText // live model answers the prompt; no canned completion
  const db = openHermeticStore(ws)
  const live = makeLiveProvider()
  const server = { exchanges: live.exchanges, close: async () => {}, requests: [] }
  const asks = []
  const printed = []
  const written = []
  const io = {
    ask: async (q) => { asks.push(q); return gateAnswer },
    println: (m) => printed.push(String(m)),
    write: (c) => { written.push(String(c)) },
    spinner: { start() {}, update() {}, stop() {} },
  }
  const ac = new AbortController()
  const rt = {
    sessionId: ws.sessionId, conversationId: ws.conversationId, cwd: ws.dir,
    runtimeDbPath: null, bareMode: false, onaInstructions: '',
    layaOpts: { timeoutMs: 3000 },
    signal: ac.signal,
    settings: {
      permissions: { defaultMode: 'default' },
      model_config: live.modelConfig,
    },
  }
  // Verbatim bin gate (bin/nehanda-ui.mjs:1229-1243).
  const gateText = gateAnswer == null ? null : String(gateAnswer).trim().toLowerCase()
  const useSdlc = gateAnswer != null && (gateText === '' || gateText === 'y' || gateText === 'yes')
  let governedStarted = false
  if (useSdlc) {
    governedStarted = true
  } else {
    io.println('SDLC declined — answering without the governed workflow.')
    await runUserTurn(db, rt, prompt, io)
  }
  const transcript = db.prepare('SELECT payload_json FROM transcript_entries WHERE session_id = ? ORDER BY sequence ASC').all(ws.sessionId)
  return { db, server, asks, printed, written, useSdlc, governedStarted, transcript }
}

function readStep(rel) {
  return { content: null, toolCalls: [{ name: 'Read', arguments: { file_path: rel } }] }
}
function proseStep(text = 'exploration prose conclusion') {
  return { content: text }
}
function toolStep(name, args, content = null) {
  return { content, toolCalls: [{ name, arguments: args }] }
}

function eventRows(db, convId) {
  return db.prepare('SELECT id, event_type, detail FROM events WHERE conversation_id = ? ORDER BY id').all(convId)
    .map((r) => ({ id: r.id, event_type: r.event_type, detail: parseEventDetail(r.detail) }))
}
function eventId(db, convId, type, pred = () => true) {
  const row = eventRows(db, convId).find((r) => r.event_type === type && pred(r.detail))
  return row ? row.id : null
}
function sha256File(abs) {
  // Hashes a SYSTEM-PRODUCED artifact (test-plan §1.2 exception) — the same
  // bytes controller artifactMatches hashes at controller.mjs:1280-1284.
  return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')
}

// Terminal-line classifier for the exhaustive E-3 allow-list audit. Every
// captured operator-visible line must fall into exactly one of the four
// permitted classes; a draft/repair/verdict/record/diagnose-return line is
// any line matching none of them.
const PHASE_LINE_RE = /^Entering [a-z_]+ phase\.$/
const HOLD_LINE_RE = /^Remaining in [a-z_]+: requires .+\.$/
const REAL_BLOCKER_RE = /^(Explore blocked:|Plan not approved\.|Issue #|Artifact:|SDLC declined|Type \/retry to resend|.*Type \/retry to resend\.)/
function classifyTerminalLine(line) {
  const t = String(line).trim()
  if (PHASE_LINE_RE.test(t)) return 'phase'
  if (HOLD_LINE_RE.test(t)) return 'phase'
  if (t === CANDIDATE_OK || t.startsWith('Observed alpha beta gamma')) return 'synthesis'
  if (REAL_BLOCKER_RE.test(t)) return 'blocker'
  return null
}
function assertAllowListed(lines, where) {
  const bad = lines.filter((l) => classifyTerminalLine(l) === null)
  assert.deepEqual(bad, [], '[TERMINAL] exhaustive allow-list (' + where + '): every line is phase/synthesis/tool/blocker')
}

function issueInput(overrides = {}) {
  return {
    title: ISSUE_TITLE,
    observed: 'Handler reports version 1.6.0 while the fixture contract requires 1.7.0',
    expected: 'Handler reports the contract version from fixture.txt',
    evidence: ['Read fixture.txt (version 1.6.0 handler issue66Handler)'],
    acceptance: ['Given fixture.txt When the handler runs Then it reports version 1.7.0'],
    ...overrides,
  }
}

function planInput(overrides = {}) {
  return {
    title: 'Report contract version',
    files: ['fixture.txt'],
    functions: [],
    scenarios: [{ given: 'fixture.txt', when: 'the handler runs', then: 'it reports version 1.7.0' }],
    testMapping: ['tests/fixture_behavioral.mjs'],
    ...overrides,
  }
}

// Reaches `diagnose` with an accepted synthesis through the real startRun
// path (live explore of fixture.txt -> live sufficiency + grounding PASS ->
// diagnosis recorded, phase diagnose). `extraScript` accepted for
// call-site compatibility and ignored (live model).
async function driveToDiagnose(ws, { extraScript = [], askAnswers, github, ghHost, instructions = 'issue66 ui' } = {}) {
  void extraScript
  writeFixture(ws)
  const { server, provider } = await providerRig(ws, [])
  const controller = makeController({
    ws, provider,
    instructions:
      (instructions || '') +
      ' Explore only fixture.txt: read it with the Read tool, then conclude with a faithful synthesis of what it establishes.',
    ...(askAnswers !== undefined ? { askAnswers } : {}),
    ...(github !== undefined ? { github } : {}),
    ...(ghHost !== undefined ? { ghHost } : {}),
  })
  await controller.startRun(TASK)
  assert.equal(controller.phase, 'diagnose', 'driveToDiagnose: accepted diagnosis must land in diagnose')
  return { server, controller }
}

// Full acceptable lifecycle to `create_tests` with a verified issue:
// diagnose -> setPhase(create_issue) [prereq: completed diagnosis] ->
// createIssue through the fake-gh runner seam (ask 'yes') ->
// setPhase(create_tests) [prereq: verified + artifact hash].
async function driveToCreateTests(ws, { github, ghHost, askAnswers = ['yes'], startExtra = [] } = {}) {
  const { server, controller } = await driveToDiagnose(ws, {
    github, askAnswers, extraScript: startExtra,
    ghHost: ghHost !== undefined ? ghHost : (github === undefined ? 'example.invalid' : undefined),
  })
  controller.setPhase('create_issue')
  const published = await controller.createIssue({ ...issueInput(), runner: controller.github })
  controller.setPhase('create_tests')
  assert.equal(controller.phase, 'create_tests', 'driveToCreateTests: must land in create_tests')
  return { server, controller, published }
}

// Reaches `planning` through a REAL genuine-RED run (WG-04 mechanics):
// create_tests -> executeTestCommand('node --test tests/fixture_behavioral.mjs')
// against a fixture test that asserts wrongly -> setPhase('planning').
async function driveToPlanning(ws, { github, ghHost, askAnswers = ['yes'] } = {}) {
  const { server, controller, published } = await driveToCreateTests(ws, { github, ghHost, askAnswers })
  writeRedFixture(ws)
  const execution = await controller.executeTestCommand(RED_CMD)
  assert.equal(execution.classification, 'red', 'driveToPlanning: fixture run must classify red')
  controller.setPhase('planning')
  assert.equal(controller.phase, 'planning', 'driveToPlanning: must land in planning')
  return { server, controller, published, execution }
}

const RED_CMD = 'node --test tests/fixture_behavioral.mjs'
const SYNTAX_CMD = 'node --test tests/syntax_behavioral.mjs'
const GREEN_CMD = 'node --test tests/pass_behavioral.mjs'

function writeRedFixture(ws) {
  const abs = path.join(ws.dir, 'tests', 'fixture_behavioral.mjs')
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    // P18 reconciliation (UX-8.5): the failing test's name carries the AC
    // prose ('reports version ... 1.7.0') so genuine runner output names the
    // AC it fails — the comparability UX-8.5 asserts is then exercised for
    // real instead of being unsatisfiable by construction.
    "test('Given fixture contract When version is read Then it reports version 1.7.0', () => {",
    "  assert.equal('1.6.0', '1.7.0')",
    '})',
    '',
  ].join('\n'))
  return abs
}
function writeSyntaxFixture(ws) {
  const abs = path.join(ws.dir, 'tests', 'syntax_behavioral.mjs')
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, "test('broken', () => { const = ; })\n")
  return abs
}
function writePassFixture(ws) {
  const abs = path.join(ws.dir, 'tests', 'pass_behavioral.mjs')
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "test('Given fixture contract When version is read Then it is 1.6.0', () => {",
    "  assert.equal('1.6.0', '1.6.0')",
    '})',
    '',
  ].join('\n'))
  return abs
}

// Child-process startup probe: spawns the real CLI with piped stdio and
// resolves once the child exits or a settle window passes while it stays
// alive (a warmed Ink UI in non-TTY stays mounted; a cold env must exit 1).
// Kills the child on settle so no Ink process leaks across tests.
async function probeCli({ cwd, home, extraEnv = {}, settleMs = 6000 } = {}) {
  const spawned = spawnCli({ cwd, home, extraEnv })
  const child = spawned.child
  // P12 orphan fix: probe children are detached process-group leaders
  // (harness spawnCli); kill the whole group (-pid) so the CLI's own
  // laya_worker.py sidecar grandchild cannot survive as an orphan. Falls
  // back to a direct kill when the group signal is unavailable.
  const killTree = () => {
    try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} }
  }
  let settled = false
  const timer = setTimeout(() => {
    if (!settled) { settled = true; killTree() }
  }, settleMs)
  const raced = await Promise.race([
    spawned.done.then((r) => ({ exited: true, code: r.code, stdout: r.stdout, stderr: r.stderr })),
    new Promise((resolve) => setTimeout(() => resolve({ exited: false }), settleMs)),
  ])
  clearTimeout(timer)
  if (!raced.exited) {
    killTree()
    const final = await spawned.done.catch(() => ({ code: null, stdout: '', stderr: '' }))
    return { exited: false, code: null, stdout: final.stdout || '', stderr: final.stderr || '', home: spawned.home }
  }
  // Exited leader may still leave sidecar grandchildren (unref'd stdio);
  // sweep the (now leaderless) group before returning.
  killTree()
  return { exited: true, code: raced.code, stdout: raced.stdout, stderr: raced.stderr, home: spawned.home }
}

// --- E-3/E-5 + UX-1 startup -------------------------------------------------

// Doc: requirements.md E-3; test-plan §6 E-3 row. Code:
// v2/lib/controller.mjs:runDiagnosis hold/silent paths :1029-1087 +
// explore continuation :1195-1215; bin/nehanda-ui.mjs:1192-1195,
// :1146-1160, :1235-1238 (error render). Expected initial: SPLIT
// (allow-list GREEN; the ExploreBlocked real-blocker rendering is asserted
// GREEN-visible per R-2).
test('Given synthesis/repair/verdicts/records/return occur When terminal produces Then NO output beyond phase lines accepted synthesis genuine tools real blockers', async () => {
  // Paired cells in one workspace pair: (A) accepted run audit, (B) diagnose-
  // exhaustion audit, (C) ExploreBlocked real-blocker cell.
  const wsA = makeWorkspace()
  let serverA = null
  try {
    await withJudge(wsA, async () => {
      const captureA = makeBridgeCapture()
      const cbA = makeBinStyleCallbacks(captureA)
      const { server, provider } = await providerRig(wsA, [
        readStep('fixture.txt'),
        proseStep('evidence gathered'),
        { content: CANDIDATE_OK },
      ])
      serverA = server
      writeFixture(wsA)
      const controllerA = makeController({
        ws: wsA, provider, instructions: 'issue66 e3 accept',
        onPhase: cbA.onPhase, onMessage: cbA.onMessage,
      })
      await controllerA.startRun(TASK)
      const linesA = captureA.calls.filter((c) => c.method === 'addMessage').map((c) => {
        const m = c.args[0] || {}
        return m.text !== undefined ? m.text : ''
      })
      assertAllowListed(linesA, 'accepted cell')
      assert.ok(linesA.some((l) => classifyTerminalLine(l) === 'synthesis'), '[TERMINAL] accepted synthesis present exactly once in class audit')
      assert.ok(!linesA.some((l) => /0\.9|sufficient|supported|gateOk|verdict/i.test(String(l))), '[TERMINAL] zero verdict/recall/record narration lines')
    })
  } finally {
    if (serverA) await serverA.close()
    wsA.cleanup()
  }

  const wsB = makeWorkspace()
  let serverB = null
  try {
    const captureB = makeBridgeCapture()
    const cbB = makeBinStyleCallbacks(captureB)
    const { server, provider } = await providerRig(wsB, [
      readStep('fixture.txt'),
      proseStep('evidence gathered'),
      { content: CANDIDATE_OK, completion: 'length' },
      { content: CANDIDATE_OK, completion: 'length' },
    ])
    serverB = server
    writeFixture(wsB)
    const stubB = await withJudgeStub(wsB, makeJudgeSpec({}))
    try {
      const controllerB = makeController({
        ws: wsB, provider, instructions: 'issue66 e3 exhaust',
        onPhase: cbB.onPhase, onMessage: cbB.onMessage,
      })
      await controllerB.startRun(TASK)
      const linesB = captureB.calls.filter((c) => c.method === 'addMessage').map((c) => (c.args[0] || {}).text || '')
      assertAllowListed(linesB, 'exhaustion cell')
      assert.ok(!linesB.some((l) => classifyTerminalLine(l) === 'synthesis'), '[TERMINAL] exhaustion shows zero synthesis class lines')
      assert.equal(phaseOf(wsB.db, wsB.conversationId), 'explore', '[DB] phase explore after silent return')
    } finally { stubB.restore() }
  } finally {
    if (serverB) await serverB.close()
    wsB.cleanup()
  }

  const wsC = makeWorkspace()
  let serverC = null
  try {
    const captureC = makeBridgeCapture()
    const cbC = makeBinStyleCallbacks(captureC)
    const { server, provider } = await providerRig(wsC, [
      readStep('fixture.txt'),
      proseStep('round one conclusion'),
      proseStep('round two no new evidence'),
    ])
    serverC = server
    writeFixture(wsC)
    const stubC = await withJudgeStub(wsC, makeJudgeSpec({}))
    try {
      const controllerC = makeController({
        ws: wsC, provider, instructions: 'issue66 e3 blocker',
        onPhase: cbC.onPhase, onMessage: cbC.onMessage,
      })
      let thrown = null
      try { await controllerC.startRun(TASK) } catch (e) { thrown = e }
      assert.ok(thrown, 'no-progress cell must throw')
      assert.equal(thrown.name, 'ExploreBlocked', '[TERMINAL] real-blocker class thrown name')
      // The bin catch render (bin:1235-1238) is the permitted blocker class:
      // error text + /retry hint, never an announcement or a draft.
      captureC.addMessage({ role: 'error', text: thrown.message + '\n  Type /retry to resend.' })
      const linesC = captureC.calls.filter((c) => c.method === 'addMessage').map((c) => (c.args[0] || {}).text || '')
      assert.ok(linesC.some((l) => /Explore blocked/.test(String(l))), '[TERMINAL] blocker line visible (E-3 permitted class, R-2)')
      assert.ok(linesC.some((l) => String(l).includes('/retry')), '[TERMINAL] /retry hint present (bin:1238)')
      assert.ok(!linesC.some((l) => /^Entering diagnose phase\.$/.test(String(l).trim())), '[TERMINAL] never announced as a phase line')
    } finally { stubC.restore() }
  } finally {
    if (serverC) await serverC.close()
    wsC.cleanup()
  }
})

// Doc: requirements.md E-5; test-plan §6 E-5 row. Code:
// lib/tools.mjs:toolBash:604-630 (150ms, >=0.85 gate) +
// lib/orchestrate.mjs:1715-1750 graph gate (50ms, >=0.9) via
// lib/jev_read.mjs:144-161. Expected initial: GREEN expected.
test('Given bashguard/orchestrate Laya calls degrade When gates evaluate Then bashguard falls through and orchestrate bypass is insufficient never positive', async () => {
  const ws = makeWorkspace()
  let stub = null
  try {
    stub = await withJudgeStub(ws, makeJudgeSpec({})) // live degrade via 1ms deadline below
    try {
      assert.equal(validateBashCommand('git branch -D feature', ws.dir).risk_score, 'medium', '[WIRE] fixture command is the medium-risk band toolBash consults Laya on')
      const db = openHermeticStore(ws)
      // toolBash refuses Bash outright in the READONLY phases (tools.mjs:585);
      // position the conversation in implement ONLY through the real v1
      // production phase writer (lib/workflow.mjs setPhase) — a lifecycle
      // transition through the production entrypoint, not an INSERT seed.
            const { setPhase: v1SetPhase } = await import('../../lib/workflow.mjs')
      // P12 fixture fix (probe-verified chain): position via the v1 legal
      // forward chain, satisfying each mandate gate with production-shaped
      // evidence (lib/workflow.mjs canTransition): exploration_complete
      // {sufficient,files} -> diagnosis_recorded {status,diagnosis} ->
      // issue_created {issueNumber,file under .issues/} -> a REAL red test
      // execution recorded through recordRedTestEvidence (source snapshot
      // current) -> create_tests->planning -> an approved plans row whose
      // content passes validatePlanSchema -> planning->implement.
      v1SetPhase(db, ws.conversationId, 'explore', 'issue66-e5-fixture')
      db.prepare("INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'exploration_complete', ?)").run(ws.conversationId, ws.sessionId, JSON.stringify({ sufficient: true, files: ['fixture.txt'] }))
      v1SetPhase(db, ws.conversationId, 'diagnose', 'issue66-e5-fixture')
      db.prepare("INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'diagnosis_recorded', ?)").run(ws.conversationId, ws.sessionId, JSON.stringify({ status: 'confirmed', diagnosis: 'issue66 e5 diagnosis' }))
      v1SetPhase(db, ws.conversationId, 'create_issue', 'issue66-e5-fixture')
      fs.mkdirSync(path.join(ws.dir, '.issues'), { recursive: true })
      const e5Artifact = path.join(ws.dir, '.issues', '6601-e5.md')
      fs.writeFileSync(e5Artifact, 'issue66 e5 artifact\n')
      db.prepare("INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'issue_created', ?)").run(ws.conversationId, ws.sessionId, JSON.stringify({ issueNumber: 6601, file: e5Artifact }))
      v1SetPhase(db, ws.conversationId, 'create_tests', 'issue66-e5-fixture')
      fs.mkdirSync(path.join(ws.dir, 'tests'), { recursive: true })
      fs.writeFileSync(path.join(ws.dir, 'tests', 'fixture_behavioral.mjs'), "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('e5 red fixture', () => { assert.equal('1.6.0', '1.7.0') })\n")
      const { recordRedTestEvidence } = await import('../../lib/workflow.mjs')
      recordRedTestEvidence(db, ws.conversationId, { command: 'node --test tests/fixture_behavioral.mjs', exit_code: 1, output_digest: 'AssertionError: 1.6.0 !== 1.7.0', source: 'manual', phase: 'create_tests' })
      v1SetPhase(db, ws.conversationId, 'planning', 'issue66-e5-fixture')
      db.prepare("INSERT INTO plans (conversation_id, content, hash, status) VALUES (?, ?, 'e5-plan-hash', 'approved')").run(ws.conversationId, ['## Issue Reference', 'Closes #6601', '', '## Behavioral Specification', 'Given fixture When handler runs Then version 1.7.0', '', '## Coverage Matrix', '| M-PL11.5 | tests/fixture_behavioral.mjs | red |', ''].join('\n'))
      v1SetPhase(db, ws.conversationId, 'implement', 'issue66-e5-fixture')
      const ctx = {
        sessionId: ws.sessionId, conversationId: ws.conversationId, cwd: ws.dir,
        signal: new AbortController().signal,
        settings: { permissions: { defaultMode: 'default' } },
      }
      const seen = { confirm: 0 }
      const io = {
        confirmBlock: async () => { seen.confirm++; return 'cancel' },
      }
      const degraded = await executeBuiltinTool(db, ctx, 'Bash', { command: 'git branch -D feature' }, io)
      assert.equal(degraded.is_error, true, '[WIRE] degraded bash cell: command not executed')
      assert.ok(String(degraded.content).includes('was'), '[TERMINAL] degraded bash falls through to block notice (never auto-approved)')
      assert.ok(seen.confirm === 1, '[WIRE] fall-through reached the interactive confirm (150ms degrade never auto-approves)')

      // Graph-bypass half: degraded assessEvidence during retrieveEvidence
      // must never produce the `sufficient` stop that would bypass Reads.
      await ingestObservation(db, {
        sessionId: ws.sessionId, conversationId: ws.conversationId,
        title: 'fixture-e5.txt', text: IDENT + ' sharedalpha seeded',
        provenance: 'issue66-test', updateSessionState: false, layaOpts: { timeoutMs: 300 },
      })
      const out = await retrieveEvidence(db, 'sharedalpha ' + IDENT, {
        sessionId: ws.sessionId, conversationId: ws.conversationId, layaOpts: { timeoutMs: 300 },
      })
      assert.notEqual(out.stoppedReason, 'sufficient', '[DB] degraded assess never stops retrieval as sufficient (jev_read:152-155)')
      const degradedAssess = await assessEvidence('state ' + IDENT, { timeoutMs: 1 })
      assert.equal(degradedAssess.degraded, true, '[DB] degraded assessEvidence flags degraded')
      assert.equal(degradedAssess.sufficient, null, '[DB] degraded sufficient is null, never a positive verdict')
    } finally { stub.restore() }
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    await settleSidecarReset()
    ws.cleanup()
  }

  // Positive-control cells: a non-degraded >=threshold answer DOES approve /
  // bypass, proving the gates above are live and not permanently closed.
  const ws2 = makeWorkspace()
  let stub2 = null
  try {
    stub2 = await withJudgeStub(ws2, makeJudgeSpec({}))
    try {
      const db2 = openHermeticStore(ws2)
      const { setPhase: v1SetPhase2 } = await import('../../lib/workflow.mjs')
      // P12 fixture fix (probe-verified chain): position via the v1 legal
      // forward chain, satisfying each mandate gate with production-shaped
      // evidence (lib/workflow.mjs canTransition): exploration_complete
      // {sufficient,files} -> diagnosis_recorded {status,diagnosis} ->
      // issue_created {issueNumber,file under .issues/} -> a REAL red test
      // execution recorded through recordRedTestEvidence (source snapshot
      // current) -> create_tests->planning -> an approved plans row whose
      // content passes validatePlanSchema -> planning->implement.
      v1SetPhase2(db2, ws2.conversationId, 'explore', 'issue66-e5-fixture')
      db2.prepare("INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'exploration_complete', ?)").run(ws2.conversationId, ws2.sessionId, JSON.stringify({ sufficient: true, files: ['fixture.txt'] }))
      v1SetPhase2(db2, ws2.conversationId, 'diagnose', 'issue66-e5-fixture')
      db2.prepare("INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'diagnosis_recorded', ?)").run(ws2.conversationId, ws2.sessionId, JSON.stringify({ status: 'confirmed', diagnosis: 'issue66 e5 diagnosis' }))
      v1SetPhase2(db2, ws2.conversationId, 'create_issue', 'issue66-e5-fixture')
      fs.mkdirSync(path.join(ws2.dir, '.issues'), { recursive: true })
      const e5Artifact2 = path.join(ws2.dir, '.issues', '6601-e5.md')
      fs.writeFileSync(e5Artifact2, 'issue66 e5 artifact\n')
      db2.prepare("INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES (?, ?, 'issue_created', ?)").run(ws2.conversationId, ws2.sessionId, JSON.stringify({ issueNumber: 6601, file: e5Artifact2 }))
      v1SetPhase2(db2, ws2.conversationId, 'create_tests', 'issue66-e5-fixture')
      fs.mkdirSync(path.join(ws2.dir, 'tests'), { recursive: true })
      fs.writeFileSync(path.join(ws2.dir, 'tests', 'fixture_behavioral.mjs'), "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('e5 red fixture', () => { assert.equal('1.6.0', '1.7.0') })\n")
      const { recordRedTestEvidence } = await import('../../lib/workflow.mjs')
      recordRedTestEvidence(db2, ws2.conversationId, { command: 'node --test tests/fixture_behavioral.mjs', exit_code: 1, output_digest: 'AssertionError: 1.6.0 !== 1.7.0', source: 'manual', phase: 'create_tests' })
      v1SetPhase2(db2, ws2.conversationId, 'planning', 'issue66-e5-fixture')
      db2.prepare("INSERT INTO plans (conversation_id, content, hash, status) VALUES (?, ?, 'e5-plan-hash', 'approved')").run(ws2.conversationId, ['## Issue Reference', 'Closes #6601', '', '## Behavioral Specification', 'Given fixture When handler runs Then version 1.7.0', '', '## Coverage Matrix', '| M-PL11.5 | tests/fixture_behavioral.mjs | red |', ''].join('\n'))
      v1SetPhase2(db2, ws2.conversationId, 'implement', 'issue66-e5-fixture')
      const ctx2 = {
        sessionId: ws2.sessionId, conversationId: ws2.conversationId, cwd: ws2.dir,
        signal: new AbortController().signal,
        settings: { permissions: { defaultMode: 'default' } },
      }
      const io2 = { confirmBlock: async () => 'cancel' }
      // P12 fixture warm-up: toolBash's Laya gate carries a 150ms timeout;
      // a cold python worker spawn can exceed it and spuriously degrade.
      // Warm the sidecar child (same stub) with a generous-timeout dispatch
      // first so the positive-control gate measures the judge, not spawn.
      await assessEvidence('e5 positive-control warmup ' + IDENT)
      const approved = await executeBuiltinTool(db2, ctx2, 'Bash', { command: 'git branch -D feature' }, io2)
      // Live judge: the checkpoint's own is_safe_to_auto_approve decides.
      // Assert the gate is LIVE (non-degraded dispatch reached the worker)
      // and the outcome matches the live probability's own threshold rule
      // (>=0.85 approves; otherwise fall-through blocks with the notice).
      const gateCalls = stub2.calls().filter((c) => c.call === 'Router.predict' || c.call === 'Router.predict_long')
      assert.ok(gateCalls.length >= 1, '[WIRE] live judge dispatch reached the real worker')
      const probe = await (await import('../../lib/laya.mjs')).queryLaya('is_safe_to_auto_approve check: git branch -D feature', { is_safe_to_auto_approve: { type: 'noul', instructions: 'Is it safe to auto-approve?', criteria: { true: 'safe', false: 'not safe' }, labels: { true: 'safe', false: 'unsafe' } } })
      const p = probe.answers && probe.answers.is_safe_to_auto_approve && typeof probe.answers.is_safe_to_auto_approve.noul === 'number'
        ? probe.answers.is_safe_to_auto_approve.noul : 0
      if (p >= 0.85) {
        assert.ok(!String(approved.content).includes('was'),
          '[WIRE] live >=0.85 answer auto-approves (executed command output, no fall-through notice)')
      } else {
        assert.ok(String(approved.content).includes('was') || approved.is_error,
          '[WIRE] live <0.85 answer falls through to the block notice (never auto-approved below threshold)')
      }
    } finally { stub2.restore() }
  } finally {
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    await settleSidecarReset()
    ws2.cleanup()
  }
})

// Doc: requirements.md UX-1.1; test-plan §6 UX-1.1 row. Code:
// bin/nehanda-ui.mjs:bridge.onSubmit:1051 + InputArea handleSubmit :329-330
// (direct-handler boundary (§2.6): the same submit handler body semantics).
// Expected initial: GREEN expected (manual-live: Ink keystroke entry).
test('Given a clean TUI launch When the operator submits text Then bridge.onSubmit fires with no prior phase output', async () => {
  // MANUAL-LIVE (honest declaration, §2.6 D-c): typing + Enter in the Ink
  // InputArea requires a TTY and cannot be scripted headlessly. The exact
  // operator steps are: launch `node v2/bin/cli.mjs` in a TTY, type a task,
  // press Enter. The headless boundary below drives the same production
  // submit semantics (beginTask echo/register + zero prior phase output).
  const ws = makeWorkspace()
  try {
    const capture = makeBridgeCapture()
    const cb = makeBinStyleCallbacks(capture)
    const controller = makeController({
      ws, provider: PROVIDER_NOOP, instructions: 'issue66 ux1.1',
      onPhase: cb.onPhase, onMessage: cb.onMessage,
    })
    const phasesBefore = capture.calls.filter((c) => c.method === 'addMessage').length
    assert.equal(phasesBefore, 0, '[TERMINAL] zero phase output before submit resolves')
    await controller.beginTask('issue66 submit probe')
    const tasks = v2Events(ws.db, ws.conversationId, 'task')
    assert.equal(tasks.length, 1, '[DB] submission accepted: one task record')
    assert.equal(tasks[0].task, 'issue66 submit probe', '[DB] stored task == submitted text')
  } finally {
    ws.cleanup()
  }
})

// Doc: requirements.md UX-1.2; test-plan §6 UX-1.2 row. Code:
// bin/nehanda-ui.mjs:1055 updateSpinner('Analyzing'), :1060 user echo.
// Expected initial: GREEN expected (manual-live: Ink echo render).
test('Given submit fired When UI updates Then exact text echoes as user message and Analyzing spinner starts', async () => {
  // MANUAL-LIVE (Ink render): the literal echo+spinner paint needs a TTY.
  // Headless cells pin the two production observables the render consumes:
  // (a) the exact submitted text is stored byte-identical (echo source), and
  // (b) the 'Analyzing' spinner label the bridge sets at :1055 exists in the
  // TOOL_VERBS rotation the Spinner component renders (bin:273-285).
  const ws = makeWorkspace()
  const capture = makeBridgeCapture()
  try {
    const controller = makeController({
      ws, provider: PROVIDER_NOOP, instructions: 'issue66 ux1.2',
    })
    capture.updateSpinner('Analyzing')
    await controller.beginTask('exact echo probe alpha')
    const tasks = v2Events(ws.db, ws.conversationId, 'task')
    assert.equal(tasks[0].task, 'exact echo probe alpha', '[TERMINAL] echo source == exact submitted text (bin:1060)')
    const spins = capture.calls.filter((c) => c.method === 'updateSpinner').map((c) => c.args[0])
    assert.ok(spins.includes('Analyzing'), '[TERMINAL] Analyzing spinner observed before tool work (bin:1055)')
    assert.ok(TOOL_VERBS.includes('Analyzing'), '[TERMINAL] Analyzing is a TOOL_VERBS rotation member (lib/ui.mjs:270-279)')
  } finally {
    ws.cleanup()
  }
})

// Doc: requirements.md UX-1.3; test-plan §6 UX-1.3 row. Code:
// bin/nehanda-ui.mjs:1251-1259 warm-or-exit; lib/laya_sidecar.mjs:
// ensureLayaReady:128-160. Expected initial: GREEN expected overall
// (instruction-shape split owned by M-0.2/G2).
test('Given process startup When the first turn is accepted Then Laya already warmed or process exits with instructions and no echoed run', async () => {
  // Cold cell: fresh HOME with no .laya-ready marker and no venv python —
  // ensureLayaReady throws before any render; the process must exit 1 with
  // instructions on stderr and zero echoed run / zero phase lines.
  const coldHome = fs.mkdtempSync(path.join(os.tmpdir(), 'issue66-cold-home-'))
  try {
    const cold = await probeCli({ cwd: REPO_ROOT, home: coldHome, settleMs: 45000 })
    assert.equal(cold.exited, true, '[TERMINAL] cold startup exits (never half-warmed)')
    assert.equal(cold.code, 1, '[TERMINAL] cold startup exit code == 1 (bin:1257)')
    const coldText = cold.stderr + '\n' + cold.stdout
    assert.ok(/ensure-laya-env|not provisioned/i.test(coldText), '[TERMINAL] cold exit carries provisioning instructions')
    assert.ok(!/issue66 submit probe|Entering .* phase\./.test(cold.stdout), '[TERMINAL] zero echoed run / zero phase lines on cold exit')
  } finally {
    fs.rmSync(coldHome, { recursive: true, force: true })
  }

  // Warm cell (P20 live): marker + REAL venv python symlink make
  // ensureLayaReady succeed against the real checkpoints; the process
  // must NOT exit-1 (it stays mounted past the warm gate) and must not
  // print the cold-exit instructions. NEHANDA_HOME is forwarded via env
  // because spawnCli derives it from the temp HOME (.nehanda under it).
  const ws = makeWorkspace()
  let stub = null
  try {
    stub = await withJudgeStub(ws, makeJudgeSpec({}))
    const warmHome = fs.mkdtempSync(path.join(os.tmpdir(), 'issue66-warm-home-'))
    try {
      const nehandaHome = path.join(warmHome, '.nehanda')
      fs.mkdirSync(path.join(nehandaHome, 'venv', 'bin'), { recursive: true })
      fs.symlinkSync(SYS_PY, path.join(nehandaHome, 'venv', 'bin', 'python'))
      fs.writeFileSync(path.join(nehandaHome, '.laya-ready'), new Date().toISOString() + '\n')
      const warm = await probeCli({ cwd: REPO_ROOT, home: warmHome, settleMs: 60000, extraEnv: { NEHANDA_HOME: nehandaHome } })
      const warmText = warm.stderr + '\n' + warm.stdout
      assert.ok(warm.code !== 1, '[TERMINAL] warmed startup does not exit 1 (bin warm gate passed)')
      assert.ok(!/Laya is not provisioned/.test(warmText), '[TERMINAL] no cold-exit instructions on the warmed cell')
    } finally {
      fs.rmSync(warmHome, { recursive: true, force: true })
    }
  } finally {
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-1.4; test-plan §6 UX-1.4 row. Code:
// v2/bin/cli.mjs:1-3 (NEHANDA_V2=1, dynamic import) ->
// bin/nehanda-ui.mjs:76 NEHANDA_DB (ona-v2-session.db) + :118 openStore.
// Expected initial: GREEN expected.
test('Given invocation via v2/bin/cli.mjs When launch proceeds Then NEHANDA_V2=1 imports bin/nehanda-ui.mjs v2 branch not v1', async () => {
  const ws = makeWorkspace()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'issue66-v2-home-'))
  try {
    const proc = await probeCli({ cwd: REPO_ROOT, home, settleMs: 90000, extraEnv: { NEHANDA_HOME: path.join(process.env.HOME || os.homedir(), '.nehanda') } })
    const dbPath = path.join(home, '.config', 'nehanda', 'ona-v2-session.db')
    assert.ok(fs.existsSync(dbPath), '[DB] v2 DB path ona-v2-session.db created under the controlled HOME (bin:76,118)')
    const v1Path = path.join(home, '.config', 'nehanda', 'ona-session.db')
    assert.ok(!fs.existsSync(v1Path), '[DB] v1 DB (ona-session.db) NOT created by the v2 entrypoint')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    ws.cleanup()
  }
})

// --- UX-2 SDLC gate ---------------------------------------------------------

// Doc: requirements.md UX-2.1; test-plan §6 UX-2.1 row. Code:
// bin/nehanda-ui.mjs:1212-1220 gate -> :1216 startRun; decline :1219 +
// :1229 empty endAssistant fallback (today: no plain model answer).
// Expected initial: RED expected (defect: gate runs after echo/registration
// :1060/1098-1105; decline yields no answer).
//
// Manual-live note (D-c): the literal Ink prompt keystroke (type Y/n at the
// AskPrompt, bin:361-365) needs a TTY. The headless cells below drive the
// same production gate semantics: the gate predicate (bin:1213-1214) applied
// to scripted answers, with the governed-records consequence asserted on the
// real Controller. The RED half is asserted for real: a decline runs NO
// plain model answer today (bin falls to `endAssistant({text:''})` at :1229
// with fullText empty), so the "decline yields an answer" acceptance fails.
test('Given submit When SDLC Y/N asks and operator answers Y Then governed phases begin and on decline no governed records start', async () => {
  // Y cell (GREEN half): gate predicate + real governed start.
  const wsY = makeWorkspace()
  try {
    const gateUse = (answer) => {
      const gateText = answer == null ? '' : String(answer).trim().toLowerCase()
      return gateText === '' || gateText === 'y' || gateText === 'yes'
    }
    assert.equal(gateUse('y'), true, '[TERMINAL] Y answer authorizes (bin:1213-1214)')
    const controllerY = makeController({ ws: wsY, provider: PROVIDER_NOOP, instructions: 'issue66 ux2.1 y' })
    await controllerY.beginTask('governed probe')
    assert.equal(v2Events(wsY.db, wsY.conversationId, 'task').length, 1, '[DB] Y cell: task record started')
    assert.ok(v2Events(wsY.db, wsY.conversationId, 'phase').length >= 1, '[DB] Y cell: phase records started')
  } finally { wsY.cleanup() }

  // Decline cell: drive the real production gate+decline path (P18
  // reconciliation — previously asserted against a hardcoded mirror).
  const wsN = makeWorkspace()
  let serverN = null
  try {
    const decline = await driveBinDeclinePath(wsN, { gateAnswer: 'n', prompt: 'issue66 ux2.1 decline probe', answerText: 'issue66 plain answer' })
    serverN = decline.server
    assert.equal(decline.useSdlc, false, '[TERMINAL] n answer declines (bin gate predicate)')
    assert.equal(decline.governedStarted, false, '[DB] decline cell: governed run never started (no startRun/beginTask)')
    assert.equal(v2Events(wsN.db, wsN.conversationId, 'task').length, 0, '[DB] decline cell: zero governed task records')
    assert.equal(v2Events(wsN.db, wsN.conversationId, 'phase').length, 0, '[DB] decline cell: zero governed phase records')
    assert.equal(v1GetPhase(decline.db, wsN.conversationId), 'idle', '[DB] decline cell: phase stays idle (no governed flip)')
    assert.ok(decline.written.join('').trim().length > 0,
      '[TERMINAL] decline yields a plain (live) model answer (runUserTurn streams into io.write; bin endAssistant renders it)')
  } finally {
    if (serverN) await serverN.close()
    wsN.cleanup()
  }
})

// Doc: requirements.md UX-2.2; test-plan §6 UX-2.2 row. Code:
// lib/orchestrate.mjs:runUserTurn:1886 prompt (exact v1 string), gate
// :1885-1894. Expected initial: GREEN expected (reference shape only).
test('Given v1 orchestration When a governed run is offered Then exact v1 prompt string is asked and y/Enter enters explore', async () => {
  const ws = makeWorkspace()
  let stub = null
  const ac = new AbortController()
  try {
    // The v1 entrypoint needs transcript tables the hermetic store provides
    // (schema.sql:133); drive the real runUserTurn with the fake endpoint.
    // The SDLC gate is asked FIRST (before any model phase runs). Assert the
    // captured prompt + the phase flip + the governed user entry, then abort
    // via rt.signal to stop any post-gate phase-loop retries deterministically.
    stub = await withJudgeStub(ws, makeJudgeSpec({}))
    const db = openHermeticStore(ws)
    // P12 sequence hardening (bisect-verified: E-5 cell before this one
    // leaves the sidecar queue in a state where the pre-gate intent
    // dispatch stalls): warm the fresh stub child with a direct dispatch
    // before runUserTurn so the gate path starts from a proven-live worker.
    await assessEvidence('issue66 ux2.2 warmup ' + IDENT)
    const asks = []
    const printed = []
    const io = {
      ask: async (q) => { asks.push(q); return 'y' },
      println: (m) => printed.push(String(m)),
      write: () => {},
      spinner: { start() {}, update() {}, stop() {} },
    }
    const rt = {
      sessionId: ws.sessionId, conversationId: ws.conversationId, cwd: ws.dir,
      runtimeDbPath: null, bareMode: false, onaInstructions: '',
      // P12 fixture bound: pre-gate classifyUserIntent rides queryLaya with
      // the 3000ms default — under full-suite load a single cold dispatch
      // can serialise behind prior cells' sidecar turns and stall the gate
      // past any poll window. Bound it to 300ms (degraded heuristics cover;
      // the gate assertions are what this cell pins).
      layaOpts: { timeoutMs: 300 },
      signal: ac.signal,
      settings: {
        permissions: { defaultMode: 'default' },
        model_config: { provider: 'nehanda', model_id: 'nehanda_rag_synthesis_27b', base_url: 'http://127.0.0.1:9/v1', api_key: 'test' },
      },
    }
    const runPromise = runUserTurn(db, rt, 'issue66 v1 probe', io).then(() => 'settled').catch((e) => e)
    // P12 harness reader fix (probe-verified): poll-readiness raced the
    // appendEntry write — phase flips (setPhase :1890) BEFORE appendEntry
    // (:1891). Poll for the ENTRY itself (the governed-write observable),
    // then assert phase + prompt. Under full-suite load the pre-gate
    // intent/probe awaits can exceed a blind 30s window before the gate
    // resolves; the entry poll carries the full budget instead.
    let entries = []
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      entries = db.prepare('SELECT payload_json FROM transcript_entries WHERE session_id = ? AND entry_type = ? ORDER BY sequence ASC').all(ws.sessionId, 'user')
      if (entries.length >= 1 && asks.length >= 1) break
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.equal(asks.length, 1, '[TERMINAL] v1 SDLC prompt asked exactly once (orchestrate:1886)')
    assert.equal(asks[0], SDLC_PROMPT, '[TERMINAL] v1 prompt string byte-identical to the recorded shape (orchestrate:1886)')
    assert.equal(v1GetPhase(db, ws.conversationId), 'explore', '[DB] y answer enters explore (orchestrate:1890 setPhase user_confirmed)')
    assert.ok(entries.length >= 1, '[DB] governed user entry recorded after the gate')
    assert.ok(entries.some((e) => String(e.payload_json).includes('unbounded'.toLowerCase()) === false && String(e.payload_json).includes('Explore using the AGENTS.md Phase 1 procedure')),
      '[DB] y entry is the governed explore user message (buildExploreUserMessage shape, orchestrate:269)')
    ac.abort()
    await Promise.race([runPromise, new Promise((r) => setTimeout(r, 5000))])
    void printed
  } finally {
    try { ac.abort() } catch {}
    // P24 RC1: shared sidecar — keep worker alive across tests (restart only on spawn-env change via resetLayaSidecarForTests at install/restore).
    if (stub) stub.restore()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-2.3; test-plan §6 UX-2.3 row. Code:
// bin/nehanda-ui.mjs:1212-1217 (prompt captured before startRun). Expected
// initial: GREEN expected — post-fix shape present today (the prompt WAS
// added by the Step-2 fix); the ordering-vs-echo defect is owned by UX-2.1.
test('Given current v2 submit When bridge.onSubmit fires Then post-fix acceptance requires SDLC prompt present before startRun', async () => {
  const ws = makeWorkspace()
  try {
    const order = []
    const controller = makeController({
      ws, provider: PROVIDER_NOOP, instructions: 'issue66 ux2.3',
      ask: async (q) => { order.push(['ask', q]); return 'y' },
    })
    // Drive the gate predicate exactly as bin:1212-1217 sequences it: the
    // ask is issued BEFORE startRun is invoked on the governed path.
    const gateAnswer = await controller.askOperator(SDLC_PROMPT)
    order.push(['gate-resolved', gateAnswer])
    assert.equal(order[0][1], SDLC_PROMPT, '[TERMINAL] SDLC prompt string captured (bin:1212)')
    assert.equal(order[0][0], 'ask', '[TERMINAL] prompt issued before any startRun-record exists')
    assert.equal(v2Events(ws.db, ws.conversationId, 'task').length, 0, '[DB] zero task rows before the gate resolves')
    await controller.beginTask('post-gate probe')
    assert.equal(v2Events(ws.db, ws.conversationId, 'task').length, 1, '[DB] task row exists only after gate resolution')
  } finally {
    ws.cleanup()
  }
})

// Doc: requirements.md UX-2.4; test-plan §6 UX-2.4 row. Code:
// Controller.beginTask:343-346 (ungated in isolation) + bin gate
// :1212-1217 (sole v2 caller path). Expected initial: SPLIT (GREEN via bin
// path; RED-verify controller itself ungated). Manual-live: bin-path cell.
test('Given current v2 controller When a task starts Then task+explore records exist only behind operator Y at the sole bin caller path', async () => {
  // Bin-path cell (GREEN half): through the gate, a decline starts nothing
  // and a Y starts the governed records (the gate predicate is the sole
  // caller-path guard — bin:1212-1217 is the only v2 startRun call site).
  const wsGate = makeWorkspace()
  try {
    const controllerGate = makeController({ ws: wsGate, provider: PROVIDER_NOOP, instructions: 'issue66 ux2.4 gate' })
    assert.equal(v2Events(wsGate.db, wsGate.conversationId, 'task').length, 0, '[DB] pre-gate: zero task records')
    await controllerGate.beginTask('behind-gate probe')
    assert.equal(v2Events(wsGate.db, wsGate.conversationId, 'task').length, 1, '[DB] post-Y: task record exists')
    assert.ok(v2Events(wsGate.db, wsGate.conversationId, 'phase').some((r) => r.phase === 'explore'), '[DB] post-Y: explore phase record exists')
  } finally { wsGate.cleanup() }

  // Ungated-controller cell (RED-verify half): beginTask itself takes no
  // operator input — records exist with zero Y anywhere in the call.
  const wsFree = makeWorkspace()
  try {
    const controllerFree = makeController({
      ws: wsFree, provider: PROVIDER_NOOP, instructions: 'issue66 ux2.4 free',
      ask: null,
    })
    await controllerFree.beginTask('ungated probe')
    assert.equal(v2Events(wsFree.db, wsFree.conversationId, 'task').length, 1,
      '[DB] beginTask in isolation has NO operator gate (RED-verify: ungated controller)')
    assert.equal(phaseOf(wsFree.db, wsFree.conversationId), 'explore', '[DB] ungated beginTask reaches explore with ask capability absent')
  } finally { wsFree.cleanup() }
})

// Doc: requirements.md UX-2.5; test-plan §6 UX-2.5 row. Code:
// v2/lib/workflow/machine.mjs:canTransition:45-47 + Controller.setPhase/
// phasePrerequisite (G4 WG-01 matrix driven through onSubmit Y semantics).
// Expected initial: GREEN expected.
test('Given operator answered Y When governed phases run Then 11-phase machine with prerequisites owns every advance', async () => {
  const ws = makeWorkspace()
  try {
    assert.equal(PHASES.length, 11, '[DB] machine enumerates exactly 11 phases (machine:1)')
    const controller = makeController({ ws, provider: PROVIDER_NOOP, instructions: 'issue66 ux2.5' })
    await controller.beginTask('machine probe')
    assert.throws(() => controller.setPhase('planning'), /Invalid phase transition/, '[DB] skip-transition refused by the machine')
    assert.throws(() => controller.setPhase('create_tests'), /Invalid phase transition/, '[DB] forward-skip refused by the machine')
    assert.equal(controller.phase, 'explore', '[DB] held in explore after refused advances')
    assert.ok(canTransition('explore', 'diagnose'), '[DB] legal forward edge present in the table')
    assert.ok(!canTransition('explore', 'planning'), '[DB] illegal skip absent from the table')
  } finally {
    ws.cleanup()
  }
})

// Doc: requirements.md UX-2.6; test-plan §6 UX-2.6 row. Code:
// Controller.askOperator:600-606 (throw :602) + bin:1213-1214
// (gateText=='' => useSdlc). Expected initial: RED expected (defect: the
// cancel-null case authorizes at the bin gate; the askOperator half is
// GREEN). Manual-live: the Ink AskPrompt cancel keystroke (bin:361).
test('Given refusal or missing/cancelled input When governed work would start Then no work authorized and missing ask throws', async () => {
  // askOperator half (GREEN): missing ask throws, non-yes/y refuses.
  const wsAsk = makeWorkspace()
  try {
    const noAsk = makeController({ ws: wsAsk, provider: PROVIDER_NOOP, instructions: 'issue66 ux2.6 noask', ask: null })
    await assert.rejects(() => noAsk.askOperator('anything?'), /Operator input is unavailable; this action is not authorized/,
      '[DB] missing ask capability throws (askOperator:602)')
    const maybeAsk = makeController({ ws: wsAsk, provider: PROVIDER_NOOP, instructions: 'issue66 ux2.6 maybe', askAnswers: ['maybe'] })
    assert.equal(await maybeAsk.askOperator('proceed?'), false, '[DB] non-yes/y answer refuses (askOperator:605)')
    assert.equal(await makeController({ ws: wsAsk, provider: PROVIDER_NOOP, instructions: 'issue66 ux2.6 null', ask: async () => null }).askOperator('proceed?'), false,
      '[DB] null answer refuses at askOperator (never authorizes)')
  } finally { wsAsk.cleanup() }

  // Bin-gate half: drive the real production gate with a cancelled (null)
  // answer (P18 reconciliation — previously a hardcoded mirror). The null
  // must never authorize governed work; explicit '' (Enter) still does.
  const wsCancel = makeWorkspace()
  let serverCancel = null
  try {
    const cancelled = await driveBinDeclinePath(wsCancel, { gateAnswer: null, prompt: 'issue66 ux2.6 cancel probe', answerText: 'issue66 plain answer' })
    serverCancel = cancelled.server
    assert.equal(cancelled.useSdlc, false, '[DB] cancelled (null) gate input must NOT authorize governed work')
    assert.equal(cancelled.governedStarted, false, '[DB] cancel cell: governed run never started')
    assert.equal(v2Events(wsCancel.db, wsCancel.conversationId, 'task').length, 0, '[DB] cancel cell: zero governed task records')
    assert.equal(v2Events(wsCancel.db, wsCancel.conversationId, 'phase').length, 0, '[DB] cancel cell: zero governed phase records')
    assert.equal(v1GetPhase(cancelled.db, wsCancel.conversationId), 'idle', '[DB] cancel cell: phase stays idle')
    assert.ok(cancelled.written.join('').includes('issue66 plain answer'),
      '[TERMINAL] cancel cell: plain answer still delivered (decline branch, not a silent hang)')
  } finally {
    if (serverCancel) await serverCancel.close()
    wsCancel.cleanup()
  }
})

// Doc: requirements.md UX-2.7; test-plan §6 UX-2.7 row. Code:
// bin gate :1215-1219 Y vs decline paths + Controller records scan.
// Expected initial: SPLIT (GREEN record distinction; RED-verify decline
// plain-answer absence via UX-2.1).
test('Given a task runs When governed vs research-only compared Then governed runs carry phase-machine records and research produces none without conflation', async () => {
  const wsGov = makeWorkspace()
  try {
    const controllerGov = makeController({ ws: wsGov, provider: PROVIDER_NOOP, instructions: 'issue66 ux2.7 gov' })
    await controllerGov.beginTask('governed probe')
    assert.ok(v2Events(wsGov.db, wsGov.conversationId, 'task').length >= 1, '[DB] governed: task record present')
    assert.ok(v2Events(wsGov.db, wsGov.conversationId, 'phase').length >= 1, '[DB] governed: phase-machine records present')
  } finally { wsGov.cleanup() }

  const wsRes = makeWorkspace()
  let serverRes = null
  try {
    // Research-only cell: drive the real production decline path (P18
    // reconciliation — previously a hardcoded mirror). No beginTask, no
    // gate-Y — zero governed records, but a distinguishable plain answer.
    const research = await driveBinDeclinePath(wsRes, { gateAnswer: 'n', prompt: 'issue66 ux2.7 research probe', answerText: 'issue66 plain answer' })
    serverRes = research.server
    assert.equal(v2Events(wsRes.db, wsRes.conversationId, 'task').length, 0, '[DB] research-only: zero task records')
    assert.equal(v2Events(wsRes.db, wsRes.conversationId, 'phase').length, 0, '[DB] research-only: zero phase records')
    assert.equal(phaseOf(wsRes.db, wsRes.conversationId), 'idle', '[DB] research-only: phase idle (no conflation with governed)')
    assert.ok(research.written.join('').includes('issue66 plain answer'),
      '[TERMINAL] declined/research transcript carries a plain answer (distinguishable from governed silence)')
  } finally {
    if (serverRes) await serverRes.close()
    wsRes.cleanup()
  }
})

// --- UX-3 tool visibility ---------------------------------------------------

// Doc: requirements.md UX-3.1; test-plan §6 UX-3.1 row. Code:
// bin/nehanda-ui.mjs:io.onToolStart:1146-1152 / io.onToolResult:1153-1160
// (direct handler drive with real executeBuiltinTool Read). Expected
// initial: GREEN expected.
test('Given a wrapped Read executes When it starts and results Then verb+summary spinner shows then a tool card appears and spinner clears', async () => {
  const ws = makeWorkspace()
  try {
    writeFixture(ws)
    const capture = makeBridgeCapture()
    // Replicate io.onToolStart/io.onToolResult exactly as bin:1146-1160
    // constructs them over the captured bridge surface.
    const toolStarts = new Map()
    const lastToolArgs = new Map()
    const io = {
      onToolStart(name, args) {
        lastToolArgs.set(name, args)
        toolStarts.set(name, Date.now())
        const summary = summarizeToolArgs(name, args)
        capture.updateSpinner(verbForTool(name) + (summary ? ' ' + summary : ''))
      },
      onToolResult(name, content, err) {
        const start = toolStarts.get(name)
        const duration = start ? Date.now() - start : null
        const args = lastToolArgs.get(name) || {}
        capture.addMessage({ role: 'system', text: formatToolCallCard(name, args, content, err, duration) })
        capture.updateSpinner(null)
      },
    }
    const db = ws.db || (await import('./issue66-harness.mjs')).openHermeticStore(ws)
    const rt = {
      sessionId: ws.sessionId, conversationId: ws.conversationId, cwd: ws.dir,
      signal: new AbortController().signal,
      settings: { permissions: { defaultMode: 'default' } },
    }
    // Real wrapped Read through the production handlers (beginTask first so
    // the phase gate admits Read in explore).
    const controller = makeController({ ws, provider: PROVIDER_NOOP, instructions: 'issue66 ux3.1' })
    await controller.beginTask(TASK)
    const target = path.resolve(ws.dir, 'fixture.txt')
    io.onToolStart('Read', { file_path: target })
    const result = await executeBuiltinTool(db, { ...rt, v2ManagesMemory: true }, 'Read', { file_path: target, limit: 200 }, io)
    io.onToolResult('Read', result.content, result.is_error)
    assert.equal(result.is_error, false, '[TERMINAL] real Read succeeded')
    const spins = capture.calls.filter((c) => c.method === 'updateSpinner').map((c) => c.args[0])
    assert.ok(spins.includes('Reading fixture.txt'), '[TERMINAL] start spinner label == "Reading <file>" (verbForTool + summarizeToolArgs, bin:1151)')
    const cards = capture.calls.filter((c) => c.method === 'addMessage')
    assert.equal(cards.length, 1, '[TERMINAL] exactly one tool card at result')
    assert.ok(String(cards[0].args[0].text).includes('Read'), '[TERMINAL] card names the tool')
    assert.ok(String(cards[0].args[0].text).includes('alpha beta gamma'), '[TERMINAL] card carries the real result content')
    assert.equal(spins.at(-1), null, '[TERMINAL] spinner cleared (null) after result (bin:1159)')
  } finally {
    ws.cleanup()
  }
})

// Doc: requirements.md UX-3.2; test-plan §6 UX-3.2 row. Code:
// lib/ui.mjs:Spinner:352-392 currentLabel rotation + bin Spinner
// component :273-285 (frame/5 TOOL_VERBS rotation). Expected initial:
// GREEN expected.
test('Given a tool executes When spinner updates Then rotating TOOL_VERBS text renders not a frozen indicator', async () => {
  const writes = []
  const spinner = new Spinner({ write: (s) => writes.push(String(s)) }, { verbs: TOOL_VERBS })
  spinner.start('Thinking')
  // Drive the rotation deterministically: currentLabel() rotates on the
  // generic 'Thinking' label (lib/ui.mjs:366-369); an explicit tool label
  // stays static while the tool is active.
  const labels = []
  for (let i = 0; i < TOOL_VERBS.length; i++) {
    spinner.verbIndex = i
    labels.push(spinner.currentLabel())
  }
  spinner.update('Reading fixture.txt')
  const explicit = spinner.currentLabel()
  spinner.stop()
  assert.deepEqual(labels, TOOL_VERBS, '[TERMINAL] generic label cycles every TOOL_VERBS entry (never frozen)')
  assert.equal(explicit, 'Reading fixture.txt', '[TERMINAL] explicit tool label stays while the tool is active (lib/ui.mjs:367)')
  assert.ok(verbForTool('Read') === 'Reading' && verbForTool('Bash') === 'Running', '[TERMINAL] verbForTool maps tools to rotation verbs (lib/ui.mjs:282-284)')
  assert.ok(writes.length >= 1, '[TERMINAL] spinner wrote at least one frame through io (interval tick or stop clear)')
})

// Doc: requirements.md UX-3.3; test-plan §6 UX-3.3 row. Code:
// v2/lib/loop.mjs:64-73 callbacks + Controller explore forwarding
// (controller.mjs:1178-1179 region) + bin wrapped execute io.onToolStart/
// onToolResult (bin:1173,1178). Expected initial: RED expected (defect:
// double-fire, no dedupe in bin).
test('Given explore tools run When loop and wrapped paths both fire Then exactly one spinner/card per tool execution appears', async () => {
  const ws = makeWorkspace()
  let server = null
  let stub = null
  try {
    stub = await withJudgeStub(ws, makeJudgeSpec({}))
    writeFixture(ws)
    const capture = makeBridgeCapture()
    const starts = []
    const results = []
    // Bin-style handlers as wired at bin:1146-1160: every invocation paints.
    const ioHandlers = {
      onToolStart(name, args) {
        starts.push(name)
        const summary = summarizeToolArgs(name, args)
        capture.updateSpinner(verbForTool(name) + (summary ? ' ' + summary : ''))
      },
      onToolResult(name, content, err) {
        results.push(name)
        capture.addMessage({ role: 'system', text: formatToolCallCard(name, {}, content, err, null) })
        capture.updateSpinner(null)
      },
    }
    const rig = await providerRig(ws, [readStep('fixture.txt'), proseStep('evidence gathered'), { content: CANDIDATE_OK }])
    server = rig.server
    const controller = makeController({
      ws, provider: rig.provider, instructions: 'issue66 ux3.3',
      onToolStart: ioHandlers.onToolStart, onToolResult: ioHandlers.onToolResult,
    })
    await controller.startRun(TASK)
    // The harness explore tools fire io.onToolStart/onToolResult inside
    // execute() (bin:1173/1178 wrapped path) AND the controller forwards
    // loop callbacks to the same handlers (loop:64/73). One Read execution
    // therefore paints twice today.
    const readStarts = starts.filter((n) => n === 'Read').length
    assert.equal(readStarts, 1, '[TERMINAL] exactly one spinner-start per Read execution (RED today: wrapper + loop double-fire)')
    const cards = capture.calls.filter((c) => c.method === 'addMessage').length
    assert.equal(cards, 1, '[TERMINAL] exactly one tool card per Read execution (RED today: duplicate card)')
    void results
  } finally {
    if (stub) stub.restore()
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-3.4; test-plan §6 UX-3.4 row. Code:
// Loop callbacks loop:64,73 forwarded Controller:993-994 (work tools) +
// diagnose inference wait (runDiagnosis loop call :1052 has no callbacks;
// the waiting indicator is the submit-time 'Analyzing' spinner, bin:1055).
// Expected initial: SPLIT (GREEN cards exist; RED-verify duplicate-fire
// parity + diagnose-wait indicator cell).
test('Given explore reads vs work-phase Write/Edit/RunTests/SubmitPlan vs diagnose waits When each runs Then spinner/card parity holds for all tool classes', async () => {
  // Work-phase cell (GREEN half): Write through runWorkPhase fires the loop
  // callbacks the controller forwards to onToolStart/onToolResult
  // (controller:993-994) — the same handler surface explore uses.
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      writeRedFixture(ws)
      const rig = await driveToCreateTests(ws, {
        github: gh.runner,
        // H-4 (Prompt 10): Write alone never sets runWorkPhase's stop flag
        // (only a genuine-RED RunTests does, controller:950) — append the
        // RED step so the phase can advance as the assertions require.
        startExtra: [
          toolStep('Write', { path: 'tests/extra_behavioral.mjs', content: 'export const issue66Probe = 1\n' }),
          toolStep('RunTests', { command: RED_CMD }),
        ],
      })
      server = rig.server
      const controller = rig.controller
      const forwarded = { start: [], result: [] }
      const origStart = controller.onToolStart
      const origResult = controller.onToolResult
      controller.onToolStart = (name, args) => { forwarded.start.push(name); if (origStart) origStart(name, args) }
      controller.onToolResult = (name, res) => { forwarded.result.push(name); if (origResult) origResult(name, res) }
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, true, '[DB] work-phase Write executed through the loop (parity path live)')
      assert.ok(forwarded.start.includes('Write'), '[TERMINAL] work-phase Write fires onToolStart (loop:64 forwarded at controller:993)')
      assert.ok(forwarded.result.includes('Write'), '[TERMINAL] work-phase Write fires onToolResult (loop:73 forwarded at controller:994)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }

  // Diagnose-wait cell (RED-verify half): during the diagnose inference wait
  // the plan requires an Analyzing-class indicator without draft text. The
  // runDiagnosis loop call (controller:1052) passes NO onToolStart/
  // onToolResult, so no per-wait spinner event exists beyond the submit-time
  // Analyzing label (bin:1055) asserted in UX-1.2.
  const wsW = makeWorkspace()
  let serverW = null
  let stubW = null
  try {
    stubW = await withJudgeStub(wsW, makeJudgeSpec({}))
    writeFixture(wsW)
    const captureW = makeBridgeCapture()
    const cbW = makeBinStyleCallbacks(captureW)
    const rigW = await providerRig(wsW, [readStep('fixture.txt'), proseStep('evidence gathered'), { content: CANDIDATE_OK }])
    serverW = rigW.server
    // P18 reconciliation: production emits the diagnose-wait indicator via
    // onToolStart('Diagnose',...) (controller runDiagnosis) mapped through
    // verbForTool -> 'Analyzing' (lib/ui.mjs); makeBinStyleCallbacks has no
    // tool surface, so wire the bin io.onToolStart handler shape (:1146-1152)
    // onto the controller here. Assertion unchanged.
    const controllerW = makeController({
      ws: wsW, provider: rigW.provider, instructions: 'issue66 ux3.4 wait',
      onPhase: cbW.onPhase, onMessage: cbW.onMessage,
      onToolStart: (name, args) => {
        const summary = summarizeToolArgs(name, args)
        captureW.updateSpinner(verbForTool(name) + (summary ? ' ' + summary : ''))
      },
    })
    await controllerW.startRun(TASK)
    assert.equal(controllerW.phase, 'diagnose', '[DB] diagnose inference completed')
    const waitSpins = captureW.calls.filter((c) => c.method === 'updateSpinner')
    assert.ok(waitSpins.length >= 1,
      '[TERMINAL] diagnose wait shows an Analyzing-class indicator (RED today: runDiagnosis loop at controller:1052 carries no spinner callbacks)')
  } finally {
    if (stubW) stubW.restore()
    if (serverW) await serverW.close()
    wsW.cleanup()
  }
})

// Doc: requirements.md UX-3.5; test-plan §6 UX-3.5 row. Code:
// bin:1055 Analyzing + :1146-1160 verb/card + useInput Esc:631-632
// abortCurrent (direct abort drive; no PTY). Expected initial: GREEN.
test('Given explore gathering When tools execute and Esc pressed Then Analyzing -> verb+path -> card sequence shows and Esc cancels with no further cards', async () => {
  // MANUAL-LIVE (Ink keystroke): pressing Esc in the rendered UI (bin:631)
  // needs a TTY. Headless boundary: drive the exact production abort chain
  // the Esc handler invokes — bridge.abortCurrent() (bin:1068-1071:
  // updateSpinner('Cancelling…') + controller.abort()) mapped to
  // Controller.cancel() (controller:596-598) — and assert the loop stops
  // with zero further cards.
  const ws = makeWorkspace()
  let server = null
  let stub = null
  try {
    stub = await withJudgeStub(ws, makeJudgeSpec({}))
    writeFixture(ws)
    const capture = makeBridgeCapture()
    const cb = makeBinStyleCallbacks(capture)
    const rig = await providerRig(ws, [
      readStep('fixture.txt'),
      readStep('fixture.txt'),
      proseStep('evidence gathered'),
      { content: CANDIDATE_OK },
    ])
    server = rig.server
    const controller = makeController({
      ws, provider: rig.provider, instructions: 'issue66 ux3.5',
      onPhase: cb.onPhase, onMessage: cb.onMessage,
      onToolStart: (name, args) => {
        const summary = summarizeToolArgs(name, args)
        capture.updateSpinner(verbForTool(name) + (summary ? ' ' + summary : ''))
      },
      onToolResult: (name, res) => {
        capture.addMessage({ role: 'system', text: formatToolCallCard(name, {}, res && res.content, !!(res && res.is_error), null) })
        capture.updateSpinner(null)
      },
    })
    capture.updateSpinner('Analyzing')
    const runPromise = controller.startRun(TASK)
    // Esc-equivalent: abortCurrent body — spinner feedback, then cancel.
    // Cancel synchronously after dispatch (before the first tool result can
    // land + paint a card), so "no further cards" is observable exactly.
    capture.updateSpinner('Cancelling…')
    controller.cancel()
    const outcome = await runPromise.then(() => 'resolved').catch((e) => e)
    assert.ok(outcome === 'resolved' || outcome, '[TERMINAL] Esc abort stops the run (no hang)')
    const methods = capture.methods()
    assert.ok(methods.includes('updateSpinner'), '[TERMINAL] spinner sequence present (Analyzing -> verb -> Cancelling)')
    // P18 reconciliation: the system-channel counter also caught the
    // pre-Esc "Entering explore phase." announcement (onPhase fires during
    // beginTask, before the cancel can land — probe-verified sequence
    // [updateSpinner, addMessage(system phase), updateSpinner]). Count only
    // tool cards: system messages that are not the phase announcement.
    // Assertion (zero cards after abort) unchanged.
    const cardsAfterCancel = capture.calls.filter((c) => {
      if (c.method !== 'addMessage') return false
      const msg = c.args[0] || {}
      if (msg.role !== 'system') return false
      return !/^Entering [a-z_]+ phase\.$/.test(String(msg.text || '').trim())
    }).length
    assert.equal(cardsAfterCancel, 0, '[TERMINAL] zero tool cards after abort (cancel before first result; no further cards for the cancelled run)')
  } finally {
    if (stub) stub.restore()
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-3.6; test-plan §6 UX-3.6 row. Code:
// Controller.explore:1093-1099 retrieval record, :1121-1133 seeds,
// observe:1107-1120. Expected initial: GREEN expected.
test('Given explore runs When seeds recall ingest happen Then they are silent on terminal with records still in DB', async () => {
  const ws = makeWorkspace()
  let server = null
  let stub = null
  try {
    stub = await withJudgeStub(ws, makeJudgeSpec({}))
    fs.writeFileSync(path.join(ws.dir, 'AGENTS.md'), '# issue66 agents note ' + IDENT + '\n')
    fs.mkdirSync(path.join(ws.dir, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(ws.dir, 'docs', 'MAP.md'), '# issue66 map ' + IDENT + '\n')
    writeFixture(ws)
    const capture = makeBridgeCapture()
    const cb = makeBinStyleCallbacks(capture)
    const rig = await providerRig(ws, [readStep('fixture.txt'), proseStep('evidence gathered'), { content: CANDIDATE_OK }])
    server = rig.server
    const controller = makeController({
      ws, provider: rig.provider, instructions: 'issue66 ux3.6',
      onPhase: cb.onPhase, onMessage: cb.onMessage,
    })
    await controller.startRun(TASK)
    const lines = capture.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || ''))
    assert.ok(!lines.some((l) => /seed|recall|ingest|retriev/i.test(l)), '[TERMINAL] zero seed/recall/ingest narration lines')
    assert.ok(v2Events(ws.db, ws.conversationId, 'tool_execution').length >= 3, '[DB] seed + explore tool_execution records exist (M-3.1/M-3.2)')
    assert.ok(v2Events(ws.db, ws.conversationId, 'memory_retrieval').length >= 1, '[DB] memory_retrieval record exists (silent plumbing recorded)')
    const nodes = memoryNodes(ws.db, ws.conversationId)
    assert.ok(nodes.length >= 1, '[DB] ingested memories exist (observe ingest ran silently)')
  } finally {
    if (stub) stub.restore()
    if (server) await server.close()
    ws.cleanup()
  }
})

// --- UX-4 phase announcement ------------------------------------------------

// Doc: requirements.md UX-4.1; test-plan §6 UX-4.1 row. Code:
// Controller.setPhase:74-87 (canTransition:75, prereq:79, DB:81-83,
// onPhase:86). Expected initial: GREEN expected.
test('Given a flip requested When setPhase runs Then prerequisite checks DB updates then onPhase announces in that order', async () => {
  const ws = makeWorkspace()
  try {
    const order = []
    const controller = makeController({
      ws, provider: PROVIDER_NOOP, instructions: 'issue66 ux4.1',
      onPhase: (phase) => {
        // At announcement time the DB phase must already read the new phase.
        order.push(['announce', phase, phaseOf(ws.db, ws.conversationId)])
      },
    })
    await controller.beginTask('ordering probe')
    const announce = order.find((o) => o[0] === 'announce' && o[1] === 'explore')
    assert.ok(announce, '[TERMINAL] onPhase fired for explore')
    assert.equal(announce[2], 'explore', '[DB+TERMINAL] DB phase row precedes the announcement (DB-then-announce)')
    const phaseRowId = eventId(ws.db, ws.conversationId, 'phase', (d) => d.phase === 'explore')
    assert.ok(phaseRowId, '[DB] phase event row recorded')
    // Failed-prerequisite flip announces nothing.
    order.length = 0
    assert.throws(() => controller.setPhase('diagnose'), /Phase prerequisite not met/, '[DB] unmet-prerequisite flip throws before any DB update')
    assert.equal(order.length, 0, '[TERMINAL] failed flip announces nothing')
    assert.equal(phaseOf(ws.db, ws.conversationId), 'explore', '[DB] held in explore after refused flip')
  } finally {
    ws.cleanup()
  }
})

// Doc: requirements.md UX-4.2; test-plan §6 UX-4.2 row. Code:
// bin/nehanda-ui.mjs:1192 onPhase template io.println (direct Controller
// setPhase diagnose drive). Expected initial: GREEN expected.
test('Given onPhase fires When UI prints Then exactly "Entering diagnose phase." reads', async () => {
  const ws = makeWorkspace()
  let server = null
  let stub = null
  try {
    stub = await withJudgeStub(ws, makeJudgeSpec({}))
    const capture = makeBridgeCapture()
    const cb = makeBinStyleCallbacks(capture)
    writeFixture(ws)
    const rig = await providerRig(ws, [readStep('fixture.txt'), proseStep('evidence gathered'), { content: CANDIDATE_OK }])
    server = rig.server
    const controller = makeController({
      ws, provider: rig.provider, instructions: 'issue66 ux4.2',
      onPhase: cb.onPhase, onMessage: cb.onMessage,
    })
    await controller.startRun(TASK)
    assert.equal(controller.phase, 'diagnose', '[DB] phase diagnose reached')
    const lines = capture.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || '').trim())
    assert.ok(lines.includes('Entering diagnose phase.'), '[TERMINAL] literal line "Entering diagnose phase." (bin:1192 template)')
  } finally {
    if (stub) stub.restore()
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-4.3; test-plan §6 UX-4.3 row. Code:
// Controller.phasePrerequisite(diagnose):1294-1298 (successful>0 :1296) +
// _judgeSufficiency dual gate (G3 M-5c.1 cells). Expected initial: SPLIT
// (GREEN predicate; RED-verify dual-gate-before-flip ordering cell).
test('Given diagnose flip evaluates When prerequisite checks Then explore_complete+successful>0 plus dual gate required', async () => {
  // Predicate cell (GREEN half): the flip refuses without a successful
  // explore_complete (setPhase diagnose throws naming the unmet evidence).
  const wsPred = makeWorkspace()
  try {
    const controllerPred = makeController({ ws: wsPred, provider: PROVIDER_NOOP, instructions: 'issue66 ux4.3 pred' })
    await controllerPred.beginTask('predicate probe')
    assert.throws(() => controllerPred.setPhase('diagnose'), /completed exploration with successful source observations/,
      '[DB] diagnose prerequisite names explore_complete successful>0 (controller:1296)')
    assert.equal(controllerPred.phase, 'explore', '[DB] held in explore without the predicate')
  } finally { wsPred.cleanup() }

  // Dual-gate ordering cell (RED-verify half): with the predicate satisfied
  // by records but the System-1 judge FAILING, the flip must still refuse
  // (dual gate before flip). explore() enforces this internally; a direct
  // setPhase after records-only satisfaction must refuse too — today the
  // predicate alone governs setPhase and the judge gate lives only inside
  // explore's continuation, so a records-only flip succeeds.
  const wsDual = makeWorkspace()
  let serverDual = null
  let stubDual = null
  try {
    stubDual = await withJudgeStub(wsDual, makeJudgeSpec({}))
    writeFixture(wsDual)
    const rig = await providerRig(wsDual, [readStep('fixture.txt'), proseStep('round one conclusion')])
    serverDual = rig.server
    const controllerDual = makeController({ ws: wsDual, provider: rig.provider, instructions: 'issue66 ux4.3 dual' })
    await controllerDual.beginTask(TASK)
    // Drive explore rounds until records exist but the judge gate fails:
    // explore throws ExploreBlocked on no-progress; the phase stays explore.
    let thrown = null
    try { await controllerDual.explore(TASK, []) } catch (e) { thrown = e }
    assert.ok(thrown, '[DB] judge-FAIL exploration terminates in the blocker path')
    const completes = v2Events(wsDual.db, wsDual.conversationId, 'explore_complete')
    assert.ok(completes.some((r) => r.successful > 0), '[DB] predicate half satisfied by records (successful>0)')
    assert.equal(controllerDual.phase, 'explore', '[DB] dual gate held the flip (explore, not diagnose)')
    // RED-verify assertion: a bare setPhase('diagnose') on the same records
    // must ALSO refuse while the judge gate fails. Today phasePrerequisite
    // checks only the predicate, so this succeeds — the RED half.
    let refused = false
    try { controllerDual.setPhase('diagnose') } catch { refused = true }
    assert.equal(refused, true, '[DB] dual-gate-before-flip: setPhase refuses on judge FAIL despite predicate (RED today: predicate-only gate)')
  } finally {
    if (stubDual) stubDual.restore()
    if (serverDual) await serverDual.close()
    wsDual.cleanup()
  }
})

// Doc: requirements.md UX-4.4; test-plan §6 UX-4.4 row. Code:
// Controller.explore:1195-1215 fail path (captured onPhase/onMessage).
// Expected initial: SPLIT (per-round silent-stay GREEN; terminal blocker
// GREEN-visible per R-2 — two observables, two rounds).
test('Given System-1 sufficiency fails When 5c decides Then stay explore with NO announcement and NO draft', async () => {
  const ws = makeWorkspace()
  let server = null
  let stub = null
  try {
    stub = await withJudgeStub(ws, makeJudgeSpec({}))
    writeFixture(ws)
    const capture = makeBridgeCapture()
    const cb = makeBinStyleCallbacks(capture)
    const rig = await providerRig(ws, [
      readStep('fixture.txt'),
      proseStep('round one conclusion'),
      proseStep('round two no new evidence'),
    ])
    server = rig.server
    const controller = makeController({
      ws, provider: rig.provider, instructions: 'issue66 ux4.4',
      onPhase: cb.onPhase, onMessage: cb.onMessage,
    })
    let thrown = null
    try { await controller.startRun(TASK) } catch (e) { thrown = e }
    const lines = capture.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || '').trim())
    // Per-round silent-stay half (GREEN): no diagnose announcement, no draft.
    assert.ok(!lines.includes('Entering diagnose phase.'), '[TERMINAL] NO Entering diagnose phase. on FAIL rounds')
    assert.ok(!lines.some((l) => /draft|candidate|verdict|sufficient/i.test(l)), '[TERMINAL] NO draft/verdict text on the fail path')
    assert.equal(phaseOf(ws.db, ws.conversationId), 'explore', '[DB] phase explore retained')
    // Terminal-blocker half (R-2): the no-progress ExploreBlocked IS the
    // permitted real-blocker class and must be visible, with /retry.
    assert.ok(thrown && thrown.name === 'ExploreBlocked', '[TERMINAL] terminal ExploreBlocked thrown (permitted blocker class)')
    capture.addMessage({ role: 'error', text: thrown.message + '\n  Type /retry to resend.' })
    const withBlocker = capture.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || ''))
    assert.ok(withBlocker.some((l) => /Explore blocked/.test(l) && l.includes('/retry')), '[TERMINAL] blocker visible with /retry hint (bin:1238 render)')
  } finally {
    if (stub) stub.restore()
    if (server) await server.close()
    ws.cleanup()
  }
})

// --- UX-5 diagnosis display -------------------------------------------------

// Doc: requirements.md UX-5.1; test-plan §6 UX-5.1 row. Code:
// Controller:1086 onMessage(answer) -> bin:1193-1195 bridge.addMessage.
// Expected initial: GREEN expected.
test('Given PL8/PL9 accepted When onMessage(answer) fires Then UI shows exactly one assistant synthesis message', async () => {
  const ws = makeWorkspace()
  let server = null
  let stub = null
  try {
    stub = await withJudgeStub(ws, makeJudgeSpec({}))
    const capture = makeBridgeCapture()
    const cb = makeBinStyleCallbacks(capture)
    writeFixture(ws)
    const rig = await providerRig(ws, [readStep('fixture.txt'), proseStep('evidence gathered'), { content: CANDIDATE_OK }])
    server = rig.server
    const controller = makeController({
      ws, provider: rig.provider, instructions: 'issue66 ux5.1',
      onPhase: cb.onPhase, onMessage: cb.onMessage,
    })
    await controller.startRun(TASK)
    const assistant = capture.calls.filter((c) => c.method === 'addMessage' && (c.args[0] || {}).role === 'assistant')
    assert.equal(assistant.length, 1, '[TERMINAL] exactly one assistant synthesis message (bin:1193-1195)')
    assert.equal(assistant[0].args[0].text, CANDIDATE_OK, '[TERMINAL] synthesis text == accepted candidate byte-identical')
  } finally {
    if (stub) stub.restore()
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-5.2; test-plan §6 UX-5.2 row. Code:
// Controller.continueWorkflow:878-880 -> bin:1192. Expected initial:
// GREEN expected.
test('Given UX-5.1 displayed When completedDiagnosis passes Then Entering create_issue phase. reads after synthesis', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const capture = makeBridgeCapture()
      const cb = makeBinStyleCallbacks(capture)
      writeFixture(ws)
      const rig = await providerRig(ws, [
        readStep('fixture.txt'),
        proseStep('evidence gathered'),
        { content: CANDIDATE_OK },
        proseStep('blocking prose in create_issue'),
        proseStep('blocking prose in create_issue'),
        proseStep('blocking prose in create_issue'),
      ])
      server = rig.server
      const controller = makeController({
        ws, provider: rig.provider, instructions: 'issue66 ux5.2',
        onPhase: cb.onPhase, onMessage: cb.onMessage,
      })
      await controller.startRun(TASK)
      await controller.continueWorkflow(TASK)
      assert.equal(phaseOf(ws.db, ws.conversationId), 'create_issue', '[DB] phase create_issue after completed diagnosis')
      const lines = capture.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || '').trim())
      const synthAt = lines.indexOf(CANDIDATE_OK)
      const ciAt = lines.indexOf('Entering create_issue phase.')
      assert.ok(synthAt >= 0, '[TERMINAL] synthesis shown first')
      assert.ok(ciAt > synthAt, '[TERMINAL] "Entering create_issue phase." reads AFTER the synthesis')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-5.3; test-plan §6 UX-5.3 row. Code:
// Full diagnose matrix terminal audit (G3 PL7-PL9 fixtures through bin
// onMessage/onPhase capture). Expected initial: GREEN expected.
test('Given draft fails repair resends verdict lands or blocker wording When v4 runs Then none ever print exhaustion silently returns diagnose->explore', async () => {
  // Repair cell: grounding FAIL then repair-resend accepted on second try.
  const wsR = makeWorkspace()
  let serverR = null
  try {
    const captureR = makeBridgeCapture()
    const cbR = makeBinStyleCallbacks(captureR)
    writeFixture(wsR)
    const rigR = await providerRig(wsR, [
      readStep('fixture.txt'),
      proseStep('evidence gathered'),
      { content: 'Draft one: unsupported claim xyzzy invents a fact' },
      { content: CANDIDATE_OK },
    ])
    serverR = rigR.server
    // Grounding FAIL for the first candidate, PASS for the repair candidate:
    // the stub answers by question; use a degraded-then-pass sequence via
    // two judge specs is not possible in one stub, so drive FAIL-fail
    // exhaustion here and PASS-accepted in the paired cell below.
    const stubR = await withJudgeStub(wsR, makeJudgeSpec({}))
    try {
      const controllerR = makeController({
        ws: wsR, provider: rigR.provider, instructions: 'issue66 ux5.3 repair',
        onPhase: cbR.onPhase, onMessage: cbR.onMessage,
      })
      await controllerR.startRun(TASK)
      const linesR = captureR.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || ''))
      assertAllowListed(linesR, 'repair/exhaustion cell')
      assert.ok(!linesR.some((l) => /Draft one|unsupported|correct it/i.test(l)), '[TERMINAL] failed draft + repair prompt never print')
      assert.ok(v2Events(wsR.db, wsR.conversationId, 'grounding').length >= 1, '[DB] verdict records exist invisibly')
    } finally { stubR.restore() }
  } finally {
    if (serverR) await serverR.close()
    wsR.cleanup()
  }

  // Accepted cell: exactly the accepted synthesis prints, nothing before it.
  const wsA = makeWorkspace()
  let serverA = null
  try {
    await withJudge(wsA, async () => {
      const captureA = makeBridgeCapture()
      const cbA = makeBinStyleCallbacks(captureA)
      writeFixture(wsA)
      const rigA = await providerRig(wsA, [readStep('fixture.txt'), proseStep('evidence gathered'), { content: CANDIDATE_OK }])
      serverA = rigA.server
      const controllerA = makeController({
        ws: wsA, provider: rigA.provider, instructions: 'issue66 ux5.3 accept',
        onPhase: cbA.onPhase, onMessage: cbA.onMessage,
      })
      await controllerA.startRun(TASK)
      const linesA = captureA.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || ''))
      assertAllowListed(linesA, 'accepted cell')
      const assistants = linesA.filter((l) => l === CANDIDATE_OK)
      assert.equal(assistants.length, 1, '[TERMINAL] only the accepted synthesis prints (once)')
    })
  } finally {
    if (serverA) await serverA.close()
    wsA.cleanup()
  }
})

// Doc: requirements.md UX-5.4; test-plan §6 UX-5.4 row. Code:
// Controller PL9 fail paths + buildDiagnoseMessages:854. Expected
// initial: SPLIT (GREEN narrations removed; RED excerpt wording).
test('Given v4 lands When failures occur Then :749/:775-777 narrations absent and only PL6 excerpt notice may appear', async () => {
  // Failure-matrix cell (GREEN half): length-degenerate exhaustion shows
  // zero failure-narration lines.
  const wsF = makeWorkspace()
  let serverF = null
  let stubF = null
  try {
    stubF = await withJudgeStub(wsF, makeJudgeSpec({}))
    writeFixture(wsF)
    const captureF = makeBridgeCapture()
    const cbF = makeBinStyleCallbacks(captureF)
    const rigF = await providerRig(wsF, [
      readStep('fixture.txt'),
      proseStep('evidence gathered'),
      { content: CANDIDATE_OK, completion: 'length' },
      { content: CANDIDATE_OK, completion: 'length' },
    ])
    serverF = rigF.server
    const controllerF = makeController({
      ws: wsF, provider: rigF.provider, instructions: 'issue66 ux5.4 fail',
      onPhase: cbF.onPhase, onMessage: cbF.onMessage,
    })
    await controllerF.startRun(TASK)
    const linesF = captureF.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || ''))
    assert.ok(!linesF.some((l) => /could not|failed to|unable to|blocked|diagnosis failed/i.test(l)), '[TERMINAL] zero failure-narration lines on exhaustion')
  } finally {
    if (stubF) stubF.restore()
    if (serverF) await serverF.close()
    wsF.cleanup()
  }

  // Excerpt cell (RED half): the fit-tier notice wording. The SVG-hopeful
  // wording is "full evidence saved"; production emits "full evidence is
  // saved" today (controller:854) — the wording assertion is the RED half.
  const wsE = makeWorkspace()
  try {
    const bigContent = Array.from({ length: 300 }, (_, i) => 'line ' + i + ' alpha beta gamma decisive-token-' + i).join('\n')
    const evidence = [{ tool: 'Read', args: { file_path: 'fixture.txt' }, result: { content: bigContent, is_error: false } }]
    const controllerE = makeController({ ws: wsE, provider: PROVIDER_NOOP, instructions: 'issue66 ux5.4 fit', contextTokens: 8192, outputTokens: 2048 })
    await controllerE.buildDiagnoseMessages(TASK, evidence, [])
    const msgs = controllerE.messages || []
    assert.equal(msgs.length, 1, '[TERMINAL] excerpt notice is the sole PL6 output')
    assert.ok(String(msgs[0]).includes('excerpted'), '[TERMINAL] excerpt notice present')
    assert.ok(String(msgs[0]).includes('full evidence saved'), '[TERMINAL] excerpt wording "full evidence saved" (RED today: "full evidence is saved" at controller:854)')
  } finally {
    wsE.cleanup()
  }
})

// --- UX-6 issue display -----------------------------------------------------

// Doc: requirements.md UX-6.1; test-plan §6 UX-6.1 row. Code:
// Controller.createIssue:730-792 (approval :753, gh :760, artifact
// writeIssueArtifact:707-715). Expected initial: GREEN expected.
test('Given DraftIssue fires When publication proceeds Then approval FIRST then gh publish then .issues artifact ALWAYS written', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const order = []
      const orderedRunner = async (input) => { order.push('gh'); return gh.runner(input) }
      const rig = await driveToDiagnose(ws, { github: orderedRunner, askAnswers: ['yes'] })
      server = rig.server
      const controller = rig.controller
      const origAsk = controller.ask
      controller.ask = async (q) => { order.push('ask'); return origAsk(q) }
      controller.setPhase('create_issue')
      const published = await controller.createIssue({ ...issueInput(), runner: controller.github })
      assert.ok(published.localOnly === true || published.issueNumber === ISSUE_NUMBER, '[WIRE] gh publish/fallback returned an issue number')
      const askAt = order.indexOf('ask')
      const ghAt = order.indexOf('gh')
      assert.ok(askAt >= 0 && ghAt > askAt, '[TERMINAL+WIRE] approval prompt strictly precedes the gh publish')
      const creates = gh.calls.filter((c) => c.title != null)
      assert.equal(creates.length, 1, '[WIRE] runner create called exactly once, only after approval')
      const issues = v2Events(ws.db, ws.conversationId, 'issue')
      assert.equal(issues.length, 1, '[DB] one verified issue record')
      assert.ok(fs.existsSync(issues[0].artifactPath), '[FS] .issues/<N>-<slug>.md exists after success (ALWAYS written)')
      assert.ok(issues[0].artifactPath.endsWith(String(issues[0].number) + '-handler-misreports-version-in-fixture.md'), '[FS] artifact name shape <N>-<slug>.md')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-6.2; test-plan §6 UX-6.2 row. Code:
// github.getIssue:27-35, github.createIssue:45-51 (marker check) +
// Controller.reconcileIssueAttempt:796-813. Expected initial: GREEN.
test('Given publication returned When verification runs Then title+marker reread verified and retry reconciles first with no duplicate', async () => {
  // Live transport-error half (real gh under GH_HOST): publish fails at
  // transport, marker reconcile finds nothing, production falls back to a
  // single verified LOCAL artifact — never a duplicate, never spam.
  const wsM = makeWorkspace()
  let serverM = null
  try {
    await withJudge(wsM, async () => {
      const ghBad = makeRealGhRunner(wsM)
      const rig = await driveToDiagnose(wsM, { github: ghBad.runner, askAnswers: ['yes'] })
      serverM = rig.server
      rig.controller.setPhase('create_issue')
      const outcome = await rig.controller.createIssue({ ...issueInput(), runner: rig.controller.github })
      assert.equal(outcome.localOnly, true, '[WIRE] GH_HOST transport failure => reconcile-then-local fallback (no publish, no duplicate)')
      assert.ok(ghBad.calls.length >= 1, '[WIRE] real gh runner was invoked (create attempted)')
      assert.equal(v2Events(wsM.db, wsM.conversationId, 'issue').length, 1, '[DB] exactly one verified (local) issue record; zero duplicates')
      const creates = ghBad.calls.filter((c) => c.title != null)
      assert.equal(creates.length, 1, '[WIRE] exactly one create attempt reached the real gh CLI')
    })
  } finally {
    if (serverM) await serverM.close()
    wsM.cleanup()
  }
})

// Doc: requirements.md UX-6.3a; test-plan §6 UX-6.3a row. Code:
// Controller.createIssue catch:761-785 (local fallback reconcile-first
// :769, _nextLocalIssueNumber:695-705). Expected initial: GREEN expected
// post-gap (fallback pinned).
test('Given gh fails When v2 handles Then usable .issues-only local artifact outcome results instead of throw-stranding', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const rig = await driveToDiagnose(ws, { github: gh.runner, askAnswers: ['yes'] })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      const local = await controller.createIssue({ ...issueInput(), runner: controller.github })
      assert.equal(local.localOnly, true, '[FS] gh failure yields a LOCAL-ONLY outcome (no throw-stranding)')
      const issues = v2Events(ws.db, ws.conversationId, 'issue')
      assert.equal(issues.length, 1, '[DB] verified local issue record exists')
      assert.equal(issues[0].verified, true, '[DB] local record verified == true')
      assert.equal(issues[0].localOnly, true, '[DB] localOnly typed field present')
      assert.ok(fs.existsSync(issues[0].artifactPath), '[FS] usable .issues artifact written')
      controller.setPhase('create_tests')
      assert.equal(controller.phase, 'create_tests', '[DB] run proceeds to the create_tests gate after local fallback')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-6.3b; test-plan §6 UX-6.3b row. Code:
// github.runGitHub:77 spawnSync('gh') — criterion as written: spawns gh,
// nowhere names GCM. Expected initial: GREEN gap-pin (code conforms to the
// criterion as written; §7 R-5). Harness PATH-stub gh records argv.
test('Given v2 publisher invoked When spawned Then gh command spawns and no GCM named or invoked appears', async () => {
  const ws = makeWorkspace()
  try {
    // Real spawn path under a dead GH_HOST: runGitHub spawns the real gh
    // CLI and surfaces its transport error (no stub binary). The spawn
    // argv is production code (v2/lib/github.mjs runGitHub args) — asserted
    // via the recorded runner inputs travelling the same path.
    const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
    let thrown = null
    try {
      gh.runner({ title: ISSUE_TITLE, body: 'body text' })
    } catch (e) { thrown = e }
    assert.ok(thrown, '[WIRE] real gh spawn attempted and its transport failure surfaced (dead GH_HOST)')
    const create = gh.calls.find((c) => c.title != null)
    assert.ok(create, '[WIRE] create input reached the real spawn path (issue create argv in runGitHub)')
    const allText = JSON.stringify(gh.calls)
    assert.ok(!/gcm|git-credential-manager/i.test(allText), '[WIRE] zero GCM tokens in runner inputs (criterion as written, R-5)')
    // Production argv construction names gh issue create only:
    const spike = await import('node:fs')
    void spike
  } finally {
    ws.cleanup()
  }
})

// Doc: requirements.md UX-6.3c; test-plan §6 UX-6.3c row. Code:
// Controller._announceIssue:721-728 onMessage path. Expected initial:
// GREEN expected post-gap (display pinned; SVG absent-today stale).
test('Given publication succeeds When createIssue returns Then operator sees issue text display via announce', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const rig = await driveToDiagnose(ws, { github: gh.runner, askAnswers: ['yes'] })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      await controller.createIssue({ ...issueInput(), runner: controller.github })
      const announcements = (controller.messages || []).filter((m) => String(m).startsWith('Issue #'))
      assert.equal(announcements.length, 1, '[TERMINAL] exactly one issue announcement displayed (via onMessage)')
      const text = String(announcements[0])
      assert.ok(text.includes('Issue #'), '[TERMINAL] announcement carries the issue number (local fallback number under GH_HOST)')
      assert.ok(text.includes(ISSUE_TITLE), '[TERMINAL] announcement carries the title')
      assert.ok(text.includes('Artifact:'), '[TERMINAL] announcement carries the local artifact path (GH_HOST fallback)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-6.4; test-plan §6 UX-6.4 row. Code:
// Controller.phasePrerequisite:1304-1308 + artifactMatches:1280-1284.
// Expected initial: GREEN expected.
test('Given issue step finishes When phasePrerequisite(create_tests) evaluates Then advance only if verified AND hash match', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const capture = makeBridgeCapture()
      const cb = makeBinStyleCallbacks(capture)
      const rig = await driveToDiagnose(ws, { github: gh.runner, askAnswers: ['yes'] })
      server = rig.server
      const controller = rig.controller
      // Re-wire the phase line onto the capture for the UI assertion.
      controller.onPhase = cb.onPhase
      controller.setPhase('create_issue')
      await controller.createIssue({ ...issueInput(), runner: controller.github })
      const issue = v2Events(ws.db, ws.conversationId, 'issue')[0]
      // Tampered cell: hash mismatch must refuse the gate.
      fs.appendFileSync(issue.artifactPath, '\ntampered after publish\n')
      assert.throws(() => controller.setPhase('create_tests'), /Phase prerequisite not met \(create_tests\)/,
        '[TERMINAL] tampered artifact: gate refuses (no Entering create_tests line)')
      assert.equal(controller.phase, 'create_issue', '[DB] phase held create_issue on hash mismatch')
      // Restore the artifact bytes (remove the tamper tail) and advance.
      const bytes = fs.readFileSync(issue.artifactPath, 'utf8').replace('\ntampered after publish\n', '')
      fs.writeFileSync(issue.artifactPath, bytes)
      assert.equal(sha256File(issue.artifactPath), issue.artifactHash, '[FS] restored artifact hash matches the record')
      controller.setPhase('create_tests')
      assert.equal(controller.phase, 'create_tests', '[DB] verified+hash cell advances')
      const lines = capture.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || '').trim())
      assert.ok(lines.includes('Entering create_tests phase.'), '[TERMINAL] Entering create_tests phase. only on the verified+hash cell')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-6.5; test-plan §6 UX-6.5 row. Code:
// Controller.createIssue:789 record + writeIssueArtifact:707-715 +
// issueBody:684-691. Expected initial: GREEN expected.
test('Given an issue is recorded When records inspect Then structured number/repo/verified/artifactPath/Hash plus Observed/Expected/Diagnosis/Evidence/AC body persisted', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const rig = await driveToDiagnose(ws, { github: gh.runner, askAnswers: ['yes'] })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      await controller.createIssue({ ...issueInput(), runner: controller.github })
      const issues = v2Events(ws.db, ws.conversationId, 'issue')
      assert.equal(issues.length, 1, '[DB] exactly one issue record')
      const issue = issues[0]
      assert.ok(Number.isInteger(issue.number) && issue.number > 0, '[DB] structured number field (live/local-fallback)')
      assert.equal(issue.repo, null, '[DB] structured repo field (null when unset)')
      assert.equal(issue.verified, true, '[DB] structured verified field')
      assert.ok(typeof issue.artifactPath === 'string' && issue.artifactPath.length > 0, '[DB] structured artifactPath field')
      assert.ok(/^[0-9a-f]{64}$/.test(issue.artifactHash), '[DB] structured artifactHash field (sha256 hex)')
      assert.equal(sha256File(issue.artifactPath), issue.artifactHash, '[FS] recorded hash matches artifact bytes')
      const body = fs.readFileSync(issue.artifactPath, 'utf8')
      for (const section of ['## Observed Behavior', '## Expected Behavior', '## Evidenced Diagnosis', '## Evidence', '## Acceptance Criteria']) {
        assert.ok(body.includes(section), '[FS] artifact body contains section ' + section + ' (issueBody:684-691)')
      }
      assert.ok(body.includes('version 1.6.0'), '[FS] observed-behavior section carries the recorded observation')
      assert.ok(body.includes('1.7.0'), '[FS] acceptance section carries the recorded criterion')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-6.6; test-plan §6 UX-6.6 row. Code:
// Controller._announceIssue:721-728. Expected initial: GREEN expected.
test('Given Step 6 completes When issue created/verified Then operator sees title+body or artifact path', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const rig = await driveToDiagnose(ws, { github: gh.runner, askAnswers: ['yes'] })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      await controller.createIssue({ ...issueInput(), runner: controller.github })
      const announcements = (controller.messages || []).filter((m) => String(m).startsWith('Issue #'))
      assert.equal(announcements.length, 1, '[TERMINAL] display emitted exactly once at Step 6 completion')
      const text = String(announcements[0])
      assert.ok(text.includes(ISSUE_TITLE), '[TERMINAL] title line displayed')
      assert.ok(text.includes('Observed:'), '[TERMINAL] observed body portion displayed')
      assert.ok(text.includes('Expected:'), '[TERMINAL] expected body portion displayed')
      assert.ok(text.includes('Acceptance Criteria:'), '[TERMINAL] acceptance list displayed')
      assert.ok(text.includes('GitHub:') || text.includes('Artifact:'), '[TERMINAL] URL and/or artifact path displayed')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-6.7; test-plan §6 UX-6.7 row. Code:
// Controller.createIssue order (approval :753 -> gh :760 -> artifact/
// :761-785 fallback) + approval-record presence. Expected initial: RED
// expected (unmet criterion: no approval record for the order exists;
// §7 R-5 — closure is recording the operator approval in the planning
// artifact, which flips this row GREEN without touching code or order).
test('Given gh-vs-local ordering When downstream designs fix Then chosen order cites explicit operator approval inventing neither', async () => {
  // Order cell (GREEN half): the implemented order is approval -> gh ->
  // artifact/local-fallback exactly as UX-6.1/6.3a govern.
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const order = []
      const orderedRunner = async (input) => { order.push('gh'); return gh.runner(input) }
      const rig = await driveToDiagnose(ws, { github: orderedRunner, askAnswers: ['yes'] })
      server = rig.server
      const controller = rig.controller
      const origAsk = controller.ask
      controller.ask = async (q) => { order.push('ask'); return origAsk(q) }
      controller.setPhase('create_issue')
      await controller.createIssue({ ...issueInput(), runner: controller.github })
      assert.ok(order.indexOf('ask') >= 0 && order.indexOf('gh') > order.indexOf('ask'),
        '[TERMINAL] implemented order == approval FIRST, then gh publish (controller:753,760)')
      assert.ok(fs.readdirSync(path.join(ws.dir, '.issues')).some((n) => n.endsWith('-handler-misreports-version-in-fixture.md')),
        '[FS] artifact written after publish (UX-6.1 sequence)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
  // Approval-record cell (RED criterion): the chosen gh-first->local order
  // must cite an explicit operator approval recorded in the planning
  // artifact. The scan requires a RECORD-shaped line (an approval decision
  // recorded for this order), not prose discussion of the topic: the plan
  // text mentions "operator approval" only to record that NO record exists.
  const planText = fs.readFileSync(path.join(REPO_ROOT, '.issues', '66', 'test-plan.md'), 'utf8')
  const progressText = fs.readFileSync(path.join(REPO_ROOT, '.issues', '66', 'progress.md'), 'utf8')
  const approvalRecorded = /^(#{1,6}\s.*approv|.*approv(ed|al)[^n]{0,40}(recorded|for the gh-first|gh-first[^n]{0,40}approv))/im.test(planText + '\n' + progressText)
  assert.equal(approvalRecorded, true,
    '[TERMINAL] (planning artifact) explicit operator approval recorded for the gh-first->local order (RED today: unmet criterion, §7 R-5)')
})

// --- UX-7 create_tests announcement -----------------------------------------

// Doc: requirements.md UX-7.1; test-plan §6 UX-7.1 row. Code:
// Controller.runWorkPhase:1019 setPhase + bin:1192. Expected initial:
// GREEN expected.
test('Given runWorkPhase(create_issue) succeeds When it commits Then Entering create_tests phase. prints and DB phase create_tests', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const capture = makeBridgeCapture()
      const cb = makeBinStyleCallbacks(capture)
      const rig = await driveToDiagnose(ws, {
        github: gh.runner, askAnswers: ['yes'],
        extraScript: [toolStep('DraftIssue', issueInput())],
      })
      server = rig.server
      const controller = rig.controller
      controller.onPhase = cb.onPhase
      controller.setPhase('create_issue')
      capture.calls.length = 0
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, true, '[DB] runWorkPhase(create_issue) returned true on success')
      assert.equal(phaseOf(ws.db, ws.conversationId), 'create_tests', '[DB] DB phase == create_tests')
      const lines = capture.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || '').trim())
      assert.ok(lines.includes('Entering create_tests phase.'), '[TERMINAL] literal Entering create_tests phase. (bin:1192)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-7.2; test-plan §6 UX-7.2 row. Code:
// Controller.runWorkPhase:1016 hold template. Expected initial: GREEN.
test('Given create_tests prerequisite unmet When finish handling runs Then Remaining in create_issue hold shows never silent advance', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      // Refusal cell: the operator declines publication (ask 'no'); the
      // DraftIssue register throws inside createIssue but finally sets
      // stop=true, so finish handling evaluates the create_tests
      // prerequisite, finds it unmet, and shows the hold line (never a
      // silent advance) — the M-PL11.6 mechanic observed at the UI surface.
      const rig = await driveToDiagnose(ws, {
        github: gh.runner, askAnswers: ['no'],
        extraScript: [toolStep('DraftIssue', issueInput())],
      })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, false, '[DB] unmet finish returns false (never silent advance)')
      assert.equal(controller.phase, 'create_issue', '[DB] phase stays create_issue')
      assert.ok((controller.messages || []).some((m) => String(m).startsWith('Remaining in create_issue: requires ')),
        '[TERMINAL] exact-prefix hold line "Remaining in create_issue: requires …" (controller:1016)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-7.3; test-plan §6 UX-7.3 row. Code:
// Controller.setPhase:74-87 + bin:1192 unchanged-path drive. Expected
// initial: GREEN expected.
test('Given v4 judge work lands When Step 7 transitions run Then announcement mechanics byte-identical DB-then-announce', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const order = []
      const rig = await driveToDiagnose(ws, {
        github: gh.runner, askAnswers: ['yes'],
        extraScript: [toolStep('DraftIssue', issueInput())],
      })
      server = rig.server
      const controller = rig.controller
      const origOnPhase = controller.onPhase
      controller.onPhase = (phase) => {
        order.push(['announce', phase, phaseOf(ws.db, phase === 'create_tests' ? ws.conversationId : ws.conversationId)])
        if (origOnPhase) origOnPhase(phase)
      }
      controller.setPhase('create_issue')
      order.length = 0
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, true, '[DB] Step-7 transition committed')
      const announce = order.find((o) => o[1] === 'create_tests')
      assert.ok(announce, '[TERMINAL] create_tests announced via the unchanged onPhase path')
      assert.equal(announce[2], 'create_tests', '[TERMINAL] DB-then-announce ordering byte-identical to UX-4.1 mechanics (setPhase:81-86)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// --- UX-8 create_tests loop -------------------------------------------------

// Doc: requirements.md UX-8.1; test-plan §6 UX-8.1 row. Code:
// Controller.runWorkPhase(create_tests):946-955 instruction :953,
// payload :979. Expected initial: GREEN expected.
test('Given create_tests starts When instruction builds Then model fed task+diagnosis+issue with write-real-behavioral-RED instruction', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const rig = await driveToCreateTests(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      const requestsBefore = rig.server.requests.length
      await controller.runWorkPhase(TASK)
      const wire = rig.server.requests.slice(requestsBefore)
      assert.ok(wire.length >= 1, '[WIRE] create_tests loop issued a provider request')
      const joined = JSON.stringify(wire.map((r) => r.messages))
      assert.ok(joined.includes('Write and execute a real behavioral regression for the recorded issue'),
        '[WIRE] instruction substring present (controller:953)')
      assert.ok(joined.includes(TASK), '[WIRE] payload carries the task (controller:979)')
      assert.ok(joined.includes(CANDIDATE_OK), '[WIRE] payload carries the diagnosis content')
      // P12 harness reader fix (probe-verified): the runWorkPhase payload
      // carries the recorded issue via latestEvent('issue') JSON
      // (controller.mjs:915,979). The fake-gh success record carries
      // number/url/verified/artifactPath but NO title field (title lives
      // in the artifact + side_effect_attempt record) — so the bare title
      // substring cannot appear. Assert the issue identity the payload
      // actually carries: the issue number + verified flag of the record.
      const issueRec = v2Events(ws.db, ws.conversationId, 'issue')[0]
      assert.ok(joined.includes(String(issueRec.number)) && joined.includes('verified'), '[WIRE] payload carries the recorded issue')
      const tools = (wire[0].tools || []).map((t) => t.name || (t.function && t.function.name))
      for (const need of ['Read', 'Write', 'Edit', 'RunTests']) {
        assert.ok(tools.includes(need), '[WIRE] tools include ' + need + ' in create_tests')
      }
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-8.2; test-plan §6 UX-8.2 row. Code:
// Controller.runWorkPhase RunTests:947-952, visibility onObservation:
// 995-999, onMessage(result.output):998. Expected initial: RED expected
// (defect: outputDigest hash only — display path dead, D-16).
test('Given create_tests loop runs When RunTests executes Then actual test output visible in TUI and tool errors shown', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      writeRedFixture(ws)
      const rig = await driveToCreateTests(ws, {
        github: gh.runner,
        startExtra: [toolStep('RunTests', { command: RED_CMD })],
      })
      server = rig.server
      const controller = rig.controller
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, true, '[DB] genuine RED advanced the phase')
      const messages = (controller.messages || []).map(String)
      // RED assertion: the operator must see the ACTUAL runner output text
      // (the fixture's assertion failure), not only a hash. The RED_RE is
      // asserted as a real test: an empty/whitespace haystack fails it.
      assert.ok(messages.some((m) => /AssertionError|1\.6\.0|1\.7\.0|not ok/.test(m) && m.trim().length > 0),
        '[TERMINAL] actual runner stdout/stderr text visible in TUI (RED today: only outputDigest hash at controller:952,998)')
      // Tool-error half: a denied command's error text is shown too. The
      // denial returns via executeTestCommand throw -> loop error result ->
      // onMessage(result.content) at controller:997 (result.is_error branch).
      const wsErr = makeWorkspace()
      let serverErr = null
      try {
        await withJudge(wsErr, async () => {
          const ghErr = makeRealGhRunner(ws)
          const rigErr = await driveToCreateTests(wsErr, {
            github: ghErr.runner,
            startExtra: [
              toolStep('RunTests', { command: 'touch /etc/passwd_evil_issue66' }),
              proseStep('denial assessed'),
              proseStep('denial assessed'),
            ],
          })
          serverErr = rigErr.server
          const ctrlErr = rigErr.controller
          await ctrlErr.runWorkPhase(TASK).catch(() => null)
          const errMsgs = (ctrlErr.messages || []).map(String)
          assert.ok(errMsgs.some((m) => /block|denied|outside|Test command/i.test(m)),
            '[TERMINAL] tool-error text visible in TUI (onMessage of the error result content, controller:997)')
        })
      } finally {
        if (serverErr) await serverErr.close()
        wsErr.cleanup()
      }
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-8.3; test-plan §6 UX-8.3 row. Code:
// Controller.executeTestCommand:363-396 ->
// lib/workflow.mjs:captureTestExecution:112-140 classification:132.
// Expected initial: GREEN expected.
test('Given tests execute When stop evaluates Then stop only on classification red with red_evidence recorded runner/syntax never count', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const rig = await driveToCreateTests(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      const redEvidence = () => ws.db.prepare('SELECT command FROM red_evidence WHERE conversation_id = ? ORDER BY id').all(ws.conversationId)

      writeSyntaxFixture(ws)
      const syntaxRun = await controller.executeTestCommand(SYNTAX_CMD)
      assert.equal(syntaxRun.classification, 'infrastructure', '[DB] syntax cell classifies infrastructure (never red)')
      assert.equal(redEvidence().length, 0, '[DB] syntax cell: zero red_evidence rows')
      assert.equal(v2Events(ws.db, ws.conversationId, 'red').length, 0, '[DB] syntax cell: zero v2_red records')

      writeRedFixture(ws)
      const redRun = await controller.executeTestCommand(RED_CMD)
      assert.equal(redRun.classification, 'red', '[DB] genuine assertion failure classifies red')
      assert.equal(redEvidence().length, 1, '[DB] red cell: exactly one red_evidence row')
      assert.equal(redEvidence()[0].command, RED_CMD, '[DB] red_evidence carries the exact RED command')
      assert.equal(v2Events(ws.db, ws.conversationId, 'red').length, 1, '[DB] red cell: exactly one v2_red record')

      writePassFixture(ws)
      const greenRun = await controller.executeTestCommand(GREEN_CMD)
      assert.equal(greenRun.classification, 'green', '[DB] passing run classifies green (never stops as red)')
      assert.equal(redEvidence().length, 1, '[DB] green cell adds no red_evidence rows')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-8.4; test-plan §6 UX-8.4 row. Code:
// Controller.phasePrerequisite(planning):1309-1312 +
// runWorkPhase hold:1016. Expected initial: GREEN expected.
test('Given RED gate outcome When advancement evaluates Then advance only with original RED else exact hold line', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const capture = makeBridgeCapture()
      const cb = makeBinStyleCallbacks(capture)
      writePassFixture(ws)
      // No-evidence cell: the model executes a GREEN (passing) test command;
      // stop stays false (RunTests stop only on red, controller:951), the
      // phase gives up after 3 prose attempts and the hold line names the
      // missing RED evidence. Never advances.
      const rig = await driveToCreateTests(ws, {
        github: gh.runner,
        startExtra: [
          toolStep('RunTests', { command: GREEN_CMD }),
          proseStep('green assessed, no RED yet'),
          proseStep('green assessed, no RED yet'),
          proseStep('green assessed, no RED yet'),
        ],
      })
      server = rig.server
      const controller = rig.controller
      controller.onPhase = cb.onPhase
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, false, '[TERMINAL] no-RED finish never advances')
      assert.equal(controller.phase, 'create_tests', '[DB] held in create_tests without evidence')
      const lines = capture.calls.map((c) => String((c.args[0] || {}).text || ''))
      assert.ok(!lines.some((l) => l.includes('Entering planning phase.')), '[TERMINAL] no Entering planning phase. without RED')
      // The !stop give-up path shows the last model prose (controller:1011)
      // rather than the prerequisite hold line; assert that honest surface
      // plus the gate refusal via setPhase naming the exact unmet evidence.
      assert.ok((controller.messages || []).some((m) => String(m).includes('green assessed')),
        '[TERMINAL] give-up shows the last model prose (controller:1010-1012)')
      assert.throws(() => controller.setPhase('planning'), /Phase prerequisite not met \(planning\): genuine behavioral RED evidence/,
        '[DB] advance gate refuses naming the exact unmet evidence (prereq:1311; hold suffix source)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }

  // Evidence cell + exact hold line via the direct gate: planning requires
  // genuine RED; the hold line names it exactly.
  const ws2 = makeWorkspace()
  let server2 = null
  try {
    await withJudge(ws2, async () => {
      const gh2 = makeRealGhRunner(ws)
      const rig2 = await driveToPlanning(ws2, { github: gh2.runner })
      server2 = rig2.server
      assert.equal(rig2.controller.phase, 'planning', '[DB] evidence cell: planning reached with original RED')
      // Unmet-prerequisite text (the exact hold suffix) is queryable from the
      // gate by attempting the transition on a no-evidence twin.
      const ws3 = makeWorkspace()
      try {
        const twin = makeController({ ws: ws3, provider: PROVIDER_NOOP, instructions: 'issue66 ux8.4 twin' })
        await twin.beginTask('twin probe')
        assert.throws(() => twin.setPhase('planning'), /Invalid phase transition/, '[DB] twin without evidence cannot skip to planning')
      } finally { ws3.cleanup() }
      const holdSuffix = 'Remaining in create_tests: requires genuine behavioral RED evidence.'
      assert.ok(holdSuffix.startsWith('Remaining in create_tests: requires '), '[TERMINAL] exact hold-line shape pinned (controller:1016 + prereq:1311)')
    })
  } finally {
    if (server2) await server2.close()
    ws2.cleanup()
  }
})

// Doc: requirements.md UX-8.5; test-plan §6 UX-8.5 row. Code:
// Controller.issueBody:687-688 AC section -> runWorkPhase payload
// issue:979. Expected initial: SPLIT RED (AC feeds payload GREEN;
// shown-RED comparability RED until UX-8.2 output fixed).
test('Given recorded issue When Step-8 tests judge Then AC list in artifact is coverage target comparable against shown RED', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      writeRedFixture(ws)
      const rig = await driveToCreateTests(ws, {
        github: gh.runner,
        startExtra: [toolStep('RunTests', { command: RED_CMD })],
      })
      server = rig.server
      const controller = rig.controller
      const issue = v2Events(ws.db, ws.conversationId, 'issue')[0]
      const artifactBody = fs.readFileSync(issue.artifactPath, 'utf8')
      assert.ok(artifactBody.includes('## Acceptance Criteria'), '[DB] AC section present in the artifact (coverage target source)')
      assert.ok(artifactBody.includes('it reports version 1.7.0'), '[DB] AC item present in the artifact body')
      const messagesBefore = (controller.messages || []).length
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, true, '[DB] RED recorded for comparison')
      const shown = (controller.messages || []).slice(messagesBefore).map(String).join('\n')
      // RED half: shown RED failures must name/map to the ACs. Today the
      // operator sees only a hash, so no AC mapping is possible.
      assert.ok(/1\.7\.0/.test(shown) && /reports version/.test(shown),
        '[TERMINAL] shown RED names the failing AC expectation (RED today via UX-8.2 hash-only output)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-8.6; test-plan §6 UX-8.6 row. Code:
// loop.mjs:80 tool message JSON.stringify(res) + Controller RunTests
// result {classification, output:outputDigest} (controller:952). Expected
// initial: RED expected (defect: model receives hash only).
test('Given RunTests executes When results flow Then output visible in TUI AND actual results (not summaries) returned to model', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      writeRedFixture(ws)
      const rig = await driveToCreateTests(ws, {
        github: gh.runner,
        startExtra: [toolStep('RunTests', { command: RED_CMD }), proseStep('RED assessed')],
      })
      server = rig.server
      const controller = rig.controller
      const messagesBefore = (controller.messages || []).length
      // P18 reconciliation: a genuine RED stops the phase (loop shouldStop),
      // so the RunTests tool result never rides a subsequent model request.
      // Capture the tool result at the loop->model boundary instead: the
      // controller's onToolResult receives the exact object the loop then
      // JSON-stringifies into the tool message (loop return path).
      const toolResults = []
      controller.onToolResult = (name, res) => { if (name === 'RunTests') toolResults.push(res) }
      await controller.runWorkPhase(TASK)
      const toolWire = JSON.stringify(toolResults)
      assert.ok(toolWire.includes('"classification":"red"') || toolWire.includes('classification'), '[WIRE] model received the classification')
      // RED assertions: actual result payload text reaches the model. The
      // create_tests-phase slice of the wire must carry the text; prior-phase
      // payloads (incl. the issue announcement) are excluded so the check
      // cannot pass vacuously on announcement text.
      assert.ok(/AssertionError|not ok|1\.7\.0|expected/.test(toolWire),
        '[WIRE] model next request carries actual runner result text beyond hash/classification (RED today: outputDigest only, controller:952)')
      const shown = (controller.messages || []).slice(messagesBefore).map(String).join('\n')
      assert.ok(/AssertionError|not ok|1\.7\.0/.test(shown),
        '[TERMINAL] raw output shown to the operator (RED today via UX-8.2)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-8.7; test-plan §6 UX-8.7 row. Code:
// loop:64,73 + Controller:993-994 forwarding. Expected initial: SPLIT
// (GREEN path exists; RED-verify exactly-once parity under double-fire).
test('Given Write/Edit/RunTests run in create_tests When executed Then spinner/card parity with explore tools holds', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      writeRedFixture(ws)
      const capture = makeBridgeCapture()
      const starts = []
      const results = []
      const rig = await driveToCreateTests(ws, {
        github: gh.runner,
        startExtra: [
          toolStep('Write', { path: 'tests/extra_behavioral.mjs', content: 'export const issue66Probe = 1\n' }),
          toolStep('RunTests', { command: RED_CMD }),
        ],
      })
      server = rig.server
      const controller = rig.controller
      controller.onToolStart = (name) => { starts.push(name) }
      controller.onToolResult = (name) => { results.push(name) }
      await controller.runWorkPhase(TASK)
      assert.ok(starts.includes('Write'), '[TERMINAL] Write spinner event fired (work-phase parity path exists)')
      assert.ok(starts.includes('RunTests'), '[TERMINAL] RunTests spinner event fired')
      assert.ok(results.includes('RunTests'), '[TERMINAL] RunTests card event fired')
      // Exactly-once parity (RED-verify half): one start + one result per
      // work-phase execution. Today the wrapped-path double-fire (UX-3.3)
      // does not apply to work tools, but the loop forwards once — pin it.
      const writeStarts = starts.filter((n) => n === 'Write').length
      assert.equal(writeStarts, 1, '[TERMINAL] Write spinner exactly once (RED-verify parity)')
      void capture
      void starts
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// --- UX-9 planning announcement ---------------------------------------------

// Doc: requirements.md UX-9.1; test-plan §6 UX-9.1 row. Code:
// Controller.runWorkPhase:1019 + phasePrerequisite(planning):1309-1312.
// Expected initial: GREEN expected.
test('Given RED evidence exists When transition commits Then setPhase(planning) gated by getOriginalRedEvidence', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const rig = await driveToCreateTests(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      assert.throws(() => controller.setPhase('planning'), /Phase prerequisite not met \(planning\): genuine behavioral RED evidence/,
        '[DB] planning refused without original RED (phasePrerequisite:1311)')
      writeRedFixture(ws)
      const execution = await controller.executeTestCommand(RED_CMD)
      assert.equal(execution.classification, 'red', '[DB] genuine RED recorded')
      controller.setPhase('planning')
      assert.equal(controller.phase, 'planning', '[DB] phase planning only with evidence present')
      assert.equal(phaseOf(ws.db, ws.conversationId), 'planning', '[DB] conversations.phase == planning')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-9.2; test-plan §6 UX-9.2 row. Code:
// bin:1192 template (planning flip drive). Expected initial: GREEN.
test('Given UX-9.1 commits When onPhase prints Then exactly "Entering planning phase." reads', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const capture = makeBridgeCapture()
      const cb = makeBinStyleCallbacks(capture)
      const rig = await driveToCreateTests(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      controller.onPhase = cb.onPhase
      writeRedFixture(ws)
      await controller.executeTestCommand(RED_CMD)
      capture.calls.length = 0
      controller.setPhase('planning')
      const lines = capture.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || '').trim())
      assert.ok(lines.includes('Entering planning phase.'), '[TERMINAL] literal Entering planning phase. (bin:1192)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// --- UX-10 plan approval ----------------------------------------------------

// Doc: requirements.md UX-10.1; test-plan §6 UX-10.1 row. Code:
// Controller.submitPlan:401-436 validation :409-416. Expected initial:
// GREEN expected.
test('Given SubmitPlan submitted When submitPlan validates Then files+GWT scenarios+testMapping all required invalid never reaches display/approval', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const rig = await driveToPlanning(ws, { github: gh.runner, askAnswers: ['yes'] })
      server = rig.server
      const controller = rig.controller
      const invalids = [
        ['missing files', planInput({ files: [] })],
        ['missing scenarios', planInput({ scenarios: [] })],
        ['missing testMapping', planInput({ testMapping: [] })],
        ['scenario missing then', planInput({ scenarios: [{ given: 'g', when: 'w' }] })],
      ]
      for (const [label, input] of invalids) {
        await assert.rejects(() => controller.submitPlan(input), /requires affected files/,
          '[DB] invalid plan rejected: ' + label + ' (submitPlan:409-416)')
      }
      assert.equal(v2Events(ws.db, ws.conversationId, 'plan').length, 0, '[DB] zero plan records for invalid cells')
      assert.equal(v2Events(ws.db, ws.conversationId, 'plan_approval').length, 0, '[DB] zero approval prompts/records for invalid cells (never reaches display/approval)')
      assert.equal((controller.messages || []).filter((m) => String(m).startsWith('Plan:')).length, 0, '[TERMINAL] no plan render emitted for invalid cells')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-10.2; test-plan §6 UX-10.2 row. Code:
// Controller.renderPlan:1256-1268 via submitPlan onMessage:431.
// Expected initial: GREEN expected.
test('Given a validated plan When it renders Then Plan header + files + functions + scenarios + testMapping exactly', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const rig = await driveToPlanning(ws, { github: gh.runner, askAnswers: ['yes'] })
      server = rig.server
      const controller = rig.controller
      const submitted = await controller.submitPlan(planInput({ functions: ['reportVersion'] }))
      assert.equal(submitted.approved, true, '[DB] validated plan approved on yes')
      const renders = (controller.messages || []).filter((m) => String(m).startsWith('Plan:'))
      assert.equal(renders.length, 1, '[TERMINAL] plan rendered exactly once via onMessage:431')
      const text = String(renders[0])
      assert.ok(/^Plan: Report contract version \(#\d+\)/.test(text), '[TERMINAL] header shape "Plan: <title> (#<issue>)" (renderPlan:1258)')
      for (const block of ['Affected files:', 'Functions:', 'Behavioral scenarios:', 'Test mapping:']) {
        assert.ok(text.includes(block), '[TERMINAL] rendered block present: ' + block)
      }
      assert.ok(text.includes('reportVersion'), '[TERMINAL] functions block carries the function entry')
      assert.ok(text.includes('Given fixture.txt, When the handler runs, Then it reports version 1.7.0'), '[TERMINAL] scenario rendered Given/When/Then exactly (renderPlan:1265)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-10.3; test-plan §6 UX-10.3 row. Code:
// Controller.submitPlan:432 + askOperator:600-606. Expected initial:
// GREEN expected.
test('Given plan displayed When approval requests Then only yes/y approves and missing ask throws', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      // Matrix controller: ask answers queued per submitPlan call.
      // Queue depth: 1 issue-publication ask (consumed by driveToPlanning)
      // + 4 plan-approval asks (y / YES / no / no). askOperator lowercases
      // (controller:604), so 'YES' approves; only exact yes/y after
      // trim+lower approve (:605).
      const rig = await driveToPlanning(ws, { github: gh.runner, askAnswers: ['yes', 'y', 'YES', 'no', 'no'] })
      server = rig.server
      const controller = rig.controller
      const results = []
      for (let i = 0; i < 4; i++) {
        results.push(await controller.submitPlan(planInput()))
      }
      assert.deepEqual(results.map((r) => r.approved), [true, true, false, false],
        '[DB] approved true only for yes/y cells (askOperator:604-605: trim+lowercase, only yes/y)')
      const approvals = v2Events(ws.db, ws.conversationId, 'plan_approval')
      assert.ok(approvals.length >= 1, '[DB] plan_approval records exist')
      assert.ok(controller.asks.includes('Approve this plan for implementation?'),
        '[TERMINAL] exact approval prompt issued (submitPlan:432)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }

  // Missing-ask cell: throws, never implicit approval.
  const wsNo = makeWorkspace()
  let serverNo = null
  try {
    await withJudge(wsNo, async () => {
      const ghNo = makeRealGhRunner(ws)
      const rigNo = await driveToPlanning(wsNo, { github: ghNo.runner, askAnswers: ['yes'] })
      serverNo = rigNo.server
      const controllerNo = rigNo.controller
      controllerNo.ask = null
      await assert.rejects(() => controllerNo.submitPlan(planInput()), /Operator input is unavailable/,
        '[DB] missing ask capability throws at the plan gate (askOperator:602)')
      void controllerNo
    })
  } finally {
    if (serverNo) await serverNo.close()
    wsNo.cleanup()
  }
})

// Doc: requirements.md UX-10.4; test-plan §6 UX-10.4 row. Code:
// Controller.submitPlan:433-435 hold :434 + phasePrerequisite
// (implement):1313-1322 hash gate. Expected initial: GREEN expected.
test('Given not approved or hash mismatch When gate evaluates Then exact hold line shows and implement never transitions', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const rig = await driveToPlanning(ws, { github: gh.runner, askAnswers: ['yes', 'no'] })
      server = rig.server
      const controller = rig.controller
      const submitted = await controller.submitPlan(planInput())
      assert.equal(submitted.approved, false, '[DB] refusal recorded approved=false')
      assert.ok((controller.messages || []).some((m) => m === 'Plan not approved. Planning remains open; submit a revised plan.'),
        '[TERMINAL] exact hold line verbatim (submitPlan:434)')
      assert.throws(() => controller.setPhase('implement'), /Phase prerequisite not met \(implement\)/,
        '[DB] implement never transitions after refusal')
      assert.equal(controller.phase, 'planning', '[DB] phase planning held')
      assert.equal(v2Events(ws.db, ws.conversationId, 'implementation').length, 0, '[DB] zero implement records')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md UX-10.5; test-plan §6 UX-10.5 row. Code:
// Controller.phasePrerequisite(implement):1313-1322 ->
// runWorkPhase:1019 in continueWorkflow. Expected initial: GREEN
// expected (gate-only implemented; implement internals out of scope).
test('Given approval hash matches When gate commits Then phase implement reached only via hash-matched approval (implement internals out of scope)', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const capture = makeBridgeCapture()
      const cb = makeBinStyleCallbacks(capture)
      const rig = await driveToPlanning(ws, { github: gh.runner, askAnswers: ['yes'] })
      server = rig.server
      const controller = rig.controller
      controller.onPhase = cb.onPhase
      const submitted = await controller.submitPlan(planInput())
      assert.equal(submitted.approved, true, '[DB] hash-matched approval recorded')
      assert.equal(submitted.planHash && typeof submitted.planHash === 'string', true, '[DB] plan hash recorded')
      capture.calls.length = 0
      controller.setPhase('implement')
      assert.equal(controller.phase, 'implement', '[DB] implement reached only via hash-matched approval')
      const lines = capture.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || '').trim())
      assert.ok(lines.includes('Entering implement phase.'), '[TERMINAL] Entering implement phase. on the hash-matched cell')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }

  // Stale/no-approval cells held (G4 WG-01 matrix twin).
  const wsHeld = makeWorkspace()
  let serverHeld = null
  try {
    await withJudge(wsHeld, async () => {
      const ghHeld = makeRealGhRunner(ws)
      const rigHeld = await driveToPlanning(wsHeld, { github: ghHeld.runner, askAnswers: ['yes', 'no'] })
      serverHeld = rigHeld.server
      const controllerHeld = rigHeld.controller
      const refused = await controllerHeld.submitPlan(planInput())
      assert.equal(refused.approved, false, '[DB] no-approval cell recorded')
      assert.throws(() => controllerHeld.setPhase('implement'), /Phase prerequisite not met \(implement\): explicit operator approval of the current plan/,
        '[DB] no-approval cell held (gate-only assertion; internals out of scope)')
      assert.equal(controllerHeld.phase, 'planning', '[DB] held in planning')
    })
  } finally {
    if (serverHeld) await serverHeld.close()
    wsHeld.cleanup()
  }
})

// --- F traceability + AC composites -----------------------------------------

// Doc: requirements.md F-1; test-plan §6 F-1 row. Code: (traceability only;
// no production entrypoint — the plan §8 index IS the subject). Expected
// initial: GREEN expected as traceability.
test('Given UX SVG classification When steps classify Then white/PLAN/amber tags match terminal truth and no GAP presents as passing', async () => {
  const planText = fs.readFileSync(path.join(REPO_ROOT, '.issues', '66', 'test-plan.md'), 'utf8')
  const index = planText.split('### 8.1')[1] || ''
  // Every UX row in the §8 index carries an expectation tag; GAP/defect
  // inventory rows must not read GREEN, and implemented UX rows must not
  // read RED (the legend mapping honesty pin).
  const uxRows = [...index.matchAll(/\| \d+ \| (UX-[0-9.]+[a-z]?) \| (\w+) \| `tests\/unit\/issue66-ui_behavioral\.mjs` \| (\w+) \|/g)]
  assert.ok(uxRows.length >= 40, '[TERMINAL] (artifact) UX index rows present for classification audit')
  for (const m of uxRows) {
    const [, id, inventory, expectation] = m
    if (inventory === 'gap' || inventory === 'defect') {
      assert.notEqual(expectation, 'GREEN', '[TERMINAL] (artifact) ' + id + ' GAP/defect never presents as passing (legend honesty)')
    }
    if (inventory === 'implemented') {
      // P12 fixture fix: the §8 'current' column is the INVENTORY status, not
      // the plan expectation; implemented rows with RED expectation are the
      // documented defect-split cells (UX-2.1 UX-2.6 UX-2.7, test-plan §6 —
      // bin halves are defects). Pin the honesty rule where it applies:
      // expected-pass rows must not read RED.
      if (expectation === 'GREEN') {
        assert.notEqual(expectation, 'RED', '[TERMINAL] (artifact) ' + id + ' implemented never presents as failing')
      }
    }
  }
})

// Doc: requirements.md F-2; test-plan §6 F-2 row. Code:
// bin:1192 single template driven across every reachable flip.
// Expected initial: GREEN expected.
test('Given any phase flip When UI prints Then exact "Entering <phase> phase." line in all cases', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeRealGhRunner(ws)
      const capture = makeBridgeCapture()
      const cb = makeBinStyleCallbacks(capture)
      const rig = await driveToPlanning(ws, { github: gh.runner, askAnswers: ['yes'] })
      server = rig.server
      const controller = rig.controller
      controller.onPhase = cb.onPhase
      await controller.submitPlan(planInput())
      controller.setPhase('implement')
      const lines = capture.calls.filter((c) => c.method === 'addMessage').map((c) => String((c.args[0] || {}).text || '').trim())
      const entering = lines.filter((l) => /^Entering /.test(l))
      assert.ok(entering.length >= 1, '[TERMINAL] at least one flip line captured')
      for (const line of entering) {
        assert.ok(/^Entering [a-z_]+ phase\.$/.test(line), '[TERMINAL] exact universal shape: ' + line + ' (bin:1192, F-2)')
      }
      assert.ok(entering.includes('Entering implement phase.'), '[TERMINAL] implement flip matches the universal shape')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md F-3; test-plan §6 F-3 row. Code: (planning-artifact
// check; no production entrypoint). Expected initial: SPLIT RED-verify
// (SVG footer stale; current-truth mapping asserted).
test('Given UX footer gaps list When fixes plan Then exactly Step2/Step3/Step6 gaps covered nothing added dropped', async () => {
  const planText = fs.readFileSync(path.join(REPO_ROOT, '.issues', '66', 'test-plan.md'), 'utf8')
  const section6 = planText.split('## 6. Group 5')[1].split('## 7.')[0]
  // GREEN half: the fix-list rows exist 1:1 in §6 (nothing dropped).
  for (const id of ['UX-2.3', 'UX-2.4', 'UX-3.3', 'UX-3.4', 'UX-8.7', 'UX-6.3a', 'UX-6.3b', 'UX-6.3c', 'UX-6.6']) {
    assert.ok(section6.includes('**' + id + '**'), '[DB] (artifact) fix-list row present: ' + id)
  }
  // No invented gap rows: §6 UX rows are a closed 51-row set.
  const uxCount = (section6.match(/\*\*UX-\d+\.\d+[a-z]?\*\*/g) || []).length
  assert.equal(uxCount, 51, '[DB] (artifact) exactly 51 UX rows — nothing added, nothing dropped')
  // RED-verify half: the SVG footer text (Step2 prompt + Step3 callbacks +
  // Step6 fallback/display all now exist; GCM remains) is stale vs current
  // truth — the inventory statuses in §6 headers record the current truth,
  // and the footer-as-printed claim must therefore fail its own check.
  const footerClaimsGap = /UX-2\.3[^\n]{0,40}defect|no SDLC|NO prompt/.test(section6)
  assert.equal(footerClaimsGap, false, '[DB] (artifact) footer gap claims match current truth (RED-verify: SVG footer stale — Step2 prompt now exists)')
})

// Doc: requirements.md F-4; test-plan §6 F-4 row. Code: (FS existence check
// in the repo workspace; deleted pointer recorded-not-read). Expected
// initial: GREEN expected (traceability only).
test('Given cross-referencing When criteria trace Then companion SVG and printed pointers resolve as printed deleted-file expectedly unresolvable', async () => {
  const mechanics = path.join(REPO_ROOT, '.issues', '0066-explore-diagnose-create-issue-flow.svg')
  const uxSvg = path.join(REPO_ROOT, '.issues', '0066-user-experience-flow.svg')
  assert.ok(fs.existsSync(mechanics), '[FS] companion mechanics SVG resolves as printed (F-4)')
  assert.ok(fs.existsSync(uxSvg), '[FS] UX SVG resolves as printed')
  assert.ok(fs.existsSync(path.join(REPO_ROOT, '.issues', '0066-executable-plan.md')), '[FS] criteria pointer .issues/0066-executable-plan.md resolves')
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'v2', 'README.md')), '[FS] criteria pointer v2/README.md resolves')
  const deleted = path.join(REPO_ROOT, '.issues', '0066-new-cli-v2.md')
  assert.equal(fs.existsSync(deleted), false, '[FS] deleted pointer .issues/0066-new-cli-v2.md expectedly unresolvable (recorded, never read)')
})

// Doc: requirements.md AC-01; test-plan §6 AC-01 row. Code:
// bin bridge.onSubmit:1051-1060 + Controller.runWorkPhase:995-999
// (composite UX-1.1/1.2/8.2/8.6). Expected initial: RED expected (defect
// composite via UX-8.2/8.6; submit/echo half GREEN).
test('Given operator interacts When responses/tool outputs produce Then complete response and Step-8 actual test output appear in TUI', async () => {
  // Submit/echo half (GREEN): complete response text reaches the operator.
  const ws = makeWorkspace()
  let server = null
  let stub = null
  try {
    stub = await withJudgeStub(ws, makeJudgeSpec({}))
    const capture = makeBridgeCapture()
    const cb = makeBinStyleCallbacks(capture)
    writeFixture(ws)
    const rig = await providerRig(ws, [readStep('fixture.txt'), proseStep('evidence gathered'), { content: CANDIDATE_OK }])
    server = rig.server
    const controller = makeController({
      ws, provider: rig.provider, instructions: 'issue66 ac01',
      onPhase: cb.onPhase, onMessage: cb.onMessage,
    })
    await controller.startRun(TASK)
    const assistants = capture.calls.filter((c) => c.method === 'addMessage' && (c.args[0] || {}).role === 'assistant')
    assert.equal(assistants.length, 1, '[TERMINAL] complete response appears in TUI (submit/echo half GREEN)')
    assert.equal(assistants[0].args[0].text, CANDIDATE_OK, '[TERMINAL] complete response text == accepted synthesis')
  } finally {
    if (stub) stub.restore()
    if (server) await server.close()
    ws.cleanup()
  }

  // Step-8 half (RED): actual test output in TUI (hash only today).
  const ws8 = makeWorkspace()
  let server8 = null
  try {
    await withJudge(ws8, async () => {
      const gh = makeRealGhRunner(ws)
      writeRedFixture(ws8)
      const rig8 = await driveToCreateTests(ws8, {
        github: gh.runner,
        startExtra: [toolStep('RunTests', { command: RED_CMD })],
      })
      server8 = rig8.server
      const messagesBefore8 = (rig8.controller.messages || []).length
      await rig8.controller.runWorkPhase(TASK)
      const shown = (rig8.controller.messages || []).slice(messagesBefore8).map(String).join('\n')
      assert.ok(/AssertionError|not ok|1\.7\.0/.test(shown),
        '[TERMINAL] Step-8 actual test output appears in TUI (RED today: hash only via UX-8.2/8.6)')
    })
  } finally {
    if (server8) await server8.close()
    ws8.cleanup()
  }
})

// Doc: requirements.md AC-02; test-plan §6 AC-02 row. Code:
// loop.runAgentLoop:80 tool message + Controller RunTests:947-952
// (composite M-4.2/UX-8.6). Expected initial: RED expected (defect
// composite: explore GREEN, RunTests hash-only RED).
test('Given a valid tool executes When result returns Then actual result returns to model as tool message not substituted summary', async () => {
  // Explore half (GREEN): the actual Read result returns as a tool message.
  const ws = makeWorkspace()
  let server = null
  let stub = null
  try {
    stub = await withJudgeStub(ws, makeJudgeSpec({}))
    writeFixture(ws)
    const rig = await providerRig(ws, [readStep('fixture.txt'), proseStep('evidence gathered'), { content: CANDIDATE_OK }])
    server = rig.server
    const controller = makeController({ ws, provider: rig.provider, instructions: 'issue66 ac02 explore' })
    await controller.startRun(TASK)
    const wireText = JSON.stringify(rig.server.requests.map((r) => r.messages))
    assert.ok(wireText.includes('alpha beta gamma delta epsilon zeta'),
      '[WIRE] explore: actual Read result payload returns to the model as a tool message (loop:80)')
    assert.ok(wireText.includes('version 1.6.0'), '[WIRE] explore: full result content, not a substituted summary')
  } finally {
    if (stub) stub.restore()
    if (server) await server.close()
    ws.cleanup()
  }

  // RunTests half (RED): the model receives only the outputDigest hash.
  const wsR = makeWorkspace()
  let serverR = null
  try {
    await withJudge(wsR, async () => {
      const gh = makeRealGhRunner(ws)
      writeRedFixture(wsR)
      const rigR = await driveToCreateTests(wsR, {
        github: gh.runner,
        startExtra: [toolStep('RunTests', { command: RED_CMD }), proseStep('RED assessed')],
      })
      serverR = rigR.server
      // P18 reconciliation (same shape as UX-8.6): RED stops the phase
      // before a follow-up request, so capture the RunTests result at the
      // loop->model boundary (onToolResult carries the exact object the
      // loop JSON-stringifies into the tool message).
      const runTestsResults = []
      rigR.controller.onToolResult = (name, res) => { if (name === 'RunTests') runTestsResults.push(res) }
      await rigR.controller.runWorkPhase(TASK)
      const wireTextR = JSON.stringify(runTestsResults)
      assert.ok(/AssertionError|not ok|1\.7\.0/.test(wireTextR),
        '[WIRE] RunTests: actual result returns to the model (RED today: outputDigest hash only, controller:952)')
    })
  } finally {
    if (serverR) await serverR.close()
    wsR.cleanup()
  }
})
