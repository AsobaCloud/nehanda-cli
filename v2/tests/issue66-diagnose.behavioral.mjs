import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { shutdownLaya } from '../../lib/laya_sidecar.mjs'
import { Controller } from '../lib/controller.mjs'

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

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66-diagnose-'))
  fs.writeFileSync(path.join(dir, 'source.mjs'), 'export const fact = "source fact"\n')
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

test('an empty synthesis is not a pass: the run returns to Explore and retains its evidence', async () => {
  const { dir, db, cleanup } = project()
  try {
    const provider = scriptedProvider([
      readTurn(path.join(dir, 'source.mjs')),
      { content: 'Evidence gathered.' },
      { content: null, completion: 'stop' },
    ])
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir })
    await controller.startRun('What does the source establish?')
    assert.equal(db.prepare('SELECT phase FROM conversations WHERE id = ?').get('run').phase, 'explore')
    const diagnosis = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_diagnosis'").get('run').detail)
    assert.equal(diagnosis.content, null)
    const observations = db.prepare("SELECT COUNT(*) AS n FROM events WHERE conversation_id = ? AND event_type = 'v2_tool_execution'").get('run').n
    assert.ok(observations >= 1, 'collected evidence must remain available after the retry')
  } finally { cleanup() }
})

test('provider reasoning stays separate from the answer shown to the operator', async () => {
  const { dir, db, cleanup } = project()
  try {
    const provider = scriptedProvider([
      readTurn(path.join(dir, 'source.mjs')),
      { content: 'Evidence gathered.' },
      { content: 'The source establishes one fact.', reasoning: 'Internal reasoning trace', completion: 'stop' },
    ])
    const shown = []
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir, onMessage: text => shown.push(text) })
    await controller.startRun('What does the source establish?')
    assert.equal(shown.join('\n').includes('Internal reasoning trace'), false)
    assert.ok(shown.join('\n').includes('The source establishes one fact.'))
    const diagnosis = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_diagnosis'").get('run').detail)
    assert.equal(diagnosis.content, 'The source establishes one fact.')
    assert.equal(diagnosis.reasoning, 'Internal reasoning trace')
    assert.equal(db.prepare('SELECT phase FROM conversations WHERE id = ?').get('run').phase, 'diagnose')
  } finally { cleanup() }
})
