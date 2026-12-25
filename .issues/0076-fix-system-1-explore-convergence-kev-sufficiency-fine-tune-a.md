# Issue #0076: fix: System-1 explore convergence — KEV sufficiency fine-tune and gate defects E/F (#66)
Status: open
GitHub: https://github.com/AsobaCloud/nehanda-cli/issues/76
Created: 2026-12-25T07:55:05Z

Umbrella issue for the **System-1 explore→diagnose convergence fix** on #66: fit the sufficiency judge to nehanda's own workload (KEV fine-tune) and fix the two production defects that block the immutable e2e even when the gate passes.

Child of #66. Related: #74 (KEV vs Laya A/B — verdict: Conditional Migrate, archived 2026-12-23), #75 (System-1 engine seam, merged). Session transcripts: `.issues/layasufficiency.md`, `/Users/shingi/Downloads/testing1.rtf`; work tracker: `.issues/laya-tracker.md`.

## Observed Behavior

The #66 invariant e2e `tests/unit/issue66-e2e-duration-feature_behavioral.mjs` fails: exploration either never converges to diagnose, or (when the gate passes) the run never reaches implement.

1. **Laya (default System-1) confidence is untrustworthy.** The 2026-12-24 calibration experiment fit temperature **T = 3.4** — the fit flattens all probabilities toward 0.5; post-calibration, **zero** probe states pass the gate, including ones that passed before. Complete-evidence state scores 0.40 vs 0.31 incomplete (Δ≈0.1 against θ_SUFF = 0.6, `lib/jev_read.mjs:11`); evidence enrichment C1→C5 moves 0.42→0.44; the grounding head is inverted (faithful answer 0.65 vs fabricated 0.36). #74 A/B: judgment quality Laya 1/4 vs kev 3/4.
2. **KEV-0.8B zero-shot is borderline at the gate on the real loop.** e2e run 1 (876 s) passed sufficiency at round 6 — 0.524→0.530→0.556→0.532→0.533→**0.638** (θ = 0.6/0.45/0.45) — first explore-gate pass in #66 history; run 2 (524 s) stalled: 0.5644/0.4678/0.4709/0.4525/0.4504 → `ExploreBlocked`. The model card documents OOD coverage 0.145 at ≤5% error and mandates domain-labelled calibration before setting thresholds (kev `docs/model-cards/kev-0.8b.md:288,282`).
3. **Defect E (production):** `startRun` never chains the workflow past diagnosis — `startRun` = `beginTask` + `runDiagnosis` only (`v2/lib/controller.mjs:974–978`); `continueWorkflow` (`:991`) is reachable only via `resumeRun` (`:979`). Reproduced live 2026-12-25: capture run 4 passed the gate (sufficient 0.6055 at round 44) yet failed with `expected …/lib/duration_format.mjs to be created inside worktree` — the run ended at diagnosis.
4. **Defect F (production):** `relativize` is dead on macOS — `projectRoot` is `/var/folders/…`-form while every tool records `/private/var/folders/…` paths, so the root comparison in `relativize`/`relativizePath` (`v2/lib/controller.mjs:25,129`) matches nothing. No path stripping: each evidence line carries ~70 chars of absolute-path noise, and round 3 of run 2 crossed the 20,000-char `JUDGE_STATE_BUDGET` (`v2/lib/controller.mjs:209`) with the drop-oldest trimmer boundary landing just before a 12,198-char `docs/MAP.md` re-read — packed state collapsed ~19.4k→8.8k (8,800 logged). Confirmed visible in the 2026-12-25 captured real states (evidence lines still carry full `/private/var/folders/…` prefixes).

## Expected Behavior

