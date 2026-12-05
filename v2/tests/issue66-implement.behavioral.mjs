import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { Controller } from '../lib/controller.mjs'

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66-implement-'))
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.issues'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const value = 1\n')
  fs.writeFileSync(path.join(dir, 'other.mjs'), 'export const other = 2\n')
  fs.writeFileSync(path.join(dir, 'tests/red.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('red', () => { assert.equal(1, 2) })\n")
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('run', dir, 'create_issue')
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run('sess', 'run')
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { dir, db, cleanup }
}

async function atPlanning(dir, db, ask) {
  const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: {}, projectRoot: dir, ask })
  controller.record({ type: 'diagnosis', content: '## Observed Behavior\nFails.\n## Expected Behavior\nWorks.', completion: 'stop' })
  const runner = async input => ({ stdout: input.number ? JSON.stringify({ number: input.number, title: 'T', body: 'B', url: 'u' }) : '' })
  await controller.createIssue({ existingNumber: 72, runner, repo: 'r', title: 'T', observed: 'Fails.', expected: 'Works.', evidence: [], acceptance: ['AC'] })
  controller.setPhase('create_tests')
  await controller.executeTestCommand('node --test tests/red.test.mjs')
  controller.setPhase('planning')
  return controller
}

const plan = { title: 'Fix value', files: ['src.mjs'], functions: ['value'], scenarios: [{ given: 'a consumer', when: 'value is read', then: 'it is corrected' }], testMapping: ['tests/red.test.mjs'] }

async function atImplement(dir, db) {
  const controller = await atPlanning(dir, db, async () => 'yes')
  await controller.submitPlan(plan)
  controller.setPhase('implement')
  return controller
}

test('an approved production edit lands within the approved scope and completes the implementation record', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atImplement(dir, db)
    await controller.applyEdit({ tool: 'Write', args: { path: path.join(dir, 'src.mjs'), content: 'export const value = 2\n' } })
    assert.equal(fs.readFileSync(path.join(dir, 'src.mjs'), 'utf8'), 'export const value = 2\n')
    controller.completeImplementation()
    const record = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = 'run' AND event_type = 'v2_implementation'").get().detail)
    assert.ok(record.changedFiles.includes(fs.realpathSync(path.join(dir, 'src.mjs'))))
    assert.doesNotThrow(() => controller.setPhase('verify'))
  } finally { cleanup() }
})

test('without approval, a production write is denied and the workspace is unchanged', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atPlanning(dir, db, async () => 'no')
    await controller.submitPlan(plan)
    const before = fs.readFileSync(path.join(dir, 'src.mjs'), 'utf8')
    await assert.rejects(controller.applyEdit({ tool: 'Write', args: { path: path.join(dir, 'src.mjs'), content: 'export const value = 99\n' } }), /denied/i)
    assert.equal(fs.readFileSync(path.join(dir, 'src.mjs'), 'utf8'), before)
  } finally { cleanup() }
})

test('Implement denies test-path writes and writes outside the approved plan files', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atImplement(dir, db)
    await assert.rejects(controller.applyEdit({ tool: 'Write', args: { path: path.join(dir, 'tests/new.test.mjs'), content: 'test' } }), /denied/i)
    assert.equal(fs.existsSync(path.join(dir, 'tests/new.test.mjs')), false)
    const before = fs.readFileSync(path.join(dir, 'other.mjs'), 'utf8')
    await assert.rejects(controller.applyEdit({ tool: 'Write', args: { path: path.join(dir, 'other.mjs'), content: 'export const other = 99\n' } }), /denied/i)
    assert.equal(fs.readFileSync(path.join(dir, 'other.mjs'), 'utf8'), before)
  } finally { cleanup() }
})
