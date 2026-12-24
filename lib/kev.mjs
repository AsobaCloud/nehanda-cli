// Issue #75 — KEV 0.8b System-1 adapter (Contract §2, .issues/kev-integration-contract.md).
//
// Routes System-1 through a `kev.serve` endpoint (POST /v1/systemone) in place
// of the Laya sidecar, via the lib/laya.mjs predict-override seam
// (setLayaPredictOverride). This module is transport-only: it enforces the
// hard timeout budget, validates the response, and surfaces typed errors.
// Degradation (heuristic fallback answers) stays in queryLaya's unchanged
// behavior — the adapter NEVER retries and never falls back to Laya.
//
// Decisions (approved plan, /tmp/kev-integration/plan-t4.md):
//   D1 — coldTimeoutMs covers the FIRST call after factory creation (measured
//        67,811 ms cold prefill is a first-call property; follow-ups measured
//        427–455 ms warm). The budget is consumed pre-fetch regardless of
//        outcome. All later calls use timeoutMs.
//   D4 — the request body sends model:"kev-0.8b" and the response model must
//        echo it (kev/serve.py:257 echoes req.model; kev/api.py:47 defaults it
//        to "kev-latest" — without sending it the check would always fail
//        against the real server).
//   D5 — per answer, validate noul (noul questions), confidence (choice/score),
//        and every probabilities value as numbers in [0,1]. score (expected
//        value over levels) and choice (string) are not range-checked.
//   D6 — probeKevServer is called with the cold budget and a minimal single
//        noul question payload (GET /health 404s on kev.serve; omitting
//        questions 422s).
export class KevTimeoutError extends Error {
  constructor(message) {
    super(message)
    this.name = 'KevTimeoutError'
  }
}

export class KevHttpError extends Error {
  constructor(status, detail = '') {
    super(detail ? `KEV HTTP ${status}: ${detail}` : `KEV network error (status=${status})`)
    this.name = 'KevHttpError'
    this.status = status
  }
}

export class KevMalformedError extends Error {
  constructor(message) {
    super(message)
    this.name = 'KevMalformedError'
  }
}

const KEV_MODEL = 'kev-0.8b'

function inUnitRange(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1
}

/** D5 — validate all returned probabilities are in [0,1]; throws KevMalformedError. */
function validateAnswers(answers) {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
    throw new KevMalformedError('KEV response is missing a valid "answers" object')
  }
  for (const [name, ans] of Object.entries(answers)) {
    if (!ans || typeof ans !== 'object') continue
    if (ans.type === 'noul') {
      if (!inUnitRange(ans.noul)) {
        throw new KevMalformedError(`KEV response probability out of [0,1]: answers.${name}.noul=${JSON.stringify(ans.noul)}`)
      }
    } else {
      if (ans.confidence !== undefined && !inUnitRange(ans.confidence)) {
        throw new KevMalformedError(`KEV response probability out of [0,1]: answers.${name}.confidence=${JSON.stringify(ans.confidence)}`)
      }
      if (ans.probabilities && typeof ans.probabilities === 'object') {
        for (const [label, v] of Object.entries(ans.probabilities)) {
          if (!inUnitRange(v)) {
            throw new KevMalformedError(`KEV response probability out of [0,1]: answers.${name}.probabilities.${label}=${JSON.stringify(v)}`)
          }
        }
      }
    }
  }
}

/**
 * Create a KEV predict function matching the lib/laya.mjs override seam:
 * `async (state, questions) => { answers, usage, routing: { model } }`.
 *
 * Exactly ONE fetch per call — hard timeout via AbortSignal.timeout (AC-05;
 * fixes the Issue #74 harness gap where a cold call completed at 67,811 ms
 * under a 3000 ms budget without aborting).
 *
 * @param {object} cfg
 * @param {string} cfg.kevUrl - absolute URL of the /v1/systemone endpoint
 * @param {number} cfg.timeoutMs - steady-state budget (ms)
 * @param {number} cfg.coldTimeoutMs - first-call budget (ms)
 */
export function createKevPredict({ kevUrl, timeoutMs, coldTimeoutMs } = {}) {
  // D1: one-shot cold budget per factory. The factory is re-created on every
  // switch/startup, and the /config probe warms the server before the first
  // real predict, so first-call = the right cold boundary.
  let coldRemaining = true
  return async (state, questions) => {
    const budgetMs = coldRemaining ? coldTimeoutMs : timeoutMs
    coldRemaining = false

    let res
    try {
      res = await fetch(kevUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state, questions, model: KEV_MODEL }),
        signal: AbortSignal.timeout(budgetMs),
      })
    } catch (err) {
      // AbortSignal.timeout surfaces as DOMException name "TimeoutError".
      if (err && err.name === 'TimeoutError') {
        throw new KevTimeoutError(`KEV request to ${kevUrl} timed out after ${budgetMs} ms (hard AbortSignal.timeout)`)
      }
      throw new KevHttpError(null, err?.message || String(err))
    }

    if (!res.ok) {
      let detail = ''
      try { detail = (await res.text()).slice(0, 200) } catch { /* keep status */ }
      throw new KevHttpError(res.status, detail)
    }

    let data
    try {
      data = await res.json()
    } catch (err) {
      if (err && err.name === 'TimeoutError') {
        throw new KevTimeoutError(`KEV response read from ${kevUrl} timed out after ${budgetMs} ms (hard AbortSignal.timeout)`)
      }
      throw new KevMalformedError('KEV response is not valid JSON')
    }

    // D4: strict model echo check.
    if (data?.model !== KEV_MODEL) {
      throw new KevMalformedError(`KEV response model mismatch: expected "${KEV_MODEL}", got ${JSON.stringify(data?.model)}`)
    }
    // D5: probabilities in [0,1].
    validateAnswers(data.answers)

    return {
      answers: data.answers,
      usage: data.usage ?? {},
      routing: { model: KEV_MODEL },
    }
  }
}

/**
 * Preflight probe for the /config switch (Contract §4: probe BEFORE persist).
 * POSTs a minimal single-noul payload to kevUrl (GET /health 404s on
 * kev.serve; omitting questions 422s). Never throws — returns a status object.
 *
 * @returns {Promise<{ok:true, latencyMs:number} | {ok:false, status:number|null, error:string}>}
 */
export async function probeKevServer({ kevUrl, timeoutMs } = {}) {
  const started = Date.now()
  try {
    const res = await fetch(kevUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        state: 'System-1 engine probe',
        questions: { probe: { type: 'noul', instructions: 'Probe' } },
        model: KEV_MODEL,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const latencyMs = Date.now() - started
    if (res.ok) return { ok: true, latencyMs }
    let detail = ''
    try { detail = (await res.text()).slice(0, 200) } catch { /* keep status */ }
    return { ok: false, status: res.status, error: `HTTP ${res.status}${detail ? `: ${detail}` : ''}` }
  } catch (err) {
    if (err && err.name === 'TimeoutError') {
      return { ok: false, status: null, error: `probe to ${kevUrl} timed out after ${timeoutMs} ms` }
    }
    return { ok: false, status: null, error: err?.message || String(err) }
  }
}