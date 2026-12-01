import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openStore, closeStore } from '../../lib/store.mjs'
import { executeBuiltinTool } from '../../lib/tools.mjs'
import { setPhase } from '../../lib/workflow.mjs'

let passed = 0, failed = 0
function test(name, fn) {
  return Promise.resolve().then(fn).then(() => { console.log('✓ ' + name); passed++ })
    .catch(err => { console.log('✗ ' + name); console.log('  ' + (err && err.stack ? err.stack : err)); failed++ })
}

function mkEnv(phase = 'explore') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readcache-'))
  const dbPath = path.join(dir, 'db.sqlite')
  const db = openStore(dbPath)
  const cid = `c-${Math.random().toString(36).slice(2)}`
  const sid = `s-${Math.random().toString(36).slice(2)}`
  db.prepare(`INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)`).run(cid, dir, phase)
  db.prepare(`INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)`).run(sid, cid)
  fs.writeFileSync(path.join(dir, 'MAP.md'), '# MAP\nrouter: src/index.mjs\n', 'utf8')
  return { dir, dbPath, db, cid, sid, cleanup: () => { closeStore(dbPath); fs.rmSync(dir, { recursive: true, force: true }) } }
}

const io = { println() {}, write() {}, ask: async () => 'y', spinner: null }

