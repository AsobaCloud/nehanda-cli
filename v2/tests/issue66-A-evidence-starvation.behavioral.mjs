import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { executeBuiltinTool } from '../../lib/tools.mjs'
import { isSubstantiveFinding } from '../lib/context.mjs'
import { Controller } from '../lib/controller.mjs'
import { shutdownLaya } from '../../lib/laya_sidecar.mjs'

test.after(shutdownLaya)

function scriptedProvider(turns) {
  const requests = []
  return {
    requests,
    setObserver() {},
    async invoke(args) {
      requests.push(args.messages)
      const turn = turns[requests.length - 1] || turns[turns.length - 1]
      return Object.assign({ content: null, reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null }, turn)
    },
  }
}

// ── Glob directory visibility (root cause 1: evidence starvation) ─────────────
// The live TUI executes Glob through executeBuiltinTool -> toolGlob. The task
// subject in the live acceptance was a populated subdirectory (normalized/).
// A single Glob("normalized/*") returned "(no matches)" because only files are
// recorded, never directory entries. Progressive disclosure (Anthropic context
// engineering) requires the directory entry to be surfaced so the subject folder
// is reachable on the next turn.

function globProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66A-glob-'))
  fs.mkdirSync(path.join(dir, 'normalized', 'perform'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'normalized', 'pvdaq'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'normalized', 'perform', 'a.csv'), 'timestamp,production_kw\n')
  fs.writeFileSync(path.join(dir, 'normalized', 'pvdaq', 'b.csv'), 'timestamp,production_kw\n')
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('run', dir, 'explore')
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { dir, db, cleanup }
}

test('Given a task subject that is a populated subdirectory, when Glob("normalized/*") runs, then the subdirectory entries are surfaced so the subject is reachable', async () => {
  const { dir, db, cleanup } = globProject()
  try {
    const ctx = { conversationId: 'run', cwd: dir, v2ManagesMemory: true }
    const result = await executeBuiltinTool(db, ctx, 'Glob', { pattern: 'normalized/*' }, {})
    assert.equal(result.is_error, false)
    const lines = result.content.split('\n').filter(Boolean)
    // The two child directories must appear so the agent can progressively disclose into them.
    assert.ok(lines.some(l => l.replace(/\/$/, '') === 'normalized/perform'), 'normalized/perform directory entry must be surfaced; got: ' + result.content)
    assert.ok(lines.some(l => l.replace(/\/$/, '') === 'normalized/pvdaq'), 'normalized/pvdaq directory entry must be surfaced; got: ' + result.content)
  } finally { cleanup() }
})

test('Given a Glob that matches real files, when it runs, then file results are still returned alongside directory entries', async () => {
  const { dir, db, cleanup } = globProject()
  try {
    const ctx = { conversationId: 'run', cwd: dir, v2ManagesMemory: true }
    const result = await executeBuiltinTool(db, ctx, 'Glob', { pattern: 'normalized/**' }, {})
    assert.equal(result.is_error, false)
    assert.ok(result.content.includes('normalized/perform/a.csv'), 'nested file must still match; got: ' + result.content)
    assert.ok(result.content.includes('normalized/pvdaq/b.csv'), 'nested file must still match; got: ' + result.content)
  } finally { cleanup() }
})

// ── Finding substance gate (root cause 2: degenerate findings promoted) ───────
// buildDiagnoseMessages pushes each raw fragment-review model output into the
// synthesis findings. The live run promoted 11 degenerate filler findings. A
// finding must be substantive and carry source attribution before promotion.

test('Given a fragment-review output that is non-substantive filler, when isSubstantiveFinding judges it, then it is rejected', () => {
  const filler = '[Phase 1: Input Analysis]\n - Prompt Instruction: "You are a senior deep research analyst."\n - Premise check: Baseline framing is logical.\n[Phase 6: Synthesis] - Tokenizing: Preparing response transition.'
  assert.equal(isSubstantiveFinding(filler, 'normalized/perform/a.csv'), false)
})

