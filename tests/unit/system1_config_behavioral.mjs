// Issue #75 — configurable System-1 engine (laya | kev-0.8b) via /config.
//
// T3 [RED] — config schema tests (AC-01, AC-02 half 1).
//
// Doc: .issues/kev-integration-contract.md §1 "Config Schema" (system1 block:
//   engine enum "laya"|"kev-0.8b", default "kev-0.8b" (the fine-tuned
//   asoba/nehanda-decision-v2 judge), fails loudly — no silent
//   fallback; kevUrl default http://127.0.0.1:8008/v1/systemone;
//   timeoutMs 3000; coldTimeoutMs 90000) and AC-01/AC-02.
// Code: lib/settings.mjs:5 (DEFAULT_EFFECTIVE), :32 (bootstrapSettings),
//   :116 (getEffectiveSettings), :122 (updateEffectiveSettings).
// AC-02 half 2 (override cleared at startup) is asserted below (T16).
//
// Run serial:
//   node --test --test-concurrency=1 tests/unit/system1_config_behavioral.mjs
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'

// Issue #80 hermeticity: initSystem1Engine now awaits judge readiness and
// calls ensureKehRuntime, which short-circuits when the .kehanda-kev-ready
// marker exists. To make these tests deterministic and independent of the
// real $HOME/.kehanda state (which may be absent or a leaked test artifact),
// point KEHANDA_HOME at a per-test tmpdir with a marker so ensureKehRuntime
// short-circuits and initSystem1Engine just probes the (mock) listener.
const KEHANDA_TEST_HOME = path.join(os.tmpdir(), `kehanda-config-${process.pid}-`)
let origKEHANDA_HOME = undefined
beforeEach(() => {
  origKEHANDA_HOME = process.env.KEHANDA_HOME
  const home = fs.mkdtempSync(KEHANDA_TEST_HOME)
  fs.writeFileSync(path.join(home, '.kehanda-kev-ready'), 'test-marker\n')
  process.env.KEHANDA_HOME = home
})
afterEach(() => {
  process.env.KEHANDA_HOME = origKEHANDA_HOME
})

import { openStore, closeStore } from '../../lib/store.mjs'
import {
  bootstrapSettings,
  effectiveSystem1,
  getEffectiveSettings,
  updateEffectiveSettings,
} from '../../lib/settings.mjs'
import { queryLaya, setLayaPredictOverride, clearLayaPredictOverride } from '../../lib/laya.mjs'
import { initSystem1Engine } from '../../lib/system1.mjs'

const KEV_DEFAULT_URL = 'http://127.0.0.1:8008/v1/systemone'

let wsSeq = 0
function makeWs() {
  wsSeq++
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `system1-config-${process.pid}-${wsSeq}-`))
  const dbPath = path.join(dir, 'test.db')
  const db = openStore(dbPath)
  return { dir, db, dbPath }
}
function cleanupWs(ws) {
  try { closeStore(ws.dbPath) } catch {}
  fs.rmSync(ws.dir, { recursive: true, force: true })
}

/** Install a fetch spy; returns a list of called URLs. Restores on done(). */
function fetchSpy() {
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (url, opts) => {
    calls.push(String(url))
    return realFetch(url, opts)
  }
  return {
    calls,
    done() { globalThis.fetch = realFetch },
  }
}

// AC-01 — Given a persisted/config `system1.engine` of an invalid value (e.g. "foo"),
// When the config is loaded or updated, Then validation fails loudly (throws);
// the system must NOT silently fall back to any engine (no coercion).
test('AC-01 updateEffectiveSettings rejects invalid system1.engine and keeps prior engine', () => {
  const ws = makeWs()
  try {
    // Establish a valid baseline engine first (default path — no file).
    bootstrapSettings(ws.db, ws.dir)
    assert.equal(getEffectiveSettings(ws.db).system1?.engine, 'kev-0.8b', 'baseline engine should be the kev-0.8b default')

    // When: patch with an invalid engine value.
    assert.throws(
      () => updateEffectiveSettings(ws.db, { system1: { engine: 'foo' } }),
      /engine/i,
      'invalid engine value must throw a validation error',
    )

    // Then: no silent fallback / no partial acceptance — persisted engine unchanged.
    const after = getEffectiveSettings(ws.db)
    assert.equal(after.system1?.engine, 'kev-0.8b', 'rejected update must not leave engine="foo" or mutate settings')
  } finally {
    cleanupWs(ws)
  }
})

