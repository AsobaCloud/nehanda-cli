import test from 'node:test'
import assert from 'node:assert/strict'
import { composeCommitMessage, createIssue, getIssue } from '../lib/github.mjs'
test('WG-03 issue before code', () => {
  assert.equal(composeCommitMessage(66, 'add v2'), 'fix: add v2 (#66)')
  assert.equal(typeof createIssue, 'function')
})
test('WG-03 createIssue uses the provided runner and parses the issue number', async () => {
  const calls = []
  const runner = async (args) => {
    calls.push(args)
    return { stdout: 'https://github.com/AsobaCloud/nehanda-cli/issues/66' }
  }
  const issue = await createIssue({ title: 'New CLI v2', body: 'body', runner })
  assert.equal(issue.issueNumber, '66')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].title, 'New CLI v2')
  assert.equal(calls[0].body, 'body')
})
test('WG-03 createIssue requires a runner', async () => {
  await assert.rejects(() => createIssue({ title: 't', body: 'b' }), /runner required/)
})
test('WG-03 getIssue returns the parsed issue', async () => {
  const runner = async () => ({ stdout: JSON.stringify({ number: 66, title: 'New CLI v2', body: 'body' }) })
  const issue = await getIssue({ number: 66, runner })
  assert.equal(issue.number, 66)
  assert.equal(issue.title, 'New CLI v2')
  assert.equal(issue.body, 'body')
})
test('WG-03 getIssue requires a runner', async () => {
  await assert.rejects(() => getIssue({ number: 66 }), /runner required/)
})
