import test from 'node:test'
import assert from 'node:assert/strict'
import { Controller } from '../lib/controller.mjs'

function textResponse(content) {
  return { content: content, reasoning: null, toolCalls: [], completion: null, usage: null, error: null }
}

function toolResponse(toolCall) {
  return { content: null, reasoning: null, toolCalls: [toolCall], completion: null, usage: null, error: null }
}

function makeProvider(responses) {
  let call = 0
  const seen = []
  const provider = {
    seen: seen,
    async invoke(options) {
      seen.push(options)
      const r = responses[Math.min(call, responses.length - 1)]
      call = call + 1
      return r
    }
  }
  return provider
}

test('Controller setPhase invokes onPhase when a callback is provided', () => {
  const phases = []
  const controller = new Controller({ provider: makeProvider([]), onPhase: (phase) => phases.push(phase) })
  controller.setPhase('explore')
  assert.deepEqual(phases, ['explore'])
  assert.equal(controller.phase, 'explore')
})

test('Controller setPhase tolerates a missing onPhase callback', async () => {
  const controller = new Controller({ provider: makeProvider([]) })
  // The canonical machine only moves idle -> explore -> diagnose (docs/sdlc-architecture.md).
  await controller.beginTask('task')
  controller.setPhase('diagnose')
  assert.equal(controller.phase, 'diagnose')
  assert.equal(controller.onPhase, undefined)
})

test('Controller cancel sets cancelRequested', () => {
  const controller = new Controller({ provider: makeProvider([]) })
  assert.equal(controller.cancelRequested, false)
  controller.cancel()
  assert.equal(controller.cancelRequested, true)
})

test('Controller record persists structured entries', () => {
  const controller = new Controller({ provider: makeProvider([]) })
  const entry = { type: 'phase', phase: 'explore' }
  controller.record(entry)
  const state = controller.getState()
  assert.equal(state.records.length, 1)
  assert.deepEqual(state.records[0], entry)
})

test('Given a cancelled Controller, When startRun runs, Then the explore loop returns no response and state is retained', async () => {
  const controller = new Controller({ provider: makeProvider([]) })
  controller.cancel()
  const response = await controller.startRun('task')
  assert.equal(response, null)
  const state = controller.getState()
  // The task was begun and stays available; no model call is made after cancellation.
  assert.equal(state.phase, 'explore')
  assert.ok(state.records.some((r) => r.type === 'task' && r.task === 'task'))
  assert.equal(controller.cancelRequested, true)
  const inference = state.records.filter((r) => r.type === 'inference')
  assert.equal(inference.length, 0)
})

test('Given a provider that inspects sources before concluding, When startRun runs, Then the diagnose content reaches messages and onMessage', async () => {
  const messages = []
  const controller = new Controller({
    // Explore must inspect workspace sources before a synthesis counts (issue #66).
    provider: makeProvider([
      toolResponse({ id: 't1', name: 'Read', arguments: JSON.stringify({ path: 'package.json' }) }),
      textResponse('explored findings'),
      textResponse('Substantive diagnosis report')
    ]),
    onMessage: (content) => messages.push(content)
  })
  const response = await controller.startRun('analyze the repo')
  assert.equal(response.content, 'Substantive diagnosis report')
  const state = controller.getState()
  assert.equal(state.phase, 'diagnose')
  assert.ok(state.messages.includes('Substantive diagnosis report'))
  assert.deepEqual(messages, ['Substantive diagnosis report'])
  const inference = state.records.filter((r) => r.type === 'inference')
  assert.equal(inference.length, 2)
  assert.equal(inference[1].content, 'Substantive diagnosis report')
  const diagnosis = state.records.filter((r) => r.type === 'diagnosis')
  assert.equal(diagnosis.length, 1)
  assert.equal(diagnosis[0].content, 'Substantive diagnosis report')
})

test('Given a provider whose explore requests a Read tool, When startRun runs, Then tool executions are recorded and the diagnose request embeds evidence', async () => {
  const provider = makeProvider([
    toolResponse({ id: 't1', name: 'Read', arguments: JSON.stringify({ path: 'package.json' }) }),
    textResponse('done')
  ])
  const controller = new Controller({ provider: provider })
  const response = await controller.startRun('read package.json')
  assert.equal(response.content, 'done')
  const state = controller.getState()
  const executions = state.records.filter((r) => r.type === 'tool_execution')
  assert.equal(executions.length, 1)
  assert.equal(executions[0].tool, 'Read')
  const lastInvoke = provider.seen[provider.seen.length - 1]
  const userMessage = lastInvoke.messages.find((m) => m.role === 'user')
  assert.ok(userMessage)
  assert.ok(userMessage.content.includes('"tool":"Read"'))
  assert.ok(userMessage.content.includes('"path":"package.json"'))
})