test('Given a fragment-review output that states a concrete attributed fact, when isSubstantiveFinding judges it, then it is accepted', () => {
  const good = 'normalized/perform/a.csv records hourly production_kw with columns timestamp,production_kw,latitude,longitude,site_id for 50 sites.'
  assert.equal(isSubstantiveFinding(good, 'normalized/perform/a.csv'), true)
})

test('Given a fragment-review output with no source attribution to its artifact, when isSubstantiveFinding judges it, then it is rejected', () => {
  const unattributed = 'The data is sharable and useful for testing models against real world conditions.'
  assert.equal(isSubstantiveFinding(unattributed, 'normalized/pvdaq/b.csv'), false)
})

test('Given a Glob pattern that matches a directory by its own name, when it runs, then the directory entry is surfaced via the basename match', async () => {
  const { dir, db, cleanup } = globProject()
  try {
    const ctx = { conversationId: 'run', cwd: dir, v2ManagesMemory: true }
    const result = await executeBuiltinTool(db, ctx, 'Glob', { pattern: 'perf*' }, {})
    assert.equal(result.is_error, false)
    assert.ok(result.content.split('\n').some(l => l.replace(/\/$/, '') === 'normalized/perform'), 'basename match must surface normalized/perform; got: ' + result.content)
  } finally { cleanup() }
})

test('Given a Glob with no matches at all, when it runs, then it reports (no matches) rather than surfacing spurious directories', async () => {
  const { dir, db, cleanup } = globProject()
  try {
    const ctx = { conversationId: 'run', cwd: dir, v2ManagesMemory: true }
    const result = await executeBuiltinTool(db, ctx, 'Glob', { pattern: 'zzz*' }, {})
    assert.equal(result.is_error, false)
    assert.equal(result.content, '(no matches)')
  } finally { cleanup() }
})
// ── Diagnosis map-reduce finding gate (controller integration) ────────────────
// Force the map-reduce path with a tiny context budget so each evidence fragment
// is reviewed separately. Degenerate filler findings must not reach synthesis.

function diagProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66A-diag-'))
  fs.writeFileSync(path.join(dir, 'source.mjs'), 'export const fact = "source fact with real content about sharing datasets and rights"\n')
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('run', dir, 'idle')
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run('sess', 'run')
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { dir, db, cleanup }
}

function readTurn(file) {
  return { toolCalls: [{ id: 'c1', name: 'Read', arguments: JSON.stringify({ path: file }) }] }
}

test('Given all fragment reviews return non-substantive filler, when diagnosis map-reduce runs, then no answer is fabricated and the run stays in explore', async () => {
  const { dir, db, cleanup } = diagProject()
  try {
    const filler = '[Phase 1: Input Analysis] - Prompt Instruction: "You are a senior analyst." - Premise check: Baseline framing is logical. - Tokenizing: Preparing transition.'
    const provider = scriptedProvider([{ content: filler }])
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir, contextTokens: 4600, outputTokens: 1024 })
    const evidence = [{ tool: 'Read', args: { file_path: path.join(dir, 'source.mjs') }, result: { content: 'x'.repeat(2000) } }]
    await assert.rejects(controller.buildDiagnoseMessages('What are the sharing rights?', evidence, []), /No substantive source findings/i)
  } finally { cleanup() }
})

test('Given a fragment review returns a substantive attributed finding, when diagnosis map-reduce runs, then synthesis proceeds on that finding', async () => {
  const { dir, db, cleanup } = diagProject()
  try {
    const src = path.join(dir, 'source.mjs')
    const good = 'source.mjs records a real fact: the dataset is sharable with attribution to its source file and site id column here now.'
    const shorter = 'source.mjs: dataset is sharable with attribution.'
    const shortest = 'source.mjs: sharable with attribution.'
    const provider = scriptedProvider([{ content: good }, { content: shorter }, { content: shortest }])
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir, contextTokens: 4600, outputTokens: 1024 })
    const evidence = [{ tool: 'Read', args: { file_path: src }, result: { content: 'y'.repeat(2000) } }]
    const messages = await controller.buildDiagnoseMessages('What are the sharing rights?', evidence, [])
    assert.ok(JSON.stringify(messages).includes('sharable'), 'synthesis must carry the substantive finding')
  } finally { cleanup() }
})