await (async () => {
  await test('READCACHE-1: duplicate read in same explore conversation is rejected', async () => {
    const env = mkEnv('explore')
    try {
      const ctx = { cwd: env.dir, conversationId: env.cid, sessionId: env.sid, settings: {} }
      const first = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'MAP.md' }, io)
      assert.equal(first.is_error, false)
      const second = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'MAP.md' }, io)
      assert.equal(second.is_error, true)
      assert.match(second.content, /already read/i)
    } finally { env.cleanup() }
  })

  await test('READCACHE-2: new conversation does not inherit prior read cache', async () => {
    const env = mkEnv('explore')
    try {
      // Force cache population in a separate throwaway conversation
      const other = mkEnv('explore')
      try {
        const ctx2 = { cwd: env.dir, conversationId: other.cid, sessionId: other.sid, settings: {} }
        assert.equal((await executeBuiltinTool(other.db, ctx2, 'Read', { file_path: 'MAP.md' }, io)).is_error, false)
      } finally { other.cleanup() }
      const ctx = { cwd: env.dir, conversationId: env.cid, sessionId: env.sid, settings: {} }
      const first = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'MAP.md' }, io)
      assert.equal(first.is_error, false)
    } finally { env.cleanup() }
  })

  await test('READCACHE-3: phase transition out of explore preserves unified read cache', async () => {
    const env = mkEnv('explore')
    try {
      const ctx = { cwd: env.dir, conversationId: env.cid, sessionId: env.sid, settings: {} }
      const first = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'MAP.md' }, io)
      assert.equal(first.is_error, false)
      // explore→diagnose requires evidence-backed exploration_complete event
      env.db.prepare(`INSERT INTO events(conversation_id, event_type, detail) VALUES (?, 'exploration_complete', ?)`).run(env.cid, JSON.stringify({ sufficient: true, files: ['MAP.md'] }))
      const advanced = setPhase(env.db, env.cid, 'diagnose', 'test')
      assert.equal(advanced, true, 'READCACHE-3: setPhase explore→diagnose must succeed with explore event present')
      const second = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'MAP.md' }, io)
      assert.equal(second.is_error, true, 'READCACHE-3: duplicate read across explore→diagnose must be rejected by unified cache')
      assert.match(second.content, /already read/i)
    } finally { env.cleanup() }
  })

  await test('READCACHE-5: leaving explore then re-entering allows one re-ingest of MAP.md', async () => {
    const env = mkEnv('explore')
    try {
      const ctx = { cwd: env.dir, conversationId: env.cid, sessionId: env.sid, settings: {} }
      await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'MAP.md' }, io)
      const n1 = env.db.prepare(`SELECT COUNT(*) AS n FROM memories`).get().n
      assert.ok(n1 >= 1, 'READCACHE-5: first explore Read must ingest')
      env.db.prepare(`INSERT INTO events(conversation_id, event_type, detail) VALUES (?, 'exploration_complete', ?)`).run(env.cid, JSON.stringify({ sufficient: true, files: ['MAP.md'] }))
      assert.equal(setPhase(env.db, env.cid, 'diagnose', 'test'), true)
      // Return through the legal diagnose -> explore edge; no test-side cache reset.
      assert.equal(setPhase(env.db,env.cid,'explore'),true)
      const again = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'MAP.md' }, io)
      assert.equal(again.is_error, false, 'READCACHE-5: after re-entry, MAP Read must be allowed again')
      const n2 = env.db.prepare(`SELECT COUNT(*) AS n FROM memories`).get().n
      assert.ok(n2 >= n1, 'READCACHE-5: re-entry Read may ingest again (≥ prior count)')
    } finally { env.cleanup() }
  })

  await test('READCACHE-4: non-explore phase allows repeated reads', async () => {
    const env = mkEnv('idle')
    try {
      fs.writeFileSync(path.join(env.dir, 'README.md'), 'hello\n', 'utf8')
      const ctx = { cwd: env.dir, conversationId: env.cid, sessionId: env.sid, settings: {} }
      const first = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'README.md' }, io)
      const second = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'README.md' }, io)
      assert.equal(first.is_error, false)
      assert.equal(second.is_error, false)
    } finally { env.cleanup() }
  })

  await test('READCACHE-6 (#61): Grep discovery allows a later numbered Read across phases', async () => {
    const env = mkEnv('explore')
    try {
      const name = 'WorldState.gd'
      const lines = Array.from({ length: 900 }, (_, i) => `source line ${i + 1}`)
      lines[704] = 'class FactionData:'
      fs.writeFileSync(path.join(env.dir, name), lines.join('\n'))
      const ctx = { cwd: env.dir, conversationId: env.cid, sessionId: env.sid, settings: {} }
      const read = (offset, limit) => executeBuiltinTool(env.db, ctx, 'Read', { file_path: name, offset, limit }, io)
      assert.match((await read(0, 200)).content, /200\tsource line 200/)
      env.db.prepare("INSERT INTO events(conversation_id,event_type,detail) VALUES (?,'exploration_complete',?)").run(env.cid, JSON.stringify({ sufficient: true, files: [name] }))
      assert.equal(setPhase(env.db, env.cid, 'diagnose', 'test'), true)
      const found = await executeBuiltinTool(env.db, ctx, 'Grep', { path: name, pattern: '^class FactionData:', output_mode: 'content' }, io)
      assert.match(found.content, /:705:class FactionData:/)
      const page = await read(700, 200)
      assert.equal(page.is_error, false)
      assert.match(page.content, /701\tsource line 701[\s\S]*705\tclass FactionData:[\s\S]*900\tsource line 900$/)
      assert.match((await read(700, 200)).content, /already read/i)
    } finally { env.cleanup() }
  })

  await test('READCACHE-7 (#61): shifted and wider ranges return their requested lines', async () => {
    const env = mkEnv('diagnose')
    try {
      const ctx = { cwd: env.dir, conversationId: env.cid, sessionId: env.sid, settings: {} }
      fs.writeFileSync(path.join(env.dir, 'source.txt'), 'one\ntwo\nthree\nfour\nfive')
      const read = (offset, limit) => executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'source.txt', offset, limit }, io)
      assert.match((await read(0, 2)).content, /1\tone\n2\ttwo$/)
      assert.match((await read(1, 2)).content, /2\ttwo\n3\tthree$/)
      assert.match((await read(0, 4)).content, /1\tone[\s\S]*4\tfour$/)
    } finally { env.cleanup() }
  })

  await test('READCACHE-8 (#61): a changed file can return the same range again', async () => {
    const env = mkEnv('diagnose')
    try {
      const ctx = { cwd: env.dir, conversationId: env.cid, sessionId: env.sid, settings: {} }
      const file = path.join(env.dir, 'source.txt')
      const read = () => executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'source.txt', offset: 0, limit: 1 }, io)
      fs.writeFileSync(file, 'original\ntwo')
      assert.match((await read()).content, /1\toriginal$/)
      fs.writeFileSync(file, 'replacement\ntwo')
      assert.match((await read()).content, /1\treplacement$/)
      assert.match((await read()).content, /already read/i)
    } finally { env.cleanup() }
  })

  for (const startWithOversizedRange of [false, true]) {
    await test(`READCACHE-${startWithOversizedRange ? 10 : 9} (#61): late page after ${startWithOversizedRange ? 'truncated' : 'first'} read`, async () => {
      const env = mkEnv('diagnose')
      try {
        const ctx = { cwd: env.dir, conversationId: env.cid, sessionId: env.sid, settings: {} }
        const body = 'EARLY_SENTINEL' + 'x'.repeat(1009) + '\n'
        fs.writeFileSync(path.join(env.dir, 'large.txt'), body.repeat(1025) + 'LATE_SENTINEL\n')
        const read = (offset, limit) => executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'large.txt', offset, limit }, io)
        if (startWithOversizedRange) {
          const large = await read(0, 1026)
          assert.equal(large.is_error, false)
          assert.match(large.content, /truncated/i)
          assert.ok(!large.content.includes('LATE_SENTINEL'))
          assert.ok(Buffer.byteLength(large.content) <= 1024 * 1024)
          const repeated = await read(0, 1026)
          assert.equal(repeated.is_error, false)
          assert.match(repeated.content, /truncated/i)
        }
        const late = await read(1025, 1)
        assert.equal(late.is_error, false)
        assert.match(late.content, /1026\tLATE_SENTINEL$/)
        assert.ok(!late.content.includes('EARLY_SENTINEL'))
        assert.ok(Buffer.byteLength(late.content) <= 1024 * 1024)
      } finally { env.cleanup() }
    })
  }

  await test('READCACHE-11 (#61 / IJ-2): canonical alias duplicate read rejects before checking deleted file on disk', async () => {
    const env = mkEnv('explore')
    try {
      const ctx = { cwd: env.dir, conversationId: env.cid, sessionId: env.sid, settings: {} }
      const first = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: 'MAP.md' }, io)
      assert.equal(first.is_error, false)
      fs.rmSync(path.join(env.dir, 'MAP.md'))
      const second = await executeBuiltinTool(env.db, ctx, 'Read', { file_path: './MAP.md' }, io)
      assert.equal(second.is_error, true)
      assert.equal(second.content, '[harness] already read: ./MAP.md')
    } finally { env.cleanup() }
  })

  console.log(`\n${passed} passed, ${failed} failed`)
})().catch(err => { console.error(err); process.exit(1) })
if (failed > 0) process.exitCode = 1
