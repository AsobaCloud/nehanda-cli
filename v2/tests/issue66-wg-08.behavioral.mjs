import test from 'node:test'
import assert from 'node:assert/strict'
import { MIN_BRANCH_COVERAGE, findCoverageRunner } from '../lib/execution/verification.mjs'
test('WG-08 coverage', () => {
  assert.equal(MIN_BRANCH_COVERAGE, 70)
  const runner = findCoverageRunner()
  assert.ok(runner === null || typeof runner === 'string')
})
