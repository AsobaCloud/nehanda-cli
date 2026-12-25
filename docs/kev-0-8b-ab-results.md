# KEV-0.8B vs Laya A/B — Results & Decision (Issue #74)

Status: **archived 2026-12-23 (S8)** — awaiting final operator Keep/Migrate decision
Issue: https://github.com/AsobaCloud/nehanda-cli/issues/74 · Record: `.issues/0074-kev-0-8b-ab-evaluation.md` · Track: `.issues/kev-track.md`
Guide: `docs/kev_0_8b_a_b_evaluation_guide.md` (Step 5 decision table). Engine A = Laya sidecar (`clearLayaPredictOverride()`); Engine B = kev-0.8B via `setLayaPredictOverride(kevPredict)` posting `{state, questions}` to `http://127.0.0.1:8008/v1/systemone` (`lib/laya.mjs:253` override path — sidecar unmodified).
Harness: `/tmp/kev-eval/ab-compare_behavioral.mjs` + `/tmp/kev-eval/kev-override.mjs`. Canonical run: `/tmp/kev-eval/results.json` (copy `results.green1.json`), `EXIT_CODE=1` (sole failure: 2/36 rows degraded, both Laya long-state timeouts — see below).

## Verdict (one line)

**Conditional** — kev-0.8B is worth migrating *if* long-state sufficiency judging is the dominant System-1 workload and the extra footprint (Python 3.12–3.13 + uv + MLX/torch + 1.6 GB download + a separate HTTP server on :8008) is acceptable; **keep Laya** if short-state latency (<~100 ms) or minimal footprint dominate, because kev is 4–13× slower on short states.

## Guide Step 5 decision criteria, filled with measured data

| Metric | Keep Laya (evidence) | Worth migrating to Kev-0.8B (evidence) |
| :--- | :--- | :--- |
| **Grounding accuracy** | Mixed, not a clean win. Laya `grounding_supported` supported=0.819 / unsupported_claim=0.152 / contradicts=0.466 — contradicts 0.466 is just over THETA_CONT 0.45, so Laya *fails* this case by a hair. Laya `grounding_unsupported` supported=0.757 ≥ THETA_SUFF 0.6 and unsupported_claim=0.352 < 0.45 → also fails. | Kev passes `grounding_unsupported` (supported=0.482 < 0.6) and both sufficiency cases; fails only `grounding_supported` (supported=0.505 < 0.6, contradicts=0.48 ≥ 0.45). **Overall quality kev 3/4 vs laya 1/4.** Caveat: 4-case micro-set, both engines are near the grounding thresholds — not a statistically robust grounding win. |
| **Latency (short states)** | **Laya is 4–13× faster.** Fixed-case medians: Laya 68–75 ms (grounding_supported 71, grounding_unsupported 74, sufficiency_complete 68, sufficiency_missing 75). | Kev medians 267–935 ms (grounding_supported 935 with first warm call 3473 ms, grounding_unsupported 857, sufficiency_complete 296, sufficiency_missing 267). Kev *usually* completes inside the 3000 ms budget (0 degraded fixed runs), but one warm call (3473 ms) briefly exceeded it. "Competitive within budget" = true in the median; "more than 2× slower" = also true. |
| **Long states (>8K chars)** | Laya `predict_long` was accurate here (`state_tokens_dropped=0`, 117 windows) **but** took median 83,901 ms @3000 and 120,007 ms @30000, and **2 of 3** @30000 runs hit the sidecar 120 s cap → `laya timeout after 30000ms` (the only 2/36 degraded rows in the whole run). | **Kev wins decisively.** Single prefill, no sliding window, no 422 (42,094 input tokens < 65,536 cap), first call 67,811 ms then **427–455 ms** on repeated states (warm-state acceleration). 0 degraded long-state runs. |
| **Distribution footprint** | **Laya is already integrated** — provisioned sidecar at `~/.nehanda/.laya-ready`, venv Python 3.14.6, no extra service. Adding kev is net-new. | Kev needs Python 3.12–3.13, `uv`, MLX/torch (mps/bfloat16), a ~1.6 GB model download, and a **separate long-lived HTTP server on port 8008**. "Single 0.8B model replaces both Laya checkpoints" is not cleanly confirmed in this repo (Laya runs as one sidecar here), so the footprint case is a real cost, not a free swap. |

