import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WORKER_PATH = path.resolve(__dirname, 'scripts', 'laya_worker.py')
const ENSURE_SCRIPT = path.resolve(__dirname, 'scripts', 'ensure-laya-env.sh')
const DEFAULT_TIMEOUT_MS = Number(process.env.LAYA_TIMEOUT_MS) || 3000
const NEHANDA_HOME = process.env.NEHANDA_HOME || path.join(process.env.HOME || '/tmp', '.nehanda')
const VENV_PYTHON = path.join(NEHANDA_HOME, 'venv', 'bin', 'python')
const LAYA_READY_MARKER = path.join(NEHANDA_HOME, '.laya-ready')

let child = null
let reqId = 1
let pending = new Map()
let requestQueue = []
let queueActive = false
let buffer = ''
let restartCount = 0
const MAX_RESTARTS = 3

// --- Machine-wide daemon transport (#66 Stage 1, vram-audit 3.2) ---
// Default on macOS/Linux: every Node process (CLI, tests) shares ONE
// laya_worker.py --daemon over a Unix socket, so unified memory/MPS holds a
// single pair of checkpoints instead of one pair per process. Force the
// legacy per-process stdio topology with LAYA_TRANSPORT=stdio (fallback /
// fault injection / bare-health stubs). Windows always uses stdio.
const SOCK_TRANSPORT = process.platform !== 'win32' && process.env.LAYA_TRANSPORT !== 'stdio'
const _hash = createHash('sha256').update(NEHANDA_HOME).digest('hex').slice(0, 12)
const DAEMON_SOCKET = process.env.LAYA_SOCKET || path.join(os.tmpdir(), `laya-${_hash}.sock`)
const DAEMON_LOCK = DAEMON_SOCKET.endsWith('.sock') ? DAEMON_SOCKET.slice(0, -5) + '.lock' : `${DAEMON_SOCKET}.lock`
const DAEMON_TOKEN_PATH = DAEMON_SOCKET.endsWith('.sock') ? DAEMON_SOCKET.slice(0, -5) + '.token' : `${DAEMON_SOCKET}.token`
let daemonSocket = null
let daemonBuf = ''
let _daemonPromise = null
let _daemonPid = null
let _daemonToken = null
let _daemonChild = null

function _readLockfile() {
  try {
    const raw = fs.readFileSync(DAEMON_LOCK, 'utf8')
    const lines = raw.trim().split('\n')
    const pid = Number(lines[0])
    return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, token: lines[1] || null }
  } catch { return { pid: null, token: null } }
}

function _pidAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e) { return e && e.code === 'EPERM' }
}

function _sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

function _connectOnce() {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(DAEMON_SOCKET)
    const onErr = (err) => { try { s.destroy() } catch { /* */ } reject(err) }
    s.once('connect', () => { s.removeListener('error', onErr); resolve(s) })
    s.once('error', onErr)
  })
}

async function _waitConnect(deadlineMs) {
  const t0 = Date.now()
  let lastErr = null
  while (Date.now() - t0 < deadlineMs) {
    try { return await _connectOnce() } catch (e) { lastErr = e }
    const { pid } = _readLockfile()
    if (pid && !_pidAlive(pid)) throw Object.assign(new Error(`daemon pid ${pid} exited`), { code: 'EDAEMONEXIT' })
    await _sleep(100)
  }
  throw lastErr || new Error('timed out waiting for laya daemon')
}

