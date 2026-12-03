/** Regression coverage for the asobacorp investigation workflow (#59). */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { diagnosisReport, fixture, issueReport, yesIo } from '../fixtures/sdlcAcceptance.mjs'
import { createIssueGate, createTestsGate, diagnoseGate } from '../../lib/orchestrate.mjs'
import { executeBuiltinTool } from '../../lib/tools.mjs'
import { getOriginalRedEvidence, getPhase } from '../../lib/workflow.mjs'

test('inconclusive checks leave diagnosis open', async () => {
  const f = fixture('inconclusive', 'diagnose')
  try {
    assert.equal(await diagnoseGate(f.db, f.rt, yesIo,
      'LAN SSH passed. Both idle settings were disabled. Root cause remains unknown.'), false)
    assert.equal(getPhase(f.db, f.cid), 'diagnose')
    assert.equal(f.rows('diagnosis_recorded').length, 0)
  } finally { f.close() }
})

test('a progress message creates no issue artifact or issue event', async () => {
  const f = fixture('progress-issue', 'create_issue')
  try {
    f.event('diagnosis_recorded', { diagnosis: 'LAN SSH passed; cause remains unknown.' })
    assert.equal(await createIssueGate(f.db, f.rt, yesIo, 'Exploration complete.'), false)
    assert.equal(fs.existsSync(path.join(f.cwd, '.issues')), false)
    assert.equal(f.rows('issue_created').length, 0)
    assert.equal(getPhase(f.db, f.cid), 'create_issue')
  } finally { f.close() }
})

test('confirmed diagnosis keeps its full text and the issue keeps observable criteria', async () => {
  const f = fixture('confirmed', 'diagnose')
  try {
    const report = diagnosisReport(f.db, f.sid,
      'The strict comparator rejects the inclusive boundary. '.repeat(50).trim())
    const forged = report.replace('- Boundary probe returned false at the documented inclusive limit.',
      '- This result was never recorded by a tool.')
    assert.equal(await diagnoseGate(f.db, f.rt, yesIo, forged), false)
    assert.equal(await diagnoseGate(f.db, f.rt, yesIo, report), true)
    assert.equal(JSON.parse(f.rows('diagnosis_recorded')[0].detail).diagnosis, report)
    assert.equal(await createIssueGate(f.db, f.rt, yesIo, issueReport('Equality rejected')), true)
    const issue = JSON.parse(f.rows('issue_created')[0].detail)
    assert.match(fs.readFileSync(issue.file, 'utf8'), /Equal input passes the boundary check/)
    assert.equal(getPhase(f.db, f.cid), 'create_tests')
  } finally { f.close() }
})

test('service test directory admits a behavioral test and rejects a symlink escape', async () => {
  const f = fixture('service-tests', 'create_tests')
  try {
    const dir = 'services/notebookExecutionService/tests'
    fs.mkdirSync(path.join(f.cwd, dir), { recursive: true })
    fs.symlinkSync(f.root, path.join(f.cwd, dir, 'escape'), 'dir')
    const write = async file_path => executeBuiltinTool(f.db, f.rt, 'Write', {
      file_path, content: 'def test_expected_behavior():\n    assert False\n',
    }, yesIo)
    assert.equal((await write(dir + '/test_behavioral.py')).is_error, false)
    assert.equal((await write(dir + '/escape/test_behavioral.py')).is_error, true)
    assert.equal(fs.existsSync(path.join(f.root, 'test_behavioral.py')), false)
    assert.equal((await write('services/notebookExecutionService/main.py')).is_error, true)
  } finally { f.close() }
})

test('env-prefixed piped pytest records the actual RED verdict and advances to planning', async () => {
  const f = fixture('pytest-pipe', 'create_tests')
  try {
    fs.mkdirSync(path.join(f.cwd, 'tests'))
    fs.writeFileSync(path.join(f.cwd, 'tests/test_probe.py'), [
      'import os',
      'def test_activation():',
      '    assert os.getenv("ASOBACORP_SSH_TEST") == "1"',
      'def test_observed_behavior():',
      '    assert 2 + 2 == 5',
    ].join('\n'))
    const command = 'ASOBACORP_SSH_TEST=1 python3 -m pytest -q tests/test_probe.py 2>&1 | head -100'
    await executeBuiltinTool(f.db, f.rt, 'Bash', { command }, yesIo)
    const red = getOriginalRedEvidence(f.db, f.cid)
    assert.ok(red, 'pytest assertion failure should qualify despite successful head')
    assert.equal(red.exit_code, 1)
    assert.match(JSON.stringify(red.execution), /test_observed_behavior/)
    assert.equal(await createTestsGate(f.db, f.rt, yesIo), true)
    assert.equal(getPhase(f.db, f.cid), 'planning')
  } finally { f.close() }
})

test('non-RED recovery explains the obstruction and uses the project runner', async () => {
  const f = fixture('pytest-recovery', 'create_tests')
  const output = []
  try {
    await executeBuiltinTool(f.db, f.rt, 'Bash', {
      command: 'python3 -m pytest -q tests/not_present.py',
    }, yesIo)
    assert.equal(await createTestsGate(f.db, f.rt, { println: line => output.push(line) }), false)
    assert.match(output.join('\n'), /tests\/not_present\.py/)
    assert.match(output.join('\n'), /pytest/)
    assert.equal(getPhase(f.db, f.cid), 'create_tests')
    const retry = await executeBuiltinTool(f.db, f.rt, 'Bash', {
      command: 'python3 -m pytest -q tests/not_present.py',
    }, yesIo)
    assert.match(retry.content, /Unchanged retry skipped/)
    assert.equal(f.rows('create_tests_attempt').length, 1)
    fs.mkdirSync(path.join(f.cwd, 'tests'))
    const file = path.join(f.cwd, 'tests/not_present.py')
    fs.writeFileSync(file, 'import module_that_does_not_exist\n')
    const command = 'python3 -m pytest -q tests/not_present.py 2>&1 | head -100'
    await executeBuiltinTool(f.db, f.rt, 'Bash', { command }, yesIo)
    assert.equal(getOriginalRedEvidence(f.db, f.cid), null)
    assert.equal(JSON.parse(f.rows('create_tests_attempt').at(-1).detail).outcome, 'infrastructure')
    fs.writeFileSync(file, 'def test_probe():\n    assert False\n')
    await executeBuiltinTool(f.db, f.rt, 'Bash', { command }, yesIo)
    assert.match(JSON.stringify(getOriginalRedEvidence(f.db, f.cid)), /test_probe/)
  } finally { f.close() }
})
