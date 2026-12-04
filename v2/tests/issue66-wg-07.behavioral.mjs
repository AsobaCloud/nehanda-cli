import test from 'node:test'
import assert from 'node:assert/strict'
import { runSafetyCheckers } from '../lib/execution/verification.mjs'
test('WG-07 three safety checkers', () => {
  const results = runSafetyCheckers()
  assert.equal(results.length, 3)
  for (const r of results) {
    assert.equal(r.status, 0)
  }
})
