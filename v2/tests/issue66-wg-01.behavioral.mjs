import test from 'node:test'
import assert from 'node:assert/strict'
import { PHASES, canTransition } from '../lib/workflow/machine.mjs'
test('WG-01 eleven-phase state machine', () => {
  assert.deepEqual(PHASES, ['idle','explore','diagnose','create_issue','create_tests','planning','implement','verify','safety','confirm_fix','done'])
  assert.ok(canTransition('idle', 'explore'))
  assert.ok(!canTransition('explore', 'implement'))
  assert.ok(!canTransition('done', 'idle'))
})
