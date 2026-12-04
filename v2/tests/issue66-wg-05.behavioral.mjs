import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { planningRequiresApproval } from '../lib/workflow/machine.mjs'
test('WG-05 plan approval', () => {
  const content = fs.readFileSync(path.resolve(process.cwd(), '.issues/0066-new-cli-v2.md'), 'utf8')
  const lines = content.split('\n')
  const line = lines.find((l) => l.includes('WG-05'))
  assert.ok(line)
  assert.ok(line.includes('Given') && line.includes('When') && line.includes('Then'))
  assert.equal(planningRequiresApproval(), true)
})
