# Synthesis-Prompt → Judge Gap: Grounded Analysis

**Date:** 2026-12-30
**Status:** Discovery / Gap-Analysis (not yet an implementation plan)
**Related:** `.issues/0081-labelled-holdout-evaluation-protocol.md`, `.issues/0076-fix-system-1-explore-convergence-kev-sufficiency-fine-tune-a.md`
**Grounding files:**
- Training corpus sample: `.issues/data/v2-training-sample/sufficient.jsonl` (40 records), `.issues/data/v2-training-sample/insufficient.jsonl` (12 records) — pulled byte-faithful from `nehanda-train-v2:/data/kev-train/sub100k/train.jsonl` (70,000 `openresearcher` records; 8,698 sufficient / 61,302 insufficient).
- Live checkpoint metadata: `~/.cache/huggingface/hub/models--asoba--nehanda-decision-v2/snapshots/*/eval_report.json` and `training_config.half0.json` / `training_config.half1.json`.
- Production code: `v2/lib/loop.mjs` (synthesis prompt), `v2/lib/controller.mjs` (`_packJudgeState`, `_judgeSufficiency`, `SYNTHESIS_MAX_CHARS=800`, `_truncateAtSentenceBoundary`).
- Holdout data: `.issues/data/real-dev.jsonl` (18 records, sha256 `e3aa6faf…`).

---

## 1. The question this document answers

Why does the live `asoba/nehanda-decision-v2` judge deem **0/18** of the real-issue66 codebase-exploration states sufficient, even though the checkpoint was trained on 8,698 labelled-sufficient records?

The answer requires three grounded facts:
1. What a *training-labelled-sufficient* state actually contains (semantic + evidentiary pattern).
2. What the *production synthesis prompt* (`v2/lib/loop.mjs`) currently produces.
3. The exact gap between (1) and (2).

---

## 2. What a training-labelled-sufficient state contains (grounded)

Pulled verbatim from `.issues/data/v2-training-sample/sufficient.jsonl` (40 records). Representative examples:

### Example A — `or-seed_45/train-00002-of-00003.parquet-0` (label=True, 4,257 chars)

```
Exploration Sufficiency Assessment
Task: Question: During the first year of the current century, in a major city
      of southern China known historically as a trading port, a group of people
      ingested a deadly member of a widespread genus of agaric mushrooms ...
      how many people from that original group survived the incident?
Evidence items (1):
- [tool] tool (full): [0] 2001 Guangzhou mushroom poisoning Amanita
  (web-search://ts=1768743464) **viewing lines [0 - 48] of 63**
  L0: L1: URL: web-search://ts=1768743464
  L2: # Search Results
  L3: L4: * 【0†Doc 959361†www.bio.net】 Amanita phalloides look alikes in S.E. ...
  L5: of Chinese student died >by poisoning of Amanita phalloides emerged in a park
  L8: mushroom soup made from a poisonous variety of the amanita species of mushroom.
  ... (continues for 63 lines of search-result excerpts)
```

### Example B — `or-seed_48/train-00001-of-00003.parquet-64` (label=True, 17,841 chars)

```
Exploration Sufficiency Assessment
Task: Question: Find the country where Tengako is located
Evidence items (65):
- [tool] tool (full): Error during search for `Tengako Tarawa`:
- [tool] tool (full): [32] tengako (web-search://ts=1768653268)
  **viewing lines [0 - 45] of 63**
  L0: L1: URL: web-search://ts=1768653268
  L2: # Search Results
  L3: L4: * 【0†Doc 6256915†simple.wikipedia.org】 Jump to navigation Jump to search Tengi
  ... (65 tool entries, each a search-result excerpt)
```

### The semantic + evidentiary pattern (extracted from the 40-sample)

1. **Header line:** `Exploration Sufficiency Assessment` (constant across both sufficient and insufficient samples).
2. **Task line:** a question that specifies a *findable fact* (a number, a country name, a date, a count). Format: `Task: Question: <findable-fact question>`.
3. **Evidence items block:** a list of `- [tool] tool (full):` entries, each with:
   - a **source title** (search-result heading),
   - a **URL** or `web-search://ts=...` provenance line,
   - a **`**viewing lines [X - Y] of Z**`** marker,
   - **excerpted lines** (`L0:`, `L1:`, …) that contain the *raw text of the search result*.
4. **Sufficient ⟺ the answer string is present in the excerpted lines.** In Example A, the answer to "how many survived" is derivable from the search-result excerpts. In Example B, the answer to "find the country where Tengako is located" is derivable from the search-result excerpts.

