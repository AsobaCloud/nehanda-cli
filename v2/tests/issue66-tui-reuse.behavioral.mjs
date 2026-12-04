import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { Controller } from '../lib/controller.mjs'
import { attachApp } from '../app.mjs'

test('v2 app reuses the existing nehanda TUI (startApp import from lib/app.mjs)', () => {
  const src = fs.readFileSync(new URL('../app.mjs', import.meta.url), 'utf8')
  assert.ok(src.includes("from '../lib/app.mjs'"), 'v2/app.mjs must import startApp from the existing TUI module')
  assert.ok(src.includes('startApp'), 'v2/app.mjs must call startApp')
})

test('attachApp maps phase and inference records to the bridge handle', async () => {
  const calls = []
  const app = {
    addSystemMessage: (t) => calls.push(['system', t]),
    addAssistantMessage: (t) => calls.push(['assistant', t]),
    addToolStart: (t) => calls.push(['toolStart', t]),
    addToolResult: (t, text, isError) => calls.push(['toolResult', t, text, isError])
  }
  const provider = {
    async invoke() {
      return { content: 'diag answer', reasoning: null, toolCalls: [], completion: null, usage: null, error: null }
    }
  }
  const controller = new Controller({ provider })
  attachApp(controller, app)
  await controller.startRun('task')
  assert.ok(calls.some((c) => c[0] === 'system' && c[1].indexOf('Phase: explore') !== -1))
  assert.ok(calls.some((c) => c[0] === 'system' && c[1].indexOf('Phase: diagnose') !== -1))
  assert.ok(calls.some((c) => c[0] === 'assistant' && c[1].indexOf('diag answer') !== -1))
})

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
