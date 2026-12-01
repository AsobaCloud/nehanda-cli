# Issue #0059: fix: evidence-driven exploration and reliable autonomous diagnosis
Status: open
Created: 2026-11-30T15:27:00Z
Reopened: 2026-12-01T02:45:00Z (real-model validation required)
Acceptance revision: 2026-12-01

## Observed Behavior

The original issue concerned diagnosis receiving summaries instead of source evidence. Commits `e83d8428`, `eb14a76a` and `a2cc1bf7` changed the prompt and added tests, but subsequent real-model runs still failed to complete diagnosis. The current working-tree snapshot also restricts validation to the same 3,000-character excerpts. The issue remains open.

## Expected Behavior

For a task with accessible evidence, the harness autonomously gathers enough current, task-relevant evidence to answer the diagnostic question, preserves it across the handoff, facilitates a correct evidenced diagnosis and advances to issue creation. Exploration is governed by evidence sufficiency and knowledge progress, not request count. The diagnosis question remains: “Based on the gathered evidence, what are the core reasons why the requested state in the prompt is not reflected in the current state and what would need to be done to get there?”

## Evidenced Diagnosis (uploaded working-tree snapshot)

| Contract / documentation | Implementation | Discrepancy |
| --- | --- | --- |
| `AGENTS.md`, §2 Explore; `docs/sdlc-architecture.md:9–11,37–43` | `lib/orchestrate.mjs:959–1032` (`exploreGateAnthropic`, `exploreGateOpenAICompat`); `lib/workflow.mjs:394–408` (`canTransition`) | Both gates record completion even with no extracted files; transition checks only event existence. Termination is conflated with sufficiency. |
| `docs/MAP.md:338`; `tests/acceptance-36-37.md:28` | `lib/orchestrate.mjs:1522–1561` (`checkPhaseRequestBudget`) | Fixed 20-request ceiling stops productive exploration and permits forced handoff. This prior requirement is superseded below. |
| `docs/sdlc-architecture.md:39`; `docs/MAP.md:337` | `lib/orchestrate.mjs:290–342,773–874` (`buildDiagnoseUserMessage`, `extractFilesRead`, `extractFilesReadForDiagnose`) | Arbitrary 3,000/6,000-character caps and path-only deduplication discard evidence, including later targeted ranges. |
| `docs/sdlc-architecture.md:37–43`; `docs/MAP.md:338` | `lib/compact.mjs:302–443` (`truncateOversizedOutput`, `truncateTrailingPayloads`, `buildJevSystem2Messages`) | Additional truncation and default context budget can discard assembled diagnosis evidence before dispatch. |
| `docs/sdlc-architecture.md:27` | `lib/orchestrate.mjs:150–161,1033–1080`; `lib/issues.mjs:68–79` (`reportSections`) | System prompt and parser disagree on Evidence heading; validation independently reconstructs truncated evidence rather than using dispatched evidence. |
| `docs/sdlc-architecture.md:21,27`; `AGENTS.md`, §2 | `lib/orchestrate.mjs:1941–2084` (both SDLC loops) | Failed diagnosis breaks the orchestration loop without autonomous correction. |

## Acceptance Criteria

All criteria are open pending fresh execution against the revised contract. Each criterion below is a Given/When/Then behavioral requirement, not a prescribed implementation.

### Exploration

