#!/usr/bin/env node
/**
 * Behavioral test: Laya System-1 must auto-warm the sidecar before the first real
 * prediction when the caller bypasses the entry-point `ensureLayaReady()` startup warm
 * (e.g. runUserTurn-driven flows, MCP subagent turns, library callers).
 *
 * Cold start loads the checkpoint (~seconds); the default per-request timeout
 * (LAYA_DEFAULT_TIMEOUT_MS = 250) is only safe against a *warm* model. Without the
 * lazy warm, the first real predict degrades to heuristics.
 */

import assert from 'node:assert'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { shutdownLaya, resetLayaSidecar } from '../../lib/laya_sidecar.mjs'
import { queryLaya, TYPE_QUESTIONS } from '../../lib/laya.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')

let passed = 0
let failed = 0

function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => {
      console.log(`✓ ${name}`)
      passed++
    })
    .catch(err => {
      console.error(`✗ ${name}`)
      console.error(`  ${err.stack || err.message}`)
      failed++
    })
}

console.log('Running Laya auto-warm behavioral tests...\n')

// AW-1: cold sidecar + default timeout → auto-warm must make the first real predict healthy
await test('AW-1: cold queryLaya auto-warms before first real predict and does not degrade', async () => {
  try {
    resetLayaSidecar()
    await shutdownLaya()
    const t0 = Date.now()
    const result = await queryLaya(
      'Implemented migrateStore for laya_jev_state schema in lib/store.mjs',
      TYPE_QUESTIONS,
    )
    const elapsed = Date.now() - t0
    assert.strictEqual(result.ok, true, `cold queryLaya failed: ${result.error}`)
    assert.strictEqual(
      result.degraded,
      false,
      `cold queryLaya must auto-warm then predict, got degraded=${result.degraded} error=${result.error}`,
    )
    assert.ok(elapsed < 60_000, `cold queryLaya took ${elapsed}ms, expected auto-warm + predict`)
  } finally {
    await shutdownLaya()
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
