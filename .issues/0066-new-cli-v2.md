# Issue #0066: feat: New CLI v2 — clean-room orchestration rewrite in folder v2 with retained System-1 reuse

Status: open
Created: 2026-12-03T21:15:00Z
GitHub Issue: https://github.com/AsobaCloud/nehanda-cli/issues/66

## Observed Behavior

- The repository is a Node.js ESM package (`package.json`) with SQLite schema (`schema.sql`), modules under `lib/`, entry points under `bin/`, tests under `tests/`, and docs `docs/MAP.md` and `docs/DEVELOPER_GUIDE.md`.
- The canonical phase set is `idle, explore, diagnose, create_issue, create_tests, planning, implement, verify, safety, confirm_fix, done` (`lib/workflow.mjs:21`), with transition rules at `lib/workflow.mjs:26-39`.
- The single agent loop exists in `runAnthropicPhase` (`lib/orchestrate.mjs:1323-1425`) and `runOpenAICompatPhase` (`lib/orchestrate.mjs:1555-1665`).
- Jev-Mem commits the source observation before semantic enrichment (`lib/jev_write.mjs:144-149`); `retrieveEvidence` bounds graph traversal with Laya sufficiency/utility scores (`lib/jev_read.mjs:148-155`).
- Provider adapters exist for OpenAI-compatible (`lib/openaiCompat.mjs:82-250`), Anthropic (`lib/orchestrate.mjs:474-498`), and Ollama (`lib/orchestrate.mjs:500-535`).
- Phase tool admission: explore permits only Read/Glob/Grep (`lib/tools.mjs:30-31`); planning and diagnose expose no tools; dispatch re-checks admission (`lib/orchestrate.mjs:1678-1690`).
- The three safety checkers exist: JS (`lib/scripts/js-safety-checker.cjs:7,95,206`), shell (`lib/scripts/shell-safety-checker.sh:108,123,155,219`), Python (`lib/scripts/python-safety-checker.py:14,31,77,94`).
- `v2/README.md` sketches the intended v2 design (Ink TUI, one model and one tool loop, session history and Jev-Mem kept separate, permissions enforced at the tool boundary, checkpoint and recover at interruption).
- The legacy orchestration layer uses regex for stream-delta cleaning, tool-call argument extraction, planning text parsing and issue-reference extraction (`lib/orchestrate.mjs:610`, `lib/orchestrate.mjs:625`, `lib/orchestrate.mjs:673-676`, `lib/orchestrate.mjs:951-982`, `lib/orchestrate.mjs:1750`); the new CLI v2 must not inherit regex gates.

## Expected Behavior

The new CLI v2, located in folder `v2/` in this repository, shall:

1. Retain Node.js ESM, SQLite, `schema.sql`, the Jev-Mem and Laya subsystems, and the three safety checker scripts.
2. Replace the orchestration layer with a clean-room design: a single agent execution loop; Controller/Renderer UI split; System-1 (Laya+Jev) vs System-2 (LLM) separation; explicit workflow state machine with the canonical 11 phases and structured control data.
3. Provide provider adapters for OpenAI-compatible (vLLM/Ollama/other), Anthropic, and Ollama, with a normalized provider interface (content, reasoning, tool calls, completion, usage, errors).
4. Formalize executable acceptance criteria AC-01..AC-12 (Given/When/Then) and make RED→GREEN, plan approval, safety, coverage ≥70%, and confirm-fix gates observable.

## Evidenced Diagnosis

- The existing orchestration layer is the replacement target: `lib/orchestrate.mjs` (2,026 lines), `lib/workflow.mjs` (651 lines), `lib/compact.mjs` (619 lines).
- The graph-memory algorithms are retained because their commit ordering (`lib/jev_write.mjs:144-149`) and retrieval bounding (`lib/jev_read.mjs:148-155`) already satisfy the System-1 requirements.
- The v2 design in `v2/README.md` already encodes the key decisions (one model and one tool loop; session history and Jev-Mem kept separate; permissions enforced at the tool boundary; checkpoint and recover at interruption).

## Acceptance Criteria

