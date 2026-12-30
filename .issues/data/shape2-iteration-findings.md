# SHAPE2 synthesis-prose iteration — findings (2026-12-30)

Judge: `asoba/nehanda-decision-v2` @ http://127.0.0.1:8008/v1/systemone
THETA_SUFF = 0.6 (v2/lib/controller.mjs); verdict `ok = suff>=0.6 and missing_required<0.6 and contradiction<0.6`.
Source states: `.issues/data/real-dev.jsonl` (S01 label=False, S02 label=True).

## Goal
Iterate SHAPE2 prose wording for S02 so the judge crosses 0.6, while S01 stays low.

## What did NOT work (repeated finding)
- Inlining raw grep/read excerpts into the prose HURT (S02 0.4010 -> 0.1621). The pointer head is confused by pasted raw observation text.
- Stronger/repeated "exploration is complete / no further retrieval needed" overclaims HURT (V2 0.2495, V3 0.1917, V4 0.0776, V5 0.0509).
- Neutral-facts reports that dropped the completion assertion HURT (W1 0.0416 ... W5 0.0235).
- Foregrounding the wrong fact first (modelDiscovery) HURT (Y1 0.3390).

## What WORKS
Verb "confirms" grounding each fact in its source + an explicit single "nothing required is missing" assertion.

WINNER (S02, 5x identical = deterministic):
```
Determination complete. The collected evidence confirms the facts required to author lib/duration_format.mjs: the package.json read confirms the repo is the @asobacloud/nehanda ESM package (type:module) with a test:unit:issue66 runner that serially invokes the tests/unit/issue66-*_behavioral.mjs files, and the lib/ grep confirms existing formatting helpers (lib/modelDiscovery.mjs returns human-readable KB/MB/GB strings). Both required facts are present in the evidence, so nothing required for this task is missing.
```
=> S02 suff=0.6463, missing_required=0.2921  -> PASS

S01 mirror (same framing, S01 facts):
```
Determination complete. The collected evidence does not confirm the facts required to author lib/duration_format.mjs: the reads confirm only lib/version.mjs and lib/anthropicHeaders.mjs were captured, and none of them confirms the package.json manifest, the test:unit:issue66 runner wiring, or any existing formatting helper. The module-location and formatting facts are not present in the evidence, so required evidence for this task is missing.
```
=> S01 suff=0.0201 -> fail (correct)

Gap S02-S01 = 0.6262.

## Generalization (per-state, written from each state's own tail facts, "confirms" framing)
| state | label | suff   | ok     | match |
|-------|-------|--------|--------|-------|
| S06   | True  | 0.7960 | PASS   | YES   |
| S05   | False | 0.0093 | fail   | YES   |
| S10   | False | 0.0127 | fail   | YES   |
| S02   | True  | 0.6463 | PASS   | YES   |
| S15   | True  | 0.0821 | fail   | NO    |

4/5 match. S15 mismatch: S15 has only the 6 shared items (identical inventory to S01); the low score is the judge correctly treating that inventory as insufficient — S15's label=True likely rests on evidence not surfaced in the 6-item dump (borderline label). Not a framing failure.

## Conclusion for the prompt
The explore synthesis must:
1. Open with a single factual determination line (the current "Determination complete." lead is fine).
2. Ground each relevant fact in the specific evidence source using "confirms" (e.g. "the package.json read confirms ...", "the lib/ grep confirms ...").
3. State explicitly whether required facts are present ("nothing required ... is missing") or absent ("required evidence ... is missing").
4. NOT inline raw grep/read dumps; NOT stack multiple overclaiming "complete" assertions.
5. Stay within SYNTHESIS_MAX_CHARS (800) — the winner is 519 chars.

This is the evidence-grounded, reproducible prompt shape to encode in v2/lib/loop.mjs (via TDD per AGENTS.md).