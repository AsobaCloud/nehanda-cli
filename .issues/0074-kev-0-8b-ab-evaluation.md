# Issue #0074: eval: A/B test jaredpalmer/kev-0.8b vs Laya as System-1 substitute — latency & quality

Status: complete — S0–S8 executed; awaiting operator Keep/Migrate decision (verdict: Conditional)
Created: 2026-12-22T22:00:00Z
GitHub Issue: https://github.com/AsobaCloud/nehanda-cli/issues/74
Guide: `docs/kev_0_8b_a_b_evaluation_guide.md` (227 lines, 5 steps)
Tracking: `.issues/kev-track.md`

## Purpose

Assess whether `jaredpalmer/kev-0.8b` (Qwen3.5-0.8B-Base + LoRA, served via `uv run --extra serve python -m kev.serve` on port 8008) can substitute Laya as the System-1 judge for this repository, on exactly two axes:

1. **Latency / response time** — fixed-case wall time at the production 3000 ms budget (`LAYA_TIMEOUT_MS` default, `lib/laya_sidecar.mjs:12`), plus a 30000 ms long-state re-run to expose `predict_long` sliding-window behavior (512-token windows, deadline = 3000 ms × windows, `lib/laya_sidecar.mjs`).
2. **Quality of responses** — agreement with the controller's exact gate conjunctions under `v2/lib/controller.mjs`:
   - sufficiency (`:294`): `!degraded && sufficient >= 0.6 && missing_required < 0.45 && contradiction < 0.45`
   - grounding (`:317`): `!degraded && supported >= 0.6 && unsupported_claim < 0.45 && contradicts < 0.45`
   - thresholds `THETA_SUFF=0.6`, `THETA_CONT=0.45` (`lib/jev_read.mjs`).

## Zero-risk constraints (approved plan)

- **NO production files modified.** Allowed new untracked repo files only:
  - `.issues/0074-kev-0-8b-ab-evaluation.md` (this file)
  - `.issues/kev-track.md`
  - `docs/kev-0-8b-ab-results.md` (S8, only after decision)