- [ ] AC-E1 — **Evidence sufficiency:** Given a task and absent, unrelated, stale or partial evidence, when exploration attempts to complete (including a model completion declaration), then the gate rejects advancement, records the specific unmet evidence requirement and continues targeted retrieval where possible. Given sufficient current evidence addressing the requested state, observed state and relevant dependencies, then the gate records the evidence-backed sufficiency decision and authorizes diagnosis. An event, file count, confidence score or model declaration alone does not qualify.
- [ ] AC-E2 — **Productive exploration:** Given a task requiring more than 20 productive upstream requests, when exploration continues to obtain relevant new evidence, then requests 21 and onward are permitted until sufficiency is established. No fixed request-count ceiling may terminate productive exploration or authorize diagnosis. Exercise both provider paths with at least 25 distinct productive requests, with decisive evidence appearing after request 20.
- [ ] AC-E3 — **Stagnation:** Given repeated exact reads or equivalent searches yielding no new knowledge, when stagnation is detected, then suppress redundant retrieval and reassess evidence sufficiency; advance only if sufficient, otherwise pursue a materially different targeted search or surface a specific blocker while remaining in explore. Preserve the existing duplicate-MAP bound (one successful read, at most two attempts/four requests for the redundant cycle), not an automatic handoff.
- [ ] AC-E4 — **Resource limits and interruption:** Given cancellation, provider failure, inaccessible required evidence or an explicitly configured operator expenditure limit, when execution cannot continue, then retain current evidence, report the actual blocker and remain in explore unless sufficiency was already established and execution is explicitly resumed. No false completion event or automatic diagnose transition. Resume continues the original task and reuses valid evidence. No new expenditure-limit feature is required by this issue.
- [ ] AC-E5 — **JEV parity:** Given sufficient, current, source-grounded JEV evidence, when exploring, then the harness may bypass duplicate filesystem reads and complete exploration with verifiable provenance. Given stale, summary-only, irrelevant or insufficient graph evidence, then retrieve missing evidence. Graph confidence alone cannot authorize handoff; synthetic text is not verbatim source evidence.

### Evidence handoff

- [ ] AC-1 — **Source evidence:** Given completed exploration, when diagnosis begins, then the actual relevant successful tool evidence is available to the model, not just LLM summaries. Include supported source types needed by the task (Read, Grep/Glob findings and applicable read-only MCP/JEV evidence); distinguish observations, summaries and source excerpts.
- [ ] AC-2 — **Preservation:** Given relevant evidence beyond characters 3,000, 6,000 or 10,000, or in later successful ranges of the same file, when the final provider request is assembled, then all task-essential evidence is retained with source/range/version provenance. No arbitrary per-file or per-message character cap may discard necessary evidence. If it exceeds the effective configured model context budget, select/retrieve relevant ranges or stage evidence processing while preserving the full evidence store; do not authorize a diagnosis without sufficient usable evidence. Exercise normal and fallback compaction and both provider formats.
- [ ] AC-3 — **Task fidelity:** Given the original user task, when diagnosis is dispatched or retried, then the request contains that task and the core diagnostic question above. Context compaction, retry instructions and unrelated prior tasks cannot replace them.

### Diagnosis

- [ ] AC-4 — **Grounded validation:** Given a substantively correct diagnosis of a known discrepancy citing actual task-scoped source evidence made available to the model, when the gate validates it, then accept and record the diagnosis with resolvable provenance. Given fabricated, stale, unrelated or ambiguous citations, absent causal support or unresolved root cause, then reject. Validation and dispatch must share the authoritative evidence record; no synthetic truncation marker or arbitrary length threshold qualifies as evidence. Verify causal correctness with known-answer fixtures and negative controls, not just presence of fields.
- [ ] AC-8 — **Consistent response contract:** Given the prescribed system and user instructions, when the model follows either or uses semantically equivalent unambiguous headings/citation formatting, then the parser accepts valid substantive content. Reject missing or contradictory required fields. The harness owns deterministic presentation; reasoning traces are not diagnosis content. Reasoning-capable provider responses must be handled without requiring unsupported provider options or disabling reasoning as a condition of acceptance.
- [ ] AC-7 — **Autonomous correction:** Given sufficient evidence and an empty, incomplete, malformed or incorrectly cited diagnosis, when validation fails, then provide the model specific actionable feedback, retain the task and evidence and autonomously retry without operator reformatting. Repeated no-progress or an actual resource/provider blocker ends with a specific recoverable status in diagnose, not success. If diagnosis reveals a genuinely new dependency that could not reasonably have been identified during exploration, use the legal diagnose→explore edge with that evidence requirement; this is not a substitute for AC-E1. Both provider loops must honor transition return values and report the actual persisted state.
- [ ] AC-9 — **Task isolation:** Given a second task in the same conversation, when gates evaluate sufficiency or diagnosis, then prior task completion events and unrelated citations cannot authorize progression; reuse only demonstrably relevant and current durable evidence.

