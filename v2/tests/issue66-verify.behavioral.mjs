import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { Controller } from '../lib/controller.mjs'

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66-verify-'))
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.issues'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const value = 1\n')
  fs.writeFileSync(path.join(dir, 'tests/red.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { value } from '../src.mjs'\ntest('value', () => { assert.equal(value, 2) })\n")
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('run', dir, 'create_issue')
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run('sess', 'run')
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { dir, db, cleanup }
}

async function atVerify(dir, db, applyFix) {
  const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: {}, projectRoot: dir, ask: async () => 'yes' })
  controller.record({ type: 'diagnosis', content: '## Observed Behavior\nFails.\n## Expected Behavior\nWorks.', completion: 'stop' })
  const runner = async input => ({ stdout: input.number ? JSON.stringify({ number: input.number, title: 'T', body: 'B', url: 'u' }) : '' })
  await controller.createIssue({ existingNumber: 73, runner, repo: 'r', title: 'T', observed: 'Fails.', expected: 'Works.', evidence: [], acceptance: ['AC'] })
  controller.setPhase('create_tests')
  const red = await controller.executeTestCommand('node --test tests/red.test.mjs')
  assert.equal(red.classification, 'red')
  controller.setPhase('planning')
  await controller.submitPlan({ files: ['src.mjs'], functions: ['value'], scenarios: [{ given: 'a consumer', when: 'value is read', then: 'it equals 2' }], testMapping: ['tests/red.test.mjs'] })
  controller.setPhase('implement')
  if (applyFix) await controller.applyEdit({ tool: 'Write', args: { path: path.join(dir, 'src.mjs'), content: 'export const value = 2\n' } })
  else await controller.applyEdit({ tool: 'Write', args: { path: path.join(dir, 'src.mjs'), content: 'export const value = 3\n' } })
  controller.completeImplementation()
  controller.setPhase('verify')
  return controller
}

test('the original unchanged RED command passes against current source and records GREEN', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atVerify(dir, db, true)
    const result = await controller.runOriginalRegression()
    assert.equal(result.classification, 'green')
    const green = db.prepare("SELECT detail FROM events WHERE conversation_id = 'run' AND event_type = 'test_result'").all()
    assert.equal(green.length, 1)
    const detail = JSON.parse(green[0].detail)
    assert.equal(detail.passed, true)
    assert.equal(detail.command, 'node --test tests/red.test.mjs')
    assert.doesNotThrow(() => controller.setPhase('safety'))
  } finally { cleanup() }
})

test('a failing verification run does not pass and has a legal route back to Implement', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atVerify(dir, db, false)
    const result = await controller.runOriginalRegression()
    assert.notEqual(result.classification, 'green')
    assert.throws(() => controller.setPhase('safety'), /prerequisite/i)
    assert.doesNotThrow(() => controller.setPhase('implement'))
  } finally { cleanup() }
})

test('a failed runner verdict is readable before verification returns to Implement', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atVerify(dir, db, false)
    const visible = []
    controller.onMessage = message => visible.push(message)
    await controller.continueWorkflow('Verify the corrected value')
    assert.match(visible.join('\n'), /AssertionError/)
    assert.match(visible.join('\n'), /3 !== 2/)
    assert.equal(controller.getState().phase, 'implement')
  } finally { cleanup() }
})

test('a success made stale by a later test change cannot authorize Safety', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atVerify(dir, db, true)
    await controller.runOriginalRegression()
    fs.appendFileSync(path.join(dir, 'tests/red.test.mjs'), '// edited after GREEN\n')
    assert.throws(() => controller.setPhase('safety'), /prerequisite/i)
  } finally { cleanup() }
})