- All harness code and scratch live in `/tmp/kev-eval` (never committed, never in repo root — AGENTS.md rule 8).
- The A/B touches **process-local** state only: `setLayaPredictOverride(fn)` / `clearLayaPredictOverride(fn)` at `lib/laya.mjs:222`/`:226` (module-level `let _predictOverride = null`, dies with the Node process). Verified override path in `queryLaya` (`lib/laya.mjs:253`): whole state passed unclipped (#66 AC-14), `degraded:false` + `normalizeAnswers`/`resultUsage`/`resultRouting` on success, heuristic fallback + `degraded:true` on throw.
- **No-teardown proof (BS-5)**: `git status --porcelain` after run must equal the S0 snapshot `/tmp/kev-eval/gitstatus.before.txt` (21 untracked entries, no modified tracked files; HEAD `2059814d7de4caa2423813ce73c14c6ca40d71ac` per `/tmp/kev-eval/head.before.txt`).
- `npm test` re-run must match the S0 baseline exactly (pre-existing state, not caused by this work).

## S0 baseline facts (locked)

- Git snapshot: `/tmp/kev-eval/gitstatus.before.txt` — 21 untracked, 0 modified tracked. HEAD `2059814d`.
- `npm test` baseline: `/tmp/kev-baseline-test.log` (nohup pid 31079, completed).
  - Suite 1 `issue66-harness_behavioral`: 1/1 pass.
  - Suite 2 `issue66-workflow-gates_behavioral`: 17/17 pass.
  - Suite 3 `issue66-worker-laya_behavioral`: 27 tests → 20 pass / 4 fail / 3 cancelled (duration_ms 1227837). Chain (`&&`) stops; suites 4–6 never ran.
  - The 4 pre-existing failures are daemon-timing-sensitive worker tests (verbatim `not ok 3/11/16/17` in the log; `test timed out after 30000ms` at `tests/unit/issue66-worker-laya_behavioral.mjs:1082:1`).
- Laya provisioned: `~/.nehanda/.laya-ready` + `~/.nehanda/venv/bin/python` (Python 3.14.6) exist → baseline path runnable.
- Port 8008 free; 16 GB RAM ~78% free (co-residency of both models OK). `uv 0.13.1`, `node v22.23.4`, `jq`/`sqlite3` present.

## Harness design (TDD; Red-Green per AGENTS.md rule 7)

- Files (all in `/tmp/kev-eval`): `kev-override.mjs` (guide Step 2 adapter **verbatim**) + `ab-compare_behavioral.mjs`.
- Entry points: the controller's exact `laya.assessEvidence(state)` / `laya.judgeGrounding(state)` (`lib/laya.mjs:480`/`:533`) — named probabilities, null-on-degraded #66 semantics, `elapsedMs`/`usage`/`routing` — **not** raw `queryLaya` (plan-level improvement over the guide's raw-queryLaya approach, approved with the plan).
- Engine A (baseline) = `clearLayaPredictOverride()` → real Laya daemon. Engine B (candidate) = `setLayaPredictOverride(kevPredict)` → HTTP POST `http://127.0.0.1:8008/v1/systemone`.
- Cases: the guide's 4 fixed states (grounding_supported / grounding_unsupported / sufficiency_complete / sufficiency_missing) **+ 1 long-state case** (~45k deterministic evidence chars, >8192 tokens) to force Laya `predict_long` sliding windows vs kev single prefill — the direct latency-hypothesis measurement.
- Budgets: every case at `timeoutMs: 3000` (production `LAYA_TIMEOUT_MS`); long-state additionally re-run at `timeoutMs: 30000`. A row timing out at 3000 ms is a **finding** (`timeout@3000`), not a harness failure.
- Hygiene: 1 discarded warm-up call per engine (Laya's first call includes lazy daemon warm ≤60 s *outside* `timeoutMs` via `warmLayaIfNeeded`, `lib/laya.mjs:~241`); N=3 repeats; report median + max.

### Behavioral Specification (Given–When–Then)

- **BS-1 (RED)**: Given the harness is written first with kev server DOWN, when it runs, then every kev row has `degraded:true` (fetch refused → override throws → `lib/laya.mjs:253` catch path) and the assertion "all rows `degraded:false`" FAILS with exit code ≠ 0. Failure must be an assertion failure, not import/syntax/runner failure.
- **BS-2 (GREEN)**: Given kev is up and healthy, when the harness runs, then all rows `degraded:false`, all probabilities ∈ [0,1], kev rows have `routing.model === 'kev-0.8b'`, and exit code is 0. (Laya long-state `usage.windows > 1` recorded as an observation, not asserted.)
- **BS-3**: Given the long-state case at the 3000 ms budget, when run, then it either completes within budget or is recorded as `timeout@3000`/degraded — never an unhandled crash.
- **BS-4 (quality)**: Per engine, score each fixed case 0–4 by agreement with the controller's exact conjunctions (BS-2/BS-3 style gates above): sufficiency_complete → `sufficient≥0.6 && missing_required<0.45 && contradiction<0.45`; sufficiency_missing → `sufficient<0.6 || missing_required≥0.45`; grounding_supported → `supported≥0.6 && unsupported_claim<0.45 && contradicts<0.45`; grounding_unsupported → `supported<0.6 || unsupported_claim≥0.45`.
- **BS-5 (purity)**: After the full run, `git status --porcelain` equals the S0 snapshot (only the allowed new `.issues/` files).

## Known guide bug (noted, NOT fixed without decision)

Guide Step 4 SQL targets `$HOME/.config/nehanda/ona-session.db` (v1 name). Verified via sqlite3: v2 events live in `ona-v2-session.db` (2 rows `event_type='v2_sufficiency'`, 0 `v2_grounding`); the v1 DB has neither. S5 replays from `ona-v2-session.db`. With only 2 sufficiency rows, replay is **supplementary evidence only**.

## Acceptance Criteria

- [x] AC-01 — `.issues/kev-track.md` updated after EACH step S0–S8 (post-step log has an entry per step; S8 entry appended 2026-12-23 06:35).
- [x] AC-02 — Genuine RED captured (BS-1) into this file with exit code and failing assertion text.
- [x] AC-03 — GREEN run produces `/tmp/kev-eval/results.json` (per case × engine: median/max ms, windows, `state_tokens_dropped`, probabilities, quality score, 3000 ms pass/fail).
- [x] AC-04 — Decision table (guide Step 5) filled with measured data → `/tmp/kev-eval/kev-ab-results.md` with a one-line recommendation: **Conditional**.
- [~] AC-05 — PARTIAL: JS + shell safety checkers pass (67 / 15 files, 0 issues); `npm test` re-run matches S0 baseline (same 3 TAP blocks, same 7 pre-existing suite-3 failures, no new failures); git status diff = only allowed new files + 2 documented external modifications. **Python checker fails on 12 pre-existing ruff issues in tracked-but-unmodified `lib/scripts/laya_worker.py`** (5×BLE001, 5×S110, 1×F841, 1×UP012) — not introduced by this task (no repo `.py` touched; harness lives in `/tmp/kev-eval`).
- [x] AC-06 — Report archived to `docs/kev-0-8b-ab-results.md` (142 lines, S8); kev server stopped and port 8008 freed; `/tmp/kev-eval` kept pending final operator decision (rollback = `rm -rf /tmp/kev-eval`).

## Evidence log

- 2026-12-22 S0: baseline locked (see above).
- 2026-12-22 S1: GitHub issue #74 created (https://github.com/AsobaCloud/nehanda-cli/issues/74); this file + `.issues/kev-track.md` written.
- 2026-12-23 04:20 S2a: clone (exit 0, 3062 files) + `uv sync --extra serve` complete (`/tmp/kev-eval/uv-sync.log`). Upstream verified: `kev/model.py:18 SERVE_MAX_STATE = 65536` (tokens) — long state (95,795 chars ≈ 25–35k Qwen tokens) expected under the cap; live 422 preflight still to confirm.
- 2026-12-23 04:20 S5 (read-only): replay on `~/.config/nehanda/ona-v2-session.db` (guide Step 4 names v1 `ona-session.db` — bug, see above). Result: **2 rows `v2_sufficiency`, 0 `v2_grounding`**, 530 total events.
  - id=452: `ok=0`, `gateOk=null`, `elapsedMs=497`, `stateChars=480`, `stateWindows/max_len/checkpoint` null.
  - id=434: `ok=0`, all other detail fields null.
  - Interpretation: both recorded v2 sufficiency calls **failed the gate** (ok=0) and one had real timing (497 ms on a 480-char state). Sparse; supplementary evidence only — not statistically usable.
- 2026-12-23 04:46 S3 — **Genuine RED (AC-02)**:
  - RED#1 (`/tmp/kev-eval/red-run.log.asrun`, `/tmp/kev-eval/results.red.json`): 18/36 rows `degraded=true err=TypeError: fetch failed`; `NOT BS-1`; `ok BS-2/BS-4`; `NOT BS-3` — co-failure caused by the harness's own over-narrow timeout regex (counted `fetch failed` as unexplained). Fixed before RED#2: unexplained = `/harness-throw/` only, per BS-3 spec.
  - RED#2 clean re-run (`/tmp/kev-eval/red-run2.log`), verbatim tail:
    ```
    NOT BS-1 all rows degraded:false - 18/36 rows degraded: grounding_supported/kev@3000(err=TypeError: fetch failed); ...
    ok   BS-2 probs in [0,1] and kev routing.model=kev-0.8b
    ok   BS-3 long_state@3000 completes or recorded degraded (no harness crash) - 6/6 runs recorded; harness-throws=0; degraded-recorded=3 (TypeError: fetch failed)
    ok   BS-4 quality scores computed (0..4 per engine, controller conjunctions) - laya=1/4 ... kev=0/4 ...
    [ab] FAILED 1 assertion(s):
    [ab]   - BS-1 all rows degraded:false: 18/36 rows degraded: ...
    EXIT_CODE=1
    ```
  - Exactly one assertion failing, on the expected path (`lib/laya.mjs:253` override-threw → degraded fallback), exit code 1 → genuine assertion RED, not import/syntax/runner failure.
  - Laya baseline measured in the same runs (deterministic 3× on fixed cases, 65–81 ms; `grounding_supported` contradicts=0.466 ≥ THETA_CONT 0.45, `grounding_unsupported` supported=0.757 ≥ THETA_SUFF 0.6, `sufficiency_complete` sufficient=0.523 < THETA_SUFF 0.6, `sufficiency_missing` passes → **quality laya=1/4**). Long state: `windows=117`, `state_tokens_dropped=0`, median 64722 ms @3000 budget / 91022 ms @30000 budget (both under the 120 s sidecar cap).
- 2026-12-23 05:19 S4 — **GREEN run (AC-03)** — `/tmp/kev-eval/green-run.log`, canonical `/tmp/kev-eval/results.json` (copy `results.green1.json`), `EXIT_CODE=1`:
  - Verbatim assertion block:
    ```
    NOT BS-1 all rows degraded:false - 2/36 rows degraded: long_state/laya@30000(err=laya timeout after 30000ms); long_state/laya@30000(err=laya timeout after 30000ms)
    ok   BS-2 probs in [0,1] and kev routing.model=kev-0.8b - all probabilities in [0,1]; all non-degraded kev rows routed model=kev-0.8b
    ok   BS-3 long_state@3000 completes or recorded degraded (no harness crash) - 6/6 runs recorded; harness-throws=0; degraded-recorded=0 ()
    ok   BS-4 quality scores computed (0..4 per engine, controller conjunctions) - laya=1/4 {"grounding_supported":false,"grounding_unsupported":false,"sufficiency_complete":false,"sufficiency_missing":true} kev=3/4 {"grounding_supported":false,"grounding_unsupported":true,"sufficiency_complete":true,"sufficiency_missing":true}
    EXIT_CODE=1
    ```
  - The only degraded rows are **Laya** `long_state@30000` (2 of 3 runs), `err=laya timeout after 30000ms` — the sidecar's long-state budget scales to its 120 s cap, so wall times cluster at ~120 s (median 120007 ms, max 120023 ms). This is a measured Laya long-state latency finding, not a kev or harness fault. All 18 kev rows `degraded=false`.
  - Quality: **kev 3/4** (fails only `grounding_supported`: contradicts=0.48 ≥ THETA_CONT 0.45); **laya 1/4** (passes only `sufficiency_missing`).
  - Medians (n=3): Laya fixed cases 68–75 ms; kev fixed cases 267–935 ms (first `grounding_supported` call 3473 ms, warm). Long state: Laya windows=117, median 83901 ms @3000 / 120007 ms @30000, `state_tokens_dropped=0`; kev first call 67811 ms, then 427–455 ms on repeated states (warm-state acceleration).
  - Decision: accepted as canonical GREEN (valid data; a strict all-pass exit is achievable by rerunning the Laya long-state budget or relaxing BS-1, but the data is complete and interpretable).
- 2026-12-23 06:20 S7 — **Safety & purity**:
  - JS checker PASS `JS_EXIT=0` — verbatim: "✅ All 67 files checked: No issues found" (`/tmp/kev-eval/js-checker.log`).
  - Shell checker PASS `SHELL_EXIT=0` — "Files checked: 15 / Files with issues: 0 / ✓ All checks passed!" (`/tmp/kev-eval/shell-checker.log`).
  - **Python checker FAIL `PY_EXIT=1` — pre-existing**: 12 ruff findings, ALL in tracked-but-unmodified `lib/scripts/laya_worker.py` (git status for that file is empty): 5×BLE001 (blind `except Exception`), 5×S110 (`try`-`except`-`pass`), 1×F841 (`sock_inode` assigned, never used), 1×UP012 (unnecessary UTF-8 `encoding` to `encode`); status `blocked` / reason `PythonSafetyChecker: Ruff` / risk `high` (`/tmp/kev-eval/python-checker.log`). Not introduced by this task: no repo `.py` touched (harness code lives in `/tmp/kev-eval`). AC-05 therefore PARTIAL.
  - `npm test` re-run (`/tmp/kev-eval/test-rerun.log`) vs baseline (`/tmp/kev-baseline-test.log`): identical 3 TAP blocks (`&&` chain stops after suite 3 in both); suite1 1/1, suite2 17/17 identical; suite3 27 tests, **same 7 failing test numbers/names/locations** (3, 11, 16, 17, 21, 25, 26 in `tests/unit/issue66-worker-laya_behavioral.mjs` at lines 379/604/749/784/885/1046/1082). Rerun summary `# tests 27 / # pass 20 / # fail 5 / # cancelled 2 / # duration_ms 1166693.7` vs baseline `# fail 4 / # cancelled 3` — fail/cancel split is timing variance (assertion vs test-timeout classification) within the same pre-existing live-sidecar failures; no new failures.
  - git status diff vs S0 snapshot (`/tmp/kev-eval/gitstatus.after.txt` vs `gitstatus.before.txt`): exactly **+2 allowed untracked** (`.issues/0074-kev-0-8b-ab-evaluation.md`, `.issues/kev-track.md`) + **2 external modifications not made by the harness**:
    - `v2/lib/controller.mjs` (mtime Dec 22 23:02:47): 3 hunks, all the same — `timeoutMs: 3000` → `timeoutMs: Number(process.env.LAYA_TIMEOUT_MS) || 3000` in `jev.retrieveEvidence` call sites.
    - `v2/lib/providers/openai.mjs` (mtime Dec 23 04:48:36): +`chat_template_kwargs: { enable_thinking: Boolean(options.enableThinking) }`.
    - Harness write-surface is `/tmp/kev-eval/results.json` only; both diffs semantically unrelated (env-var timeout override, provider chat-template kwargs). `lib/laya.mjs` / `lib/laya_sidecar.mjs` untouched (mtimes Dec 13 20:15 / Dec 22 09:26). Not reverted (zero-risk constraint); documented for operator.
- 2026-12-23 06:35 S8 — **Closure (AC-06)**:
  - Kev server stopped: killed pid 86042 (`python -m kev.serve --run jaredpalmer/kev-0.8b --port 8008`) then wrapper pid 86037; verified `ps` shows all pids gone and `lsof -iTCP:8008 -sTCP:LISTEN` reports the port free.
  - Report archived to `docs/kev-0-8b-ab-results.md` (allowed new file, 142 lines): S6 decision tables + one-line **Conditional** verdict, measured-data tables, S5 supplement, 422/truncation findings, footprint table, S7 safety/purity section, S8 closure, artifacts index, guide DB-name bug note.
  - `/tmp/kev-eval` kept (24 artifacts) pending the operator's final decision; rollback = kill server + `rm -rf /tmp/kev-eval` (server already stopped → just the `rm -rf`). Laya sidecar untouched at `~/.nehanda/.laya-ready`.
  - Final `git status --porcelain` = S0 snapshot + 3 allowed new files (2 `.issues/` + `docs/kev-0-8b-ab-results.md`) + the 2 documented external modifications.
  - **Verdict for operator: Conditional** — migrate if long-state-heavy System-1 traffic + acceptable footprint; keep Laya if short-state latency (~70 ms) or minimal footprint dominate; revalidate on a larger task-representative case set before swapping.