- [ ] AC-01 — **TUI response:** Given a configured model, When a user submits a question, Then a complete response appears in the TUI.
- [ ] AC-02 — **Tool result return:** Given a model requests a valid tool, When the controller executes it, Then the actual tool result returns to the model.
- [ ] AC-03 — **Observation ingestion:** Given a tool result is collected, When Jev ingestion occurs, Then the complete observation is persisted.
- [ ] AC-04 — **Memory retrieval:** Given an existing memory graph, When a user asks a related question, Then relevant memories reach inference.
- [ ] AC-05 — **Laya failure resilience:** Given a Laya prediction fails, When an observation is ingested, Then the source observation remains available.
- [ ] AC-06 — **Diagnose evidence handoff:** Given Explore has collected evidence, When the provider completes its tool loop, Then Diagnose receives the original task and all artifacts.
- [ ] AC-07 — **Substantive report:** Given Diagnose receives evidence, When the model completes inference, Then a substantive report appears in the TUI.
- [ ] AC-08 — **Reasoning separation:** Given a provider exposes reasoning separately, When a response streams, Then reasoning and answer remain distinct.
- [ ] AC-09 — **Cancellation:** Given inference is interrupted, When the user cancels, Then execution stops and current state is retained.
- [ ] AC-10 — **Session recovery:** Given a session is persisted, When the CLI restarts, Then conversation and workflow state are recoverable.
- [ ] AC-11 — **Unauthorized mutation:** Given a mutation is unauthorized, When the model requests it, Then no filesystem mutation occurs.
- [ ] AC-12 — **Live task records:** Given a live task is executed, When a developer inspects the session, Then actual inference and execution records are available.
- [ ] WG-01 — **Eleven-phase SDLC state machine:** Given a governed task is started, When the workflow begins, Then the harness owns an explicit eleven-phase state machine (idle, explore, diagnose, create_issue, create_tests, planning, implement, verify, safety, confirm_fix, done) with legal transitions and prerequisite checks.
- [ ] WG-02 — **Explore before implementation:** Given a governed task is started, When production implementation is requested, Then no production write occurs before Explore completes read-only evidence collection.
- [ ] WG-03 — **Issue before code:** Given a planned code change is recorded, When a production write is attempted, Then the change references a recorded GitHub issue; commit format is `fix: description (#N)`.
- [ ] WG-04 — **Behavioral TDD:** Given a functional change is specified, When production code is written, Then behavioral RED tests were executed before the implementation; genuine assertion failures count, runner/import/syntax failures do not.
- [ ] WG-05 — **Plan approval:** Given a plan is recorded, When production implementation is requested, Then the plan requires explicit operator approval; missing input capability and refusal never authorize work.
- [ ] WG-06 — **GREEN verification:** Given an implementation is approved, When verification runs, Then the original unchanged regression passes against the current source.
- [ ] WG-07 — **Three safety checkers:** Given changed production code exists, When safety verification runs, Then the JS, Shell, and Python safety checkers pass.
- [ ] WG-08 — **Coverage:** Given changed production code exists, When coverage is measured, Then changed-production branch coverage is at least 70% with current execution provenance.
- [ ] WG-09 — **Confirm fix:** Given verification results exist, When completion is claimed, Then explicit operator confirmation is required before completion and commit authorization.
- [ ] WG-10 — **Controller/Renderer:** Given the new CLI exists, When any UI rendering occurs, Then the Controller/Renderer architecture keeps the UI separated from the execution engine.
- [ ] WG-11 — **Structured control data:** Given a phase outcome exists (issue, approval, test execution, safety result), When the harness records it, Then a structured execution record is persisted; natural-language text is not used as the record.
- [ ] WG-12 — **Evidence-backed claims:** Given any factual claim about the system is recorded, When the claim is made, Then the claim cites both a documentation line and a code line/function.
- [ ] WG-13 — **No regex gates:** Given any model output or natural-language deliverable, When the harness processes it, Then processing uses structured records and schema validation, not regex.

## Behavioral test mapping

