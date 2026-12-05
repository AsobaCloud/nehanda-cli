import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { Controller } from '../lib/controller.mjs'

function recordingRunner(script) {
  const calls = []
  async function run(input) { calls.push(input); return script(input) }
  run.calls = calls
  return run
}

function setup(phase) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66-issue-'))
  fs.mkdirSync(path.join(dir, '.issues'), { recursive: true })
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('run', dir, phase)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run('sess', 'run')
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { dir, db, cleanup }
}

const diagnosisText = '## Observed Behavior\nSharing fails.\n## Expected Behavior\nSharing succeeds with rights.'

test('an existing issue is verified and recorded with its local .issues artifact', async () => {
  const { dir, db, cleanup } = setup('create_issue')
  try {
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: {}, projectRoot: dir })
    controller.record({ type: 'diagnosis', content: diagnosisText, completion: 'stop' })
    const runner = recordingRunner(async input => ({ stdout: JSON.stringify({ number: 66, title: 'Sharing rights', body: 'Existing body', url: 'https://github.com/x/y/issues/66' }) }))
    const issue = await controller.createIssue({ existingNumber: 66, runner, repo: 'AsobaCloud/nehanda-cli', title: 'Sharing rights', observed: 'Sharing fails.', expected: 'Sharing succeeds with rights.', evidence: ['src/share.mjs:12'], acceptance: ['AC-1 Given rights, when shared, then allowed.'] })
    assert.equal(issue.number, 66)
    const record = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_issue'").get('run').detail)
    assert.equal(record.verified, true)
    assert.equal(record.number, 66)
    assert.ok(fs.statSync(record.artifactPath).isFile())
    const artifact = fs.readFileSync(record.artifactPath, 'utf8')
    assert.ok(artifact.includes('Sharing fails.') && artifact.includes('AC-1'))
    assert.doesNotThrow(() => controller.setPhase('create_tests'))
  } finally { cleanup() }
})

test('a new issue is published only with explicit approval, marked, verified and reconciled on an ambiguous failure', async () => {
  const { dir, db, cleanup } = setup('create_issue')
  try {
    const answers = []
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: {}, projectRoot: dir, ask: async question => { answers.push(question); return 'yes' } })
    controller.record({ type: 'diagnosis', content: diagnosisText, completion: 'stop' })
    const runner = recordingRunner(async input => {
      if (input.title) return { stdout: 'https://github.com/AsobaCloud/nehanda-cli/issues/67' }
      if (input.number) return { stdout: JSON.stringify({ number: input.number, title: 'Sharing rights fail', body: 'Observed: Sharing fails.\nAttempt-Marker: ' + controllerMarker, url: 'u' }) }
      return { stdout: '[]' }
    })
    let controllerMarker = ''
    const originalRecord = controller.record.bind(controller)
    controller.record = entry => { if (entry.type === 'side_effect_attempt') controllerMarker = entry.marker; return originalRecord(entry) }
    const issue = await controller.createIssue({ runner, repo: 'AsobaCloud/nehanda-cli', title: 'Sharing rights fail', observed: 'Sharing fails.', expected: 'Sharing succeeds with rights.', evidence: ['src/share.mjs:12'], acceptance: ['AC-1 Given rights, when shared, then allowed.'] })
    assert.equal(issue.issueNumber, 67)
    assert.ok(answers.length >= 1, 'operator approval must be requested before publication')
    const record = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_issue'").get('run').detail)
    assert.equal(record.verified, true)
    const attempts = db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_side_effect_attempt'").all('run')
    const outcomes = db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_side_effect_outcome'").all('run')
    assert.equal(attempts.length, 1)
    assert.equal(outcomes.length, 1)
    assert.equal(JSON.parse(outcomes[0].detail).issueNumber, 67)
    assert.doesNotThrow(() => controller.setPhase('create_tests'))
  } finally { cleanup() }
})

test('an interrupted publication is reconciled by marker before any retry, without creating a duplicate', async () => {
  const { dir, db, cleanup } = setup('create_issue')
  try {
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: {}, projectRoot: dir, ask: async () => 'yes' })
    controller.record({ type: 'diagnosis', content: diagnosisText, completion: 'stop' })
    let createCalls = 0
    const runner = recordingRunner(async input => {
      if (input.title) { createCalls++; throw new Error('network lost after publication') }
      if (input.findMarker) return { stdout: JSON.stringify([{ number: 68, title: 'Sharing rights fail', body: 'Observed\nAttempt-Marker: ' + input.findMarker }]) }
      return { stdout: JSON.stringify({ number: input.number, title: 'Sharing rights fail', body: 'Attempt-Marker: ' + input.findMarker }) }
    })
    await assert.rejects(controller.createIssue({ runner, repo: 'AsobaCloud/nehanda-cli', title: 'Sharing rights fail', observed: 'Sharing fails.', expected: 'Sharing succeeds with rights.', evidence: [], acceptance: [] }), /network lost/)
    assert.equal(createCalls, 1)
    const resumed = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: {}, projectRoot: dir })
    const reconciled = await resumed.reconcileIssueAttempt(runner)
    assert.equal(reconciled.number, 68)
    assert.equal(createCalls, 1, 'reconciliation must not republish the issue')
    const record = JSON.parse(db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'v2_issue'").get('run').detail)
    assert.equal(record.number, 68)
    assert.equal(record.verified, true)
    assert.doesNotThrow(() => resumed.setPhase('create_tests'))
  } finally { cleanup() }
})

test('without operator approval the diagnosis text alone cannot become an issue', async () => {
  const { dir, db, cleanup } = setup('create_issue')
  try {
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: {}, projectRoot: dir, ask: async () => 'no' })
    controller.record({ type: 'diagnosis', content: diagnosisText, completion: 'stop' })
    const runner = recordingRunner(async () => ({ stdout: '' }))
    await assert.rejects(controller.createIssue({ runner, repo: 'r', title: 'T', observed: 'o', expected: 'e', evidence: [], acceptance: [] }), /not approved/i)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE conversation_id = 'run' AND event_type = 'v2_issue'").get().n, 0)
    assert.throws(() => controller.setPhase('create_tests'), /prerequisite/i)
  } finally { cleanup() }
})
