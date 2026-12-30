// Issue #75 — T10 [RED] — Switch to KEV, unreachable (AC-03).
//
// Contract: .issues/kev-integration-contract.md AC-03 — selecting "kev-0.8b"
// while the KEV port is down must fail the POST /v1/systemone preflight, must
// NOT persist, must print the exact error + the launch command, and must leave
// the previous engine intact.
//
// Approved plan (/tmp/kev-integration/plan-t4.md): applySystem1Engine(db,
// patch, {print}) — KEV target (engine change or kevUrl/timeout change) probes
// BEFORE persisting (D6: cold budget, minimal payload); failure → no persist,
// no fallback, print exact error + `python -m kev.serve --run
// asoba/nehanda-decision-v2 --port <port>` (port parsed from kevUrl). The
// launch hint names the fine-tune checkpoint (asoba/nehanda-decision-v2),
// not the upstream jaredpalmer/kev-0.8b model.
//
// Behavioral spec (Given/When/Then) — S1 (AC-03):
//   Given engine "laya" (default), a free (down) port, and a marker override
//     registered (sentinel for "the previously active engine")
//   When applySystem1Engine(db, {engine:"kev-0.8b", kevUrl:<down port>}, {print})
//   Then result.ok === false;
//        settings NOT persisted (engine still "laya", kevUrl still the default);
//        printed output contains the probe's exact error AND the exact launch
//        command with the configured port;
//        previous engine intact — the marker override is still active
//        (queryLaya routing.model === "marker-engine");
//        exactly ONE fetch attempt, targeting only the configured kevUrl
//        (preflight ran, no retry, no other engine traffic).
//
// T10 RED state: lib/system1.mjs is a minimal stub with the WRONG behavior
// (persist immediately, no preflight probe, registers a stub override) — S1
// must fail with ERR_ASSERTION (genuine assertion RED, no import/syntax
// failures; T3/T6 precedent). T11 replaces the stub with the real
// implementation; S1 must go GREEN unchanged.
//
// T12 [RED] extension — S2 (AC-06): round-trip back to "laya" after a
// successful switch to "kev-0.8b" (mock up) — the laya branch must persist
// "laya" immediately (no probe) and clear the override so the next System-1
// call routes to the Laya sidecar path (zero fetch traffic — fetch spy).
// T12 RED technique (same as T8): the laya branch was implemented during the
// T11 pass, so RED is verified by stub-swap — lib/system1.mjs is temporarily
// replaced by a copy whose laya branch does NOT call clearLayaPredictOverride
// (stub: /tmp/kev-integration/system1-stub-t12.mjs, implementation backup:
// /tmp/kev-integration/system1-impl-t11.mjs).
//
// Run: node --test --test-concurrency=1 tests/unit/system1_switch_behavioral.mjs
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'

import { openStore, closeStore } from '../../lib/store.mjs'
import { getEffectiveSettings, effectiveSystem1 } from '../../lib/settings.mjs'
import {
  setLayaPredictOverride,
  clearLayaPredictOverride,
  queryLaya,
} from '../../lib/laya.mjs'
import { applySystem1Engine, initSystem1Engine } from '../../lib/system1.mjs'

// Issue #80 hermeticity: initSystem1Engine now awaits judge readiness and
// calls ensureKehRuntime, which short-circuits when the .kehanda-kev-ready
// marker exists. Point KEHANDA_HOME at a per-test tmpdir with a marker so
// ensureKehRuntime short-circuits and initSystem1Engine just probes the
// (mock) listener — deterministic, independent of real $HOME/.kehanda state.
const KEHANDA_TEST_HOME = path.join(os.tmpdir(), `kehanda-switch-${process.pid}-`)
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

const KEV_DEFAULT_URL = 'http://127.0.0.1:8008/v1/systemone'
const LAUNCH_CMD_PREFIX = 'python -m kev.serve --run asoba/nehanda-decision-v2 --port '
const Q = { sufficient: { type: 'noul', question: 'q' } }