- The configured System-1 judge (KEV fine-tuned on nehanda's sufficiency workload) emits calibrated probabilities that separate sufficient from insufficient evidence: sufficient states pass `sufficient ≥ 0.6 && missing_required < 0.45 && contradiction < 0.45` (`v2/lib/controller.mjs:350`; `lib/jev_read.mjs:11–12`), insufficient states do not — across repeated e2e runs, not trajectory-luck.
- `startRun` drives a run through the full phased SDLC past diagnosis when the gate passes (mirroring `resumeRun`).
- `relativize` strips `projectRoot` on all platforms (realpath-normalized), so packed judge states carry relative paths and repack reconciliation is byte-exact (logged == recomputed).
- The immutable e2e is green: `LAYA_TIMEOUT_MS=15000 NEHANDA_BASE_URL=… node --test --test-concurrency=1 tests/unit/issue66-e2e-duration-feature_behavioral.mjs` → exit 0, `pass 1 / fail 0`; `tests/` byte-identical; all three safety checkers pass (AGENTS.md). No fallbacks or silent catches introduced anywhere in the judge path.

## Evidenced Diagnosis

Root cause is a **judge/workload mismatch plus two independent gate-blocking production defects**:

- **Laya:** T = 3.4 means its confidence carries no information (calibration experiment; transcript `.issues/layasufficiency.md`, 2026-12-24). Prompt/threshold levers measured +0.005–0.09 against a 0.1–0.2 gap, sometimes backwards. Verdict: *right gate, wrong judge.*
- **KEV is designed to be tuned on exactly this:** "a short fine-tune usually helps more than any prompt change. It also fits the temperature to your data" (kev `README.md:171`); ~1,000 labelled records is the documented measurable-gain bar — 400 is inside noise (`README.md:173`); the fine-tune binds the exact question strings (kev `skills/kev-finetune/SKILL.md`, Phase 0.2).
- **Defect E:** structural — `startRun` ends at diagnosis (`v2/lib/controller.mjs:974–978`); `continueWorkflow` unreachable from it. Unreachable in practice until the 2026-12-25 captures, when a run finally escaped explore and died exactly here.
- **Defect F:** proven by byte-exact repack reconciliation (`/tmp/kev-eval/repack.mjs`, scratch): replicating the real runtime root form reproduces all five run-2 `stateChars` exactly (15,066 / 18,516 / 8,800 / 13,064 / 13,064); evidence accumulation itself is sound (12→23→29→34→37 observations, `roundSeeds = evidence`), so the shrink is the trimmer cliff amplified by the `/private` miss.

**Round 1 fine-tune loop (complete, 2026-12-25):** 600 LLM records (qwen3.8-27b via nehanda vLLM; labels ~300/300 per question; split 420/90/90) → warm-start training on GPU 1 (`--base Qwen/Qwen3.5-0.8B-Base --init_from jaredpalmer/kev-0.8b --max_state 8192 --weights_dtype bf16 --checkpointing 1 --pass_tokens_max 24576`; 53 steps, ~5 min; checkpoint `~/kev/runs/suff-0.8b`). Dev (85 states × 4 questions), baseline → tuned:

| question | acc | brier |
|---|---|---|
| sufficient (the gate) | 0.682 → **0.753** (+7.1pt) | 0.446 → 0.474 |
| missing_required | 0.624 → 0.671 | 0.453 → 0.487 |
| further_utility | 0.553 → 0.612 | 0.515 → 0.481 |
| contradiction | 0.541 → 0.471 (regressed) | 0.610 → 0.498 |
| overall | 0.600 → 0.626 | 0.506 → 0.485 |

**Calibration finding (big one):** `kev.calibrate` on the calibration split fits **T = 0.25, unanimous across all 5 folds** — the tuned model is systematically *underconfident*: exactly the run-2 failure signature (sufficient pinned 0.45–0.56 vs θ = 0.6). Caveats: n=85 (±~10pt CI), contradiction regressed, 1 epoch on 420 records is a light touch, dev is LLM-generated (no real-state anchoring). This is why the operator stopped hill-climbing and required a definitive corpus/training spec (AGENTS.md) before the final run.

**Endpoint saga (capture runs 1–6, 2026-12-25):** all failed with HTTP 524 (Cloudflare origin timeout). Two causes found: (a) the endpoint kills non-streamed responses >~100 s (same quirk patched into `generate_data.py` → SSE streaming); (b) `~/.config/nehanda/agents.json` default agent pointed at `qwen3.8-27b-uncensored`, which hangs (524 at ~125 s on a one-token prompt) while `qwen3.8-27b` answers in <1 s (TTFB probe). Fixed: agents.json → `qwen3.8-27b` (backup `/tmp/kev-ft/agents.json.bak`), plus two **TEMP (#66 capture)** patches in `v2/lib/providers/openai.mjs`: `stream: true` (accumulated to a single completion) and `524` added to `RETRYABLE_STATUS`. Disposition (keep vs revert) is a pending operator decision — see below.

**Real-state capture (runs 7–10, 2026-12-25):** with the endpoint fixed, four full explorations completed (30 / 70 / 36 / 150 exchanges). Extracted via `ISSUE66_RETAIN_WS=1` + `/tmp/kev-ft/extract-real.mjs`: **18 unique real states** (`/tmp/kev-ft/real-states-run1..4.json`), lengths 7,502–19,577 chars. Run 4 is the gold: genuine gate-pass trajectory (Laya sufficient 0.276 → **0.6055** r44 → 0.4648 → 0.5219 → 0.4232 → **0.6201** r150) that failed only on Defect E. These anchor the real-only holdout (data-format.md:50: "keep a separate real-only development file for the final check").

## Approved Definitive Plan (operator "approve", 2026-12-25)

**Corpus requirement (doc-grounded, computed):**

| component | count | grounding |
|---|---|---|
| LLM-generated records (qwen3.8-27b) | **1,200** | `plan_size.py` at measured baseline 0.68: +5pt at 80% power needs ≥787; 1,000–3,000 is the documented production band with `--epochs 2` (data-format.md:58; SKILL.md:76: 400 = +0.6±6pt noise, 1,050 = +5.9 [+2.3,+9.7]) |
| Programmatically minted long-state records | **200** | dev median state 670 chars vs production 8,800–19,780; minted via real Read/Grep/Glob formats (`lib/tools.mjs:393/518/618`) packed by the actual `_packJudgeState` (`v2/lib/controller.mjs:116`), deterministic labels by construction |
| Real replayed states (holdout only, NOT in the training merge) | **~20** | data-format.md:50 real-only dev file for the final check |
| Calibration slice | **≥118 records** | plan_size.py; data-format.md:60 floor is 40, power calc demands 118 |

**One final training run** (Round 1 already validated the pipeline; no more loops):

```
kev.train --data train.jsonl --base Qwen/Qwen3.5-0.8B-Base --init_from jaredpalmer/kev-0.8b \
  --epochs 2 --max_state 8192 --dtype bf16 --weights_dtype bf16 --checkpointing 1 \
  --length_sort 1 --pass_tokens_max 24576 --device cuda   # GPU 1, ~15 min
```

Temperature written into the checkpoint from `calibration.jsonl` (SKILL.md:94–96), never fitted on development; forgetting check: public-record regression ≤2pt (SKILL.md:113).

**Behavioral acceptance (Given/When/Then):**
1. Given the real-only development file, when the calibrated tuned checkpoint scores it, then `sufficient` accuracy ≥ baseline+5pt with paired-bootstrap CI excluding 0.
2. Given a genuinely complete real state (run-4 round-44 equivalent), when served via `kev.serve`, then `sufficient` ≥ 0.6 and `missing_required`, `contradiction` < 0.45 (gate at `v2/lib/controller.mjs:350`).
3. Given a barely-started real state, then `sufficient` < 0.6 — no gate-opening false positive.
4. Given the immutable e2e with the tuned server, then the sufficiency gate passes within 6 rounds (test still RED overall until Defect E fixed).
5. Given the kev public suite, then regression ≤ 2 points (no forgetting).

## In-flight State (2026-12-25 ~06:00 -0600)

- **LLM generation: COMPLETE** — `/tmp/kev-ft/data/llm-gen.jsonl` = 1,200/1,200; labels missing_required 601/599, contradiction 602/598 (`gen4.log`).
- **Mint: COMPLETE** — `/tmp/kev-ft/data/minted.jsonl` = 212 records, state len min/med/max 5,491 / 14,878 / 19,990.
- **Real holdout: 18 unique states** captured (target ~20) — `/tmp/kev-ft/real-states-run1..4.json`.
- **Final training: RUNNING** (launched 2026-12-25 ~05:55 -0600) — `~/kev/.venv/bin/python -m kev.train` on GPU 1 (CUDA_VISIBLE_DEVICES=1), 988 records, `--epochs 2` → 124 steps, warm-start `jaredpalmer/kev-0.8b` (372 LoRA tensors + pointer head), out `~/kev/runs/suff-final-0.8b`, log `~/kev-ft/final/train.log`. Largest pass 22,692/24,576 padded tokens (fits). Expect ~30–60 min (reference attention kernels — `causal_conv1d`/`flash-linear-attention` not installed).
- **Round 1 artifacts:** box `~/kev/runs/suff-0.8b`, bench `~/kev-ft/bench-*` (nehanda-train-v2).
- **Working tree (uncommitted, on top of HEAD 5438e8ba):** the #66 body — 7 files, +335/−46: `v2/lib/controller.mjs` (negative-evidence retention, `JUDGE_STATE_BUDGET` single-window packing, fail-loud `LayaUnavailableError`), `v2/lib/loop.mjs` (stagnation novelty-key with `/private` normalization, maxIterations 40), `v2/lib/context.mjs` (eviction notices), `lib/store.mjs` + both `schema.sql` (records table, schema v5), `v2/lib/providers/openai.mjs` (retry/backoff, streaming, **TEMP** 524). **Defect E and Defect F are NOT yet implemented** (`startRun` at `:974` and `relativize` at `:129` unchanged).
- Local `kev.serve` :8008 down — restart before evaluation.

**Remaining mechanical steps (handoff-ready; no further design decisions):**
1. ~~Merge `llm-gen.jsonl` + `minted.jsonl` (1,412 records) → `split_data.py` 70/15/15 (cal ≈ 211 ≥ 118 ✓); real states stay OUT (holdout-only dev file).~~ **DONE** — 988/212/212 (0 invalid, 0 dups, 0 conflicts).
2. ~~`scp` train/cal/dev to nehanda-train-v2 → run the ONE final train above (reuse the Round-1 launch, `--epochs 2`, `--data` changed).~~ **DONE** — RUNNING on GPU 1 (see bullet above).
3. `kev.calibrate` on `calibration.jsonl` → write T into checkpoint; bench tuned + baseline (same-calibration-fitted) on `development.jsonl` and the real-only dev file.
4. Run the 5 acceptance checks above; then Defects E+F (specs ready, awaiting approval) and commits (awaiting approval + scope decision).

## Acceptance Criteria

- [ ] AC-1 (corpus) — 1,200 LLM records (balanced per-question labels) + 200 minted long-state records (real tool formats via `lib/tools.mjs:393/518/618`, packed by real `_packJudgeState`, deterministic labels) + ~20 real replayed states held out separately as the real-only dev file; 70/15/15 split with calibration ≥118. **Status: COMPLETE — merged 1,412 → split train 988 / calibration 212 (≥118 ✓) / development 212 (0 invalid, 0 exact-dup drops, 0 label conflicts), on disk and on the box; 18 real states (target ~20) held out as the real-only dev file.**
- [ ] AC-2 (training) — the single final run on nehanda-train-v2 GPU 1 per the approved command (`--epochs 2`, warm-start `jaredpalmer/kev-0.8b` on `Qwen/Qwen3.5-0.8B-Base`); `result.json` baseline-vs-tuned produced.
- [ ] AC-3 (calibration) — T fitted on `calibration.jsonl` only (never dev, SKILL.md gotcha), written into the checkpoint; baseline also temperature-fitted on the same slice for a fair comparison.
- [ ] AC-4 (behavioral) — the five Given/When/Then acceptance checks above pass (real-only +5pt CI, complete real state clears the gate, barely-started stays <0.6, e2e gate within 6 rounds, forgetting ≤2pt).
- [ ] AC-5 (defect E) — `startRun` chains `continueWorkflow` after a completed diagnosis (mirrors `resumeRun`, `v2/lib/controller.mjs:979–991`); behavioral Given/When/Then test proves a gate-passing run reaches implement; no fallback or silent catch introduced.
- [ ] AC-6 (defect F) — `projectRoot` realpath-normalized (or `/private`-alias-stripped) so `relativize` fires on macOS; packed states carry relative paths; repack reconciliation logged == recomputed; gate thresholds unchanged.
- [ ] AC-7 (integration) — tuned checkpoint served via `kev.serve` :8008; `/config system1 kev-0.8b`; immutable e2e green (exit 0, `pass 1 / fail 0`); `tests/` byte-identical; all three safety checkers pass; judge degradation still fails loud (no heuristic answers on the production path).
- [ ] AC-8 (record) — commits reference this issue and #66; provenance documented (base, data counts, fitted T, eval numbers); operator decisions recorded: engine-default scoping (settings default flip vs docs-only) and disposition of the TEMP streaming/524-retry patches in `v2/lib/providers/openai.mjs`.

## Pending Operator Decisions

1. **TEMP patches in `v2/lib/providers/openai.mjs`** (`stream: true` + `524` in `RETRYABLE_STATUS`, both marked `TEMP (#66 capture)`): keep as part of #76's robustness work (the endpoint demonstrably cannot serve non-streamed >~100 s responses and 524s transiently), or revert before the final e2e gate run.
2. **Defect E fix** — spec ready (`startRun` → `continueWorkflow` mirroring `resumeRun`); approved to propose, not yet to implement.
3. **Defect F fix** — spec ready (realpath-normalize `projectRoot`); approved to propose, not yet to implement.
4. **Commit scoping** — the #66 body (7 uncommitted files) plus this issue's work as separate referenced commits; and whether the settings default engine flips `laya` → `kev-0.8b` (`lib/settings.mjs:19–24`) or the flip stays docs-only.