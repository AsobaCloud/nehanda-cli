# Issue #0059: fix: diagnose phase receives LLM summaries instead of actual file content for evidence citation
Status: open
Created: 2026-11-30T15:27:00Z

## Observed Behavior
In the SDLC workflow, when the phase transitions from `explore` to `diagnose`, the model receives only LLM-generated summaries (4-6 sentences per file) via `buildDiagnoseUserMessage(summaries, userRequest)`. The system prompt for `diagnose` phase explicitly demands:
- "Under Evidence, give one verbatim tool-output line per bullet"
- "If root cause remains unknown, say so and continue diagnosis"

However, the model has no access to the actual file content it read during exploration — only the summaries. This forces the model to either:
1. Hallucinate "verbatim" lines that don't exist in the summaries
2. Repeatedly call tools (Read, Glob, Grep, analyze) to re-read files it already read, creating a loop

This was observed in transcript14.rtf and transcript15.rtf where the model got stuck in `diagnose` phase making repeated `analyze` calls instead of synthesizing a diagnosis.

## Expected Behavior
The diagnose phase should receive the actual file content (or relevant excerpts) from the exploration phase so the model can:
1. Cite exact verbatim lines from the code as evidence
2. Identify specific code/configuration discrepancies causing the gap
3. Answer the diagnostic question directly: based on gathered evidence, what are the core reasons why the requested state in the prompt is not reflected in the current state and what needs to be done to get there

## Evidenced Diagnosis
- **Dual Citation (User Message Content)**: [lib/orchestrate.mjs:284-287](file:///Users/shingi/Workbench/nehanda-cli/lib/orchestrate.mjs#L284-L287) shows `buildDiagnoseUserMessage(summaries, userRequest)` receives only `summaries` — the output of `summarizeFilesAnthropicForTask` / `summarizeFilesOpenAICompatForTask` which are 4-6 sentence LLM-generated summaries per file.
- **Dual Citation (System Prompt Demand)**: [lib/orchestrate.mjs:155-160](file:///Users/shingi/Workbench/nehanda-cli/lib/orchestrate.mjs#L155-L160) the `diagnose` phase system prompt demands "Under Evidence, give one verbatim tool-output line per bullet" but the model never receives the tool outputs.
- **Dual Citation (Actual File Content Available)**: [lib/orchestrate.mjs:722-770](file:///Users/shingi/Workbench/nehanda-cli/lib/orchestrate.mjs#L722-L770) `extractFilesRead` returns actual file content (capped at 6000 chars per file) from `tool_result` transcript entries, but this is only used for summarization, not passed to the diagnose phase.

## Acceptance Criteria
- [ ] AC-1: `buildDiagnoseUserMessage` receives `filesRead` (actual file content) instead of `summaries`
- [ ] AC-2: The diagnose phase user message includes the actual file content/excerpts so the model can cite verbatim lines
- [ ] AC-3: The diagnose phase user message explicitly asks: "Based on the gathered evidence, what are the core reasons why the requested state in the prompt is not reflected in the current state and what would need to be done to get there?"
- [ ] AC-4: The model can cite exact lines from the provided file content in the Evidence section
- [ ] AC-5: All repository safety checkers pass (`js-safety-checker.cjs`, `shell-safety-checker.sh`, `python-safety-checker.py`)

## Verification Evidence
- Test file: (to be created in Phase 4)
- Executed: (to be executed in Phase 4)
- Result: (to be confirmed RED)

## Implementation Plan

### 1. Files & Exact Line Modifications

#### A. `lib/orchestrate.mjs`
- **Line 284-287**: Modify `buildDiagnoseUserMessage` signature from `(summaries, userRequest)` to `(filesRead, userRequest)` and update implementation to include actual file content excerpts (capped at ~3000 chars per file) in the user message
- **Line 874**: Change call from `buildDiagnoseUserMessage(summaries, userRequest)` to `buildDiagnoseUserMessage(filesRead, userRequest)`
- **Line 911**: Change call from `buildDiagnoseUserMessage(summaries, userRequest)` to `buildDiagnoseUserMessage(filesRead, userRequest)`

### 2. Given-When-Then Behavioral Specification & Coverage Matrix
- **T-59-1 (AC-1)**: Given a conversation transitioning from `explore` to `diagnose`, when the diagnose phase begins, then the user message contains actual file content from `filesRead` (not summaries).
- **T-59-2 (AC-2)**: Given file content in the diagnose user message, when the model responds with Evidence section, then it can cite verbatim lines from the provided file content.
- **T-59-3 (AC-3)**: Given a task requiring diagnosis, when the diagnose phase user message is rendered, then it explicitly asks "Based on the gathered evidence, what are the core reasons why the requested state in the prompt is not reflected in the current state and what would need to be done to get there?"

**Test File**: `tests/unit/test-diagnose-phase-receives-evidence_behavioral.mjs` (to be created)

### 3. Minimal Implementation Strategy & Regression Risks
- The `filesRead` array already contains `{ path, content, header }` from `extractFilesRead` — no new data extraction needed
- Capping at 3000 chars per file prevents context window overflow while preserving sufficient evidence for citation
- The `summaries` variable is still computed and persisted for planning phase reuse (via `upsertSummary`) — no loss of existing functionality
- Risk: Larger user message size in diagnose phase — mitigated by 3000 char cap and typical exploration reading 3-5 files