// Mock kev.serve /v1/systemone on a free 127.0.0.1 port (same pattern as
// tests/unit/kev_adapter_behavioral.mjs). Distinct port per mock so undici's
// keep-alive pool (keyed by origin) can't hand a stale connection across mocks.
const usedPorts = new Set()
async function startKevMock({ sleepMs = 0 } = {}) {
  for (let p = 18800; p < 18900; p++) {
    if (usedPorts.has(p) || !(await canBind(p))) continue
    const hits = { count: 0 }
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('error', () => {})
      req.on('end', () => {
        hits.count++
        const payload = {
          model: 'kev-0.8b',
          answers: { sufficient: { type: 'noul', noul: 0.9141 } },
          usage: { input_tokens: 10, output_tokens: 3 },
          latency_ms: 42,
        }
        const respond = () => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(payload))
        }
        if (sleepMs > 0) {
          const t = setTimeout(respond, sleepMs)
          res.on('close', () => clearTimeout(t)) // response 'close' = client disconnect
        } else {
          respond()
        }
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
  throw new Error('no free port in 18800..18900 for KEV mock')
}

let wsSeq = 0
function makeWs() {
  wsSeq++
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `system1-switch-${process.pid}-${wsSeq}-`))
  const dbPath = path.join(dir, 'test.db')
  const db = openStore(dbPath)
  return { dir, db, dbPath }
}
function cleanupWs(ws) {
  try { closeStore(ws.dbPath) } catch {}
  fs.rmSync(ws.dir, { recursive: true, force: true })
}

function canBind(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)))
  })
}

/** Install a fetch spy; returns the list of called URLs. Restores on done(). */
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

// S1 — AC-03: switch to "kev-0.8b" while the port is down.
test('S1 AC-03: kev-0.8b with port down → preflight fails, NOT persisted, exact error + launch cmd, previous engine intact', async () => {
  const ws = makeWs()
  const spy = fetchSpy()
  // Find a free (refusing) port — deterministic "server down" without
  // depending on 8008 actually being free on the machine.
  let port = null
  for (let p = 18700; p < 18900; p++) {
    if (await canBind(p)) { port = p; break }
  }
  assert.ok(port, 'found a free (down) port')
  const downUrl = `http://127.0.0.1:${port}/v1/systemone`

  // Marker override = sentinel for "the previously active engine". The sidecar
  // path never uses fetch (Unix socket), so the fetch spy also proves no
  // other-engine traffic.
  setLayaPredictOverride(async () => ({ answers: {}, usage: {}, routing: { model: 'marker-engine' } }))
  try {
    const before = await queryLaya('state', { sufficient: { type: 'noul', question: 'q' } })
    assert.equal(before.routing?.model, 'marker-engine', 'marker override is the active engine before the switch')

    const prints = []
    const result = await applySystem1Engine(
      ws.db,
      { engine: 'kev-0.8b', kevUrl: downUrl },
      { print: (line) => prints.push(String(line)) },
    )
    const output = prints.join('\n')

    // Fails the preflight.
    assert.equal(result.ok, false, `switch must fail when the KEV server is unreachable, got: ${JSON.stringify(result)}`)

    // Config NOT persisted — still the default engine, kevUrl untouched.
    // (With the default now kev-0.8b, a failed switch leaves the persisted
    // block at the default; the runtime override is what's asserted intact
    // below. The point of this assertion is that the failed probe did not
    // persist the down kevUrl or change the stored engine from its baseline.)
    const after = getEffectiveSettings(ws.db)
    assert.equal(after.system1?.engine, 'kev-0.8b', 'failed switch must not persist the engine (still the default)')
    assert.equal(after.system1?.kevUrl, KEV_DEFAULT_URL, 'failed switch must not persist kevUrl')

    // Printed output carries the probe's exact error + the exact launch command.
    assert.match(output, /fetch failed|ECONNREFUSED|refused/i, `output must contain the probe's exact error, got: ${output}`)
    assert.ok(
      output.includes(LAUNCH_CMD_PREFIX + port),
      `output must contain the exact launch command with the configured port, got: ${output}`,
    )

    // Previous engine intact — marker override still active.
    const afterProbe = await queryLaya('state', { sufficient: { type: 'noul', question: 'q' } })
    assert.equal(afterProbe.routing?.model, 'marker-engine', 'previous engine (marker override) must be intact after a failed switch')

    // Preflight ran exactly once, only against the configured kevUrl.
    assert.equal(spy.calls.length, 1, `exactly one fetch attempt (preflight, no retry), got: ${JSON.stringify(spy.calls)}`)
    assert.equal(spy.calls[0], downUrl, 'the only fetch must target the configured kevUrl')
  } finally {
    clearLayaPredictOverride()
    spy.done()
    cleanupWs(ws)
  }
})