// AC-01 (startup path) — Given a settings file with `system1.engine = "foo"`,
// When bootstrapSettings runs at startup, Then it throws (UI exits non-zero),
// not silently coerces to "kev-0.8b".
test('AC-01 bootstrapSettings throws on invalid system1.engine in settings file', () => {
  const ws = makeWs()
  try {
    fs.mkdirSync(path.join(ws.dir, '.ona'), { recursive: true })
    fs.writeFileSync(
      path.join(ws.dir, '.ona', 'settings.json'),
      JSON.stringify({ system1: { engine: 'foo', kevUrl: KEV_DEFAULT_URL, timeoutMs: 3000, coldTimeoutMs: 90000 } }),
    )
    assert.throws(
      () => bootstrapSettings(ws.db, ws.dir),
      /engine/i,
      'invalid engine value in settings file must fail loudly at bootstrap',
    )
  } finally {
    cleanupWs(ws)
  }
})

// Guard — a valid engine value and a patch without an engine key must pass
// validation (validation checks the effective/merged value, not the patch).
test('AC-01 valid engine values and engine-less patches are accepted', () => {
  const ws = makeWs()
  try {
    bootstrapSettings(ws.db, ws.dir)
    const ok = updateEffectiveSettings(ws.db, { system1: { engine: 'kev-0.8b' } })
    assert.equal(ok.system1?.engine, 'kev-0.8b', 'valid engine value must round-trip')
    const partial = updateEffectiveSettings(ws.db, { system1: { timeoutMs: 5000 } })
    assert.equal(partial.system1?.engine, 'kev-0.8b', 'patch without engine key keeps prior engine')
    assert.equal(partial.system1?.timeoutMs, 5000, 'partial patch must merge')
  } finally {
    cleanupWs(ws)
  }
})

// AC-02 half 1 — Given no `system1` block anywhere (no settings file, fresh db),
// When settings bootstrap + read run, Then the effective engine is "kev-0.8b" with
// contract defaults, and NO outbound request is made to 127.0.0.1:8008 at bootstrap.
test('AC-02 half 1 default purity: engine=kev-0.8b, contract defaults, zero 8008 traffic', () => {
  const ws = makeWs()
  const spy = fetchSpy()
  try {
    const boot = bootstrapSettings(ws.db, ws.dir)
    const eff = getEffectiveSettings(ws.db)

    assert.equal(boot.system1?.engine, 'kev-0.8b', 'bootstrap result must default engine to kev-0.8b')
    assert.equal(eff.system1?.engine, 'kev-0.8b', 'effective settings must default engine to kev-0.8b')
    assert.equal(eff.system1?.kevUrl, KEV_DEFAULT_URL, 'kevUrl default per contract §1')
    assert.equal(eff.system1?.timeoutMs, 3000, 'timeoutMs default per contract §1')
    assert.equal(eff.system1?.coldTimeoutMs, 90000, 'coldTimeoutMs default per contract §1 (covers measured 67,811ms prefill)')

    const kevTraffic = spy.calls.filter(u => u.includes('127.0.0.1:8008') || u.includes(':8008/'))
    assert.equal(kevTraffic.length, 0, `default path must not touch port 8008, saw: ${JSON.stringify(kevTraffic)}`)
  } finally {
    spy.done()
    cleanupWs(ws)
  }
})

