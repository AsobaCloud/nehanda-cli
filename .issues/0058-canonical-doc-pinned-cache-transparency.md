# Issue #58: fix: core engine prompt immutability, token-budgeted working context, and transparent execution legibility
Status: open
Created: 2026-11-21T16:28:50Z
GitHub Issue: https://github.com/AsobaCloud/nehanda-cli/issues/58

## Observed Behavior
In `transcript7.rtf` (Nehanda-cli) vs `transcript8.rtf` (Goose) on issue #158 in `nyika`:
1. **Core Prompt Missing from Distribution**: `loadInstructions(cwd)` (`lib/instructions.mjs:5-6`) expects an optional `Ona.md` file in the user's workspace directory. The official distribution payload (`scripts/build-artifacts.sh`) does not package `Ona.md`, so running Nehanda in any clean workspace boots with an empty system prompt, leaving the model without identity or core governance rules.
2. **Goal Amnesia & 2-Turn Cliff**: `selectTrailingMessages` (`lib/compact.mjs:190-201`) drops everything older than the last 2 user turns (`turns = 2`), so routine retries, confirmation dialogs, or upstream 429 `continue` prompts immediately purge the initial task prompt and prior tool findings from working memory.
3. **Destructive Tool Output Truncation**: `truncateTrailingPayloads` (`lib/compact.mjs:268-283`) slices tool results at 280 characters (`TOOL_CAP_CHARS = 280`), truncating code files, compiler errors, and stack traces mid-string.
4. **Micro-Truncated Evidence Nodes**: `formatEvidenceBlock` (`lib/compact.mjs:139-143`) cuts retrieved Jev-Mem nodes to 160-character single-line fragments (`slice(0, 160)`), rendering System 1 graph evidence unusable for System 2 reasoning.
5. **Phase-Partitioned Read Cache**: `_EXPLORE_READ_CACHE` (`lib/tools.mjs:281`) partitions deduplication by `${conversationId}:${phase}`, wiping read tracking when transitioning from `explore` to `diagnose` and prompting redundant re-reads.
6. **Opaque Tool UI**: `bin/nehanda-ui.mjs:1114-1128` and `lib/ui.mjs:194-234` truncate tool arguments to 60 characters and flatten outputs into a 120-character single-line preview string.

## Expected Behavior (Based on Established Agent & Cognitive Memory Best Practices)
1. **Built-in Immutable Core Engine Prompt (Goose / Aider / Claude Code Standard)**: Nehanda's core identity, response style, tool rules, and SDLC mandates are hardcoded in the engine binary as an immutable default (`DEFAULT_CORE_PROMPT`). Workspace files (`Ona.md`, `CLAUDE.md`, `AGENTS.md`) serve strictly as optional project-level supplements.
2. **Immutable Task Anchor & Token-Budgeted Working Context (Letta / MemGPT Core Memory)**: The initial user task prompt (`messages[userIdxs[0]]`) is an immutable anchor that is never evicted. Working context is budgeted dynamically against the model's context capacity (e.g. up to 50% of `numCtx`) rather than an arbitrary 2-turn cliff.
3. **Non-Destructive Observation Boundaries (SWE-agent Standard)**: Tool outputs within budget remain at 100% full fidelity. Outputs exceeding 10,000 characters preserve a structured Head (first 40 lines) + Tail (last 80 lines) block with an explicit line omission notice so backtraces and test assertions are never lost.
4. **High-Fidelity Archival Retrieval (Letta Recall Memory Standard)**: Retrieved memory evidence passes complete actionable blocks (up to 1,500 characters per node) rather than 160-character slices.
5. **Unified Conversation Read Deduplication & Invariant Pinning**: The read cache is conversation-scoped across active SDLC phases (`explore`, `diagnose`, `create_tests`). Canonical documents read during execution are pinned into `pinned_context_blocks` verbatim.
6. **Transparent Tool Call Legibility (Goose UI Standard)**: Tool invocations render structured execution cards displaying the tool name, full explicit argument dictionary, and multi-line formatted output block.

## Acceptance Criteria
- [ ] **AC-1 (Immutable Core Engine Prompt)**: `lib/instructions.mjs` exports `DEFAULT_CORE_PROMPT` containing Nehanda's core identity, tool format, and SDLC mandates. `loadInstructions` returns this core prompt as the baseline, appending workspace files if found. The engine prompt is active in every workspace without requiring any disk file.
- [ ] **AC-2 (Immutable Task Anchor & Dynamic Window)**: In `lib/compact.mjs`, `selectTrailingMessages` permanently anchors the initial user task prompt (`userIdxs[0]`) and preserves trailing turns within a token budget (derived from `numCtx`, default 16,000 tokens) rather than dropping history after 2 turns.
- [ ] **AC-3 (Non-Destructive Tool Output Boundaries)**: `truncateTrailingPayloads` in `lib/compact.mjs` preserves tool outputs in full fidelity up to 10,000 characters. Outputs exceeding 10,000 characters preserve structured Head (40 lines) + Tail (80 lines) blocks with an explicit line-omission notice.
- [ ] **AC-4 (High-Fidelity Evidence Delivery)**: In `lib/compact.mjs`, `formatEvidenceBlock` delivers retrieved memory nodes with up to 1,500 characters of actionable content per node without mid-sentence slicing.
- [ ] **AC-5 (Canonical Invariant Pinning & Unified Deduplication)**: In `lib/tools.mjs`, canonical files (`AGENTS.md`, `MAP.md`, `CLAUDE.md`) are automatically pinned into `pinned_context_blocks` via `upsertPinnedContext`, and `_EXPLORE_READ_CACHE` unifies deduplication across `explore`, `diagnose`, and `create_tests` under `ctx.conversationId`.
- [ ] **AC-6 (Transparent Tool Call UI)**: `formatToolCallCard` in `lib/ui.mjs` and `bin/nehanda-ui.mjs` renders full-fidelity tool call cards displaying tool names, complete arguments, and formatted multi-line output blocks.
- [ ] **AC-7 (Safety Checkers)**: All repository safety checkers pass (`js-safety-checker.cjs`, `shell-safety-checker.sh`, `python-safety-checker.py`).


