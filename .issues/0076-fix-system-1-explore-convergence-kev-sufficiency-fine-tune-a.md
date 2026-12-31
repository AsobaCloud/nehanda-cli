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
3. **Defect E (production):** `startRun` never chains the workflow past diagnosis — `startRun` = `beginTask` + `runDiagnosis` only (`v2/lib/controller.mjs:974–978`); `continueWorkflow` (`:991`) is reachable only via `resumeRun` (`:979`). Reproduced live 2026-12-25: capture run 4's gate passed only at round 150 (sufficient 0.6201, ok:true — at round 44 sufficient was 0.6055 but missing_required 0.5308 ≥ 0.45, so the gate failed there) and the run still failed with `expected …/lib/duration_format.mjs to be created inside worktree` — it ended at diagnosis.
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

**Real-state capture (runs 7–10, 2026-12-25):** with the endpoint fixed, four full explorations completed (30 / 70 / 36 / 150 exchanges). Extracted via `ISSUE66_RETAIN_WS=1` + `/tmp/kev-ft/extract-real.mjs`: **18 unique real states** (`/tmp/kev-ft/real-states-run1..4.json`), lengths 7,502–19,577 chars. Run 4 is the gold: its only true gate pass was at **round 150** (sufficient 0.6201, ok:true); at round 44 sufficient reached 0.6055 but missing_required 0.5308 ≥ 0.45, so the gate failed there — full trajectory 0.276 → 0.6055 (r44, gate FAIL) → 0.4648 → 0.5219 → 0.4232 → 0.6201 (r150, gate PASS). The run then failed only on Defect E. These anchor the real-only holdout (data-format.md:50: "keep a separate real-only development file for the final check").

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
2. Given a genuinely complete real state (run-4 round 150 — the state at which the gate actually passed), when served via `kev.serve`, then `sufficient` ≥ 0.6 and `missing_required`, `contradiction` < 0.45 (gate at `v2/lib/controller.mjs:350`).
3. Given a barely-started real state, then `sufficient` < 0.6 — no gate-opening false positive.
4. Given the immutable e2e with the tuned server, then the sufficiency gate passes within 6 rounds (test still RED overall until Defect E fixed).
5. Given the kev public suite, then regression ≤ 2 points (no forgetting).

## In-flight State (2026-12-25 ~10:45 -0600)

