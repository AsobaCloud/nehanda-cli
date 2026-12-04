import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { runAgentLoop } from '../lib/loop.mjs'
import { TOOLS } from '../lib/tools/index.mjs'
import { canUseTool } from '../lib/execution/permissions.mjs'
const permitted = TOOLS.filter((t) => canUseTool(t.name, 'explore'))
const stubProvider = { async invoke() { return { content: null, reasoning: null, toolCalls: [{ id: 't1', name: 'Write', arguments: JSON.stringify({ path: 'evil.txt' }) }], completion: null, usage: null, error: null } } }
test('AC-11 unauthorized mutation', async () => {
  assert.equal(canUseTool('Write', 'explore'), false)
  let err = null
  try { await runAgentLoop({ task: 't', permittedTools: permitted, provider: stubProvider, maxIterations: 2 }) } catch (e) { err = e }
  assert.ok(err)
  assert.ok(err.message.includes('Tool not permitted: Write'))
  assert.equal(fs.existsSync('evil.txt'), false)
})