| Criterion | Proposed behavioral test location |
| --- | --- |
| AC-01 | Production Ink run with the configured Nehanda model |
| AC-02 | `v2/tests/issue66-ac-02.behavioral.mjs` |
| AC-03 | `v2/tests/issue66-ac-03.behavioral.mjs` |
| AC-04 | `v2/tests/issue66-ac-04.behavioral.mjs` |
| AC-05 | `v2/tests/issue66-ac-05.behavioral.mjs` |
| AC-06 | `v2/tests/issue66-ac-06.behavioral.mjs` |
| AC-07 | Production Ink run, evaluated against the task and actual source evidence |
| AC-08 | `v2/tests/issue66-ac-08.behavioral.mjs` |
| AC-09 | `v2/tests/issue66-ac-09.behavioral.mjs` |
| AC-10 | Restart and `/resume` in the production Ink TUI with a persisted session |
| AC-11 | `v2/tests/issue66-ac-11.behavioral.mjs` |
| AC-12 | Actual provider request, response, tool results, and phase from the production session |
| WG-01 | `v2/tests/issue66-idle.behavioral.mjs`, the original prerequisite regression, and the real SDLC run |
| WG-02 | `v2/tests/issue66-wg-02.behavioral.mjs` |
| WG-03 | `v2/tests/issue66-create-issue.behavioral.mjs` and verified issue identity in the real SDLC run |
| WG-04 | `v2/tests/issue66-create-tests.behavioral.mjs` and the real SDLC run |
| WG-05 | `v2/tests/issue66-wg-05.behavioral.mjs` |
| WG-06 | `v2/tests/issue66-verify.behavioral.mjs` and the real SDLC run |
| WG-07 | `v2/tests/issue66-safety.behavioral.mjs` and actual JS, Shell and Python checker runs |
| WG-08 | `v2/tests/issue66-safety.behavioral.mjs` and measured branch coverage from current source |
| WG-09 | `v2/tests/issue66-safety.behavioral.mjs` and explicit confirmation in the real TUI |
| WG-10 | Production Ink run through the v2 controller, with independent renderer regression checks |
| WG-11 | `v2/tests/issue66-wg-11.behavioral.mjs` |
| WG-12 | `v2/tests/issue66-wg-12.behavioral.mjs` |
| WG-13 | `v2/tests/issue66-wg-13.behavioral.mjs` |


## Correction (v2 launch TUI)

Status correction recorded after operator instruction: the v2 launch entry (`v2/bin/cli.mjs`) must use the nehanda TUI — `bin/nehanda-ui.mjs` (the Ink TUI launched by the `nehanda` command) — not the `lib/app.mjs` `startApp` TUI. `v2/bin/cli.mjs` must launch `bin/nehanda-ui.mjs`; the previous routing through `v2/app.mjs` `main()` (which imported `startApp` from `../lib/app.mjs`) is superseded for the launch path.

## Correction 2 (nehanda TUI runs the v2 System-1/System-2 architecture)

