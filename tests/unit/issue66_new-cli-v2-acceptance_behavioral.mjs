import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const recordPath = path.resolve(process.cwd(), '.issues/0066-new-cli-v2.md')

const criterionIds = []
for (let i = 1; i <= 12; i++) criterionIds.push(`AC-${String(i).padStart(2, '0')}`)
for (let i = 1; i <= 13; i++) criterionIds.push(`WG-${String(i).padStart(2, '0')}`)

test('Issue #66 - New CLI v2 acceptance criteria are formalized with Given/When/Then', async (t) => {
  await t.test('Record exists at .issues/0066-new-cli-v2.md', () => {
    assert.ok(fs.existsSync(recordPath), 'Missing .issues/0066-new-cli-v2.md')
  })

  await t.test('Every AC-01..AC-12 and WG-01..WG-13 is recorded', () => {
    const content = fs.readFileSync(recordPath, 'utf8')
    for (const id of criterionIds) {
      assert.ok(content.includes(id), `record must include criterion ${id}`)
    }
  })

  await t.test('Each criterion line contains Given, When and Then', () => {
    const content = fs.readFileSync(recordPath, 'utf8')
    const lines = content.split('\n')
    for (const id of criterionIds) {
      const line = lines.find(l => l.includes(id) && l.includes('Given') && l.includes('When') && l.includes('Then'))
      assert.ok(line, `criterion ${id} must have a line containing Given, When and Then`)
    }
  })

  await t.test('Behavioral test mapping covers every criterion', () => {
    const content = fs.readFileSync(recordPath, 'utf8')
    const start = content.indexOf('## Behavioral test mapping')
    assert.ok(start !== -1, 'record must contain a "## Behavioral test mapping" section')
    const mapping = content.slice(start)
    for (const id of criterionIds) {
      assert.ok(mapping.includes(id), `mapping must include criterion ${id}`)
    }
  })
})
