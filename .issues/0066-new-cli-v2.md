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
| AC-01 | `v2/tests/issue66-ac-01.behavioral.mjs` |
| AC-02 | `v2/tests/issue66-ac-02.behavioral.mjs` |
| AC-03 | `v2/tests/issue66-ac-03.behavioral.mjs` |
| AC-04 | `v2/tests/issue66-ac-04.behavioral.mjs` |
| AC-05 | `v2/tests/issue66-ac-05.behavioral.mjs` |
| AC-06 | `v2/tests/issue66-ac-06.behavioral.mjs` |
| AC-07 | `v2/tests/issue66-ac-07.behavioral.mjs` |
| AC-08 | `v2/tests/issue66-ac-08.behavioral.mjs` |
| AC-09 | `v2/tests/issue66-ac-09.behavioral.mjs` |
| AC-10 | `v2/tests/issue66-ac-10.behavioral.mjs` |
| AC-11 | `v2/tests/issue66-ac-11.behavioral.mjs` |
| AC-12 | `v2/tests/issue66-ac-12.behavioral.mjs` |
| WG-01 | `v2/tests/issue66-wg-01.behavioral.mjs` |
| WG-02 | `v2/tests/issue66-wg-02.behavioral.mjs` |
| WG-03 | `v2/tests/issue66-wg-03.behavioral.mjs` |
| WG-04 | `v2/tests/issue66-wg-04.behavioral.mjs` |
| WG-05 | `v2/tests/issue66-wg-05.behavioral.mjs` |
| WG-06 | `v2/tests/issue66-wg-06.behavioral.mjs` |
| WG-07 | `v2/tests/issue66-wg-07.behavioral.mjs` |
| WG-08 | `v2/tests/issue66-wg-08.behavioral.mjs` |
| WG-09 | `v2/tests/issue66-wg-09.behavioral.mjs` |
| WG-10 | `v2/tests/issue66-wg-10.behavioral.mjs` |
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
