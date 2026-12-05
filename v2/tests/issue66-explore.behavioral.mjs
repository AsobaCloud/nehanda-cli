import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { shutdownLaya } from '../../lib/laya_sidecar.mjs'
import { Controller } from '../lib/controller.mjs'

test.after(shutdownLaya)

// A scripted provider drives real filesystem tools and real SQLite; it is a test
// harness driver, not model-quality acceptance evidence (the live TUI run is).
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

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66-explore-'))
  fs.writeFileSync(path.join(dir, 'alpha.mjs'), 'export const fact = "alpha shares datasets"\n')
  fs.writeFileSync(path.join(dir, 'beta.mjs'), 'export const fact = "beta restricts sharing rights"\n')
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('run', dir, 'idle')
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run('sess', 'run')
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { dir, db, cleanup }
}

function readTurn(file) {
  return { toolCalls: [{ id: 'c' + file, name: 'Read', arguments: JSON.stringify({ path: file }) }] }
}

test('real Read results enter the transcript and Jev, and exploration completes into Diagnose', async () => {
  const { dir, db, cleanup } = project()
  try {
    const provider = scriptedProvider([
      readTurn(path.join(dir, 'alpha.mjs')),
      readTurn(path.join(dir, 'beta.mjs')),
      { content: 'Evidence gathered.' },
      { content: 'Synthesis: alpha shares datasets; beta restricts sharing rights.', completion: 'stop' },
    ])
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir })
    await controller.startRun('What are the sharing rights?')
    const executions = db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_tool_execution'").all('run').map(row => JSON.parse(row.detail))
    const successful = executions.filter(item => item.result && !item.result.is_error)
    assert.equal(successful.length, 2)
    assert.ok(successiveObservationsInJev(db), 'source observations must be persisted in Jev')
    const complete = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_explore_complete'").get('run').detail)
    assert.ok(Number(complete.successful) >= 2)
    const diagnosis = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_diagnosis'").get('run').detail)
    assert.ok(diagnosis.content.includes('alpha') && diagnosis.content.includes('beta'))
    assert.equal(db.prepare('SELECT phase FROM conversations WHERE id = ?').get('run').phase, 'diagnose')
  } finally { cleanup() }
})

function successiveObservationsInJev(db) {
  const rows = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE conversation_id = ?").get('run')
  return rows.n >= 2
}

test('repeated failed reads across turns produce corrective feedback and then a recoverable blocker', async () => {
  const { dir, db, cleanup } = project()
  try {
    const missing = path.join(dir, 'missing.mjs')
    const provider = scriptedProvider([readTurn(missing)])
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir })
    await assert.rejects(controller.startRun('Read the missing source'), /blocked/i)
    const corrective = provider.requests.some(messages => messages.some(message => message.role === 'user' && message.content.includes('Change strategy')))
    assert.ok(corrective, 'the model must receive corrective feedback before the blocker')
    assert.equal(db.prepare('SELECT phase FROM conversations WHERE id = ?').get('run').phase, 'explore')
  } finally { cleanup() }
})

test('25 distinct productive requests are allowed without a forced handoff', async () => {
  const { dir, db, cleanup } = project()
  try {
    for (let i = 1; i <= 25; i++) fs.writeFileSync(path.join(dir, 'f' + i + '.mjs'), 'export const fact' + i + ' = "fact ' + i + '"\n')
    const turns = []
    for (let i = 1; i <= 25; i++) turns.push(readTurn(path.join(dir, 'f' + i + '.mjs')))
    turns.push({ content: 'All sources inspected.' })
    const provider = scriptedProvider(turns)
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir })
    await controller.startRun('Inspect every fact file')
    const complete = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_explore_complete'").get('run').detail)
    assert.ok(Number(complete.successful) >= 25)
  } finally { cleanup() }
})