## Measured data (n=3 per case × engine × budget, 1 discarded warm-up per engine)

### Fixed cases @ 3000 ms budget (production `LAYA_TIMEOUT_MS`)

| case | engine | median ms | max ms | windows | degraded | note |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| grounding_supported | laya | 71 | 74 | 1 | 0 | supported .819 / unsupported .152 / contradicts .466 |
| grounding_supported | kev | 935 | 3473 | – | 0 | supported .505 / unsupported .297 / contradicts .48 |
| grounding_unsupported | laya | 74 | 77 | 1 | 0 | supported .757 / unsupported .352 / contradicts .537 |
| grounding_unsupported | kev | 857 | 970 | – | 0 | supported .482 / unsupported .518 / contradicts .405 |
| sufficiency_complete | laya | 68 | 77 | 1 | 0 | sufficient .523 / missing .517 / contradiction .10 |
| sufficiency_complete | kev | 296 | 430 | – | 0 | sufficient .863 / missing .337 / contradiction .093 |
| sufficiency_missing | laya | 75 | 84 | 1 | 0 | sufficient .564 / missing .494 / contradiction .393 |
| sufficiency_missing | kev | 267 | 362 | – | 0 | sufficient .45 / missing .55 / contradiction .298 |

### Long state (95,795 chars) @ 3000 ms and 30000 ms budgets

| case | engine | budget | median ms | max ms | windows | tokens_dropped | degraded |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| long_state | laya | 3000 | 83,901 | 119,797 | 117 | 0 | 0 |
| long_state | laya | 30000 | 120,007 | 120,023 | 117 | 0 | **2** (timeout) |
| long_state | kev | 3000 | 455 | 67,811 | – | – | 0 |
| long_state | kev | 30000 | 428 | 430 | – | – | 0 |

### Quality (controller conjunctions, 0–4)

- **laya = 1/4**: pass `sufficiency_missing` only.
- **kev = 3/4**: pass `grounding_unsupported`, `sufficiency_complete`, `sufficiency_missing`; fail `grounding_supported` (contradicts 0.48 ≥ 0.45 / supported 0.505 < 0.6).

### Assertions (GREEN run, verbatim tail of `/tmp/kev-eval/green-run.log`)

- `NOT BS-1` — 2/36 rows degraded, both `long_state/laya@30000 (err=laya timeout after 30000ms)`. **Not a kev fault** (sidecar long-state budget scales to its 120 s cap; wall times cluster at ~120 s).
- `ok BS-2` — all probs in [0,1]; all non-degraded kev rows routed `model=kev-0.8b`.
- `ok BS-3` — long_state@3000 6/6 recorded, no harness crash.
- `ok BS-4` — quality scores computed (laya 1/4, kev 3/4).
- Harness note: the kev override path records wallMs without hard-aborting at budgetMs, so a long-state first call at 3000 ms budget completed in 67,811 ms with `degraded=false` (recorded as an observation, not a budget pass).

## Supplementary (S5 trace replay, `ona-v2-session.db`)

2 `v2_sufficiency` rows, 0 `v2_grounding`, 530 total events. id=452 ok=0 (gate fail) elapsedMs=497 stateChars=480; id=434 ok=0 (sparse). Both recorded v2 sufficiency calls **failed the gate** (ok=0). Sparse — supplementary only, not statistically usable, but directionally consistent with Laya's weak sufficiency score here.

## 422 / truncation findings

