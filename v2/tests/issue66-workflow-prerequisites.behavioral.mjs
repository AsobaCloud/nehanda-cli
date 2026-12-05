import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { Controller } from '../lib/controller.mjs'
import { canTransition } from '../lib/workflow/machine.mjs'

function controllerAt(phase) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66-workflow-'))
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('test-run', '/tmp', phase)
  const controller = new Controller({ db, conversationId: 'test-run', provider: {} })
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { db, controller, cleanup }
}

test('a diagnosis cannot advance without a recorded synthesis', () => {
  const { db, controller, cleanup } = controllerAt('diagnose')
  try {
    assert.throws(() => controller.setPhase('create_issue'))
    assert.equal(db.prepare('SELECT phase FROM conversations WHERE id = ?').get('test-run').phase, 'diagnose')
  } finally { cleanup() }
})

test('implementation cannot start without the issue, genuine RED, and explicit plan approval', () => {
  const { db, controller, cleanup } = controllerAt('planning')
  try {
    assert.throws(() => controller.setPhase('implement'))
    assert.equal(db.prepare('SELECT phase FROM conversations WHERE id = ?').get('test-run').phase, 'planning')
  } finally { cleanup() }
})

test('fix confirmation cannot start without current safety and coverage evidence', () => {
  const { db, controller, cleanup } = controllerAt('safety')
  try {
    assert.throws(() => controller.setPhase('confirm_fix'))
    assert.equal(db.prepare('SELECT phase FROM conversations WHERE id = ?').get('test-run').phase, 'safety')
  } finally { cleanup() }
})

test('failed verification has a legal route back to implementation', () => {
  assert.equal(canTransition('verify', 'implement'), true)
})
