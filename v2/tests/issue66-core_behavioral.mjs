import test from 'node:test'
import assert from 'node:assert/strict'
import { PHASES, canTransition, toolAdmissionForPhase } from '../lib/workflow/machine.mjs'
import { TOOLS } from '../lib/tools/index.mjs'
import { runAgentLoop } from '../lib/loop.mjs'

test('v2 core phase machine contract', () => {
  assert.deepEqual(PHASES, ['idle','explore','diagnose','create_issue','create_tests','planning','implement','verify','safety','confirm_fix','done'])
  assert.ok(canTransition('idle', 'explore'))
  assert.ok(!canTransition('explore', 'implement'))
})

test('v2 core explore tool admission', () => {
  assert.deepEqual([...toolAdmissionForPhase('explore')].sort(), ['Glob', 'Grep', 'Read'])
  assert.deepEqual(toolAdmissionForPhase('diagnose'), [])
})

test('v2 core loop executes tool calls and feeds results back', async () => {
  let call = 0
  const seen = []
  const stubProvider = {
    async invoke(options) {
      const messages = options.messages
      seen.push(messages)
      if (call++ === 0) {
        return {
          content: null,
          reasoning: null,
          toolCalls: [{ id: 't1', name: 'Read', arguments: JSON.stringify({ path: 'package.json' }) }],
          completion: null,
          usage: null,
          error: null
        }
      }
      return { content: 'final answer', reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null }
    }
  }
  const loop = await runAgentLoop({ task: 'read package.json', permittedTools: TOOLS, provider: stubProvider, maxIterations: 5 })
  assert.equal(loop.observations.length, 1)
  assert.equal(loop.observations[0].tool, 'Read')
  assert.ok(loop.observations[0].result.content.includes('nehanda'))
  assert.ok(seen[1].some((m) => m.role === 'tool' && m.content.includes('nehanda')))
  assert.equal(loop.response.content, 'final answer')
})
