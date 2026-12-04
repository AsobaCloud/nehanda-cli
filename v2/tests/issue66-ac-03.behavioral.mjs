import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { ingestObservation } from '../lib/memory/jev.mjs'
import { openStore, closeStore } from '../../lib/store.mjs'
import { heuristicAnswers } from '../../lib/laya.mjs'
function fakePredict(input, questions) { return { answers: heuristicAnswers(questions, input) } }
test('AC-03 observation ingestion', async () => {
  const dbPath = path.join(os.tmpdir(), 'issue66-ac-03-' + Date.now() + '.db')
  const db = openStore(dbPath)
  db.prepare(`INSERT INTO conversations(id, project_dir) VALUES (?, ?)`).run('c1', '/tmp/proj')
  db.prepare(`INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)`).run('s1', 'c1')
  try {
    const res = await ingestObservation(db, { sessionId: 's1', conversationId: 'c1', text: 'Observed package.json content', title: 'Read package.json', provenance: 'tool', filePaths: ['package.json'], layaOpts: { predict: fakePredict } })
    assert.ok(res.node)
    const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(res.node.id)
    assert.ok(row)
    assert.equal(row.content, 'Observed package.json content')
  } finally {
    closeStore(dbPath)
  }
})
