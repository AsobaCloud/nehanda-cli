import test from 'node:test'
import assert from 'node:assert/strict'
import { confirmFixPending } from '../lib/workflow/machine.mjs'
test('WG-09 confirm fix', () => {
  assert.equal(confirmFixPending('confirm_fix'), true)
  assert.equal(confirmFixPending('verify'), false)
})
