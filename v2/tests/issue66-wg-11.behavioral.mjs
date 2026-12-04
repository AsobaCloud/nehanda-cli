import test from 'node:test'
import assert from 'node:assert/strict'
import { Controller } from '../lib/controller.mjs'
const stubProvider = { async invoke() { return { content: 'x', reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null } } }
test('WG-11 structured control data', () => {
  const ctrl = new Controller({ provider: stubProvider })
  ctrl.record({ type: 'issue', id: 66 })
  const state = ctrl.getState()
  assert.equal(state.records.length, 1)
  assert.equal(state.records[0].type, 'issue')
})
