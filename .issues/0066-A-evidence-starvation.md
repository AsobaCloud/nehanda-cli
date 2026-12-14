# Issue #0066-A: Harness starves diagnosis of task-subject evidence and promotes non-substantive findings

Status: open (governed sub-issue of #66; live acceptance reproduction)
Created: 2026-12-04T21:37:00Z
GitHub Issue: AsobaCloud/nehanda-cli#66 (Project #4) — publication pending separate operator approval
Prior art: appended to 0066-executable-plan.md (Anthropic context engineering; arXiv 2307.03172; ED-FAITH)

## Observed Behavior

- Live acceptance run (conversation nehanda-1796417043278) of the exact dataset-sharing
  task produced a degenerate diagnosis (filler loops, no citations, no sharing analysis).
- Control: the SAME configured model `nehanda-rag-synthesis-27b`, given the SAME task via a
  direct well-formed prompt that INCLUDED the real `normalized/` folder contents, returned a
  correct, cited, substantive answer (named normalized/perform + normalized/pvdaq as the
  shareable datasets, the acceptance/normalization metadata JSONs, and a sound caveat against
  raw proprietary/intermediate files). The defect is therefore in the harness, not the model.
- Root cause 1 (evidence starvation): the task subject is the `normalized/` directory, which on
  disk holds 50 `perform/` + 90 `pvdaq/` CSV files. The harness Glob `normalized/*` returned
  `(no matches)` (events 180/218) because `globWalk` (lib/tools.mjs:453) records only FILES,
  never directory entries, and the model never received the directory's children. The subject
  of the task never entered the evidence base.
- Root cause 2 (finding promotion): buildDiagnoseMessages (v2/lib/controller.mjs:498) map-reduce
  reviews each oversized evidence fragment and pushes each RAW model output into `findings`
  with no substance/attribution gate. The final synthesis (event 228) consumed 11 degenerate
  findings and produced filler. Degenerate worker output is promoted to synthesis evidence.

## Expected Behavior

- Glob must surface directory entries (with a trailing slash or type marker) so just-in-time
  progressive disclosure can reach a task-subject subdirectory, per Anthropic "Effective
  context engineering for AI agents" (glob/grep progressive disclosure).
- Diagnosis map-reduce must reject non-substantive / un-attributed fragment findings before
  promotion to synthesis, per the sub-agent "condensed distilled summary" pattern and
  faithfulness research (ED-FAITH; arXiv 2307.03172 lost-in-the-middle).

## Evidenced Cause

- lib/tools.mjs:453 globWalk recurses into directories but only pushes file matches; directory
  entries are never added to results, so `normalized/*` (whose children are directories) yields
  `(no matches)`.
- v2/lib/controller.mjs:498-520 buildDiagnoseMessages appends every fragment-review response to
  `findings` unconditionally; no check that a finding is substantive or cites its source.

## Behavioral Specification (Given-When-Then)

- Given a workspace whose task subject is a populated subdirectory, when explore runs
  Glob("subj/*"), then the result lists the subdirectory entry so the subject is reachable.
- Given a fragment review whose model output is non-substantive filler with no source
  attribution, when diagnosis assembles synthesis findings, then that finding is rejected and
  the synthesis receives only substantive, attributed findings.
- Given all fragment findings are rejected as non-substantive, when synthesis is attempted,
  then the run does not fabricate an answer and keeps the original observations available.

## Affected owners

- lib/tools.mjs :: globWalk / toolGlob (directory visibility)
- v2/lib/controller.mjs :: buildDiagnoseMessages (finding substance gate)
- v2/lib/context.mjs :: new isSubstantiveFinding helper (substance/attribution test)

## Acceptance

- New behavioral tests RED before implementation; original issue66 suite stays GREEN.
- Live acceptance re-run reaches a substantive, cited diagnosis for the dataset-sharing task.