// S2 — AC-06: round-trip switch back to "laya" after a successful switch to KEV.
// The sidecar path never uses fetch (machine-wide daemon over a Unix socket),
// so zero fetch traffic on the post-switch call proves the override was
// cleared and the call routed to the Laya path — regardless of whether the
// sidecar itself is up on this machine (degraded path is fine).
test('S2 AC-06: kev-0.8b (mock up) → back to laya: override cleared, "laya" persisted, next call has zero fetch traffic', async () => {
  const ws = makeWs()
  const spy = fetchSpy()
  const mock = await startKevMock()
  try {
    // Switch #1: to "kev-0.8b" with the mock live — probe passes, persists,
    // registers the KEV adapter override.
    const p1 = []
    const r1 = await applySystem1Engine(ws.db, { engine: 'kev-0.8b', kevUrl: mock.url }, { print: (l) => p1.push(String(l)) })
    assert.equal(r1.ok, true, `switch to kev-0.8b with a live mock must succeed, got: ${JSON.stringify(r1)}`)
    assert.equal(getEffectiveSettings(ws.db).system1?.engine, 'kev-0.8b', 'successful switch must persist the engine')

    // Intermediate state: System-1 now routes through the KEV adapter (fetch to the mock).
    const viaKev = await queryLaya('state', Q)
    assert.equal(viaKev.routing?.model, 'kev-0.8b', 'while active, System-1 must route to the KEV adapter')
    const kevFetches = spy.calls.filter((u) => u === mock.url).length
    assert.equal(kevFetches, 2, `probe + one adapter call must be the only mock traffic (got ${kevFetches})`)

    // Switch #2: back to "laya" — persists immediately, no probe.
    const p2 = []
    const r2 = await applySystem1Engine(ws.db, { engine: 'laya' }, { print: (l) => p2.push(String(l)) })
    const out2 = p2.join('\n')
    assert.equal(r2.ok, true, `switch back to laya must succeed, got: ${JSON.stringify(r2)}`)
    assert.equal(getEffectiveSettings(ws.db).system1?.engine, 'laya', 'switch-back must persist "laya"')
    assert.match(out2, /laya/, `switch-back must report the active engine, got: ${out2}`)
    assert.equal(spy.calls.filter((u) => u === mock.url).length, 2, 'switching back must NOT probe (no extra mock traffic)')

    // Next System-1 call: routed to the Laya path — zero fetch traffic.
    const before = spy.calls.length
    const viaLaya = await queryLaya('state', Q)
    assert.equal(spy.calls.length, before, `next call after switch-back must make zero fetch calls (got ${spy.calls.length - before} extra: ${JSON.stringify(spy.calls.slice(before))})`)
    assert.notEqual(viaLaya.routing?.model, 'kev-0.8b', 'next call must not route to the KEV adapter')
  } finally {
    clearLayaPredictOverride()
    spy.done()
    await mock.close()
    cleanupWs(ws)
  }
})

// S3 — AC-04: switch to "kev-0.8b" with the server REACHABLE.
// T14 RED technique (same as T8/T12): the KEV success path was implemented
// during the T11 pass, so RED is verified by stub-swap — lib/system1.mjs is
// temporarily replaced by a copy whose KEV success branch does NOT register
// the override (stub: /tmp/kev-integration/system1-stub-t14.mjs).
test('S3 AC-04: kev-0.8b reachable → probe passes, persisted, override registered, next call reports model + probs in [0,1]', async () => {
  const ws = makeWs()
  const spy = fetchSpy()
  const mock = await startKevMock()
  try {
    const prints = []
    const result = await applySystem1Engine(ws.db, { engine: 'kev-0.8b', kevUrl: mock.url }, { print: (l) => prints.push(String(l)) })
    const output = prints.join('\n')

    // Preflight passes and the switch succeeds.
    assert.equal(result.ok, true, `switch must succeed with a live server, got: ${JSON.stringify(result)}`)
    assert.equal(result.engine, 'kev-0.8b', 'result must report the active engine')
    assert.equal(result.probe?.ok, true, 'result must carry the successful probe')
    assert.equal(typeof result.probe?.latencyMs, 'number', 'probe must carry latencyMs')

    // Persisted.
    const after = getEffectiveSettings(ws.db)
    assert.equal(after.system1?.engine, 'kev-0.8b', 'engine must be persisted')
    assert.equal(after.system1?.kevUrl, mock.url, 'kevUrl must be persisted')

    // Printed confirmation carries the engine + the probe latency.
    assert.match(output, /kev-0\.8b/, `output must report the engine, got: ${output}`)
    assert.match(output, /probe \d+ ms/, `output must report the probe latency, got: ${output}`)

    // Next System-1 call reports model=kev-0.8b with all probabilities in [0,1].
    const viaKev = await queryLaya('state', Q)
    assert.equal(viaKev.routing?.model, 'kev-0.8b', 'next call must report model=kev-0.8b')
    const noul = viaKev.answers?.sufficient?.noul
    assert.equal(typeof noul, 'number', 'noul answer must be a number')
    assert.ok(noul >= 0 && noul <= 1, `noul must be in [0,1], got ${noul}`)
    assert.equal(noul, 0.9141, 'noul must pass through from the server')
    assert.equal(spy.calls.filter((u) => u === mock.url).length, 2, 'only the probe + the adapter call may hit the mock')

    // Exactly preflight + one adapter request — no more.
    assert.equal(mock.hits.count, 2, `preflight probe + one adapter call expected, got ${mock.hits.count} requests`)
  } finally {
    clearLayaPredictOverride()
    spy.done()
    await mock.close()
    cleanupWs(ws)
  }
})

