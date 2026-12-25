# CURRENT_STATE.md — Current State & Configuration Brief

**Repo:** `/Users/shingi/Workbench/nehanda-cli` · **Package:** `@asobacloud/nehanda` v2.0.0 · `type: module` · Node >= 22
**Source of this brief:** the completed read-only exploration recorded in `session.md` (5,887 lines) plus targeted confirmation of files that session.md never read. Facts genuinely absent from session.md are marked **[not in session.md]** — do not treat them as verified.
**Product rule:** **v2 is the product. v1 is sunsetting.** `v2/` (launched via `v2/bin/cli.mjs` / `NEHANDA_V2=1`) is the sole active version. Shared `lib/` files are active only when reachable from the v2 import graph traced in Section 2.

---

## 1. Product Identity & Active v2 Surface (and sunsetting v1 boundary)

### 1.1 Package identity

- `package.json` name `@asobacloud/nehanda`, version **2.0.0**, `type: module`, engines Node **>=22**.
- `bin` entries:
  - `ona` → `./bin/agent.mjs` — **v1** (sunsetting)
  - `ona-code` → `./bin/agent.mjs` — **v1** (sunsetting)
  - `nehanda` → `./v2/bin/cli.mjs` — **v2 (active)**

### 1.2 Active v2 boot chain (the only production path to document)

1. **`v2/bin/cli.mjs`** (3 lines, full file):
   ```js
   #!/usr/bin/env node
   process.env.NEHANDA_V2 = '1'
   await import('../../bin/nehanda-ui.mjs')
   ```
   This is the primary v2 entry point. It sets `NEHANDA_V2='1'` and delegates to the shared Ink adapter.
2. **`bin/nehanda-ui.mjs`** (1309 lines) — the **production Ink adapter** (confirmed by `v2/README.md`: "The production Ink adapter is `bin/nehanda-ui.mjs`"). Dynamically imports React, ink, ink-text-input, chalk, marked, marked-terminal from `node_modules` (lines 52–58). The **v2Mode branch begins at line 1053**; v2 provider is created via `createV2Provider` (base_url default `https://nehanda-ml.asoba.co/v1`, `NEHANDA_BASE_URL` override); workspace resolved via `git rev-parse --show-toplevel` (fallback cwd); explore tools (Read/Glob/Grep) registered from `anthropicToolDefinitions()` wrapped with `resolveWithinWorkspace` path checks (Read default limit 200); `NotebookRead` appended; `createController` at **line 1214**.
3. **`v2/lib/controller.mjs`** (1424 lines) — the v2 harness core. Its 22 import lines are the definitive list of what v2 uses from `lib/` (see Section 2).
4. **DB selection:** `NEHANDA_DIR` (default `~/.config/nehanda`) + `NEHANDA_V2==='1' ? 'ona-v2-session.db' : 'ona-session.db'`. V2 therefore uses `~/.config/nehanda/ona-v2-session.db`.

### 1.3 Operator surface (v2, from `v2/README.md`)

- Commands: `/resume [session-id]`, `/retry`, `/commit`, `/done`. **Esc** cancels the current run leaving it recoverable (checkpoint + recover is a stated design decision).
- Harness design decisions (README): one model + one tool loop; session history and Jev-Mem kept separate; permissions enforced at the tool boundary; checkpoint + recover from durable state.
- The README contains an ownership table, a governed-change table (Explore/Diagnose/Create Issue/Create Tests/Planning/Implement/Verify/Safety/Confirm Fix/Done with required results per phase), and behavioral acceptance criteria.

### 1.4 Sunsetting v1 boundary (what is NOT active)

| v1 surface | Status |
|---|---|
| `bin/agent.mjs` (1292 lines) | Sunsetting — `ona` / `ona-code` bin targets |
| `lib/orchestrate.mjs` (`runUserTurn`, `buildSystemPrompt`) | Sunsetting production code, **but still imported by the `issue66-non-sdlc-loop_behavioral` test** — do not delete without fixing that test |
| `lib/compact.mjs` | Sunsetting |
| `bin/nehanda-ui.mjs` non-v2 path | Sunsetting — applies SEARCH/REPLACE diff blocks via `applyDiffBlocks` (line 1277). **V2 does NOT use diff blocks.** |
| `ona-session.db` (DB file without `NEHANDA_V2=1`) | v1 data file |

### 1.5 v2 scaffolding (present in `v2/`, NOT in the production import graph)

A grep for imports of `v2/app|v2/ui|v2/lib/app` across all production `.mjs/.js/.cjs/.sh` (excluding `node_modules` and tests) returned **empty** — these are imported by nothing outside tests:

- `v2/app.mjs` (62 lines) — an *alternative* main, not the primary boot. The only production file reading `V2_MODEL` / `V2_BASE_URL` / `V2_API_KEY` (defaults `llama3` / `http://localhost:11434/v1` / `ollama`).
- `v2/ui/controller.mjs` (35 lines), `v2/ui/renderer.mjs` (9 lines)
- `v2/lib/mcp.mjs` (5 lines, re-export), `v2/lib/ui/shims.mjs` (9 lines)

Contrast: `v2/lib/memory/jev.mjs` (4 lines) and `v2/lib/memory/laya.mjs` (11 lines) are thin re-export shims **but ARE imported by `controller.mjs`** (lines 9 and 20), so they are active.

---

## 2. Active Module Map (v2 + v2-reachable `lib/` only)

Reachability is defined by the import graph: `v2/bin/cli.mjs` → `bin/nehanda-ui.mjs` (v2Mode branch) → `v2/lib/controller.mjs` → its 22 imports → transitive. Test imports of shared `lib/` modules corroborate reachability. Files listed under "Sunsetting v1" / "Scaffolding" below are intentionally **not** in the tables.

### 2.1 v2 modules (active boot path)