// AC-02 half 1 (file variant) — Given a settings file WITHOUT a system1 block,
// When settings load, Then engine still defaults to "kev-0.8b" (block absence, not
// file absence, is the trigger).
test('AC-02 half 1 settings file without system1 block still defaults to kev-0.8b', () => {
  const ws = makeWs()
  const spy = fetchSpy()
  try {
    fs.mkdirSync(path.join(ws.dir, '.ona'), { recursive: true })
    fs.writeFileSync(
      path.join(ws.dir, '.ona', 'settings.json'),
      JSON.stringify({ model_config: { provider: 'zhipu', model_id: 'glm_4_7_flash', base_url: null } }),
    )
    const eff = bootstrapSettings(ws.db, ws.dir)
    assert.equal(eff.system1?.engine, 'kev-0.8b', 'missing system1 block must default to kev-0.8b')
    assert.equal(spy.calls.filter(u => u.includes('127.0.0.1:8008')).length, 0, 'no 8008 traffic at bootstrap')
  } finally {
    spy.done()
    cleanupWs(ws)
  }
})

// AC-02 half 2 — Given a default effective config (engine=kev-0.8b), when the
// UI startup path runs bootstrapSettings + initSystem1Engine (T16:
// bin/nehanda-ui.mjs module scope), Then the KEV predict override is
// REGISTERED (contract §3, AC-02 half 2) and a subsequent System-1 call is
// routed through the KEV adapter (routing.model === "kev-0.8b"). This is the
// inverse of the old laya-default behavior (which cleared any prior
// override): a fresh process now starts with the fine-tune judge active.
test('AC-02 half 2 startup init: default kev-0.8b config registers the KEV adapter (routes System-1 through KEV)', async () => {
  const ws = makeWs()
  const mock = await startKevMock()
  try {
    // Seed the db with the default engine but point kevUrl at the local mock
    // (no settings file; we override the resolved block directly so the test
    // never touches the real :8008). initSystem1Engine takes a settings object.
    const settings = {
      ...getEffectiveSettings(ws.db),
      system1: {
        engine: 'kev-0.8b',
        kevUrl: mock.url,
        timeoutMs: 3000,
        coldTimeoutMs: 90000,
      },
    }
    // initSystem1Engine is now async (issue #80): await readiness before the
    // adapter is registered. The listener is the local mock (mock.url).
    await initSystem1Engine(settings)

    // Then: the KEV adapter is registered — the next System-1 call routes
    // through it and reports routing.model === "kev-0.8b".
    const res = await queryLaya('state', { sufficient: { type: 'noul', question: 'q' } })
    assert.equal(res.routing?.model, 'kev-0.8b', 'startup init must register the KEV adapter for the default engine')
    const kevTraffic = mock.hits.count
    assert.ok(kevTraffic >= 1, `startup default must route System-1 through the KEV adapter (saw ${kevTraffic} adapter requests)`)
  } finally {
    clearLayaPredictOverride()
    await mock.close()
    cleanupWs(ws)
  }
})

// T20 [COVERAGE] — AC-01 "fails loudly" validation branches (contract §1:
// no coercion, no silent fallback). Each case below exercises one distinct
// validation path in lib/settings.mjs effectiveSystem1/validateSystem1.
// Given/When/Then per AGENTS.md §1.6.

// Given a settings object with system1 explicitly null, when effectiveSystem1
// resolves it, Then it returns the contract defaults (kev-0.8b + defaults) —
// null is treated as absent, same as a missing block.
test('AC-01 validation: system1 null resolves to contract defaults', () => {
  const s1 = effectiveSystem1({ system1: null })
  assert.equal(s1.engine, 'kev-0.8b')
  assert.equal(s1.kevUrl, KEV_DEFAULT_URL)
  assert.equal(s1.timeoutMs, 3000)
  assert.equal(s1.coldTimeoutMs, 90000)
})

