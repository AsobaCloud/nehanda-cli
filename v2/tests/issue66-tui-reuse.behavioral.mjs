import test from 'node:test'
import assert from 'node:assert/strict'
import { Controller } from '../lib/controller.mjs'
import { attachApp } from '../app.mjs'

test('attachApp maps tool_execution records to addToolStart/addToolResult', () => {
  const calls = []
  const app = {
    addSystemMessage: (t) => calls.push(['system', t]),
    addAssistantMessage: (t) => calls.push(['assistant', t]),
    addToolStart: (t) => calls.push(['toolStart', t]),
    addToolResult: (t, text, isError) => calls.push(['toolResult', t, text, isError])
  }
  const controller = new Controller({ provider: {} })
  attachApp(controller, app)
  controller.record({ type: 'tool_execution', tool: 'Read', args: { path: 'package.json' }, result: { path: 'package.json', content: 'x' } })
  assert.ok(calls.some((c) => c[0] === 'toolStart' && c[1] === 'Read'))
  assert.ok(calls.some((c) => c[0] === 'toolResult' && c[1] === 'Read'))
})
