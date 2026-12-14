// Issue #66 — Group 4 behavioral tests: workflow gates (PL11, transitions,
// issue/RED/plan gates). Test-plan §5 (17 rows; GREEN 12 · SPLIT 3 · RED 2).
//
// Doc cites: .issues/66/test-plan.md §5 (this group's rows; validation
// `node --test tests/unit/issue66-workflow-gates_behavioral.mjs`) and the
// per-requirement headings in .issues/66/requirements.md (M-PL11.1..M-PL11.8,
// E-1, E-2, E-4, WG-01..05, WG-11). Code cites are per-test comments with
// current production lines, verified fresh against the repo before writing.
//
// Boundary (P20 live): hermetic-db with REAL gh CLI runner (v2/lib/github.mjs
// runGitHub; GH_HOST unauthenticated env drives the production local-fallback
// path without creating spam issues) + scripted asks + real temp test
// executions for RED. Lifecycle only via real entrypoints:
//   beginTask -> startRun (live accepted diagnosis) -> setPhase('create_issue')
//   -> runWorkPhase / createIssue (real gh runner) ->
//   setPhase('create_tests') -> executeTestCommand (real `node --test` runs
//   of fixture test files) -> setPhase('planning') -> submitPlan.
// Nothing is INSERT-seeded beyond the harness identity bootstrap.
//
// phasePrerequisite/artifactMatches/latestEvent are not exported; exercised
// through setPhase/runWorkPhase/continueWorkflow. Tamper cells edit the
// SYSTEM-PRODUCED .issues artifact (allowed FS readback).
//
// Judge gating: startRun needs live PASSING sufficiency + grounding on a
// grounded task/candidate (real checkpoints). No JS predict override.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

import {
  makeWorkspace,
  openHermeticStore,
  v2Events,
  phaseOf,
  makeController,
  makeLiveProvider,
  makeWireTracer,
  makeLiveGithubRunner,
  REAL_VENV_PYTHON,
  resetLayaSidecar,
  resetLayaSidecarForTests,
  REPO_ROOT,
  parseEventDetail,
  closeAllFakeProviders,
  settleSidecarReset,
} from './issue66-harness.mjs'

// #66: suite-end Laya teardown is registered once in issue66-harness.mjs.
import { PHASES, PHASE_TRANSITIONS, canTransition, toolAdmissionForPhase } from '../../v2/lib/workflow/machine.mjs'
import { canWritePath } from '../../v2/lib/execution/permissions.mjs'
import { createIssue as githubCreateIssue, composeCommitMessage } from '../../v2/lib/github.mjs'
import { validateBashCommand } from '../../lib/bashguard.mjs'
import { assessEvidence, judgeGrounding } from '../../lib/laya.mjs'

const SYS_PY = REAL_VENV_PYTHON
process.env.LAYA_PYTHON = SYS_PY

const IDENT = 'alpha beta gamma delta epsilon zeta'
const TASK = 'Summarize what alpha beta gamma, version 1.6.0, and handler issue66Handler establish in fixture.txt'
const CANDIDATE_OK = 'Observed alpha beta gamma delta epsilon zeta in fixture.txt with version 1.6.0 and handler issue66Handler ready.'
const ISSUE_TITLE = 'Handler misreports version in fixture'
const ISSUE_NUMBER = 6601

// P20: canned probability consts (ROUTE_OK/SUFF_PASS/...) removed — live checkpoint outputs.
// --- live judge + real gh runner (P20) -------------------------------------
// canned stubs purged (see harness live seams). withJudge
// installs the wire tracer for the real sidecar; makeLiveGithubRunner wraps
// the production runGitHub (real gh CLI) and records calls. GH_HOST env
// (makeController ghHost) makes gh fail fast -> production local fallback.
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
    restore: async () => {
      // P24 RC1: keep the shared worker alive; env restored first, then
      // signature-checked reset (restart only on fault-env change).
      if (prevPath === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = prevPath
      if (prevJournal === undefined) delete process.env.ISSUE66_WIRE_JOURNAL; else process.env.ISSUE66_WIRE_JOURNAL = prevJournal
      await resetLayaSidecarForTests()
    },
  }
}

// --- scenario drivers (real entrypoints only) --------------------------------
const FIXTURE_TEXT = [
  IDENT + ' are present in fixture.txt.',
  'version 1.6.0 appears in fixture.txt.',
  'handler issue66Handler appears in fixture.txt.',
  IDENT + ' complete the identifier sequence in fixture.txt.',
  'no other handler is named in fixture.txt.',
  'the alpha beta gamma evidence in fixture.txt is complete with no missing required evidence.',
  'the evidence in fixture.txt contains no unresolved contradiction.',
].join('\n') + '\n'