// S4 — Issue #79 / operator directive: "kev is supposed to be the default now".
// AC-02 (startup): effectiveSystem1(null) MUST resolve engine="kev-0.8b" with
// the default kevUrl, so a fresh process registers the KEV adapter at startup
// (bin/nehanda-ui.mjs:1130 → initSystem1Engine → setLayaPredictOverride). This
// is the default-contract guard: if someone reverts the default to "laya"
// (lib/settings.mjs DEFAULT_EFFECTIVE.system1.engine), this test goes RED.
// It also asserts the launch hint names the fine-tune checkpoint
// (asoba/nehanda-decision-v2), NOT the upstream jaredpalmer/kev-0.8b — the
// weights this adapter is expected to talk to.
test('S4 default-engine: effectiveSystem1(null) → engine=kev-0.8b + default kevUrl; startup registers KEV adapter; launch hint names asoba/nehanda-decision-v2', () => {
  // Default resolution — no settings object at all (fresh process).
  const block = effectiveSystem1(null)
  assert.equal(block.engine, 'kev-0.8b', `default engine must be "kev-0.8b", got "${block.engine}"`)
  assert.equal(block.kevUrl, KEV_DEFAULT_URL, `default kevUrl must be ${KEV_DEFAULT_URL}, got "${block.kevUrl}"`)
  assert.equal(block.timeoutMs, 3000, 'default timeoutMs must remain 3000')
  assert.equal(block.coldTimeoutMs, 90000, 'default coldTimeoutMs must remain 90000')

  // A settings object WITHOUT a system1 block (legacy) ALSO defaults to kev.
  const legacy = effectiveSystem1({ model_config: { provider: 'zhipu' } })
  assert.equal(legacy.engine, 'kev-0.8b', 'a settings object without a system1 block must default to "kev-0.8b"')

  // Startup wiring: initSystem1Engine on the default block registers the KEV
  // predict override (contract §3, AC-02 half 2). Assert registration by
  // routing a System-1 call through the registered override to a local mock
  // and observing routing.model === 'kev-0.8b'. We do NOT touch the network
  // beyond the mock; we always clear the override in finally.
  return (async () => {
    const mock = await startKevMock()
    try {
      // initSystem1Engine is now async (issue #80): it awaits judge readiness
      // (ensureKehServerRunning) before registering the adapter. The listener
      // is the local mock (mock.url), so readiness is detected quickly.
      await initSystem1Engine({ system1: { ...block, kevUrl: mock.url } })
      const viaKev = await queryLaya('state', Q)
      assert.equal(viaKev.routing?.model, 'kev-0.8b', 'startup default must register the KEV adapter (routing.model=kev-0.8b)')
      const noul = viaKev.answers?.sufficient?.noul
      assert.equal(typeof noul, 'number', 'noul answer must be a number')
      assert.ok(noul >= 0 && noul <= 1, `noul must be in [0,1], got ${noul}`)
    } finally {
      clearLayaPredictOverride()
      await mock.close()
    }
  })()
})
