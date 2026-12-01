#!/usr/bin/env node
/**
 * AC-6 — Live-model acceptance:
 * 1) Nemotron via OpenRouter on a known-answer repository task
 * 2) Cross-file / late-evidence (>3k chars) repository task + additional supported model
 * Captures dispatched requests, final response, provenance, state transitions,
 * request counts, and autonomous recovery.
 *
 * Requires OPENROUTER_API_KEY and network access; exits cleanly as skipped when
 * OPENROUTER_API_KEY is unset.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { resolveOpenAiCompatKey } from '../../lib/auth.mjs'
import { runUserTurn } from '../../lib/orchestrate.mjs'
import { getPhase } from '../../lib/workflow.mjs'

function loadConfiguredAgent() {
  try {
    const p = path.join(os.homedir(), '.config', 'nehanda', 'agents.json')
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    return j.agents?.find(a => a.name === j.default_agent) || j.agents?.[0] || null
  } catch {
    return null
  }
}

const configuredAgent = loadConfiguredAgent()
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || resolveOpenAiCompatKey()
const OPENROUTER_BASE_URL = process.env.OPENROUTER_BASE_URL
  || (configuredAgent?.provider === 'openai_compatible' && configuredAgent?.endpoint ? configuredAgent.endpoint : null)
  || 'https://openrouter.ai/api/v1'
const NEMOTRON_MODEL = process.env.NEMOTRON_MODEL
  || (configuredAgent?.provider === 'openai_compatible' && configuredAgent?.model ? configuredAgent.model : null)
  || 'nvidia/nemotron-3.5-super-vl:free'
const SECOND_MODEL = process.env.OPENROUTER_SECOND_MODEL || 'qwen/qwen3-coder'

if (!OPENROUTER_API_KEY) {
  console.log('\nSKIPPED (AC-6): No OpenRouter API key found in env or nehanda-cli auth store.')
  process.exit(0)
}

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

function createStandardRepo(cwd) {
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.mkdirSync(path.join(cwd, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'docs/MAP.md'.replace('docs/', '')), '# MAP\n- boundary: src/boundary.mjs\n- tests: tests/boundary.test.mjs\n')
  fs.writeFileSync(path.join(cwd, 'src/boundary.mjs'), `export function checkBoundary(value) {
  if (value > 100) return true
  return false
}
`)
  fs.writeFileSync(path.join(cwd, 'tests/boundary.test.mjs'), `import assert from 'node:assert/strict'
import { checkBoundary } from '../src/boundary.mjs'
assert.equal(checkBoundary(100), true)
`)
}

function createCrossFileLateRepo(cwd) {
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.mkdirSync(path.join(cwd, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'MAP.md'), '# MAP\n- validator: src/validator.mjs\n- config: src/limits.mjs\n- test: tests/validator.test.mjs\n')
  fs.writeFileSync(path.join(cwd, 'src/limits.mjs'), `export const MAX_INCLUSIVE = 100\n`)
  const pad = Array.from({ length: 120 }, (_, i) => `// unrelated helper comment ${i + 1}: ${'x'.repeat(40)}`).join('\n')
  fs.writeFileSync(path.join(cwd, 'src/validator.mjs'), `import { MAX_INCLUSIVE } from './limits.mjs'\n${pad}\nexport function validateQuota(used) {\n  return used < MAX_INCLUSIVE\n}\n`)
  fs.writeFileSync(path.join(cwd, 'tests/validator.test.mjs'), `import assert from 'node:assert/strict'\nimport { validateQuota } from '../src/validator.mjs'\nassert.equal(validateQuota(100), true)\n`)
}

async function runLiveScenario({ label, model, setupRepo, taskPrompt, expectedCitation }) {
  const { dir, dbPath } = tmpDb(`live-${label}-`)
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(cwd, { recursive: true })
  setupRepo(cwd)

  const db = openStore(dbPath)
  const cid = `live-${label}-conv`
  const sid = `live-${label}-sess`
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid, cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  const rt = {
    sessionId: sid,
    conversationId: cid,
    cwd,
    runtimeDbPath: dbPath,
    settings: {
      permissions: { defaultMode: 'default' },
      model_config: {
        provider: 'openai_compatible',
        custom_model_name: model,
        base_url: OPENROUTER_BASE_URL,
        api_key: OPENROUTER_API_KEY,
      },
    },
  }

  const logs = []
  const io = {
    println(m) { logs.push(String(m || '')) },
    write() {},
    ask: async () => 'y',
    onToolStart(name, inp) { logs.push(`TOOL_START ${name} ${JSON.stringify(inp)}`) },
    onToolResult(name, _c, isErr) { logs.push(`TOOL_RESULT ${name} err=${!!isErr}`) },
  }

  try {
    await runUserTurn(db, rt, taskPrompt, io)

    const phases = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'phase' ORDER BY id`).all(cid).map(r => r.detail)
    const diagEvent = db.prepare(`SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'diagnosis_recorded' ORDER BY id DESC LIMIT 1`).get(cid)
    assert.ok(diagEvent, `${label}: diagnosis_recorded event must exist (final=${getPhase(db, cid)}, phases=${JSON.stringify(phases)}, logs=${JSON.stringify(logs.slice(-8))})`)
    const diag = JSON.parse(diagEvent.detail)
    assert.equal(diag.status, 'confirmed', `${label}: diagnosis must be confirmed`)
    assert.ok(expectedCitation.test(diag.diagnosis), `${label}: diagnosis must cite actual defect`)
    assert.ok(
      phases.includes('create_issue') && !phases.includes('idle'),
      `${label}: must reach create_issue autonomously during workflow, got final=${getPhase(db, cid)} (phases=${JSON.stringify(phases)})`
    )
    console.log(`  [${label}] model=${model} phases=${phases.join('->')} final=${getPhase(db, cid)}`)
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

await test('AC-6a: Nemotron via OpenRouter completes explore -> diagnose -> create_issue autonomously', async () => {
  await runLiveScenario({
    label: 'nemotron-standard',
    model: NEMOTRON_MODEL,
    setupRepo: createStandardRepo,
    taskPrompt: 'Fix checkBoundary in src/boundary.mjs so 100 is admitted per tests/boundary.test.mjs',
    expectedCitation: /value\s*>\s*100/,
  })
})

await test('AC-6b: Cross-file late-evidence (>3k chars) task with additional supported model', async () => {
  await runLiveScenario({
    label: 'cross-file-late',
    model: SECOND_MODEL,
    setupRepo: createCrossFileLateRepo,
    taskPrompt: 'Fix validateQuota in src/validator.mjs so MAX_INCLUSIVE (100) in src/limits.mjs is admitted per tests/validator.test.mjs',
    expectedCitation: /used\s*<\s*MAX_INCLUSIVE/,
  })
})

await test('AC-6c: Real session failure reproduction — large multi-file evidence, continue turn, and legacy events schema on Nemotron', async () => {
  const { dir, dbPath } = tmpDb('live-continue-large-')
  const cwd = path.join(dir, 'project')
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true })
  fs.mkdirSync(path.join(cwd, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'MAP.md'), '# MAP\n- loader: src/loader.mjs\n- test: tests/loader.test.mjs\n')
  const noiseBlock = Array.from({ length: 180 }, (_, i) => `export function noiseHelper_${i}(v) { return v + ${i} // ${'n'.repeat(45)} }`).join('\n')
  for (let f = 1; f <= 8; f++) {
    fs.writeFileSync(path.join(cwd, `src/module_${f}.mjs`), `// module ${f}\n${noiseBlock}\n`)
  }
  fs.writeFileSync(path.join(cwd, 'src/loader.mjs'), `export function pickArtPath(entry) {\n  if (!entry) return ''\n  return entry.wrong_key || ''\n}\n`)
  fs.writeFileSync(path.join(cwd, 'tests/loader.test.mjs'), `import assert from 'node:assert/strict'\nimport { pickArtPath } from '../src/loader.mjs'\nassert.equal(pickArtPath({ loading_screen_path: 'res://art.png' }), 'res://art.png')\n`)

  const db = openStore(dbPath)
  // Simulate an upgraded legacy session DB where events lacked session_id before openStore
  db.exec(`DROP TABLE events; CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, event_type TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));`)
  closeStore(dbPath)

  const db2 = openStore(dbPath)
  const cid = 'live-continue-large-conv'
  const sid = 'live-continue-large-sess'
  db2.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'explore')").run(cid, cwd)
  db2.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid, cid)

  // Seed initial user task + several bulky reads exceeding 140k chars before user says "continue"
  const { appendEntry, makeUserPayload, makeToolResultPayload } = await import('../../lib/transcript.mjs')
  appendEntry(db2, sid, 'user', makeUserPayload('Fix pickArtPath in src/loader.mjs so loading_screen_path is returned per tests/loader.test.mjs'))
  for (let f = 1; f <= 8; f++) {
    const p = path.join(cwd, `src/module_${f}.mjs`)
    appendEntry(db2, sid, 'tool_result', makeToolResultPayload(`call_noise_${f}`, `Read ${p}: 180 lines.\n---\n${fs.readFileSync(p, 'utf8')}`, false))
  }
  appendEntry(db2, sid, 'tool_result', makeToolResultPayload('call_loader', `Read ${path.join(cwd, 'src/loader.mjs')}: 4 lines.\n---\n${fs.readFileSync(path.join(cwd, 'src/loader.mjs'), 'utf8')}`, false))

  const logs = []
  const rt = {
    sessionId: sid,
    conversationId: cid,
    cwd,
    runtimeDbPath: dbPath,
    settings: {
      permissions: { defaultMode: 'default' },
      model_config: {
        provider: 'openai_compatible',
        custom_model_name: NEMOTRON_MODEL,
        base_url: OPENROUTER_BASE_URL,
        api_key: OPENROUTER_API_KEY,
      },
    },
  }
  const io = {
    println(m) { logs.push(String(m || '')) },
    write() {},
    ask: async () => 'n',
  }

  try {
    await runUserTurn(db2, rt, 'continue', io)
    const events = db2.prepare(`SELECT event_type, detail FROM events WHERE conversation_id = ? ORDER BY id`).all(cid)
    const manifestEv = events.find(e => e.event_type === 'diagnose_dispatch_manifest')
    assert.ok(manifestEv, 'AC-6c: diagnose_dispatch_manifest must be persisted in events even on upgraded legacy DB')
    const diagEv = events.find(e => e.event_type === 'diagnosis_recorded')
    assert.ok(diagEv, `AC-6c: must record grounded diagnosis across large evidence + continue turn (phase=${getPhase(db2, cid)}, logs=${JSON.stringify(logs.slice(-6))})`)
    const diag = JSON.parse(diagEv.detail)
    assert.match(diag.diagnosis, /wrong_key|loading_screen_path/)
    assert.ok(!JSON.stringify(manifestEv.detail).includes('Task: continue'), 'AC-6c: diagnose task must preserve original task rather than "continue"')
  } finally {
    closeStore(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
