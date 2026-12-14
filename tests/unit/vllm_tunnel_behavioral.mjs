// Issue #70 — behavioral tests for the nehanda-vllm tunnel wrapper.
//
// Contract under test: ~/.local/bin/nehanda-vllm-tunnel (macOS launchd-owned).
// The wrapper probe-binds local ports START..END on TUNNEL_BIND_ADDR, picks
// the first free port P, runs `ssh -N -T -L 127.0.0.1:P:127.0.0.1:8000
// nehanda-vllm` (remote port fixed), and on confirmed listen atomically
// rewrites loopback endpoints in agents.json to P plus a state file.
//
// These tests use a stub ssh that binds the -L port for real (so wrapper
// confirm-listen is exercised against a real socket) and real holder
// servers occupying ports. No real network/SSH is touched.
//
// Run: node --test tests/unit/vllm_tunnel_behavioral.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const WRAPPER = process.env.TUNNEL_WRAPPER_PATH || path.join(os.homedir(), '.local/bin/nehanda-vllm-tunnel')
const REMOTE_PORT = 8000

function listenOn(port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(port, '127.0.0.1', () => resolve(srv))
  })
}

function canBind(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)))
  })
}

// Find BASE such that BASE..BASE+2 are all free (or BASE can be held by tests).
async function findBasePort() {
  for (let p = 18100; p < 18500; p++) {
    if (await canBind(p) && await canBind(p + 1) && await canBind(p + 2)) return p
  }
  throw new Error('no free 3-port window found')
}

function writeStubSsh(dir) {
  const stub = path.join(dir, 'stub-ssh')
  const body = `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_ARGS_FILE"
prev=""; spec=""
for a in "$@"; do if [ "$prev" = "-L" ]; then spec="$a"; fi; prev="$a"; done
port=$(printf '%s' "$spec" | cut -d: -f2)
exec /usr/bin/python3 -c "import socket,time,sys; s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind(('127.0.0.1',int(sys.argv[1]))); s.listen(1); open(sys.argv[2],'w').write('ready'); time.sleep(3600)" "$port" "$STUB_READY_FILE"
`
  fs.writeFileSync(stub, body, { mode: 0o755 })
  return stub
}

function setupAgents(dir, agents, extra = {}) {
  const p = path.join(dir, 'agents.json')
  fs.writeFileSync(p, JSON.stringify({ agents, default_agent: 'default', ...extra }, null, 2))
  return p
}

async function waitFor(pred, timeoutMs, label) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`timeout waiting for ${label}`)
}

// Wrapper publishes state file before rewriting agents.json; wait for both
// so assertions never race the publish step.
function endpointIs(agentsPath, name, expected) {
  try {
    const doc = JSON.parse(fs.readFileSync(agentsPath, 'utf8'))
    return doc.agents?.find((a) => a.name === name)?.endpoint === expected
  } catch {
    return false
  }
}