### Operational acceptance and safety

- [ ] AC-6 — **Live-model acceptance:** Given the actual production CLI, Nemotron via OpenRouter and a known-answer repository task, when one operator-initiated SDLC run starts, then it autonomously completes exploration, emits a substantively correct evidence-grounded diagnosis and reaches create_issue without pre-seeded gate events, scripted model responses, manual phase advancement or operator formatting intervention. Repeat with a cross-file/late-evidence task and an additional supported model; capture dispatched requests, final response, provenance, state transitions, request counts and any recovery. A provider outage is a blocker, not a pass. All required cases must pass before closure; no numerical model-wide success claim is implied.
- [ ] AC-10 — **Regression integrity:** Given the original end-to-end SDLC contract, when running the revised tests, then exploration, diagnosis and issue creation execute through the production orchestration path before reaching create_tests; the original anti-cheat property remains enforced. A separately seeded create_tests unit test cannot replace this end-to-end scenario. Mock providers may exercise deterministic positive and negative paths but cannot satisfy AC-6. Restore prior coverage, revise only explicitly superseded requirements and preserve unrelated tests.
- [ ] AC-5 — **Safety and approval:** Given genuine assertion RED established before implementation, when the approved fix is verified, then the original revised regression tests pass unchanged, all three repository safety checkers pass and changed-production branch coverage is at least 70%, with current execution provenance. Require operator confirmation before closure/commit.

### Visual work feedback continuity (#59 / #23 regression)

- [ ] AC-VF1 — **Continuous spinner lifecycle across all requests, retries, and providers:** Given any SDLC or idle turn on OpenAI-compatible or Anthropic providers across multi-iteration tool loops, autonomous `explore`/`diagnose`/`planning` retries, summarization turns, and phase transitions, when an upstream LLM call is in flight, then live work status (`io.spinner.start` / `io.spinner.update`) is active with a descriptive non-`'Thinking'` work label and never stays silently stopped after an earlier response or tool call.
- [ ] AC-VF2 — **Live streaming reasoning and buffered-turn progress:** Given buffered SDLC phase responses on OpenAI-compatible or Anthropic streams, when tokens arrive via `delta.reasoning`/`delta.reasoning_content`, inline `<think>...</think>` tags inside `delta.content`, Anthropic `thinking_delta`, buffered `text_delta`/`delta.content`, or `input_json_delta`/`tool_calls`, then `io.spinner.update(...)` reports live progress without leaking `<think>` traces into stored/gate text.
- [ ] AC-VF3 — **Entrypoint parity (`bin/nehanda-ui.mjs`, `bin/agent.mjs` Ink/`lib/app.mjs`, `bin/agent.mjs` pipe/`lib/ui.mjs`):** Given any CLI entrypoint or adapter, when orchestrator progress callbacks (`spinner.start`, `spinner.update`, `spinner.stop`, `onToolStart`, `onToolResult`) fire, then active spinner labels render and update cleanly without prematurely turning off turn loading before completion (`io.ask` still yields cleanly per `#18`), and transient token counters do not overwrite sticky phase/tool labels.
- [ ] AC-VF4 — **Regression safety invariants:** Given `#18`, `#22`, `#23`, `SP-1`, and `SP-2` contracts, when restoring continuous feedback, then permission prompts still suppress the spinner, `Thinking` random-verb spitfire does not return, and initial turn-start `Analyzing…` behavior stays intact.