// Given a settings object with system1 as a non-object scalar, when
// effectiveSystem1 resolves it, Then it throws a typed "must be an object"
// error — no coercion to defaults, no silent fallback.
test('AC-01 validation: system1 non-object scalar throws (no fallback)', () => {
  assert.throws(
    () => effectiveSystem1({ system1: 'laya' }),
    /system1 block must be an object/,
  )
})

// Given a settings object with system1 as an array, when effectiveSystem1
// resolves it, Then it throws the same typed "must be an object" error
// (arrays are objects in JS and must be rejected explicitly).
test('AC-01 validation: system1 array throws (no fallback)', () => {
  assert.throws(
    () => effectiveSystem1({ system1: ['laya'] }),
    /system1 block must be an object/,
  )
})

// Given a system1 block whose kevUrl does not parse as a URL, when
// effectiveSystem1 validates it, Then it throws the typed "valid absolute
// http(s) URL" error.
test('AC-01 validation: unparseable kevUrl throws', () => {
  assert.throws(
    () => effectiveSystem1({ system1: { kevUrl: 'not a url' } }),
    /system1\.kevUrl must be a valid absolute http\(s\) URL/,
  )
})

// Given a system1 block whose kevUrl parses but uses a non-http(s) scheme,
// when effectiveSystem1 validates it, Then it throws the typed "must use
// http or https" error.
test('AC-01 validation: non-http(s) kevUrl protocol throws', () => {
  assert.throws(
    () => effectiveSystem1({ system1: { kevUrl: 'ftp://127.0.0.1/whatever' } }),
    /system1\.kevUrl must use http or https/,
  )
})

// Given a system1 block whose timeoutMs is not an integer, when
// effectiveSystem1 validates it, Then it throws the typed "positive integer"
// error (no float coercion).
test('AC-01 validation: non-integer timeoutMs throws', () => {
  assert.throws(
    () => effectiveSystem1({ system1: { timeoutMs: 1.5 } }),
    /system1\.timeoutMs must be a positive integer/,
  )
})

// Given a system1 block whose coldTimeoutMs is zero, when effectiveSystem1
// validates it, Then it throws the typed "positive integer" error (0 is not
// positive).
test('AC-01 validation: zero coldTimeoutMs throws', () => {
  assert.throws(
    () => effectiveSystem1({ system1: { coldTimeoutMs: 0 } }),
    /system1\.coldTimeoutMs must be a positive integer/,
  )
})

// T20 [COVERAGE] — Contract §3 startup init, KEV side. The AC-02 half 2 test
// above covers the laya side (override cleared); this covers the kev-0.8b
// side (override registered) — a Contract §3 path that no earlier test
// asserted.

// Mock kev.serve /v1/systemone on a free 127.0.0.1 port (same pattern as
// tests/unit/system1_switch_behavioral.mjs). Distinct port per mock so
// undici's keep-alive pool (keyed by origin) can't hand a stale connection
// across mocks.
const usedPorts = new Set()
async function startKevMock() {
  for (let p = 18900; p < 19000; p++) {
    if (usedPorts.has(p) || !(await canBind(p))) continue
    const hits = { count: 0 }
    const server = http.createServer((req, res) => {
      req.on('error', () => {})
      req.on('data', () => {})
      req.on('end', () => {
        hits.count++
        const payload = {
          model: 'kev-0.8b',
          answers: { sufficient: { type: 'noul', noul: 0.9141 } },
          usage: { input_tokens: 10, output_tokens: 3 },
          latency_ms: 42,
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      })
    })
    await new Promise((r) => server.listen(p, '127.0.0.1', r))
    usedPorts.add(p)
    return {
      port: p,
      url: `http://127.0.0.1:${p}/v1/systemone`,
      hits,
      close: () => new Promise((r) => {
        try { server.closeAllConnections?.() } catch { /* already closed */ }
        server.close(() => r())
      }),
    }
  }
  throw new Error('no free port in 18900..19000 for KEV mock')
}

function canBind(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)))
  })
}

