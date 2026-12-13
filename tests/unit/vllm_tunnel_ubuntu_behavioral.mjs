// Issue #70 — behavioral tests for the nehanda-vllm tunnel Ubuntu artifacts.
//
// Contract under test:
//   - scripts/install-vllm-tunnel.sh (--os linux|macos, --dry-run,
//     --uninstall, --no-restart): installs the canonical wrapper
//     (scripts/nehanda-vllm-tunnel.sh) plus a per-OS service unit:
//       linux : ~/.config/systemd/user/nehanda-vllm-tunnel.service, then
//               `systemctl --user daemon-reload` + `enable --now`
//       macos : ~/Library/LaunchAgents/com.nehanda.vllm-tunnel.plist, then
//               `launchctl bootstrap gui/<uid>`
//   - scripts/systemd/nehanda-vllm-tunnel.service.template: user unit with
//     ExecStart=%h/.local/bin/nehanda-vllm-tunnel, Restart=on-failure.
//   - scripts/nehanda-vllm-tunnel.sh: portable wrapper (absolute
//     /usr/bin/ssh + /usr/bin/python3 defaults work on macOS and Ubuntu).
//
// Service managers are stubbed (record calls, exit 0) and resolves are
// pinned via env overrides, so tests run on either OS without touching the
// real user manager. Wrapper behavior (real bind probes, agents.json
// publish) is proven by tests/unit/vllm_tunnel_behavioral.mjs; U8 here is a
// smoke check that the repo-canonical copy behaves identically.
//
// Run: node --test tests/unit/vllm_tunnel_ubuntu_behavioral.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const INSTALLER = path.join(REPO, 'scripts/install-vllm-tunnel.sh')
const WRAPPER = path.join(REPO, 'scripts/nehanda-vllm-tunnel.sh')
const UNIT_TEMPLATE = path.join(REPO, 'scripts/systemd/nehanda-vllm-tunnel.service.template')
const PLIST_TEMPLATE = path.join(REPO, 'scripts/launchd/com.nehanda.vllm-tunnel.plist.template')

function writeStub(name, dir, logName) {
  const p = path.join(dir, name)
  fs.writeFileSync(p, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$STUB_LOG"\n`, { mode: 0o755 })
  return p
}

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-tunnel-install-'))
  const home = path.join(dir, 'home')
  fs.mkdirSync(home, { recursive: true })
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin)
  const stubLog = path.join(dir, 'stub.log')
  const systemctl = writeStub('systemctl', bin, 'stub.log')
  const launchctl = writeStub('launchctl', bin, 'stub.log')
  const env = {
    ...process.env,
    HOME: home,
    TUNNEL_SYSTEMCTL_BIN: systemctl,
    TUNNEL_LAUNCHCTL_BIN: launchctl,
    TUNNEL_SKIP_PLUTIL: '1',
    TEST_UID: String(process.getuid?.() ?? 501),
    STUB_LOG: stubLog,
  }
  return { dir, home, env, stubLog }
}

function runInstaller(env, args) {
  return spawnSync('bash', [INSTALLER, ...args], { env, encoding: 'utf8' })
}

function stubCalls(stubLog) {
  return fs.existsSync(stubLog) ? fs.readFileSync(stubLog, 'utf8') : ''
}

test('artifacts exist', () => {
  for (const p of [INSTALLER, WRAPPER, UNIT_TEMPLATE, PLIST_TEMPLATE]) {
    assert.ok(fs.existsSync(p), `missing artifact: ${p}`)
  }
})

test('U1: linux dry-run installs wrapper+unit, never calls systemctl', () => {
  const { home, env, stubLog } = setupEnv()
  const r = runInstaller(env, ['--os', 'linux', '--dry-run'])
  assert.equal(r.status, 0, `installer failed: ${r.stderr}`)
  const wrapper = path.join(home, '.local/bin/nehanda-vllm-tunnel')
  const unit = path.join(home, '.config/systemd/user/nehanda-vllm-tunnel.service')
  assert.ok(fs.existsSync(wrapper), 'wrapper installed')
  assert.notEqual(fs.statSync(wrapper).mode & 0o111, 0, 'wrapper executable')
  assert.ok(fs.existsSync(unit), 'systemd user unit installed')
  const unitText = fs.readFileSync(unit, 'utf8')
  assert.match(unitText, /^ExecStart=%h\/\.local\/bin\/nehanda-vllm-tunnel$/m)
  assert.match(unitText, /^Restart=on-failure$/m)
  assert.match(unitText, /^WantedBy=default\.target$/m)
  assert.match(unitText, /After=network-online\.target/)
  assert.equal(stubCalls(stubLog), '', 'dry-run must not call systemctl')
})

