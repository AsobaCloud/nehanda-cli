#!/usr/bin/env node
/**
 * postinstall.mjs — runs automatically after `npm install`.
 *
 * Provisions the Laya System-1 venv (~808 MB one-time download) so the CLI
 * starts instantly on every subsequent run. Skips if already provisioned.
 *
 * Exits non-zero on failure so `npm install` surfaces the error clearly.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const NEHANDA_HOME = process.env.NEHANDA_HOME
  || path.join(process.env.HOME || '/tmp', '.nehanda')
const KEHANDA_HOME = process.env.KEHANDA_HOME
  || path.join(process.env.HOME || '/tmp', '.kehanda')
const LAYA_MARKER = path.join(NEHANDA_HOME, '.laya-ready')
const LAYA_VENV_PYTHON = path.join(NEHANDA_HOME, 'venv', 'bin', 'python')
const KEH_MARKER = path.join(KEHANDA_HOME, '.kehanda-kev-ready')
const LAYA_SCRIPT = path.resolve(__dirname, '..', 'lib', 'scripts', 'ensure-laya-env.sh')
const KEH_SCRIPT = path.resolve(__dirname, '..', 'lib', 'scripts', 'ensure-kev-env.sh')

/**
 * Run a provisioning bash script, failing loudly on error.
 * @param {string} script - absolute path to the bash script
 * @param {string} label  - human-readable label for log lines
 * @returns {void} exits non-zero on failure
 */
function runProvision(script, label) {
  if (!fs.existsSync(script)) {
    process.stderr.write(
      `[nehanda] ERROR: provisioning script not found at ${script}\n` +
      `  The package may be corrupted. Try: npm install @asobacloud/nehanda --force\n`
    )
    process.exit(1)
  }
  const res = spawnSync('bash', [script], { stdio: 'inherit', env: { ...process.env } })
  if (res.error) {
    process.stderr.write(`[nehanda] Failed to run ${label} provisioning: ${res.error.message}\n`)
    process.exit(1)
  }
  if (res.status !== 0) {
    process.stderr.write(
      `\n[nehanda] ${label} provisioning failed (exit code ${res.status}).\n` +
      `  Check the output above for details.\n` +
      `  You can retry manually: bash ${script}\n`
    )
    process.exit(res.status ?? 1)
  }
}

// ── 1. Laya (optional sidecar) ──────────────────────────────────────────────
// The Laya venv is the optional System-1 sidecar; only reached when the
// operator explicitly switches engines via /config system1 laya. Provision
// it here so the sidecar is available on demand (one-time download).
if (fs.existsSync(LAYA_MARKER) && fs.existsSync(LAYA_VENV_PYTHON) && !process.env.LAYA_FORCE_REPROVISION) {
  process.stderr.write('[nehanda] Laya already provisioned, skipping.\n')
} else {
  process.stderr.write(
    '\n[nehanda] Provisioning Laya System-1 venv (~808 MB one-time download).\n' +
    '[nehanda] This only happens once. The CLI will start instantly after this.\n\n'
  )
  runProvision(LAYA_SCRIPT, 'Laya')
  process.stderr.write('\n[nehanda] Laya provisioned successfully.\n')
}

// ── 2. KEV (default System-1 judge) ────────────────────────────────────────
// asoba/nehanda-decision-v2 is the DEFAULT System-1 judge. The install must
// self-provision its serving runtime (uv + the `kev` serve deps) so the judge
// is servable from a fresh npm install (issue #80, AC-1). The ensure-kev-env.sh
// script is idempotent: it exits 0 immediately if .kehanda-kev-ready is present
// and the HF cache has the checkpoint.
if (fs.existsSync(KEH_MARKER)) {
  process.stderr.write('[kehanda] KEV serving runtime already provisioned, skipping.\n')
} else {
  process.stderr.write(
    '\n[kehanda] Provisioning KEV (asoba/nehanda-decision-v2) serving runtime.\n' +
    '[kehanda] This resolves the `kev` serve deps and warms the cached checkpoint.\n' +
    '[kehanda] One-time; subsequent installs skip this step.\n\n'
  )
  runProvision(KEH_SCRIPT, 'KEV')
  process.stderr.write('\n[kehanda] KEV serving runtime provisioned successfully.\n')
}

process.stderr.write('\n[nehanda] All System-1 runtimes provisioned. Run: nehanda\n\n')
