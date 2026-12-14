# Issue #66 — Unmocked Live Execution Provenance (Prompt 21)

- **Outcome: FAIL — live suite NOT green; 0/184 tests passed (1 executed, 183 never ran)**
- **Safety: 3/3 exit 0** · **Orphan `laya_worker.py`: 0**
- Both failures are P20 test-harness wiring defects (not production defects, not P20 risk-register fixture prose). No production code, no assertion, and no mock state was changed during this run (P21 constraints honored).
- Stopping point: execute-and-report only. Fixes require a new approved prompt. **No commit/push.**

## 1. Live reachability (verified before the run)

- LLM endpoint: `~/.config/nehanda/agents.json` default agent `default` → model `nehanda-rag-synthesis-27b`, endpoint `http://127.0.0.1:8000/v1`, provider `openai_compatible` (no `api_key` field; `NEHANDA_BASE_URL` unset). `GET /v1/models` reachable; advertised models: `nehanda-rag-synthesis-27b`, `nehanda-openresearch`, `qwen3.8-27b`.
- Laya: `~/.nehanda/venv/bin/python` → `python3.14`; `importlib.metadata.version('laya')` = **0.4.11** (`.../site-packages/laya/__init__.py`); `~/.nehanda/.laya-ready` present. (No suite cell reached a checkpoint load — see §3 — so no live checkpoint inference occurred in this run.)
- `gh` 2.86.0 present.
- Static gates: `node --check` PASS ×6 (harness + 5 behavioral files). Residual mock-token grep hits are comment-only (`canned probability consts … removed`) in the 3 large suites.

## 2. Per-file results (verbatim counts, sequential `node --test`)

- `tests/unit/issue66-harness_behavioral.mjs` — **exit 1 · 0 pass / 1 fail** (the file's only test executed; duration 3150 ms)
- `tests/unit/issue66-worker-laya_behavioral.mjs` — **exit 1 · 0 pass / 1 fail** (file-level; import crash, ~101 ms)
- `tests/unit/issue66-explore-diagnose_behavioral.mjs` — **exit 1 · 0 pass / 1 fail** (file-level; import crash, ~93 ms)
- `tests/unit/issue66-workflow-gates_behavioral.mjs` — **exit 1 · 0 pass / 1 fail** (file-level; import crash, ~90 ms)
- `tests/unit/issue66-ui_behavioral.mjs` — **exit 1 · 0 pass / 1 fail** (file-level; import crash, ~118 ms)
- **Total: 0 passed / 5 failed (file-level)** — of the 184 tests, **1 executed and failed; 183 never executed** (blocked at module instantiation).

## 3. Failure diagnostics

### F1 — Harness smoke: live journal starved by production `setObserver` overwrite (test-harness wiring defect)

- Failing assertion: `issue66-harness_behavioral.mjs:92` — `assert.equal(reqs.length, 1)` → actual `0`.
- What passed before it: real Read content (numbered fixture), exactly one `v2_task` row, `resp.error === null`, non-empty live completion. So the live loopback model **did** answer over real HTTP.
- Cause (dual-cited): `makeLiveProvider` installs its journal via `createOpenAICompatProvider({ onExchange: push })` (`issue66-harness.mjs:277`); production `Controller` constructor then calls `provider.setObserver(entry => this.record(...))` (`v2/lib/controller.mjs:79`), which **replaces** (not composes) the observer (`v2/lib/providers/openai.mjs:5`). Every exchange is recorded to the DB event store instead of the harness journal, so `live.exchanges` stays empty.
- Classification: **P20 harness-design defect** — the documented "production wire-capture surface" is single-owner by design. The same starvation would hit every `[WIRE]` reader in the 3 large suites (`providerRig` journals in explore/workflow/ui). Fix belongs in a follow-up prompt (e.g. harness composes its journal into the controller's observer, or reads `model_request` records from the event store). Not a production defect: production recording is the intended behavior; not risk-register prose: the P20 probe ran provider calls without a `Controller`, so the overwrite never fired.

### F2 — Suites 2–5: import crash, missing harness export (P20 wiring defect)

- Verbatim: `SyntaxError: The requested module './issue66-harness.mjs' does not provide an export named 'closeLayaSidecarForTests'` at instantiation (worker :37, explore :37, workflow :46, ui :66).
- Cause: P20 rewrote the harness and dropped the `closeLayaSidecarForTests` export that all four suites import and call in `after()`. `node --check` cannot catch missing ESM named exports — only instantiation can.
- Classification: **P20 harness regression.** Zero test bodies ran, so this run yields **no live evidence** about production behavior, live Laya probabilities, or live-model tool-call naturalness in those 183 tests. The P20 risk register (live judge nondeterminism, garbage-fixture sufficiency FAIL 0.2756) remains entirely untested.

### Explicitly NOT observed

- No real production defect was exposed (nothing beyond the harness test executed far enough).
- No risk-register fixture-prose failure occurred (no judge/model cell ran).
- No checkpoint versions were exercised beyond the pre-run import check (`laya==0.4.11`).

## 4. Safety checkers (verbatim)

- `node lib/scripts/js-safety-checker.cjs .` → **exit 0** · `✅ All 65 files checked: No issues found`
- `bash lib/scripts/shell-safety-checker.sh .` → **exit 0** · `✓ All checks passed!` (13 files, 0 with issues; non-blocking parallelization warnings only)
- `python3 lib/scripts/python-safety-checker.py .` → **exit 0** · `✓ All checks passed!`

## 5. Process hygiene

- `ps` after all runs: **zero orphan `laya_worker.py`** (also zero before the run).
- Logs: `/tmp/issue66-p21/{1-harness,2-worker,3-explore,4-workflow,5-ui}.log`, `safety-{js,shell,py}.log`.
- No production files modified; no tests edited; no mocks reintroduced; no commit/push.

## 6. P18 baseline note

- P18 (mocked): 184/184 PASS, safety 3/3, coverage 70.94% — superseded as provenance by this live run.
- This run does **not** re-litigate P18: production code is unchanged since P18/P20 mtimes; both failures sit in the P20 test-harness layer.
- Remedy path (new prompt required): (1) restore/rename `closeLayaSidecarForTests` export; (2) compose the harness journal with the controller-owned observer (or read wire records from the event store); (3) then re-execute P21 verbatim to obtain the true live verdict, including the risk-register items.
