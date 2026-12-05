// Issue #66 — Safety phase: current checkers + measured changed-production branch
// coverage (>= 70%) tied to the current GREEN of the original regression unlock
// Confirm Fix. Nothing else does: a stale GREEN, a below-threshold measurement or
// a runner that produces no report keeps the run at Safety with a legal route back.
//
// Given a task whose fix passed the original regression in verify
//  When the safety phase runs
//   Then the three checkers run against the current tree and an instrumented re-run
//    of the unchanged original command produces an LCOV report whose measurement is
//    tied to the current sources, the test and the report identities.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openStore, closeStore } from '../../lib/store.mjs'
import { Controller } from '../lib/controller.mjs'

const COMMAND = 'node --test tests/red.test.mjs'
const REPORT = path.join('coverage', 'branch-coverage.lcov')

// `extra` adds production branches the regression never exercises.
function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66-safety-'))
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.issues'), { recursive: true })
  const extra = options.extra
    ? "export function route(x) { switch (x) { case 'a': return 1; case 'b': return 2; case 'c': return 3; case 'd': return 4; default: return 0 } }\nexport const other = route('a')\n"
    : ''
  const source = fixed => extra + 'export function pick(x) { if (x) { return ' + fixed + ' } return 0 }\nexport const value = pick(true)\n'
  fs.writeFileSync(path.join(dir, 'src.mjs'), source(1))
  fs.writeFileSync(path.join(dir, 'tests/red.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { value, pick } from '../src.mjs'\ntest('value', () => { assert.equal(value, 2); assert.equal(pick(false), 0) })\n")
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('run', dir, 'create_issue')
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run('sess', 'run')
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { dir, db, cleanup, fixed: source(2) }
}

// Drive the governed pipeline to the safety phase exactly as the controller gates it.
async function atSafety(dir, db, options = {}) {
  const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: {}, projectRoot: dir, ask: async () => 'yes' })
  controller.record({ type: 'diagnosis', content: '## Observed Behavior\nFails.\n## Expected Behavior\nWorks.', completion: 'stop' })
  const runner = async input => ({ stdout: input.number ? JSON.stringify({ number: input.number, title: 'T', body: 'B', url: 'u' }) : '' })
  await controller.createIssue({ existingNumber: 74, runner, repo: 'r', title: 'T', observed: 'Fails.', expected: 'Works.', evidence: [], acceptance: ['AC'] })
  controller.setPhase('create_tests')
  await controller.executeTestCommand(options.command || COMMAND)
  controller.setPhase('planning')
  await controller.submitPlan({ files: ['src.mjs'], functions: ['pick'], scenarios: [{ given: 'any input', when: 'pick is called', then: 'it returns the corrected values' }], testMapping: ['tests/red.test.mjs'] })
  controller.setPhase('implement')
  await controller.applyEdit({ tool: 'Write', args: { path: path.join(dir, 'src.mjs'), content: options.fixed } })
  controller.completeImplementation()
  controller.setPhase('verify')
  await controller.runOriginalRegression()
  controller.setPhase('safety')
  return controller
}

const latestSafety = db => JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = 'run' AND event_type = 'v2_safety' ORDER BY id DESC LIMIT 1").get().detail)

test('current verification is shown before explicit confirmation and reset preserves its evidence', async () => {
  const { dir, db, cleanup, fixed } = setup()
  try {
    const controller = await atSafety(dir, db, { fixed })
    const result = await controller.runSafetyPhase()
    assert.equal(result.coverage.accepted, true)
    controller.setPhase('confirm_fix')
    const visible = []
    controller.onMessage = message => visible.push(message)
    controller.ask = async () => {
      assert.ok(visible.some(message => message.includes(COMMAND)))
      assert.ok(visible.some(message => message.includes('branch coverage')))
      return 'no'
    }
    await controller.confirmFix()
    assert.equal(controller.getState().phase, 'confirm_fix')
    controller.ask = async () => 'yes'
    await controller.confirmFix()
    assert.equal(controller.getState().phase, 'done')
    controller.acknowledgeReset()
    assert.equal(controller.getState().phase, 'idle')
    assert.equal(latestSafety(db).coverage.accepted, true)
    assert.equal(fs.readFileSync(path.join(dir, 'src.mjs'), 'utf8'), fixed)
  } finally { cleanup() }
})

