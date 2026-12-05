import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { Controller } from '../lib/controller.mjs'
import { canUseTool, canWritePath } from '../lib/execution/permissions.mjs'
import { resolveWithinWorkspace } from '../lib/execution/sandbox.mjs'

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66-tests-'))
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.issues'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const value = 1\n')
  fs.writeFileSync(path.join(dir, 'tests/red.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('red', () => { assert.equal(1, 2) })\n")
  fs.writeFileSync(path.join(dir, 'tests/broken.test.mjs'), "import test from 'node:test'\nimport 'nonexistent-module-xyz'\ntest('x', () => {})\n")
  fs.writeFileSync(path.join(dir, 'tests/pass.test.mjs'), "import test from 'node:test'\ntest('pass', () => {})\n")
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('run', dir, 'create_issue')
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run('sess', 'run')
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { dir, db, cleanup }
}

async function atCreateTests(dir, db) {
  const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: {}, projectRoot: dir })
  controller.record({ type: 'diagnosis', content: '## Observed Behavior\nFails.\n## Expected Behavior\nWorks.', completion: 'stop' })
  const runner = async input => ({ stdout: input.number ? JSON.stringify({ number: input.number, title: 'T', body: 'B', url: 'u' }) : '' })
  await controller.createIssue({ existingNumber: 70, runner, repo: 'r', title: 'T', observed: 'Fails.', expected: 'Works.', evidence: [], acceptance: ['AC'] })
  controller.setPhase('create_tests')
  return controller
}

test('a test command cannot use a shell write to change production paths', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atCreateTests(dir, db)
    await assert.rejects(controller.executeTestCommand('touch unauthorized.mjs; node --test tests/red.test.mjs'), /denied/i)
    assert.equal(fs.existsSync(path.join(dir, 'unauthorized.mjs')), false)
  } finally { cleanup() }
})

test('an actual failing assertion is captured as genuine RED and unlocks Planning', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atCreateTests(dir, db)
    const execution = await controller.executeTestCommand('node --test tests/red.test.mjs')
    assert.equal(execution.classification, 'red')
    const red = db.prepare("SELECT detail FROM events WHERE conversation_id = 'run' AND event_type = 'v2_red'").all()
    assert.equal(red.length, 1)
    assert.ok(db.prepare("SELECT COUNT(*) AS n FROM red_evidence WHERE conversation_id = 'run'").get().n >= 1)
    assert.doesNotThrow(() => controller.setPhase('planning'))
  } finally { cleanup() }
})

test('a syntax or import failure is infrastructure, not RED, and does not unlock Planning', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atCreateTests(dir, db)
    const execution = await controller.executeTestCommand('node --test tests/broken.test.mjs')
    assert.notEqual(execution.classification, 'red')
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE conversation_id = 'run' AND event_type = 'v2_red'").get().n, 0)
    assert.throws(() => controller.setPhase('planning'), /prerequisite/i)
  } finally { cleanup() }
})

test('a passing test is not RED evidence', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atCreateTests(dir, db)
    const execution = await controller.executeTestCommand('node --test tests/pass.test.mjs')
    assert.equal(execution.classification, 'green')
    assert.throws(() => controller.setPhase('planning'), /prerequisite/i)
  } finally { cleanup() }
})

test('Create Tests denies production writes and symlink escapes while allowing test paths', () => {
  const { dir, cleanup } = setup()
  try {
    assert.equal(canUseTool('Write', 'create_tests'), true)
    assert.equal(canWritePath('create_tests', path.join(dir, 'tests/new.test.mjs'), { workspace: dir }), true)
    assert.equal(canWritePath('create_tests', path.join(dir, 'src.mjs'), { workspace: dir }), false)
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'))
    fs.writeFileSync(path.join(outside, 'target.mjs'), 'x')
    fs.symlinkSync(path.join(outside, 'target.mjs'), path.join(dir, 'tests/escape.mjs'))
    assert.throws(() => resolveWithinWorkspace(path.join(dir, 'tests/escape.mjs'), dir), /outside workspace/i)
    fs.rmSync(outside, { recursive: true, force: true })
  } finally { cleanup() }
})
