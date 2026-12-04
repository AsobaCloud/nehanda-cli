import test from 'node:test'
import assert from 'node:assert/strict'
import { UiController } from '../ui/controller.mjs'
const responses = [
  { content: null, reasoning: null, toolCalls: [{ id: 't1', name: 'Read', arguments: JSON.stringify({ path: 'package.json' }) }], completion: null, usage: null, error: null },
  { content: 'done', reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null },
  { content: 'The package.json declares a package named nehanda.', reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null }
]
let call = 0
const stubProvider = { async invoke() { const r = responses[call]; call = call + 1; return r } }
test('AC-12 live task records', async () => {
  const ctrl = new UiController({ provider: stubProvider })
  await ctrl.startRun('task')
  const state = ctrl.getState()
  const toolRec = state.records.filter((r) => r.type === 'tool_execution')
  assert.ok(toolRec.length >= 1)
  assert.equal(toolRec[0].tool, 'Read')
  assert.ok(toolRec[0].result.content.includes('nehanda'))
  assert.ok(state.records.some((r) => r.type === 'inference'))
})