test('U2: linux install reloads systemd and enables the unit', () => {
  const { home, env, stubLog } = setupEnv()
  const r = runInstaller(env, ['--os', 'linux'])
  assert.equal(r.status, 0, `installer failed: ${r.stderr}`)
  assert.ok(fs.existsSync(path.join(home, '.config/systemd/user/nehanda-vllm-tunnel.service')))
  const calls = stubCalls(stubLog)
  assert.match(calls, /--user daemon-reload/)
  assert.match(calls, /--user enable --now nehanda-vllm-tunnel\.service/)
})

test('U3: macos dry-run installs wrapper+plist, never calls launchctl', () => {
  const { home, env, stubLog } = setupEnv()
  const r = runInstaller(env, ['--os', 'macos', '--dry-run'])
  assert.equal(r.status, 0, `installer failed: ${r.stderr}`)
  const plist = path.join(home, 'Library/LaunchAgents/com.nehanda.vllm-tunnel.plist')
  assert.ok(fs.existsSync(path.join(home, '.local/bin/nehanda-vllm-tunnel')), 'wrapper installed')
  assert.ok(fs.existsSync(plist), 'LaunchAgent installed')
  const plistText = fs.readFileSync(plist, 'utf8')
  assert.ok(plistText.includes(`${home}/.local/bin/nehanda-vllm-tunnel`), 'plist renders HOME into ProgramArguments')
  assert.ok(!plistText.includes('__HOME__'), 'no unrendered placeholder left')
  assert.match(plistText, /<key>KeepAlive<\/key>\s*<true\/>/)
  assert.equal(stubCalls(stubLog), '', 'dry-run must not call launchctl')
})

test('U4: macos install bootstraps the LaunchAgent', () => {
  const { home, env, stubLog } = setupEnv()
  const r = runInstaller(env, ['--os', 'macos'])
  assert.equal(r.status, 0, `installer failed: ${r.stderr}`)
  assert.ok(fs.existsSync(path.join(home, 'Library/LaunchAgents/com.nehanda.vllm-tunnel.plist')))
  const calls = stubCalls(stubLog)
  assert.match(calls, new RegExp(`bootstrap gui/${env.TEST_UID} ${home}/Library/LaunchAgents/com\\.nehanda\\.vllm-tunnel\\.plist`))
})

test('U5: re-install is idempotent (identical files)', () => {
  const { home, env } = setupEnv()
  const wrapper = path.join(home, '.local/bin/nehanda-vllm-tunnel')
  const unit = path.join(home, '.config/systemd/user/nehanda-vllm-tunnel.service')
  assert.equal(runInstaller(env, ['--os', 'linux']).status, 0)
  const w1 = fs.readFileSync(wrapper, 'utf8')
  const u1 = fs.readFileSync(unit, 'utf8')
  assert.equal(runInstaller(env, ['--os', 'linux']).status, 0)
  assert.equal(fs.readFileSync(wrapper, 'utf8'), w1)
  assert.equal(fs.readFileSync(unit, 'utf8'), u1)
})

test('U6: uninstall removes unit+wrapper and disables the service', () => {
  const { home, env, stubLog } = setupEnv()
  assert.equal(runInstaller(env, ['--os', 'linux']).status, 0)
  const r = runInstaller(env, ['--os', 'linux', '--uninstall'])
  assert.equal(r.status, 0, `uninstall failed: ${r.stderr}`)
  assert.equal(fs.existsSync(path.join(home, '.config/systemd/user/nehanda-vllm-tunnel.service')), false)
  assert.equal(fs.existsSync(path.join(home, '.local/bin/nehanda-vllm-tunnel')), false)
  assert.match(stubCalls(stubLog), /--user disable --now nehanda-vllm-tunnel\.service/)
})

