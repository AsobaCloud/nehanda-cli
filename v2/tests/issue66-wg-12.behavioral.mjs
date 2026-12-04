import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
test('WG-12 evidence-backed claims', () => {
  const content = fs.readFileSync(path.resolve(process.cwd(), '.issues/0066-new-cli-v2.md'), 'utf8')
  assert.ok(content.includes('lib/workflow.mjs:21'))
  assert.ok(content.includes('docs/MAP.md'))
})
