import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { Controller } from '../lib/controller.mjs'

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66-planning-'))
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.issues'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const value = 1\n')
  fs.writeFileSync(path.join(dir, 'tests/red.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('red', () => { assert.equal(1, 2) })\n")
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('run', dir, 'create_issue')
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run('sess', 'run')
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { dir, db, cleanup }
}

async function atPlanning(dir, db, ask, onMessage) {
  const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: {}, projectRoot: dir, ask, onMessage })
  controller.record({ type: 'diagnosis', content: '## Observed Behavior\nFails.\n## Expected Behavior\nWorks.', completion: 'stop' })
  const runner = async input => ({ stdout: input.number ? JSON.stringify({ number: input.number, title: 'T', body: 'B', url: 'u' }) : '' })
  await controller.createIssue({ existingNumber: 71, runner, repo: 'r', title: 'T', observed: 'Fails.', expected: 'Works.', evidence: [], acceptance: ['AC'] })
  controller.setPhase('create_tests')
  await controller.executeTestCommand('node --test tests/red.test.mjs')
  controller.setPhase('planning')
  return controller
}

const plan = {
  title: 'Fix sharing rights check',
  files: ['src.mjs'],
  functions: ['canShare'],
  scenarios: [{ given: 'a dataset with sharing rights', when: 'sharing is requested', then: 'the request succeeds' }],
  testMapping: ['tests/red.test.mjs'],
}

test('a valid plan is rendered exactly, hashed, and explicit approval unlocks Implement', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const shown = []
    const questions = []
    const controller = await atPlanning(dir, db, async question => { questions.push(question); return 'yes' }, text => shown.push(text))
    const submitted = await controller.submitPlan(plan)
    const text = shown.join('\n')
    assert.ok(text.includes('src.mjs') && text.includes('canShare'), 'the exact plan must be displayed')
    assert.ok(text.includes('Given') && text.includes('When') && text.includes('Then'), 'Given-When-Then scenarios must be displayed')
    assert.ok(text.includes('tests/red.test.mjs'), 'the test mapping must be displayed')
    assert.equal(questions.length, 1)
    const planRecord = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = 'run' AND event_type = 'v2_plan'").get().detail)
    assert.equal(planRecord.planHash, submitted.planHash)
    const approval = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = 'run' AND event_type = 'v2_plan_approval'").get().detail)
    assert.equal(approval.approved, true)
    assert.equal(approval.planHash, submitted.planHash)
    assert.doesNotThrow(() => controller.setPhase('implement'))
  } finally { cleanup() }
})

test('a refused plan holds Planning and never records approval', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atPlanning(dir, db, async () => 'no')
    await controller.submitPlan(plan)
    const approval = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = 'run' AND event_type = 'v2_plan_approval'").get().detail)
    assert.equal(approval.approved, false)
    assert.throws(() => controller.setPhase('implement'), /prerequisite/i)
    assert.equal(db.prepare("SELECT phase FROM conversations WHERE id = 'run'").get().phase, 'planning')
  } finally { cleanup() }
})

test('missing operator input capability holds Planning without inferring approval', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const controller = await atPlanning(dir, db, undefined)
    await assert.rejects(controller.submitPlan(plan), /not authorized/i)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE conversation_id = 'run' AND event_type = 'v2_plan_approval'").get().n, 0)
    assert.throws(() => controller.setPhase('implement'), /prerequisite/i)
  } finally { cleanup() }
})

test('approval is bound to the exact plan hash: a changed plan is not covered', async () => {
  const { dir, db, cleanup } = setup()
  try {
    let approvals = 0
    const controller = await atPlanning(dir, db, async () => {
      approvals++
      if (approvals === 1) return 'yes'
      throw new Error('operator input unavailable')
    })
    const first = await controller.submitPlan(plan)
    const changed = Object.assign({}, plan, { files: ['src.mjs', 'other.mjs'] })
    await assert.rejects(controller.submitPlan(changed), /unavailable/i)
    const second = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = 'run' AND event_type = 'v2_plan' ORDER BY id DESC LIMIT 1").get().detail)
    assert.notEqual(first.planHash, second.planHash)
    assert.throws(() => controller.setPhase('implement'), /prerequisite/i)
  } finally { cleanup() }
})

test('an unsubstantiated plan is rejected before any approval request', async () => {
  const { dir, db, cleanup } = setup()
  try {
    const asked = []
    const controller = await atPlanning(dir, db, async question => { asked.push(question); return 'yes' })
    await assert.rejects(controller.submitPlan({ files: [], scenarios: [], testMapping: [] }), /plan requires/i)
    assert.equal(asked.length, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE conversation_id = 'run' AND event_type = 'v2_plan'").get().n, 0)
  } finally { cleanup() }
})
