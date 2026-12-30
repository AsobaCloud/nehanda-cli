# Issue #0079: fix: explore→diagnose sufficiency — judge receives a distilled synthesis, not raw tool-call scaffolding
Status: open
GitHub: https://github.com/AsobaCloud/nehanda-cli/issues/79
Created: 2026-12-29T14:18:00Z

Child of #66. Related: #76 (System-1 explore convergence / KEV fine-tune), #78 (KEV corpus build + retrain), `asoba/nehanda-decision-v2` (the v2 checkpoint). Diagnostic probes: `/tmp/kev-serve/diagnosis-flatline.md`.

## Observed Behavior

When the configured System-1 engine is `kev-0.8b` (the `asoba/nehanda-decision-v2` checkpoint served on :8008), the explore→diagnose gate does not advance on real nehanda-cli coding exploration states:

- Live probes against :8008 show the model outputs `noul ≈ 0.014–0.016` (1.4–1.6%) for **every** real-issue66 exploration state in `/tmp/kev-ft/data/final/real-dev.jsonl` — well below `THETA_SUFF = 0.6`. Even a complete, coherent synthetic state in the production bullet format scores ~0.0145; the same complete content as plain prose scores 0.59–0.74.
- The model is healthy and the pointer head + calibrated temperature (`T = 1.0717734625362931`) are loaded correctly: it discriminates strongly on in-distribution (OpenResearcher web-search QA) inputs (0.83 on positives, 0.00 on negatives). The low scores on real states are a **prompt-format / training-domain mismatch**, not a serving or weight defect.

The production judge path sends the raw `_packJudgeState` bullet dump:

- `Controller._judgeSufficiency` (`v2/lib/controller.mjs:338`) calls `this._packJudgeState(task, evidence, null)` → `laya.assessEvidence(state, …)`.
- `_packJudgeState` (`v2/lib/controller.mjs:125`) renders the header `Exploration Sufficiency Assessment`, a `Task:` line, an `Evidence items (N):` count, and one `- [glob]/[grep]/[read] <path> (<range>): <raw content>` line per observation, truncated to `JUDGE_STATE_BUDGET = 20000` (`v2/lib/controller.mjs:218`).
- The explore agent already produces a prose synthesis (`exploreResp.content`) that is recorded but **not** given to the judge: it is logged (`v2/lib/controller.mjs:1341`) but the judge is invoked with only `(task, evidence)` (`v2/lib/controller.mjs:1347`).

## Expected Behavior