function _attachDaemonSocket(s) {
  const thisSock = s
  daemonSocket = s
  daemonBuf = ''
  s.on('data', chunk => {
    daemonBuf += chunk.toString('utf8')
    const lines = daemonBuf.split('\n')
    daemonBuf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id != null && pending.has(msg.id)) {
        const entry = pending.get(msg.id)
        if (entry.finish) entry.finish(msg)
        else {
          if (entry.timer) clearTimeout(entry.timer)
          pending.delete(msg.id)
          entry.resolve(msg)
        }
      }
    }
  })
  s.on('error', err => {
    if (daemonSocket !== thisSock) return
    process.stderr.write(`[laya-sidecar] daemon socket error: ${err.message}\n`)
    daemonSocket = null
    for (const [, p] of pending) {
      const finish = p.finish || p.resolve
      if (p.timer) clearTimeout(p.timer)
      finish({ ok: false, error: 'laya worker closed' })
    }
    pending.clear()
    const queued = requestQueue
    requestQueue = []
    queueActive = false
    for (const item of queued) item.resolve({ ok: false, error: 'laya worker closed' })
  })
  s.on('close', () => {
    if (daemonSocket !== thisSock) return
    daemonSocket = null
    _daemonPid = null
    for (const [, p] of pending) {
      const finish = p.finish || p.resolve
      if (p.timer) clearTimeout(p.timer)
      finish({ ok: false, error: 'laya worker closed' })
    }
    pending.clear()
    const queued = requestQueue
    requestQueue = []
    queueActive = false
    for (const item of queued) item.resolve({ ok: false, error: 'laya worker closed' })
  })
  try { s.unref() } catch { /* */ }
}

async function _claimAndSpawn() {
  const token = randomBytes(32).toString('hex')
  let fh
  try {
    fh = fs.openSync(DAEMON_LOCK, 'wx', 0o600)
  } catch (e) {
    if (e && e.code !== 'EEXIST') throw e
    // Someone else holds the lock: adopt their daemon.
    const s = await _waitConnect(60_000)
    _attachDaemonSocket(s)
    _registerParentExitCleanup()
    return true
  }
  try {
    fs.writeSync(fh, `${process.pid}\n${token}\n`)
    fs.fsyncSync(fh)
  } finally { fs.closeSync(fh) }
  _daemonToken = token
  let spawned = null
  try {
    const py = resolvePython()
    spawned = spawn(py, [WORKER_PATH, '--daemon', DAEMON_SOCKET], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, LAYA_DAEMON_TOKEN: token },
    })
    spawned.unref()
    _daemonChild = spawned
  } catch (e) {
    try { fs.unlinkSync(DAEMON_LOCK) } catch { /* */ }
    throw e
  }
  _registerParentExitCleanup()
  try {
    const s = await _waitConnect(60_000)
    _attachDaemonSocket(s)
    return true
  } catch (e) {
    // Creator died (incl. load failure before bind). Our lockfile names this
    // client pid; the daemon rewrites it to its own pid once up, so only
    // unlink if it still names us (never remove a live successor's lock).
    if (_readLockfile().pid === process.pid) { try { fs.unlinkSync(DAEMON_LOCK) } catch { /* */ } }
    throw e
  }
}

async function ensureDaemon() {
  if (daemonSocket && !daemonSocket.destroyed) return true
  if (_daemonPromise) return _daemonPromise
  _daemonPromise = (async () => {
    if (restartCount >= MAX_RESTARTS) return false
    if (!fs.existsSync(WORKER_PATH)) return false
    try { resolvePython() } catch (e) {
      process.stderr.write(`[laya-sidecar] ${e.message}\n`)
      return false
    }
    try {
      return await _claimAndSpawn()
    } catch (e) {
      // Stale socket/lockfile from a dead daemon (ECONNREFUSED / dead pid):
      // clean up ONLY if the lockfile pid is verifiably gone, retry once.
      const { pid } = _readLockfile()
      if (pid && _pidAlive(pid)) throw e
      for (const p of [DAEMON_SOCKET, DAEMON_LOCK, DAEMON_TOKEN_PATH]) {
        try { fs.unlinkSync(p) } catch { /* */ }
      }
      restartCount += 1
      try { return await _claimAndSpawn() } catch (e2) {
        process.stderr.write(`[laya-sidecar] failed to connect to laya daemon: ${e2.message}\n`)
        return false
      }
    }
  })()
  try { return await _daemonPromise } finally { _daemonPromise = null }
}

