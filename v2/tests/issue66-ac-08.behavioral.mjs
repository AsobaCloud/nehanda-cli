import test from 'node:test'
import assert from 'node:assert/strict'
import { runAgentLoop } from '../lib/loop.mjs'
import { TOOLS } from '../lib/tools/index.mjs'
const stubProvider = { async invoke() { return { content: 'The answer is 42', reasoning: 'internal reasoning...', toolCalls: [], completion: 'stop', usage: null, error: null } } }
test('AC-08 reasoning separation', async () => {
  const loop = await runAgentLoop({ task: 't', permittedTools: TOOLS, provider: stubProvider, maxIterations: 2 })
  assert.equal(loop.response.reasoning, 'internal reasoning...')
  assert.equal(loop.response.content, 'The answer is 42')
  assert.notEqual(loop.response.reasoning, loop.response.content)
})
