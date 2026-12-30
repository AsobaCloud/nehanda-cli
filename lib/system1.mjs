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
//
//   - initSystem1Engine(settings) — at process startup (ASYNC, awaits
//     judge readiness before returning):
//       • "laya" → clearLayaPredictOverride() (the Laya sidecar is the
//         machine-wide daemon; no probe, no spawn).
//       • "kev-0.8b" → ensure the KEV serving runtime (uv + the `kev` serve
//         deps) is available (lib/scripts/ensure-kev-env.sh is idempotent and
//         writes the .kehanda-kev-ready marker), then probe kevUrl; if the
//         listener is down, spawn `uv run --extra serve python -m kev.serve
//         --run asoba/nehanda-decision-v2 --port <port>` and poll
//         probeKevServer under coldTimeoutMs until /v1/systemone responds.
//         Only after the server is confirmed ready do we register
//         setLayaPredictOverride(createKevPredict(block)). On coldTimeoutMs
//         expiry, throw a typed error with the probe failure message (no
//         silent fallback) so startup fails loudly.
//
//   Issue #80 (this change): asoba/nehanda-decision-v2 is the DEFAULT
//   System-1 judge. Running `nehanda` must bring the judge online
//   automatically — no separate operator `python -m kev.serve` step. The
//   install path (scripts/postinstall.mjs → lib/scripts/ensure-kev-env.sh)
//   self-provisions the serving runtime; the startup path (this file)
//   auto-spawns the server if it is not already up and waits for readiness.
//
// Invariant (contract §3): lib/laya.mjs and lib/laya_sidecar.mjs are NEVER
// modified — the engine is swapped exclusively through the lib/laya.mjs
// predict-override seam (setLayaPredictOverride/clearLayaPredictOverride).
//
// Run: node --test --test-concurrency=1 tests/unit/system1_switch_behavioral.mjs
//      node --test --test-concurrency=1 tests/unit/system1_kev_autostart_behavioral.mjs
import { getEffectiveSettings, updateEffectiveSettings, effectiveSystem1 } from './settings.mjs'
import { createKevPredict, probeKevServer } from './kev.mjs'
import { setLayaPredictOverride, clearLayaPredictOverride } from './laya.mjs'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const LAUNCH_CMD_BASE = 'python -m kev.serve --run asoba/nehanda-decision-v2 --port'
const UV_SERVE_CMD = 'uv run --extra serve python -m kev.serve --run asoba/nehanda-decision-v2 --port'
// Resolve the provisioning marker at call time (not at module load) so the
// current $KEHANDA_HOME / $HOME are honored when ensureKehRuntime runs. Issue
// #80: the startup path must short-circuit only when the REAL current marker
// is present; a frozen module-load path would misreport readiness if the env
// changes (e.g. in tests or a relaunch with a different KEHANDA_HOME).
function kehMarkerPath() {
  return path.join(process.env.KEHANDA_HOME || path.join(process.env.HOME || '/tmp', '.kehanda'), '.kehanda-kev-ready')
}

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
 * Ensure the KEV serving runtime (uv + the `kev` serve deps) is available by
 * invoking lib/scripts/ensure-kev-env.sh. Idempotent — the script exits 0
 * immediately if the .kehanda-kev-ready marker is present and the HF cache has
 * the checkpoint. Fails loudly on error (non-zero exit).
 *
 * @param {string} cwd - repository root (for locating the script)
 * @param {(line: string) => void} [print]
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function ensureKehRuntime(cwd, print = () => {}) {
  // If the marker is present, the runtime is already provisioned — skip.
  if (fs.existsSync(kehMarkerPath())) {
    return { ok: true }
  }
  const script = path.join(cwd || '.', 'lib', 'scripts', 'ensure-kev-env.sh')
  if (!fs.existsSync(script)) {
    return { ok: false, error: `KEV provisioning script not found at ${script}. Run: npm install (postinstall) to provision the KEV serving runtime.` }
  }
  print(`[kehanda] Ensuring KEV serving runtime (uv + kev serve deps) ...`)
  const res = spawnSync('bash', [script], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env },
    cwd,
  })
  if (res.error) return { ok: false, error: String(res.error.message || res.error) }
  if (res.status !== 0) return { ok: false, error: `ensure-kev-env.sh exited ${res.status}` }
  return { ok: true }
}

