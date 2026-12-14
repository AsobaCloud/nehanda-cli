# Persistent vLLM SSH Tunnel — macOS (launchd) & Ubuntu (systemd)

How `ssh -L 127.0.0.1:8000:127.0.0.1:8000 nehanda-vllm` is kept alive across
reboots, terminal closes, and network drops — with next-free-port fallback
on the local side. Issue [#70](https://github.com/AsobaCloud/nehanda-cli/issues/70).

The remote side never moves: vLLM keeps listening on `127.0.0.1:8000` on the
`nehanda-vllm` SSH host (a Brev GPU instance; see `~/.brev/ssh_config` on
macOS). Only the **local** bind port falls back (`8000, 8001, …, 8010`).

## How it works

```
~/.config/nehanda/agents.json            (client config, read every turn)
  agents[].endpoint = http://127.0.0.1:<P>/v1
        ▲ rewritten atomically by the wrapper (loopback entries only)
        │
~/.local/bin/nehanda-vllm-tunnel         (wrapper, this repo:
        │                                  scripts/nehanda-vllm-tunnel.sh)
        ├── probe-binds 127.0.0.1:8000..8010  → first free port P
        ├── ssh -N -T -L 127.0.0.1:P:127.0.0.1:8000 nehanda-vllm
        ├── confirms a real listener on P, then publishes P to:
        │     ~/.config/nehanda/vllm-tunnel.port
        │     agents.json loopback endpoints → http://127.0.0.1:P/v1
        │
  launchd (macOS)  ── RunAtLoad + KeepAlive ──┐
  systemd --user (Ubuntu) ── WantedBy=default.target,
                             Restart=on-failure ─┴─ starts/restarts wrapper
```

Key properties:

- **Fallback is a bind probe, not a presence check.** The wrapper attempts a
  real `bind()` on each local port (via `/usr/bin/python3`), so zombie
  holders and `TIME_WAIT` sockets are detected correctly. If all of
  `8000–8010` are held it exits non-zero, publishes nothing, and the service
  manager retries after a 10 s throttle (`ThrottleInterval` /
  `RestartSec=10`).
- **Publish happens only after ssh confirms listening.** Clients never see a
  port that `ssh` failed to establish (`ExitOnForwardFailure=yes` makes ssh
  exit instead of sitting connected without a forward).
- **Only loopback endpoints are rewritten.** `http://127.0.0.1:<port>/v1` and
  `http://localhost:<port>/v1` entries follow the chosen port; cloud
  endpoints (e.g. `https://nehanda-ml.asoba.co/v1`) are never touched, and
  `agents.json` is left byte-identical when no loopback entry matches.
  Unrelated fields (keys, model, provider) survive every rewrite; the file
  mode is preserved.
- **The app needs no code change.** `modelConfigFromAgent()` in
  `lib/modelConfig.mjs` consumes `agents.json` → `base_url` verbatim on each
  turn, so a port change takes effect on the next turn.
- **Remote-down ≠ local fallback.** Port probing only concerns the local
  bind. If the remote vLLM is down, the local listener still binds; requests
  fail at the remote end. The tunnel does not burn ports hunting a remote
  problem.
- **Liveness:** `ServerAliveInterval=30`, `ServerAliveCountMax=3` detect dead
  connections (sleep/wake, network change) in ~90 s; the service manager then
  restarts the wrapper, which re-probes and republishes.

## Files

| Path (repo) | Installed to | Purpose |
|---|---|---|
| `scripts/nehanda-vllm-tunnel.sh` | `~/.local/bin/nehanda-vllm-tunnel` | Portable wrapper (macOS + Ubuntu) |
| `scripts/systemd/nehanda-vllm-tunnel.service.template` | Ubuntu: `~/.config/systemd/user/nehanda-vllm-tunnel.service` | systemd user unit (`%h` = home) |
| `scripts/launchd/com.nehanda.vllm-tunnel.plist.template` | macOS: `~/Library/LaunchAgents/com.nehanda.vllm-tunnel.plist` | launchd agent (`__HOME__` rendered at install) |
| `scripts/install-vllm-tunnel.sh` | — | OS-detecting installer (see below) |

Wrapper defaults (env-overridable; see the script header):
`TUNNEL_SSH_BIN=/usr/bin/ssh`, `TUNNEL_SSH_CONFIG=` (empty; when set,
passed as `ssh -F <file>` — needed where the host is not in `~/.ssh/config`),
`TUNNEL_HOST=nehanda-vllm`,
`TUNNEL_REMOTE_PORT=8000`, `TUNNEL_BIND_ADDR=127.0.0.1`,
`TUNNEL_PORT_START=8000`, `TUNNEL_PORT_END=8010`,
`TUNNEL_AGENTS_JSON=~/.config/nehanda/agents.json`,
`TUNNEL_STATE_FILE=~/.config/nehanda/vllm-tunnel.port`,
`TUNNEL_PYTHON_BIN=/usr/bin/python3`, `TUNNEL_DRY_RUN=0`.

## Install

### Ubuntu (systemd user service)

Prerequisites: `openssh-client`, `python3`, and an SSH host (config or
command) that resolves as `nehanda-vllm` (or set `TUNNEL_HOST`). The key must
be usable non-interactively — the wrapper runs `ssh` with `BatchMode=yes`, so
prefer a dedicated key (`~/.ssh/id_ed25519` or a Brev-managed key via
`ssh -G` defaults) over a passphrase-protected interactive key.

```bash
# 1. SSH host: ~/.ssh/config entry (example; adapt to your provider)
# Host nehanda-vllm
#   HostName <gpu-host>
#   User ubuntu
#   Port 22
#   IdentityFile ~/.ssh/id_ed25519
#   IdentitiesOnly yes
#   ServerAliveInterval 30

# 2. Verify the remote end BEFORE installing the tunnel:
ssh nehanda-vllm 'curl -s http://127.0.0.1:8000/v1/models | head -c 200; echo'

# 3. Install wrapper + user unit and enable it (auto-detects Linux):
bash scripts/install-vllm-tunnel.sh

# 4. (Optional, for a headless/shared box) start the user manager at boot:
loginctl enable-linger "$USER"

# 5. Verify locally:
systemctl --user status nehanda-vllm-tunnel.service
cat ~/.config/nehanda/vllm-tunnel.port
curl -s http://127.0.0.1:8000/v1/models | head -c 200; echo
```

What the installer writes:

- `~/.local/bin/nehanda-vllm-tunnel` (canonical wrapper, mode 755)
- `~/.config/systemd/user/nehanda-vllm-tunnel.service`:
  `ExecStart=%h/.local/bin/nehanda-vllm-tunnel`, `Restart=on-failure`,
  `RestartSec=10`, `After/Wants=network-online.target`,
  `WantedBy=default.target`
- Then: `systemctl --user daemon-reload` +
  `systemctl --user enable --now nehanda-vllm-tunnel.service`

Flags: `--os linux|macos` (force), `--dry-run` (files only, no
`systemctl`/`launchctl` calls), `--no-restart` (install files, skip
activation), `--uninstall` (disable + remove unit and wrapper),
`--port-start N` / `--port-end N` / `--ssh-config FILE` (Linux: baked into
the unit as `Environment=TUNNEL_PORT_START=…`, `TUNNEL_PORT_END=…`,
`TUNNEL_SSH_CONFIG=…`; macOS: not rendered — set them in the plist
`EnvironmentVariables` instead).

### macOS (launchd) — reference install

```bash
bash scripts/install-vllm-tunnel.sh --os macos
# equivalent manual steps:
#   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.nehanda.vllm-tunnel.plist
```

The plist uses absolute per-user paths (rendered at install), `RunAtLoad` +
`KeepAlive`, `ThrottleInterval 10`, and logs to
`~/Library/Logs/nehanda/vllm-tunnel.{out,err}`. A LaunchAgent starts **at
login** (not pre-login) — correct for a per-user key file.

### Switchover (macOS → Ubuntu, or re-install)

The wrapper is identical on both OSes; only the service unit differs.
Moving machines means copying the repo (wrapper + templates + installer),
ensuring the `nehanda-vllm` SSH host resolves there, then running the
installer above. On the old machine, uninstall to stop the old agent from
holding the port (the new tunnel will fall back to 8001+ if both run):

```bash
# macOS:  bash scripts/install-vllm-tunnel.sh --os macos --uninstall
# Ubuntu: bash scripts/install-vllm-tunnel.sh --os linux --uninstall
```

## Local deploy: asobacorp-1 (WSL2, shifted range, Zorora coexistence)

A live deployment on the `asobacorp-1` host, where the tunnel runs inside
**WSL2 Ubuntu** (`ssh asobacorp-1`, port 2222) rather than directly on macOS.
Two local facts forced a non-default configuration:

- **Mirrored networking.** WSL shares the Windows host loopback, so WSL
  `127.0.0.1:8000` *is* the Windows `llama-server` (the local
  `NehandaLlamaServer` service serving
  `C:\Users\shing\models\nehanda-27b\nehanda-rag-synthesis-27b.Q4_K_M.gguf`).
  A tunnel cannot also bind 8000 there — and 8000–8010 are in any case fully
  occupied by other WSL services (`terminalApi` 8001, `forecastingApi` 8002,
  `anomalyModelService` 8005, `assetIntelligenceService` 8010, …).
- **The Brev host only resolves via a dedicated config.** On this box bare
  `ssh nehanda-vllm` does not resolve; the host lives in
  `~/.ssh/brev-config`, so the unit passes it via `TUNNEL_SSH_CONFIG`
  (`ssh -F <file>`).

Install used the shifted range `18000–18010` plus the explicit SSH config:

```bash
loginctl enable-linger shingi        # start user manager at boot (headless)
bash scripts/install-vllm-tunnel.sh --os linux \
  --port-start 18000 --port-end 18010 --ssh-config ~/.ssh/brev-config
```

Rendered unit (`~/.config/systemd/user/nehanda-vllm-tunnel.service`):

```ini
ExecStart=%h/.local/bin/nehanda-vllm-tunnel
Environment=TUNNEL_PORT_START=18000
Environment=TUNNEL_PORT_END=18010
Environment=TUNNEL_SSH_CONFIG=/home/shingi/.ssh/brev-config
```

`~/.config/nehanda/agents.json` was created on this host (it did not exist
in WSL) with loopback endpoint `http://127.0.0.1:18000/v1`; the wrapper
rewrote it to the actually-bound port on first start.

### Coexistence with Zorora (known, intentional)

This host also runs a pre-existing **system** service,
`zorora-brev-vllm-tunnel.service` (`Restart=always`), forwarding
`127.0.0.1:18000 → Brev 127.0.0.1:8000` for the Zorora app, whose config
(`~/zorora/config.py`) hardcodes `http://127.0.0.1:18000/v1/chat/completions`.
Port 18000 is therefore permanently held, and our wrapper publishes
**18001** (`vllm-tunnel.port` = `18001`, `agents.json` →
`http://127.0.0.1:18001/v1`). Both tunnels are left running as-is (operator
decision, 2026-12-13); do not disable the Zorora unit expecting ours to
"take over" 18000 live — our wrapper only reclaims 18000 on its own next
restart, when the bind probe finds it free. Killing the Zorora ssh briefly
breaks Zorora synthesis requests until systemd respawns it (~10 s).

### llama-ui vision on this host (related local service)

The Windows `llama-server` on `:8000` (same mirrored loopback) initially
reported no image capability because it was launched **without its mmproj
projector**. `nehanda-rag-synthesis-27b.mmproj.gguf` (931 MB) was downloaded
from `asoba/nehanda-rag-synthesis-27b-gguf` on Hugging Face into
`C:\Users\shing\models\nehanda-27b\` (SHA256 verified), and `--mmproj <path>`
appended to the NSSM service parameters
(`nssm set NehandaLlamaServer AppParameters …`, pre-change params backed up
at `C:\Users\shing\logs\nssm-params-backup-pre-mmproj.txt`), then the
service restarted. `/props` now reports `modalities.vision: true` and
`/v1/models` lists `multimodal`. The tunnel is unaffected: it forwards to
the Brev host's `:8000`, not to this local llama-server.

## Operations

### Ubuntu / systemd

```bash
systemctl --user status nehanda-vllm-tunnel.service
systemctl --user restart nehanda-vllm-tunnel.service
systemctl --user stop nehanda-vllm-tunnel.service
systemctl --user disable --now nehanda-vllm-tunnel.service   # stop + unboot
journalctl --user -u nehanda-vllm-tunnel.service -f          # logs (live)
journalctl --user -u nehanda-vllm-tunnel.service -n 50       # logs (last 50)
cat ~/.config/nehanda/vllm-tunnel.port                       # current local port
curl -s http://127.0.0.1:8000/v1/models | head -c 200; echo  # end-to-end probe
```

### macOS / launchd

```bash
launchctl print gui/$(id -u)/com.nehanda.vllm-tunnel         # status
launchctl kickstart -k gui/$(id -u)/com.nehanda.vllm-tunnel   # restart now
launchctl bootout gui/$(id -u)/com.nehanda.vllm-tunnel        # stop & unload
tail -f ~/Library/Logs/nehanda/vllm-tunnel.err
```

### Shared

```bash
# Which port is published right now (state file + agents.json)?
cat ~/.config/nehanda/vllm-tunnel.port
python3 -c "import json; print(json.load(open('$HOME/.config/nehanda/agents.json'))['agents'][0]['endpoint'])"

# Who is listening?
ss -tlnp | grep -E ':(800[0-9]|8010)\b'        # Ubuntu
lsof -nP -iTCP:8000-8010 -sTCP:LISTEN           # macOS

# Dry-run probe+publish without spawning ssh (prints chosen port):
TUNNEL_DRY_RUN=1 ~/.local/bin/nehanda-vllm-tunnel
```

## Troubleshooting

- **`curl` to the published port fails, but the service is `active`.**
  The forward is established to the remote host; check the remote end:
  `ssh nehanda-vllm 'curl -s http://127.0.0.1:8000/v1/models'`. A local port
  change does not fix a dead remote vLLM.
- **Log shows repeated `no free local port` errors.** Something else holds
  all of `8000–8010`. Identify holders (`ss`/`lsof` above), free a port, or
  widen the range via `TUNNEL_PORT_START`/`TUNNEL_PORT_END` in the unit's
  `ExecStart` environment (systemd: `Environment=` lines; launchd:
  `EnvironmentVariables` in the plist), then restart the service.
- **`agents.json` did not change, but the state file did.** The endpoint was
  not a loopback URL (cloud endpoint) — intended. For a local tunnel, set
  the agent endpoint to `http://127.0.0.1:8000/v1` via `/model` and restart
  the tunnel; the wrapper will then follow the published port.
- **SSH asks for a passphrase / hangs.** The wrapper uses `BatchMode=yes`
  precisely so it fails fast (service retries, error in the journal/log)
  instead of hanging. Use a passphrase-less dedicated key for the tunnel
  host.
- **Port drifted to 8002+ unexpectedly.** Expected behavior when 8000 (and
  8001) are occupied — e.g. a second local service. `agents.json` always
  reflects the actually-bound port; check `vllm-tunnel.port`.
- **Ubuntu: service starts at login but not after reboot on a headless
  box.** Run `loginctl enable-linger "$USER"` once (step 4 above) so the
  user manager — and the `WantedBy=default.target` unit — start at boot.

## Tests

```bash
node --test tests/unit/vllm_tunnel_behavioral.mjs          # wrapper behavior (stub ssh, real binds)
node --test tests/unit/vllm_tunnel_ubuntu_behavioral.mjs   # installer + templates (stub systemctl/launchctl)
bash lib/scripts/shell-safety-checker.sh scripts           # shell safety
```

Behavioral spec (Given-When-Then) lives in the test files: B1 happy path,
B2/B3 fallback, B4 exhaustion publishes nothing, B6 cloud-endpoint safety,
B7 stale-port recovery, B8 `TUNNEL_SSH_CONFIG` passed as `ssh -F`; U1–U6
installer dry-run/real/uninstall/idempotency, U8 canonical-wrapper smoke,
U9 `--port-start/--port-end/--ssh-config` rendered into the unit, U10
dry-run log shows `-F`.