test('current JS, Shell and Python checkers plus measured branch coverage of at least 70 unlock Confirm Fix', async () => {
  const { dir, db, cleanup, fixed } = setup()
  try {
    const controller = await atSafety(dir, db, { fixed })
    const result = await controller.runSafetyPhase()
    assert.equal(result.checks.passed, true)
    assert.equal(result.coverage.accepted, true)
    assert.ok(result.coverage.percent >= 70)
    assert.ok(fs.existsSync(path.join(dir, REPORT)), 'the instrumented run must leave its LCOV report in the workspace')
    const record = latestSafety(db)
    assert.equal(record.checkersPassed, true)
    assert.equal(record.coverage.accepted, true)
    // The legacy measurement (lib/branch-coverage-collector.mjs) is tied to this
    // conversation's coverage run, the current test file and the report hash.
    const measurement = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = 'run' AND event_type = 'branch_coverage'").get().detail)
    assert.equal(measurement.metricType, 'branch_coverage')
    assert.equal(measurement.execution.lcovPath, REPORT.split(path.sep).join('/'))
    assert.equal(measurement.test.path, 'tests/red.test.mjs')
    assert.ok(measurement.execution.lcovSha256)
    // Measurement re-ran the original command with instrumentation; it must not
    // replace the verify GREEN, which keeps naming the original command.
    const greens = db.prepare("SELECT detail FROM events WHERE conversation_id = 'run' AND event_type = 'v2_green'").all()
    assert.equal(greens.length, 1)
    assert.equal(JSON.parse(greens[0].detail).command, COMMAND)
    assert.doesNotThrow(() => controller.setPhase('confirm_fix'))
  } finally { cleanup() }
})

test('a confirmed fix needs separate commit approval and preserves unrelated staged changes', async () => {
  const { dir, db, cleanup, fixed } = setup()
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  try {
    git('init', '-q')
    git('config', 'user.name', 'Nehanda test')
    git('config', 'user.email', 'nehanda-test@example.invalid')
    git('config', 'commit.gpgsign', 'false')
    git('config', 'core.hooksPath', '/dev/null')
    git('add', 'src.mjs', 'tests/red.test.mjs')
    git('commit', '-qm', 'Before the fix')
    const original = git('rev-parse', 'HEAD')
    fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'already staged\n')
    git('add', 'unrelated.txt')

    const controller = await atSafety(dir, db, { fixed })
    await assert.rejects(controller.commitVerifiedChanges(), /confirmed fix/)
    assert.equal((await controller.runSafetyPhase()).coverage.accepted, true)
    controller.setPhase('confirm_fix')
    assert.equal(await controller.confirmFix(), true)

    controller.ask = async () => 'no'
    assert.equal(await controller.commitVerifiedChanges(), false)
    assert.equal(git('rev-parse', 'HEAD'), original)
    controller.ask = async () => 'yes'
    assert.equal(await controller.commitVerifiedChanges(), true)
    assert.match(git('log', '-1', '--format=%s'), /^fix: .+ \(#74\)$/)
    assert.match(git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), /src\.mjs/)
    assert.equal(git('diff', '--cached', '--name-only'), 'unrelated.txt')
    assert.equal(await controller.commitVerifiedChanges(), false)
  } finally { cleanup() }
})

test('a source change after the verify GREEN makes the measurement stale; re-verification restores it', async () => {
  const { dir, db, cleanup, fixed } = setup()
  try {
    const controller = await atSafety(dir, db, { fixed })
    // The operator edits a production file outside the harness after verification.
    fs.appendFileSync(path.join(dir, 'src.mjs'), "export const label = 'v2'\n")
    const stale = await controller.runSafetyPhase()
    assert.equal(stale.checks.passed, true)
    assert.equal(stale.coverage.accepted, false)
    assert.match(stale.coverage.reason, /stale/i)
    assert.equal(stale.execution, null, 'no fresh execution may relabel a stale fix as measured')
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE conversation_id = 'run' AND event_type = 'branch_coverage'").get().n, 0)
    assert.throws(() => controller.setPhase('confirm_fix'), /prerequisite/i)
    // Legal retry route: back to verify for the unchanged regression.
    assert.doesNotThrow(() => controller.setPhase('verify'))
    await controller.runOriginalRegression()
    controller.setPhase('safety')
    const fresh = await controller.runSafetyPhase()
    assert.equal(fresh.coverage.accepted, true)
    assert.equal(latestSafety(db).coverage.accepted, true)
    assert.doesNotThrow(() => controller.setPhase('confirm_fix'))
  } finally { cleanup() }
})

test('measured changed-production branch coverage below 70 keeps the run at Safety', async () => {
  const { dir, db, cleanup, fixed } = setup({ extra: true })
  try {
    const controller = await atSafety(dir, db, { fixed })
    const result = await controller.runSafetyPhase()
    assert.equal(result.checks.passed, true)
    assert.equal(result.coverage.accepted, false)
    assert.ok(result.coverage.percent > 0 && result.coverage.percent < 70)
    assert.match(result.coverage.reason, /70%/)
    assert.equal(latestSafety(db).coverage.accepted, false)
    assert.throws(() => controller.setPhase('confirm_fix'), /prerequisite/i)
  } finally { cleanup() }
})

test('a runner configuration that produces no coverage report cannot pass Safety on its exit code alone', async () => {
  const { dir, db, cleanup, fixed } = setup()
  try {
    const controller = await atSafety(dir, db, { fixed, command: 'node --test --test-reporter=spec tests/red.test.mjs' })
    const result = await controller.runSafetyPhase()
    assert.equal(result.checks.passed, true)
    assert.equal(result.execution.classification, 'green')
    assert.equal(result.coverage.accepted, false)
    assert.match(result.coverage.reason, /LCOV/)
    assert.equal(latestSafety(db).coverage.accepted, false)
    assert.throws(() => controller.setPhase('confirm_fix'), /prerequisite/i)
  } finally { cleanup() }
})