function startWrapper({ dir, agentsPath, stateFile, stubSsh, start, end, dryRun = false, sshConfig = null }) {
  const env = {
    ...process.env,
    TUNNEL_SSH_BIN: stubSsh,
    TUNNEL_HOST: 'nehanda-vllm',
    TUNNEL_REMOTE_PORT: String(REMOTE_PORT),
    TUNNEL_BIND_ADDR: '127.0.0.1',
    TUNNEL_PORT_START: String(start),
    TUNNEL_PORT_END: String(end),
    TUNNEL_AGENTS_JSON: agentsPath,
    TUNNEL_STATE_FILE: stateFile,
    STUB_ARGS_FILE: path.join(dir, 'stub-args.txt'),
    STUB_READY_FILE: path.join(dir, 'stub-ready.txt'),
  }
  if (dryRun) env.TUNNEL_DRY_RUN = '1'
  if (sshConfig) env.TUNNEL_SSH_CONFIG = sshConfig
  const proc = spawn(WRAPPER, [], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  proc.stderrText = ''
  proc.stdoutText = ''
  proc.stderr.on('data', (d) => { proc.stderrText += d })
  proc.stdout.on('data', (d) => { proc.stdoutText += d })
  return proc
}

async function stopWrapper(proc) {
  if (proc.exitCode !== null) return proc.exitCode
  proc.kill('SIGTERM')
  const code = await Promise.race([
    new Promise((r) => proc.once('exit', (c) => r(c))),
    new Promise((r) => setTimeout(() => { proc.kill('SIGKILL'); r(proc.exitCode) }, 5000)),
  ])
  return code
}

test('wrapper exists and is executable', () => {
  assert.ok(fs.existsSync(WRAPPER), `wrapper missing at ${WRAPPER} (RED until implemented)`)
  assert.notEqual(fs.statSync(WRAPPER).mode & 0o111, 0, 'wrapper must be executable')
})

test('B1: 8000-equivalent free -> binds START, publishes agents.json + state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-tunnel-b1-'))
  const stub = writeStubSsh(dir)
  const base = await findBasePort()
  const agentsPath = setupAgents(dir, [
    { name: 'default', model: 'm', endpoint: `http://127.0.0.1:${base}/v1`, provider: 'openai_compatible', api_key: 'SENTINEL-KEY' },
  ])
  const stateFile = path.join(dir, 'vllm-tunnel.port')
  const proc = startWrapper({ dir, agentsPath, stateFile, stubSsh: stub, start: base, end: base + 2 })
  try {
    await waitFor(() => fs.existsSync(stateFile) && fs.existsSync(path.join(dir, 'stub-args.txt')) && endpointIs(agentsPath, 'default', `http://127.0.0.1:${base}/v1`), 8000, 'state file + stub args + published endpoint')
    assert.equal(fs.readFileSync(stateFile, 'utf8').trim(), String(base))
    const args = fs.readFileSync(path.join(dir, 'stub-args.txt'), 'utf8')
    assert.match(args, new RegExp(`-L 127\\.0\\.0\\.1:${base}:127\\.0\\.0\\.1:${REMOTE_PORT}`), 'stub ssh must get -L with remote port fixed')
    assert.match(args, /ExitOnForwardFailure=yes/)
    assert.match(args, /nehanda-vllm\s*$/m)
    const doc = JSON.parse(fs.readFileSync(agentsPath, 'utf8'))
    assert.equal(doc.agents[0].endpoint, `http://127.0.0.1:${base}/v1`)
    assert.equal(doc.agents[0].api_key, 'SENTINEL-KEY', 'unrelated fields must survive rewrite')
    assert.equal(doc.agents[0].model, 'm')
    assert.equal(doc.default_agent, 'default')
  } finally {
    await stopWrapper(proc)
  }
  assert.equal(fs.existsSync(stateFile), false, 'state file must be removed on clean stop')
})

test('B2: START held -> falls back to next free port and rewrites endpoint', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-tunnel-b2-'))
  const stub = writeStubSsh(dir)
  const base = await findBasePort()
  const holder = await listenOn(base)
  const agentsPath = setupAgents(dir, [
    { name: 'default', model: 'm', endpoint: `http://127.0.0.1:${base}/v1`, provider: 'openai_compatible' },
  ])
  const stateFile = path.join(dir, 'vllm-tunnel.port')
  const proc = startWrapper({ dir, agentsPath, stateFile, stubSsh: stub, start: base, end: base + 2 })
  try {
    await waitFor(() => fs.existsSync(stateFile) && fs.existsSync(path.join(dir, 'stub-args.txt')) && endpointIs(agentsPath, 'default', `http://127.0.0.1:${base + 1}/v1`), 8000, 'state file + stub args + published endpoint')
    assert.equal(fs.readFileSync(stateFile, 'utf8').trim(), String(base + 1))
    const doc = JSON.parse(fs.readFileSync(agentsPath, 'utf8'))
    assert.equal(doc.agents[0].endpoint, `http://127.0.0.1:${base + 1}/v1`)
    const args = fs.readFileSync(path.join(dir, 'stub-args.txt'), 'utf8')
    assert.match(args, new RegExp(`-L 127\\.0\\.0\\.1:${base + 1}:127\\.0\\.0\\.1:${REMOTE_PORT}`))
  } finally {
    await stopWrapper(proc)
    holder.close()
  }
})

