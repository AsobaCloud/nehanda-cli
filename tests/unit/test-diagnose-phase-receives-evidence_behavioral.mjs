/**
 * #59 — Diagnose phase receives actual source evidence (AC-1, AC-2, AC-3, AC-9).
 * TDD: Behavioral tests must fail (RED) before production implementation, pass (GREEN) after.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { appendEntry, makeAssistantPayload, makeToolResultPayload } from '../../lib/transcript.mjs'
import { buildDiagnoseUserMessage, extractFilesRead } from '../../lib/orchestrate.mjs'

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

  assert.ok(message.includes('src/service.mjs'), 'Should include file path')
  assert.ok(message.includes('return x * 2'), 'Should include actual code content')
  assert.ok(message.includes('TODO: fix boundary at 100'), 'Should include comment with boundary reference')
  assert.ok(message.includes('tests/service.test.mjs'), 'Should include test file')
  assert.ok(message.includes('assert.equal(calculate(100), 200)'), 'Should include test assertion')

  assert.ok(!message.includes('This file tells you'), 'Should not contain summary preamble')
  assert.ok(!message.includes('In 4-6 sentences'), 'Should not contain summarization instruction')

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

  assert.ok(message.includes('## Observed Behavior'), 'Must have Observed Behavior section')
  assert.ok(message.includes('## Expected Behavior'), 'Must have Expected Behavior section')
  assert.ok(message.includes('## Root Cause'), 'Must have Root Cause section')
  assert.ok(message.includes('## Evidence'), 'Must have Evidence section')
  assert.ok(message.includes('verbatim line from the file content'), 'Evidence should prompt for verbatim lines')
})

await test('DIAG-EVIDENCE-4 (AC-2): buildDiagnoseUserMessage preserves evidence beyond 3k, 6k, and 10k chars', async () => {
  const prefix = '// padding\n'.repeat(950) // > 10,000 chars
  const marker = 'export const LATE_BOUNDARY_DEFECT = "beyond-10k-chars";'
  const longContent = `${prefix}\n${marker}\nexport const TAIL = true;\n`
  const filesRead = [
    {
      path: 'src/large.mjs',
      content: longContent,
      header: '// padding'
    }
  ]

  const message = buildDiagnoseUserMessage(filesRead, 'Fix late boundary defect')

  assert.ok(message.includes(marker), 'Must NOT discard evidence beyond 3k/6k/10k characters')
  assert.ok(!message.slice(0, message.indexOf(marker)).includes('[truncated]'), 'Must not truncate before late causal evidence')
})

await test('DIAG-EVIDENCE-5 (AC-1/AC-2): extractFilesRead retains later targeted ranges of same file and Grep findings', async () => {
  const { dir, dbPath } = tmpDb('diag-ev-5-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(cwd, { recursive: true })
  const db = openStore(dbPath)
  const cid = 'diag-ev-5-conv'
  const sid = 'diag-ev-5-sess'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'explore')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  try {
    appendEntry(db, sid, 'assistant', makeAssistantPayload([
      { type: 'tool_use', id: 'grep-1', name: 'Grep', input: { pattern: 'checkLimit' } },
      { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'src/large.mjs', offset: 0, limit: 10 } },
      { type: 'tool_use', id: 'read-2', name: 'Read', input: { file_path: 'src/large.mjs', offset: 200, limit: 20 } },
    ]))
    appendEntry(db, sid, 'tool_result', makeToolResultPayload('grep-1', 'src/large.mjs:205:export function checkLimit(v) { return v > 100 }', false))
    appendEntry(db, sid, 'tool_result', makeToolResultPayload('read-1', 'Read src/large.mjs: 300 lines.\n---\n1\t// header', false))
    appendEntry(db, sid, 'tool_result', makeToolResultPayload('read-2', 'Read src/large.mjs: 300 lines.\n---\n205\texport function checkLimit(v) { return v > 100 }', false))

    const extracted = extractFilesRead(db, sid)
    const combined = extracted.map(f => `${f.path} ${f.range || ''} ${f.content}`).join('\n')

    assert.ok(combined.includes('205\texport function checkLimit(v) { return v > 100 }'), 'Later targeted Read range of same file must be retained')
    assert.ok(combined.includes('src/large.mjs:205:'), 'Grep finding must be retained in extracted evidence')
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