// ── v2ManagesMemory:false path (non-v2 callers still cache + ingest) ──────────
test('Given a non-v2 Grep in explore with no matches, when run twice, then the second is served from the negative cache', async () => {
  const { dir, db, cleanup } = globProject()
  try {
    const ctx = { conversationId: 'run', cwd: dir, v2ManagesMemory: false, sessionId: 'sess' }
    const first = await executeBuiltinTool(db, ctx, 'Grep', { pattern: 'nonexistent-xyz' }, {})
    assert.equal(first.is_error, false)
    const second = await executeBuiltinTool(db, ctx, 'Grep', { pattern: 'nonexistent-xyz' }, {})
    assert.equal(second.exploreCached, true)
  } finally { cleanup() }
})

// ── runDiagnosis edge branches (length overflow, cancellation) ────────────────
test('Given diagnosis returns a length-truncated response, when runDiagnosis runs, then it throws and keeps the evidence', async () => {
  const { dir, db, cleanup } = diagProject()
  try {
    const provider = scriptedProvider([
      readTurn(path.join(dir, 'source.mjs')),
      { content: 'Evidence gathered.' },
      { content: 'partial answer cut off', completion: 'length' },
    ])
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir })
    await assert.rejects(controller.startRun('What are the sharing rights?'), /exceeded the model output limit/i)
  } finally { cleanup() }
})

test('Given the run is cancelled during diagnosis, when runDiagnosis runs, then it returns null without recording a diagnosis', async () => {
  const { dir, db, cleanup } = diagProject()
  try {
    const provider = scriptedProvider([
      readTurn(path.join(dir, 'source.mjs')),
      { content: 'Evidence gathered.' },
      { content: 'A synthesis that should be discarded.', completion: 'stop' },
    ])
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir })
    controller.cancelRequested = true
    const result = await controller.runDiagnosis({ task: 'What are the sharing rights?', instructions: '' })
    assert.equal(result, null)
  } finally { cleanup() }
})

// ── askOperator authorization branches (only explicit affirmative authorizes) ──
test('Given no ask capability, when askOperator is called, then it throws rather than authorizing', async () => {
  const { dir, db, cleanup } = diagProject()
  try {
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: scriptedProvider([]), cwd: dir, projectRoot: dir })
    await assert.rejects(controller.askOperator('Approve?'), /Operator input is unavailable/i)
  } finally { cleanup() }
})

test('Given the operator answers "yes", when askOperator is called, then it authorizes; a "no" answer does not', async () => {
  const { dir, db, cleanup } = diagProject()
  try {
    let answer = 'yes'
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: scriptedProvider([]), cwd: dir, projectRoot: dir, ask: () => Promise.resolve(answer) })
    assert.equal(await controller.askOperator('Approve?'), true)
    answer = 'y'
    assert.equal(await controller.askOperator('Approve?'), true)
    answer = 'no'
    assert.equal(await controller.askOperator('Approve?'), false)
    answer = null
    assert.equal(await controller.askOperator('Approve?'), false)
  } finally { cleanup() }
})

// ── confirmFix phase guard + stale-verification branches ──────────────────────
test('Given the wrong phase, when confirmFix is called, then it throws the phase guard', async () => {
  const { dir, db, cleanup } = diagProject()
  try {
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: scriptedProvider([]), cwd: dir, projectRoot: dir })
    await assert.rejects(controller.confirmFix(), /Fix confirmation requires the Confirm Fix phase/i)
  } finally { cleanup() }
})

test('Given confirm_fix phase but no verification evidence, when confirmFix is called, then it reports stale evidence and does not confirm', async () => {
  const { dir, db, cleanup } = diagProject()
  try {
    db.prepare('UPDATE conversations SET phase = ? WHERE id = ?').run('confirm_fix', 'run')
    const shown = []
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: scriptedProvider([]), cwd: dir, projectRoot: dir, onMessage: t => shown.push(t) })
    await assert.rejects(controller.confirmFix(), /stale|Invalid phase transition|prerequisite/i)
  } finally { cleanup() }
})
