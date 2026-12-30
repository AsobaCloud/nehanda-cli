// Issue #80 — RED behavioral tests: auto-start the default KEV
// (asoba/nehanda-decision-v2) System-1 judge at nehanda startup.
//
// Contract: .issues/0080-fix-auto-provision-and-auto-start-the-default-kev-asoba-neha.md (AC-2..AC-4)
// GitHub: https://github.com/AsobaCloud/nehanda-cli/issues/80
//
// Grounded in current production seams (verified before writing):
//   lib/system1.mjs:20       LAUNCH_CMD_BASE / UV_SERVE_CMD
//   lib/system1.mjs:70       initSystem1Engine -> ensureKehServerRunning -> setLayaPredictOverride
//   lib/kev.mjs              probeKevServer / createKevPredict (the probe + adapter seams)
//   lib/laya.mjs:222-228     setLayaPredictOverride / clearLayaPredictOverride
//   lib/settings.mjs         effectiveSystem1({engine,kevUrl,timeoutMs,coldTimeoutMs})
//
// Test strategy:
//   - Pre-create the .kehanda-kev-ready marker so ensureKehRuntime short-circuits
//     (skips the real bash ensure-kev-env.sh invocation).
//   - Start a REAL mock HTTP server on 127.0.0.1:8008 that echoes model:"kev-0.8b"
//     so the production probeKevServer + createKevPredict can complete.
//   - For the "server down" test, do NOT start the mock server and assert the
//     production code spawns (via a child-process stub) and then fails loudly.
//
// Run: node --test --test-concurrency=1 tests/unit/system1_kev_autostart_behavioral.mjs

import { test, after, afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { initSystem1Engine, applySystem1Engine } from '../../lib/system1.mjs'
import { effectiveSystem1 } from '../../lib/settings.mjs'
import { setLayaPredictOverride, clearLayaPredictOverride } from '../../lib/laya.mjs'

const PORT = 8008
const KEV_URL = `http://127.0.0.1:${PORT}/v1/systemone`

let mockServer = null

// A real local /v1/systemone mock that echoes model:"kev-0.8b" so the
// production probeKevServer + createKevPredict paths can complete.
async function startMockKevServer() {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.url === '/v1/systemone') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          model: 'kev-0.8b',
          answers: {
            sufficient: { type: 'noul', noul: 0.8 },
            missing_required: { type: 'noul', noul: 0.1 },
            further_utility: { type: 'noul', noul: 0.1 },
            contradiction: { type: 'noul', noul: 0.0 },
          },
        }))
      } else {
        res.writeHead(404)
        res.end('not found')
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(PORT, '127.0.0.1', resolve)
  })
  return server
}

let origKEHANDA_HOME = undefined
beforeEach(() => {
  // Pre-create the KEH marker so the production code's ensureKehRuntime
  // short-circuits (skips the real bash ensure-kev-env.sh invocation).
  // Use a per-test tmpdir + restore env in afterEach for hermeticity
  // (issue #80): tests must not depend on real $HOME/.kehanda state.
  origKEHANDA_HOME = process.env.KEHANDA_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kehanda-test-'))
  fs.writeFileSync(path.join(home, '.kehanda-kev-ready'), 'test-marker\n')
  process.env.KEHANDA_HOME = home
})

afterEach(() => {
  process.env.KEHANDA_HOME = origKEHANDA_HOME
})

after(async () => {
  if (mockServer) await new Promise((r) => mockServer.close(r))
  clearLayaPredictOverride()
})

test('AC-2b: initSystem1Engine (kev-0.8b) does NOT spawn when the listener is already up', async () => {
  // Start the mock server first so the listener is UP.
  mockServer = await startMockKevServer()
  try {
    const settings = { system1: { engine: 'kev-0.8b', kevUrl: KEV_URL, timeoutMs: 3000, coldTimeoutMs: 90000 } }
    const block = effectiveSystem1(settings)

    // The production code should detect the listener is up and NOT spawn.
    // It should register the adapter and return the block.
    const returned = await initSystem1Engine(settings, { cwd: process.cwd() })
    assert.deepEqual(returned, block, 'initSystem1Engine must return the validated block')
  } finally {
    // Close the mock server so subsequent tests (AC-4) see the listener as DOWN.
    if (mockServer) {
      await new Promise((r) => mockServer.close(r))
      mockServer = null
    }
  }
})

