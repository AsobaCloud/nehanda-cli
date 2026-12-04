import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
function walk(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = walk(full)
      for (const f of sub) out.push(f)
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      out.push(full)
    }
  }
  return out
}
test('WG-13 no regex gates', () => {
  const files = walk('v2/lib').concat(walk('v2/ui'))
  assert.ok(files.length > 0)
  for (const f of files) {
    const content = fs.readFileSync(f, 'utf8')
    assert.equal(content.indexOf('RegExp'), -1, f)
    assert.equal(content.indexOf('.match('), -1, f)
    assert.equal(content.indexOf('.replace('), -1, f)
    assert.equal(content.indexOf('.search('), -1, f)
  }
})
