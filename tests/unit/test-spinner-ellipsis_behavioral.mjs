import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

await test('RW-6: Spinner avoids double ellipsis (……) in rendered UI', () => {
  const uiSrc = fs.readFileSync(path.join(ROOT, 'bin/nehanda-ui.mjs'), 'utf8')
  const fnStart = uiSrc.indexOf('function Spinner(')
  const fnBody = uiSrc.slice(fnStart, uiSrc.indexOf('\n}', fnStart) + 2)
  assert.ok(!/verb \+ '…'/.test(fnBody) || /endsWith\(['"]…/.test(fnBody),
    'Spinner must not blindly append "…" to labels that already end in "…"')
})

