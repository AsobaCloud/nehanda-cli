// Issue #75 — System-1 engine switching (laya | kev-0.8b).
//
// Contract: .issues/kev-integration-contract.md §3 (init/switching) + §4
// (/config UX) + AC-03/AC-04/AC-06. Approved plan: /tmp/kev-integration/plan-t4.md.
//
//   - applySystem1Engine(db, patch, {print}) — patch is a PARTIAL system1 block
//     (e.g. {engine:'kev-0.8b'} or {timeoutMs:5000}). KEV target (engine change
//     or kevUrl/timeout change) → probeKevServer BEFORE persisting (D6: cold
//     budget, minimal payload). Failure → nothing persisted, no fallback,
//     previous engine intact; print the exact probe error + the launch command
//     `python -m kev.serve --run asoba/nehanda-decision-v2 --port <port>`
//     (port parsed from kevUrl). The launch hint names the fine-tune
//     checkpoint asoba/nehanda-decision-v2 (NOT the upstream
//     jaredpalmer/kev-0.8b): that is the 0.8B weights this adapter
//     (lib/kev.mjs) is expected to talk to (KEV_MODEL = "kev-0.8b" is the
//     served model id label).
//   - initSystem1Engine(settings) — at process startup: "laya" →
//     clearLayaPredictOverride(); "kev-0.8b" → setLayaPredictOverride(
//     createKevPredict(block)). NO probe — startup must not block on or fail
//     because a KEV server is down (a down server surfaces as a typed error on
//     the first real call → queryLaya's degraded path).
//
// Invariant (contract §3): lib/laya.mjs and lib/laya_sidecar.mjs are NEVER
// modified — the engine is swapped exclusively through the lib/laya.mjs
// predict-override seam (setLayaPredictOverride/clearLayaPredictOverride).
//
// Run: node --test --test-concurrency=1 tests/unit/system1_switch_behavioral.mjs
import { getEffectiveSettings, updateEffectiveSettings, effectiveSystem1 } from './settings.mjs'
import { createKevPredict, probeKevServer } from './kev.mjs'
import { setLayaPredictOverride, clearLayaPredictOverride } from './laya.mjs'

const LAUNCH_CMD_BASE = 'python -m kev.serve --run asoba/nehanda-decision-v2 --port'

/** Parse the port from a kevUrl for the launch hint (fallback: 8008). */
function portOf(kevUrl) {
  try {
    const u = new URL(kevUrl)
    return u.port || (u.protocol === 'https:' ? 443 : 80)
  } catch {
    return 8008
  }
}

/**
 * Switch the active System-1 engine (contract §3/§4).
 *
 * KEV target (engine change OR kevUrl/timeoutMs/coldTimeoutMs change) probes
 * BEFORE persisting — a failed preflight leaves settings, override, and
 * behavior exactly as they were (AC-03). Laya target persists immediately
 * (no probe; the sidecar is the machine-wide daemon, never probed over fetch)
 * and clears the override so the next System-1 call goes to the sidecar
 * (AC-06).
 *
 * @param {object} db - better-sqlite3 store (settings_snapshot scope)
 * @param {object} patch - partial system1 block, e.g. {engine:'kev-0.8b'}
 * @param {{print?: (line: string) => void}} [opts]
 * @returns {Promise<{ok:true, engine:string, probe?: object} | {ok:false, engine:string, probe: object}>}
 */
export async function applySystem1Engine(db, patch, { print = () => {} } = {}) {
  const current = effectiveSystem1(getEffectiveSettings(db))
  // Validate the EFFECTIVE (merged) target — invalid values throw and nothing
  // below runs (AC-01, via settings.effectiveSystem1). Note: effectiveSystem1
  // takes a SETTINGS-shaped object, so the merged block goes under .system1.
  const target = effectiveSystem1({ system1: { ...current, ...patch } })
  const engineChanged = target.engine !== current.engine
  const kevParamsChanged = ['kevUrl', 'timeoutMs', 'coldTimeoutMs'].some((k) => patch?.[k] !== undefined)

  if (target.engine === 'kev-0.8b' && (engineChanged || kevParamsChanged)) {
    // D6: probe with the COLD budget (a real server may still be cold) using
    // the minimal single-noul payload; probe never throws.
    const probe = await probeKevServer({ kevUrl: target.kevUrl, timeoutMs: target.coldTimeoutMs })
    if (!probe.ok) {
      // No persist, no fallback, previous engine untouched.
      print(`System-1 switch to "kev-0.8b" failed: ${probe.error}`)
      print(`KEV server unreachable at ${target.kevUrl} — start it with:`)
      print(`${LAUNCH_CMD_BASE} ${portOf(target.kevUrl)}`)
      return { ok: false, engine: current.engine, probe }
    }
    updateEffectiveSettings(db, { system1: target })
    setLayaPredictOverride(createKevPredict(target))
    print(`System-1 engine: "kev-0.8b" (probe ${probe.latencyMs} ms) — active.`)
    return { ok: true, engine: target.engine, probe }
  }

  // "laya" target (persist immediately — no probe) or a KEV patch that did not
  // change engine/kevUrl/timeouts (re-persist; no override churn).
  updateEffectiveSettings(db, { system1: target })
  if (target.engine === 'laya') {
    clearLayaPredictOverride()
  }
  print(`System-1 engine: "${target.engine}" — active.`)
  return { ok: true, engine: target.engine }
}

/**
 * Register/clear the predict override at process startup per the effective
 * engine (contract §3, AC-02). No probe — see module header.
 *
 * @param {object | null | undefined} settings - any settings object (defaults filled)
 * @returns {object} the validated effective system1 block
 */
export function initSystem1Engine(settings) {
  const block = effectiveSystem1(settings)
  if (block.engine === 'kev-0.8b') {
    setLayaPredictOverride(createKevPredict(block))
  } else {
    clearLayaPredictOverride()
  }
  return block
}