- Kev long-state preflight: **200, no 422**, `usage.input_tokens=42094` < 65,536 token cap, no truncation. No `KEV_TRUNCATE_STATES` needed for this state size.
- Kev server requires `questions` in the request body (a minimal POST without it → 422) — an API-shape note, not a model limitation. `GET /health` does not exist (404); the health gate is a POST to `/v1/systemone`.

## Operational footprint

| | Laya | kev-0.8B |
| :--- | :--- | :--- |
| Runtime | Existing sidecar, provisioned `~/.nehanda/.laya-ready`, venv Python 3.14.6 | New: Python 3.12–3.13, `uv`, MLX/torch (mps/bfloat16) |
| Model download | Already present | ~1.6 GB (HF cache grew to ~3.1 GB) |
| Extra service | None (in-process sidecar) | Separate long-lived HTTP server on port 8008 |
| Long-state behavior | 117 sliding windows, ~64–120 s, timeouts at 30 s budget | Single prefill, first ~68 s then ~0.45 s (warm-state), no windowing |
| Short-state latency | ~70 ms | ~270–935 ms (first warm call 3473 ms) |

## Recommendation

**Conditional.** On the four micro-cases kev scores higher (3/4 vs 1/4) and is categorically better on long states (no windowing, no timeouts, ~0.45 s warm) — the two exact failure modes in the trace replay (slow, gate-failing sufficiency calls). But it regresses short-state latency 4–13× and adds a net-new heavy dependency plus a separate server. Migrate if the production System-1 traffic is long-state-heavy and the footprint is acceptable; otherwise keep Laya for its ~70 ms short-state latency and zero added services. A decision should be re-validated on a larger, task-representative case set before the 4-case micro-benchmark drives a swap.

---

## S7 — Safety & purity verification (2026-12-23)

### Safety checkers (AGENTS.md rule 5)

| Checker | Command | Result | Log |
| :--- | :--- | :--- | :--- |
| JS | `node lib/scripts/js-safety-checker.cjs .` | **PASS** `JS_EXIT=0` — verbatim: "✅ All 67 files checked: No issues found" | `/tmp/kev-eval/js-checker.log` |
| Shell | `bash lib/scripts/shell-safety-checker.sh .` | **PASS** `SHELL_EXIT=0` — "Files checked: 15 / Files with issues: 0 / ✓ All checks passed!" | `/tmp/kev-eval/shell-checker.log` |
| Python | `python3 lib/scripts/python-safety-checker.py .` | **FAIL** `PY_EXIT=1` — 12 ruff findings, **all pre-existing, all in tracked-but-unmodified `lib/scripts/laya_worker.py`**: 5×BLE001 (blind `except Exception`), 5×S110 (`try`-`except`-`pass`), 1×F841 (`sock_inode` assigned, never used), 1×UP012 (unnecessary UTF-8 `encoding` to `encode`). Status `blocked` / `PythonSafetyChecker: Ruff` / risk `high` | `/tmp/kev-eval/python-checker.log` |

The Python failure is **not introduced by this task**: no repo `.py` file was touched (all harness code lives in `/tmp/kev-eval`), and `git status --porcelain` shows `lib/scripts/laya_worker.py` unmodified. AC-05 is therefore **PARTIAL**: JS+shell pass, Python fails on pre-existing debt.

### `npm test` re-run vs S0 baseline

- Re-run: `/tmp/kev-eval/test-rerun.log`; baseline: `/tmp/kev-baseline-test.log`. Both produce **identical 3 TAP blocks** — the `npm test` `&&` chain stops after suite 3 in both runs, so suites 4–6 never ran in either.
- Suite 1 `issue66-harness_behavioral`: 1/1 pass (identical). Suite 2 `issue66-workflow-gates_behavioral`: 17/17 pass (identical).
- Suite 3 `issue66-worker-laya_behavioral.mjs`: **same 7 failing tests** in both runs — not ok **3, 11, 16, 17, 21, 25, 26** (same names, same file/line locations 379/604/749/784/885/1046/1082). Summary: rerun `# tests 27 / # pass 20 / # fail 5 / # cancelled 2 / # duration_ms 1166693.7` vs baseline `# fail 4 / # cancelled 3`. The fail/cancel split is timing variance within the same pre-existing live-sidecar failures (assertion vs. test-timeout classification); **no new failures**.

