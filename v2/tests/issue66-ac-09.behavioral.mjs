import test from 'node:test'
import assert from 'node:assert/strict'
import { runAgentLoop } from '../lib/loop.mjs'
import { TOOLS } from '../lib/tools/index.mjs'
let calls = 0
const stubProvider = {
  async invoke() {
    calls = calls + 1
    return { content: null, reasoning: null, toolCalls: [{ id: 't1', name: 'Read', arguments: JSON.stringify({ path: 'package.json' }) }], completion: null, usage: null, error: null }
  }
}
test('AC-09 cancellation', async () => {
  const loop = await runAgentLoop({ task: 't', permittedTools: TOOLS, provider: stubProvider, maxIterations: 5, isCancelled: () => calls >= 1 })
  assert.equal(loop.cancelled, true)
  assert.equal(loop.observations.length, 1)
})
