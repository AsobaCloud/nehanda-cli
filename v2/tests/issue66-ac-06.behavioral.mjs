import test from 'node:test'
import assert from 'node:assert/strict'
import { assembleDiagnoseRequest } from '../lib/context.mjs'
test('AC-06 Diagnose evidence handoff', () => {
  const req = assembleDiagnoseRequest({ task: 'Explain the package', evidence: [{ tool: 'Read', args: { path: 'package.json' }, result: { path: 'package.json', content: 'nehanda' } }], recall: [] })
  assert.equal(req.length, 2)
  const parsed = JSON.parse(req[1].content)
  assert.equal(parsed.task, 'Explain the package')
  assert.equal(parsed.evidence.length, 1)
  assert.equal(parsed.evidence[0].tool, 'Read')
})