// Issue #66 harness hardening -- single-sidecar reuse + parent-exit cleanup.
// This module is a singleton (child/pending/queue below): ensureChild()
// reuses a healthy worker and never spawns a second laya_worker.py while
// one is active for this process (its check is synchronous, hence atomic
// under the JS event loop; concurrent layaRequest() calls queue onto the
// same child). The handlers below are the backstop for when the parent
// Node process exits/times out without calling shutdownLaya(): kill the
// child so no Python worker lingers in unified memory/MPS.
let _parentCleanupRegistered = false

function _killChildOnParentExit() {
  if (SOCK_TRANSPORT) {
    // Socket mode: only our client socket closes; the shared daemon is NOT
    // ours alone and idle-reaps itself (vram-audit 3.2.3).
    if (daemonSocket && !daemonSocket.destroyed) {
      try { daemonSocket.destroy() } catch { /* */ }
    }
    return
  }
  if (child && !child.killed && child.exitCode === null && child.signalCode === null) {
    try { child.stdin?.end() } catch { /* stdin may already be gone */ }
    try { child.kill('SIGTERM') } catch { /* process is exiting */ }
  }
}

function _registerParentExitCleanup() {
  if (_parentCleanupRegistered) return
  _parentCleanupRegistered = true
  process.once('exit', _killChildOnParentExit)
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      _killChildOnParentExit()
      // Remove only our handler and re-raise: default termination
      // semantics are preserved once the worker has been killed.
      process.removeListener(sig, handler)
      process.kill(process.pid, sig)
    }
    process.once(sig, handler)
  }
}

// Track provision state so ensureLayaReady() is idempotent across the process lifetime.
let _provisionDone = false
let _provisionError = null

/**
 * Resolve the Python binary that has the laya package installed.
 * Returns the venv python path if available, otherwise throws — no silent
 * fallback to system python3 which will never have laya installed.
 */
function resolvePython() {
  if (process.env.LAYA_PYTHON) return process.env.LAYA_PYTHON
  if (fs.existsSync(VENV_PYTHON)) return VENV_PYTHON
  throw new Error(
    `Laya venv not found at ${VENV_PYTHON}. ` +
    `Run lib/scripts/ensure-laya-env.sh or call ensureLayaReady() at startup.`
  )
}

function attachChild(c, proc) {
  buffer = ''
  c.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8')
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id != null && pending.has(msg.id)) {
        const entry = pending.get(msg.id)
        if (entry.finish) entry.finish(msg)
        else {
          if (entry.timer) clearTimeout(entry.timer)
          pending.delete(msg.id)
          entry.resolve(msg)
        }
      }
    }
  })
  // Unref after listener attachment — adding a 'data' listener re-refs the stream,
  // so unref must come after to actually take effect. This prevents the stdout pipe
  // from holding the Node event loop open when the sidecar runs as a background daemon.
  c.stdout.unref()
  c.on('error', err => {
    if (child !== proc) return
    process.stderr.write(`[laya-sidecar] worker error: ${err.message}\n`)
    child = null
  })
  c.on('close', code => {
    if (child !== proc) return
    if (code != null && code !== 0) {
      process.stderr.write(`[laya-sidecar] worker exited with code ${code}\n`)
    }
    child = null
    for (const [, p] of pending) {
      const finish = p.finish || p.resolve
      if (p.timer) clearTimeout(p.timer)
      finish({ ok: false, error: 'laya worker closed' })
    }
    pending.clear()
    const queued = requestQueue
    requestQueue = []
    for (const item of queued) item.resolve({ ok: false, error: 'laya worker closed' })
  })
}

