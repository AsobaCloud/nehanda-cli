# Deterministic SDLC architecture

The database phase and execution evidence govern each turn. `lib/workflow.mjs` owns phase legality; `lib/orchestrate.mjs` owns model turns and protected gates. Model prose or legacy terminal-tool calls cannot authorize transitions.

## Canonical states and evidence

| Edge | Required evidence |
| --- | --- |
| idle → explore | Project context. |
| explore → diagnose | Evidence-backed exploration sufficiency (`sufficient: true` with non-empty verified evidence files/sources via Laya/JEV-Mem and source grounding); bare events, empty files, or confidence alone reject. |
| diagnose → create_issue | Recorded diagnosis. |
| create_issue → create_tests | Recorded issue identity and existing regular artifact under `.issues`. |
| create_tests → planning | Executed behavioral RED, durably associated with this test-creation cycle. |
| planning → implement | Substantive approved plan triad and qualifying prior RED. |
| implement → verify | Implementation acceptance evidence. |
| verify → safety | Original unchanged regression passes against current source. |
| safety → confirm_fix | Current latest named JS/Shell/Python successes and measured production branch coverage ≥70%. |
| confirm_fix → done | Affirmative operator confirmation. |
| done → idle | Reset acknowledgment; transient cache cleanup preserves durable memory. |

Retry edges are explore→idle, diagnose→explore, create_issue→diagnose, create_tests→create_issue, planning→create_tests/planning, implement→planning, verify→implement, safety→verify, and confirm_fix→safety. Failed evidence does not advance state. Rejection at a plan/confirmation prompt remains in that phase.

## Execution provenance

Schema v4 adds `test_executions`. Runtime Bash execution records command identity, status, input hashes, timing and outcome classification. A failing assertion from an actual supported test runner qualifies as RED; arbitrary nonzero commands, fabricated runner text, missing files/runners, syntax/import errors, timeout and cancellation do not. The original regression identity survives GREEN execution.

Diagnosis reports strip reasoning traces, support unambiguous `##`/`###` and normalized section headings, and include observed behavior, expected behavior, confirmed root cause, and verbatim citations. Validation verifies citation provenance against the persisted final post-compaction dispatch manifest (`diagnose_dispatch_manifest`), source integrity/freshness against the authoritative task-scoped evidence store, and substantive causal grounding via Laya System-1. Issue publication requires a specific title, observed and expected behavior, an evidenced diagnosis and task-specific acceptance criteria. Rejected diagnosis reports supply actionable feedback and autonomously retry governed by progress and stagnation detection (with legal `diagnose -> explore` reentry for genuinely missing dependencies); operator-configured resource limits suspend execution without authorizing completion.

Test creation permits root `tests/` and established `services/<service>/tests/` roots with canonical path containment. Runner recognition accepts shell environment assignments before pytest and preserves structured JUnit verdicts through output pipes. The gate reports the last failed attempt and suppresses an unchanged repeat within the same turn. Updating the inputs or submitting a new turn allows another attempt.

GREEN requires an existing conversation project directory and must match the original test and current production snapshot in the recorded execution directory, which may be a sibling project. Tests/source modified during execution invalidate the result. A passing result preceding a source change cannot authorize safety. Coverage is associated with a real coverage-producing execution and its report/test/source identities; rerunning ordinary tests cannot relabel an old report as a new measurement.

Checker events identify one execution group and its source snapshot. The latest outcome for each exact mandatory checker controls completion; historical successes and unrelated names cannot fill the set. The JavaScript checker examines standalone JS/MJS/CJS syntax and static HTML markup; text inside JavaScript strings is not HTML structure.

Stored overloaded `test` phases normalize to test creation before implementation, otherwise verification. Historical records remain available, but missing execution provenance requires rerunning tests.

## Exploration and context

Jev retrieval can avoid disk exploration when existing source-grounded evidence is sufficient (summary-only/hot-path synthetic nodes never qualify). Otherwise the model navigates MAP then targeted territory. The schema exposes only Read/Glob/Grep. Actual successful tool results (including every distinct `Read` `{offset, limit, version}` range, `Grep`, `Glob`, and read-only MCP results) and negative searches become bounded observations with provenance. The Read cache is shared within a conversation across `explore`, `diagnose`, and `create_tests`. It suppresses exact line-range repeats on the same file version (and cached deleted paths on canonical aliases per `#61`/`IJ-2`). Edits and replacements invalidate previous ranges. Read selects the requested lines before applying the 1 MiB response cap, including line numbers and any truncation marker. A truncated response does not qualify as a completed range.

Exploration is governed by Laya/JEV-Mem evidence sufficiency and stagnation detection rather than a fixed 20-request ceiling or automatic stagnation handoff (`#59`). Duplicate MAP reads stay bounded (`<=2` attempts / `<=4` requests) and halt with a specific blocker in `explore` if insufficient. `create_tests` retains its 20-request saturation ceiling (`checkPhaseRequestBudget`), while `explore` and `diagnose` honor operator-configured `resource_limits` without authorizing completion. Normal and fallback compaction (`lib/compact.mjs`) preserve the `DIAGNOSE:` handoff, original user task, diagnostic question, and source evidence without arbitrary 3,000/6,000/10,000-char caps.

`lib/explore.mjs` owns transient conversation caches for the explore phase. `lib/tools.mjs` manages the per-phase duplicate-read caches for diagnose and create_tests. Legal reentry and terminal reset clear them without deleting Jev observations. Native and manual tool instructions use phase filtering. Both provider loops reread phase state between calls.

## Approval and commit

Plan approval and final fix confirmation require affirmative operator input. Missing input capability denies authorization. The pipe CLI also denies implicit approval in noninteractive mode. `/done` checks its protected transition before Git staging; its commit includes the approved issue reference. Transition, staging and commit errors are reported as actual failures.

## Behavioral verification

The acceptance specification and complete executable mapping are in [`../tests/acceptance-36-37.md`](../tests/acceptance-36-37.md). Tests mock external providers/controllers while retaining production orchestration, tools, database, memory, subprocess tests and checkers. The optional fetch fixture verifies provider Request/Response parsing, not localhost socket behavior or live model quality.