## Implementation Plan

### 1. Files & Exact Line Modifications

#### A. `lib/instructions.mjs`
- **Export `DEFAULT_CORE_PROMPT`**:
  Define Nehanda's built-in core identity, concise response style, tool rules, and TDD/SDLC mandates directly in code so it is baked into the binary distribution.
- **Lines 5-23 (`loadInstructions`)**:
  Return `DEFAULT_CORE_PROMPT` as the mandatory foundation. If optional project files (`Ona.md`, `AGENTS.md`, `CLAUDE.md`) exist in the workspace, append them as supplementary project instructions. The engine never boots with an empty prompt.

#### B. `lib/compact.mjs`
- **Lines 190-201 (`selectTrailingMessages`)**:
  - Permanently anchor the initial user task prompt (`userIdxs[0]`) so it is prepended to the message slice regardless of how many `continue` or status turns occur.
  - Dynamically calculate the turn window based on a token budget (e.g. 50% of `numCtx` or 16,000 tokens) rather than an arbitrary 2-turn cliff.
- **Lines 268-283 (`truncateTrailingPayloads`)**:
  - Adopt SWE-agent standard: tool outputs up to 10,000 characters are preserved at 100% full fidelity without truncation.
  - For outputs exceeding 10,000 characters, apply non-destructive Head (first 40 lines) + Tail (last 80 lines) preservation with an explicit line-omission notice.
- **Lines 139-143 (`formatEvidenceBlock`)**:
  - Expand evidence body delivery from 160 characters to up to 1,500 characters per retrieved node, delivering complete actionable code blocks.

#### C. `lib/tools.mjs`
- **Line 26**: Import `upsertPinnedContext` from `./store.mjs`.
- **Line 281**: Unify `cacheKey` across active SDLC phases:
  `const activeCachePhases = ['explore', 'diagnose', 'create_tests']`
  `const cacheKey = activeCachePhases.includes(phase) ? ctx?.conversationId : `${ctx?.conversationId}:${phase}``
- **Lines 303-307 (`toolRead`)**:
  When reading canonical documents (`AGENTS.md`, `MAP.md`, `CLAUDE.md`), automatically pin them to `pinned_context_blocks` via `upsertPinnedContext(db, ctx.sessionId, "canonical_doc:" + path.basename(abs), text)`.

#### D. `lib/ui.mjs` & `bin/nehanda-ui.mjs`
- **Export `formatToolCallCard` in `lib/ui.mjs`**:
  Provide multi-line Goose-like execution card formatting with dividers, tool header, explicit parameter dictionary, and formatted multi-line stdout/stderr.
- **Lines 1114-1128 in `bin/nehanda-ui.mjs`**:
  Wire `io.onToolStart` and `io.onToolResult` to render structured cards via `formatToolCallCard`.

### 2. Given-When-Then Behavioral Specification & Coverage Matrix
- **T-58-1 (AC-1)**: Given an empty workspace directory with zero files, when `loadInstructions(cwd)` executes, then it returns `DEFAULT_CORE_PROMPT` containing Nehanda's built-in identity and mandates.
- **T-58-2 (AC-2)**: Given a conversation with multiple `continue` user turns, when `selectTrailingMessages` executes, then the initial user task prompt (`userIdxs[0]`) is preserved.
- **T-58-3 (AC-3)**: Given a 5,000-character tool output, when `compactWithJev` executes, then the output is preserved in full fidelity without truncation.
- **T-58-4 (AC-4)**: Given an 800-character evidence node from SQLite, when `formatEvidenceBlock` executes, then the content is not sliced to 160 characters.
- **T-58-5 (AC-5)**: Given a canonical document read in `explore`, when `toolRead` executes, then it auto-pins to `pinned_context_blocks`, and transitioning to `diagnose` does not re-read from disk.
- **T-58-6 (AC-6)**: Given a tool invocation, when `formatToolCallCard` renders, then it outputs a bordered card with tool header, explicit parameter list, and output lines.
- **Coverage File**: `tests/unit/issue58_canonical_pinned_cache_transparency_behavioral.mjs`