- **LLM generation: COMPLETE** — `/tmp/kev-ft/data/llm-gen.jsonl` = 1,200/1,200; labels missing_required 601/599, contradiction 602/598 (`gen4.log`).
- **Mint: COMPLETE** — `/tmp/kev-ft/data/minted.jsonl` = 212 records, state len min/med/max 5,491 / 14,878 / 19,990.
- **Real holdout: 18 unique states** captured (target ~20) — `/tmp/kev-ft/real-states-run1..4.json`.
- **Final training: COMPLETE** — `~/kev/runs/suff-final-0.8b` (box, GPU 1, A100 80GB, CUDA_VISIBLE_DEVICES=1): 248 optimizer steps (124/epoch × `--epochs 2`, 1,976 record passes), wall 3,016.87 s (~50 min), bf16, peak device ~10.0 GB, LoRA rank 16, lr 2e-4 (head lr 0), grad-accum 8, length-sorted; warm-start `jaredpalmer/kev-0.8b` on `Qwen/Qwen3.5-0.8B-Base`, `--max_state 8192 --pass_tokens_max 24576`. Checkpoint: adapter_model.safetensors 43.3 MB + head.pt + tokenizer + `training_metrics.json`.
- **Calibration: COMPLETE (AC-3)** — `scripts/calibrate_checkpoint.py` fitted one temperature on scored `calibration.jsonl` rows and wrote it into `head.pt` `meta.temperature`, so every loader (LocalPredictor, serve) serves calibrated by default. Tuned: **T = 1.6625** (696 questions / 174 (source,group) groups; 5-fold group-disjoint OOF: raw ECE 0.0735 → **0.0196 [0.0161, 0.0731]**; 121-point log grid 0.25–4; fold T's 1.35–1.87; `in_distribution` allowed, both conflicts recorded in checkpoint). Baseline: **T = 4.0** on the **same** 696-question slice (OOF ECE 0.0755) for a fair comparison. T is monotone in the argmax — calibration shifts probabilities, never decisions. Pre-calibration backup: box `~/kev-ft/suff-final-0.8b-pre-calibration/`. Raw (pre-calibration) scores on the calibration slice: tuned acc 0.7026 vs baseline 0.5273.
- **Serve: VERIFIED** — box `kev.serve --run runs/suff-final-0.8b --host 127.0.0.1 --port 8008 --device cuda` (GPU 1): ready ~12 s; model card `Kev pointer head on Qwen/Qwen3.5-0.8B-Base … temperature 1.66`, max_state_tokens 65536, bfloat16, prefix cache 4. Real states go through the server by construction: the local predictor's `CONTEXT` is 384 tokens (`kev/model.py`) and `--data` sets `skip_overlong`, while `RemotePredictor` has no client-side context (server cap 65536 → 422/`ContextOverflow` beyond). All 18 real states (7.5k–19.6k chars) scored **0 rejected** via `--remote` (tuned latency median 412.8 ms / p95 491.0 ms).
- **Real-only dev file: COMPLETE + VERIFIED** — `/tmp/kev-ft/data/final/real-dev.jsonl`: 18 records (`real-issue66/S01..S18`), single noul `sufficient` question (development.jsonl template), **operator hand labels** from `labeling/labels-shingi.json` (12 yes / 6 no, including the S11/S12 operator overrides vs the AI worksheet — see `labeling/ai-labels-rationale.md`); per-record file labels verified 18/18 against the operator labels; sha256 identical on Mac and box (`e3aa6faf…`). Manifest: `real-dev-manifest.json` (AI agreement 16/18; disagreements = [S11, S12]). Split disjointness: train/cal/dev pairwise overlap 0 and real-dev overlap with all three 0 (state sha256).
- **Round 1 artifacts:** box `~/kev/runs/suff-0.8b`, bench `~/kev-ft/bench-*` (nehanda-train-v2).
- **Working tree (uncommitted, on top of HEAD 5438e8ba):** the #66 body — 7 files, +335/−46: `v2/lib/controller.mjs` (negative-evidence retention, `JUDGE_STATE_BUDGET` single-window packing, fail-loud `LayaUnavailableError`), `v2/lib/loop.mjs` (stagnation novelty-key with `/private` normalization, maxIterations 40), `v2/lib/context.mjs` (eviction notices), `lib/store.mjs` + both `schema.sql` (records table, schema v5), `v2/lib/providers/openai.mjs` (retry/backoff, streaming, **TEMP** 524). **Defect E and Defect F are NOT yet implemented** (`startRun` at `:974` and `relativize` at `:129` unchanged).
- Box servers stopped after evaluation; port 8008 free (relaunch: `cd ~/kev && CUDA_VISIBLE_DEVICES=1 nohup .venv/bin/python -m kev.serve --run runs/suff-final-0.8b --host 127.0.0.1 --port 8008 --device cuda &`).

**Remaining mechanical steps:**
1. ~~Merge `llm-gen.jsonl` + `minted.jsonl` (1,412 records) → `split_data.py` 70/15/15 (cal ≈ 211 ≥ 118 ✓); real states stay OUT (holdout-only dev file).~~ **DONE** — 988/212/212 (0 invalid, 0 dups, 0 conflicts).
2. ~~`scp` train/cal/dev to nehanda-train-v2 → run the ONE final train above.~~ **DONE** — COMPLETE (248 steps, ~50 min; see Final training bullet).
3. ~~`kev.calibrate` on `calibration.jsonl` → write T into checkpoint; bench tuned + baseline (same-calibration-fitted) on `development.jsonl` and the real-only dev file.~~ **DONE** — T = 1.6625 / 4.0 written into both checkpoints; dev212 tuned acc 0.7313 vs baseline 0.5302 (+20.1pt; 174/212 records, 38 overlong rejected on both); real-only dev file scored (see AC-4 Results).
4. ~~Run the 5 acceptance checks above.~~ **DONE (measured)** — see AC-4 Results: 2 PASS / 2 FAIL / 1 BLOCKED. Then Defects E+F (specs ready, awaiting approval) and commits (awaiting approval + scope decision).

## AC-4 Results (2026-12-25, measured)

Pre-registered checks, calibrated tuned checkpoint (`runs/suff-final-0.8b`, T = 1.6625) vs calibrated baseline (`runs/suff-baseline-0.8b`, T = 4.0 on the same 696-question slice):

| # | check | result | measured |
|---|---|---|---|
| 1 | real-only dev ≥ baseline +5pt **and** paired-bootstrap CI excludes 0 | **FAIL** | point +5.56pt (13/18 vs 12/18) ✓ margin; 95% CI **[−16.7, +27.8] includes 0** ✗ (20k resamples, seed 20261225) — pre-registered criteria require both |
| 2 | genuinely complete real state clears the gate (run-4 r150, 18,547 chars, served via `kev.serve`) | **PASS** | sufficient 0.9668 ≥ 0.6; missing_required 0.1616 < 0.45; contradiction 0.0005 < 0.45 |
| 3 | barely-started real state stays < 0.6 (run-4 r23, 9,419 chars, 8 tool calls) | **FAIL** | sufficient **0.9991** (missing 0.0029, contradiction 0.0015) — confident gate-opening false positive |
| 4 | immutable e2e gate passes within 6 rounds | **BLOCKED** | needs the settings default engine flip (decision 4) + Defect E fix (decision 2); neither approved yet — not started |
| 5 | public-suite forgetting ≤ 2pt | **PASS** | decision-v7 development: 1,204 records / 1,468 questions / 0 rejected — tuned acc 0.8188 vs baseline 0.8267 (**−0.79pt**); ECE 0.0475 vs 0.1075 (calibration ~4.5× better) |

Supplementary dev212 (synthetic `development.jsonl`, 174/212 records — 38 overlong rejected on both at the 384-token local context cap): tuned acc **0.7313** vs baseline 0.5302 (+20.1pt), ECE 0.0534 vs 0.0699, selective@0.5 acc 0.905 vs 0.586, median latency 73.3 ms vs 86.4 ms.

**Key finding — failure-mode flip; overconfidence on real states.** The fine-tune moved the judge from Laya's too-conservative mode (gate held until r150) to a too-permissive one on out-of-distribution real states: the tuned model calls **17 of 18** real states sufficient (mean P 0.9725; real-dev ECE 0.2615) and misses **5 of the 6** genuinely-insufficient states, all with P ≥ 0.93 (only S01 called insufficient, 0.1008). Temperature cannot fix this — T is monotone in the argmax, so these are genuine decision-boundary errors on real states, not miscalibration. This is exactly what pre-registered check 3 exists to catch, and it is reported fail-loud, not smoothed over. Baseline strength caveat: at T = 4.0 the baseline is degenerate on real states (all probabilities 0.48–0.58; its 12/18 ties a predict-all-yes strategy), so the check-1 margin is against a weak baseline.

**Recommendation:** do **not** flip the engine default to this checkpoint (check 3 fails). Operator options: (a) retrain with real states in the training mix (they are currently holdout-only), (b) expand and re-label the real holdout (18 states) and re-run the checks, (c) revisit the pre-registered acceptance bar. See Pending Operator Decisions 6.

## Acceptance Criteria

- [x] AC-1 (corpus) — 1,200 LLM records (balanced per-question labels) + 200 minted long-state records (real tool formats via `lib/tools.mjs:393/518/618`, packed by real `_packJudgeState`, deterministic labels) + ~20 real replayed states held out separately as the real-only dev file; 70/15/15 split with calibration ≥118. **Status: COMPLETE — merged 1,412 → split train 988 / calibration 212 (≥118 ✓) / development 212 (0 invalid, 0 exact-dup drops, 0 label conflicts), on disk and on the box; 18 real states (target ~20) held out as the real-only dev file.**
- [x] AC-2 (training) — the single final run on nehanda-train-v2 GPU 1 per the approved command (`--epochs 2`, warm-start `jaredpalmer/kev-0.8b` on `Qwen/Qwen3.5-0.8B-Base`). **Status: COMPLETE — 248 optimizer steps / 3,016.87 s / 1,976 record passes, bf16, checkpoint `~/kev/runs/suff-final-0.8b`, metrics in `training_metrics.json`.**
- [x] AC-3 (calibration) — T fitted on `calibration.jsonl` only (never dev, SKILL.md gotcha), written into the checkpoint; baseline also temperature-fitted on the same slice for a fair comparison. **Status: COMPLETE — T = 1.6625 (tuned) and T = 4.0 (baseline) fitted on the same 696-question slice only, written into both `head.pt` `meta.temperature`; 5-fold group-disjoint OOF (ECE 0.0735→0.0196) recorded in the checkpoint.**
- [ ] AC-4 (behavioral) — the five Given/When/Then acceptance checks pass. **Status: NOT MET this round — 2/5 PASS (checks 2, 5); check 1 FAIL (paired-bootstrap CI includes 0), check 3 FAIL (barely-started state → sufficient 0.9991), check 4 BLOCKED (awaiting decisions 2 and 4). Details: AC-4 Results above.**
- [ ] AC-5 (defect E) — `startRun` chains `continueWorkflow` after a completed diagnosis (mirrors `resumeRun`, `v2/lib/controller.mjs:979–991`); behavioral Given/When/Then test proves a gate-passing run reaches implement; no fallback or silent catch introduced.
- [ ] AC-6 (defect F) — `projectRoot` realpath-normalized (or `/private`-alias-stripped) so `relativize` fires on macOS; packed states carry relative paths; repack reconciliation logged == recomputed; gate thresholds unchanged.
- [ ] AC-7 (integration) — tuned checkpoint served via `kev.serve` :8008; `/config system1 kev-0.8b`; immutable e2e green (exit 0, `pass 1 / fail 0`); `tests/` byte-identical; all three safety checkers pass; judge degradation still fails loud (no heuristic answers on the production path).
- [ ] AC-8 (record) — commits reference this issue and #66; provenance documented (base, data counts, fitted T, eval numbers); operator decisions recorded: engine-default scoping (settings default flip vs docs-only) and disposition of the TEMP streaming/524-retry patches in `v2/lib/providers/openai.mjs`.

## Pending Operator Decisions

1. **TEMP patches in `v2/lib/providers/openai.mjs`** (`stream: true` + `524` in `RETRYABLE_STATUS`, both marked `TEMP (#66 capture)`): keep as part of #76's robustness work (the endpoint demonstrably cannot serve non-streamed >~100 s responses and 524s transiently), or revert before the final e2e gate run.
2. **Defect E fix** — spec ready (`startRun` → `continueWorkflow` mirroring `resumeRun`); approved to propose, not yet to implement.
3. **Defect F fix** — spec ready (realpath-normalize `projectRoot`); approved to propose, not yet to implement.
4. **Commit scoping** — the #66 body (7 uncommitted files) plus this issue's work as separate referenced commits; and whether the settings default engine flips `laya` → `kev-0.8b` (`lib/settings.mjs:19–24`) or the flip stays docs-only.
5. **Commit authorization** — no commit is authorized; the #66 body and this issue's artifacts await scoping (item 4) before any commit is made.
6. **AC-4 disposition** — the tuned checkpoint fails pre-registered check 3 (barely-started real state → sufficient 0.9991). Options: (a) retrain with real states in the training mix (currently holdout-only), (b) expand/re-label the real holdout (18 states) and re-run the checks, (c) revisit the pre-registered acceptance bar. Operator's call; the engine-default flip (item 4) should wait on this.

## Decision B — Phase-2 shape-diverse corpus (spec rev r2 — CONFIRMED 2026-12-26)

Closes the AC-4 exposure: the contract is stated over real exploration states never in training, with NO shape restriction, but Phase-1's 412 records are a single task shape. Decision B builds the shape-diverse corpus BEFORE any A100 retrain.

**Operator decision record**
- 2026-12-26 — go B: "The corpus needs to be constructed properly before we spin the a100 back up." (A100 delta retrain remains a separate, explicitly-gated step.)
- 2026-12-26 10:30 (rev r1, leverage) — audit of existing 1,412 records: 173 long (≥8k) — 171 of them the legacy 212-mint — already frozen in train988/dev212/cal212 covering 4 shapes with both labels; S-CLI/S-TOOL/S-DOCS had 0 long. Mint shrunk 160 → **96 (32 × S-CLI/S-TOOL/S-DOCS)**; S-BUG/S-TEST capture-only. New box-side gate **G0**: verify the 128 train988 legacy-long states are in the warm-start weights (evidence: train988 median 681 ≈ diagnosis "train median 680"); fallback = +128 to the delta mix (→ 636), never re-mint.
- 2026-12-26 12:33 (rev r2, public task text) — "yes rev r2 with public task text": the five task texts are PUBLIC (un-hinted user request: goal + deliverables + acceptance surface, no file/line/constant hints) so the solver must find targets by exploration and captured states are genuine real exploration states; per-shape "Grounding" lines are internal annotations only (never in task text, packed states, or sheets).
- 2026-12-26 16:56 (test scope) — no unit tests around data collection: the five live capture runs ARE the validation (operator-visible). Code contracts verified by (a) one behavioral test of the shape audit predicate (fail-loud label integrity) and (b) one-shot verification steps with evidence in manifests/logs: mint re-run byte-identity, F01–F08/S01 extraction regression, sheet-blindness scan, freeze disjointness.

**Scope** (all /tmp/kev-ft, zero repo changes, under this issue)
- Five workflow shapes (S-BUG, S-CLI, S-TOOL, S-DOCS, S-TEST), each with required facts K1–K4 (per-shape analogue of C1–C4); minted states labeled by the K-conjunction under a fail-loud audit; real states operator-labeled, never by the rule.
- **TRAIN = 508** = 412 (Phase 1, frozen) + 96 shape-minted. **VERIFY** = locked6 + F01–F08 + SH-\* (all new real capture states, hash-registered). ALL new real states → VERIFY, none to TRAIN. dev212 + calibration-212 untouched (frozen from merged 1,412).

**Acceptance (AC-9)**
- [ ] AC-9a (mint) — 96 records: 32/shape (16 LC-yes + 16 LS-no), label == K-conjunction for every record, packed in [8,000, 19,900], 0 trimmer lines, 0 exact-state dedupe collisions vs 412+1412+18+8, train.jsonl = 508 rows, re-run byte-identical (sha256 in manifest); manifest also sha-registers the 128 train988 legacy-long states (G0).
- [ ] AC-9b (capture) — five live runs (one per shape; git worktree detached at 44ce98cf; repo untouched; DB copied to /tmp before worktree removal; <3-round retry rule); extraction reproduces F01–F08 and S01 byte-identical BEFORE touching any new DB.
- [ ] AC-9c (labeling) — BLIND sheets (no judge scores/probabilities), full evidence history primary; operator labels every SH-\* round (yes/no/unsure); per-shape polarity table reported before freeze.
- [ ] AC-9d (freeze) — 0 exact-state overlap TRAIN vs {VERIFY, locked6, dev212, calibration, merged}; every SH-\* state hash-registered; locked6 whole-file sha e3aa6faf… unchanged.

**STOP gate:** after AC-9d freeze, STOP. The A100 delta retrain (Gate G0 runs as part of it) is a separate, explicit operator go.

Spec: /tmp/kev-ft/shape-corpus-spec.md (rev r2, CONFIRMED). Artifacts: /tmp/kev-ft/data/phase2/{shapes-mint/{S-CLI,S-TOOL,S-DOCS}.jsonl, train.jsonl, capture/{shape}/, verify-shapes.jsonl, manifest.json} + /tmp/kev-ft/labeling/{SH-INDEX.md, SH-*.md, labels-shapes.json}.

## Phase-2 Completion + A100 Delta Retrain (2026-12-27)

**AC-9a through AC-9d: COMPLETE**
- AC-9a (mint): 96 records (32/shape × S-CLI/S-TOOL/S-DOCS), all labeled by K-conjunction under fail-loud audit, packed in [8,000, 19,900], 0 trimmer lines, 0 dedupe collisions, train.jsonl = 508 rows, re-run byte-identical (sha256 in manifest). Gate G0 verified: 128 train988 legacy-long states present in warm-start weights (train988 median 681 ≈ diagnosis "train median 680").
- AC-9b (capture): five live runs (one per shape), git worktree detached at 44ce98cf, repo untouched, DB copied to /tmp before worktree removal. S-TOOL required a re-capture (exploreMaxIterations raised from 40 → 60 to allow the sufficiency probe to fire); produced 4 stored v2_sufficiency rows.
- AC-9c (labeling): BLIND sheets (no judge scores/probabilities) for all 16 SH-* states (12 original + 4 recaptured S-TOOL). Operator labeled all 16: 12× no / 4× yes. Per-shape polarity: S-BUG 2×no, S-CLI 5×no, S-DOCS 1×no, S-TOOL 4×no, S-TEST 4×yes.
- AC-9d (freeze): 0 exact-state overlap TRAIN (508) vs {VERIFY (16), locked6 (6), dev212, calibration, merged}; all 16 SH-* states hash-registered + byte-stable; locked6 whole-file sha e3aa6faf… unchanged. `verify-freeze.mjs` → ALL AC-9d FREEZE CHECKS PASS — FROZEN.

**A100 Delta Retrain: COMPLETE**
- **Command:** `uv run python -m kev.train --data ~/kev/train.jsonl --base Qwen/Qwen3.5-0.8B-Base --init_from ~/kev/runs/suff-final-0.8b --epochs 2 --max_state 8192 --weights_dtype bf16 --checkpointing 1 --pass_tokens_max 24576 --length_sort 1 --device cuda --out ~/kev/runs/suff-phase2-0.8b`
- **Warm-start:** `suff-final-0.8b` (372 LoRA tensors + pointer head loaded)
- **Training data:** 508 records (Phase-2 shape-diverse corpus), 2,032 questions (noul)
- **Optimizer steps:** 128 (64 steps/epoch × 2 epochs), gradient accumulation 8
- **Wall time:** 10,137 seconds (~2.8 hours)
- **Peak device memory:** ~10.0 GB (A100 80GB)
- **Loss trajectory:** ep0: 1.188 → 0.229, ep1: 0.255 → 0.073
- **Checkpoint saved:** `~/kev/runs/suff-phase2-0.8b` (adapter_model.safetensors 43.3 MB + head.pt + tokenizer + training_metrics.json)

**Corpus integrity:**
- TRAIN: 508 records (412 Phase-1 + 96 Phase-2 minted)
- VERIFY: 16 SH-* states (12 original + 4 recaptured S-TOOL), all hash-registered
- locked6: unchanged (e3aa6faf…)
- dev212 / calibration-212: untouched (frozen from merged 1,412)

**Evaluation: suff-phase2-0.8b on real-dev holdout (2026-12-27)**
- **Total accuracy: 14/18 (77.78%)**
- **Yes (sufficient): 12/12 correct (100.00%)**
- **No (not sufficient): 2/6 correct (33.33%)**
- **AC-4 failure mode:** 4 barely-started state failures (S05, S10, S13, S14 — all predicted ≥ 0.91, actual=False)
- **Comparison to suff-final-0.8b:** previous checkpoint missed 5/6 insufficient states; phase-2 checkpoint misses 4/6. Improvement: +2 correct "no" predictions.
- **Conclusion:** Phase-2 retrain partially addresses AC-4 overconfidence. The model now correctly identifies 2 more insufficient states than the previous checkpoint, but still fails pre-registered check 3 (barely-started state → sufficient) on S05, S10, S13, S14. Operator decision required: accept the improvement, iterate further, or revisit acceptance criteria.

**Next steps:**
1. ~~Evaluate `suff-phase2-0.8b` on the real-dev holdout (18 states) to determine if the AC-4 overconfidence failure (barely-started state → sufficient 0.9991) is resolved.~~ **DONE** — 77.78% accuracy, 4 remaining barely-started failures.
2. If evaluation passes, consider updating the engine default (`lib/settings.mjs`) and committing the work. **BLOCKED** — AC-4 check 3 still fails.
3. If evaluation fails, iterate: expand/re-label real holdout, or revisit pre-registered acceptance criteria. **PENDING OPERATOR DECISION.**

## Literature Review: Why Model Reasoning Alone Isn't Converging (2026-12-27)

The phase-2 retrain improved accuracy (77.78% vs. prior overconfidence) but still fails AC-4 check 3 (barely-started states → sufficient). The problem isn't just data volume or training epochs — it's a fundamental issue with how LLMs learn to judge evidence sufficiency. Key findings from recent literature:

**1. Evidence Sufficiency is a Hard, Under-Solved Problem**
- **Zhang & Wu (2026)** — "Do LLMs Know When Evidence is Insufficient?" (Computers, Materials & Continua, 89(1):69)
  - **Finding:** Current LLMs "still have clear limitations in evidence-based abstention." Under conflicting/insufficient evidence, models show "high over-answer rates, ranging from 65% to 91%."
  - **Implication for #76:** Our model is exhibiting exactly this behavior — high overconfidence on insufficient states. The literature shows this is a systemic issue across LLM families, not a bug in our specific checkpoint. Chain-of-thought prompting helps for some models but "the effect is not consistent across model families."

**2. Early Stopping and Semantic Convergence**
- **Shrivastava (2026)** — "Semantic Early-Stopping for Iterative LLM Agent Loops" (arXiv:2606.27009)
  - **Finding:** The paper "reframes 'when to stop an agent loop' from a blind counter to a content-aware, quality-gated decision." The key insight: a judge-free semantic stopper (cosine distance between consecutive drafts) reduces operational tokens by 38% "at parity quality," whereas "the full quality-gated variant is counter-productive because its per-round judging dominates cost."
  - **Implication for #76:** The model is being asked to make a binary "sufficient/not sufficient" judgment from a single state snapshot, which is fundamentally different from the semantic convergence signals (cosine distance, information score) that the literature shows are more reliable. The model is being forced to infer convergence from a single point, which is what leads to overconfidence.

**3. Calibration and the Generalization Gap**
- **Komisarenko & Kull (2024)** — "Improving Calibration by Relating Focal Loss, Temperature Scaling, and Properness" (ECAI 2024)
  - **Finding:** "Classifiers trained with proper losses such as cross-entropy tend to become overconfident on the test data, mandating calibration methods such as temperature scaling." The paper proves that "focal loss can be decomposed into a confidence-raising transformation and a proper loss," which is why "focal loss pushes the model to provide under-confident predictions on the training data, resulting in being better calibrated on the test data."
  - **Implication for #76:** We're training with standard cross-entropy loss, which is known to produce overconfident models on out-of-distribution test data. The literature suggests using focal loss or focal temperature scaling during training to explicitly penalize overconfidence. Our current approach (cross-entropy + post-hoc temperature scaling) is the wrong combination for this problem.

**4. Abstention and Knowing When to Stop**
- **Geraci et al. (2024)** — "Do LLMs Know When to NOT Answer? Investigating Abstention Behavior" (arXiv:2407.16221)
  - **Finding:** "Abstention Ability (𝒜) is a critical aspect of Large Language Model (LLM) reliability, referring to an LLM's capability to withhold responses when uncertain or lacking a definitive answer, without compromising performance." The paper shows that "current LLMs struggle to recognize when they don't know the answer" and that "this is a learned skill, not an inherent capability."
  - **Implication for #76:** The model isn't just miscalibrated — it's failing to learn the abstention behavior itself. The training data (508 records) may not contain enough negative examples (insufficient states) or enough variety in the negative examples to teach the model when to abstain.

**Synthesis: Why We're Stuck**
1. **The problem is harder than we thought.** The literature shows that evidence sufficiency judgment is a hard, under-solved problem across LLM families. We're not just dealing with a bad checkpoint — we're dealing with a systemic limitation of current LLMs.
2. **The training objective is wrong.** We're training with cross-entropy loss, which is known to produce overconfident models. The literature shows that focal loss or focal temperature scaling explicitly penalize overconfidence and produce better-calibrated models.
3. **The signal is too weak.** The model is being asked to infer convergence from a single state snapshot, rather than from semantic convergence signals (cosine distance, information score) that the literature shows are more reliable.
4. **The negative examples are insufficient.** The training data may not contain enough variety or enough negative examples to teach the model when to abstain.

**Recommended Next Steps (Literature-Grounded)**
1. **Switch to focal loss or focal temperature scaling.** Retrain with focal loss (or use focal temperature scaling as a post-hoc calibration step) to explicitly penalize overconfidence. This is directly supported by Komisarenko & Kull (2024).
2. **Increase negative example variety.** Add more diverse negative examples (insufficient states) to the training set, particularly states that are "barely started" or "partially explored." This is supported by Zhang & Wu (2026) and Geraci et al. (2024).
3. **Consider semantic convergence signals.** Instead of forcing the model to infer convergence from a single state, provide explicit semantic convergence signals (e.g., cosine distance between consecutive tool calls, information score trends). This is supported by Shrivastava (2026).
4. **Accept the limitation.** The literature shows that current LLMs "still struggle to recognize when evidence is insufficient" even with large training sets and careful calibration. We may need to accept that the model will be overconfident on some insufficient states and build guardrails (e.g., hard threshold + human-in-the-loop for borderline cases) rather than trying to achieve perfect calibration.

**Conclusion**
The phase-2 retrain is a step in the right direction (77.78% accuracy vs. prior overconfidence), but the literature shows that we're fighting a systemic limitation of current LLMs, not just a bad checkpoint. The next steps should be grounded in the literature: use focal loss, increase negative example variety, and consider semantic convergence signals. If those don't work, we should accept the limitation and build guardrails rather than continue to iterate on the model.
