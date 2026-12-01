#!/usr/bin/env node
/**
 * Behavioral RED/GREEN tests — Real-world live-run regressions (#59)
 *
 * Covers the concrete defects exposed by live OpenRouter + interactive session runs:
 * RW-1: Upgrading a pre-v4 DB where `events` lacks `session_id` migrates cleanly so
 *       `diagnose_dispatch_manifest` and `diagnosis_stagnant` persist without silent failure.
 * RW-2: `validateDiagnosisReport` accepts `file:line`: `verbatim line` citations when
 *       the referenced file is in the dispatch manifest AND the verbatim code appears
 *       in that file's manifest content + authoritative store (while still rejecting
 *       fabricated lines or citations attributed to a different file).
 * RW-3: Sending `"continue"` preserves the current task-cycle prompt (not `"continue"`)
 *       in `Task:` of the diagnose handoff and retry prompts (AC-3).
 * RW-4: Oversized evidence (>effective context budget, e.g. >100k chars across many
 *       irrelevant files + 1 relevant file) is bounded-selected in favor of task-relevant
 *       files (retaining full authoritative store), AND retry compaction (`buildJevSystem2Messages`)
 *       retains the `DIAGNOSE:` evidence message instead of dropping it behind retry messages.
 * RW-5: Reasoning-only / `finish_reason: 'length'` empty output does not trigger premature
 *       2-attempt stagnation; actionable truncation guidance + expanded budget recover diagnosis.
 * RW-6: Spinner progress strings avoid double-ellipsis (`……`) when rendered by `bin/nehanda-ui.mjs`.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore, closeStore } from '../../lib/store.mjs'
import { getPhase } from '../../lib/workflow.mjs'
import { appendEntry, makeUserPayload } from '../../lib/transcript.mjs'
import { buildJevSystem2Messages } from '../../lib/compact.mjs'
import {
  buildDiagnoseEvidenceMessage,
  recordDiagnoseDispatchManifest,
  validateDiagnosisReport,
  evaluateDiagnosisProgress,
} from '../../lib/sdlc-evidence.mjs'
import { setLayaPredictOverride, clearLayaPredictOverride } from '../../lib/laya.mjs'
import { startMockLlmServer, makeOpenAiTextChunks } from '../fixtures/mockLlmServer.mjs'

if (process.env.NEHANDA_TEST_TRANSPORT === 'fetch') {
  await import('../fixtures/anthropicFetchShim.mjs')
}
const { runUserTurn } = await import('../../lib/orchestrate.mjs')

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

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
    console.error(err?.message || err)
  }
}

await test('RW-1: openStore migrates legacy events table missing session_id so dispatch manifest persists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw1-'))
  const dbPath = path.join(dir, 'legacy.db')
  try {
    const db1 = openStore(dbPath)
    db1.exec(`DROP TABLE events; CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, event_type TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));`)
    closeStore(dbPath)

    const db2 = openStore(dbPath)
    db2.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES ('c1', ?, 'diagnose')").run(dir)
    db2.prepare("INSERT INTO sessions(session_id, conversation_id) VALUES ('s1', 'c1')").run()
    const cols = db2.prepare(`PRAGMA table_info(events)`).all().map(c => c.name)
    assert.ok(cols.includes('session_id'), `events table must migrate session_id column, got ${JSON.stringify(cols)}`)

    const auth = [{ id: 'read:a.mjs', kind: 'read', path: 'a.mjs', version: 'v1', content: 'return x > 10' }]
    recordDiagnoseDispatchManifest(db2, { conversationId: 'c1', sessionId: 's1' }, auth, [{ role: 'user', content: 'return x > 10' }])
    const row = db2.prepare(`SELECT detail FROM events WHERE conversation_id = 'c1' AND event_type = 'diagnose_dispatch_manifest'`).get()
    assert.ok(row, 'diagnose_dispatch_manifest event must persist on migrated legacy DB')
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('RW-2: validateDiagnosisReport accepts file:line backticked citations while enforcing file attribution & verbatim checks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw2-'))
  const dbPath = path.join(dir, 'db.sqlite')
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  const code = 'import { MAX } from "./limits.mjs"\nexport function validateQuota(used) {\n  return used < MAX_INCLUSIVE\n}\n'
  fs.writeFileSync(path.join(dir, 'src/validator.mjs'), code)
  const db = openStore(dbPath)
  setLayaPredictOverride(async () => ({
    answers: {
      causal_influence: { noul: 0.9 }, supports_evidence: { noul: 0.9 },
      sufficient: { noul: 0.9 }, contradiction: { noul: 0.02 },
    },
  }))
  try {
    const auth = [{ id: 'read:src/validator.mjs', kind: 'read', path: 'src/validator.mjs', range: 'full', version: 'v1', content: code }]
    const manifest = {
      dispatched: [{ id: 'read:src/validator.mjs', kind: 'read', path: 'src/validator.mjs', range: 'full', version: 'v1', fullIncluded: true, content: code }],
    }
    // Positive: qwen-style `- \`src/validator.mjs:3\`: \`return used < MAX_INCLUSIVE\``
    const valid = await validateDiagnosisReport(db, { cwd: dir }, [
      '## Observed Behavior',
      'validateQuota rejects 100 because strict < excludes MAX_INCLUSIVE.',
      '## Expected Behavior',
      'validateQuota must admit MAX_INCLUSIVE with <=.',
      '## Root Cause',
      'src/validator.mjs line 3 uses `<` instead of `<=`.',
      '## Evidence',
      '- `src/validator.mjs:3`: `return used < MAX_INCLUSIVE`',
    ].join('\n'), auth, manifest)
    assert.equal(valid.ok, true, `Expected file:line + backticked line to pass, got: ${valid.reason}`)

    // Negative: fabricated wrong file attribution (`src/other.mjs:3`: `return used < MAX_INCLUSIVE`) must fail
    const wrongFile = await validateDiagnosisReport(db, { cwd: dir }, [
      '## Observed Behavior',
      'validateQuota rejects 100.',
      '## Expected Behavior',
      'validateQuota admits 100.',
      '## Root Cause',
      'Comparison operator is strict.',
      '## Evidence',
      '- `src/other.mjs:3`: `return used < MAX_INCLUSIVE`',
    ].join('\n'), auth, manifest)
    assert.equal(wrongFile.ok, false, 'Citation naming a file absent from manifest must still be rejected')
  } finally {
    clearLayaPredictOverride()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('RW-3 & RW-5: "continue" preserves original task prompt and finish_reason:length does not stagnate on attempt 2', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw35-'))
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'MAP.md'), '# MAP\n- loader: src/loader.mjs\n')
  const targetCode = 'export function pickArtPath(e) {\n  return e.wrong_key || ""\n}\n'
  fs.writeFileSync(path.join(cwd, 'src/loader.mjs'), targetCode)
  const dbPath = path.join(dir, 'db.sqlite')
  const db = openStore(dbPath)
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES ('c1', ?, 'explore')").run(cwd)
  db.prepare("INSERT INTO sessions(session_id, conversation_id) VALUES ('s1', 'c1')").run()
  appendEntry(db, 's1', 'user', makeUserPayload('Fix pickArtPath in src/loader.mjs so loading_screen_path is returned'))
  appendEntry(db, 's1', 'tool_result', { _t: 'tool_result', tool_use_id: 'tu_1', content: `Read ${path.join(cwd, 'src/loader.mjs')}: 3 lines.\n---\n${targetCode}`, is_error: false }, 'tu_1')

  setLayaPredictOverride(async () => ({
    answers: {
      sufficient: { noul: 0.92 }, missing_required: { noul: 0.05 }, further_utility: { noul: 0.1 }, contradiction: { noul: 0.02 },
      causal_influence: { noul: 0.9 }, supports_evidence: { noul: 0.9 }, relevance: { noul: 0.9 },
    },
  }))

  const srv = await startMockLlmServer()
  // 1: explore complete
  srv.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  // 2: summarize
  srv.queueResponse(makeOpenAiTextChunks('loader.mjs returns e.wrong_key.'))
  // 3: diagnose attempt 1 -> reasoning-only finish_reason:length (raw 0 chars)
  srv.queueResponse(
    `data: ${JSON.stringify({ id: 'g1', model: 'm', choices: [{ delta: { reasoning: 'long analysis part 1' }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: 'g1', model: 'm', choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n` +
    'data: [DONE]\n\n'
  )
  // 4: diagnose attempt 2 -> ALSO reasoning-only finish_reason:length (raw 0 chars)
  srv.queueResponse(
    `data: ${JSON.stringify({ id: 'g2', model: 'm', choices: [{ delta: { reasoning: 'longer analysis part 2' }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: 'g2', model: 'm', choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n` +
    'data: [DONE]\n\n'
  )
  // 5: diagnose attempt 3 -> recovers cleanly once given brief-reasoning instruction & budget
  srv.queueResponse(makeOpenAiTextChunks([
    '## Observed Behavior',
    'pickArtPath reads wrong_key instead of loading_screen_path.',
    '## Expected Behavior',
    'pickArtPath should read loading_screen_path.',
    '## Root Cause',
    'src/loader.mjs accesses e.wrong_key instead of loading_screen_path.',
    '## Evidence',
    '- `  return e.wrong_key || ""`',
  ].join('\n')))
  // 6: create_issue -> halt without closing
  srv.queueResponse(makeOpenAiTextChunks('Issue summary prepared.'))

  try {
    const rt = {
      sessionId: 's1', conversationId: 'c1', cwd, runtimeDbPath: dbPath,
      settings: { permissions: { defaultMode: 'default' }, model_config: { provider: 'openai_compatible', custom_model_name: 'test-model', base_url: srv.baseUrl, api_key: 'k' } },
    }
    await runUserTurn(db, rt, 'continue', { println() {}, write() {}, ask: async () => 'n' })
    const manifestEv = db.prepare(`SELECT detail FROM events WHERE conversation_id = 'c1' AND event_type = 'diagnose_dispatch_manifest' ORDER BY id DESC LIMIT 1`).get()
    assert.ok(manifestEv, 'diagnose_dispatch_manifest must exist')
    const diagReq = srv.requests.filter(r => r.url.includes('/chat/completions') && !/File path:/.test(String(r.body?.messages?.[0]?.content))).slice(-2)[0]
    const reqText = JSON.stringify(diagReq?.body?.messages || [])
    assert.ok(reqText.includes('Fix pickArtPath in src/loader.mjs'), `DIAGNOSE must retain original task prompt instead of "Task: continue", got: ${reqText.slice(0, 500)}`)
    assert.equal(getPhase(db, 'c1'), 'create_issue', 'Two length-truncated reasoning attempts must recover on attempt 3 instead of stagnating on attempt 2')
  } finally {
    clearLayaPredictOverride()
    await srv.close()
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('RW-4: Oversized evidence selects task-relevant files within budget AND retry compaction preserves DIAGNOSE evidence', async () => {
  const evidenceItems = []
  for (let i = 1; i <= 10; i++) {
    evidenceItems.push({
      id: `read:src/noise_${i}.mjs`,
      kind: 'read',
      path: `src/noise_${i}.mjs`,
      range: 'full',
      version: 'v1',
      content: `// unrelated file ${i}\n` + 'export const n = ' + i + '\n' + 'x'.repeat(25000),
    })
  }
  evidenceItems.push({
    id: 'read:src/loader.mjs',
    kind: 'read',
    path: 'src/loader.mjs',
    range: 'full',
    version: 'v1',
    content: 'export function pickArtPath(entry) {\n  return entry.wrong_key || ""\n}\n',
  })

  const msg = buildDiagnoseEvidenceMessage(evidenceItems, 'Fix pickArtPath in src/loader.mjs so loading_screen_path is returned', { maxEvidenceChars: 50000 })
  assert.ok(msg.includes('src/loader.mjs'), 'Task-relevant evidence must be prioritized and included')
  assert.ok(msg.includes('return entry.wrong_key || ""'), 'Task-relevant code content must be preserved')
  assert.ok(msg.length <= 60000, `Bounded diagnose evidence selection must stay within configured evidence budget, got ${msg.length} chars`)

  // Retry compaction: when retry user message follows a large DIAGNOSE user message, buildJevSystem2Messages must retain DIAGNOSE evidence
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw4-'))
  const dbPath = path.join(dir, 'db.sqlite')
  const db = openStore(dbPath)
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES ('c1', ?, 'diagnose')").run(dir)
  db.prepare("INSERT INTO sessions(session_id, conversation_id) VALUES ('s1', 'c1')").run()
  const largeDiag = buildDiagnoseEvidenceMessage(evidenceItems, 'Fix pickArtPath in src/loader.mjs', { maxEvidenceChars: 80000 })
  const msgs = [
    { role: 'user', content: 'Fix pickArtPath in src/loader.mjs' },
    { role: 'user', content: largeDiag },
    { role: 'assistant', content: '[empty model response — raw 0 chars, finishReason length]' },
    { role: 'user', content: '[diagnose] Remains open: diagnosis not accepted' },
  ]
  try {
    const compacted = await buildJevSystem2Messages(db, { sessionId: 's1', conversationId: 'c1', cwd: dir }, msgs)
    const serialized = compacted.map(m => typeof m.content === 'string' ? m.content : '').join('\n')
    assert.ok(serialized.includes('EXPLORATION EVIDENCE:') && serialized.includes('return entry.wrong_key || ""'),
      'Compaction during diagnose retry must preserve the EXPLORATION EVIDENCE block rather than dropping it behind retry feedback')
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('RW-6: Spinner avoids double ellipsis (……) in rendered UI', () => {
  const uiSrc = fs.readFileSync(path.join(ROOT, 'bin/nehanda-ui.mjs'), 'utf8')
  const fnStart = uiSrc.indexOf('function Spinner(')
  const fnBody = uiSrc.slice(fnStart, uiSrc.indexOf('\n}', fnStart) + 2)
  assert.ok(!/verb \+ '…'/.test(fnBody) || /endsWith\(['"]…/.test(fnBody),
    'Spinner must not blindly append "…" to labels that already end in "…"')
})

console.log(`\n${passed} passed, ${failed} failed`)
