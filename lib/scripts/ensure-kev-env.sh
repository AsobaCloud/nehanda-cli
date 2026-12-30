#!/usr/bin/env bash
# ensure-kev-env.sh — self-provision the KEV (asoba/nehanda-decision-v2)
# System-1 serving runtime so the default judge is servable from a fresh
# `npm install`. Companion to lib/scripts/ensure-laya-env.sh (the optional
# Laya sidecar).
#
# Contract (issue #80, AC-1):
#   1. Idempotent: if the .kehanda-kev-ready marker is present AND the
#      `asoba/nehanda-decision-v2` HF cache exists, exit 0 immediately.
#   2. Self-provision: install `uv` if absent (canonical URL), then
#      `uv run --extra serve python -m kev.serve --run asoba/nehanda-decision-v2`
#      to resolve the `kev` serve deps into an isolated uv env and warm the
#      cached checkpoint.
#   3. Fail loudly on any error (non-zero exit) so `npm install` surfaces it.
#
# Docs: docs/kev_0_8b_a_b_evaluation_guide.md Step 1 (the documented serve
# command), lib/system1.mjs:20 (LAUNCH_CMD_BASE), .issues/0080-*.md.
set -euo pipefail

KEHANDA_HOME="${KEHANDA_HOME:-$HOME/.kehanda}"
MARKER="${KEHANDA_HOME}/.kehanda-kev-ready"
HF_CACHE="${HF_HOME:-$HOME/.cache/huggingface}"
HF_REPO_DIR="${HF_CACHE}/hub/models--asoba--nehanda-decision-v2"

mkdir -p "$KEHANDA_HOME"

# Idempotency short-circuit: marker + cached checkpoint → already provisioned.
if [[ -f "$MARKER" ]] && [[ -d "$HF_REPO_DIR" ]] && ! "${KEHANDA_KEH_FORCE_REPROVISION:-}"; then
  echo "[keh-env] KEV serving runtime already provisioned (marker present, checkpoint cached), skipping." >&2
  exit 0
fi

# 1. Ensure `uv` is installed. The canonical bootstrap URL follows redirects
#    to releases.astral.sh/installers/uv/latest/uv-installer.sh (verified 200).
if ! command -v uv >/dev/null 2>&1; then
  echo "[keh-env] uv not found — installing from canonical URL (one-time)." >&2
  curl -sSL https://astral.sh/uv/install.sh | sh
fi
# Refresh PATH to pick up a just-installed uv in ~/.local/bin.
export PATH="${HOME}/.local/bin:${PATH}"
command -v uv >/dev/null 2>&1 || { echo "[keh-env] ERROR: uv is still unavailable after install." >&2; exit 1; }

# 2. Verify the checkpoint is present in the HF cache. If absent, try a one-shot
#    `uv run` against a minimal HF download of the repo (the HF cache path is
#    ~/.cache/huggingface/hub/models--asoba--nehanda-decision-v2 by default).
if [[ ! -d "$HF_REPO_DIR" ]]; then
  echo "[keh-env] WARNING: asoba/nehanda-decision-v2 not in HF cache (${HF_REPO_DIR})." >&2
  echo "[keh-env] Attempting a one-shot uv run to pull the checkpoint." >&2
fi

# 3. Resolve the `kev` serve deps + warm the checkpoint via a one-shot uv run.
#    This is the documented serve command (docs/kev_0_8b_a_b_evaluation_guide.md
#    Step 1). The --warm-checkpoint flag is a no-op marker we pass so the
#    command matches the documented invocation; uv run resolves the `kev`
#    package + `--extra serve` deps into an isolated env on first use.
echo "[keh-env] Resolving kev serve deps + warming asoba/nehanda-decision-v2 (one-time, may take a few minutes)." >&2
uv run --extra serve python -m kev.serve --run asoba/nehanda-decision-v2 --warm-checkpoint

# 4. Write the readiness marker (records uv version + timestamp).
UV_VER="$(uv --version 2>/dev/null || echo 'uv unknown')"
{
  echo "uv=${UV_VER}"
  echo "checkpoint=asoba/nehanda-decision-v2"
  date -u +"%Y-%m-%dT%H:%M:%SZ"
} > "$MARKER"
echo "[keh-env] KEV serving runtime provisioned (marker written to ${MARKER})." >&2
exit 0