test('B3: START and START+1 held -> binds START+2', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-tunnel-b3-'))
  const stub = writeStubSsh(dir)
  const base = await findBasePort()
  const h1 = await listenOn(base)
  const h2 = await listenOn(base + 1)
  const agentsPath = setupAgents(dir, [
    { name: 'default', model: 'm', endpoint: `http://127.0.0.1:${base}/v1`, provider: 'openai_compatible' },
  ])
  const stateFile = path.join(dir, 'vllm-tunnel.port')
  const proc = startWrapper({ dir, agentsPath, stateFile, stubSsh: stub, start: base, end: base + 2 })
  try {
    await waitFor(() => fs.existsSync(stateFile), 8000, 'state file')
    assert.equal(fs.readFileSync(stateFile, 'utf8').trim(), String(base + 2))
  } finally {
    await stopWrapper(proc)
    h1.close(); h2.close()
  }
})

test('B4: whole range held -> non-zero exit, nothing published, agents.json untouched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-tunnel-b4-'))
  const stub = writeStubSsh(dir)
  const base = await findBasePort()
  const holders = [await listenOn(base), await listenOn(base + 1), await listenOn(base + 2)]
  const original = JSON.stringify({ agents: [{ name: 'default', model: 'm', endpoint: `http://127.0.0.1:${base}/v1`, provider: 'openai_compatible' }], default_agent: 'default' }, null, 2)
  const agentsPath = path.join(dir, 'agents.json')
  fs.writeFileSync(agentsPath, original)
  const stateFile = path.join(dir, 'vllm-tunnel.port')
  const proc = startWrapper({ dir, agentsPath, stateFile, stubSsh: stub, start: base, end: base + 2 })
  try {
    const code = await Promise.race([
      new Promise((r) => proc.once('exit', (c) => r(c))),
      new Promise((r) => setTimeout(() => r('TIMEOUT'), 10000)),
    ])
    assert.notEqual(code, 0, `wrapper must exit non-zero on exhaustion (got ${code}); stderr: ${proc.stderrText}`)
    assert.notEqual(code, 'TIMEOUT')
    assert.equal(fs.existsSync(stateFile), false, 'stale state must not be published on failure')
    assert.equal(fs.readFileSync(agentsPath, 'utf8'), original, 'agents.json must be untouched on failure')
    assert.equal(fs.existsSync(path.join(dir, 'stub-args.txt')), false, 'ssh must not be spawned when no port is free')
  } finally {
    await stopWrapper(proc)
    holders.forEach((h) => h.close())
  }
})

test('B6: cloud endpoint -> agents.json untouched, state file still written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-tunnel-b6-'))
  const stub = writeStubSsh(dir)
  const base = await findBasePort()
  const original = JSON.stringify({ agents: [{ name: 'default', model: 'm', endpoint: 'https://nehanda-ml.asoba.co/v1', provider: 'nehanda' }], default_agent: 'default' }, null, 2)
  const agentsPath = path.join(dir, 'agents.json')
  fs.writeFileSync(agentsPath, original)
  const stateFile = path.join(dir, 'vllm-tunnel.port')
  const proc = startWrapper({ dir, agentsPath, stateFile, stubSsh: stub, start: base, end: base + 2 })
  try {
    await waitFor(() => fs.existsSync(stateFile), 8000, 'state file')
    assert.equal(fs.readFileSync(stateFile, 'utf8').trim(), String(base))
    assert.equal(fs.readFileSync(agentsPath, 'utf8'), original, 'cloud endpoint must never be rewritten')
  } finally {
    await stopWrapper(proc)
  }
})