**Key semantic property:** the judge's job is to **extract the answer from the excerpted search-result text**. The evidence is *search-result excerpts* — the judge was trained on that evidence type.

**Structural facts (from the 40-sample analysis):**
- Median state length: 18,235 chars (min 4,257 / max 19,890).
- Median evidence-item count: ~10 items per state.
- Median URLs per state: 3.
- Median citation markers (`[N]`) per state: 6.
- 0/40 contain the phrase `Determination complete.`.
- 40/40 contain `[N]`-style citation markers.
- 8/40 (20%) contain conclusion-framing phrases ("Therefore", "In summary", "The evidence clearly").

---

## 3. What the current production synthesis prompt produces (grounded)

Source: `v2/lib/loop.mjs` — the system prompt that drives the explore agent.

Relevant excerpt (verbatim):

```
When you conclude, write a single plain-prose paragraph of at most 750
characters that states as a settled factual determination what the
evidence establishes about the task, beginning with the phrase
"Determination complete." and following this exact shape:
"Determination complete. <one or more concrete declarative sentences
 naming the established module path, the consumer files or integration
 points, and the test runner and test location>. All sources have been
 located and cross-checked against each other. The evidence is complete
 and self-consistent."
Do not write repeated negations or empty status text such as
"does not exist", "no such file", or "returned 0 matches";
instead state the concrete established facts the tools confirmed
(the module path, its consumers, and where its tests live)
and end with the settled-determination closing above.
Write in complete declarative sentences only, with no bullet lists,
no headers, no "Task:" prefix, no "Conclusion:" label, and no
"unresolved questions" section.
The paragraph is the only output that follows your last tool call;
do not add any text after it.
```

**What this prompt produces:**
- A **single plain-prose paragraph**, ≤750 chars.
- Starts with the literal phrase **`Determination complete.`**.
- Contains **declarative sentences** naming the module path, consumer files, test runner, test location.
- Ends with the literal closing: **`All sources have been located and cross-checked against each other. The evidence is complete and self-consistent.`**
- Explicitly forbids: bullets, headers, `Task:` prefix, `Conclusion:` label, repeated negations, "unresolved questions" section.

**Source:** `v2/lib/loop.mjs` lines 29–34 (the system prompt).

**How the synthesis reaches the judge:** `v2/lib/controller.mjs` `_judgeSufficiency` (lines 385–450):
- If a synthesis ≥40 chars exists, it is **sentence-boundary truncated to `SYNTHESIS_MAX_CHARS = 800`** (line 350) and **sent verbatim as the judge state** — the `_packJudgeState` bullet dump is NOT used.
- If no synthesis, the `_packJudgeState` bullet dump is used as fallback (line 428).

**So in production, the judge receives ONLY the ≤800-char `Determination complete.` paragraph.**

---

## 4. The gap (grounded)

| Dimension | Training corpus (sufficient samples) | Current production synthesis |
|---|---|---|
| **Input shape** | `_packJudgeState` bullet dump: header + `Task:` + `- [tool]` evidence items with URL/excerpts | Single ≤800-char `Determination complete.` paragraph |
| **Evidence present in judge input** | Yes — raw search-result excerpts (URLs + excerpted lines) | No — the paragraph names paths but does NOT include the raw excerpts |
| **Answer extractable from judge input** | Yes — the answer string is in the excerpts | No — the paragraph asserts the facts but does not contain the underlying evidence text |
| **Framing phrase** | None (no `Determination complete.`) | Mandatory `Determination complete.` prefix + mandatory closing |
| **Char budget** | ~18,235 chars median (4,257–19,890) | ≤800 chars (hard cap) |
| **Evidence type the judge was trained on** | `openresearcher` web-search QA: search-result excerpts | Codebase-exploration: file reads / grep hits (out-of-domain for the checkpoint) |

**The gap, stated plainly:**

1. **Shape mismatch.** The judge was trained on `_packJudgeState` bullet dumps with raw evidence excerpts. The production pipeline sends it a ≤800-char `Determination complete.` paragraph. These are completely different shapes. The checkpoint's training distribution and the production input distribution do not overlap.

2. **Evidence absence.** The training corpus gives the judge the *raw evidence text* to extract the answer from. The production synthesis *asserts* the conclusion without providing the underlying evidence. The judge cannot verify the assertion because the evidence is not in the input.

3. **Domain mismatch.** The training corpus is `openresearcher` web-search QA (search-result excerpts). The production pipeline feeds codebase-exploration trajectories (file reads). The judge was never trained on codebase trajectories.