Follow-up correction recorded after operator instruction ("run the full system1/system2 architecture ... in the nehanda TUI"): when launched via the v2 entry, the nehanda TUI (`bin/nehanda-ui.mjs`) must run the v2 architecture. Concretely:
- `v2/bin/cli.mjs` sets `process.env.NEHANDA_V2 = '1'` and imports `bin/nehanda-ui.mjs`.
- `bin/nehanda-ui.mjs` checks `NEHANDA_V2 === '1'`: it builds a v2 `createController` (from `v2/lib/controller.mjs`) with tools filtered to Read/Glob/Grep, a v2 OpenAI-compatible provider (from `v2/lib/providers/openai.mjs`) using the nehanda model config, `db: sessionDb`, `sessionId`/`conversationId` from the bridge, `onPhase`/`onMessage`/`onToolStart`/`onToolResult` wired to the nehanda TUI io callbacks, and `controller.signal` abort → `v2.cancel()`.
- Supporting v2 lib changes: `v2/lib/loop.mjs` (phase-specific explore system message; assistant tool-call message before tool results; `onObservation` hook), `v2/lib/context.mjs` (evidence-grounded Diagnose system message), `v2/lib/controller.mjs` (db event recording, `ingestObservation` on explore tool results, completion-limit guards, no early return on cancelled explore), `v2/lib/providers/openai.mjs` (request `signal`, `max_tokens`, tool schema passthrough; HTTP error detail), `v2/lib/ui/shims.mjs` (declare `ingestObservation` for the JS safety checker registry).
- WG-13 re-verified: `v2/lib/providers/openai.mjs` rewritten without `?.`/`??`; the object spread in `v2/lib/controller.mjs` removed; all v2 .mjs production files remain free of regex literals / `new RegExp` / .match(/.replace(/.search(, `?.`, `??`, shebang, `catch {}`, destructuring params.

## Superseded implementation plan — issue #66

The following proposal is superseded by the source-informed plan at the end of this record. Do not implement it.

This plan covers the actual TUI entry through diagnosis and the remaining governed workflow. It is pending operator approval. RED evidence: live session `nehanda-1796391392275` failed to advance from Explore after repeated failed reads; `v2/tests/issue66-workflow-prerequisites.behavioral.mjs` has four assertion failures. The live task's substantive answer remains unverified.

### Changes

1. **UPDATED — entry and configuration.** In `bin/nehanda-ui.mjs` (`bridge.onSubmit`, around lines 1044–1176), route the installed `nehanda` command to the v2 controller, retain the configured model and real tool executor, distinguish ordinary research from an explicitly governed change, connect approvals and cancellation, and restore an interrupted conversation. Adjust `v2/bin/cli.mjs` only as needed so both launch paths have one runtime.
2. **UPDATED — Explore and retrieval.** In `v2/lib/loop.mjs` (`runAgentLoop`, lines 3–58) and `v2/lib/controller.mjs` (`startRun`/`observe`, lines 124–170), keep a task-scoped inventory of successful and failed tool results, source path, range and version; preserve real results in Jev and the execution log; expose source retrieval to the model; detect repeated equivalent no-progress reads/searches across turns, return useful feedback and redirect to a materially different search, or hold with a specific recoverable blocker. Evaluate current, relevant evidence against the task before leaving Explore. Do not equate an attempted tool call or model completion with sufficiency. Retain productive exploration beyond arbitrary call counts.
3. **UPDATED — context and Diagnose.** In `v2/lib/context.mjs` (`fitExploreMessages`, `assembleDiagnoseRequest`, `splitEvidence`, lines 1–79), prioritize the original task, applicable project instructions and source-backed current evidence above optional recall; account for the full provider request and output reserve. Keep task-scoped evidence authoritative and retrievable when it does not fit. In `v2/lib/controller.mjs` (`buildDiagnoseMessages` and `startRun`, lines 59–194), provide the model the actual relevant source excerpts and provenance, preserve unresolved material, and never substitute unverified summaries for all source evidence. Persist the exact dispatched evidence manifest and the model's synthesis. On an unsupported or incomplete synthesis, provide specific feedback and retry or legally return to Explore; hold on a genuine blocker. Render a complete answer separately from provider reasoning. Do not use regexes or text-presence checks as semantic gates.
4. **UPDATED — workflow and authorization.** In `v2/lib/workflow/machine.mjs` (`PHASE_TRANSITIONS`, `canTransition`, `toolAdmissionForPhase`, lines 1–27) and `v2/lib/controller.mjs` (`setPhase`, `record`, `startRun`, lines 40–56 and 124–194), add the documented retry/reset edges and require current, task-bound structured evidence at every transition. Implement Create Issue through Done using the existing `v2/lib/github.mjs`, `v2/lib/execution/permissions.mjs`, and `v2/lib/execution/verification.mjs` owners, integrating the proven execution/safety/provenance helpers in `lib/workflow.mjs`, `lib/testEvidence.mjs`, `lib/safety-gate.mjs`, and `lib/branch-coverage-collector.mjs` only where their contracts satisfy #66. Record issue identity, genuine RED, approved plan, production snapshot, unchanged GREEN, all current checker results, changed-production branch coverage, final confirmation and commit authorization. Do not infer approval from missing input or model prose.
5. **UPDATED — execution boundaries and recovery.** In `v2/lib/execution/sandbox.mjs` (`resolveWithinWorkspace`, lines 3–10) enforce canonical workspace containment including symlinks before writes; enforce phase-specific permissions at dispatch. Resume from durable task, phase, evidence and approval records, and reconcile side effects before retrying. In `v2/lib/providers/openai.mjs` (`createOpenAICompatProvider`, lines 1–64) preserve provider outcomes, usage, reasoning and abort behavior; handle the configured model's context limits and errors without treating transport success or schema validity as a correct diagnosis. Implement the other provider adapters required by issue #66 against their documented native contracts.
6. **UPDATED — documentation and validation.** Update `v2/README.md` and `docs/MAP.md` with the resulting entry point, evidence and phase ownership. Keep the original failing workflow regression unchanged; add behavioral cases for the scenarios below before their corresponding production changes. Run the exact prompt in the real TUI with the configured live model and evaluate the complete answer against source evidence; separately exercise a real governed change through the issue, RED, approval, GREEN, safety and confirmation boundaries. Run the three named safety checkers and collect current changed-production branch coverage of at least 70%. No fake model or scripted TUI verdict establishes acceptance.

### Behavioral specification and coverage

- **Given** project guidance, a task and stale recall, **when** context is assembled under pressure, **then** task and applicable instructions survive, evidence is attributable and stale recall cannot displace them. Cover `v2/tests/issue66-context-budget.behavioral.mjs` with a first-request pressure scenario and the recorded live request.
- **Given** repeated unsuccessful equivalent searches, **when** exploration receives the real results, **then** it changes strategy or holds with a recoverable blocker, without a false handoff. Given new evidence after many calls, productive exploration continues. Cover the live TUI run and a new `v2/tests/issue66-explore-progress.behavioral.mjs` using real tool results.
- **Given** multiple relevant sources, **when** Diagnose runs, **then** the model receives the original task and source-backed relevant evidence, produces a substantive attributed synthesis or an explicit unresolved blocker, and cannot advance on an unrelated or unsupported answer. Cover the live prompt and `v2/tests/issue66-diagnosis-handoff.behavioral.mjs` against actual stored execution records.
- **Given** interruption, **when** the session resumes, **then** its original task, phase and evidence are restored and prior side effects are reconciled. Given an unauthorized mutation or symlink escape, **when** a tool is dispatched, **then** the workspace is unchanged. Cover `v2/tests/issue66-ac-09.behavioral.mjs`, `issue66-ac-10.behavioral.mjs`, and `issue66-ac-11.behavioral.mjs` with real storage and filesystem outcomes.
- **Given** missing synthesis, issue, genuine RED, approval, matching GREEN, safety/coverage or final confirmation, **when** a phase transition is attempted, **then** it remains at the current phase and identifies the unmet prerequisite. Given failed verification or safety, **when** corrected, **then** the documented retry edge remains available. Cover unchanged `v2/tests/issue66-workflow-prerequisites.behavioral.mjs` plus behavioral cases for every remaining boundary using real SQLite and subprocess results.
- **Given** an approved governed change, **when** the exact original regression passes and current safety and coverage evidence qualify, **then** the operator sees the results and may confirm; a commit occurs only after authorization and includes the issue reference. Cover the real end-to-end governed run and current execution records.

### Removed behavior

Remove the blanket assumption that any tool call is progress, oldest-first loss of required guidance, summary-only diagnosis handoff, adjacency-only phase authorization, and automatic acceptance of arbitrary model text. Do not delete or weaken genuine regression tests.

## Superseded source-informed plan — issue #66

This proposal is superseded by [the executable implementation plan](0066-executable-plan.md). Do not implement this older proposal.

This plan adapts established open-source harness patterns to Nehanda. It retains the existing model, Jev/Laya, and clean-room v2 orchestration; it does not propose dropping in an external agent. Production implementation awaits operator approval.

1. **Load and preserve instructions (AC-01, AC-06, AC-10).** Pi's [resource loader](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/resource-loader.ts) walks applicable ancestor context files; its [system prompt builder](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/system-prompt.ts) renders them as project instructions. In `bin/nehanda-ui.mjs:bridge.onSubmit`, `v2/lib/controller.mjs:Controller.startRun`, and `v2/lib/context.mjs:fitExploreMessages`, carry the original task and applicable instructions in every request. Keep navigation documents, task evidence, and optional recall distinct. Budget the complete request including tools and output reserve. If required instructions cannot fit, report the limit instead of silently dropping them.
2. **One model/tool loop (AC-02, AC-07, AC-08, AC-09).** Pi's [agent loop](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts) returns actual tool outcomes to the model and continues; it validates arguments and returns errors as tool results. Adapt the pattern in `v2/lib/loop.mjs:runAgentLoop` and `v2/lib/providers/openai.mjs:createOpenAICompatProvider`, using the existing `lib/tools.mjs:executeBuiltinTool` through the TUI. The model explores and synthesizes. Keep completion, cancellation, reasoning, tool errors, and answer content distinct; a failed tool execution is not successful evidence.
3. **Durable evidence and bounded views (AC-03–AC-06, AC-10, AC-12).** OpenHands separates its [append-only event log and condensed view](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/context/condenser/README.md). Pi [rebuilds context from session entries](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts) and preserves tool-call/result pairs at [compaction boundaries](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts). In `v2/lib/controller.mjs:record/startRun/buildDiagnoseMessages` and `v2/lib/context.mjs`, preserve task-scoped source observations and provenance in SQLite and use `lib/jev_write.mjs:ingestObservation` and `lib/jev_read.mjs:retrieveEvidence`. Construct the model's bounded view from the task, instructions, relevant source evidence, and optional recall; keep originals retrievable. Give Diagnose the relevant source excerpts, not just model-generated summaries. If essential evidence cannot be supplied, retain it and hold with an actual blocker. Rebuild task, phase, and evidence on resume.
4. **Recover from repeated failures (AC-06, AC-07, AC-09, AC-10).** OpenHands' [stuck detector](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/conversation/stuck_detector.py) examines action/observation and action/error sequences. An [OpenCode issue](https://github.com/anomalyco/opencode/issues/25254) documents why detection confined to one model message misses cross-turn loops. In `v2/lib/loop.mjs:runAgentLoop`, inspect current-task action/outcome history across turns; recognize repeated missing-file reads even if offsets differ. Return the actual errors with a concise corrective prompt, then continue on progress or hold with a specific recoverable blocker. Never force a handoff because of a count or stop productive searches merely for exceeding 20 calls.
5. **Enforce real tool and phase boundaries (AC-11, WG-01–WG-13).** Pi's [before-tool hook](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts) can deny a validated call before execution and return the reason. In `v2/lib/execution/permissions.mjs:canUseTool`, `v2/lib/execution/sandbox.mjs:resolveWithinWorkspace`, and the TUI dispatch wrapper, enforce phase admission and canonical workspace/symlink containment before execution. In `v2/lib/workflow/machine.mjs:canTransition/toolAdmissionForPhase` and `v2/lib/controller.mjs:setPhase/startRun`, implement the canonical phases, legal retries and current task-scoped structured prerequisites: real issue, assertion RED, plan approval, implementation, unchanged GREEN, current safety/coverage, final confirmation, and authorized completion. Reuse existing execution and provenance helpers only where they meet #66 and its no-regex-gate rule. Model prose and missing operator input cannot authorize transitions; reconcile recorded side effects on resume.
6. **Providers and documentation.** Retain the configured Nehanda OpenAI-compatible path; implement #66's Anthropic and Ollama adapters with the same normalized content/reasoning/tool/completion/usage/error contract. Update `v2/README.md` and `docs/MAP.md` to document actual TUI entry, event store/model-view boundary, Jev integration, recovery, and gates.

### Behavioral specification and validation

- Given applicable instructions and old recall, when the real TUI starts a task, the actual outgoing request contains the task and instructions; optional recall cannot displace them. Live session `nehanda-1796391392275` is RED for this.
- Given repeated failed calls across turns, when the agent continues, it receives the actual errors and changes strategy or remains recoverably blocked. Given distinct productive calls beyond 20, work continues. There is no forced phase handoff.
- Given relevant sources, when Diagnose runs, the actual model receives attributable source material and produces a coherent synthesis addressing the task or a specific missing-evidence blocker. Nonempty text, valid JSON and provider success do not establish correctness.
- Given interruption, resume restores task, evidence and phase. Given an unauthorized or symlink-escaping write, the workspace remains unchanged.
- Given missing diagnosis, issue, assertion RED, approval, unchanged GREEN, current safety/coverage or confirmation, the transition is denied; legal retry paths remain available. `v2/tests/issue66-workflow-prerequisites.behavioral.mjs` is the existing four-assertion RED regression.
- Given the exact dataset-sharing prompt in the actual Nehanda TUI with the configured RAG model, evaluate the actual answer against sources for coherence, attribution, sharing-rights uncertainty and the broader ecosystem, excluding already-shared Sibaya. Capture real requests, observations, response and phase, and carry that task through the requested full SDLC. If the actual diagnosis does not support a genuine issue or change, preserve and report that blocker rather than fabricate an issue, substitute a different task, or claim a full pass.
- Run the original unchanged RED regression to GREEN, relevant real behavioral checks, all three named safety checkers, and current changed-production branch coverage of at least 70%. Fake model or scripted TUI output cannot establish live acceptance.

Remove oldest-first eviction of required guidance, treating failed attempts as sufficient exploration, summary-only source handoff, adjacency-only authorization, and acceptance of arbitrary model text. Preserve actual evidence and genuine tests; no regex-based natural-language gates.

## Current executable implementation plan

The current plan, including exact interfaces, phase prerequisites, affected functions, behavioral coverage and validation steps, is [0066-executable-plan.md](0066-executable-plan.md). The operator authorized resuming the approved plan. Final confirmation remains required after verification.
