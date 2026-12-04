import test from 'node:test'
import assert from 'node:assert/strict'
import { UiController } from '../ui/controller.mjs'
import { viewLines } from '../ui/renderer.mjs'
const responses = [
  { content: null, reasoning: null, toolCalls: [{ id: 't1', name: 'Read', arguments: JSON.stringify({ path: 'package.json' }) }], completion: null, usage: null, error: null },
  { content: 'exploration complete', reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null },
  { content: 'The package.json declares a package named nehanda.', reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null }
]
let call = 0
const stubProvider = { async invoke() { const r = responses[call]; call = call + 1; return r } }
test('AC-07 substantive report', async () => {
  const ctrl = new UiController({ provider: stubProvider })
  await ctrl.startRun('What does package.json say about the package name?')
  const lines = viewLines(ctrl.getState())
  assert.ok(lines.some((l) => l.includes('declares a package named nehanda')))
})
