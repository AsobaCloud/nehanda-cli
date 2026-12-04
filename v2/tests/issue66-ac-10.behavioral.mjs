import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { UiController, saveSession, loadSession } from '../ui/controller.mjs'
const stubProvider = { async invoke() { return { content: 'The answer is 42', reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null } } }
test('AC-10 session recovery', async () => {
  const ctrl = new UiController({ provider: stubProvider })
  await ctrl.startRun('task')
  const state = ctrl.getState()
  const filePath = path.join(os.tmpdir(), 'issue66-ac-10.json')
  saveSession(ctrl, filePath)
  const loaded = loadSession(filePath)
  assert.equal(loaded.phase, state.phase)
  assert.deepEqual(loaded.messages, state.messages)
})