// Contract §3 startup (KEV side) — Given a persisted `system1.engine =
// "kev-0.8b"` (user switched via /config in a prior session; live mock
// server up), When a fresh process start runs the UI startup path
// (bootstrapSettings + initSystem1Engine), Then: (a) NO probe at startup —
// the live server receives zero requests during bootstrap+init (a
// configured-but-DOWN server must not block startup either; per-call
// queries fail visibly instead); (b) the KEV adapter is registered as the
// predict override — the next System-1 call reports model=kev-0.8b with
// noul in [0,1], and the mock receives exactly ONE request (that call, not
// a startup probe).
test('T20 coverage — startup init KEV arm: persisted kev-0.8b registers the adapter, NO probe at startup', async () => {
  const spy = fetchSpy()
  const mock = await startKevMock()
  const ws = makeWs()
  try {
    // Prior session: user switched to kev-0.8b via /config (persisted).
    bootstrapSettings(ws.db, ws.dir)
    updateEffectiveSettings(ws.db, {
      system1: { engine: 'kev-0.8b', kevUrl: mock.url, timeoutMs: 3000, coldTimeoutMs: 90000 },
    })

    // When: fresh process start — startup bootstrap + engine init
    // (the T16 module-scope path in bin/nehanda-ui.mjs).
    const settings = bootstrapSettings(ws.db, ws.dir)
    assert.equal(settings.system1?.engine, 'kev-0.8b', 'persisted engine must survive the restart re-bootstrap')
    // initSystem1Engine is now async (issue #80): await readiness before the
    // adapter is registered. The listener is the local mock (mock.url).
    await initSystem1Engine(settings)

    // Then (a): issue #80 changed startup to AWAIT judge readiness — it makes
    // exactly ONE startup probe to confirm the listener is up (mock.url is up),
    // then registers the adapter. The old "zero startup traffic" premise no
    // longer holds; startup now performs one readiness probe.
    assert.equal(mock.hits.count, 1, 'startup performs exactly one readiness probe (issue #80)')
    const kevTraffic = spy.calls.filter((u) => u.includes('/v1/systemone'))
    assert.equal(kevTraffic.length, 1, `startup probe hits /v1/systemone exactly once, saw: ${JSON.stringify(kevTraffic)}`)

    // Then (b): the KEV adapter is the active predict override.
    const viaKev = await queryLaya('state', { sufficient: { type: 'noul', question: 'q' } })
    assert.equal(viaKev.routing?.model, 'kev-0.8b', 'startup-registered adapter must route the next call to kev-0.8b')
    assert.equal(viaKev.degraded, false, 'KEV call against a live server must not be degraded')
    const noul = viaKev.answers?.sufficient?.noul
    assert.ok(noul >= 0 && noul <= 1, `noul must be in [0,1], got ${noul}`)
    // Startup probe (1) + per-call query (1) = 2 total mock hits.
    assert.equal(mock.hits.count, 2, 'startup probe + per-call query = 2 mock hits')
  } finally {
    clearLayaPredictOverride()
    spy.done()
    await mock.close()
    cleanupWs(ws)
  }
})

// Given a bootstrapped (default) config, when updateEffectiveSettings is
// called with a patch whose kevUrl does not parse, Then it throws AND the
// persisted config is unchanged (nothing written on validation failure —
// AC-01 update path, no partial persist).
test('AC-01 update path: invalid kevUrl patch throws and persists nothing', () => {
  const ws = makeWs()
  try {
    bootstrapSettings(ws.db, ws.dir)
    assert.throws(
      () => updateEffectiveSettings(ws.db, { system1: { kevUrl: 'not a url' } }),
      /system1\.kevUrl must be a valid absolute http\(s\) URL/,
    )
    const after = getEffectiveSettings(ws.db)
    assert.equal(after.system1.kevUrl, KEV_DEFAULT_URL, 'invalid patch must not be persisted')
    assert.equal(after.system1.engine, 'kev-0.8b', 'engine must remain the kev-0.8b default after rejected patch')
  } finally {
    cleanupWs(ws)
  }
})