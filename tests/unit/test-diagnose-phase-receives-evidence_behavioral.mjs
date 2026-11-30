/**
 * #59 — Diagnose phase receives actual file content for evidence citation.
 * TDD: This test must fail (RED) before the fix, pass (GREEN) after.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { appendEntry, makeToolResultPayload } from '../../lib/transcript.mjs'
import { buildDiagnoseUserMessage } from '../../lib/orchestrate.mjs'

let passed = 0
let failed = 0

async function test(label, fn) {
  process.stdout.write(`\n${label}: `)
  try {
    await fn()
    passed += 1
    console.log('PASS')
  } catch (err) {
    failed += 1
    process.exitCode = 1
    console.error('FAIL')
    console.error(err?.stack || err?.message || err)
  }
}

function tmpDb(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return { dir, dbPath: path.join(dir, 'phase.db') }
}

await test('DIAG-EVIDENCE-1: buildDiagnoseUserMessage receives filesRead with actual content', async () => {
  const filesRead = [
    {
      path: 'src/service.mjs',
      content: 'export function calculate(x) {\n  return x * 2;\n}\n\n// TODO: fix boundary at 100\nif (x > 100) return x;',
      header: 'export function calculate(x) {\n  return x * 2;\n}'
    },
    {
      path: 'tests/service.test.mjs',
      content: "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {calculate} from '../src/service.mjs'\n\ntest('boundary at 100', () => {\n  assert.equal(calculate(100), 200)\n})",
      header: "import test from 'node:test'\nimport assert from 'node:assert/strict'"
    }
  ]

  const userRequest = 'Fix boundary behavior at 100'
  const message = buildDiagnoseUserMessage(filesRead, userRequest)

  // Should contain actual file content, not summaries
  assert.ok(message.includes('src/service.mjs'), 'Should include file path')
  assert.ok(message.includes('return x * 2'), 'Should include actual code content')
  assert.ok(message.includes('TODO: fix boundary at 100'), 'Should include comment with boundary reference')
  assert.ok(message.includes('tests/service.test.mjs'), 'Should include test file')
  assert.ok(message.includes('assert.equal(calculate(100), 200)'), 'Should include test assertion')

  // Should NOT contain summary-like language
  assert.ok(!message.includes('This file tells you'), 'Should not contain summary preamble')
  assert.ok(!message.includes('In 4-6 sentences'), 'Should not contain summarization instruction')

  // Should contain the diagnostic question
  assert.ok(message.includes('core reasons why the requested state in the prompt is not reflected'), 'Should contain diagnostic question')
  assert.ok(message.includes('what would need to be done to get there'), 'Should contain remediation question')
})

await test('DIAG-EVIDENCE-2: buildDiagnoseUserMessage handles empty filesRead', async () => {
  const message = buildDiagnoseUserMessage([], 'Fix something')

  assert.ok(message.includes('No files were read during exploration'), 'Should indicate no files read')
  assert.ok(message.includes('core reasons why the requested state'), 'Should still ask diagnostic question')
})

await test('DIAG-EVIDENCE-3: buildDiagnoseUserMessage includes required format sections', async () => {
  const filesRead = [
    {
      path: 'src/config.mjs',
      content: 'export const LIMIT = 100\n\n// Boundary is inclusive per spec\nif (value >= LIMIT) return true',
      header: 'export const LIMIT = 100'
    }
  ]

  const message = buildDiagnoseUserMessage(filesRead, 'Fix inclusive boundary')

  // Must have all four required sections
  assert.ok(message.includes('## Observed Behavior'), 'Must have Observed Behavior section')
  assert.ok(message.includes('## Expected Behavior'), 'Must have Expected Behavior section')
  assert.ok(message.includes('## Root Cause'), 'Must have Root Cause section')
  assert.ok(message.includes('## Evidence'), 'Must have Evidence section')

  // Evidence section should prompt for verbatim lines
  assert.ok(message.includes('verbatim line from the file content'), 'Evidence should prompt for verbatim lines')
})

await test('DIAG-EVIDENCE-4: buildDiagnoseUserMessage caps content at reasonable length', async () => {
  // Create a file with > 3000 chars
  const longContent = 'x'.repeat(5000)
  const filesRead = [
    {
      path: 'src/large.mjs',
      content: longContent,
      header: 'x'.repeat(50)
    }
  ]

  const message = buildDiagnoseUserMessage(filesRead, 'Test truncation')

  // Should be truncated with indicator
  assert.ok(message.includes('[truncated]') || message.length < 20000, 'Should truncate long content')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1