function ensureChild() {
  // Single-sidecar reuse (#66): a healthy live worker is always reused --
  // never spawn a second laya_worker.py for this process. exitCode /
  // signalCode cover a child that died but is not yet marked killed.
  if (child && !child.killed && child.exitCode === null && child.signalCode === null) return true
  if (restartCount >= MAX_RESTARTS) return false
  if (!fs.existsSync(WORKER_PATH)) return false
  let py
  try {
    py = resolvePython()
  } catch (e) {
    process.stderr.write(`[laya-sidecar] ${e.message}\n`)
    return false
  }
  try {
    const proc = spawn(py, [WORKER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    })
    child = proc
    proc.unref()
    // stdin and stderr unreffed here; stdout is unreffed inside attachChild
    // after its 'data' listener is attached (re-ref order matters).
    proc.stdin.unref()
    proc.stderr.unref()
    restartCount += 1
    attachChild(proc, proc)
    _registerParentExitCleanup()
    return true
  } catch (e) {
    process.stderr.write(`[laya-sidecar] failed to spawn worker: ${e.message}\n`)
    child = null
    return false
  }
}

/**
 * Verify Laya is provisioned and warm the sidecar with a real ping so the
 * checkpoint is in memory before the first user turn.
 *
 * Provisioning happens at npm install time via scripts/postinstall.mjs.
 * If the marker is missing, the user is directed to re-run provisioning
 * rather than attempting a silent download mid-session.
 *
 * Throws on failure — Laya is mandatory, not optional.
 */
export async function ensureLayaReady() {
  if (_provisionDone) return
  if (_provisionError) throw _provisionError

  const markerExists = fs.existsSync(LAYA_READY_MARKER) && fs.existsSync(VENV_PYTHON)

  if (!markerExists) {
    const msg =
      `[laya-sidecar] Laya is not provisioned.\n` +
      `  The postinstall step did not complete successfully.\n` +
      `  Re-run provisioning manually:\n` +
      `    bash ${ENSURE_SCRIPT}\n` +
      `  Or reinstall the package:\n` +
      `    npm install @asobacloud/nehanda`
    process.stderr.write(msg + '\n')
    _provisionError = new Error(msg)
    throw _provisionError
  }

  // Warm the sidecar: spawn worker + send a real load so the checkpoint
  // loads into memory before the first user turn.
  process.stderr.write('[laya-sidecar] warming Laya sidecar...\n')
  const warm = await loadLaya(60_000)
  // Full-health readiness (#66 Batch A / A3): a loaded LIST naming both
  // checkpoints, a revisions map carrying both, and a per-checkpoint device
  // map. A bare {"loaded":true} boolean never passes.
  const health = warm.ok ? warm.result : null
  const healthOk = !!health
    && Array.isArray(health.loaded)
    && health.loaded.includes('english')
    && health.loaded.includes('multilingual')
    && !!health.revisions && typeof health.revisions === 'object'
    && 'english' in health.revisions && 'multilingual' in health.revisions
    && !!((health.device || health.devices) && typeof (health.device || health.devices) === 'object')
    && 'english' in (health.device || health.devices)
    && 'multilingual' in (health.device || health.devices)
  if (!healthOk) {
    const msg = `[laya-sidecar] Laya warm-up failed: ${warm.error || 'checkpoint load failed'}`
    process.stderr.write(msg + '\n')
    _provisionError = new Error(msg)
    throw _provisionError
  }

  process.stderr.write('[laya-sidecar] Laya ready.\n')
  _provisionDone = true
  // Restart budget resets only on a healthy full-health pass (RC-11 fix).
  restartCount = 0
  if (health && Number.isInteger(health.pid)) _daemonPid = health.pid
}

/**
 * Effective service budget for one request (#66 Batch A / A8).
 *
 * The worker tiers by tokenizer count (never JS-side); window count N is
 * worker-side knowledge. For the DEADLINE ONLY, JS-side character length is
 * a conservative token proxy (chars >= tokens for the multilingual
 * tokenizer family), so a long-tier state is admitted for timeoutMs x N
 * with N ~ ceil((tokens-1024)/512)+1 (requirements M-5b.11 / CFG-05),
 * while a single-window state keeps the flat budget exactly. This never
 * tiers the request — the worker remains the sole tiering authority.
 */
