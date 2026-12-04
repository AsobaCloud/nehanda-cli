import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
test('WG-04 behavioral TDD evidence mapping', () => {
  const content = fs.readFileSync(path.resolve(process.cwd(), '.issues/0066-new-cli-v2.md'), 'utf8')
  const start = content.indexOf('## Behavioral test mapping')
  assert.ok(start !== -1)
  const mapping = content.slice(start)
  for (let i = 1; i <= 12; i++) {
    const id = 'AC-' + String(i).padStart(2, '0')
    assert.ok(mapping.includes('v2/tests/issue66-' + id.toLowerCase() + '.behavioral.mjs'), id)
  }
  for (let i = 1; i <= 13; i++) {
    const id = 'WG-' + String(i).padStart(2, '0')
    assert.ok(mapping.includes('v2/tests/issue66-' + id.toLowerCase() + '.behavioral.mjs'), id)
  }
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'tests/unit/issue66_new-cli-v2-acceptance_behavioral.mjs')))
})