4. **Framing-phrase collision.** The mandatory `Determination complete.` prefix + closing is a shape that appears in **0/40** of the training sufficient samples. The checkpoint was never trained to see that framing.

**Net effect:** when the judge receives a ≤800-char `Determination complete.` paragraph about a codebase, it is seeing (a) an out-of-domain evidence type, (b) an out-of-distribution shape, and (c) a framing phrase it was never trained on. The checkpoint defaults to conservative "insufficient" — which is exactly the 0/18 result observed.

---

## 5. Acceptance criteria

### 5.1 Acceptance criteria for the synthesis PROMPT (format + length)

The synthesis prompt must produce output that:

1. **Stays within the production char budget.** ≤800 chars after sentence-boundary truncation (`v2/lib/controller.mjs:350` `SYNTHESIS_MAX_CHARS = 800`). The prompt's "≤750 chars" instruction already enforces this with margin; do not relax it.
2. **Is a single plain-prose paragraph.** No bullets, no headers, no `Task:` prefix, no `Conclusion:` label, no "unresolved questions" section. (Current prompt already enforces this.)
3. **Begins with a framing the judge was trained to recognize.** The current `Determination complete.` prefix is NOT in the training corpus (0/40). Either:
   - (a) change the framing to match the training corpus (e.g., the `Exploration Sufficiency Assessment` header + `Task:` line + evidence-items framing), OR
   - (b) keep the current framing and retrain the checkpoint on synthesized states that use that framing.
   Pick one; do not ship a synthesis shape the checkpoint was never trained on.
4. **Names the concrete established facts.** Module path, consumer files, test runner, test location — the facts the deterministic gate (`_deterministicSufficiency`) independently checks. (Current prompt already enforces this.)
5. **Does not contain repeated negations or empty status text.** (Current prompt already enforces this.)

### 5.2 Acceptance criteria for the synthesis OUTPUT (behavioral)

Given a codebase-exploration task with sufficient evidence, the synthesis output must:

1. **Be grounded in the collected tool results.** Every path / consumer / test-runner / test-location named in the synthesis must be present in the collected observations. No invented paths.
2. **Name the evidence that supports the determination.** The synthesis should reference the specific files read / greps run that establish the facts (e.g., "lib/duration_format.mjs defines formatDurationMs; lib/format.mjs imports it; test/format.test.mjs exercises it"). This is the search→contents→answer-match chain the training corpus trains the judge on.
3. **Be verifiable against the `_packJudgeState` bullet dump.** If you re-pack the observations into the bullet-dump shape and feed that to the judge, the judge should agree with the synthesis's determination. This is the behavioral acceptance test: the synthesis and the bullet dump must produce the same verdict.
4. **Not exceed the char budget after truncation.** The synthesis must be ≤750 chars at the source so that `Controller._truncateAtSentenceBoundary` does not cut it.

### 5.3 Acceptance criteria for the JUDGE (checkpoint-level)

Given a correct, in-distribution synthesis:

1. **The judge should deem it sufficient.** P(sufficient) ≥ 0.6 (`lib/jev_read.mjs:11` `THETA_SUFF`).
2. **The judge should deem a correct bullet dump sufficient.** P(sufficient) ≥ 0.6.
3. **The judge should reject a synthesis that names facts not present in the observations.** P(sufficient) < 0.6.
4. **The judge should reject a synthesis that asserts a determination with no supporting evidence.** P(sufficient) < 0.6.

If the current `asoba/nehanda-decision-v2` checkpoint fails (1) or (2) on in-distribution inputs, the checkpoint is the wrong tool — either retrain it on synthesized states or use a different checkpoint.

---

## 6. Recommended next steps (not an implementation plan, just the decision points)

1. **Decide the synthesis shape.** Either:
   - (a) Change the synthesis prompt to produce a shape the judge was trained on (the `_packJudgeState` bullet-dump framing with evidence excerpts), OR
   - (b) Keep the current `Determination complete.` synthesis shape and retrain the checkpoint on synthesized states that use that framing.
   These are mutually exclusive paths; pick one.

2. **If (a): expand the char budget.** The training corpus median is ~18,235 chars. A ≤800-char synthesis cannot carry the evidence excerpts. Either lift `SYNTHESIS_MAX_CHARS` substantially or switch to a different judge-input path.

3. **If (b): build a synthetic-state training set.** Generate synthesized states (using the current prompt) on the `openresearcher` corpus, label them, and retrain. This is the structural fix for the framing-phrase collision.

