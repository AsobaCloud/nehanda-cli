import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { viewLines } from '../ui/renderer.mjs'
import { Controller } from '../lib/controller.mjs'
import { UiController } from '../ui/controller.mjs'
import { saveSession, loadSession } from '../ui/controller.mjs'

test('the renderer displays a phase and its message', () => {
  const lines = viewLines({ phase: 'explore', messages: ['hello'] })
  assert.equal(lines[0], 'Phase: explore')
  assert.ok(lines.some((l) => l.includes('hello')))
})

test('WG-10 viewLines defaults phase to idle and tolerates missing messages', () => {
  const lines = viewLines({})
  assert.equal(lines.length, 1)
  assert.equal(lines[0], 'Phase: idle')
  const empty = viewLines({ phase: 'explore', messages: [] })
  assert.equal(empty.length, 1)
  assert.equal(empty[0], 'Phase: explore')
})

test('WG-10 UiController cancel delegates to the inner controller', () => {
  const ui = new UiController({ provider: {} })
  ui.cancel()
  assert.equal(ui.inner.cancelRequested, true)
})

test('WG-10 saveSession and loadSession roundtrip the controller state', () => {
  const controller = new Controller({ provider: {} })
  controller.setPhase('explore')
  const file = path.join(os.tmpdir(), 'issue66-ui-session-' + Date.now() + '.json')
  saveSession(controller, file)
  const loaded = loadSession(file)
  assert.equal(loaded.phase, 'explore')
  assert.equal(loaded.records.length, 0)
  fs.unlinkSync(file)
})
