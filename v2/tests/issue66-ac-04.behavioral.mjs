import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { ingestObservation, retrieveEvidence } from '../lib/memory/jev.mjs'
import { openStore, closeStore } from '../../lib/store.mjs'
import { heuristicAnswers } from '../../lib/laya.mjs'
function fakePredict(input, questions) { return { answers: heuristicAnswers(questions, input) } }
test('AC-04 memory retrieval', async () => {
  const dbPath = path.join(os.tmpdir(), 'issue66-ac-04-' + Date.now() + '.db')
  const db = openStore(dbPath)
  db.prepare(`INSERT INTO conversations(id, project_dir) VALUES (?, ?)`).run('c1', '/tmp/proj')
  db.prepare(`INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)`).run('s1', 'c1')
  try {
    const obs = { sessionId: 's1', conversationId: 'c1', text: 'The package.json declares a package named nehanda', title: 'Read package.json', provenance: 'tool', filePaths: ['package.json'], layaOpts: { predict: fakePredict } }
    const res = await ingestObservation(db, obs)
    assert.ok(res.node)
    const result = await retrieveEvidence(db, 'The package.json declares a package named nehanda', { layaOpts: { predict: fakePredict } })
    assert.ok(result.evidence.length >= 1)
    assert.ok(result.evidence.some((e) => String(e.content).includes('nehanda')))
  } finally {
    closeStore(dbPath)
  }
})