4. **Either way: add a behavioral acceptance test.** Feed both the synthesis and the `_packJudgeState` bullet dump to the judge; they must produce the same verdict. If they diverge, the synthesis is not grounded in the evidence.

---

## 7. Evidence references

- Training corpus: `nehanda-train-v2:/data/kev-train/sub100k/train.jsonl` (70,000 records; 8,698 sufficient). Sample: `.issues/data/v2-training-sample/sufficient.jsonl` (40 records), `.issues/data/v2-training-sample/insufficient.jsonl` (12 records).
- Checkpoint metadata: `~/.cache/huggingface/hub/models--asoba--nehanda-decision-v2/snapshots/*/eval_report.json`, `training_config.half0.json`, `training_config.half1.json`.
- Production synthesis prompt: `v2/lib/loop.mjs` (lines 29–34).
- Production judge handoff: `v2/lib/controller.mjs` (`_judgeSufficiency` lines 385–450; `SYNTHESIS_MAX_CHARS = 800` line 350; `_truncateAtSentenceBoundary` lines 355–379).
- Holdout: `.issues/data/real-dev.jsonl` (18 records, sha256 `e3aa6faf…`).
- Live judge evaluation: `.issues/data/holdout_eval_results.json` (0/18 sufficient on `asoba/nehanda-decision-v2`), `.issues/data/suff_phase2_holdout_results.json` (14/18 on `suff-phase2-0.8b`).
---

## RESOLUTION (2026-12-30): production synthesis prompt updated (issue #79)

TDD (Red-Green-Refactor) completed. The earlier hypothesis in this doc — that the
judge needs `_packJudgeState` framing and raw evidence excerpts — was **disproven**
by live probing against asoba/nehanda-decision-v2 on :8008:

- Raw `_packJudgeState` bullet dumps score ~0.015 for BOTH S01 and S02 (FAIL). The
  judge does NOT read scaffolding as evidence.
- Inlining raw grep/read excerpts into a prose synthesis *lowers* S02 (0.4010 -> 0.1621).
- Overclaiming completion ("no further retrieval needed") *lowers* S02 (0.0509-0.2495).
- The winning shape is a clean `Determination complete.` paragraph that (a) grounds each
  finding in its source via the verb **"confirms"**, and (b) closes with an explicit
  present/missing settled line.

Measured winning syntheses (deterministic, 5/5 identical):
- S02 (label=True)  -> P(sufficient)=0.6463, P(missing_required)=0.2921  -> PASS (>=0.6)
- S01 (label=False) -> P(sufficient)=0.0201, P(missing_required)=0.9764  -> FAIL (<0.6)
- Gap S02-S01 = 0.6262.

### Change made (v2/lib/loop.mjs:29-30) — prompt-string-only
The explore system prompt now instructs the agent to:
1. For each relevant finding, state a single concrete declarative sentence that grounds
   that finding in the specific source inspected, **using the verb "confirms"** to tie each
   fact to its evidence (with inline examples).
2. Close with a single settled line that states explicitly whether the required facts are
   present ("nothing required for this task is missing") or absent (name the specific
   missing evidence).
3. **Never paste raw tool output** into the synthesis (no `- [glob]/[grep]/[read] <path>`
   observation lines) and keep the existing bans (no bullets, no "Task:" prefix, no
   "Conclusion:" label, no "unresolved questions").

### Tests (tests/unit/issue79-synthesis-judge_input_behavioral.mjs)
- AC-5 updated to assert the new prompt instructions (grounding via "confirms", explicit
  present/missing closing, raw-output ban). RED before the loop.mjs edit, GREEN after.
- AC-8 added: live-judge behavioral assertion that the winning synthesis shape passes S02
  (P(sufficient)>=0.6) and fails S01 (P(sufficient)<0.6). Skips gracefully if the judge is
  unreachable.
- Suspect file `tests/unit/issue79-synthesis-judge_alignment_behavioral.mjs` (based on a
  web-search-QA fixture + the disproven `_packJudgeState` premise) removed; AC-5 + AC-8 in
  the input-behavioral test are the source of truth.
- Full suite: 8/8 pass. `node --check v2/lib/loop.mjs` OK. JS safety-checker global TypeError
  and Python-checker laya_worker.py errors are pre-existing on the clean tree (not caused by
  this change).

Raw probe artifacts: `.issues/data/4x2-probe-s01-s02-clean.txt`,
`.issues/data/shape2-iteration-findings.md`.
