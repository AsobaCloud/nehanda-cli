import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { shutdownLaya } from '../../lib/laya_sidecar.mjs'
import { Controller } from '../lib/controller.mjs'
import * as jev from '../lib/memory/jev.mjs'
import { PHASES, canTransition } from '../lib/workflow/machine.mjs'

test.after(shutdownLaya)

function controllerAt(phase) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66-idle-'))
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('idle-run', dir, phase)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run('sess', 'idle-run')
  const controller = new Controller({ db, conversationId: 'idle-run', sessionId: 'sess', provider: {}, instructions: 'Follow AGENTS.md.' })
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { db, controller, dir, cleanup }
}

test('a new task persists the original task and instructions and starts Explore', async () => {
  const { db, controller, cleanup } = controllerAt('idle')
  try {
    await controller.beginTask('Review dataset sharing rights')
    const row = db.prepare('SELECT phase FROM conversations WHERE id = ?').get('idle-run')
    assert.equal(row.phase, 'explore')
    const events = db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_task'").all('idle-run')
    assert.equal(events.length, 1)
    const detail = JSON.parse(events[0].detail)
    assert.equal(detail.task, 'Review dataset sharing rights')
    assert.equal(detail.instructions, 'Follow AGENTS.md.')
  } finally { cleanup() }
})

test('starting another task cannot overwrite the original task of an active run', async () => {
  const { db, controller, cleanup } = controllerAt('idle')
  try {
    await controller.beginTask('Original task')
    await assert.rejects(controller.beginTask('Other task'))
    const recorded = db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_task'").all('idle-run')
    assert.deepEqual(recorded.map(row => JSON.parse(row.detail).task), ['Original task'])
  } finally { cleanup() }
})

test('an acknowledged reset from Done clears transient state and preserves Jev observations', async () => {
  const { db, controller, cleanup } = controllerAt('done')
  try {
    await jev.ingestObservation(db, {
      sessionId: 'sess', conversationId: 'idle-run', title: 'src/share.mjs',
      text: 'export function canShare(){ return true }', provenance: 'explore_tool', deduplicate: true,
      layaOpts: { timeoutMs: 1000 },
    })
    const before = db.prepare('SELECT COUNT(*) AS n FROM memories').get().n
    assert.ok(before > 0, 'Jev observation must exist before reset')

    controller.record({ type: 'task', task: 'transient' })
    controller.messages.push('transient answer')

    assert.throws(() => controller.setPhase('idle'), /reset/i)
    assert.equal(db.prepare('SELECT phase FROM conversations WHERE id = ?').get('idle-run').phase, 'done')

    controller.acknowledgeReset()
    assert.equal(db.prepare('SELECT phase FROM conversations WHERE id = ?').get('idle-run').phase, 'idle')
    assert.equal(controller.records.length, 0)
    assert.equal(controller.messages.length, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, before)
    const ack = db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_reset_ack'").all('idle-run')
    assert.equal(ack.length, 1)
    assert.equal(JSON.parse(ack[0].detail).acknowledged, true)
  } finally { cleanup() }
})

test('the canonical machine admits idle -> explore, denies skipping phases and resets done -> idle only', () => {
  assert.deepEqual(PHASES, ['idle', 'explore', 'diagnose', 'create_issue', 'create_tests', 'planning', 'implement', 'verify', 'safety', 'confirm_fix', 'done'])
  assert.ok(canTransition('idle', 'explore'))
  assert.ok(!canTransition('explore', 'implement'))
  assert.ok(!canTransition('idle', 'diagnose'))
  // U1: the reset edge exists in the machine; the controller gates it on a recorded reset_ack.
  assert.ok(canTransition('done', 'idle'))
  assert.ok(!canTransition('done', 'explore'))
})