| Path | Layer | Responsibility | Key exports/symbols | Side effects / external deps |
|---|---|---|---|---|
| `v2/bin/cli.mjs` (3 lines) | Entry | Sets `NEHANDA_V2='1'`, imports `bin/nehanda-ui.mjs` | — | `process.env`, dynamic import |
| `bin/nehanda-ui.mjs` (1309) | Production UI adapter (shared file; v2 branch active from line 1053) | Ink TUI; provider creation; explore-tool registration with sandboxed path wrapping; `createController` (line 1214) | v2Mode branch; `applyDiffBlocks` (v1-only, line 1277) | dynamic imports of react/ink/ink-text-input/chalk/marked/marked-terminal from `node_modules`; `git rev-parse --show-toplevel` |
| `v2/lib/controller.mjs` (1424) | Harness core | Phase methods (`beginTask`, `acknowledgeReset`… full list in §5.3), dual-gate judges, `setPhase` with prerequisites + concurrency guard, commit flow | controller methods | node:fs/path/crypto/child_process; imports `./loop.mjs`, `./tools/index.mjs`, `./workflow/machine.mjs`, `./context.mjs`, `./memory/jev.mjs`, `./memory/laya.mjs`, `./execution/{verification,sandbox,permissions}.mjs`, `./github.mjs`, `./notebook.mjs`, and shared `lib/{workflow,testEvidence,tools,bashguard,safety-gate,branch-coverage-collector,jev_read}.mjs` |
| `v2/lib/loop.mjs` (123) | Agent loop | `runAgentLoop` — single-model tool loop with recovery policies (see §5.6) | `runAgentLoop` | none (orchestration only) |
| `v2/lib/tools/index.mjs` (94) | Tool registry | `register()` registry; tools: **Read** (`fs.readFileSync`, schema `{path}`), **Glob** (naive: `readdirSync('.')` filtered by `name.includes(pattern)`), **Grep** (naive: single dir, `line.includes` substring), **NotebookRead**, **NotebookEdit** (op enum insert/replace/delete/move), **NotebookExecute** (mode enum cell/code/verify_clean/shutdown) | `register`, `TOOLS`, `findTool` | node:fs |
| `v2/lib/workflow/machine.mjs` (61) | Phase machine | 11-phase SDLC transitions + per-phase tool admission | `PHASES` = `['idle','explore','diagnose','create_issue','create_tests','planning','implement','verify','safety','confirm_fix','done']`, `canTransition`, `toolAdmissionForPhase`, `planningRequiresApproval()` (always true) | none (pure) |
| `v2/lib/context.mjs` (579) | Context building | Diagnose-pack building (evidence fitting, diagnosis answer/reference extraction), message fitting, deterministic grounding/sufficiency helpers (G2 clause splitting, coverageTargets, missingTargets, relevance) | `assembleDiagnoseRequest`[1], `countEvidence`[19], `fitTaskTerms`[32], `fitLineTerms`[46], `fitDiagnoseEvidence`[69], `extractDiagnosisAnswer`[192], `extractDiagnosisReferences`[259], `deterministicGrounding`[360], `isSubstantiveFinding`[417], `splitEvidence`[432], `fitExploreMessages`[470] | **none — zero imports** (confirmed by grep; pure logic) |
| `v2/lib/providers/openai.mjs` (75) | LLM provider | OpenAI-compatible chat completions; token budgeting (`_requested = options.maxTokens \|\| 4096`, `_ctx = Number(options.contextTokens) \|\| Number(options.num_ctx) \|\| 32768`, `body.max_tokens = clampMaxTokens(_requested, _est, _ctx)`) | `createOpenAICompatProvider` → `{setObserver, invoke}`; returns `{content, reasoning, toolCalls, completion, usage, error:null}` | `fetch` to `baseUrl + '/chat/completions'` (Bearer auth) |
| `v2/lib/github.mjs` (86) | GitHub integration | Issue identity/creation; issues must belong to **Project #4 (Ona Roadmap)**; "publish once then verify" | `parseIssueNumber`, `composeCommitMessage` (`'fix: <desc> (#<n>)'`), `getIssue`, `createIssue`, `findIssueByMarker` (reconciles ambiguous publication), `runGitHub` | `spawnSync 'gh'`, timeout 30000 ms |
| `v2/lib/notebook.mjs` (334) | Notebook runtime | Notebook reading, editing + execution | `resolvePythonBin`[10], `readNotebook`[68], `editNotebook`[108], `executeNotebook`[261] | `spawn` of `v2/lib/scripts/notebook_kernel.py`; node:fs/os/path/crypto |
| `v2/lib/execution/sandbox.mjs` (31) | Path containment | `resolveWithinWorkspace(target, workspace)` — canonical containment **including symlink targets** (walks up via `fs.realpathSync`); throws `'Path outside workspace: <target>'` | `resolveWithinWorkspace` | node:fs |
| `v2/lib/execution/permissions.mjs` (52) | Tool/path permissions | Per-phase tool + write-path policy | `allowedToolsForPhase`, `canUseTool`, `isTestPath` (structural: root `tests/`, `v2/tests/`, `services/<service>/tests/`), `canWritePath` (requires Write/Edit/NotebookEdit capability; workspace-relative targets resolve against workspace; `create_tests` → `isTestPath`; `implement` → approvedPaths membership) | none (structural matching) |
| `v2/lib/execution/verification.mjs` (58) | Verification runner | Regression + safety-checker + coverage runner plumbing | `MIN_BRANCH_COVERAGE = 70`, `findCoverageRunner` (resolves `c8/bin/c8`), `runSafetyCheckers` (3 commands via spawnSync), `runRegressionTests` (spawns `bash -c` with env **deleting `NODE_TEST_CONTEXT`**; returns `{command,cwd,status,stdout,stderr,startedAt,finishedAt}`) | node:child_process |
| `v2/lib/memory/jev.mjs` (4) | Re-export shim (active) | Re-exports Jev memory read/write for the controller | (re-exports of `lib/jev_read.mjs` / `lib/jev_write.mjs`) | none |
| `v2/lib/memory/laya.mjs` (11) | Re-export shim (active) | Re-exports `lib/laya.mjs` for the controller | (re-exports) | none |
| `v2/lib/scripts/notebook_kernel.py` (256) | Kernel subprocess | Executes notebook cells for the Notebook tools **[internal protocol not in session.md]** | kernel protocol handlers | Python (spawned from `notebook.mjs`) |
| `v2/prompts/` (11 `.md` files, one per phase) | Prompts | Phase prompt material — verified file names: `idle.md`, `explore.md`, `diagnose.md`, `create_issue.md`, `create_tests.md`, `planning.md`, `implement.md`, `verify.md`, `safety.md`, `confirm_fix.md`, `done.md` (contents not read) | — | — |
| `v2/schema.sql` (219) | Schema DDL | SQLite schema; **verified byte-identical to root `schema.sql`** (diff → `SCHEMAS IDENTICAL`) | DDL (see §4.2) | — |
| `v2/README.md` (61) | Docs | Operator flow, harness decisions, governed-change table, acceptance criteria | — | — |

**Scaffolding (not in production import graph):** `v2/app.mjs`, `v2/ui/controller.mjs`, `v2/ui/renderer.mjs`, `v2/lib/mcp.mjs`, `v2/lib/ui/shims.mjs` — see §1.5.

### 2.2 Shared `lib/` modules reachable from v2 (active)