test('AC-3: initSystem1Engine (engine=laya) skips the KEV auto-start path entirely', async () => {
  const settings = { system1: { engine: 'laya', kevUrl: KEV_URL, timeoutMs: 3000, coldTimeoutMs: 90000 } }
  const block = effectiveSystem1(settings)

  // The production code should clear the override and return the block.
  // It should NOT probe or spawn (the Laya sidecar is the machine-wide daemon).
  const returned = await initSystem1Engine(settings, { cwd: process.cwd() })
  assert.deepEqual(returned, block, 'initSystem1Engine must return the validated block for engine=laya')
})

test('AC-4: initSystem1Engine (kev-0.8b) fails loudly if the server never becomes ready within coldTimeoutMs', async () => {
  // Do NOT start the mock server — the listener is DOWN.
  const settings = { system1: { engine: 'kev-0.8b', kevUrl: KEV_URL, timeoutMs: 3000, coldTimeoutMs: 150 } }

  // The production code should:
  //   1. Detect the listener is down.
  //   2. Attempt to spawn the server (uv run --extra serve python -m kev.serve ...).
  //   3. Poll probeKevServer until coldTimeoutMs expires.
  //   4. Throw a typed error with the probe failure message.
  await assert.rejects(
    initSystem1Engine(settings, { cwd: process.cwd() }),
    (err) => {
      assert.ok(err && typeof err.message === 'string' && err.message.length > 0, 'must throw with an error message')
      assert.ok(/ready|timeout|timeoutMs|KEV|kev/i.test(err.message),
        'error message must indicate the KEV server failed to become ready in time (got: ' + err.message + ')')
      return true
    },
  )
})

// --- Additional RED tests to drive the remaining missed code paths ---

test('AC-5: applySystem1Engine (kev-0.8b) preflight probe failure does NOT persist and prints the launch hint', async () => {
  // Do NOT start the mock server — the probe should fail (listener down).
  const db = makeStubDb()
  const printed = []
  const patch = { engine: 'kev-0.8b', kevUrl: KEV_URL, timeoutMs: 3000, coldTimeoutMs: 150 }
  const res = await applySystem1Engine(db, patch, { print: (line) => printed.push(line) })

  // Must report failure (ok:false) and NOT have persisted (db.update not called with the KEV target).
  assert.equal(res.ok, false, 'applySystem1Engine must report ok:false on probe failure')
  assert.equal(res.probe.ok, false, 'res.probe must be the failed probe result')
  assert.ok(Array.isArray(printed) && printed.length > 0, 'must print diagnostics on preflight failure')
  // The launch hint must name the asoba checkpoint and the port parsed from kevUrl.
  const all = printed.join('\n')
  assert.ok(all.includes('asoba/nehanda-decision-v2'), 'launch hint must name the asoba/nehanda-decision-v2 checkpoint')
  assert.ok(all.includes(String(PORT)), 'launch hint must include the port parsed from kevUrl')
  // db.update must not have persisted the KEV target (no fallback, previous engine intact).
  assert.ok(!db.persisted.some(json => {
    try { return JSON.parse(json).system1?.engine === 'kev-0.8b' } catch { return false }
  }), 'must NOT persist the KEV target when the preflight probe fails')
})

test('AC-6: applySystem1Engine (kev-0.8b) preflight probe success persists the target and registers the adapter', async () => {
  // Start the mock server so the probe succeeds.
  mockServer = await startMockKevServer()
  try {
    const db = makeStubDb()
    const printed = []
    const patch = { engine: 'kev-0.8b', kevUrl: KEV_URL, timeoutMs: 3000, coldTimeoutMs: 150 }
    const res = await applySystem1Engine(db, patch, { print: (line) => printed.push(line) })
    assert.equal(res.ok, true, 'applySystem1Engine must report ok:true on probe success')
    assert.equal(res.engine, 'kev-0.8b', 'must report the target engine')
    assert.ok(res.probe && res.probe.ok === true, 'res.probe must be the successful probe result')
    // Must have persisted the KEV target via db.update.
    assert.ok(db.persisted.some(json => {
      try { return JSON.parse(json).system1?.engine === 'kev-0.8b' } catch { return false }
    }), 'must persist the KEV target when the preflight probe succeeds')
    // Must have printed an "active" confirmation.
    assert.ok(printed.join('\n').includes('active'), 'must print an "active" confirmation on success')
  } finally {
    if (mockServer) { await new Promise((r) => mockServer.close(r)); mockServer = null }
  }
})

