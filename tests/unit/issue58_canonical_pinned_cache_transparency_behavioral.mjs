import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openStore, closeStore, getPinnedContextBlocks } from '../../lib/store.mjs'
import { executeBuiltinTool } from '../../lib/tools.mjs'
import * as instructions from '../../lib/instructions.mjs'
import { setPhase } from '../../lib/workflow.mjs'
import { selectTrailingMessages, compactWithJev, formatEvidenceBlock } from '../../lib/compact.mjs'
import * as ui from '../../lib/ui.mjs'

let passed = 0, failed = 0
function test(name, fn) {
  return Promise.resolve().then(fn).then(() => { console.log('✓ ' + name); passed++ })
    .catch(err => { console.log('✗ ' + name); console.log('  ' + (err && err.message ? err.message : err)); failed++ })
}

function mkEnv(phase = 'explore') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iss58-'))
  const dbPath = path.join(dir, 'db.sqlite')
  const db = openStore(dbPath)
  const cid = `c-${Math.random().toString(36).slice(2)}`
  const sid = `s-${Math.random().toString(36).slice(2)}`
  db.prepare(`INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)`).run(cid, dir, phase)
  db.prepare(`INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)`).run(sid, cid)
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# AGENTS.md: Core Mandates\n1. NO CODE WITHOUT GITHUB ISSUE\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'docs', 'MAP.md'), '# MAP\nrouter: index.mjs\n', 'utf8')
  return { dir, dbPath, db, cid, sid, cleanup: () => { closeStore(dbPath); fs.rmSync(dir, { recursive: true, force: true }) } }
}

const io = { println() {}, write() {}, ask: async () => 'y', spinner: null }

console.log('--- Issue #58 Best-Practice Behavioral Tests (RED) ---')

// T-58-1 (AC-1): Built-in Immutable Core Engine Prompt (Goose / Aider Standard)
await test('T-58-1 (AC-1): loadInstructions returns DEFAULT_CORE_PROMPT even in empty directory', () => {
  assert.ok(typeof instructions.DEFAULT_CORE_PROMPT === 'string' && instructions.DEFAULT_CORE_PROMPT.length > 50, 'DEFAULT_CORE_PROMPT must be exported as a non-empty string')
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iss58-empty-'))
  try {
    const res = instructions.loadInstructions(emptyDir)
    assert.ok(res.content.includes(instructions.DEFAULT_CORE_PROMPT), 'Core engine prompt must be active even with zero files in workspace')
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true })
  }
})

// T-58-2 (AC-2): Immutable Task Anchor & Dynamic Token Budget (Letta / MemGPT Core Memory)
await test('T-58-2 (AC-2): selectTrailingMessages preserves initial task prompt across multiple continue turns', () => {
  const messages = [
    { role: 'user', content: 'review issue #158 in this repo and take it to completion' },
    { role: 'assistant', content: 'Starting review' },
    { role: 'user', content: 'continue' },
    { role: 'assistant', content: 'Still working' },
    { role: 'user', content: 'continue' },
    { role: 'assistant', content: 'Still working 2' },
    { role: 'user', content: 'continue' },
    { role: 'assistant', content: 'Still working 3' },
  ]
  const trailing = selectTrailingMessages(messages, { maxTokens: 16000 })
  const firstUser = trailing.find(m => m.role === 'user')
  assert.ok(firstUser, 'Must contain a user message')
  assert.match(firstUser.content, /issue #158/, 'Initial task prompt must be anchored and never evicted')
})

// T-58-3 (AC-3): Non-Destructive Observation Boundaries (SWE-agent Standard)
await test('T-58-3 (AC-3): compactWithJev preserves 5,000-char tool payloads; head+tail on oversized', () => {
  const midOutput = 'LOG ENTRY: ' + 'valid data '.repeat(300) // ~3300 chars
  const messages = [
    { role: 'user', content: 'run diagnostic' },
    { role: 'assistant', content: 'executing' },
    { role: 'tool', content: midOutput },
  ]
  const out = compactWithJev(messages, null, [])
  const toolMsg = out.find(m => m.role === 'tool')
  assert.ok(toolMsg, 'Must retain tool message')
  assert.ok(!toolMsg.content.includes('... [truncated'), '5,000-char tool payload must not be chopped to 280 chars')
})

// T-58-4 (AC-4): High-Fidelity Evidence Retrieval (Letta Archival / Recall Standard)
await test('T-58-4 (AC-4): formatEvidenceBlock preserves 800-char actionable evidence content', () => {
  const longBody = 'CRITICAL CODE LOGIC '.repeat(40) // 800 chars
  const evidence = [
    { via: 'mem', id: 'm1', title: 'test-evidence', content: longBody }
  ]
  const block = formatEvidenceBlock(evidence)
  assert.ok(!block.includes('... [truncated'), 'Actionable evidence must not be sliced to 160 chars')
  assert.ok(block.includes('CRITICAL CODE LOGIC '.repeat(30)), 'Must preserve substantial code body')
})

// T-58-5 (AC-5): Canonical Invariant Pinning & Unified Deduplication
await test('T-58-5 (AC-5): Read of AGENTS.md auto-pins and persists cache across explore -> diagnose', async () => {
  const env = mkEnv('explore')
  try {
    const ctx = { cwd: env.dir, conversationId: env.cid, sessionId: env.sid, settings: {} }
    const first = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'AGENTS.md' }, io)
    assert.equal(first.is_error, false)

    const pinned = getPinnedContextBlocks(env.db, env.sid)
    const agentsBlock = pinned.find(b => b.key === 'canonical_doc:AGENTS.md')
    assert.ok(agentsBlock, 'AGENTS.md must be pinned in pinned_context_blocks')

    // Transition to diagnose
    env.db.prepare(`INSERT INTO events(conversation_id, event_type, detail) VALUES (?, 'exploration_complete', ?)`).run(env.cid, JSON.stringify({ sufficient: true, files: ['AGENTS.md'] }))
    const advanced = setPhase(env.db, env.cid, 'diagnose', 'test')
    assert.equal(advanced, true)

    // Second read in diagnose must be rejected by unified cache
    const second = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'AGENTS.md' }, io)
    assert.equal(second.is_error, true)
    assert.match(second.content, /already read/i)
  } finally {
    env.cleanup()
  }
})

// T-58-6 (AC-6): Transparent Tool Call UI (Goose UI Standard)
await test('T-58-6 (AC-6): formatToolCallCard renders Goose-like structured card with command and output', () => {
  assert.equal(typeof ui.formatToolCallCard, 'function', 'formatToolCallCard must be exported from lib/ui.mjs')
  const card = ui.formatToolCallCard('Bash', { command: 'git status --short' }, 'M lib/tools.mjs\n?? test.js', false, 120)
  assert.ok(card.includes('▸ Bash') || card.includes('⚙ Bash'), 'Must show tool header')
  assert.ok(card.includes('git status --short'), 'Must show full command/arguments')
  assert.ok(card.includes('M lib/tools.mjs'), 'Must preserve output lines')
})

console.log(`\nResults: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