function effectiveBudgetMs(method, params, timeoutMs) {
  if (method !== 'predict' && method !== 'predict_long') return timeoutMs
  const state = params && typeof params.state === 'string' ? params.state : ''
  const tokens = Math.max(0, state.length)
  if (tokens <= 8192) return timeoutMs
  const windows = Math.ceil((tokens - 1024) / 512) + 1
  // Cap (vram-audit 3.2.5 / RC-10): an unbounded deadline held the MPS peak
  // for arbitrarily long queued scans; service is bounded at 120s.
  return Math.min(120_000, timeoutMs * Math.max(1, windows))
}

/**
 * Send a request to the Laya stdio worker.
 * @returns {Promise<{ok:boolean, result?:any, error?:string}>}
 */
function pumpQueue() {
  if (queueActive) return
  const next = requestQueue.shift()
  if (!next) return
  queueActive = true
  const finish = (result) => {
    if (next.timer) clearTimeout(next.timer)
    pending.delete(next.id)
    queueActive = false
    next.resolve(result)
    pumpQueue()
  }
  next.finish = finish
  pending.set(next.id, { resolve: finish, timer: null, finish })
  // Service deadline: the budget starts when the request enters service,
  // not when it was submitted (#66: queue wait must never consume the
  // inference budget, and measured warm predict runs ~950ms+ queued). The
  // long tier scales the budget by window count (Batch A / A8).
  const budgetMs = effectiveBudgetMs(next.method, next.params, next.timeoutMs)
  next.timer = setTimeout(() => {
    finish({ ok: false, error: `laya timeout after ${next.timeoutMs}ms` })
  }, budgetMs)
  pending.get(next.id).timer = next.timer
  try {
    const payload = JSON.stringify({ id: next.id, method: next.method, params: next.params }) + '\n'
    if (SOCK_TRANSPORT) {
      if (!daemonSocket || daemonSocket.destroyed) { finish({ ok: false, error: 'laya worker closed' }); return }
      daemonSocket.write(payload, 'utf8')
    } else {
      child.stdin.write(payload, 'utf8')
    }
  } catch (e) {
    finish({ ok: false, error: String(e) })
  }
}

export async function layaRequest(method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  // Socket transport connects lazily (async); stdio ensureChild is sync.
  // Callers already await this (loadLaya/pingLaya/queryLaya) -- the async
  // signature is transparent to them.
  if (SOCK_TRANSPORT) {
    let ok = false
    try { ok = await ensureDaemon() } catch { ok = false }
    if (!ok) return { ok: false, error: 'laya worker unavailable' }
  } else if (!ensureChild()) {
    return { ok: false, error: 'laya worker unavailable' }
  }
  return new Promise(resolve => {
    const item = { id: reqId++, method, params, timeoutMs, resolve, timer: null, finish: null }
    requestQueue.push(item)
    pumpQueue()
  })
}

/** Warm load (loads checkpoint weights into memory/MPS). */
// restartCount is NOT reset here (vram-audit 3.2.4 / RC-11): resetting on
// every call defeated MAX_RESTARTS. It resets only after a healthy
// ensureLayaReady full-health pass (below).
export async function loadLaya(timeoutMs = 60_000) {
  return layaRequest('load', {}, timeoutMs)
}

/** Warm ping (longer timeout for cold start). */
export async function pingLaya(timeoutMs = 30_000) {
  return layaRequest('ping', {}, timeoutMs)
}

function _readDaemonToken() {
  if (_daemonToken) return _daemonToken
  const { token } = _readLockfile()
  if (token) return token
  try { return fs.readFileSync(DAEMON_TOKEN_PATH, 'utf8').trim() || null } catch { return null }
}

