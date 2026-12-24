// Issue #75 — T6 [RED] — KEV 0.8b adapter behavioral tests (AC-05 + response validation).
//
// Contract: .issues/kev-integration-contract.md §2 "Adapter Contract (lib/kev.mjs)":
//   - createKevPredict({kevUrl, timeoutMs, coldTimeoutMs}) → predict(state, questions),
//     matching the lib/laya.mjs predict-override seam (two positional args).
//   - Hard timeout via AbortSignal.timeout (AC-05; fixes the #74 harness gap where a
//     67,811 ms call completed under a 3000 ms budget without aborting).
//   - D1 (approved plan /tmp/kev-integration/plan-t4.md): the FIRST call after factory
//     creation uses coldTimeoutMs, all later calls use timeoutMs (consumed pre-fetch).
//   - D4: request body sends model:"kev-0.8b"; response model must echo "kev-0.8b"
//     (kev/serve.py:257 echoes req.model; kev/api.py:47 defaults it to "kev-latest").
//   - D5: validate noul / confidence / every probabilities value in [0,1].
//   - Typed errors (KevTimeoutError / KevHttpError / KevMalformedError); exactly ONE
//     fetch attempt per call — never silently retries against Laya.
//
// Behavioral spec (Given/When/Then):
//   G1 Given a mock /v1/systemone returning a valid 200 payload / When predict runs
//      / Then it resolves {answers, usage, routing:{model:"kev-0.8b"}} and the request
//      body carried state + questions + model:"kev-0.8b".
//   G2 Given a mock that sleeps past timeoutMs / When a steady-state call runs
//      (timeoutMs=400 after the one-shot cold budget was consumed) / Then it rejects
//      with KevTimeoutError well before server completion (hard abort, not completion)
//      with exactly one fetch attempt.
//   G3 Given a fresh factory (cold budget in effect) / When the first call hits a
//      1.2 s slow server under {timeoutMs:400, coldTimeoutMs:3000} / Then it succeeds —
//      proving the cold budget is actually used for the first call.
//   G4 Given HTTP 422 / HTTP 500 / connection-refused / When predict runs / Then
//      KevHttpError with status 422 / 500 / null respectively, one fetch attempt.
//   G5 Given a 200 whose noul probability is 1.7 / When predict runs / Then
//      KevMalformedError (all probabilities must be in [0,1]).
//   G6 Given a 200 whose model field is "other-model" / When predict runs / Then
//      KevMalformedError (model must echo "kev-0.8b").
//
// T6 RED state: lib/kev.mjs is the minimal stub — every case below must fail with
// ERR_ASSERTION (genuine assertion RED, no import/syntax failures). T7 replaces the
// stub with the real implementation; these tests must go GREEN unchanged.
//
// T8 [RED] extension — probeKevServer (Contract §2/§4, D6): the /config switch
// probes BEFORE persisting; the probe is POST-based (GET /health 404s on
// kev.serve) and never throws — it returns a status object.
//   P1 Given a mock /v1/systemone returning 200 / When probeKevServer runs /
//      Then {ok:true, latencyMs} and the request was a POST of a minimal
//      single-question payload with model "kev-0.8b".
//   P2 Given a closed port / When the probe runs / Then {ok:false, status:null,
//      error} naming the network failure — no throw.
//   P3 Given HTTP 422 / When the probe runs / Then {ok:false, status:422, error}.
//   P4 Given HTTP 500 / When the probe runs / Then {ok:false, status:500, error}.
//   P5 Given a server sleeping past the probe budget / When the probe runs /
//      Then {ok:false, status:null, error: timed out} well before completion
//      (hard AbortSignal.timeout, no hang).
// T8 RED technique: probeKevServer was implemented ahead of the T8/T9 split, so
// RED is verified by stub-swap — lib/kev.mjs is temporarily replaced by a copy
// whose probe resolves {ok:false, status:null, error:"probe stub"} (backup:
// /tmp/kev-integration/kev-impl-t7.mjs, stub: /tmp/kev-integration/kev-stub-t8.mjs).
//
// Run: node --test --test-concurrency=1 tests/unit/kev_adapter_behavioral.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'

import {
  createKevPredict,
  probeKevServer,
  KevTimeoutError,
  KevHttpError,
  KevMalformedError,
} from '../../lib/kev.mjs'

const VALID_PAYLOAD = {
  model: 'kev-0.8b',
  answers: { sufficient: { type: 'noul', noul: 0.9141 } },
  usage: { input_tokens: 10, output_tokens: 3 },
  latency_ms: 42,
}

const STATE = { summary: 'behavioral test state', transcript: 'user: hi\nassistant: hello' }
const QUESTIONS = { sufficient: { type: 'noul', question: 'Is the context sufficient?' } }

function canBind(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)))
  })
}

// Each mock gets a DISTINCT port so undici's global keep-alive pool (keyed by
// origin) can never hand a test a stale connection from a previous test's
// server (which was destroyed by closeAllConnections but may still be pooled).
const usedPorts = new Set()

/**
 * Mock kev.serve /v1/systemone on a free 127.0.0.1 port. cfg is mutable so a
 * test can switch status/body/sleepMs between calls. hit count is taken on
 * request-body completion (a small JSON body is flushed before any abort).
 */
async function startKevMock({ status = 200, body = VALID_PAYLOAD, sleepMs = 0 } = {}) {
  const cfg = { status, body, sleepMs }
  for (let p = 18200; p < 18700; p++) {
    if (usedPorts.has(p) || !(await canBind(p))) continue
    const hits = { count: 0, bodies: [], methods: [] }
    const server = http.createServer((req, res) => {
      let raw = ''
      hits.methods.push(req.method)
      req.on('data', (c) => { raw += c })
      req.on('error', () => {})
      req.on('end', () => {
        hits.count++
        hits.bodies.push(raw)
        const respond = () => {
          res.writeHead(cfg.status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(cfg.body))
        }
        if (cfg.sleepMs > 0) {
          // Clear on response 'close' (client disconnect), NOT request 'close':
          // the request stream's 'close' fires when the body is consumed (i.e.
          // immediately after 'end'), which would cancel the sleep before any
          // response goes out.
          const t = setTimeout(respond, cfg.sleepMs)
          res.on('close', () => clearTimeout(t))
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
      cfg,
      close: () => new Promise((r) => {
        try { server.closeAllConnections?.() } catch { /* already closed */ }
        server.close(() => r())
      }),
    }
  }
  throw new Error('no free port in 18200..18700 for KEV mock')
}

// G1 — happy path + request-body shape (D4).
test('G1 happy path: valid 200 → {answers, usage, routing:{model:"kev-0.8b"}}, body sends state+questions+model', async () => {
  const mock = await startKevMock()
  try {
    const predict = createKevPredict({ kevUrl: mock.url, timeoutMs: 2000, coldTimeoutMs: 4000 })
    const result = await predict(STATE, QUESTIONS)
    assert.equal(result.routing?.model, 'kev-0.8b', 'routing.model must be kev-0.8b')
    assert.equal(result.answers?.sufficient?.noul, 0.9141, 'answers must pass through')
    assert.ok(result.usage, 'usage must be present')
    assert.equal(mock.hits.count, 1, 'exactly one fetch attempt')
    const sent = JSON.parse(mock.hits.bodies[0])
    assert.deepEqual(sent.questions, QUESTIONS, 'request must send questions')
    assert.ok(sent.state, 'request must send state')
    assert.equal(sent.model, 'kev-0.8b', 'request must send model:"kev-0.8b" (D4)')
  } finally {
    await mock.close()
  }
})

// G2 — AC-05: steady-state hard timeout (abort, not completion).
test('G2 AC-05 steady hard timeout: sleep past timeoutMs → KevTimeoutError, abort not completion, one attempt', async () => {
  const mock = await startKevMock()
  try {
    const predict = createKevPredict({ kevUrl: mock.url, timeoutMs: 400, coldTimeoutMs: 800 })
    await predict(STATE, QUESTIONS) // fast call consumes the one-shot cold budget
    mock.cfg.sleepMs = 3000 // server now sleeps 3 s (>> steady budget)
    const hitsBefore = mock.hits.count
    const t0 = Date.now()
    await assert.rejects(
      predict(STATE, QUESTIONS),
      (err) => err instanceof KevTimeoutError && /timeout/i.test(err.message),
      'steady call must reject with KevTimeoutError (hard AbortSignal.timeout)',
    )
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 1600, `must abort well before server completion (took ${elapsed} ms)`)
    assert.equal(mock.hits.count, hitsBefore + 1, 'exactly one fetch attempt — no silent retry')
  } finally {
    await mock.close()
  }
})

// G3 — AC-05: the first call after factory creation uses coldTimeoutMs.
test('G3 AC-05 cold budget: first call uses coldTimeoutMs (1.2 s prefill covered by 3000 ms)', async () => {
  const mock = await startKevMock({ sleepMs: 1200 })
  try {
    const predict = createKevPredict({ kevUrl: mock.url, timeoutMs: 400, coldTimeoutMs: 3000 })
    const t0 = Date.now()
    const result = await predict(STATE, QUESTIONS)
    assert.equal(result.routing?.model, 'kev-0.8b', 'first (cold) call must succeed and route kev-0.8b')
    assert.ok(Date.now() - t0 >= 1100, 'call must actually wait for the slow (cold) server')
  } finally {
    await mock.close()
  }
})

// G4a — AC-05 / contract §2: non-200 → typed error with status.
test('G4a HTTP 422 → KevHttpError with status 422, one attempt', async () => {
  const mock = await startKevMock({ status: 422, body: { detail: 'questions: field required (min_length=1)' } })
  try {
    const predict = createKevPredict({ kevUrl: mock.url, timeoutMs: 2000, coldTimeoutMs: 4000 })
    await assert.rejects(
      predict(STATE, QUESTIONS),
      (err) => err instanceof KevHttpError && err.status === 422,
      'non-200 must reject with KevHttpError carrying the HTTP status',
    )
    assert.equal(mock.hits.count, 1, 'no silent retry on HTTP error')
  } finally {
    await mock.close()
  }
})

// G4b — HTTP 500 variant.
test('G4b HTTP 500 → KevHttpError with status 500, one attempt', async () => {
  const mock = await startKevMock({ status: 500, body: { detail: 'internal server error' } })
  try {
    const predict = createKevPredict({ kevUrl: mock.url, timeoutMs: 2000, coldTimeoutMs: 4000 })
    await assert.rejects(
      predict(STATE, QUESTIONS),
      (err) => err instanceof KevHttpError && err.status === 500,
      '500 must reject with KevHttpError status 500',
    )
    assert.equal(mock.hits.count, 1, 'no silent retry on HTTP error')
  } finally {
    await mock.close()
  }
})

// G4c — network failure (connection refused) → KevHttpError status null.
test('G4c connection refused → KevHttpError with status null', async () => {
  let port = null
  for (let p = 18500; p < 18700; p++) {
    if (usedPorts.has(p)) continue
    if (await canBind(p)) { port = p; break }
  }
  assert.ok(port, 'found a free (refusing) port')
  const predict = createKevPredict({
    kevUrl: `http://127.0.0.1:${port}/v1/systemone`,
    timeoutMs: 1500,
    coldTimeoutMs: 3000,
  })
  await assert.rejects(
    predict(STATE, QUESTIONS),
    (err) => err instanceof KevHttpError && err.status === null,
    'network failure must be KevHttpError with status null',
  )
})

// G5 — D5: probability outside [0,1] → typed malformed error.
test('G5 noul probability 1.7 → KevMalformedError (probabilities must be in [0,1])', async () => {
  const mock = await startKevMock({
    status: 200,
    body: { ...VALID_PAYLOAD, answers: { sufficient: { type: 'noul', noul: 1.7 } } },
  })
  try {
    const predict = createKevPredict({ kevUrl: mock.url, timeoutMs: 2000, coldTimeoutMs: 4000 })
    await assert.rejects(
      predict(STATE, QUESTIONS),
      (err) => err instanceof KevMalformedError && /prob/i.test(err.message),
      'probability outside [0,1] must reject with KevMalformedError',
    )
  } finally {
    await mock.close()
  }
})

// G6 — D4: response model must echo "kev-0.8b".
test('G6 response model "other-model" → KevMalformedError (model echo check)', async () => {
  const mock = await startKevMock({ status: 200, body: { ...VALID_PAYLOAD, model: 'other-model' } })
  try {
    const predict = createKevPredict({ kevUrl: mock.url, timeoutMs: 2000, coldTimeoutMs: 4000 })
    await assert.rejects(
      predict(STATE, QUESTIONS),
      (err) => err instanceof KevMalformedError && /model/i.test(err.message),
      'model mismatch must reject with KevMalformedError',
    )
  } finally {
    await mock.close()
  }
})

// P1 — probe success: POST-based, minimal payload, {ok:true, latencyMs}.
test('P1 probe: live mock 200 → {ok:true, latencyMs}, POST minimal single-question payload with model', async () => {
  const mock = await startKevMock()
  try {
    const t0 = Date.now()
    const result = await probeKevServer({ kevUrl: mock.url, timeoutMs: 2000 })
    const elapsed = Date.now() - t0
    assert.equal(result.ok, true, 'probe must report ok:true for a live server')
    assert.equal(typeof result.latencyMs, 'number', 'probe must report latencyMs')
    assert.ok(result.latencyMs >= 0 && result.latencyMs <= elapsed + 5, 'latencyMs must be a plausible duration')
    assert.equal(mock.hits.count, 1, 'probe must make exactly one request')
    assert.deepEqual(mock.hits.methods, ['POST'], 'probe must be POST-based (GET /health 404s on kev.serve)')
    const sent = JSON.parse(mock.hits.bodies[0])
    assert.ok(sent.state, 'probe must send a state')
    assert.equal(Object.keys(sent.questions).length, 1, 'probe must send a MINIMAL single-question payload (D6)')
    assert.equal(sent.model, 'kev-0.8b', 'probe must send model:"kev-0.8b"')
  } finally {
    await mock.close()
  }
})

// P2 — probe on a closed port: {ok:false, status:null, error}, never throws.
test('P2 probe: connection refused → {ok:false, status:null, error}, no throw', async () => {
  let port = null
  for (let p = 18500; p < 18700; p++) {
    if (usedPorts.has(p)) continue
    if (await canBind(p)) { port = p; break }
  }
  assert.ok(port, 'found a free (refusing) port')
  const result = await probeKevServer({ kevUrl: `http://127.0.0.1:${port}/v1/systemone`, timeoutMs: 1500 })
  assert.equal(result.ok, false, 'probe must report ok:false on network failure')
  assert.equal(result.status, null, 'network failure must have status null')
  assert.match(result.error, /fetch failed|refused|ECONNREFUSED/i, `error must name the network failure, got: ${result.error}`)
})

// P3 — probe on HTTP 422: {ok:false, status:422, error}.
test('P3 probe: HTTP 422 → {ok:false, status:422, error}', async () => {
  const mock = await startKevMock({ status: 422, body: { detail: 'questions: field required (min_length=1)' } })
  try {
    const result = await probeKevServer({ kevUrl: mock.url, timeoutMs: 2000 })
    assert.equal(result.ok, false, 'probe must report ok:false on 422')
    assert.equal(result.status, 422, 'probe must carry the HTTP status')
    assert.match(result.error, /422/, `error must mention the status, got: ${result.error}`)
  } finally {
    await mock.close()
  }
})

// P4 — probe on HTTP 500: {ok:false, status:500, error}.
test('P4 probe: HTTP 500 → {ok:false, status:500, error}', async () => {
  const mock = await startKevMock({ status: 500, body: { detail: 'internal server error' } })
  try {
    const result = await probeKevServer({ kevUrl: mock.url, timeoutMs: 2000 })
    assert.equal(result.ok, false, 'probe must report ok:false on 500')
    assert.equal(result.status, 500, 'probe must carry the HTTP status')
    assert.match(result.error, /500/, `error must mention the status, got: ${result.error}`)
  } finally {
    await mock.close()
  }
})

// P5 — probe hard timeout: sleeping server → {ok:false, status:null, error: timed out}
// well before server completion (AbortSignal.timeout, no hang).
test('P5 probe: server sleeps past budget → {ok:false, status:null, timed out}, abort not completion', async () => {
  const mock = await startKevMock({ sleepMs: 3000 })
  try {
    const t0 = Date.now()
    const result = await probeKevServer({ kevUrl: mock.url, timeoutMs: 400 })
    const elapsed = Date.now() - t0
    assert.equal(result.ok, false, 'probe must report ok:false on timeout')
    assert.equal(result.status, null, 'timeout must have status null')
    assert.match(result.error, /timed out|timeout/i, `error must mention the timeout, got: ${result.error}`)
    assert.ok(elapsed < 1600, `probe must abort well before server completion (took ${elapsed} ms)`)
  } finally {
    await mock.close()
  }
})