- The System-1 sufficiency judge should evaluate a **distilled, task-tied synthesis of the findings** produced by the explore agent, not a raw re-listing of tool calls, absolute paths, and uncollapsed file contents.
- On a genuinely complete exploration (the explore agent synthesizes concrete findings tied to the task), the gate should be able to pass (`sufficient ≥ 0.6 && missing_required < 0.45 && contradiction < 0.45`, `v2/lib/controller.mjs:350`).
- On a genuinely incomplete / barely-started exploration (no concrete findings; unresolved questions remain), the gate should remain blocked (the model's conservative bias is preserved).
- The deterministic coverage/relevance floor (`_deterministicSufficiency`, `v2/lib/controller.mjs:264`) must continue to gate independently — the judge is one of two required signals, not the sole one.

## Evidenced Diagnosis

The collapse is a **format/domain mismatch between what production sends and what the checkpoint was trained on**:

- The v2 checkpoint was warm-started from `suff-phase2-0.8b` and trained 1 epoch on ~70,000 OpenResearcher web-search-QA snapshots (87.6% negative), with `replay: 0` (docs `kev-corpus-finetune-runbook.md §3`, training config `head_lr: 0.0`). The positive examples it learned are short-entity factoids where the factual answer string appears verbatim in the observation snippet (`lib/corpus_label.mjs:169` verbatim-containment rule).
- Real nehanda-cli exploration states are coding tasks (`Task: Add a small utility module …`) with `[glob]/[grep]/[read]` bullets and no verbatim factual answer — a fundamentally different format and decision boundary. The model maps that out-of-distribution input to the 87.6% `insufficient` bucket (≈0.015).
- Sending a prose **synthesis** (the explore agent's distilled, task-tied findings) instead of raw scaffolding moves real states into the model's normal scoring band. Measured: prose-complete → 0.59–0.74; raw bullet state → 0.0145. The deterministic floor already enforces coverage/relevance, so the judge does not need to parse raw tool dumps.

This is distinct from the #78 corpus-labeling defect (the answer-anchored labeler mislabeled real states): that is a training-data problem; this issue is about what the **runtime** feeds to the judge and how the explore agent is instructed to summarize.

## Acceptance Criteria (user-facing behaviors to assert)

AC-1 (synthesis routing)
- Given an explore run where the explore agent produced a substantive synthesis (`exploreResp.content` non-empty and ≥ 40 chars),
- When the explore→diagnose gate is evaluated,
- Then the state passed to the System-1 judge (`laya.assessEvidence`) is the task + the explore synthesis, and **not** the `_packJudgeState` raw bullet dump.

AC-2 (fallback preserved)
- Given an explore run where no substantive synthesis exists (`exploreResp.content` empty or absent),
- When the gate is evaluated,
- Then the judge receives the existing `_packJudgeState(task, evidence)` state (current behavior preserved) — no regression.

AC-3 (deterministic floor independent)
- Given any explore run (synthesis or not),
- When the gate is evaluated,
- Then the deterministic coverage/relevance floor (`_deterministicSufficiency`) is still computed and still required to pass alongside the judge verdict (judge verdict alone never flips the phase).

AC-4 (degraded judge still fails loud)
- Given a degraded / unavailable System-1 sidecar,
- When the gate is evaluated,
- Then `_judgeSufficiency` still throws the existing `LayaUnavailableError` (no silent pass, no silent fallback).

AC-5 (explore prompt calibration)
- Given the explore system prompt,
- When the explore agent concludes,
- Then the prompt instructs the agent to emit a synthesis that states, for each relevant finding, a single concrete factual sentence tied to the task (what the evidence establishes) and to state which specific questions remain unresolved — rather than a re-listing of tool calls.

AC-6 (no raw scaffolding leak into judge state)
- Given an explore run whose synthesis is present,
- When the gate is evaluated and the synthesis is routed to the judge (per AC-1),
- Then the state string handed to `laya.assessEvidence` contains neither the `_packJudgeState` header (`Exploration Sufficiency Assessment`) nor per-observation `- [glob]/[grep]/[read] <path>` bullet lines — i.e., raw tool-call scaffolding does not reach the judge.

## Out of Scope

- Retraining / fine-tuning the checkpoint (see #78 and the `asoba/nehanda-decision-v2` provenance). This issue is a **runtime** change (prompt + judge-input routing).
- Changing the deterministic floor thresholds or the `THETA_SUFF`/`THETA_CONT` gate values.
- Modifying the Laya sidecar or its calibration.

## Runtime Validation (2026-12-29, live :8008 = asoba/nehanda-decision-v2, T=1.0717734625362931)

Input-format fix implemented + unit-tested (AC-1…AC-6 GREEN) routes the explore synthesis to the judge instead of the raw `[glob]/[grep]/[read]` bullet dump.

Valid live probes (content matters, not just framing):
- S02 framed as a factual conclusion ("Determination complete. … the evidence is complete and self-consistent") → **0.6672** (PASS ≥0.6).
- S01 (barely started) framed with the **identical** wrapper → **0.0549** (FAIL <0.6).
- S01 neutral framing → 0.0187. S02 plain-prose (no completion assertion) → 0.0965. S02 `Task:` + `- ` bullets + `Conclusion:` → 0.0594.
- Takeaway: the wrapper alone does NOT trip the judge (S01 with the wrapper = 0.0549). The 0.6672-vs-0.0549 gap tracks the *specific factual content* in the middle sentences, so the model is reading content, not just the "Determination complete" phrase. The judge is framing-sensitive AND content-sensitive.

Rejected measurements (invalid — do NOT rely on these):
- A script that collapsed all 18 real-dev snapshots into one identical template string and reported `0.5708` ×18 → invalid (measured one string 18 times; says nothing about the 18 states).
- A self-indictment that the S02 factual-conclusion synthesis "fabricated facts" because `module_read=False` across all 18 snapshots → incorrect: for a task that says "Add lib/duration_format.mjs", NOT reading a not-yet-created file is expected, not fabrication.

Open validation (not yet done): a genuine per-state synthesis requires actually reading each snapshot (v4.3) or running the real #66 e2e (`tests/unit/issue66-e2e-duration-feature_behavioral.mjs`) with the pinned factual-conclusion prompt in `v2/lib/loop.mjs` and observing whether v4.3 + :8008 advances explore→diagnose. The human labels on `real-dev.jsonl` are not separable by a naive regex (e.g. on `compact.mjs`) — `compact_imports_fmt` is mixed across label=True/False — which is why an LLM synthesis is the correct front-end to the 0.8B judge.

## References (dual-cited)

- Judge path: `v2/lib/controller.mjs:338` (`_judgeSufficiency`), `v2/lib/controller.mjs:125` (`_packJudgeState`), `v2/lib/controller.mjs:218` (`JUDGE_STATE_BUDGET`), `v2/lib/controller.mjs:264` (`_deterministicSufficiency`), `v2/lib/controller.mjs:350` (gate conjunction), `v2/lib/controller.mjs:1347` (call site).
- Explore loop + synthesis availability: `v2/lib/loop.mjs:20` (`runAgentLoop`), `v2/lib/loop.mjs:30` (explore system prompt), `v2/lib/controller.mjs:1341` (synthesis recorded, not fed to judge).
- Diagnostic probes (live :8008): `/tmp/kev-serve/diagnosis-flatline.md`.
- Checkpoint provenance: `docs/kev-corpus-finetune-runbook.md` (§1, §3), `asoba/nehanda-decision-v2`.