/**
 * Spawn the KEV server if the kevUrl listener is not already up, then poll
 * probeKevServer under coldTimeoutMs until /v1/systemone responds.
 *
 * @param {object} block - validated effective system1 block (engine, kevUrl, timeoutMs, coldTimeoutMs)
 * @param {string} cwd   - repository root
 * @param {(line: string) => void} [print]
 * @returns {Promise<{ok: boolean, error?: string, pid?: number}>}
 */
async function ensureKehServerRunning(block, cwd, print = () => {}) {
  const port = portOf(block.kevUrl)

  // 1. Ensure the serving runtime (uv + kev deps) is provisioned. Idempotent.
  const runtime = await ensureKehRuntime(cwd, print)
  if (!runtime.ok) return { ok: false, error: runtime.error }

  // 2. Probe the listener. If it is already up, we are done.
  const initialProbe = await probeKevServer({ kevUrl: block.kevUrl, timeoutMs: block.coldTimeoutMs })
  if (initialProbe.ok) return { ok: true, alreadyUp: true }

  // 3. Spawn the server. Use the documented `uv run --extra serve` command.
  print(`[kehanda] Spawning KEV server: ${UV_SERVE_CMD} ${port}`)
  const child = spawn('uv', [
    'run', '--extra', 'serve',
    'python', '-m', 'kev.serve',
    '--run', 'asoba/nehanda-decision-v2',
    '--port', String(port),
  ], {
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
    cwd,
    env: { ...process.env },
  })
  if (child.pid == null) return { ok: false, error: 'failed to spawn KEV server (no pid)' }
  child.unref()

  // 4. Poll probeKevServer under coldTimeoutMs until /v1/systemone responds.
  const deadline = Date.now() + block.coldTimeoutMs
  const pollInterval = 500
  while (Date.now() < deadline) {
    await delay(pollInterval)
    const probe = await probeKevServer({ kevUrl: block.kevUrl, timeoutMs: 2000 })
    if (probe.ok) {
      print(`[kehanda] KEV server is ready (probe ${probe.latencyMs} ms).`)
      return { ok: true, pid: child.pid }
    }
  }

  // 5. Timed out — kill the spawned child and fail loudly.
  try { process.kill(child.pid, 'SIGTERM') } catch { /* already exited */ }
  return {
    ok: false,
    pid: child.pid,
    error: `KEV server did not become ready within ${block.coldTimeoutMs} ms at ${block.kevUrl}. ` +
      `Start it manually with: ${UV_SERVE_CMD} ${port}`,
  }
}

/**
 * Register/clear the predict override at process startup per the effective
 * engine (contract §3, AC-02). ASYNC — awaits judge readiness before
 * returning so the first System-1 call never hits a dead judge (issue #80).
 *
 *   • "laya"     → clearLayaPredictOverride() (the sidecar is the
 *                  machine-wide daemon; no probe, no spawn).
 *   • "kev-0.8b" → ensure the serving runtime is provisioned (idempotent),
 *                  spawn the server if the listener is down, poll
 *                  probeKevServer under coldTimeoutMs, and only then
 *                  setLayaPredictOverride(createKevPredict(block)). On
 *                  coldTimeoutMs expiry, throw a typed error (no silent
 *                  fallback) so startup fails loudly.
 *
 * @param {object | null | undefined} settings - any settings object (defaults filled)
 * @param {{cwd?: string, print?: (line: string) => void}} [opts]
 * @returns {Promise<object>} the validated effective system1 block
 */
export async function initSystem1Engine(settings, { cwd = process.cwd(), print = () => {} } = {}) {
  const block = effectiveSystem1(settings)
  if (block.engine === 'kev-0.8b') {
    const res = await ensureKehServerRunning(block, cwd, print)
    if (!res.ok) {
      const err = new Error(res.error || 'KEV server failed to become ready')
      err.name = 'KehServerNotReady'
      throw err
    }
    setLayaPredictOverride(createKevPredict(block))
    return block
  }
  clearLayaPredictOverride()
  return block
}