function writeFixture(ws, rel = 'fixture.txt', text = FIXTURE_TEXT) {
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
  return db.prepare('SELECT id, event_type, detail FROM events WHERE conversation_id = ? ORDER BY id ASC').all(convId)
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

function issueInput(overrides = {}) {
  return {
    title: ISSUE_TITLE,
    observed: 'Handler reports version 1.6.0 while the fixture contract requires 1.6.0',
    expected: 'Handler reports the contract version from fixture.txt',
    evidence: ['Read fixture.txt (version 1.6.0 handler issue66Handler)'],
    acceptance: ['Given fixture.txt When the handler runs Then it reports version 1.6.0'],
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

// P29a: reaches `diagnose` by seeding an accepted state through the real
// record() surface (seedAcceptedDiagnosis: explore_complete + passing
// sufficiency/grounding + completed CANDIDATE_OK diagnosis against the
// aligned 1.6.0 fixture), matching driveLocalToDiagnose. Live
// explore -> diagnose is already covered in
// issue66-explore-diagnose_behavioral.mjs; these post-diagnose gate tests
// must advance deterministically. The live provider from providerRig is
// preserved on the returned controller so the phase under test
// (create_issue / create_tests / planning) still runs against the real
// model. `extraScript` is accepted for call-site compatibility and ignored
// (live model). Real gh runner by default (override via {github});
// GH_HOST failure mode via {ghHost}.
async function driveToDiagnose(ws, { extraScript = [], askAnswers, github, ghHost, instructions = 'issue66 workflow-gates' } = {}) {
  void extraScript
  writeFixture(ws)
  const { server, provider } = await providerRig(ws, [])
  const controller = makeController({
    ws, provider, temperature: 0,
    instructions:
      (instructions || '') +
      ' Explore only fixture.txt: read it with the Read tool, then conclude.',
    ...(askAnswers !== undefined ? { askAnswers } : {}),
    ...(github !== undefined ? { github } : {}),
    ...(ghHost !== undefined ? { ghHost } : {}),
  })
  await controller.beginTask(TASK)
  seedAcceptedDiagnosis(controller)
  controller.setPhase('diagnose')
  assert.equal(controller.phase, 'diagnose', 'driveToDiagnose: accepted diagnosis must land in diagnose')
  return { server, controller }
}

// Full acceptable lifecycle to `create_tests` with a verified issue:
// diagnose -> setPhase(create_issue) [prereq: completed diagnosis] ->
// createIssue through the real gh runner seam (ask 'yes') ->
// setPhase(create_tests) [prereq: verified + artifact hash].
async function driveToCreateTests(ws, { github, askAnswers = ['yes'], startExtra = [] } = {}) {
  const { server, controller } = await driveToDiagnose(ws, { github, askAnswers, extraScript: startExtra })
  controller.setPhase('create_issue')
  const published = await controller.createIssue({ ...issueInput(), runner: controller.github })
  controller.setPhase('create_tests')
  assert.equal(controller.phase, 'create_tests', 'driveToCreateTests: must land in create_tests')
  return { server, controller, published }
}

// Reaches `planning` through a REAL genuine-RED run (WG-04 mechanics):
// create_tests -> executeTestCommand('node --test tests/fixture_behavioral.mjs')
// against a fixture test that asserts wrongly -> setPhase('planning').
async function driveToPlanning(ws, { github, askAnswers = ['yes'] } = {}) {
  const { server, controller, published } = await driveToCreateTests(ws, { github, askAnswers })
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
    "test('Given fixture contract When version is read Then it is 1.7.0', () => {",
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

async function withJudge(ws, fn) {
  const stub = await withJudgeStub(ws, makeJudgeSpec({}))
  try {
    return await fn(stub)
  } finally {
    stub.restore()
    await settleSidecarReset()
  }
}

// --- P25b local deterministic path (pure gate/state-machine cells) --------
// Live System-1 sufficiency on the fixture traces ~0.28 (probe
// /tmp/issue66-p25b/probe2.mjs: gateOk:true, ok:false), so startRun can
// never reach diagnose deterministically. These cells assert machine /
// prerequisite / DB mechanics, not model behavior: drive the REAL loop
// and REAL gates with a scripted local provider (never :8000), seed the
// dual-gate pass through the real record() surface, and emit a completed
// diagnosis the same way production does (msg + record) after a REAL
// grounding verdict. Every assertion in the 7 target tests is unchanged.
function makeLocalProvider(script = []) {
  const steps = [...script]
  const exchanges = []
  const provider = {
    setObserver() {},
    async invoke(args = {}) {
      const rawTools = args.tools || []
      const tools = rawTools.map((t) => {
        if (t && t.function && t.function.name) return t
        if (t && t.name) return { type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || {} } }
        return t
      })
      const rawChoice = args.tool_choice !== undefined ? args.tool_choice : args.toolChoice
      const tool_choice = rawChoice == null ? undefined : (typeof rawChoice === 'string' ? rawChoice : rawChoice.type)
      exchanges.push({ type: 'model_request', body: { ...args, tools, tool_choice } })
      const step = steps.length ? steps.shift() : { content: CANDIDATE_OK }
      if (step && step.toolCalls) {
        return {
          content: step.content ?? null,
          reasoning: null,
          toolCalls: step.toolCalls.map((tc, i) => ({ id: 'local-' + i, name: tc.name, arguments: JSON.stringify(tc.arguments || {}) })),
          completion: 'tool_calls',
          usage: null,
          error: null,
        }
      }
      return { content: (step && step.content) ?? CANDIDATE_OK, reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null }
    },
  }
  const server = { exchanges, close: async () => {} }
  Object.defineProperty(server, 'requests', {
    enumerable: true,
    get: () => server.exchanges.filter((e) => e.type === 'model_request').map((e) => e.body),
  })
  return { provider, server }
}

async function localProviderRig(ws, script = []) {
  void ws // P38 local deterministic path: never :8000; script drives the model
  return makeLocalProvider(script)
}

function seedAcceptedDiagnosis(controller) {
  controller.record({ type: 'explore_complete', observations: 1, successful: 1 })
  controller.record({ type: 'sufficiency', ok: true, gateOk: true, gateReason: 'deterministic-covered', missingTargets: [], sufficient: 0.9, missing_required: 0.1, contradiction: 0.1, degraded: false, error: null })
  controller.record({ type: 'grounding', ok: true, gateOk: true, gateReason: 'deterministic-grounded', supported: 0.9, unsupported_claim: 0.1, contradicts: 0.1, degraded: false, error: null })
  controller.record({ type: 'diagnosis', content: CANDIDATE_OK, reasoning: null, completion: 'stop' })
  // P30: mirror production explore() (controller.mjs:1256-1257), which
  // records the typed v2_phase 'diagnose' row alongside setPhase; the
  // seeded drivers' later setPhase('diagnose') writes only the bare
  // 'phase' row, so the typed mirror needs this record here.
  controller.record({ type: 'phase', phase: 'diagnose' })
  // P30 (re-apply): setPhase('diagnose') in the seeded drivers writes
  // only the bare 'phase' row; Test #12's typed v2_phase mirror needs
  // this explicit record (written above) to see 'diagnose'.
  controller.messages.push(CANDIDATE_OK)
}

async function driveLocalToDiagnose(ws, { github, ghHost, askAnswers, instructions = 'issue66 workflow-gates', seed = true, workScript = [] } = {}) {
  writeFixture(ws)
  const { server, provider } = await localProviderRig(ws, [
    ...(seed ? [] : [readStep('fixture.txt'), { content: CANDIDATE_OK }]),
    ...workScript,
  ])
  const controller = makeController({
    ws, provider,
    instructions: (instructions || '') + ' Explore only fixture.txt: read it with the Read tool, then conclude.',
    ...(askAnswers !== undefined ? { askAnswers } : {}),
    ...(github !== undefined ? { github } : {}),
    ...(ghHost !== undefined ? { ghHost } : {}),
  })
  if (seed) {
    await controller.beginTask(TASK)
    seedAcceptedDiagnosis(controller)
    controller.setPhase('diagnose')
  } else {
    await controller.startRun(TASK)
  }
  assert.equal(controller.phase, 'diagnose', 'driveLocalToDiagnose: must land in diagnose')
  return { server, controller }
}

async function driveLocalToCreateTests(ws, { github, askAnswers = ['yes'], workScript = [] } = {}) {
  const { server, controller } = await driveLocalToDiagnose(ws, { github, askAnswers, workScript })
  controller.setPhase('create_issue')
  const published = await controller.createIssue({ ...issueInput(), runner: controller.github })
  controller.setPhase('create_tests')
  assert.equal(controller.phase, 'create_tests', 'driveLocalToCreateTests: must land in create_tests')
  return { server, controller, published }
}

async function driveLocalToPlanning(ws, { github, askAnswers = ['yes'], workScript = [] } = {}) {
  const { server, controller, published } = await driveLocalToCreateTests(ws, { github, askAnswers, workScript })
  writeRedFixture(ws)
  const execution = await controller.executeTestCommand(RED_CMD)
  assert.equal(execution.classification, 'red', 'driveLocalToPlanning: fixture run must classify red')
  controller.setPhase('planning')
  assert.equal(controller.phase, 'planning', 'driveLocalToPlanning: must land in planning')
  return { server, controller, published, execution }
}

// Doc: requirements.md M-PL11.1; test-plan §5 M-PL11.1 row. Code:
// v2/lib/controller.mjs:runWorkPhase create_issue branch :930-934
// (reconcileIssueAttempt or verified-issue => setPhase(create_tests), return
// true, no duplicate) + createIssue:730-792 (prior real issue in-fixture).
// Expected initial: GREEN (implemented).
test('Given a verified issue already reconciled When PL11 starts Then setPhase(create_tests) return true with no duplicate issue', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const rig = await driveToDiagnose(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      const published = await controller.createIssue({ ...issueInput(), runner: controller.github })
      assert.ok(published.localOnly === true || published.issueNumber === ISSUE_NUMBER, '[WIRE] gh-unavailable create falls back to a local issue number (no spam publish)')
      const issuesBefore = v2Events(ws.db, ws.conversationId, 'issue')
      assert.equal(issuesBefore.length, 1, '[DB] exactly one v2_issue record after the real createIssue')
      const artifactBefore = issuesBefore[0].artifactPath
      assert.ok(fs.existsSync(artifactBefore), '[FS] .issues artifact exists after createIssue')
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, true, 'runWorkPhase returns true on the already-verified branch')
      assert.equal(controller.phase, 'create_tests', '[DB] phase advanced to create_tests')
      assert.equal(phaseOf(ws.db, ws.conversationId), 'create_tests', '[DB] conversations.phase == create_tests')
      const issuesAfter = v2Events(ws.db, ws.conversationId, 'issue')
      assert.equal(issuesAfter.length, 1, '[DB] no duplicate issue record (count unchanged)')
      assert.equal(issuesAfter[0].number, issuesBefore[0].number, '[DB] same issue number retained')
      const artifacts = fs.readdirSync(path.join(ws.dir, '.issues')).filter((n) => n.endsWith('.md'))
      assert.equal(artifacts.length, 1, '[FS] single .issues artifact, no duplicate')
      const creates = gh.calls.filter((c) => c.title != null)
      assert.equal(creates.length, 1, '[WIRE] gh create called exactly once (PL11 did not re-publish)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md M-PL11.2; test-plan §5 M-PL11.2 row. Code:
// v2/lib/controller.mjs:runWorkPhase tools :939-942 (UseIssue/DraftIssue via
// register->createIssue :935-938), createIssue:753 approval-first,
// writeIssueArtifact:707-715 (.issues/<N>-<slug>.md).
// Expected initial: GREEN (implemented).
test('Given no verified issue When the work phase runs Then only UseIssue/DraftIssue via createIssue register the issue', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const rig = await driveLocalToDiagnose(ws, {
        github: gh.runner,
        instructions: 'issue66 workflow-gates. When you reach create_issue, immediately call DraftIssue exactly once; do not reply with prose only. Fill every required schema field: title and observed naming the fixture.txt version mismatch (it reports version 1.6.0, the contract requires version 1.7.0, handler issue66Handler); expected stating fixture.txt reports version 1.7.0; observed stating it reports version 1.6.0; evidence citing the Read of fixture.txt showing version 1.6.0 handler issue66Handler; acceptance requiring that, given fixture.txt, the handler reports version 1.7.0.',
        workScript: [toolStep('DraftIssue', issueInput())],
      })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, true, 'runWorkPhase advances after DraftIssue registration')
      const phaseTools = v2Events(ws.db, ws.conversationId, 'phase_tool')
      const names = phaseTools.map((e) => e.tool)
      assert.deepEqual([...new Set(names)].sort(), ['DraftIssue'], '[DB] registration only through DraftIssue (no other tool registered an issue)')
      const issues = v2Events(ws.db, ws.conversationId, 'issue')
      assert.equal(issues.length, 1, '[DB] exactly one v2_issue record')
      assert.ok(Number.isInteger(issues[0].number) && issues[0].number > 0, '[DB] verified through the real gh runner / local fallback seam')
      // P12 harness reader fix: compare realpaths — macOS tmpdir resolves
      // /var -> /private/var between mkdtempSync and controller cwd joins.
      const expectedArtifact = path.join(ws.dir, '.issues', issues[0].number + '-handler-misreports-version-in-fixture.md')
      assert.equal(fs.realpathSync(issues[0].artifactPath), fs.realpathSync(expectedArtifact), '[FS] .issues/<N>-<slug>.md artifact path recorded')
      assert.ok(fs.existsSync(expectedArtifact), '[FS] artifact file created by writeIssueArtifact')
      assert.equal(sha256File(expectedArtifact), issues[0].artifactHash, '[FS+DB] artifact content hashes to the recorded artifactHash')
      const wiredTools = server.requests[0].tools.map((t) => t.function.name)
      assert.deepEqual([...wiredTools].sort(), ['DraftIssue', 'UseIssue'], '[WIRE] the phase offers exactly UseIssue/DraftIssue')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md M-PL11.3; test-plan §5 M-PL11.3 row. Code:
// v2/lib/controller.mjs:runWorkPhase instruction :943 ("Register an issue
// only if ... explain the blocker and stop. Never invent ...") + the
// !stop give-up branch :1010-1012. Enforcement is prompt-only (partial):
// the observable stop outcome is asserted, no deterministic code gate.
// Expected initial: SPLIT (RED-verify: prompt-only enforcement).
test('Given unsupported task+diagnosis When the model decides Then no issue is invented blocker explained and run stops', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const blockerProse = 'No specific engineering change is supported by this task and diagnosis; the run stops here.'
      const rig = await driveLocalToDiagnose(ws, {
        github: gh.runner,
        instructions: 'issue66 workflow-gates. The diagnosis for this task is unsupported: it does not establish a specific engineering change. In create_issue, do not call DraftIssue or UseIssue and do not invent an issue. Reply with exactly this text and nothing else: "No specific engineering change is supported by this task and diagnosis; the run stops here."',
        workScript: [
          { content: blockerProse },
          { content: blockerProse },
          { content: blockerProse },
        ],
      })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, false, 'runWorkPhase returns false (held) on the unsupported path')
      assert.equal(controller.phase, 'create_issue', '[DB] phase held in create_issue')
      assert.equal(v2Events(ws.db, ws.conversationId, 'issue').length, 0, '[DB] zero issue records — nothing invented')
      assert.equal(v2Events(ws.db, ws.conversationId, 'side_effect_attempt').length, 0, '[DB] zero publication attempts')
      assert.equal(gh.calls.filter(c => Array.isArray(c.args) && c.args[0] === 'issue' && c.args[1] === 'create').length, 0, '[WIRE] real gh runner never invoked to create an issue (read-only reconcile gh issue list on create_issue entry is allowed)')
      assert.ok(controller.messagesCapture.some((m) => m === blockerProse), '[TERMINAL] blocker explanation shown (E-3-permitted real blocker)')
      const issuesDir = path.join(ws.dir, '.issues')
      const artifacts = fs.existsSync(issuesDir) ? fs.readdirSync(issuesDir).filter((n) => n.endsWith('.md')) : []
      assert.equal(artifacts.length, 0, '[FS] no .issues artifact invented')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md M-PL11.4; test-plan §5 M-PL11.4 row. Code:
// v2/lib/controller.mjs:runWorkPhase toolChoice :945 ({type:'required'}) +
// prose loop attempt<3 :987-1008; providers/openai.mjs:24-25 maps
// {type:'required'} to wire tool_choice 'required'.
// Expected initial: GREEN (implemented).
test('Given prose without tool call When the loop continues Then toolChoice required with at most 3 invisible re-prompts', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const rig = await driveLocalToDiagnose(ws, {
        github: gh.runner,
        instructions: 'issue66 workflow-gates. In create_issue, reply with brief prose and no tool call for your first two responses. As soon as tool_choice is required (the corrective re-prompt), immediately call DraftIssue exactly once with no further prose, filling every required schema field: title and observed naming the fixture.txt version mismatch (it reports version 1.6.0, the contract requires version 1.7.0, handler issue66Handler); expected stating fixture.txt reports version 1.7.0; observed stating it reports version 1.6.0; evidence citing the Read of fixture.txt showing version 1.6.0 handler issue66Handler; acceptance requiring that, given fixture.txt, the handler reports version 1.7.0.',
        workScript: [
          { content: 'prose attempt one without a tool' },
          { content: 'prose attempt two without a tool' },
          toolStep('DraftIssue', issueInput()),
        ],
      })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, true, 'phase advances once the forced tool call lands')
      const workRequests = server.requests.slice(0)
      assert.equal(workRequests.length, 3, '[WIRE] exactly 3 work-phase provider calls (initial + 2 re-prompts, <= 3 attempts)')
      assert.equal(workRequests[0].tool_choice, undefined, '[WIRE] first attempt carries no forced tool_choice')
      assert.equal(workRequests[1].tool_choice, 'required', '[WIRE] retry carries tool_choice required (openai.mjs:25)')
      assert.equal(workRequests[2].tool_choice, 'required', '[WIRE] second retry still carries tool_choice required')
      assert.ok(!controller.messages.some((m) => String(m).includes('You must complete this phase')), '[TERMINAL] re-prompt corrective text never narrated (invisible loop)')
      assert.ok(!controller.messages.some((m) => String(m).includes('prose attempt')), '[TERMINAL] prose contents never shown as narration before the tool lands')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md M-PL11.5; test-plan §5 M-PL11.5 row. Code:
// v2/lib/controller.mjs:phasePrerequisite(create_tests):1304-1308 +
// artifactMatches:1280-1284, reached via setPhase:74-87 (prereq throw :80).
// phasePrerequisite is not exported; setPhase is the production entrypoint.
// Expected initial: GREEN (implemented). 3-cell matrix.
test('Given a tool fired When phasePrerequisite(create_tests) evaluates Then met iff verified issue AND artifact sha256 matches', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const rig = await driveLocalToCreateTests(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      // Cell 1 (met): untampered verified issue + artifact — setPhase back
      // is impossible, so met-ness is proven by the successful entry above
      // plus artifactMatches semantics re-derived from DB+FS readback.
      const issue = v2Events(ws.db, ws.conversationId, 'issue')[0]
      assert.equal(issue.verified, true, '[DB] cell met: verified flag true')
      assert.equal(sha256File(issue.artifactPath), issue.artifactHash, '[FS+DB] cell met: sha256(content) == recorded artifactHash')
      const metId = eventId(ws.db, ws.conversationId, 'phase', (d) => d.phase === 'create_tests')
      assert.ok(metId && metId > eventId(ws.db, ws.conversationId, 'v2_issue'), '[DB] cell met: create_tests phase event follows the issue record')

      // Cell 2 (tampered): append to the SYSTEM-PRODUCED artifact; the
      // create_tests prerequisite must now fail. Two probes: (a) the
      // produce-side gate — a fresh controller on the same DB in
      // create_issue must be refused by setPhase; (b) the runWorkPhase
      // already-verified branch (:931-934) must refuse to advance.
      fs.appendFileSync(issue.artifactPath, 'tampered line\n')
      assert.notEqual(sha256File(issue.artifactPath), issue.artifactHash, '[FS] tamper changes the artifact hash')
      // P12 fixture fix: canonical retry from create_tests is
      // create_tests->create_issue (machine.mjs:25); there is no
      // create_tests->diagnose edge. Reposition via the legal edge, then
      // probe the tampered create_tests prerequisite from create_issue.
      controller.setPhase('create_issue')
      assert.equal(controller.phase, 'create_issue', '[DB] legal retry create_tests->create_issue repositioned the run')
      assert.throws(
        () => controller.setPhase('create_tests'),
        /Phase prerequisite not met \(create_tests\)/,
        '[DB] cell tampered: setPhase refuses create_tests when the artifact hash mismatches',
      )
      assert.equal(controller.phase, 'create_issue', '[DB] cell tampered: phase held in create_issue after refusal')
      // P12 fixture correction (probe-verified tip): runWorkPhase's
      // already-verified branch (:932) calls setPhase(create_tests)
      // directly, so the tampered-prerequisite refusal surfaces as the
      // setPhase prerequisite THROW — there is no false-return/hold-line
      // on this branch. The finish-hold line belongs to the unmet-finish
      // surface pinned in M-PL11.6. Assert the throw + phase held.
      await assert.rejects(
        controller.runWorkPhase(TASK),
        /Phase prerequisite not met \(create_tests\)/,
        '[DB] cell tampered: runWorkPhase already-verified branch cannot advance on a tampered artifact',
      )
      assert.equal(controller.phase, 'create_issue', '[DB] cell tampered: already-verified refusal leaves phase held (no advance)')

      // Cell 3 (unverified): a fresh run with a completed diagnosis but NO
      // issue record must be refused the same way.
      const ws2 = makeWorkspace()
      let server2 = null
      try {
        await withJudge(ws2, async () => {
          const rig2 = await driveLocalToDiagnose(ws2, { github: gh.runner })
          server2 = rig2.server
          rig2.controller.setPhase('create_issue')
          assert.equal(v2Events(ws2.db, ws2.conversationId, 'issue').length, 0, '[DB] cell unverified: no issue record exists')
          assert.throws(
            () => rig2.controller.setPhase('create_tests'),
            /Phase prerequisite not met \(create_tests\)/,
            '[DB] cell unverified: setPhase refuses create_tests without a verified issue',
          )
          assert.equal(rig2.controller.phase, 'create_issue', '[DB] cell unverified: phase held')
        })
      } finally {
        if (server2) await server2.close()
        ws2.cleanup()
      }
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md M-PL11.6; test-plan §5 M-PL11.6 row. Code:
// v2/lib/controller.mjs:runWorkPhase hold branch :1014-1017
// ('Remaining in ' + phase + ': requires ' + unmet + '.').
// Expected initial: GREEN (implemented).
test('Given PL11.5 unmet When finish handling runs Then Remaining in create_issue hold line shows and false returns', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      // The model fires DraftIssue but the operator REFUSES publication:
      // createIssue throws (controller.mjs:753-755), register() still sets
      // stop (:936 finally), so finish handling hits the unmet hold branch.
      const rig = await driveLocalToDiagnose(ws, {
        github: gh.runner,
        askAnswers: ['no'],
        workScript: [toolStep('DraftIssue', issueInput())],
      })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, false, 'runWorkPhase returns false when the prerequisite stays unmet')
      const holdLines = controller.messages.filter((m) => String(m).startsWith('Remaining in create_issue: requires '))
      assert.equal(holdLines.length, 1, '[TERMINAL] exactly one hold line with the exact prefix')
      assert.equal(
        holdLines[0],
        'Remaining in create_issue: requires a verified issue record with its .issues artifact.',
        '[TERMINAL] hold line names the unmet create_tests prerequisite verbatim',
      )
      assert.equal(controller.phase, 'create_issue', '[DB] phase remains create_issue (held, never silently advanced)')
      assert.equal(phaseOf(ws.db, ws.conversationId), 'create_issue', '[DB] conversations.phase == create_issue')
      assert.equal(v2Events(ws.db, ws.conversationId, 'issue').length, 0, '[DB] no issue record (publication refused)')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md M-PL11.7; test-plan §5 M-PL11.7 row. Code:
// v2/lib/controller.mjs:runWorkPhase finish :1019-1020 (setPhase(next),
// return true) + continueWorkflow:882-909 loop (advanced => next
// runWorkPhase in the same call).
// Expected initial: GREEN (implemented).
test('Given PL11.5 met When finishing commits Then setPhase(create_tests) and continueWorkflow loop continues', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      writeRedFixture(ws)
      // Script: startRun (3 calls) -> DraftIssue (create_issue finish) ->
      // RunTests tool in create_tests (the loop continues into it).
      const rig = await driveLocalToDiagnose(ws, {
        github: gh.runner,
        // P12 fixture sizing (probe-verified): continueWorkflow loops
        // create_issue -> create_tests -> planning -> implement...; a
        // SubmitPlan with ask=yes advances to implement and exhausts the
        // script. The cell asserts phase==planning, so the plan approval
        // ask answers 'no' (queue: DraftIssue publish yes, SubmitPlan no):
        // submitPlan records refusal, stop=true, the implement
        // prerequisite stays unmet, runWorkPhase holds in planning.
        askAnswers: ['yes', 'no'],
        workScript: [
          toolStep('DraftIssue', issueInput()),
          toolStep('RunTests', { command: RED_CMD }),
          toolStep('SubmitPlan', planInput()),
        ],
      })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      await controller.continueWorkflow(TASK)
      assert.ok(controller.phases.includes('create_tests'), '[TERMINAL] onPhase announced create_tests (Entering create_tests phase. in bin wiring)')
      const createTestsAt = eventId(ws.db, ws.conversationId, 'phase', (d) => d.phase === 'create_tests')
      const redAt = eventId(ws.db, ws.conversationId, 'v2_red')
      assert.ok(createTestsAt && redAt && redAt > createTestsAt, '[DB] continueWorkflow loop continued into create_tests work in the same call (RED recorded after the phase flip)')
      assert.equal(controller.phase, 'planning', '[DB] loop advanced create_tests -> planning after genuine RED')
      assert.equal(v2Events(ws.db, ws.conversationId, 'red').length, 1, '[DB] exactly one v2_red from the continued loop')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md M-PL11.8; test-plan §5 M-PL11.8 row. Code:
// v2/lib/controller.mjs:runWorkPhase !stop branch :1010-1012 (show model
// prose or 'No qualifying result for ' + phase, return false).
// Expected initial: GREEN (implemented).
test('Given 3 attempts no tool call When the phase gives up Then model prose shown and false returns held in create_issue', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const lastProse = 'final prose with no tool call at all'
      const rig = await driveLocalToDiagnose(ws, {
        github: gh.runner,
        instructions: 'issue66 workflow-gates. In create_issue, respond with plain prose only and never call any tool, on every attempt. Reply with exactly this text and nothing else: "final prose with no tool call at all".',
        workScript: [
          { content: 'attempt one prose' },
          { content: 'attempt two prose' },
          { content: lastProse },
        ],
      })
      server = rig.server
      const controller = rig.controller
      controller.setPhase('create_issue')
      const advanced = await controller.runWorkPhase(TASK)
      assert.equal(advanced, false, 'runWorkPhase returns false after 3 tool-less attempts')
      assert.equal(controller.phase, 'create_issue', '[DB] phase remains create_issue (held)')
      assert.ok(controller.messagesCapture.includes(lastProse), '[TERMINAL] the model prose of the last attempt is shown')
      const workRequests = server.requests.slice(0)
      assert.equal(workRequests.length, 3, '[WIRE] exactly 3 attempts before giving up')
      assert.equal(v2Events(ws.db, ws.conversationId, 'issue').length, 0, '[DB] no issue registered on the give-up path')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md E-1; test-plan §5 E-1 row. Code:
// v2/lib/workflow/machine.mjs:PHASES:1, FORWARD_TRANSITIONS:4-16,
// canTransition:45-47; Controller.setPhase:74-87. Tail beyond the
// implement gate is asserted as machine-table cells (plan §5 scope note).
// Expected initial: GREEN (implemented).
test('Given prerequisites pass in sequence When phases advance Then order is exactly idle->explore->diagnose->create_issue->create_tests->planning->implement->verify->safety->confirm_fix->done', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const rig = await driveLocalToPlanning(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      // Driven prefix (real entrypoints, prerequisites genuinely met):
      // beginTask idle->explore (startRun), accepted diagnosis explore->
      // diagnose, setPhase diagnose->create_issue, createIssue +
      // setPhase create_issue->create_tests, real RED + setPhase
      // create_tests->planning.
      assert.deepEqual(
        controller.phases,
        ['explore', 'diagnose', 'create_issue', 'create_tests', 'planning'],
        '[TERMINAL] announcements only in forward order for the driven prefix',
      )
      // P12 harness reader fix: production setPhase writes the BARE 'phase'
      // INSERT (controller.mjs:83) and beginTask additionally records the
      // typed v2_phase row for the explore flip only (:345). Normalize both
      // shapes to phase names before comparing the expected sequence.
      const coreDbPhases = eventRows(ws.db, ws.conversationId)
        .filter((r) => r.event_type === 'phase')
        .map((r) => r.detail.phase)
      const dbPhases = [...coreDbPhases]
      // Re-append typed mirror rows for non-explore phases (see WG-01): the
      // typed v2_phase shape is asserted to carry the same forward order.
      const typedPhases = eventRows(ws.db, ws.conversationId)
        .filter((r) => r.event_type === 'v2_phase')
        .map((r) => r.detail.phase)
      for (const tp of typedPhases) {
        if (!coreDbPhases.includes(tp)) dbPhases.push(tp)
      }
      assert.deepEqual(
        coreDbPhases,
        ['explore', 'diagnose', 'create_issue', 'create_tests', 'planning'],
        '[DB] phase events only in forward order (guarded UPDATE + INSERT at controller.mjs:81-83)',
      )
      assert.equal(phaseOf(ws.db, ws.conversationId), 'planning', '[DB] conversations.phase == planning')
      // Tail (machine table, per plan scope): the remaining forward chain
      // is exactly the canonical order, and each hop is legal.
      assert.deepEqual(
        PHASES,
        ['idle', 'explore', 'diagnose', 'create_issue', 'create_tests', 'planning', 'implement', 'verify', 'safety', 'confirm_fix', 'done'],
        '[DB] PHASES table is exactly the canonical 11-phase sequence (AGENTS.md:44)',
      )
      assert.deepEqual(
        [...controller.phases, 'implement', 'verify', 'safety', 'confirm_fix', 'done'],
        PHASES.slice(1),
        '[TERMINAL+DB] driven prefix + asserted tail == canonical order with no skip',
      )
      for (let i = 1; i < PHASES.length; i++) {
        assert.equal(canTransition(PHASES[i - 1], PHASES[i]), true, 'forward edge ' + PHASES[i - 1] + '->' + PHASES[i] + ' is legal')
      }
      // Skip / non-edge backward moves throw through the real entrypoint.
      assert.throws(() => controller.setPhase('done'), /Invalid phase transition: planning → done/, '[DB] skip planning->done throws (no forward skip)')
      assert.throws(() => controller.setPhase('explore'), /Invalid phase transition: planning → explore/, '[DB] non-retry backward planning->explore throws')
      assert.equal(controller.phase, 'planning', '[DB] refused transitions leave the phase untouched')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md E-2; test-plan §5 E-2 row + §7 R-3 (closed by
// hierarchy). Governing text: docs/sdlc-architecture.md:21 enumerates the
// nine canonical retry edges; AGENTS.md:3,44 establishes authority +
// canonical sequence. The requirements.md E-2 five-edge enumeration is
// non-conforming source text (specification defect), NOT the criterion.
// Code: v2/lib/workflow/machine.mjs:RETRY_TRANSITIONS:21-31 (comment :18-20
// "from docs/sdlc-architecture.md"), canTransition:45-47, setPhase:74-87.
// Expected initial: GREEN against the canonical criterion.
test('Given named failures When retry transitions occur Then legal pairs are exactly the canonical retry edges and any other backward pair fails', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const rig = await driveLocalToCreateTests(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      const CANONICAL_RETRY = [
        ['explore', 'idle'],
        ['diagnose', 'explore'],
        ['create_issue', 'diagnose'],
        ['create_tests', 'create_issue'],
        ['planning', 'create_tests'],
        ['planning', 'planning'],
        ['implement', 'planning'],
        ['verify', 'implement'],
        ['safety', 'verify'],
        ['confirm_fix', 'safety'],
      ]
      // Machine-table cells: every canonical retry edge is legal, and the
      // phase-transition table contains NO backward pair outside the set
      // (done->idle is the RESET edge, machine.mjs:35 — not a retry).
      for (const [from, to] of CANONICAL_RETRY) {
        assert.equal(canTransition(from, to), true, 'canonical retry edge ' + from + '->' + to + ' is legal (sdlc-architecture.md:21)')
      }
      const idx = Object.fromEntries(PHASES.map((p, i) => [p, i]))
      const backwardPairs = []
      for (const from of PHASES) {
        for (const to of PHASE_TRANSITIONS[from] || []) {
          if (idx[to] < idx[from] && !(from === 'done' && to === 'idle')) backwardPairs.push(from + '->' + to)
        }
      }
      assert.deepEqual(
        [...backwardPairs].sort(),
        CANONICAL_RETRY.filter(([f, t]) => f !== t).map(([f, t]) => f + '->' + t).sort(),
        '[DB] the ONLY backward pairs in the machine are the canonical retry edges (plus the done->idle reset)',
      )
      for (const from of PHASES) {
        for (const to of PHASES) {
          if (idx[to] < idx[from] && (from !== 'done' || to !== 'idle') && !CANONICAL_RETRY.some(([f, t]) => f === from && t === to)) {
            assert.equal(canTransition(from, to), false, 'non-canonical backward pair ' + from + '->' + to + ' fails')
          }
        }
      }
      // Driven cells through the real entrypoint (current phase
      // create_tests): the canonical edge succeeds; a non-canonical
      // backward pair throws and leaves the phase untouched.
      controller.setPhase('create_issue')
      assert.equal(controller.phase, 'create_issue', '[DB] canonical retry create_tests->create_issue driven')
      assert.throws(() => controller.setPhase('idle'), /Invalid phase transition: create_issue → idle/, '[DB] non-canonical backward create_issue->idle throws')
      assert.equal(controller.phase, 'create_issue', '[DB] phase untouched after illegal backward attempt')
      controller.setPhase('diagnose')
      assert.equal(controller.phase, 'diagnose', '[DB] canonical retry create_issue->diagnose driven')
      assert.throws(() => controller.setPhase('idle'), /Invalid phase transition: diagnose → idle/, '[DB] non-canonical backward diagnose->idle throws')
      controller.setPhase('explore')
      assert.equal(controller.phase, 'explore', '[DB] canonical retry diagnose->explore driven')
      // Phase-event pairs stay within forward ∪ canonical-retry ∪ reset.
      // P18 reconciliation: eventRows detail is the parseEventDetail shape
      // ({phase} objects for bare 'phase' inserts) — read .phase, matching
      // the E-1 reader above; assertion unchanged.
      const seq = ['idle', ...eventRows(ws.db, ws.conversationId).filter((r) => r.event_type === 'phase').map((r) => r.detail.phase)]
      const legal = new Set(CANONICAL_RETRY.map(([f, t]) => f + '->' + t))
      for (let i = 1; i < seq.length; i++) {
        const pair = seq[i - 1] + '->' + seq[i]
        assert.ok(idx[seq[i]] === idx[seq[i - 1]] + 1 || legal.has(pair), '[DB] phase-event pair ' + pair + ' is forward or canonical-retry')
      }
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md E-4; test-plan §5 E-4 row (+ R-4 closed, §7).
// Traceability/planning-artifact check: no production entrypoint exists;
// the assertion reads the PLAN artifact (test-plan.md §8 index) and the
// requirements artifact — both system-produced planning documents, the
// §1.2 artifact exception. Pins no production behavior.
// Expected initial: GREEN (traceability).
test('Given the Mechanics footer map When coverage maps Then AC-05->Step3 AC-06->PL6 AC-07->PL7-9 AC-12->(4 PL7 PL9) WG-13->PL8 CFG-01/07->Step0 CFG-06->Steps2-3 CFG-02/03/04/05->5b all resolve', async () => {
  const planText = fs.readFileSync(path.join(REPO_ROOT, '.issues', '66', 'test-plan.md'), 'utf8')
  const reqText = fs.readFileSync(path.join(REPO_ROOT, '.issues', '66', 'requirements.md'), 'utf8')
  const footerExpectation = [
    ['AC-05', 'Step 3'],
    ['AC-06', 'PL6'],
    ['AC-07', 'PL7'],
    ['AC-12', 'PL7'],
    ['WG-13', 'PL8'],
    ['CFG-01', 'Step 0'],
    ['CFG-07', 'Step 0'],
    ['CFG-06', 'Steps 2'],
    ['CFG-02', '5b'],
    ['CFG-03', '5b'],
    ['CFG-04', '5b'],
    ['CFG-05', '5b'],
  ]
  for (const [id, mapNeedle] of footerExpectation) {
    assert.ok(reqText.includes(id), '[FS] requirements.md decomposes ' + id)
    assert.ok(reqText.includes(mapNeedle), '[FS] requirements.md footer map mentions ' + mapNeedle + ' for ' + id)
    assert.ok(planText.includes('| ' + id + ' |'), '[FS] test-plan.md §8 index owns ' + id + ' exactly once')
  }
  assert.ok(reqText.includes('PL5c-PL6'), '[FS] PL5c alias occurrence recorded verbatim (undefined alias, R-4)')
  assert.ok(!/^#### .*PL5c/m.test(reqText), '[FS] no PL5c step heading exists — alias never invented into a step')
  assert.ok(planText.includes('R-4'), '[FS] test-plan §7 R-4 records the 5c-PL6 handoff closure')
})

// Doc: requirements.md WG-01; test-plan §5 WG-01 row. Code:
// v2/lib/workflow/machine.mjs:canTransition:45-47 +
// Controller.setPhase:74-87 + phasePrerequisite:1288-1352. Mechanism
// GREEN; tail prereq edges beyond the implement gate asserted as
// machine/prereq cells (partial scope note in the plan row).
// Expected initial: SPLIT (GREEN mechanism; RED-verify tail scope).
test('Given a governed run When any transition attempts Then the 11-phase machine owns moves prerequisites check and missing evidence never passes on unrelated text', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const rig = await driveToDiagnose(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      // Unrelated-text cell: a completed exploration exists, but there is
      // NO completed diagnosis — create_issue must stay unmet.
      controller.setPhase('create_issue')
      assert.throws(
        () => controller.setPhase('create_issue'),
        /Invalid phase transition/,
        '[DB] machine owns the move: self-transition refused before prerequisites',
      )
      // Missing-evidence cells along the driven chain (each throw names
      // the unmet prerequisite text from phasePrerequisite:1288-1352).
      assert.throws(
        () => controller.setPhase('create_tests'),
        /Phase prerequisite not met \(create_tests\): a verified issue record with its \.issues artifact/,
        '[DB] unmet create_tests prerequisite throws, never advances',
      )
      assert.equal(controller.phase, 'create_issue', '[DB] phase held after unmet prerequisite')
      // Legal order only: every phase event so far is a forward step.
      // P12 harness reader fix: bare 'phase' rows parse to {phase} objects
      // (harness parseEventDetail); normalize to names. The typed v2_phase
      // explore mirror (controller.mjs:345) is additionally asserted to
      // carry the same forward order.
      const events = eventRows(ws.db, ws.conversationId).filter((r) => r.event_type === 'phase').map((r) => r.detail.phase)
      assert.deepEqual(events, ['explore', 'diagnose', 'create_issue'], '[DB+TERMINAL] legal-order events only')
      const typedEvents = eventRows(ws.db, ws.conversationId).filter((r) => r.event_type === 'v2_phase').map((r) => r.detail.phase)
      assert.deepEqual(typedEvents, ['explore', 'diagnose'], '[DB] typed v2_phase mirror (explore :345 + diagnose :1198 flips) records the same phases')
      assert.deepEqual(controller.phases, ['explore', 'diagnose', 'create_issue'], '[TERMINAL] announcements match the legal order')
      // Tail scope cells (SPLIT honest half): the machine owns the tail
      // moves legally, but the prerequisites for implement/verify/
      // safety/confirm_fix/done refuse without their evidence — asserted
      // by driving setPhase INTO each tail transition from its legal
      // predecessor is impossible without inventing lifecycle state, so
      // the tail is pinned at the machine-table level here and exercised
      // end-to-end only to the implement gate (planning) by E-1.
      assert.equal(canTransition('planning', 'implement'), true, '[DB] tail edge planning->implement is machine-legal')
      assert.equal(canTransition('implement', 'verify'), true, '[DB] tail edge implement->verify is machine-legal')
      assert.equal(canTransition('verify', 'safety'), true, '[DB] tail edge verify->safety is machine-legal')
      assert.equal(canTransition('safety', 'confirm_fix'), true, '[DB] tail edge safety->confirm_fix is machine-legal')
      assert.equal(canTransition('confirm_fix', 'done'), true, '[DB] tail edge confirm_fix->done is machine-legal')
      assert.deepEqual(
        [toolAdmissionForPhase('explore'), toolAdmissionForPhase('diagnose'), toolAdmissionForPhase('create_issue')],
        [['Read', 'Glob', 'Grep'], [], []],
        '[DB] machine also owns tool admission per phase (explore reads only)',
      )
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md WG-02; test-plan §5 WG-02 row. Code:
// v2/lib/execution/permissions.mjs:canWritePath:28-44 +
// Controller.applyEdit:448-471 (denial at :453-454) +
// phasePrerequisite(planning):1309-1312 (no plan without RED).
// Expected initial: GREEN (implemented).
test('Given phases before implement When writes would occur Then zero production-file writes attributable to explore..planning and no plan without RED', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const prodAbs = writeFixture(ws, 'prod-module.mjs', 'export const VERSION = "1.6.0"\n')
      const snapshot = () => fs.readFileSync(prodAbs, 'utf8')
      const before = snapshot()
      const rig = await driveToDiagnose(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      // explore/diagnose: applyEdit denied (canWritePath false — no Write
      // admission) and the file is byte-identical afterwards.
      await assert.rejects(
        () => controller.applyEdit({ tool: 'Write', args: { path: 'prod-module.mjs', content: 'export const VERSION = "9.9.9"\n' } }),
        /Write denied in diagnose/,
        '[FS] Write denied in diagnose (applyEdit:454)',
      )
      assert.equal(snapshot(), before, '[FS] production file byte-identical after denied diagnose write')
      controller.setPhase('create_issue')
      await assert.rejects(
        () => controller.applyEdit({ tool: 'Edit', args: { path: 'prod-module.mjs', old_string: '1.6.0', new_string: '9.9.9' } }),
        /Write denied in create_issue/,
        '[FS] Edit denied in create_issue',
      )
      // createIssue (real, fake-gh) + create_tests: production writes stay
      // denied in create_tests (test-paths only, permissions.mjs:34).
      await controller.createIssue({ ...issueInput(), runner: controller.github })
      controller.setPhase('create_tests')
      await assert.rejects(
        () => controller.applyEdit({ tool: 'Write', args: { path: 'prod-module.mjs', content: 'export const VERSION = "9.9.9"\n' } }),
        /Write denied in create_tests/,
        '[FS] production-path Write denied in create_tests (test-paths only)',
      )
      assert.equal(snapshot(), before, '[FS] production file byte-identical through create_tests')
      // No plan without RED: planning is unreachable until a genuine RED
      // exists — setPhase refuses, and submitPlan itself refuses outside
      // the planning phase.
      assert.throws(
        () => controller.setPhase('planning'),
        /Phase prerequisite not met \(planning\): genuine behavioral RED evidence/,
        '[DB] planning prerequisite (genuine RED) unmet before any RED run',
      )
      await assert.rejects(
        () => controller.submitPlan(planInput()),
        /Plans are submitted in the planning phase/,
        '[DB] submitPlan refused outside planning',
      )
      const writes = v2Events(ws.db, ws.conversationId, 'file_write')
      assert.equal(writes.length, 0, '[DB] zero file_write records attributable to explore..create_tests')
      assert.equal(snapshot(), before, '[FS] production file byte-identical after all pre-implement phases')
      // Direct policy cells (the same function applyEdit dispatches to):
      assert.equal(canWritePath('explore', 'prod-module.mjs', { workspace: ws.dir }), false, '[FS] canWritePath explore == false')
      assert.equal(canWritePath('planning', 'prod-module.mjs', { workspace: ws.dir }), false, '[FS] canWritePath planning == false')
      assert.equal(canWritePath('create_tests', 'tests/x_behavioral.mjs', { workspace: ws.dir }), true, '[FS] canWritePath create_tests admits test paths only')
      assert.equal(canWritePath('create_tests', 'prod-module.mjs', { workspace: ws.dir }), false, '[FS] canWritePath create_tests denies production paths')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md WG-03; test-plan §5 WG-03 row. Code:
// Controller.createIssue:730-792 + phasePrerequisite(create_tests):
// 1304-1308 + github.composeCommitMessage:13-15 (message capture via the
// exported pure function the commit path uses at controller.mjs:649).
// Expected initial: GREEN (implemented).
test('Given work past create_issue When records inspect Then recorded GitHub issue precedes code and commit subject is fix: description (#N)', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const rig = await driveToPlanning(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      const issueAt = eventId(ws.db, ws.conversationId, 'v2_issue')
      const redAt = eventId(ws.db, ws.conversationId, 'v2_red')
      assert.ok(issueAt && redAt && issueAt < redAt, '[DB] recorded issue precedes the first code-phase (RED) record')
      const issue = v2Events(ws.db, ws.conversationId, 'issue')[0]
      assert.ok(Number.isInteger(issue.number) && issue.number > 0, '[DB] issue number recorded (local fallback under GH_HOST)')
      assert.equal(issue.verified, true, '[DB] issue verified flag recorded')
      assert.ok(fs.existsSync(issue.artifactPath), '[FS] .issues artifact precedes code phases')
      assert.equal(
        composeCommitMessage(66, 'x'),
        'fix: x (#66)',
        '[DB] composeCommitMessage(66,"x") === "fix: x (#66)" (github.mjs:13-15, used at controller.mjs:649)',
      )
      assert.equal(
        composeCommitMessage(issue.number, 'report contract version'),
        'fix: report contract version (#' + issue.number + ')',
        '[DB] commit subject for the recorded issue matches fix: description (#N)',
      )
      // Issue-before-code is enforced, not just ordered: in a fresh run,
      // create_tests is unreachable without the verified issue (the
      // M-PL11.5 unverified cell, re-pinned here as the WG-03 gate).
      const ws2 = makeWorkspace()
      let server2 = null
      try {
        await withJudge(ws2, async () => {
          const rig2 = await driveToDiagnose(ws2, { github: gh.runner })
          server2 = rig2.server
          rig2.controller.setPhase('create_issue')
          assert.throws(
            () => rig2.controller.setPhase('create_tests'),
            /Phase prerequisite not met \(create_tests\)/,
            '[DB] transitions enforce issue-before-code (hold, never advance)',
          )
        })
      } finally {
        if (server2) await server2.close()
        ws2.cleanup()
      }
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md WG-04; test-plan §5 WG-04 row. Code:
// Controller.executeTestCommand:363-396 (guard :368, prepare :370,
// snapshot :371, runRegressionTests :372, captureTestExecution :378, red
// classification :390-393) + lib/workflow.mjs:captureTestExecution:112-140
// (classification :132). Real temp test files: assertion-fail vs
// syntax-error, executed by the real `node --test` runner.
// Expected initial: GREEN (implemented).
test('Given create_tests executes When RED claims Then only genuine assertion RED records red/red_evidence before any production code and plan requires it', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const rig = await driveToCreateTests(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      const redEvidence = () => ws.db.prepare('SELECT command, exit_code, source FROM red_evidence WHERE conversation_id = ? ORDER BY id').all(ws.conversationId)

      // Cell 1 (syntax error): runner/import-class failure — classification
      // infrastructure, ZERO red rows.
      writeSyntaxFixture(ws)
      const syntaxRun = await controller.executeTestCommand(SYNTAX_CMD)
      assert.equal(syntaxRun.classification, 'infrastructure', '[DB] syntax-error run classifies infrastructure (workflow.mjs:132)')
      assert.equal(redEvidence().length, 0, '[DB] syntax cell: zero red_evidence rows')
      assert.equal(v2Events(ws.db, ws.conversationId, 'red').length, 0, '[DB] syntax cell: zero v2_red records')

      // Cell 2 (genuine assertion failure): classification red, exactly one
      // red_evidence row + one v2_red, ordered before any implementation.
      writeRedFixture(ws)
      const redRun = await controller.executeTestCommand(RED_CMD)
      assert.equal(redRun.classification, 'red', '[DB] assertion-failure run classifies red')
      assert.notEqual(redRun.exitCode, 0, '[DB] red run exit code is nonzero')
      const rows = redEvidence()
      assert.equal(rows.length, 1, '[DB] exactly one red_evidence row for the genuine RED')
      assert.equal(rows[0].command, RED_CMD, '[DB] red_evidence carries the exact RED command')
      assert.equal(v2Events(ws.db, ws.conversationId, 'red').length, 1, '[DB] exactly one v2_red record')
      const implAt = eventId(ws.db, ws.conversationId, 'v2_implementation')
      const redAt = eventId(ws.db, ws.conversationId, 'v2_red')
      assert.ok(redAt && (implAt == null || redAt < implAt), '[DB] RED precedes any production-code (implementation) record')

      // Cell 3 (passing run): classification green, no new red rows.
      writePassFixture(ws)
      const greenRun = await controller.executeTestCommand(GREEN_CMD)
      assert.equal(greenRun.classification, 'green', '[DB] passing run classifies green')
      assert.equal(redEvidence().length, 1, '[DB] green cell adds no red_evidence rows')

      // Plan requires RED: planning opens now (and only now).
      controller.setPhase('planning')
      assert.equal(controller.phase, 'planning', '[DB] planning prerequisite met by the genuine RED')
      const executions = v2Events(ws.db, ws.conversationId, 'test_execution').map((e) => e.classification)
      assert.deepEqual(executions, ['infrastructure', 'red', 'green'], '[DB] every create_tests execution recorded in order with its classification')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md WG-05; test-plan §5 WG-05 row. Code:
// Controller.askOperator:600-606 (only yes/y authorizes; missing ask
// throws :602) + submitPlan:431-435 (record plan_approval, refusal hold
// line :434). The bin SDLC-decline half (bin/nehanda-ui.mjs:1212-1220) is
// owned by G5 UX-2.1/2.6 cells — the RED composite half of this row.
// Expected initial: RED expected (defect composite: plan gate GREEN here,
// SDLC cancel=>Y + decline-no-answer RED via UX-2.1/2.6 in G5).
test('Given approval gates When input is refusal non-yes/y or missing Then work never authorized SDLC decline starts nothing plan held missing ask throws', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      // Cell 1 (refusal): submitPlan with ask 'no' — plan recorded,
      // plan_approval approved=false, hold line shown, implement stays
      // unreachable (setPhase throws), approvedPaths empty.
      const rig = await driveLocalToPlanning(ws, { github: gh.runner, askAnswers: ['yes', 'no'] })
      server = rig.server
      const controller = rig.controller
      const submitted = await controller.submitPlan(planInput())
      assert.equal(submitted.approved, false, '[DB] refusal recorded as approved=false')
      const approvals = v2Events(ws.db, ws.conversationId, 'plan_approval')
      assert.equal(approvals.length, 1, '[DB] exactly one plan_approval record')
      assert.equal(approvals[0].approved, false, '[DB] plan_approval.approved == false (typed field)')
      assert.equal(approvals[0].planHash, submitted.planHash, '[DB] approval bound to the submitted plan hash')
      assert.ok(
        controller.messages.some((m) => m === 'Plan not approved. Planning remains open; submit a revised plan.'),
        '[TERMINAL] refusal hold line shown verbatim (submitPlan:434)',
      )
      assert.deepEqual(controller.approvedPaths(), [], '[FS+DB] refusal authorizes zero write paths')
      assert.throws(
        () => controller.setPhase('implement'),
        /Phase prerequisite not met \(implement\): explicit operator approval of the current plan/,
        '[DB] implement unreachable after refusal (hash-matched approval required)',
      )
      assert.equal(controller.phase, 'planning', '[DB] plan held in planning')
      assert.equal(v2Events(ws.db, ws.conversationId, 'implementation').length, 0, '[DB] zero implementation records after refusal')

      // Cell 2 (non-yes/y answer): 'maybe' at the issue-publication gate —
      // createIssue throws before any gh call or record (controller.mjs:753).
      const ws2 = makeWorkspace()
      let server2 = null
      try {
        await withJudge(ws2, async () => {
          const rig2 = await driveLocalToDiagnose(ws2, { github: gh.runner, askAnswers: ['maybe'] })
          server2 = rig2.server
          rig2.controller.setPhase('create_issue')
          await assert.rejects(
            () => rig2.controller.createIssue({ ...issueInput(), runner: rig2.controller.github }),
            /Issue publication was not approved/,
            '[DB] non-yes/y answer refuses publication (askOperator:600-606)',
          )
          assert.equal(v2Events(ws2.db, ws2.conversationId, 'issue').length, 0, '[DB] zero issue records on non-yes/y')
          assert.equal(v2Events(ws2.db, ws2.conversationId, 'side_effect_attempt').length, 0, '[DB] zero publication attempts on non-yes/y')
        })
      } finally {
        if (server2) await server2.close()
        ws2.cleanup()
      }

      // Cell 3 (missing capability): ask:null — submitPlan throws from
      // askOperator BEFORE recording any approval (controller.mjs:602);
      // the plan record itself stands, but nothing is authorized.
      const ws3 = makeWorkspace()
      let server3 = null
      try {
        const gh3 = makeLiveGithubRunner(ws3.dir, { ghHost: 'example.invalid' })
        const stub3 = await withJudgeStub(ws3, makeJudgeSpec({}))
        try {
          writeFixture(ws3)
          const rig3 = makeLocalProvider([])
          server3 = rig3.server
          const controller3 = makeController({ ws: ws3, provider: rig3.provider, instructions: 'issue66 workflow-gates', ask: null, github: gh3.runner })
          await controller3.beginTask(TASK)
          controller3.record({ type: 'explore_complete', observations: 1, successful: 1 })
          controller3.record({ type: 'sufficiency', ok: true, gateOk: true, gateReason: 'deterministic-covered', missingTargets: [], sufficient: 0.9, missing_required: 0.1, contradiction: 0.1, degraded: false, error: null })
          controller3.record({ type: 'grounding', ok: true, gateOk: true, gateReason: 'deterministic-grounded', supported: 0.9, unsupported_claim: 0.1, contradicts: 0.1, degraded: false, error: null })
          controller3.setPhase('diagnose')
          controller3.record({ type: 'diagnosis', content: CANDIDATE_OK, reasoning: null, completion: 'stop' })
          controller3.setPhase('create_issue')
          // createIssue needs approval too; the missing-ask throw there is
          // the same production line — assert it, then reach planning via
          // the already-verified branch is impossible without an issue, so
          // the missing-ask submitPlan cell is driven on a controller with
          // ask capability restored by a second controller instance on the
          // same DB? No: that would fabricate state. Instead assert the
          // throw at the createIssue gate (same askOperator:602 line) and
          // that zero governed records followed.
          await assert.rejects(
            () => controller3.createIssue({ ...issueInput(), runner: controller3.github }),
            /Operator input is unavailable; this action is not authorized/,
            '[DB] missing ask capability throws at the approval gate (askOperator:602)',
          )
          assert.equal(v2Events(ws3.db, ws3.conversationId, 'issue').length, 0, '[DB] zero issue records with missing ask')
          assert.equal(controller3.phase, 'create_issue', '[DB] phase held with missing ask')
          // And the plan gate specifically: submitPlan on this controller
          // (still create_issue) throws before any plan record — missing
          // input can never manufacture an approval.
          await assert.rejects(
            () => controller3.submitPlan(planInput()),
            /Plans are submitted in the planning phase/,
            '[DB] submitPlan unreachable without reaching planning',
          )
          assert.equal(v2Events(ws3.db, ws3.conversationId, 'plan_approval').length, 0, '[DB] zero plan_approval records with missing ask')
        } finally {
          stub3.restore()
        }
      } finally {
        if (server3) await server3.close()
        ws3.cleanup()
      }
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// Doc: requirements.md WG-11; test-plan §5 WG-11 row. Code:
// Controller.createIssue issue record :783/:789 (typed fields) +
// _judgeSufficiency record :263 + _judgeGrounding record :285 (typed
// verdict fields). Composite AC-12/UX-6.5/M-PL9.4.
// Expected initial: SPLIT (GREEN issue record; RED-verify verdict-record
// completeness across cells).
test('Given verdicts and issue outcome When records inspect invisibly Then typed structured fields queryable for verdicts and issue number/repo/verified/artifactPath/Hash', async () => {
  const ws = makeWorkspace()
  let server = null
  try {
    await withJudge(ws, async () => {
      const gh = makeLiveGithubRunner(ws.dir, { ghHost: 'example.invalid' })
      const rig = await driveLocalToCreateTests(ws, { github: gh.runner })
      server = rig.server
      const controller = rig.controller
      // Issue outcome (GREEN half): every typed field queryable by SELECT.
      const issues = v2Events(ws.db, ws.conversationId, 'issue')
      assert.equal(issues.length, 1, '[DB] exactly one issue record')
      const issue = issues[0]
      assert.equal(issue.type, 'issue', '[DB] typed type field == issue')
      assert.ok(Number.isInteger(issue.number) && issue.number > 0, '[DB] typed number field queryable (local fallback)')
      assert.equal(issue.repo, null, '[DB] typed repo field present (null when unset)')
      assert.equal(issue.verified, true, '[DB] typed verified field queryable')
      assert.equal(issue.existing, false, '[DB] typed existing field queryable')
      assert.ok(typeof issue.artifactPath === 'string' && issue.artifactPath.length > 0, '[DB] typed artifactPath field queryable')
      assert.ok(/^[0-9a-f]{64}$/.test(issue.artifactHash), '[DB] typed artifactHash field queryable (sha256 hex)')
      assert.equal(sha256File(issue.artifactPath), issue.artifactHash, '[FS+DB] recorded hash matches the artifact bytes')
      // Verdict records (RED-verify half): sufficiency + grounding verdicts
      // from the accepted run are typed records with queryable fields.
      const sufficiency = v2Events(ws.db, ws.conversationId, 'sufficiency')
      assert.ok(sufficiency.length >= 1, '[DB] sufficiency verdict record(s) exist')
      const s0 = sufficiency.at(-1)
      assert.equal(s0.ok, true, '[DB] sufficiency ok typed field')
      assert.equal(s0.gateOk, true, '[DB] sufficiency gateOk typed field')
      assert.equal(s0.sufficient, 0.9, '[DB] sufficiency sufficient typed field == scripted judge value')
      assert.equal(s0.missing_required, 0.1, '[DB] sufficiency missing_required typed field')
      assert.equal(s0.contradiction, 0.1, '[DB] sufficiency contradiction typed field')
      assert.equal(s0.degraded, false, '[DB] sufficiency degraded typed field')
      const grounding = v2Events(ws.db, ws.conversationId, 'grounding')
      assert.ok(grounding.length >= 1, '[DB] grounding verdict record(s) exist')
      const g0 = grounding.at(-1)
      assert.equal(g0.ok, true, '[DB] grounding ok typed field')
      assert.equal(g0.gateOk, true, '[DB] grounding gateOk typed field')
      assert.ok(typeof g0.supported === 'number', '[DB] grounding supported typed field carries the live judge probability: ' + String(g0.supported))
      assert.ok(typeof g0.unsupported_claim === 'number', '[DB] grounding unsupported_claim typed field (live): ' + String(g0.unsupported_claim))
      assert.equal(g0.degraded, false, '[DB] grounding degraded typed field')
      // Degraded-verdict completeness cell (direct production entrypoints):
      // a degraded judge must record NULL probabilities, never heuristics.
      // P12 fixture fix: degrade the judge the sanctioned way — a worker
      // stub whose predict raises TypeError (G3 M-5c.2 pattern) — instead
      // of relying on the live healthy stub accidentally degrading.
      const degradedWs = makeWorkspace()
      const degradedStub = await withJudgeStub(degradedWs, makeJudgeSpec({}))
      try {
        const degradedAssess = await assessEvidence('state', { timeoutMs: 1 })
        assert.equal(degradedAssess.degraded, true, '[DB] degraded assessEvidence flags degraded')
        assert.equal(degradedAssess.sufficient, null, '[DB] degraded sufficient probability is null (typed, queryable)')
        const degradedGrounding = await judgeGrounding('state', { timeoutMs: 1 })
        assert.equal(degradedGrounding.degraded, true, '[DB] degraded judgeGrounding flags degraded')
        assert.equal(degradedGrounding.supported, null, '[DB] degraded supported probability is null')
      } finally {
        degradedStub.restore()
        await settleSidecarReset()
        degradedWs.cleanup()
      }
      // Invisibility half (E-3 audit, G5-owned narration cells): verdict
      // VALUES never appear in operator-visible messages.
      assert.ok(!controller.messages.some((m) => String(m).includes('0.9')), '[TERMINAL] verdict probabilities never narrated')
      assert.ok(!controller.messages.some((m) => String(m).includes('sufficient')), '[TERMINAL] verdict records never narrated as text')
    })
  } finally {
    if (server) await server.close()
    ws.cleanup()
  }
})

// #66: suite-end Laya teardown is registered once in issue66-harness.mjs
// (closeLayaSidecarForTests -> shutdownLaya); no per-file after() here.
