import test from 'node:test'
import assert from 'node:assert/strict'
import { runRegressionTests } from '../lib/execution/verification.mjs'
test('WG-06 GREEN verification entry point', () => {
  assert.equal(typeof runRegressionTests, 'function')
})
