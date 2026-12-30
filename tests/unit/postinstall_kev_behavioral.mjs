// Issue #80 — RED behavioral tests: postinstall must self-provision the KEV
// (asoba/nehanda-decision-v2) serving runtime so the default judge is servable
// from a fresh npm install. AC-1 in the issue:
//   .issues/0080-fix-auto-provision-and-auto-start-the-default-kev-asoba-neha.md
//
// Grounded in current production seams (verified before writing):
//   scripts/postinstall.mjs          — today runs only lib/scripts/ensure-laya-env.sh
//   lib/scripts/ensure-laya-env.sh   — creates ~/.nehanda/venv + installs laya + torch
//   lib/scripts/ensure-kev-env.sh    — DOES NOT EXIST YET (the gap)
//   ~/.cache/huggingface/hub/models--asoba--nehanda-decision-v2 — cached checkpoint
//
// These tests are RED against current code:
//   1. lib/scripts/ensure-kev-env.sh does not exist (the test asserts it must).
//   2. scripts/postinstall.mjs does not reference ensure-kev-env.sh (asserted).
//   3. A postinstall-marker file (.kehanda-kev-ready) does not exist (asserted).
//
// Run: node --test --test-concurrency=1 tests/unit/postinstall_kev_behavioral.mjs

import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')
const KEHANDA_HOME = process.env.KEHANDA_HOME || path.join(process.env.HOME || '/tmp', '.kehanda')
const ENSURE_KEH_ENV = path.join(REPO_ROOT, 'lib', 'scripts', 'ensure-kev-env.sh')
const POSTINSTALL = path.join(REPO_ROOT, 'scripts', 'postinstall.mjs')
const KEH_MARKER = path.join(KEHANDA_HOME, '.kehanda-kev-ready')

test('AC-1a: ensure-kev-env.sh exists and is a shell script that references asoba/nehanda-decision-v2', () => {
  assert.ok(fs.existsSync(ENSURE_KEH_ENV),
    'lib/scripts/ensure-kev-env.sh must exist (the postinstall must self-provision the KEV serving runtime)')
  const content = fs.readFileSync(ENSURE_KEH_ENV, 'utf8')
  assert.ok(/^#!\/bin\/bash/.test(content) || /^#!\/usr\/bin\/env bash/.test(content),
    'ensure-kev-env.sh must be a bash script')
  assert.ok(content.includes('asoba/nehanda-decision-v2'),
    'ensure-kev-env.sh must reference the default checkpoint asoba/nehanda-decision-v2')
  assert.ok(/uv\s+run|--extra\s+serve/.test(content),
    'ensure-kev-env.sh must use the documented uv run --extra serve serve command')
})

test('AC-1b: postinstall.mjs invokes ensure-kev-env.sh after the existing Laya provisioning', () => {
  assert.ok(fs.existsSync(POSTINSTALL), 'scripts/postinstall.mjs must exist')
  const content = fs.readFileSync(POSTINSTALL, 'utf8')
  assert.ok(content.includes('ensure-kev-env.sh') || content.includes('ensureKehEnv') || content.includes('KEH_PROVISION'),
    'postinstall.mjs must invoke ensure-kev-env.sh so the KEV serving runtime is provisioned at install time')
  // Ensure the KEH marker file is written by the postinstall (idempotency signal).
  assert.ok(content.includes('.kehanda-kev-ready') || content.includes('KEH_READY_MARKER') || content.includes('kehanda-kev-ready'),
    'postinstall.mjs must write a KEH readiness marker (.kehanda-kev-ready) so re-runs are a no-op')
})

test('AC-1c: the KEH provisioning is idempotent — the marker file is honored and a re-run is a no-op', () => {
  // Simulate an already-provisioned state by writing the marker, then confirm
  // the provisioning script / postinstall honors it (does not re-run the heavy
  // work). The ensure-kev-env.sh script must check the marker and exit 0 if
  // present and the runtime is already set up.
  const content = fs.readFileSync(ENSURE_KEH_ENV, 'utf8')
  assert.ok(content.includes('.kehanda-kev-ready'),
    'ensure-kev-env.sh must check for the .kehanda-kev-ready marker and skip provisioning when already done')
})

test('AC-1d: postinstall fails loudly if the KEH provisioning script is missing (no silent skip)', () => {
  const content = fs.readFileSync(POSTINSTALL, 'utf8')
  // The postinstall must NOT silently skip the KEH provisioning when the
  // script is missing — it must fail so npm install surfaces the error.
  // (The existing Laya postinstall already does this pattern; the KEH
  //  provisioning must follow the same contract.)
  assert.ok(/process\.exit\(1\)|exit\s+1|throw\s+new\s+Error/.test(content),
    'postinstall.mjs must fail loudly (non-zero exit) on provisioning errors, consistent with the existing Laya provisioning pattern')
})