## Behavioral test mapping (required; not yet executed)

| Scenario | Criteria | Test location / scope |
| --- | --- | --- |
| Insufficient vs sufficient evidence; false completion declaration; denied transition | E1, E5, 9 | `tests/unit/test-diagnose-phase-gate-behavioral.mjs`; `tests/integration/test-explore-gate-boundary_behavioral.mjs` |
| More than 20 productive requests, decisive evidence late | E2 | `tests/integration/test-explore-jev-mem-integrated-behavioral.mjs`, revised IJ-4 |
| Repeated MAP, alternative retrieval, no-progress blocker | E3 | `tests/integration/test-explore-loop-bounded-behavioral.mjs`; integrated JEV suite |
| Interruptions/resume and resource constraints | E4, 7 | integrated JEV suite and diagnosis integration suite |
| Range and provenance retention, actual final provider payload, compaction/fallback, original task | 1, 2, 3, 9 | `tests/unit/test-diagnose-phase-receives-evidence_behavioral.mjs`; diagnosis integration suite |
| Citation and heading controls, correct/incorrect causal findings, reasoning/final response, retry | 4, 8, 7 | `tests/unit/test-diagnose-gate-validation_behavioral.mjs`; `tests/integration/test-diagnose-phase-behavioral.mjs` |
| Live OpenRouter and additional supported model | 6 | Extend existing real-provider harness/integration infrastructure; exact test filenames selected in test creation |
| Original autonomous E2E path and anti-cheat | 10 | `tests/integration/test-sdlc-e2e-comprehensive-behavioral.mjs`; canonical lifecycle suite |
| Safety, coverage, RED/GREEN identity and approvals | 5 | Existing canonical safety and lifecycle suites |

## Contract supersession

For exploration, replace the #37 hard fallback budget and forced-handoff clauses in the #36/#37 acceptance contract, including IJ-4 and corresponding manifest descriptions, with AC-E1–E5 above. The old 20-request and automatic stagnation-handoff requirements are explicitly removed. Preserve duplicate retrieval controls, phase tool ownership, JEV durability, downstream phase authorization and all unrelated acceptance requirements. Diagnosis/create_tests resource policies outside this scope are not silently changed; exploration state must not disable their independent protections. Historical test results remain historical, not evidence of revised acceptance.

## Verification Evidence

- RED (2026-12-01, visual-feedback continuity suite): `tests/unit/test-visual-feedback-continuity_behavioral.mjs` — scenarios `VF-1b & VF-2b (Anthropic)` failed. Expected ≥5 Anthropic requests, observed 0; phase ended at `create_issue`; diagnose phase did not accept diagnosis.
- Fix (approved slice, applied to `lib/orchestrate.mjs`): `makeAnthropicClient(cred, fetchImpl = globalThis.fetch)` now passes injectable `fetch` to Anthropic client constructors; call site passes `rt?.fetch ?? globalThis.fetch`. Removed mid-stream spinner stop on `content_block_start` tool_use in `runAnthropicPhase` (VF-1b/VF-2b: keep spinner live across the turn; stop only at turn end/error).
- GREEN (2026-12-01): visual feedback suite GREEN (5/5); diagnose-phase suites GREEN (evidence: 5 passed; gate validation: 4 passed); all three repository safety checkers passed.
- Pending: clean final broad behavioral batch run (previous run timed out at 300s); changed-production branch coverage ≥70% with current execution provenance; live-model acceptance (AC-6) with `OPENROUTER_API_KEY`; operator confirmation before closure/commit.

## Current status (updated 2026-12-01)

Working tree on `codex/61-read-range-cache` @ `4d718ea6` with uncommitted diagnose/visual-feedback fixes. Issue remains open pending: final clean broad behavioral batch, branch coverage ≥70%, live-model validation, and operator confirmation.