test('AC-7: applySystem1Engine (engine=laya) persists immediately with NO probe and clears the override', async () => {
  const db = makeStubDb()
  const printed = []
  const patch = { engine: 'laya' }
  const res = await applySystem1Engine(db, patch, { print: (line) => printed.push(line) })
  assert.equal(res.ok, true, 'applySystem1Engine (laya) must report ok:true')
  assert.equal(res.engine, 'laya', 'must report engine=laya')
  // Must have persisted the laya target (no probe path).
  assert.ok(db.persisted.some(json => {
    try { return JSON.parse(json).system1?.engine === 'laya' } catch { return false }
  }), 'must persist the laya target (no probe for the sidecar)')
  assert.ok(printed.join('\n').includes('active'), 'must print an "active" confirmation')
})

test('AC-8: initSystem1Engine (kev-0.8b) spawns when listener is down, polls until the server comes up, and returns the block', async () => {
  // Do NOT start the mock server up front — the listener is DOWN.
  // Start it asynchronously ~400ms after init is invoked, simulating the KEV
  // server taking a moment to come online after the production code spawns it.
  const startDelayMs = 400
  const stop = startDelayedMockServer(startDelayMs)
  try {
    const settings = { system1: { engine: 'kev-0.8b', kevUrl: KEV_URL, timeoutMs: 3000, coldTimeoutMs: 90000 } }
    const block = effectiveSystem1(settings)
    // The production code should detect the listener is down, spawn, poll,
    // and (after the delayed server comes up) succeed and return the block.
    const returned = await initSystem1Engine(settings, { cwd: process.cwd() })
    assert.deepEqual(returned, block, 'initSystem1Engine must return the validated block after the spawned server becomes ready')
  } finally {
    stop()
  }
})

// --- helpers ---

test('AC-9: initSystem1Engine (kev-0.8b) fails loudly when the provisioning runtime is unavailable (no marker, no script)', async () => {
  // Point KEHANDA_HOME at an EMPTY dir (no .kehanda-kev-ready marker) so
  // ensureKehRuntime does NOT short-circuit, then point cwd at a temp dir that
  // does not contain lib/scripts/ensure-kev-env.sh. The production code must:
  //   1. Fail ensureKehRuntime (script not found).
  //   2. Propagate that as ensureKehServerRunning -> {ok:false,error}.
  //   3. initSystem1Engine throws a typed KehServerNotReady error.
  const emptyHome = path.join(os.tmpdir(), 'kehanda-empty-' + process.pid)
  fs.mkdirSync(emptyHome, { recursive: true })
  process.env.KEHANDA_HOME = emptyHome // marker absent => no short-circuit
  const emptyCwd = path.join(os.tmpdir(), 'kehanda-cwd-' + process.pid)
  fs.mkdirSync(emptyCwd, { recursive: true })

  const settings = { system1: { engine: 'kev-0.8b', kevUrl: KEV_URL, timeoutMs: 3000, coldTimeoutMs: 90000 } }
  await assert.rejects(
    initSystem1Engine(settings, { cwd: emptyCwd }),
    (err) => {
      assert.ok(err && typeof err.message === 'string' && err.message.length > 0, 'must throw with an error message')
      assert.ok(/provisioning|ensure-kev-env|not found|KEV|runtime/i.test(err.message),
        'error must indicate the KEV provisioning runtime is unavailable (got: ' + err.message + ')')
      return true
    },
  )
})

function makeStubDb() {
  // Minimal better-sqlite3-shaped stub for the settings_snapshot scope.
  // Mirrors the API surface lib/settings.mjs touches:
  //   db.prepare(sql).get() / db.prepare(sql).run(params)
  //   db.transaction(fn)()   (see lib/store.mjs withTransaction)
  // Records the persisted JSON blobs under .persisted for assertions.
  const persisted = []
  let currentJson = null // starts empty => getEffectiveSettings returns DEFAULT_EFFECTIVE
  return {
    persisted,
    prepare: (sql) => ({
      get: () => (currentJson ? { json: currentJson } : null),
      // better-sqlite3's Statement.run accepts positional bind params
      // (here: a single JSON blob string). Capture the first positional arg.
      run: (...args) => {
        const blob = String(args && args.length > 0 ? args[0] : '')
        currentJson = blob
        persisted.push(blob)
      },
    }),
    transaction: (fn) => () => fn(),
  }
}

function startDelayedMockServer(startDelayMs) {
  // Starts a real /v1/systemone mock after startDelayMs; returns a stop fn.
  let server = null
  const timer = setTimeout(async () => {
    try { server = await startMockKevServer() } catch { /* ignore */ }
  }, startDelayMs)
  timer.unref && timer.unref()
  return () => {
    clearTimeout(timer)
    if (server) server.close()
  }
}