| Path | Layer | Responsibility | Key exports/symbols | Side effects / external deps |
|---|---|---|---|---|
| `lib/workflow.mjs` (649) | Workflow & evidence authority | Source/test snapshots, test-execution capture, red/green evidence, safety-check currency, legacy phase normalization, plan schema | `resetExploreReadCache` (re-export), `isMcpMutatingTool`, `isMcpExecutionTool`, `MANDATE_REJECT_REASONS`, `sourceSnapshot`, `snapshotTestInputs`, `captureTestExecution`, `isCurrentTestExecution`, `getOriginalRedEvidence`, `getCurrentGreenEvidence`, `hasCurrentSafetyChecks`, `normalizeLegacyPhase`, `validatePlanSchema`, `ensureEvidenceTables`, `recordRedTestEvidence`, `getRedTestEvidence`, `runSafetyChecks`, `planningGateDeniesTool`, `currentPhaseCycleStartId`, `hasValidExplorationComplete`, `hasValidDiagnosisRecorded`, `canTransition`, `setPhase`, `countPlanScenarios`, `getPhase`, `getBranchCoverageEvidence` | node:fs (walks root, hashes files) |
| `lib/testEvidence.mjs` (82) | Test-artifact plumbing | Rewrites node/pytest commands to emit JUnit/lcov artifacts; parses JUnit back into a verdict | `prepareTestEvidenceCommand` (flags inserted **directly after the runner token, never appended to tail**; respects operator-chosen reporter — marker present → no artifact; node coverage flags only when no `--experimental-test-coverage`), `readTestEvidence` (parses `<testsuites>/<testcase>`; node flat + pytest aggregate shapes; entity unescaping) | node:fs |
| `lib/tools.mjs` | Built-in workspace tools | Tool definitions + execution used by UI adapter and controller. The controller imports it as a **namespace** (`import * as workspaceTools from '../../lib/tools.mjs'`) — `workspaceTools` is the import alias, not an export | `resetExploreReadCache` (re-export from `./explore.mjs`), `dynamicTools` (Map), `EXPLORE_ONLY_TOOLS`=Set(['Read','Glob','Grep']), `TOOL_NAME_ALIASES` (Map), `canonicalToolName`, `normalizeToolInput`, `KNOWN_BUILTIN_TOOLS` (Set), `isKnownTool`, `isExplorePermittedTool`, `createTestsBashBlock(cmd, cwd)`[113], `executeBuiltinTool(db, ctx, toolName, toolInput, io)`[210], `anthropicToolDefinitions()`[1383], `openAICompatToolDefinitions()`[1417], `LOCAL_CORE_TOOLS`=Set(['Read','Write','Edit','Bash','Glob','Grep']), `getMcpToolDefinitions(settings)`[1444], `invalidateMcpToolCache(serverName)`[1490] | node:fs (per tool) |
| `lib/bashguard.mjs` | Bash validation | Guards bash commands before execution (used by `executeTestCommand`); segment-based validation with risk scoring | `validateBashCommand(cmd, cwd)`[16]; internals: `blocked(reason, riskScore='high', remediation=[])`, `checkSegment`, `resolvePath`, `isUnderCwd`, `isDangerousPath`; device-path regexes split PSEUDO (`/dev/null`, `/dev/zero`, `/dev/std*`, `/dev/tty`, `/dev/fd/`, `/dev/pts/`, `/dev/console`) from BLOCK (`sd[a-z]`, `hd[a-z]`, `vd[a-z]`, `xvd[a-z]`, `nvme\d`, `mmcblk\d`, `dis[ck]\d+`, `rdisk\d+`, `mapper/`) | node:fs (path resolution) |
| `lib/safety-gate.mjs` (142) | Safety phase runner | Runs the three hard safety checkers under one shared run identity; records each as a `safety_checker` event | `runSafetyChecks(db, rt, io)`, `CHECKERS` | spawnSync: node (`js-safety-checker.cjs`), `bash` (`shell-safety-checker.sh`), `python3` (`python-safety-checker.py`); timeout 180000, maxBuffer 10 MB |
| `lib/branch-coverage-collector.mjs` (256) | Coverage evidence | Ties an LCOV report to the current GREEN execution identity; if GREEN is stale → `{accepted:false, percent:0, reason:'GREEN evidence is stale…'}` (legal route: `safety` → `verify` re-run) | `collectBranchCoverage(db, rt, options = {})`[85] — single export | node:fs (LCOV at `coverage/branch-coverage.lcov`) |
| `lib/jev_read.mjs` (241) | Jev-Mem retrieval | Constants, RRF anchoring, budgeted beam-search retrieval loop | `THETA_ACT=0.45`, `THETA_SUFF=0.6`, `THETA_CONT=0.45`, `DEFAULT_BUDGET=12`, `BEAM_W=4`, `MAX_DEPTH=3`, `TOP_K_EVIDENCE=6`, `rrfAnchors` (k=60 RRF over FTS MATCH + recency), `retrieveEvidence` | SQLite FTS (`memories_fts`) |
| `lib/jev_write.mjs` | Jev-Mem ingest | Memory observation ingestion (imported by tests and the `memory/jev.mjs` shim): candidate discovery, entity extraction, observation persistence | `KW_CANDIDATES = 8`, `THETA_REL = 0.55`, `discoverCandidates(db, node, limit = KW_CANDIDATES)`, `extractEntities(text, extra = [])`, `ingestObservation(db, {...})`[104], `extractRecentFilePaths(db, sessionId, limit = 20)`, `transcriptTailText(db, sessionId, maxChars = 1200)` | SQLite |
| `lib/laya.mjs` (565) | System-1 facade | All Laya question banks + judgment helpers; `queryLaya` passes state **whole** on every path (no 1200-char clip on canonical path) | `LAYA_STATE_CHAR_BUDGET=1200`, `TASK_STATUS_CRITERIA`, `TYPE_QUESTIONS`, `RELATION_QUESTIONS`, `ROUTE_QUESTIONS`, `EVIDENCE_QUESTIONS`, `CANDIDATE_QUESTIONS`, `SESSION_STATE_QUESTIONS`, `INTENT_QUESTIONS`, `truncateForLaya`, `setLayaPredictOverride` (line 222 — **only location in repo**), `clearLayaPredictOverride`, `queryLaya`, `heuristicAnswers`, `classifyUserIntent`, `extractCanonicalState`, `typeMemoryObservation`, `judgeRelations`, `routeQuery`, `assessEvidence`, `GROUNDING_QUESTIONS`, `judgeGrounding`, `scoreCandidate`, `noulProb`/`choiceOf` (re-exports) | via `lib/laya_sidecar.mjs`; `process.stderr` warnings on degradation |
| `lib/laya_sidecar.mjs` (623) | System-1 IPC | Daemon lifecycle: spawn/claim/health/restart/shutdown over Unix socket (or stdio) | `ensureLayaReady` (hard precondition), `layaRequest`, `loadLaya`, `pingLaya`, `restartLayaDaemon`, `shutdownLaya`, `resetLayaSidecar`, `LAYA_DEFAULT_TIMEOUT_MS` | node:fs/child_process; Unix socket daemon (Python) |
| `lib/scripts/laya_worker.py` (731) | System-1 daemon (Python) | `Router(max_loaded=2, default='multilingual', device=None, preload=False)`; single-window predict ≤ 8192 tokens, `predict_long` above; batched predict; newline-JSON daemon with token auth | `predict`, `predict_long`, `predict_batch`, `handle`, `_handle_inner`, `_health_payload` (`{loaded, revisions, device}`), `_idle_reaper`, `_adopt_lockfile`, `_parent_death_watchdog` | torch/Router via `NEHANDA_HOME/venv/bin/python` |
| `lib/scripts/js-safety-checker.cjs` (328) / `lib/scripts/shell-safety-checker.sh` (310) / `lib/scripts/python-safety-checker.py` (207) | Safety checkers (the three mandated checkers) | Run over the workspace cwd, invoked by `lib/safety-gate.mjs` | — | node / bash / python3 |
| `lib/scripts/ensure-laya-env.sh` (64) | Laya env repair | Referenced from `queryLaya`'s degradation warning ("Run lib/scripts/ensure-laya-env.sh to fix") | — | — |
| `lib/kev.mjs` (179) | System-1 KEV adapter (#75) | `POST /v1/systemone` predict adapter + server probe via `AbortSignal.timeout` (one-shot `coldTimeoutMs`, then `timeoutMs`) | `KevTimeoutError`, `KevHttpError`, `KevMalformedError`, `createKevPredict`, `probeKevServer` | `fetch` to `kevUrl` |
| `lib/system1.mjs` (106) | System-1 engine switch (#75) | Runtime & startup engine selection (`laya` \| `kev-0.8b`) via `setLayaPredictOverride`/`clearLayaPredictOverride`; preflight probe before persist on `/config` switch | `applySystem1Engine`, `initSystem1Engine` | `lib/settings.mjs`, `lib/kev.mjs`, `lib/laya.mjs` |
| `lib/settings.mjs` (217) | Effective settings (#75) | `DEFAULT_EFFECTIVE` (`system1` block: `engine`, `kevUrl`, `timeoutMs`, `coldTimeoutMs`), fail-loud validation, File > DB > Defaults bootstrap | `bootstrapSettings`, `effectiveSystem1`, `getEffectiveSettings`, `updateEffectiveSettings` | SQLite (`settings_snapshot`), `node:fs` |
| `lib/store.mjs` | SQLite store | DB open/migrations for the session DB (imported by tests and UI adapter path). `SCHEMA_PATH` → root `schema.sql`, so both DB files share one schema source; `SCHEMA_VERSION` drives migrations | `SCHEMA_VERSION = 5`, `openStore(dbPath)`[130], `closeStore`, `migrateStore(db)`, `withTransaction(db, fn)`, `upsertSummary`, `upsertLayaJevState`, `getLayaJevState`, `upsertMemoryNode`, `upsertMemoryEdge`, `listMemoryEdges`, `upsertPinnedContext`, `getPinnedContextBlocks`, `removePinnedContext` | **better-sqlite3** (confirmed driver) |
| `lib/ui.mjs` | UI helpers | Rendering/vocabulary helpers for the adapter (banners, provider status, tool-call cards, spinners, secret redaction) | `renderMarkdown`, `maskSecretAnswer`, `redactSensitiveCommand`, `colors`, `printBanner`, `printProviderBanner`, `formatPrompt`, `formatHelp`, `formatMcpHelp`, `formatToolStart`, `formatToolResult`, `formatToolCallCard`, `TOOL_VERBS`, `verbForTool`, `summarizeToolArgs`, `formatToolResultSuffix`, `Spinner`, `formatModelChange`, `formatStatus`, `formatConfig`, `separator`, `formatSessionSummary`, `renderStatusHeader`, `renderModelSwitchNotice`, `formatBlockNotice` | — |
| `lib/openaiCompat.mjs` | Token math + streaming | Message/token estimation, max-tokens clamping, and OpenAI-compatible streaming used by `v2/lib/providers/openai.mjs` | `TOKEN_ESTIMATE_BUFFER = 2048`, `stripThinkingTraces`, `isAbortError`, `estimateMessagesTokens(messages, tools)`, `clampMaxTokens(requestedMaxTokens, estimatedInputTokens, contextTokens)` (both live **here** — confirmed), `streamOpenAIChatCompletion({baseUrl, apiKey, model, messages, tools, io, maxTokens = 8192, …})` | `fetch` streaming |
| `lib/transcript.mjs` | Transcript persistence | Transcript entry persistence + provider message reconstruction (`transcript_entries` table) | `appendEntry(db, sessionId, entryType, payload, toolUseId = null)`[10], `transcriptToAnthropicMessages`[23], `transcriptToOpenAIMessages`[78], `makeUserPayload`[159], `makeAssistantPayload`[163], `makeToolResultPayload`[167], `applyEpistemicFilter(messages, phase)`[189] | SQLite |
| `lib/modelConfig.mjs` | Model config | Model/provider config; `DEFAULT_NEHANDA_ENDPOINT = 'https://nehanda-ml.asoba.co/v1'`[112] (default endpoint) | `supportsCustomModels`[71], `supportsDiscovery`[76], `getDiscoveryEndpoint`[81], `omitToolChoice`[86], `resolveWireModel`[91], `modelConfigFromAgent(agent, {apiKey, resolveApiKey, defaultEndpoint = DEFAULT_NEHANDA_ENDPOINT})`[119], `anthropicBaseUrl`[154], `allModelIds`[158] | env |
| `lib/auth.mjs` | Auth | Credential resolution/persistence (Anthropic + OpenAI-compatible + zhipu keys, secure storage, OAuth) | `getAuthPreference`[14], `resolveAnthropicCredentials(ctx)`[22], `authStatusSummary(ctx)`[79], `saveSecureCredentials({apiKey, bearerToken, zhipuApiKey, openaiCompatApiKey})`[112], `saveOpenAiCompatKey`[124], `resolveOpenAiCompatKey`[133], `resolveZhipuApiKey`[142], `clearSecureCredentials`[149], `interactiveOAuthLogin(io)`[197] | env; secure credential storage |
| `lib/tools/` (4 JSON schemas) | Tool schemas | JSON tool schemas for the four safety/integrity checker tools | `AuditCodeIntegrity.json`, `JsSafetyChecker.json`, `PythonSafetyChecker.json`, `ShellSafetyChecker.json` | — |

**Sunsetting v1 (excluded from the map above):** `bin/agent.mjs`, `lib/orchestrate.mjs`, `lib/compact.mjs`, `bin/nehanda-ui.mjs` non-v2 path. `lib/hookplane`, `mcp`, `testgen` modules (users of `AGENT_SDLC_DB`, `SDLC_DISABLE_ALL_HOOKS`) are v1-era hook machinery **[v2 reachability not established in session.md]**.

---

## 3. Configuration, Environment & Hardcoded Constants

### 3.1 Environment variables (grep counts across the codebase this session)

| Variable | Count | Where | Meaning / default |
|---|---|---|---|
| `HOME` | 7 | multiple | Base for derived paths |
| `AGENT_SDLC_DB` | 7 | hookplane / mcp / testgen / tools.mjs | SDLC DB path override (v1-era hook machinery) |
| `SDLC_DISABLE_ALL_HOOKS` | 3 | hook machinery | `='1'` disables all SDLC hooks |
| `NEHANDA_V2` | 3 | entry + DB selection | `'1'` = v2 mode and v2 DB file (`ona-v2-session.db`) |
| `NEHANDA_PYTHON_BIN` | 3 | python-invoking modules | Python binary override |
| `NEHANDA_HOME` | 2 | laya_sidecar | Laya home; default `~/.nehanda` |
| `NEHANDA_BASE_URL` | 2 | UI adapter modelConfig | Model base URL; default `https://nehanda-ml.asoba.co/v1` |
| `LAYA_PYTHON` | 2 | laya sidecar | Laya Python override |
| `V2_MODEL` | 1 | **scaffold `v2/app.mjs` only** | default `llama3` — **not read by the production path** |
| `V2_BASE_URL` | 1 | **scaffold `v2/app.mjs` only** | default `http://localhost:11434/v1` |
| `V2_API_KEY` | 1 | **scaffold `v2/app.mjs` only** | default `ollama` |
| `NEHANDA_API_KEY` | 2 files | `bin/nehanda-ui.mjs:102` (production: `agent?.api_key \|\| process.env.NEHANDA_API_KEY \|\| ''`); `lib/orchestrate.mjs:2581` (v1) | Fallback API key when the agent entry has no stored key |
| `LAYA_TRANSPORT` | 1 | laya_sidecar | `'stdio'` forces per-process transport; default on macOS/Linux = shared Unix-socket daemon (`SOCK_TRANSPORT`) |
| `LAYA_TIMEOUT_MS` | 1 | laya_sidecar | Base per-request timeout; default **3000** ms |
| `LAYA_SOCKET` | 1 | laya_sidecar | Daemon socket path override; default `os.tmpdir()/laya-<sha256(NEHANDA_HOME)[0:12]>.sock` |
| `LAYA_FORCE_REPROVISION` | 1 | `scripts/postinstall.mjs`[25] | When set, postinstall re-provisions the Laya venv even if the ready marker + venv python already exist (skip-check: `fs.existsSync(MARKER) && fs.existsSync(VENV_PYTHON) && !process.env.LAYA_FORCE_REPROVISION`) |
| `NEHANDA_DIR` | — | DB path | Default `~/.config/nehanda` |

**Worker-side (Python daemon) variables:** `LAYA_SINGLE_WINDOW_TOKENS` (default **8192**), `LAYA_MAX_BATCH` (default **8**), `ISSUE66_WIRE_JOURNAL` (request journaling for debugging).

### 3.2 Paths & derived defaults

| Path | Default | Notes |
|---|---|---|
| Session DB | `NEHANDA_DIR (~/.config/nehanda) + (NEHANDA_V2==='1' ? 'ona-v2-session.db' : 'ona-session.db')` | WAL journal mode |
| Laya venv python | `NEHANDA_HOME/venv/bin/python` (default `~/.nehanda/venv/bin/python`) | Hard readiness precondition |
| Laya ready marker | `NEHANDA_HOME/.laya-ready` | Hard readiness precondition |
| Daemon socket | `os.tmpdir()/laya-<sha256(NEHANDA_HOME)[0:12]>.sock` | `LAYA_SOCKET` override; machine-wide, shared daemon |
| Test-evidence artifacts | `os.tmpdir()/nehanda-test-evidence` | JUnit/lcov artifacts from `prepareTestEvidenceCommand` |
| Branch coverage LCOV | `coverage/branch-coverage.lcov` | Consumed by `branch-coverage-collector.mjs` |
| Workspace | `git rev-parse --show-toplevel`, fallback cwd | Resolved by UI adapter for v2 |

### 3.3 Hardcoded constants by module

**Controller / provider (LLM budget):**
- `contextTokens` default **32768**, `outputTokens` **4096**, `temperature` **0.2** (controller constructor).
- `v2/lib/providers/openai.mjs`: `_requested = options.maxTokens || 4096`; `_ctx = Number(options.contextTokens) || Number(options.num_ctx) || 32768`.
- Read tool default limit **200** (UI adapter registration).
- D6: tool output slice `(-4000)` — the tail is what gets persisted.
- `lib/openaiCompat.mjs`: `TOKEN_ESTIMATE_BUFFER = 2048`; `streamOpenAIChatCompletion` default `maxTokens = 8192`.

**`v2/lib/execution/verification.mjs`:** `MIN_BRANCH_COVERAGE = 70`; coverage runner resolved at `c8/bin/c8`.

**`lib/jev_read.mjs` (retrieval math):**
- `THETA_ACT=0.45`, `THETA_SUFF=0.6`, `THETA_CONT=0.45`, `DEFAULT_BUDGET=12`, `BEAM_W=4`, `MAX_DEPTH=3`, `TOP_K_EVIDENCE=6`; RRF `k=60`; gamma **1.5** softmax; depthMax `min(MAX_DEPTH, max(1, ceil(MAX_DEPTH*(routing.multi_hop||0.3))))`.
- Stop condition: `sufficient >= THETA_SUFF && missing_required < THETA_CONT && contradiction < THETA_CONT` → reason `'sufficient'`; else `further_utility < THETA_CONT` → `'low_utility'`; empty graph → `'empty_graph'`.
- Candidate score = `0.35*relevance + 0.2*relation_useful*(routing[c.via]||0.5) + 0.2*novelty + 0.15*supports_evidence + 0.1*(edgeWeight||0)`.

**`lib/laya.mjs`:** `LAYA_STATE_CHAR_BUDGET=1200` — used only by explicit `truncateForLaya` call sites (canonical `queryLaya` path passes state whole; windowing is the worker's job).

**`lib/jev_write.mjs`:** `THETA_REL = 0.55` (relation gate for candidate edges), `KW_CANDIDATES = 8` (candidate-expansion cap), `extractRecentFilePaths` limit **20**, `transcriptTailText` maxChars **1200**.

**`lib/store.mjs`:** `SCHEMA_VERSION = 5` (migration anchor; v5 adds the `records` table for the `#66` explore-convergence contract).

**`lib/laya_sidecar.mjs`:** `DEFAULT_TIMEOUT_MS = Number(LAYA_TIMEOUT_MS) || 3000`; `MAX_RESTARTS = 3` (restartCount resets only on a healthy full-health pass — RC-11); `effectiveBudgetMs`: tokens ≤ 8192 → flat timeout, else `windows = ceil((tokens-1024)/512)+1`, deadline `min(120000, timeoutMs * max(1, windows))`.

**`lib/scripts/laya_worker.py`:** `_SINGLE_WINDOW_TOKEN_LIMIT = int(LAYA_SINGLE_WINDOW_TOKENS or 8192)`; `_max_batch = int(LAYA_MAX_BATCH or 8)`; `Router(max_loaded=2, default="multilingual", device=None, preload=False)`; `max_len=8192` single-window semantics pinned (vram-audit 3.1.2).

**`lib/safety-gate.mjs`:** spawnSync timeout **180000 ms**, maxBuffer **10 MB**; checker list fixed at JS/Shell/Python (see §2.2).

**`v2/lib/github.mjs`:** `gh` spawnSync timeout **30000 ms**.

**`v2/lib/loop.mjs` recovery constants:** disallowed-tool streak ≥ **3** → throw `'Tool not permitted: <name>'`; `requireObservation` with 0 agent observations **3×** → throw `'Explore did not inspect any sources. The task is retained for retry.'`; consecutive error turns **2** → corrective user message, **≥4** → `ExploreBlocked`.

**UI adapter:** `base_url` default `https://nehanda-ml.asoba.co/v1` (overridden by `NEHANDA_BASE_URL`).

**Scaffold-only defaults (`v2/app.mjs`, NOT production):** model `llama3`, base `http://localhost:11434/v1`, API key `ollama`.

---

## 4. Data, Persistence & System-1 / Daemon Contracts

### 4.1 Store

- SQLite, **`PRAGMA journal_mode = WAL`**.
- DB file: `NEHANDA_DIR` (default `~/.config/nehanda`) + `NEHANDA_V2==='1' ? 'ona-v2-session.db' : 'ona-session.db'`.
- **Root `schema.sql` and `v2/schema.sql` (229 lines) are byte-identical** (verified by diff). Treat them as one schema with two copies — change both together.
- Store plumbing lives in `lib/store.mjs`: driver is **better-sqlite3**; `openStore(dbPath)`[130] / `closeStore` / `migrateStore(db)` (migrations driven by `SCHEMA_VERSION = 5`); `withTransaction(db, fn)` for atomic multi-statement writes; `SCHEMA_PATH` points at root `schema.sql`, so both DB files share one schema source. It also provides the upsert helpers used by the controller and tests (`upsertMemoryNode`, `upsertMemoryEdge`, `listMemoryEdges`, `upsertLayaJevState`, `getLayaJevState`, `upsertPinnedContext`, …).

### 4.2 Tables (from the full 229-line DDL)

`schema_meta` · `conversations` (id, project_dir, created_at, last_active, **phase** default `'idle'`) · `sessions` · `state` · `plans` · `summaries` · `events` · `task_ratings` · `memories` (with Jev-Mem node extensions: `conversation_id`, `session_id`, `provenance`, `entities_json`, `t_episodic/t_semantic/t_procedural/t_preference`, `source_entry_id`, `observation_ts`) · `memories_fts` (**FTS5, porter unicode61**) · `memory_edges` (relation `CHECK IN (semantic, temporal, causal, entity)`, `UNIQUE(src_id, dst_id, relation)`) · `laya_jev_state` · `transcript_entries` · `hook_invocations` · `tool_permission_log` · `settings_snapshot` · `red_evidence` · `safety_evidence` · `test_executions` · `records` (workflow records for explore-convergence).

### 4.3 Event model (v2)

- V2 events are stored with a `v2_` prefix on `event_type`. Observed types: `task`, `phase`, `sufficiency`, `grounding`, `test_execution`, `red`, `green`, `plan`, `plan_approval`, `file_write`, `implementation`, `safety`, `coverage_execution`, `fix_confirmation`, `completion`, `reset_ack`, `v2_diagnose_packaged` / `diagnose_packaged`, `test_result`, `commit_attempt`, `commit_outcome`, `commit_authorization`, `side_effect_attempt`, `side_effect_outcome`, `memory_retrieval`, `inference`, `explore_complete`, `diagnosis`, `phase_tool`, `tool_execution`, `v2_task`, plus `safety_checker` events recorded by `lib/safety-gate.mjs`.
- **Scoping rule:** `taskEvents()` scopes to event ids `>= MAX(id)` of `event_type='v2_task'` — everything belongs to the *current* task cycle.
- On `done`, the engine records `reset_ack` and clears transient exploration state while retaining durable Jev observations; the controller constructor **restores phase from DB (default `'idle'`)** and hydrates `diagnosePackagedEvidence` from the latest `v2_diagnose_packaged` event.

### 4.4 Test / red / green / safety evidence contracts

- `test_executions` is written by `lib/workflow.mjs → captureTestExecution`. **The structured JUnit artifact is AUTHORITATIVE**: when the structured result says red/errored but the pipeline exited 0, `verdictExit` is **forced to 1**. Classification ∈ `infrastructure | red | green | unqualified` (infrastructure regex + assertion regex + structured `failed/errored`). `outputDigest = sha256(first 1000 chars)` — the full output is not persisted (D6: only the `slice(-4000)` tail is retained).
- `getOriginalRedEvidence`: classification `'red'`, event cursor `>= create_tests`, must pass `isCurrentTestExecution` (re-hashes test files + `sourceSnapshot`), prefers manual same-command runs.
- `getCurrentGreenEvidence`: must match `red.command`, be passed+green on the same tests, and be current.
- `red_evidence` rows are inserted when a red test run is recorded; `safety_evidence` / `safety_checker` events carry the shared run identity.
- Coverage: LCOV at `coverage/branch-coverage.lcov`; `lib/branch-coverage-collector.mjs` ties the report to the current GREEN execution identity — **stale GREEN ⇒ `{accepted:false, percent:0, reason:'GREEN evidence is stale…'}`**; the legal route is `safety` → `verify` re-run.

### 4.5 System-1 (Laya) daemon contract

**Transport:**
- `SOCK_TRANSPORT` is the default on macOS/Linux: a **machine-wide shared Unix-socket daemon** at `LAYA_SOCKET || os.tmpdir()/laya-<sha256(NEHANDA_HOME)[0:12]>.sock`. `LAYA_TRANSPORT=stdio` forces a per-process stdio child.
- Wire protocol: **newline-delimited JSON** over one client connection. Requests are authenticated; `admin_shutdown` additionally requires the per-boot daemon token, checked with `secrets.compare_digest` (the sidecar's `restartLayaDaemon` may stop the daemon with that token). A plain client `shutdown` in daemon mode is a **lease release, never a kill**.

**Methods:** `load`, `ping`, `health`, `predict`, `predict_long`, `predict_batch`, `shutdown`, `admin_shutdown`.

**Health payload (contract — both sides depend on it):**
```json
{ "loaded": ["english", "multilingual", …], "revisions": { "<name>": "<rev>" }, "device": { "<name>": "cpu|cuda:…" } }
```
Per-checkpoint `device` strings come from the resident agents' resolved `torch.device` (vram-audit 3.1.5), falling back to the router request, then `"cpu"`.

**Readiness (`ensureLayaReady`, sidecar — HARD precondition):**
1. `LAYA_READY_MARKER` (`NEHANDA_HOME/.laya-ready`) and `VENV_PYTHON` (`NEHANDA_HOME/venv/bin/python`) must exist — failure exits 1.
2. Warm `loadLaya(60000)` must return a health payload whose `loaded` **names both `'english'` AND `'multilingual'`**, with a revisions map and a device map.
3. `restartCount` (cap `MAX_RESTARTS = 3`) resets **only on a healthy full-health pass** (RC-11 fix).

**Windowing (worker, `laya_worker.py`):** state is passed **whole** by every caller. Worker tokenizes (`_state_token_count`): **≤ 8192 tokens → one `Router.predict(model='multilingual', max_len=8192)` forward pass** (pinned semantics, vram-audit 3.1.2); longer → `predict_long`. Batch cap `_max_batch` (default 8).

**Timeout budgeting (sidecar `effectiveBudgetMs`):** tokens ≤ 8192 → flat `LAYA_TIMEOUT_MS` (default 3000); else `windows = ceil((tokens-1024)/512)+1`, deadline `min(120000, timeoutMs * max(1, windows))`.

**Degradation contract (`queryLaya` in `lib/laya.mjs`):** on timeout/failure returns `{ok:false, answers: heuristicAnswers(...), error, degraded:true}` and writes a visible `process.stderr` warning ("System-1 degraded … Run lib/scripts/ensure-laya-env.sh to fix"). Success returns `{ok:true, answers, usage, routing, degraded:false}` where `usage` (`windows`, `state_tokens_dropped`, `truncated`) and `routing` (checkpoint) ride alongside answers and may be **null, never invented**. `assessEvidence` / `judgeGrounding` return **null probabilities + `degraded:true`** when the judge could not judge — heuristic numbers are never dressed up as System-1 verdicts (#66).

**Daemon file lifecycle:** sidecar creates lockfile (wx) with its own Node pid + token; `_adopt_lockfile` rewrites it to the daemon's pid once up; `_cleanup_daemon_files`/`_unlink_if_ours` (token- and inode-checked) remove socket + token file; `_idle_reaper` and `_parent_death_watchdog` manage lifetime. `ISSUE66_WIRE_JOURNAL` env enables per-request journaling in the kept-alive daemon.

- **Runtime engine selection (`#75`):** `lib/system1.mjs` (`applySystem1Engine`, `initSystem1Engine`) switches between `laya` (default sidecar) and `kev-0.8b` (`lib/kev.mjs` `createKevPredict` / `probeKevServer`, `POST /v1/systemone`) exclusively via `setLayaPredictOverride`/`clearLayaPredictOverride` (`lib/laya.mjs:222`). `system1` config (`engine`, `kevUrl`, `timeoutMs: 3000`, `coldTimeoutMs: 90000`) is validated fail-loud in `lib/settings.mjs`.

### 4.6 Jev-Mem (System-2 memory)

- Stored in `memories` + `memory_edges` + `memories_fts`; edge relations limited to `semantic|temporal|causal|entity`.
- Read path: `lib/jev_read.mjs → retrieveEvidence` (RRF anchoring with k=60 over FTS MATCH + recency; active graphs filtered by routing ≥ `THETA_ACT`, fallback `['semantic','temporal']`; gamma-1.5 softmax budget weights; beam W=4, depth ≤ 3; per-round `assessEvidence` stop conditions as in §3.3).
- Write path: `lib/jev_write.mjs` — `ingestObservation(db, {...})`[104] persists observations; candidate expansion via `discoverCandidates` (`KW_CANDIDATES = 8`, relation gate `THETA_REL = 0.55`); `extractEntities` populates `entities_json`; context pulled with `extractRecentFilePaths` (limit 20) and `transcriptTailText` (maxChars 1200).
- The controller keeps **session history and Jev-Mem separate** (README design decision); retrieval results are persisted as `memory_retrieval` events and judged via the dual gates (§5.4).

---

## 5. Control Flow, Gates & Invariants

### 5.1 Boot flow

`nehanda` → `v2/bin/cli.mjs` (`NEHANDA_V2='1'`) → `bin/nehanda-ui.mjs` (v2Mode branch, line 1053) → model config (base_url default `https://nehanda-ml.asoba.co/v1`) → workspace via `git rev-parse --show-toplevel` → register sandboxed explore tools (Read limit 200, Glob, Grep, NotebookRead) → `createV2Provider` (observer records entries) → `createController` (line 1214) → restore phase from DB (default `idle`).

### 5.2 Phase machine (11-phase SDLC)

`PHASES = ['idle','explore','diagnose','create_issue','create_tests','planning','implement','verify','safety','confirm_fix','done']` in `v2/lib/workflow/machine.mjs`. Forward, retry, and reset edges are defined in `PHASE_TRANSITIONS`; `canTransition(from,to)` = `PHASE_TRANSITIONS[from].includes(to)`; `toolAdmissionForPhase` restricts tools per phase; `planningRequiresApproval()` returns true (planning always needs operator approval). Legacy migration: `normalizeLegacyPhase` maps phase `'test'` → `'verify'` if an implement event exists, else `'create_tests'`.

### 5.3 Controller phase methods (governed change)

| Method | Gate / behavior |
|---|---|
| `beginTask` | Starts a task cycle (`v2_task` event; `taskEvents()` scoping resets) |
| `acknowledgeReset` | Records `reset_ack`, clears transient exploration state, retains durable Jev |
| `executeTestCommand` | bashguard `validateBashCommand` → `prepareTestEvidenceCommand` → `snapshotTestInputs` → `verification.runRegressionTests` (bash -c, env **deletes `NODE_TEST_CONTEXT`**) → `readTestEvidence` → `captureTestExecution`; on red → insert `red_evidence` + record `red` event |
| `submitPlan` | Requires **files + scenarios + testMapping**; `sha256` `planHash`; **`askOperator` approval** (planning gate) |
| `applyEdit` | `canWritePath` + `resolveWithinWorkspace` (symlink-canonical containment) |
| `completeImplementation` | Closes implement; records `implementation` |
| `runOriginalRegression` | **verify phase only** — re-runs the *exact* original `red.command` |
| `runSafetyPhase` | `safetyGate.runSafetyChecks` + coverage re-run; `MIN_BRANCH_COVERAGE=70` on changed-production coverage |
| `confirmFix` | `askOperator` yes/no with **identity re-check** |
| `commitVerifiedChanges` | **`done` phase only**; `composeCommitMessage` (`'fix: <desc> (#<n>)'`); `git rev-parse HEAD` |

`setPhase` invariants: `canTransition` check → `phasePrerequisite` (throws `'Phase prerequisite not met'`) → guarded UPDATE with concurrent-change detection (throws `'Phase changed concurrently; reload the session before continuing.'`).

### 5.4 Dual-gate acceptance (sufficiency + grounding)

- `_judgeSufficiency` = `laya.assessEvidence` (System-1) **+** `_deterministicSufficiency` (deterministic floor: G2 clause splitting, `coverageTargets`, `missingTargets`, relevance).
- `_judgeGrounding` = `laya.judgeGrounding` **+** `deterministicGrounding` (`v2/lib/context.mjs`).
- Verdict `ok = thresholds met` (thresholds are the `THETA_*` constants); if `r.degraded` is true in `_judgeSufficiency` or `_judgeGrounding` (`v2/lib/controller.mjs:345-378`), the controller records the degraded event and throws `LayaUnavailableError` (fail-loud). `ENVELOPE_KEYS` handles unwrapping of envelope-shaped answers, and `_packJudgeState` enforces `JUDGE_STATE_BUDGET = 20000` (drop-oldest trimming). This dual gate **supersedes the earlier last-eight / 180 / 400 / 80 / 1200 cuts**.

### 5.5 Verification invariants

- **Safety gate is all-or-nothing:** `hasCurrentSafetyChecks` requires **ALL THREE** latest checker runs `passed === true`, `exit_code 0`, under a **single shared `runId`** (`runs.size === 1`), and `sources === live sourceSnapshot(cwd)`.
- **Red-green identity:** GREEN must match the original RED command, test set, and pass currency re-hashing; otherwise coverage is rejected as stale (§4.4).
- **Branch coverage:** ≥ 70% on changed-production branches is the passing bar (`MIN_BRANCH_COVERAGE=70`, mirrored by AGENTS.md).

### 5.6 Agent-loop invariants (`v2/lib/loop.mjs`)

- System prompt: *"Explore the workspace for evidence relevant to the user's task… Start with AGENTS.md and docs/MAP.md at the project root."*
- Disallowed tool → structured per-call error; `disallowedToolStreak >= 3` → throw `'Tool not permitted: <name>'`.
- `requireObservation` with 0 agent observations **3×** → throw `'Explore did not inspect any sources. The task is retained for retry.'`
- Consecutive error turns: **2** → corrective user message; **≥ 4** → `ExploreBlocked`.
- **D5:** `isCancelled()` checked at loop top AND post-execution.
- Failed tool executions are **returned to the model as error results** (not fatal); `maxIterations` defaults to `40` (exceeding it throws); `stagnationTurns >= 2` (consecutive turns with zero novel non-error calls via `/private`-normalized `noveltyKey`) triggers a forced `<250`-word summary so the sufficiency judge runs.

### 5.7 GitHub / commit invariants

- The issue **must belong to Project #4 (Ona Roadmap)**; `getIssue` performs identity verification; `createIssue` publishes once then verifies; `findIssueByMarker` reconciles ambiguous publication. Commit message format is fixed: `fix: <desc> (#<n>)`.

---

## 6. Testing, Verification & Known Tech Debt

### 6.1 Test entry point

- **`npm test` = `test:unit:issue66` = `node --test --test-concurrency=1`** over six behavioral suites: `issue66-harness_behavioral`, `issue66-workflow-gates_behavioral`, `issue66-worker-laya_behavioral`, `issue66-explore-diagnose_behavioral`, `issue66-ui_behavioral`, `issue66-non-sdlc-loop_behavioral`.
- Additional unit tests in `tests/unit/`: `kev_adapter_behavioral.mjs` (`#75`), `system1_config_behavioral.mjs` (`#75`), `system1_switch_behavioral.mjs` (`#75`), `v2-notebook-tooling_behavioral.mjs` (`#72`), `vllm_tunnel_behavioral.mjs` (`#70`), `vllm_tunnel_ubuntu_behavioral.mjs` (`#70`), `developer-guide-v2-map_behavioral.mjs`, and `issue66-e2e-duration-feature_behavioral.mjs` (`#66`/`#76`).
- Supplementary: `scripts/sdlc-acceptance.sh` (375 lines) and `scripts/verify-sdlc-hook-order.mjs` (26 lines).

### 6.2 Conventions & verification method

- Behavioral tests use the `_behavioral` suffix (AGENTS.md: TDD red-green-refactor, behavioral Given-When-Then specs, ≥70% of plausible behavioral paths, branch coverage ≥70% of changed production).
- **`setLayaPredictOverride` exists ONLY at `lib/laya.mjs:222`** and is **deliberately NOT used by the behavioral tests** — the worker-laya behavioral suite drives the real worker (no `opts.predict` stubs, no `pty.fork()` drivers).
- The three mandated safety checkers (`node lib/scripts/js-safety-checker.cjs .`, `bash lib/scripts/shell-safety-checker.sh .`, `python3 lib/scripts/python-safety-checker.py .`) are themselves the `safety` phase and must pass with a shared run identity (§5.5).
- Test import surface (corroborates the Section 2 map): `store.mjs`, `tools.mjs`, `orchestrate.mjs` (v1 — via non-sdlc-loop suite), `workflow.mjs`, `jev_read.mjs`, `jev_write.mjs`, `laya.mjs`, `bashguard.mjs`, `ui.mjs`, `openaiCompat.mjs`, `transcript.mjs`, `modelConfig.mjs`, `auth.mjs`, plus v2 modules (`controller`, `machine`, `sandbox`, `providers/openai`, `github`).

### 6.3 Known tech debt (verified this session)

1. **`package.json` references scripts/files that do not exist on disk:** `test:bugs` → `tests/bugs/run-all.sh` (missing); `test:property` → `tests/property/run-settings-persistence-tests.sh` (missing); `test:unit` → `tests/unit/run-all.sh` (missing); `test:sandbox` → `tests/unit/sandbox_os_behavioral.mjs` + `tests/unit/sandbox_execution_behavioral.mjs` (both missing). `tests/` contains only `unit/`.
2. **Dead v2 scaffolding in the tree:** `v2/app.mjs`, `v2/ui/controller.mjs`, `v2/ui/renderer.mjs`, `v2/lib/mcp.mjs`, `v2/lib/ui/shims.mjs` — imported by nothing outside tests; the only production readers of `V2_MODEL`/`V2_BASE_URL`/`V2_API_KEY`.
3. **Sunsetting v1 still ships:** `bin/agent.mjs` (1292 lines), `lib/orchestrate.mjs` (still imported by the non-sdlc-loop test), `lib/compact.mjs`; v1 SEARCH/REPLACE diff path in `bin/nehanda-ui.mjs` (`applyDiffBlocks`, line 1277).
4. **Naive explore tools:** `Glob` is `readdirSync('.')` + `name.includes(pattern)`; `Grep` is single-directory `line.includes` substring — both in `v2/lib/tools/index.mjs` (not a ripgrep-class implementation).
5. **v1-era hook machinery:** `AGENT_SDLC_DB` (7 uses) and `SDLC_DISABLE_ALL_HOOKS` (3 uses) live in hookplane/mcp/testgen-era modules; **[their v2 reachability was not established in session.md]**.
6. **Doc drift candidates:** root vs v2 `schema.sql` are identical (no drift there), but `package.json` bin entries still expose v1 names (`ona`, `ona-code`) alongside v2 `nehanda`.

---

## 7. Ground-Truth Cheat Sheet for Downstream LLMs

1. **To change active CLI behavior / boot:** edit `v2/lib/controller.mjs` (or `v2/lib/loop.mjs` for loop policy, `v2/lib/providers/openai.mjs` for LLM calls; UI changes go in the v2Mode branch of `bin/nehanda-ui.mjs` from line 1053). — **Do NOT touch `v2/app.mjs` (dead scaffold) or `bin/agent.mjs` (v1, sunsetting).**
2. **To change what a phase may do** (transitions, tool admission, write paths): edit `v2/lib/workflow/machine.mjs` + `v2/lib/execution/permissions.mjs` + `v2/lib/execution/sandbox.mjs`, with gate logic in `lib/workflow.mjs`. — **Do NOT touch `lib/compact.mjs` or `lib/orchestrate.mjs` (v1).**
3. **To change the DB file/location:** edit the `NEHANDA_DIR` + `NEHANDA_V2` ternary that selects `ona-v2-session.db` vs `ona-session.db`. — **Do NOT edit `v2/schema.sql` without updating root `schema.sql` identically (they must stay byte-identical).**
4. **To change commit/issue conventions:** edit `composeCommitMessage` / `getIssue` in `v2/lib/github.mjs` (format `fix: <desc> (#<n>)`; issue must be in Project #4). — **Do NOT touch `lib/orchestrate.mjs` for this.**
5. **To change Laya (System-1) thresholds / retrieval behavior:** edit `THETA_ACT`/`THETA_SUFF`/`THETA_CONT`, budget, beam/depth constants and the candidate-score weights in `lib/jev_read.mjs`. — **Do NOT edit the question banks in `lib/laya.mjs` to change thresholds, and do NOT re-introduce a 1200-char state clip on the `queryLaya` path** (`LAYA_STATE_CHAR_BUDGET` belongs only at explicit `truncateForLaya` call sites; windowing is the worker's job).
6. **To change the safety phase:** edit `CHECKERS` in `lib/safety-gate.mjs` and the checker scripts in `lib/scripts/*-safety-checker.{cjs,sh,py}`. — **Do NOT confuse it with `runSafetyCheckers` in `v2/lib/execution/verification.mjs`** (that file is the regression/coverage runner plumbing, and its `MIN_BRANCH_COVERAGE=70` is the coverage bar).
7. **To change test-command rewriting or evidence parsing:** edit `lib/testEvidence.mjs` (`prepareTestEvidenceCommand` / `readTestEvidence`). — **Do NOT hardcode runner flags in `controller.mjs`**, and never append evidence flags to the command tail (they are inserted directly after the runner token; an operator-chosen reporter marker suppresses the artifact).
8. **To change the System-1 daemon contract:** edit `lib/laya_sidecar.mjs` and `lib/scripts/laya_worker.py` **together**. — **Keep the health payload `{loaded, revisions, device}` in sync on both sides; readiness hard-requires both `'english'` and `'multilingual'` checkpoints; keep `MAX_RESTARTS=3` and the RC-11 "reset only on healthy full-health pass" rule intact.**

---

*End of brief. Regenerate only from a fresh read-only exploration; mark any fact not traceable to `session.md` or a confirmed file read as [not in session.md].*