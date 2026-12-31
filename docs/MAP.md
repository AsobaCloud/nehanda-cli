# Architecture Map — nehanda-cli

Reference document for key architectural decisions, module contracts, and follow-on work. Updated alongside code changes.

The [SDLC architecture](sdlc-architecture.md) documents diagnosis, issue publication, test-directory authorization, and structured RED evidence (#59).

---

## Laya System-1 Integration (#4)

### Gap A — Bashguard second-stage gate (`lib/tools.mjs`)

**Pattern:** Flag variable bypass, not helper extraction.

`toolBash` uses a `let layaAutoApproved = false` flag to conditionally skip the `if (!guard.ok)` block after a Laya `noul` gate returns high confidence. The bash execution spawn block is not extracted into a named helper — the flag variable keeps execution logic co-located and avoids a refactor of the spawn path.

**Trigger condition:** Only fires for `risk_score === 'medium'` blocked commands. High-risk commands (`risk_score === 'high'`) always go directly to `BlockConfirmMenu` — Laya is never consulted. Degraded Laya falls through to existing behavior unchanged.

**Threshold:** `noul >= 0.85` for auto-approval. Below threshold, normal `BlockConfirmMenu` flow.

---

### Gap B — Transcript entry relevance scoring (`lib/compact.mjs`)

**Scope boundary:** `scoreTranscriptEntries` gates the *fallback summarizer path only* — the `summarize(text)` call in `compactConversation` that runs when `buildJevCollapseSummary` throws. It does NOT affect the hot path (`buildJevSystem2Messages` → `retrieveEvidence`).

**Why not the hot path:** `retrieveEvidence` in `jev_read.mjs` operates on the `memories` graph, not `transcript_entries` directly. Pruning at the memory-graph level requires:

1. A `session_prune_score REAL` column in the `memories` table (schema migration required)
2. `retrieveEvidence` accepting a `prunedScores` map and filtering candidates below threshold
3. `ingestObservation` writing the score at ingest time

**Follow-on issue:** Memory-graph-level pruning is deferred. When implementing, the source of truth for the schema contract is `schema.sql` and this section of `docs/MAP.md`.

**Constants:**
- `SCORE_SKIP_RECENT = 6` — last N entries always kept, never scored
- `SCORE_MAX_ENTRIES = 20` — max tool_result entries scored per compaction
- `SCORE_PRUNE_THRESHOLD = 0.25` — relevance noul below this → `_prune = true`

---

### Gap C — Intent classification for instruction shaping (`lib/orchestrate.mjs`, `lib/laya.mjs`)

**Injection point:** `runUserTurn` (single entry point, `lib/orchestrate.mjs`). Classification runs once per user turn for `idle` and `explore` phases only. Result is attached to `rt._intentMeta` and threaded into `buildSystemPrompt` as the 7th parameter.

**Phase gate:** `[TASK CONTEXT — System 1]` block is injected only for `idle`, `explore`, and `default` phases. Not injected in `implement`, `verify`, `safety`, `planning`, `create_tests`, `create_issue`, `diagnose`, or `confirm_fix` — those phases use generated template messages that carry no real user intent signal.

**Null safety:** `rt._intentMeta = null` when classification fails or is skipped. `buildSystemPrompt` handles `null` gracefully — output is identical to pre-#4 behavior.

**Domain notes:** See `DOMAIN_CONTEXT_NOTES` in `lib/orchestrate.mjs` for per-domain preamble text.

---

## Turn AbortSignal plumbing (#7)

**Contract:** `rt.signal` (optional `AbortSignal`) is set by `bin/nehanda-ui.mjs` from the per-turn `AbortController` and threaded into every in-flight model HTTP call.

**OpenAI-compat:** `streamOpenAIChatCompletion({ signal })` passes `signal` to `fetch`. Call sites in `lib/orchestrate.mjs` pass `rt.signal`.

**Anthropic:** `client.messages.stream(params, { signal: rt.signal })` and `client.messages.create(params, { signal: rt.signal })`.

**Abort propagation:** Phase/summary catch blocks must `rethrowIfAborted(e)` so Esc is not converted into `[model error]` / `null`. `isAbortError` lives in `lib/openaiCompat.mjs`.

**Behavioral proof:** `tests/unit/abort_signal_behavioral.mjs` (hung local HTTP server — not source greps).

---

## Provider API Key Management (#1)

**Secure file:** `~/.ona/secure/anthropic.json` (mode 0o600). Fields: `apiKey`, `bearerToken`, `zhipuApiKey`, `openaiCompatApiKey`.

**Resolution priority for `openai_compatible` provider:**
1. `model_config.api_key` (settings DB) — highest priority
2. `OPENROUTER_API_KEY` env var
3. `OPENAI_API_KEY` env var
4. `openaiCompatApiKey` in secure file

**Pre-existing gap fixed:** `resolveZhipuApiKey()` is now called in the `zhipu` branch of `runSdlcOpenAICompat`. Previously it fell through to `OPENAI_API_KEY`.

---

## Unified `/model` configure wizard + keyed discovery (#8)

**Contract:** One interactive flow configures credentials, host, and model together (Goose-style). Entry points: `/model` (full wizard) and `/key <provider> [value]` (save key, then continue from host → discover → model).

**Orchestration:** `lib/configureProvider.mjs` → `runConfigureWizard({ ask, select, notify, saveKey, resolveExistingKey, persist })`. The Ink TUI adapts via `runUiConfigureWizard` in `bin/nehanda-ui.mjs`.

**Discovery:**
| Provider family | Function | Auth |
|-----------------|----------|------|
| OpenRouter / OpenAI-compat / Zhipu / Nehanda / LM Studio | `discoverOpenAiCompatModels` (`lib/modelDiscovery.mjs`) → `GET {base}/models` | `Authorization: Bearer <key>` when key present |
| Ollama | `discoverOllamaModels` → `GET {host}/api/tags` | none |

**Capabilities:** `supportsDiscovery` is `true` for `openai_compatible`, `zhipu`, `nehanda`, `lm_studio_local`, and `ollama` (`lib/modelConfig.mjs`).

**Failure mode:** Discovery errors do not abort configure — the picker always includes “(enter custom name…)”.

**Persistence (atomic at wizard end):**
1. Secrets → secure file / Nehanda `agents.json` `api_key`
2. `model` + `endpoint` → `~/.config/nehanda/agents.json`
3. In-session `runtimeSettings.model_config` from wizard result

**`/config`:** Read-only status display in the TUI (not a write path).

**Behavioral proof:** `tests/unit/configure_provider_behavioral.mjs`.

---

## Slash help catalog + MCP env unset (#9)

**Catalog:** `lib/slashCommands.mjs` — `TUI_SLASH_COMMANDS` is the single source for Ink `/help` and autocomplete filtering (`filterSlashAutocomplete`).

**MCP env parse:** `parseMcpEnvParts` — `list_all` / `list_server` / `set` / `unset` / `usage_error`. Clear requires `unset` or `clear`; bare `<server> <NAME>` is an error with a hint.

**Behavioral proof:** `tests/unit/help_commands_behavioral.mjs`.

---

## Ollama LLM Call Path (#19)

**Entry point:** `runSdlcOpenAICompat` (`lib/orchestrate.mjs:1260`). When `provider === 'ollama'`, the function:
1. Resolves `baseUrl` from `settings.model_config.base_url` → `OLLAMA_BASE_URL` env var → `http://localhost:11434/v1` (hardcoded default).
2. Forces `apiKey = 'ollama'` (sent as `Authorization: Bearer ollama`).
3. Calls `detectOllamaToolSupport(baseUrl, model)` to probe native tool capability.
4. Passes the result into `toolsForProvider` and `runOpenAICompatPhase`.

### `detectOllamaToolSupport` (`lib/orchestrate.mjs:390`)

**Protocol:** `POST {baseUrl without /v1}/api/show` with `{ name: modelName }`, 3 s timeout.

**Detection logic — native tool support if ANY of:**
- `data.template` contains `.Tools`
- `data.modelfile` contains `.Tools`
- `data.capabilities` array includes `'tools'`

**Failure modes:**
- Non-ok HTTP response (`!resp.ok`) → defaults to `true` (fail-open, assume native)
- Network error / timeout → catch block sets `result = true` (fail-open)
- Result is cached in `ollamaCapabilityCache` (`Map<"baseUrl::model", boolean>`) — only one probe per session per model.

### Tool dispatch modes

| `nativeSupport` | `injectedTools` passed to `runOpenAICompatPhase` | Effect |
|---|---|---|
| `true` | `null` | `tools` array sent in request body; system prompt has no manual format |
| `false` | `allTools` (full list) | `tools` array omitted; system prompt gains `MANDATORY: Tool Calling Format` JSON block |

**`coreOnly` filter (`lib/orchestrate.mjs:364`):** When `provider === 'ollama' && !nativeToolSupport`, `toolsForProvider` filters to `LOCAL_CORE_TOOLS` only (read-only safe set). MCP tools are excluded in this mode.

**`buildSystemPrompt` injection (`lib/orchestrate.mjs:287`):** When `injectedTools` is non-null and non-empty, appends a fenced ` ```json ` block with `{"tool": "ToolName", "input": {...}}` format and a tool name/schema list.

**`OLLAMA_BASE_URL` env var:** Resolution at `lib/orchestrate.mjs:1264`:
```js
baseUrl = savedBaseUrl || process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1'
```
`savedBaseUrl` comes from `rt.settings?.model_config?.base_url?.replace(/\/+$/, '')`.

**Behavioral proof:** `tests/unit/test-ollama-llm-call-behavioral.mjs` (OL-1 through OL-7b — mock `/api/show` + mock `/v1/chat/completions` server, real sqlite DB).

---

## Turn Start & Probe Spinner Stabilization (#18, #20)

**Root cause solved:** Prior to #20, `lastSpinLabelRef` in `bin/nehanda-ui.mjs` prevented spitfire *between* tool calls, but on turn start `lastSpinLabelRef.current` remained `null` until the first model completion event or tool start. This created an initial gap window during which `isLoading=true` rendered generic rotating `TOOL_VERBS`.

**Pre-seeding:**
1. `bridge.onSubmit` calls `bridge.updateSpinner('Analyzing')` immediately upon `bridge.setLoading(true)`, anchoring the spinner label across Laya intent classification and interactive user prompts (`io.ask`).
2. `runSdlcOpenAICompat` calls `io.spinner.start('Analyzing')` immediately on entry so that `detectOllamaToolSupport` probes (up to 3s) and cold-start model weights loading do not leave the spinner unlabelled or cycling verbs.

**Behavioral proof:** `tests/unit/test-ollama-permission-prompt-behavioral.mjs` (SP-1, SP-2).

---

## Laya Startup Checkpoint Warming (#21)

**Startup warming contract:** `ensureLayaReady()` in `lib/laya_sidecar.mjs` must call `loadLaya(60_000)` (`method: 'load'`), NOT `pingLaya(60_000)` (`method: 'ping'`).
- In `laya_worker.py`, `ping` responds immediately with `{"pong": true, "loaded": false}` without loading model weights into memory.
- `method: 'load'` invokes `_ensure_loaded()`, priming both `noul` and `choice` criteria on `Router` to bring the ~322M parameter checkpoint into MPS/CPU RAM on application startup.
- `DEFAULT_TIMEOUT_MS` defaults to `250` (configurable via `LAYA_TIMEOUT_MS`), providing safe margin over the warm ~48ms local inference latency.
- Ensures all subsequent user-turn `classifyUserIntent` calls hit the warm in-memory model, resolving in ≤60ms without exceeding the timeout budget or falling back to degraded heuristics.

**Behavioral proof:** `tests/unit/laya_warm_load_behavioral.mjs` (WL-1, WL-2).

---

## Grounded Query Context, think:false, Reasoning Token Streaming, Instant Esc Cancel (#22)

### Grounded facts block (`lib/orchestrate.mjs` — `buildSystemPrompt`)

**Problem:** Reasoning models (Qwen3, Gemma4) spent hundreds of tokens second-guessing whether they had access to the current date, working directory, or real-time context before answering.

**Fix:** `buildSystemPrompt` appends a `[GROUNDED FACTS]` block to every phase prompt immediately after the phase template is rendered:

```
[GROUNDED FACTS]
Date: 2026-10-31
Working directory: /Users/shingi/Workbench/nehanda-cli
Platform: macOS | Shell: zsh
```

This is injected unconditionally across all phases. The model has no excuse to guess.

**Location:** `lib/orchestrate.mjs`, inside `buildSystemPrompt`, after the `builder(cwd, ...)` call.

---

### Reasoning token spinner updates (`lib/openaiCompat.mjs` — `streamOpenAIChatCompletion`)

**Problem:** Ollama streams reasoning tokens via `delta.reasoning` / `delta.reasoning_content`. The SSE loop only read `delta.content`, leaving the spinner frozen and silent for 60+ seconds during the thinking phase.

**Fix:** Inside the SSE streaming loop, after the `delta.content` handler:

```js
const reasoningChunk = delta?.reasoning ?? delta?.reasoning_content
if (reasoningChunk) {
  reasoningTokenCount += reasoningChunk.split(/\s+/).filter(Boolean).length
  if (io?.spinner?.update) io.spinner.update(`Thinking (${reasoningTokenCount} tokens)…`)
}
```

Reasoning text is accumulated for the spinner count only — it never enters `fullText` or `assistantBlocks`.

---

### `think: false` passthrough (`lib/openaiCompat.mjs` — `streamOpenAIChatCompletion`)

**Problem:** Ollama supports `think: false` in its chat completions API to disable chain-of-thought, but the request body builder never forwarded it.

**Fix:** `streamOpenAIChatCompletion` accepts a new `think` option. When `think === false`, `body.think = false` is set before the request is sent. When `think` is absent or `undefined`, the property is not sent at all.

**Call site:** `runSdlcOpenAICompat` in `lib/orchestrate.mjs` can pass `think: rt.settings?.model_config?.thinking === false ? false : undefined` when building the call.

---

### `detectOllamaToolSupport` — `rt.signal` threading (`lib/orchestrate.mjs`)

**Problem:** `detectOllamaToolSupport` used a hardcoded `AbortSignal.timeout(3000)`. Pressing Esc during the capability probe waited the full 3 s before cancelling.

**Fix:** The function now accepts an optional `signal` parameter and composes it with the timeout:

```js
async function detectOllamaToolSupport(baseUrl, modelName, signal) {
  const timeoutSignal = AbortSignal.timeout(3000)
  const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  ...
  } catch (e) {
    if (e?.name === 'AbortError') throw e   // re-throw — don't swallow as "assume native"
    result = true
  }
}
```

The call site in `runSdlcOpenAICompat` passes `rt.signal`:
```js
if (provider === 'ollama') nativeSupport = await detectOllamaToolSupport(baseUrl, model, rt.signal)
```

---

### Instant Esc cancellation UI feedback (`bin/nehanda-ui.mjs`)

**Problem:** `bridge.abortCurrent` only called `controller.abort()`. The spinner continued cycling its current label until the `AbortError` propagated back up through the async call stack — a visible lag.

**Fix:**
```js
bridge.abortCurrent = () => {
  bridge.updateSpinner('Cancelling…')   // immediate UI feedback before abort propagates
  controller.abort()
}
```

`bridge.updateSpinner` is synchronous (it calls React's `setSpinLabel`), so the label change appears on the next render tick — before the abort has had time to unwind the HTTP stack.

**Behavioral proof:** `tests/unit/issue22_query_context_behavioral.mjs` (QC-1 through QC-9).

---

## TUI session bootstrap (#25)

The Ink entrypoint opens `~/.config/nehanda/ona-session.db` through `openStore` in `lib/store.mjs`, reusing `schema.sql`, foreign-key enforcement, and incremental migrations. It does not maintain a separate partial schema.

Before each model turn, `bridge.onSubmit` registers the conversation and session together through `withTransaction`. The session identifier is the conversation identifier (`bridge.convId`); inserts are idempotent. `/clear` changes that identifier, and the next model turn registers the new pair before transcript or memory writes. Existing transcript rows are retained.

Behavioral proof: `tests/unit/tui_usability_behavioral.py`, scenarios `test_startup_1_fresh_database_completes_a_turn`, `test_startup_2_existing_database_completes_a_turn`, and `test_startup_3_clear_registers_a_new_session`.

---

## TUI provider credential routing and secret input (#25)

The configure wizard persists the selected `provider` alongside `model` and `endpoint` in `agents.json`. `modelConfigFromAgent` honors that provider; older entries without it retain endpoint/model inference. Its optional `resolveApiKey(provider)` callback selects credentials after provider resolution; callers using the existing explicit `apiKey` option retain that behavior when no callback is supplied.

The TUI passes its existing `readApiKey` helper as that callback at boot and on each turn. Nehanda reads the active agent's Nehanda key or `NEHANDA_API_KEY`; OpenAI-compatible providers use `resolveOpenAiCompatKey`; Zhipu uses `resolveZhipuApiKey`; Ollama uses its nonsecret placeholder; LM Studio uses no key. An absent provider key never falls back to a Nehanda key.

Secret wizard input is masked while typing and after submission. `redactSensitiveCommand` reuses `maskSecretAnswer` for inline `/key` values and `/mcp env` assignments. The input masks credential-bearing commands and their finalized echo is redacted; handlers receive the original value for saving. The redactor leaves nonsecret commands, including MCP env unset/clear, unchanged.

Behavioral proof: `tests/unit/model-config-from-agent_behavioral.mjs` (`AUTH-2` through `AUTH-4`) and `tests/unit/tui_usability_behavioral.py` (`test_auth_1_next_turn_uses_compatible_key`, `test_auth_5_wizard_provider_survives_restart`, `test_secret_1_typing_is_masked`, `test_secret_2_inline_key_echo_is_redacted`, `test_secret_3_inline_key_typing_is_masked`, `test_secret_4_mcp_assignment_echo_is_redacted`).

---

## TUI progress, tool-result tables, and keyboard input (#25)

The turn I/O adapter supplies `spinner.update` to the existing reasoning-stream callback. `bridge.setLoading(false)` clears both the rendered spinner label and retained-label reference, so completion, cancellation, and failure return to idle. Reasoning text remains outside assistant output.

The TUI `onToolResult` passes the complete result to the existing `formatToolResult` table renderer. Its optional fourth argument supplies the already bounded 120-character plain preview; existing callers keep the default 80-character preview. Successful object-array JSON uses the existing 10-row cap, total count, and overflow note; errors and invalid/nonarray payloads use the preview. Duration/line-count suffixes remain appended.

`InputArea` owns completion selection and draft-preserving recall. Up/Down navigates visible slash suggestions; Tab completes the selected suggestion (or first match), while Enter completes an explicit selection before a second Enter submits. Esc dismisses suggestions. Completion strips required/optional argument placeholders and leaves a space for arguments. When suggestions are closed, Up/Down navigates `bridge.inputHistory`, a process-local 100-entry ring populated by `bridge.onSubmit`. Consecutive duplicates and commands identified by `redactSensitiveCommand` are excluded. Draft text is restored when navigating down past the newest history entry; editing a recalled item starts a new draft.

Behavioral proof: `tests/unit/tui_usability_behavioral.py` (`test_spin_1`, `test_spin_2`, `test_table_1`, and `test_input_1` through `test_input_11` method prefixes); `tests/unit/gap2_output_formatting_behavioral.mjs` (`OF-1` through `OF-8`).

---

## OS-primitives sandbox execution (#39)

`toolBash` routes only the explicit `sandbox` decision to `runSandboxedCommand` in `lib/sandbox.mjs`. Host-approved/allowed commands keep their existing path. `executeToolUses` passes `rt.signal` into the tool context and rechecks cancellation after tool completion, so both provider paths unwind a cancelled sandbox turn instead of treating it as successful model output.

The backend uses operating-system primitives, selected by platform: macOS seatbelt via `/usr/bin/sandbox-exec` with a generated deny-default profile; Linux via `bubblewrap` (`bwrap`) with `--unshare-net`, read-only binds of the system directories, fresh `/proc` and `/dev`, and a writable bind of the disposable copy as `cwd`. `NEHANDA_SANDBOX_BACKEND=darwin|linux` overrides detection (used by tests/CI). Any other platform, or a missing primitive/profile, returns a truthful error and never falls back to host (or any other) execution.

The trusted host helper `lib/scripts/sandbox-snapshot.py` runs under isolated Python (`-I`). It anchors traversal to directory descriptors, refuses symlink traversal, skips special files and conventional credential/dependency/cache paths, preserves executable status, and enforces 256 MiB / 10,000 entries / depth 64 limits. Source directories are never used in place. Only the filtered temporary copy is used, made writable (0755 dirs, 0644 files, 0755 executables), and discarded afterward; no changes are copied back.

Filesystem confinement: writes are denied everywhere except the disposable copy and `/dev/null` (seatbelt: `file-write*` limited to the copy subpath and `/dev/null`; bubblewrap: read-only binds system-wide with only the copy writable). Reads are not confined — this mirrors the upstream Anthropic sandboxing model; conventional credential paths are excluded from the copy itself. Network confinement: egress is denied by default on both platforms (seatbelt `deny network*`; bubblewrap `--unshare-net`). The only optional egress path is a unix-domain-socket forward proxy (`lib/sandbox-proxy.mjs`) enforcing an operator-configured, exact-host, case-insensitive allowlist from `NEHANDA_SANDBOX_ALLOWLIST` (comma-separated hostnames; unset/empty denies all and the proxy does not start). The allowlist is host-side operator configuration; sandboxed processes cannot read or mutate it. No mainstream HTTP client honors a unix-socket proxy variable — consumers use the socket path exposed as `NEHANDA_SANDBOX_PROXY_SOCKET` (node clients); direct egress remains denied regardless.

Seatbelt profile generation canonicalizes paths (macOS `/tmp` is a symlink to `/private/tmp`) before writing `subpath`/`literal` filters; the proxy socket is allow-listed by its canonical literal when an allowlist is configured. The confined environment inherits `PATH` (the developer's own binaries resolve as on the host) and sets `HOME` to the disposable copy; `NEHANDA_SANDBOX_PROXY_SOCKET` is set only when the proxy runs. No other host environment values are forwarded.

The command timeout covers context resolution, snapshot construction, and execution (default 120 s; maximum 600 s). The runner captures up to 1 MiB per output stream and returns `{content,is_error,sandbox,sandboxId,exitCode,newCwd:null}`; `sandboxId` is a per-run identifier (there is no container). The transcript's ordinary tool-result content includes the actual exit status; no schema migration is needed. Abort/timeout/failure is an error; the confined process tree is group-killed; temporary copies and the proxy socket are removed in `finally`; cleanup failure is prepended to the result and forces `is_error:true`.

Behavioral proof: `tests/unit/sandbox_os_behavioral.mjs` (`SBX-OS-1` through `SBX-OS-6`; SBX-OS-1/SBX-OS-2 are platform-gated and skip on other platforms) and `tests/unit/sandbox_execution_behavioral.mjs` (`SB-1` through `SB-14`, retargeted to the OS backends: fixture phase set to `implement`, temporary-copy leak check, host-toolchain version patterns, per-scenario isolation assertions, shadow-shim unavailability canaries, stripped-PATH no-fallback case). `npm run test:sandbox` is the required gate. A fresh macOS/Linux machine gate is tracked by issue #40. Ordinary `test:unit` invokes the core terminal cases with `--without-sandbox`, without claiming sandbox validation.


## Canonical SDLC and execution evidence (#36 / #37)

Phase vocabulary is owned by `lib/workflow.mjs`: idle → explore → diagnose → create_issue → create_tests → planning → implement → verify → safety → confirm_fix → done. Only protected legal edges advance state; completion acknowledges reset and returns to idle.

- **Gate owner:** `lib/orchestrate.mjs` and `lib/sdlc-evidence.mjs` coordinate exploration sufficiency (Laya/JEV-Mem + source grounding), authoritative vs dispatched evidence manifests, grounded diagnosis validation, autonomous progress/stagnation recovery, issue creation, RED, plan approval, implementation, GREEN, safety and final approval. `canTransition` (`lib/workflow.mjs`) enforces task-cycle-scoped prerequisites including evidence-backed `exploration_complete` (`sufficient: true` with files/sources). Approval defaults to denial when no operator-input capability exists.
- **Tool admission:** `filterToolsByPhase` applies `planningGateDeniesTool` to native schemas and manual tool instructions, while preserving the exact Read/Glob/Grep explore allowlist and empty planning schemas. `executeToolUses` returns the builtin phase denial before permission prompts or execution activity. Its admitted dispatch owns `onToolStart`; response parsing/streaming does not announce execution. Ordinary idle document chat remains available. Behavioral proof: `tests/unit/phase-tool-admission_behavioral.mjs` covers both provider loops, native/manual calls, all canonical phase schemas, permission overrides, and authorized Bash execution.
- **Evidence owner:** `schema.sql` and `lib/store.mjs` define/migrate schema v4. `test_executions` stores real test execution identities, statuses, test/source hashes and coverage artifacts. `lib/workflow.mjs` captures/validates that provenance; the original qualifying RED and current matching GREEN remain distinct. History lacking provenance cannot authorize a new lifecycle.
- **Safety owner:** `lib/safety-gate.mjs` executes the three named checkers and records a common run identity and source snapshot. Latest named outcomes control the boundary. `lib/branch-coverage-collector.mjs` requires the original regression, an executed coverage run, and matching report/test/source identities. The inclusive threshold is 70%.
- **Explore state owner:** `lib/explore.mjs` owns the conversation-scoped Read and negative-search caches and shared report discovery. Both `resetExploreReadCache` exports delegate to this owner. Legal reentry and completion clear transient state. During `explore`, `diagnose`, and `create_tests`, `lib/tools.mjs` suppresses exact completed Read ranges for the current file version and checks cached entries before `not found` on deleted aliases (`#61` / `IJ-2`). Read applies its response cap to the requested numbered lines. Truncated ranges remain eligible for later requests. See [Exploration and context](sdlc-architecture.md#exploration-and-context).
- **Loop & evidence owner (#59):** `lib/orchestrate.mjs` and `lib/sdlc-evidence.mjs` remove the fixed 20-request ceiling and forced stagnation handoff from `explore`, retain all `Read` `{offset, limit, version}` ranges plus `Grep`/`Glob`/MCP evidence without 3k/6k caps, persist the post-compaction `diagnose_dispatch_manifest`, validate causal grounding via Laya System-1, and govern diagnosis recovery via progress/stagnation detection (honoring operator-configured `resource_limits` without authorizing completion). `create_tests` retains its 20-request `checkPhaseRequestBudget()` ceiling.
- **CLI owner:** pipe-mode `/done` in `bin/agent.mjs` checks protected completion before staging/commit and derives the issue reference from the approved plan. `/test` dispatches through the governed lifecycle.
- **Migration:** a stored legacy `test` phase becomes `create_tests` without prior implementation or `verify` otherwise; resume normalization handles already-open conversations too.

Behavioral proof: `tests/integration/acceptance-36-37-manifest.mjs`, `tests/acceptance-36-37.md`, `tests/integration/test-explore-evidence-sufficiency_behavioral.mjs`, `tests/integration/test-evidence-handoff_behavioral.mjs`, `tests/integration/test-diagnosis-validation_behavioral.mjs`, `tests/unit/test-diagnose-phase-receives-evidence_behavioral.mjs`, and `tests/unit/test-diagnose-gate-validation_behavioral.mjs`. Store migration regressions additionally prove historical row preservation and idempotent v3→v4 upgrades. Socket and live-provider checks are separate from deterministic provider-boundary fixtures.

---

## Nehanda v2 terminal lifecycle (#66)

- **Entry and view:** The installed `nehanda` command (`package.json` bin) launches `v2/bin/cli.mjs`, which sets `NEHANDA_V2=1` before dynamically importing `bin/nehanda-ui.mjs`, so the env var is set before module evaluation selects the v2 session database and the v2 `Controller` branch. Launching `bin/nehanda-ui.mjs` directly without `NEHANDA_V2` remains the legacy v1 path (`lib/orchestrate.mjs:runUserTurn`). In v2, `bin/nehanda-ui.mjs` uses the configured model, a separate v2 session database, canonical workspace paths, and the operator's actual input at approval prompts.
- **Task and evidence:** `v2/lib/controller.mjs:beginTask`, `runDiagnosis` and `resumeRun` preserve the original task, observations and durable phase. `v2/lib/context.mjs:fitExploreMessages` retains the task, instructions and latest tool exchange when history exceeds the model budget. It labels excerpts and keeps complete observations available in Jev-Mem. When collected evidence exceeds the diagnose budget, `Controller.buildDiagnoseMessages` deterministically excerpts verbatim task-relevant lines via `context.fitDiagnoseEvidence` (deduplicated by source + normalised line — Read/Grep line-number prefixes stripped so the same line read whole, in windows, and via Grep counts once — IDF-weighted with density-aware greedy selection plus a per-source reserve for sources the task names, so short decisive lines such as package name/version outrank long duplicated prose; zero provider calls) and proceeds straight to synthesis — budget fitting is internal and never model-gated or operator-gated; a plain-English notice is shown when excerpting occurs. `context.extractDiagnosisAnswer` strips phase/query/quoted-instruction scaffolding (including unterminated quotes) so only the operator-facing answer is recorded/shown. The explore→diagnose flip requires BOTH the deterministic floor (`Controller._deterministicSufficiency` in `v2/lib/controller.mjs`, mirroring the pre-gates of `lib/sdlc-evidence.mjs:232-321`: non-empty successful set, every existing directed task-named file covered (all-named fallback when no clause directs a read), and relevance via existing-path coverage, task identifiers in the evidence blob, or a non-MAP source under a code root; MAP-only/unrelated-only fails) AND System-1 sufficiency (`assessEvidence` in `lib/laya.mjs`, `EVIDENCE_QUESTIONS` carrying task-specific criteria + neutral labels; conjunction `sufficient >= THETA_SUFF`, `missing_required`/`contradiction < THETA_CONT`, `lib/jev_read.mjs:11-12`). A floor pass with System-1 fail/degraded (nulls + concrete error recorded structurally, AC-12/WG-11) does not flip; it stays in explore on the AC-15 continuation/blocker path with verdicts recorded silently. Judge packing retains negative search results (`(no matches)` / `(no results)`) as valid absence evidence and budgets the packed state to `JUDGE_STATE_BUDGET = 20000` chars (drop-oldest trimming, omitting older lines with an explicit count notice) so single-window Laya/KEV inference stays within the 8,192-token window without multi-window drift; title, whole `Task:`, whole `Candidate:` in grounding mode, total count, and distinct successful observations are formatted as `- [kind] relpath (range): <cleaned whole content>`. Degraded verdicts in `_judgeSufficiency` / `_judgeGrounding` throw `LayaUnavailableError` (fail-loud). `v2/lib/loop.mjs` caps `maxIterations` at `40` and triggers a forced `<250`-word summary after `stagnationTurns >= 2`; `lib/store.mjs` (`SCHEMA_VERSION = 5`) adds the `records` table. Dispatch is unclipped (`queryLaya` no longer tail-clips to 1200; `truncateForLaya` remains only for explicit per-caller excerpting in `lib/jev_read.mjs`/`lib/jev_write.mjs`) and worker-routed by token count in `lib/scripts/laya_worker.py`: ≤8192 tokens → single-window `Router.predict(..., model="multilingual", max_len=8192)`, >8192 tokens → `Router.predict_long(..., model="multilingual")` with SDK-default windows and no `max_len`; the worker preloads `english`+`multilingual` so no turn pays a cold load. After synthesis, grounding likewise requires BOTH the deterministic floor (`Controller._deterministicGrounding`/`context.deterministicGrounding`, mirroring `lib/sdlc-evidence.mjs:532-596`: extraction strips phase headings, quoted instruction blocks and continuations, and query/trigger/gate scaffolding so filler-only output nulls; no synthetic truncation marker (`... [truncated`, `lines omitted;`, `[harness]`); every Evidence-section reference — or, for free-prose answers, every verbatim quoted identifier — grounded by verbatim containment in the RAW collected evidence or by naming a collected source path, causal check for multi-function cited files retained; plus the free-prose substance floor (≥40 kept chars and ≥1 grounded non-source-only reference, else `insubstantial-candidate`)) AND System-1 grounding (`judgeGrounding`, `GROUNDING_QUESTIONS` with criteria + neutral labels; `supported >= THETA_SUFF`, `unsupported_claim`, `contradicts < THETA_CONT`). A floor-pass with System-1 fail/degraded triggers ONE invisible repair resend quoting verbatim raw-evidence lines back — the operator never sees the draft, the verdict, or the retry. On exhaustion the run records a null diagnosis plus the structured verdict events (probabilities, degraded/error, usage windows/`state_tokens_dropped`/checkpoint) and silently returns to explore with evidence retained; only a floor+Laya-grounded synthesis is shown (`onMessage(answer)`) and recorded as completed. Availability is a startup precondition, not a verdict branch: `bin/nehanda-ui.mjs` awaits `ensureLayaReady()` and exits before the first turn if it fails.
- **Governed work:** `Controller.continueWorkflow` dispatches real issue lookup/publication, test creation, planning, implementation, verification, safety and confirmation. The executor owns workspace permission checks. Issue publication requires operator authorization and reconciliation before retry.
- **Completion:** `Controller.confirmFix` displays the unchanged GREEN regression, checker outcomes and current coverage. Confirmation is bound to that evidence. `/commit` separately authorizes the verified path set and `/done` acknowledges reset while keeping durable observations.
- **Verification:** The [v2 acceptance procedure](../v2/README.md#behavioral-acceptance) uses the production Ink entry and configured real model. The original workflow prerequisite regression remains a separate behavioral check.

## Jupyter Notebook MCP SDLC & Jev-Mem Integration (#57)

Datalayer's Jupyter MCP server (`jupyter-mcp-server@latest`) integrates into Nehanda CLI's 11-step SDLC and Jev-Mem cognitive plane:

- **SDLC Tool Admission & Gating (`lib/workflow.mjs`, `lib/tools.mjs`, `lib/orchestrate.mjs`):**
  - Mutating MCP tools (`insert_cell`, `edit_cell_source`, `overwrite_cell_source`, `move_cell`, `delete_cell`) and execution MCP tools (`execute_cell`, `execute_code`, `insert_execute_code_cell`) are classified via `isMcpMutatingTool` and `isMcpExecutionTool`.
  - In `explore`: read-only MCP tools (`read_notebook`, `read_cell`, `list_notebooks`, `list_kernels`) are permitted via `isExplorePermittedTool`. Mutating and execution MCP tools are rejected.
  - In `diagnose`, `create_issue`, `planning`, `confirm_fix`, and `done`: all mutating and execution MCP tools are denied by `planningGateDeniesTool`.
  - In `create_tests`: cell editing and test execution are permitted.
  - In `implement`: cell mutation tools are permitted; execution is denied.
  - In `verify` and `safety`: cell execution tools are permitted for regression verification; cell mutation is denied.
- **Jev-Mem Ingestion (`lib/tools.mjs`):**
  - `toolMcpInvoke` automatically calls `ingestObservation` for successful MCP calls in active knowledge-gathering phases (`explore`, `diagnose`, `create_tests`, `verify`) with `provenance: "${phase}_mcp"`, persisting cell structures, error traces, and entities to the memory graph.
- **Test Evidence Capture (`lib/workflow.mjs`):**
  - `captureTestExecution` and `testFilesForCommand` recognize notebook test executions (`mcp__jupyter__execute_cell` / `.ipynb` in `tests/`).
  - Error and traceback outputs record RED evidence; zero-error executions record GREEN evidence in `test_executions` and `events`.
- **System-1 Task Intent & Guidance (`lib/laya.mjs`, `lib/orchestrate.mjs`):**
  - Intent questions and heuristics classify notebook tasks into `notebook_research`.
  - `DOMAIN_CONTEXT_NOTES` injects system prompt instructions guiding the assistant to use `mcp__jupyter__*` tools rather than raw text editing of `.ipynb` files.

Behavioral proof: `tests/unit/issue57_jupyter_mcp_sdlc_behavioral.mjs` (AC-1 through AC-5).

---

## Persistent vLLM SSH tunnel (#70)

Full operator documentation: [VLLM_TUNNEL.md](VLLM_TUNNEL.md).

- **Wrapper owner:** `scripts/nehanda-vllm-tunnel.sh` (canonical copy; installed to `~/.local/bin/nehanda-vllm-tunnel`). Portable across macOS + Ubuntu/Linux. The remote port never changes (`127.0.0.1:8000` on the `nehanda-vllm` SSH host); only the local bind falls back.
- **Port selection:** real `bind()` probe of `127.0.0.1:8000..8010` (`can_bind`), first free port `P` wins; exhaustion exits non-zero and publishes nothing (service manager retries after 10 s throttle).
- **ssh invocation:** `ssh -N -T -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o BatchMode=yes -o ControlMaster=no -o ControlPath=none -L 127.0.0.1:P:127.0.0.1:8000 nehanda-vllm`. The wrapper waits for a real listener on `P` (10 s deadline) and only then publishes; on exit it removes the state file and kills the ssh child (`EXIT`/`TERM`/`INT` traps).
- **Publish contract:** after listen is confirmed, `P` is written atomically (temp file + rename) to `~/.config/nehanda/vllm-tunnel.port` and to every loopback (`http://127.0.0.1:<port>/v1` / `http://localhost:<port>/v1`) `endpoint` in `~/.config/nehanda/agents.json` → `http://127.0.0.1:P/v1`. Cloud endpoints are never rewritten; when no loopback entry matches, `agents.json` is left byte-identical; unrelated fields and file mode survive. Removing the state file on clean stop is part of the contract.
- **Endpoint consumption:** no app-code dependency — `modelConfigFromAgent()` (`lib/modelConfig.mjs:119,133,149`) reads `agents.json` `endpoint` as `base_url` verbatim each turn, so a fallback port change is picked up on the next turn. Fallback is local-bind-only; a dead remote vLLM does not move the local port.
- **Service units:** macOS `scripts/launchd/com.nehanda.vllm-tunnel.plist.template` (`__HOME__` rendered at install → `~/Library/LaunchAgents/com.nehanda.vllm-tunnel.plist`, `RunAtLoad`+`KeepAlive`, `ThrottleInterval 10`, logs under `~/Library/Logs/nehanda/`); Ubuntu `scripts/systemd/nehanda-vllm-tunnel.service.template` (`ExecStart=%h/.local/bin/nehanda-vllm-tunnel`, `Restart=on-failure`, `RestartSec=10`, `After/Wants=network-online.target`, `WantedBy=default.target`). Headless Ubuntu also needs `loginctl enable-linger`.
- **Installer:** `scripts/install-vllm-tunnel.sh` (`--os linux|macos`, `--dry-run`, `--no-restart`, `--uninstall`; `TUNNEL_SYSTEMCTL_BIN`/`TUNNEL_LAUNCHCTL_BIN`/`TUNNEL_SKIP_PLUTIL`/`TEST_UID` overrides exist for tests).

Behavioral proof: `tests/unit/vllm_tunnel_behavioral.mjs` (B1 happy path, B2/B3 fallback, B4 exhaustion, B6 cloud safety, B7 stale-port recovery, dry-run; stub ssh binds for real) and `tests/unit/vllm_tunnel_ubuntu_behavioral.mjs` (U1–U6 installer/templates side of both OSes, U8 canonical-wrapper smoke).

---

## Native v2 Research Jupyter Notebook Tooling (#72)

Replaces the deprecated v1 Jupyter MCP workflow (#57) for `v2/` with native, zero-daemon tooling:

- **Core module (`v2/lib/notebook.mjs`):**
  - `readNotebook(filePath)`: parses `nbformat >= 4`, strips `image/*` / `application/*` base64 payloads into `[<mime> omitted (<N> bytes)]` placeholders, and returns indexed cells (`index`, `cell_id`, `cell_type`, `execution_count`, `source`, `outputs`).
  - `editNotebook(filePath, { operation, cell_id, index, cell_type, new_source })`: surgical `insert`, `replace`, `delete`, and `move` operations preserving `nbformat >= 4` and metadata.
  - `executeNotebook({ path, mode, cell_id, code, session_id, timeout_ms })`:
    - `cell` / `code`: runs in a persistent per-`session_id` `jupyter_client.KernelManager` sidecar (`v2/lib/scripts/notebook_kernel.py`), saving `image/png` / `image/svg+xml` artifacts to `os.tmpdir()/nehanda-nb-artifacts/<session_id>/` and updating cell outputs/counts on disk.
    - `verify_clean`: runs `nbclient.NotebookClient` top-to-bottom in a fresh kernel for clean reproducibility verification.
    - `shutdown`: terminates the session kernel sidecar.
- **Tool registration & governance:**
  - `v2/lib/tools/index.mjs` registers `NotebookRead`, `NotebookEdit`, and `NotebookExecute`.
  - `v2/lib/workflow/machine.mjs` (`toolAdmissionForPhase`): `explore` admits `NotebookRead`; `create_tests` and `implement` admit `NotebookRead`, `NotebookEdit`, and `NotebookExecute`.
  - `v2/lib/execution/permissions.mjs` (`canWritePath`) and `v2/lib/controller.mjs` (`applyEdit`, `runWorkPhase`) enforce `resolveWithinWorkspace` and phase/plan-path containment.
  - `bin/nehanda-ui.mjs` (`v2Mode`) forwards `NotebookRead` to `createController`.
- **Behavioral proof:** `tests/unit/v2-notebook-tooling_behavioral.mjs` (AC-1 through AC-5).

---

## Configurable System-1 Engine via `/config` (#75)

The System-1 inference engine is selectable at runtime: the default Laya sidecar (invariant `lib/laya_sidecar.mjs` + `lib/scripts/laya_worker.py`) or a locally-hosted KEV 0.8B server. Switching happens exclusively through the existing predict-override seam — `lib/laya.mjs` and `lib/laya_sidecar.mjs` are **unmodified**; every System-1 call site (evidence, grounding, routing, memory typing, relation judging) already routes through `queryLaya`, which honors `_predictOverride` before the sidecar path.

- **Config surface (`lib/settings.mjs`):** `system1` block in `DEFAULT_EFFECTIVE` — `{ engine: 'laya', kevUrl: 'http://127.0.0.1:8008/v1/systemone', timeoutMs: 3000, coldTimeoutMs: 90000 }`. `effectiveSystem1(settings)` (settings-shaped input) merges a partial block over defaults and validates fail-loud: engine must be `laya`|`kev-0.8b`, `kevUrl` must parse as http(s), `timeoutMs`/`coldTimeoutMs` must be positive integers. `bootstrapSettings` (File > Db > Defaults) and `updateEffectiveSettings` normalize the block before any DB write (`settings_snapshot`).
- **KEV adapter (`lib/kev.mjs`, new):** `createKevPredict({ kevUrl, timeoutMs, coldTimeoutMs })` returns the Laya predict-contract function `(state, questions) => Promise` that POSTs `{ state, questions, model: 'kev-0.8b' }` to `kevUrl` under a hard `AbortSignal.timeout` budget. D1 budget rule: a **one-shot `coldTimeoutMs`** is consumed by the first call after factory creation (it absorbs `kev.serve`'s server-side per-(length,template)-shape kernel-compile + prefill one-off — measured 13.5 s / 56.0 s for 17.5K / 49.8K-token states, see the contract evidence section), then `timeoutMs` on every subsequent call. Strict response validation → typed errors: `KevTimeoutError` (fetch and body-read), `KevHttpError` (non-2xx with status, network refusal with `status: null`), `KevMalformedError` (model echo ≠ `kev-0.8b`, or any `noul`/`confidence`/`probabilities` value outside [0,1]). `probeKevServer({ kevUrl, timeoutMs })` sends a minimal single-noul payload, never throws → `{ ok: true, latencyMs } | { ok: false, status, error }`.
- **Engine switching (`lib/system1.mjs`, new):** `applySystem1Engine(db, patch, { print })` — a KEV target (engine change **or** `kevUrl`/`timeoutMs`/`coldTimeoutMs` change) runs `probeKevServer` under the `coldTimeoutMs` budget **before** persisting; probe failure keeps the previous engine (prints the exact error + `python -m kev.serve --run jaredpalmer/kev-0.8b --port <port>` launch hint, port parsed from `kevUrl`) and returns `{ ok: false, engine, probe }`; probe success persists and registers `setLayaPredictOverride(createKevPredict(target))`. A laya target persists immediately and `clearLayaPredictOverride()` (round-trip AC-06). `initSystem1Engine(settings)` applies the persisted engine at startup with **no probe** — a configured-but-down KEV server must not block UI launch; per-call queries fail visibly instead.
- **UI (`bin/nehanda-ui.mjs`, `lib/slashCommands.mjs`):** `/config` display gains `System-1 engine` / `KEV endpoint` / `KEV timeouts (steady/cold)` lines from `effectiveSystem1(getEffectiveSettings(sessionDb))` with a guarded invalid-block fallback; `/config system1 <laya|kev-0.8b|kevUrl|timeoutMs|coldTimeoutMs> [value]` parses the partial patch (timeouts must be positive integers) and delegates to `applySystem1Engine(sessionDb, patch, { print })` — a failed switch prints `System-1 switch failed — "<engine>" remains active.`. Module-scope startup (after `applyMcpConfig`): `bootstrapSettings(sessionDb, process.cwd())` fails loudly (`[config] <msg>` + exit 1) on an invalid persisted config, then `initSystem1Engine(effectiveSettings)`. The slash catalog lists the four `system1` subcommands (`autocomplete: false`).
- **Degradation contract (unchanged):** if the registered override throws at call time, `queryLaya` writes the stderr warning and returns `degraded: true` with heuristic answers — identical to the pre-#75 sidecar-failure path.

**Behavioral proof:** `tests/unit/system1_config_behavioral.mjs` (AC-01 fail-loud validation + AC-02 bootstrap/init arms, 15 tests), `tests/unit/system1_switch_behavioral.mjs` (AC-03 unreachable / AC-04 reachable / AC-06 round-trip, 3 tests), `tests/unit/kev_adapter_behavioral.mjs` (adapter + probe contract, 13 tests). Live AC-07 evidence (real `kev.serve` on :8008, real ODSE payloads 17.8K / 98.3K chars, no 422 at 49,793 tokens, warm 329 / 630 ms, cold 13,488 / 56,025 ms inside the 90,000 ms budget) is recorded in `.issues/kev-integration-contract.md`.

---

## Batch Mode & Strict Plan Spec (`#77`)

Adds deterministic 1-Task-ID-per-turn batch execution to Nehanda v2 without requiring side files for interactive users, while supporting strict `.yml`/`.md` specs for external plans:

- **Schema (`v2/schema.sql`):** `batch_campaigns` and `batch_tasks` tables persist campaign `mode` (`governed` | `standalone`), `issue_ref`, `pinned_provider`/`pinned_model`, `allowed_paths_json`, `depends_on_json`, `gate`, `proof_path`, and `error_path`.
- **Strict Validator (`v2/lib/batch/spec.mjs`):** `validateBatchSpec` (with `extractYamlFrontmatter` and `parseBatchYaml`) validates `version: 1`, `title`, `mode`, `issue` (required for `governed`), workspace-canonical `allowed_paths` (rejects `..` escapes and absolute paths), admitted `tools`, `pass_cmd`, and acyclic `depends_on` DAGs — failing loudly before any DB write or model call.
- **Controller (`v2/lib/controller.mjs`):**
  - `findConfirmedPlans()` queries `ona-v2-session.db` (`plan` + `plan_approval` events joined with `conversations`) for the active conversation first and uncompleted `project_dir` plans second.
  - `startBatchCampaign()` enforces that early unapproved phases (`explore`..`create_tests`) cannot hop into batch without a `plan_approval` (unless `external: true` for standalone specs).
  - `runBatchStep()` runs the Pre-Turn Guard (next `todo` task whose `depends_on` are `done`, `⛔GATE` operator confirmation), executes 1 Task ID per turn, writes proof to `/tmp/nehanda-batch-<id>/<ID>-proof.log`, and runs the Post-Turn Deterministic Verifier (`pass_cmd` + optional `negative_control_cmd`). Failures write `/tmp/nehanda-batch-<id>/<ID>-error.log`, mark `blocked`, and append `<ID>-fix`; `governed` completion transitions `implement → verify`.
- **UI (`bin/nehanda-ui.mjs`, `lib/slashCommands.mjs`):** `/batch` is registered in `TUI_SLASH_COMMANDS` and `v2Command` dispatch (permitted from `idle` as well as active phases). `/batch` opens the confirmed-plan/file menu; `/batch <file.yml|file.md>` validates and runs the spec after `[y/N]` confirmation.
- **Behavioral proof:** `tests/unit/issue77-batch-mode_behavioral.mjs` (GWT-1..5, 6 tests) and `tests/unit/issue77-batch-spec-coverage_behavioral.mjs` (edge cases & `blocked` → `*-fix` escalation, 3 tests).