test('U8: repo-canonical wrapper dry-run prints next free port and publishes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vllm-tunnel-repo-'))
  const base = await (async () => {
    for (let p = 18200; p < 18600; p++) {
      const probe = (port) => new Promise((resolve) => {
        const s = net.createServer()
        s.once('error', () => resolve(false))
        s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
      })
      if (await probe(p) && await probe(p + 1)) return p
    }
    throw new Error('no free port window')
  })()
  const holder = net.createServer()
  await new Promise((resolve) => holder.listen(base, '127.0.0.1', resolve))
  const agentsPath = path.join(dir, 'agents.json')
  fs.writeFileSync(agentsPath, JSON.stringify({
    agents: [{ name: 'default', model: 'm', endpoint: `http://127.0.0.1:${base}/v1`, provider: 'openai_compatible' }],
    default_agent: 'default',
  }))
  const stateFile = path.join(dir, 'vllm-tunnel.port')
  // Stub ssh that binds for real, like vllm_tunnel_behavioral.mjs.
  const stubSsh = path.join(dir, 'stub-ssh')
  fs.writeFileSync(stubSsh, `#!/bin/bash
prev=""; spec=""
for a in "$@"; do if [ "$prev" = "-L" ]; then spec="$a"; fi; prev="$a"; done
port=$(printf '%s' "$spec" | cut -d: -f2)
exec /usr/bin/python3 -c "import socket,time,sys; s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind(('127.0.0.1',int(sys.argv[1]))); s.listen(1); time.sleep(3600)" "$port"
`, { mode: 0o755 })
  const env = {
    ...process.env,
    TUNNEL_SSH_BIN: stubSsh,
    TUNNEL_HOST: 'nehanda-vllm',
    TUNNEL_REMOTE_PORT: '8000',
    TUNNEL_BIND_ADDR: '127.0.0.1',
    TUNNEL_PORT_START: String(base),
    TUNNEL_PORT_END: String(base + 2),
    TUNNEL_AGENTS_JSON: agentsPath,
    TUNNEL_STATE_FILE: stateFile,
    TUNNEL_DRY_RUN: '1',
  }
  const r = spawnSync('bash', [WRAPPER], { env, encoding: 'utf8', timeout: 15000 })
  holder.close()
  assert.equal(r.status, 0, `wrapper dry-run failed: ${r.stderr}`)
  assert.match(r.stdout, new RegExp(`^${base + 1}$`, 'm'), 'prints chosen fallback port')
  assert.equal(fs.readFileSync(stateFile, 'utf8').trim(), String(base + 1))
  const doc = JSON.parse(fs.readFileSync(agentsPath, 'utf8'))
  assert.equal(doc.agents[0].endpoint, `http://127.0.0.1:${base + 1}/v1`)
})

test('U9: installer bakes --port-start/--port-end/--ssh-config into the unit', () => {
  const { home, env, stubLog } = setupEnv()
  const r = runInstaller(env, ['--os', 'linux', '--dry-run', '--port-start', '18000', '--port-end', '18010', '--ssh-config', '/home/shingi/.ssh/brev-config'])
  assert.equal(r.status, 0, `installer failed: ${r.stderr}`)
  const unitText = fs.readFileSync(path.join(home, '.config/systemd/user/nehanda-vllm-tunnel.service'), 'utf8')
  assert.match(unitText, /^Environment=TUNNEL_PORT_START=18000$/m)
  assert.match(unitText, /^Environment=TUNNEL_PORT_END=18010$/m)
  assert.match(unitText, /^Environment=TUNNEL_SSH_CONFIG=\/home\/shingi\/\.ssh\/brev-config$/m)
  assert.ok(!unitText.includes('__TUNNEL_'), 'no unrendered placeholders')
  assert.equal(stubCalls(stubLog), '', 'dry-run must not call systemctl')
})

test('U10: wrapper dry-run log includes -F when TUNNEL_SSH_CONFIG set', () => {
  const { dir, env } = setupEnv()
  const home = env.HOME
  const agentsPath = path.join(dir, 'agents.json')
  const stateFile = path.join(dir, 'vllm-tunnel.port')
  fs.writeFileSync(agentsPath, JSON.stringify({ agents: [], default_agent: 'default' }))
  const r = spawnSync('bash', [WRAPPER], {
    env: {
      ...env,
      TUNNEL_DRY_RUN: '1',
      TUNNEL_SSH_CONFIG: path.join(home, '.ssh/brev-config'),
      TUNNEL_PORT_START: '18990',
      TUNNEL_PORT_END: '18992',
      TUNNEL_AGENTS_JSON: agentsPath,
      TUNNEL_STATE_FILE: stateFile,
    },
    encoding: 'utf8',
    timeout: 15000,
  })
  assert.equal(r.status, 0, `wrapper dry-run failed: ${r.stderr}`)
  assert.match(r.stderr, /dry-run: would exec:.*-F \S+ -N -T/)
})
