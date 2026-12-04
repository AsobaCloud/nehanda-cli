import test from 'node:test'
import assert from 'node:assert/strict'
import { UiController } from '../ui/controller.mjs'
import { viewLines } from '../ui/renderer.mjs'
const stubProvider = { async invoke() { return { content: 'The answer is 42', reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null } } }
test('AC-01 TUI response', async () => {
  const ctrl = new UiController({ provider: stubProvider })
  await ctrl.startRun('What is the answer?')
  const lines = viewLines(ctrl.getState())
  assert.ok(lines.some((l) => l.includes('The answer is 42')))
})