/**
 * Stop the machine-wide daemon (admin token from the lockfile) and await
 * exit of that specific lockfile pid. Scoped: never touches other pids.
 * Harness fault-path primitive (Stage 2); stdio mode is a no-op (the
 * per-process child has no daemon to restart).
 */
export async function restartLayaDaemon(timeoutMs = 30_000) {
  if (!SOCK_TRANSPORT) return { ok: true, restarted: false }
  const { pid } = _readLockfile()
  const token = _readDaemonToken()
  if (!pid || !token) return { ok: true, restarted: false, pid: pid || null }
  // Best-effort admin_shutdown over a throwaway connection (daemon may be
  // busy/idle); then await the specific pid.
  try {
    const s = await _connectOnce()
    await new Promise(resolve => {
      const done = () => { try { s.destroy() } catch { /* */ } resolve() }
      s.once('data', done)
      s.on('error', done)
      s.write(JSON.stringify({ id: reqId++, method: 'admin_shutdown', params: { token } }) + '\n', 'utf8')
      setTimeout(done, 3000).unref?.()
    })
  } catch { /* daemon may already be gone; pid poll below decides */ }
  if (daemonSocket && !daemonSocket.destroyed) {
    try { daemonSocket.destroy() } catch { /* */ }
    daemonSocket = null
  }
  _daemonPid = null
  _daemonToken = null
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (!_pidAlive(pid)) return { ok: true, restarted: true, pid }
    await _sleep(100)
  }
  // Still alive past the graceful window: terminate that pid only.
  try { process.kill(pid, 'SIGTERM') } catch { /* */ }
  const t1 = Date.now()
  while (Date.now() - t1 < 5000) {
    if (!_pidAlive(pid)) return { ok: true, restarted: true, pid, forced: true }
    await _sleep(100)
  }
  try { process.kill(pid, 'SIGKILL') } catch { /* */ }
  return { ok: true, restarted: true, pid, forced: true }
}

export async function shutdownLaya() {
  if (SOCK_TRANSPORT) {
    // Lease release (vram-audit 3.2.2): close only this client's socket.
    // The shared daemon keeps serving others and idle-reaps itself;
    // never kill a worker another process may be using.
    if (daemonSocket && !daemonSocket.destroyed) {
      try { daemonSocket.destroy() } catch { /* */ }
    }
    daemonSocket = null
    _daemonPid = null
    _daemonChild = null
    restartCount = 0
    return
  }
  if (!child) return
  await layaRequest('shutdown', {}, 2000)
  try { child.kill() } catch { /* */ }
  child = null
  restartCount = 0
}

/** Test helper: reset restart budget. */
export function resetLayaSidecar() {
  if (SOCK_TRANSPORT) {
    // Close client socket only; the daemon survives (Stage 2 harness uses
    // restartLayaDaemon for true restarts). Pending settle as closed.
    if (daemonSocket && !daemonSocket.destroyed) {
      try { daemonSocket.destroy() } catch { /* */ }
    }
    daemonSocket = null
    _daemonPid = null
    _daemonChild = null
    for (const [, p] of pending) {
      const finish = p.finish || p.resolve
      if (p.timer) clearTimeout(p.timer)
      finish({ ok: false, error: 'laya worker closed' })
    }
    pending.clear()
    const queued = requestQueue
    requestQueue = []
    queueActive = false
    for (const item of queued) item.resolve({ ok: false, error: 'laya worker closed' })
    daemonBuf = ''
    restartCount = 0
    buffer = ''
    _provisionDone = false
    _provisionError = null
    return
  }
  if (child) {
    try { child.kill() } catch { /* */ }
  }
  child = null
  restartCount = 0
  pending.clear()
  requestQueue = []
  queueActive = false
  buffer = ''
  _provisionDone = false
  _provisionError = null
}

export const LAYA_DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS
