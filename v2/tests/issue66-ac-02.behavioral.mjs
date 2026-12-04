import test from 'node:test'
import assert from 'node:assert/strict'
import { runAgentLoop } from '../lib/loop.mjs'
import { TOOLS } from '../lib/tools/index.mjs'
const seen = []
let call = 0
const stubProvider = {
  async invoke({ messages }) {
    seen.push(messages)
    if (call++ === 0) return { content: null, reasoning: null, toolCalls: [{ id: 't1', name: 'Read', arguments: JSON.stringify({ path: 'package.json' }) }], completion: null, usage: null, error: null }
    return { content: 'done', reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null }
  }
}
test('AC-02 tool result return', async () => {
  const loop = await runAgentLoop({ task: 'read package.json', permittedTools: TOOLS, provider: stubProvider, maxIterations: 5 })
  assert.equal(loop.observations.length, 1)
  assert.equal(loop.observations[0].tool, 'Read')
  assert.ok(loop.observations[0].result.content.includes('nehanda'))
  assert.equal(loop.response.content, 'done')
  const toolMsgs = seen[1].filter((m) => m.role === 'tool')
  assert.equal(toolMsgs.length, 1)
  assert.ok(toolMsgs[0].content.includes('nehanda'))
})