test('B7: stale loopback endpoint (previous fallback) rewritten back to START when free', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-tunnel-b7-'))
  const stub = writeStubSsh(dir)
  const base = await findBasePort()
  const agentsPath = setupAgents(dir, [
    { name: 'default', model: 'm', endpoint: `http://127.0.0.1:${base + 1}/v1`, provider: 'openai_compatible' },
    { name: 'cloud', model: 'c', endpoint: 'https://example.com/v1', provider: 'openai_compatible' },
  ])
  const stateFile = path.join(dir, 'vllm-tunnel.port')
  const proc = startWrapper({ dir, agentsPath, stateFile, stubSsh: stub, start: base, end: base + 2 })
  try {
    await waitFor(() => fs.existsSync(stateFile) && endpointIs(agentsPath, 'default', `http://127.0.0.1:${base}/v1`), 8000, 'state file + published endpoint')
    const doc = JSON.parse(fs.readFileSync(agentsPath, 'utf8'))
    assert.equal(doc.agents[0].endpoint, `http://127.0.0.1:${base}/v1`, 'loopback agent follows chosen port')
    assert.equal(doc.agents[1].endpoint, 'https://example.com/v1', 'non-loopback agent untouched')
  } finally {
    await stopWrapper(proc)
  }
})

test('dry-run: probes + publishes without spawning ssh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-tunnel-dry-'))
  const stub = writeStubSsh(dir)
  const base = await findBasePort()
  const holder = await listenOn(base)
  const agentsPath = setupAgents(dir, [
    { name: 'default', model: 'm', endpoint: `http://127.0.0.1:${base}/v1`, provider: 'openai_compatible' },
  ])
  const stateFile = path.join(dir, 'vllm-tunnel.port')
  const proc = startWrapper({ dir, agentsPath, stateFile, stubSsh: stub, start: base, end: base + 2, dryRun: true })
  try {
    const code = await Promise.race([
      new Promise((r) => proc.once('exit', (c) => r(c))),
      new Promise((r) => setTimeout(() => r('TIMEOUT'), 10000)),
    ])
    assert.equal(code, 0, `dry-run must exit 0; stderr: ${proc.stderrText}`)
    assert.match(proc.stdoutText, new RegExp(String(base + 1)), 'dry-run prints chosen port')
    assert.equal(fs.readFileSync(stateFile, 'utf8').trim(), String(base + 1))
    assert.equal(fs.existsSync(path.join(dir, 'stub-args.txt')), false, 'dry-run must not spawn ssh')
  } finally {
    await stopWrapper(proc)
    holder.close()
  }
})

test('B8: TUNNEL_SSH_CONFIG is passed to ssh as -F <file>', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-tunnel-b8-'))
  const base = await findBasePort()
  const agentsPath = path.join(dir, 'agents.json')
  const stateFile = path.join(dir, 'vllm-tunnel.port')
  const sshConfig = path.join(dir, 'brev-config')
  fs.writeFileSync(sshConfig, 'Host nehanda-vllm\n  User ubuntu\n')
  fs.writeFileSync(agentsPath, JSON.stringify({
    agents: [{ name: 'default', model: 'm', endpoint: `http://127.0.0.1:${base}/v1`, provider: 'openai_compatible' }],
    default_agent: 'default',
  }))
  const stub = writeStubSsh(dir)
  const proc = startWrapper({ dir, agentsPath, stateFile, stubSsh: stub, start: base, end: base + 2, sshConfig })
  try {
    await waitFor(() => fs.existsSync(stateFile) && fs.existsSync(path.join(dir, 'stub-args.txt')), 8000, 'state file + stub args')
    const args = fs.readFileSync(path.join(dir, 'stub-args.txt'), 'utf8')
    assert.match(args, new RegExp(`-F ${sshConfig.replace(/[.*+?^${'${}'}()|[\\]\\\\]/g, '\\\\$&')}`), 'ssh must receive -F <config>')
    assert.equal(fs.readFileSync(stateFile, 'utf8').trim(), String(base))
  } finally {
    await stopWrapper(proc)
  }
})
