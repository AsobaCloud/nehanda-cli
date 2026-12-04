import test from 'node:test'
import assert from 'node:assert/strict'
import { toolAdmissionForPhase } from '../lib/workflow/machine.mjs'
import { canUseTool } from '../lib/execution/permissions.mjs'
test('WG-02 explore before implementation', () => {
  assert.deepEqual([...toolAdmissionForPhase('explore')].sort(), ['Glob', 'Grep', 'Read'])
  assert.equal(canUseTool('Write', 'explore'), false)
  assert.equal(canUseTool('Read', 'explore'), true)
  assert.equal(canUseTool('Write', 'idle'), false)
})