### Git purity (BS-5) vs S0 snapshot

`diff /tmp/kev-eval/gitstatus.before.txt /tmp/kev-eval/gitstatus.after.txt` is exactly:

```
 M v2/lib/controller.mjs
 M v2/lib/providers/openai.mjs
?? .issues/0074-kev-0-8b-ab-evaluation.md
?? .issues/kev-track.md
```

- The 2 `??` entries are the **allowed new untracked files** (S1 deliverables).
- The 2 ` M` entries are **external working-tree modifications not made by the harness**:
  - `v2/lib/controller.mjs` (mtime Dec 22 23:02:47): 3 hunks, all the same — `timeoutMs: 3000` → `timeoutMs: Number(process.env.LAYA_TIMEOUT_MS) || 3000` in `jev.retrieveEvidence` call sites.
  - `v2/lib/providers/openai.mjs` (mtime Dec 23 04:48:36): +`chat_template_kwargs: { enable_thinking: Boolean(options.enableThinking) }`.
  - Write-surface evidence the harness is not responsible: the harness process wrote only `/tmp/kev-eval/results.json`; both diffs are semantically unrelated to the A/B (env-var timeout override, provider chat-template kwargs). `lib/laya.mjs` and `lib/laya_sidecar.mjs` untouched (mtimes Dec 13 / Dec 22 09:26).
- Neither modification was reverted (zero-risk constraint: no production edits); both are documented here for the operator.

## S8 — Closure (2026-12-23 06:3x)

- Kev server stopped: killed server pid 86042 (`python -m kev.serve --run jaredpalmer/kev-0.8b --port 8008`) and wrapper pid 86037; verified `ps` shows all pids gone and `lsof -iTCP:8008` reports the port free.
- Scratch retained: `/tmp/kev-eval` kept pending the operator's final Keep/Migrate decision (24 artifacts: harness, logs, `results.json`, baseline snapshots, checker logs, clone, this report's source). **Rollback = kill server + `rm -rf /tmp/kev-eval`** (server already stopped, so rollback is just the `rm -rf`).
- Laya sidecar untouched and still provisioned at `~/.nehanda/.laya-ready`. No repo production file was modified by this evaluation.
- Final `git status --porcelain` after S8 = S0 snapshot + the 3 allowed new files (2 `.issues/` + this `docs/kev-0-8b-ab-results.md`) + the 2 documented external modifications.

## Known guide bug (noted, NOT fixed without decision)

Guide Step 4 names the v1 DB (`ona-session.db`); v2 events actually live in `ona-v2-session.db` (S5 used the correct DB). Left unfixed per zero-risk constraints.

## Artifacts index (all in `/tmp/kev-eval` unless noted)

| Artifact | Purpose |
| :--- | :--- |
| `ab-compare_behavioral.mjs`, `kev-override.mjs`, `preflight.mjs` | TDD harness (guide Step 2 adapter verbatim) + health preflight |
| `red-run.log`, `red-run.log.asrun`, `red-run2.log`, `results.red.json` | Genuine RED (BS-1) evidence — kev down |
| `green-run.log`, `results.json` (copy `results.green1.json`) | Canonical GREEN run (36 rows) |
| `kev-serve.log`, `uv-sync.log` | kev.serve startup + uv env setup |
| `js-checker.log`, `shell-checker.log`, `python-checker.log` | S7 safety checker outputs |
| `test-rerun.log` (baseline: `/tmp/kev-baseline-test.log`) | S7 npm test comparison |
| `gitstatus.before.txt`, `gitstatus.after.txt`, `head.before.txt` | S0 snapshot + S7/BS-5 purity evidence |
| `kev-ab-results.md` | S6 decision table (source of this report) |
| `kev/` | `jaredpalmer/kev` shallow clone (3062 files) |