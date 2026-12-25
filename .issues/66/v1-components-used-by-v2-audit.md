# Issue #66 — Audit: what v2 uses from v1 (lib/, bin/, substrate)

> **Date:** 2026-12-14 · **Mode:** read-only audit — no production code modified.
> **Question:** if v1 legacy content moves to a gitignored `.deprecated/`, what
> does the live v2 runtime still depend on?
> **Method:** static ESM import graph over `bin/`, `lib/`, `v2/` (relative
> `import`/`export … from` + dynamic `import()`), resolved to files, BFS-layered
> from the governed-v2 seeds. Exercised-symbol checks via `grep -n` on the
> importing files. Doc-side citations are `docs/MAP.md` §“Nehanda v2 terminal
> lifecycle (#66)” (MAP.md:346-352) plus the code citations in each row
> (dual citation, AGENTS.md:43).
>
> **Critical distinction used throughout:** *statically loaded* (ESM imports the
> whole module) vs *exercised* (a symbol is actually called on the governed
> path). Moving a file breaks the first even when the second is narrow — that
> gap is the migration work, and it is flagged per-row.

## 0. Entry wiring (why “v1” and “v2” are not two folders)

| Entry | Wiring | Evidence |
|---|---|---|
| `nehanda` (installed bin) | `v2/bin/cli.mjs` sets `NEHANDA_V2=1`, dynamic-imports `bin/nehanda-ui.mjs` | `package.json:50`; `v2/bin/cli.mjs:1-3`; MAP.md:348 |
| `ona` / `ona-code` (installed bins) | `./bin/agent.mjs` (v1 REPL shell) | `package.json:48-49` |
| `bin/nehanda-ui.mjs` direct, no env | legacy v1 path → `lib/orchestrate.mjs:runUserTurn` | MAP.md:348; `bin/nehanda-ui.mjs:1249` |
| npm payload | one package: `files` includes `bin/`, `lib/`, `v2/`, `scripts/`, `schema.sql` | `package.json:36-46` |

`bin/nehanda-ui.mjs` is therefore a **shared shell**, not v1 code: it imports
*both* engines (`bin/nehanda-ui.mjs:18-22`) and branches at runtime
(`v2Mode = NEHANDA_V2 === '1'`, `bin/nehanda-ui.mjs:1052`; DB file selection
`:76`). The v1-only entry is `bin/agent.mjs`; the v1-only engine is
`lib/orchestrate.mjs` — with one v2-mode exception (§3.3).

## 1. Direct v2 → lib imports (depth 0 — the hard dependencies)

Live v2 files are those the TUI actually constructs:
`v2/lib/controller.mjs`, `v2/lib/loop.mjs`, `v2/lib/context.mjs`,
`v2/lib/workflow/machine.mjs`, `v2/lib/execution/{permissions,sandbox,verification}.mjs`,
`v2/lib/github.mjs`, `v2/lib/memory/{jev,laya}.mjs`, `v2/lib/providers/openai.mjs`,
`v2/lib/tools/index.mjs` (default-tools fallback; production injects tools, §2).

| # | v1 module | Imported by (v2) | Symbols exercised on governed path |
|---|---|---|---|
| 1 | `lib/workflow.mjs` | `v2/lib/controller.mjs:10` | `snapshotTestInputs:404,529,595`, `captureTestExecution:411,536,605`, `getOriginalRedEvidence:525,576,1025,1371`, `getCurrentGreenEvidence:580,932,1303`, `hasCurrentSafetyChecks:1305,1394` |
| 2 | `lib/testEvidence.mjs` | `v2/lib/controller.mjs:11` | `prepareTestEvidenceCommand:403,528,593,995`, `readTestEvidence:406,531,597` |
| 3 | `lib/tools.mjs` | `v2/lib/controller.mjs:12` | `createTestsBashBlock:401` only (see §2 for the bin-wrapper uses) |
| 4 | `lib/bashguard.mjs` | `v2/lib/controller.mjs:13` | `validateBashCommand:401` (fallback when `createTestsBashBlock` passes) |
| 5 | `lib/safety-gate.mjs` | `v2/lib/controller.mjs:17` | `runSafetyChecks:575` |
| 6 | `lib/branch-coverage-collector.mjs` | `v2/lib/controller.mjs:18` | `collectBranchCoverage:622` |
| 7 | `lib/jev_read.mjs` | `v2/lib/controller.mjs:21`; re-export `v2/lib/memory/jev.mjs:2` | `THETA_SUFF/THETA_CONT:294,316`; `retrieveEvidence` via `jev.*:1081,1151` |
| 8 | `lib/jev_write.mjs` | `v2/lib/memory/jev.mjs:1` | `ingestObservation` via `jev.ingestObservation:1166` |
| 9 | `lib/laya.mjs` | `v2/lib/memory/laya.mjs:1` | `assessEvidence:293`, `judgeGrounding:315` (re-exported set also includes `queryLaya, classifyUserIntent, routeQuery, scoreCandidate, GROUNDING_QUESTIONS`) |
| 10 | `lib/laya_sidecar.mjs` | `v2/lib/memory/laya.mjs:2` | `ensureLayaReady`, `layaRequest` (re-exported; startup warm is via bin, §2) |
| 11 | `lib/openaiCompat.mjs` | `v2/lib/providers/openai.mjs:1` | `estimateMessagesTokens`, `clampMaxTokens` (request-boundary clamp) |
| 12 | `lib/mcp.mjs` | `v2/lib/mcp.mjs:1` | re-export shim only — **no live importer found** in `bin/`, `lib/`, `v2/` (dead shim; the live MCP surface is via `lib/tools.mjs` + bin TUI, §2) |

**Cannot move without a v2-side replacement:** rows 1–11. Row 12 is movable
with its shim.

## 2. bin/nehanda-ui governed wrapper → lib (exercised in v2 mode)

On a governed v2 turn the TUI (`bin/nehanda-ui.mjs:1180-1240`) constructs the
controller with lib-backed pieces:

| v1 module | Use in v2 mode | Evidence |
|---|---|---|
| `lib/tools.mjs` | `anthropicToolDefinitions()` filtered to Read/Glob/Grep, wrapped so `execute` → `executeBuiltinTool(sessionDb, {…rt, v2ManagesMemory:true}, …)` with workspace resolution | `bin/nehanda-ui.mjs:19,1182-1195` |
| `lib/store.mjs` | `openStore(NEHANDA_DB)` → `ona-v2-session.db` in v2 mode; `withTransaction` for session bootstrap | `bin/nehanda-ui.mjs:43,76,118`; `lib/store.mjs:130` |
| `lib/laya_sidecar.mjs` | `ensureLayaReady()` startup precondition (exits before first turn on failure) | `bin/nehanda-ui.mjs:44,1283`; MAP.md:349 |
| `lib/modelConfig.mjs` | `modelConfigFromAgent(agent, {resolveApiKey: readApiKey, …})` per turn → provider `baseUrl`/key/model | `bin/nehanda-ui.mjs:24,1042,1079,1199-1204` |
| `lib/instructions.mjs` | `loadInstructions(cwd)` → controller `instructions` | `bin/nehanda-ui.mjs:23,119,1205` |
| `lib/auth.mjs` | key resolution feeding `modelConfigFromAgent` (`readApiKey`); `/model`, `/key`, `/login` flows | `bin/nehanda-ui.mjs:34` |

Shared TUI shell (executed in both modes, so also v2-live):
`lib/ui.mjs`, `lib/slashCommands.mjs`, `lib/modelPicker.mjs`,
`lib/configureProvider.mjs` (→ `lib/modelDiscovery.mjs`), `lib/mcp-config.mjs`,
`lib/mcp.mjs`, `lib/repoMap.mjs` — all directly imported at
`bin/nehanda-ui.mjs:25-45`. These are not governed-SDLC logic, but removing
them breaks the v2 TUI surface (`/model`, `/help`, MCP env, picker).

## 3. Transitive substrate (depth 1–2 — statically loaded via depth-0 imports)

BFS from the §1 seeds reaches 30 lib modules total (12 depth-0 + 18 below).
Everything in this section is pulled in by ESM whole-module loading; several
are only reached through `lib/tools.mjs`, whose governed-path exercised
surface is narrow (§1 row 3, §2 row 1) but whose import list is wide
(`lib/tools.mjs:5-20`).

### 3.1 Depth 1 (direct imports of depth-0 modules)

`lib/store.mjs` (workflow/tools/jev_write), `lib/explore.mjs` (workflow/tools/
branch-coverage; Read-cache state), `lib/hookplane.mjs` (tools/mcp),
`lib/permissions.mjs` (tools), `lib/sandbox.mjs` (tools),
`lib/energy-middleware.mjs` (tools), `lib/team.mjs` (tools),
`lib/worktree.mjs` (tools), `lib/ui.mjs` (tools `formatBlockNotice`),
`lib/orchestrate.mjs` (**dynamic only**, §3.3).

### 3.2 Depth 2 (imports of depth-1 modules)

`lib/paths.mjs` (auth/team), `lib/auth.mjs` (orchestrate), `lib/compact.mjs`
(orchestrate), `lib/issues.mjs` (orchestrate), `lib/modelConfig.mjs`
(orchestrate; also §2 direct), `lib/transcript.mjs` (orchestrate/compact),
`lib/sdlc-evidence.mjs` (orchestrate; MAP.md:349 mirrors its pre-gates),
`lib/sandbox-proxy.mjs` (sandbox).

### 3.3 The orchestrate exception (why the v1 engine is not cleanly separable today)

`lib/orchestrate.mjs` (`runUserTurn`, the v1 engine) is reached from v2 mode
in two exercised ways, despite being “v1”:

1. **Non-SDLC fallback:** operator declines the SDLC gate → 
   `runUserTurn(sessionDb, rt, text, io, {skipSdlcPrompt:true})`
   (`bin/nehanda-ui.mjs:1245`). Declined-SDLC answers are a v2 product
   behaviour, not a v1 leftover.
2. **Subagent tool:** `lib/tools.mjs:toolAgent` dynamic-imports
   `runUserTurn` (`lib/tools.mjs:1154`). Not reachable from the governed
   Read/Glob/Grep wrapper (§2 filters to those three), but reachable from
   any `executeBuiltinTool` caller that can dispatch `Agent`.

Static consequence: the depth-0 closure (30) **equals** the
`lib/orchestrate.mjs` closure (30). There is currently no lib module that
orchestrate needs for v1 that the v2 static graph does not also load — the
entanglement is `lib/tools.mjs` ↔ `lib/orchestrate.mjs`, not the controller.

## 4. Shared non-JS substrate (indirect, path-based)

| Asset | v2 dependence | Evidence |
|---|---|---|
| `schema.sql` (root) | **The live schema.** `lib/store.mjs:7` resolves `../schema.sql`; v2 sessions use the same store + schema, different DB file | `lib/store.mjs:7,130`; `bin/nehanda-ui.mjs:76` |
| `v2/schema.sql` | byte-identical duplicate; **no reader found** (grep: only `lib/store.mjs` references `schema.sql`, and it reads the root one) | `diff schema.sql v2/schema.sql` → identical |
| `lib/scripts/laya_worker.py` + `ensure-laya-env.sh` | Laya System-1 daemon/worker; v2 judges dispatch through `lib/laya.mjs` → sidecar → worker (≤8192-token single-window, else `predict_long`; MAP.md:349) | `lib/laya_sidecar.mjs:10-11` |
| `lib/scripts/{js,shell,python}-safety-checker.*` | safety phase checkers, via both `lib/safety-gate.mjs:13,20,27` and v2's own `v2/lib/execution/verification.mjs:21-23` | controller `runSafetyChecks:575` |
| `lib/tools/*.json` (tool declarations) | loaded by `lib/tools.mjs` (`TOOLS_CONFIG_DIR`, `lib/tools.mjs:33`) whenever the module loads | §2 wrapper |
| DB files | `ona-v2-session.db` (v2) vs `ona-session.db` (v1) — same schema/store, separate data | `bin/nehanda-ui.mjs:76` |

Other `lib/scripts/` (`audit-code-integrity.py`, `odse-transform.py`,
`sandbox-snapshot.py`) had no v2 runtime references in the import/path audit;
treat as unclassified, not as v2-live.

## 5. v1-only (movable first, with entry-point consequences)

Reachable from `bin/agent.mjs` (the `ona`/`ona-code` bins) but **not** from
`bin/nehanda-ui.mjs`'s static graph:

| Module | Only consumer | Consequence of moving |
|---|---|---|
| `lib/app.mjs` | dynamic import `bin/agent.mjs:119` (`startApp`) | breaks `ona` REPL shell only |
| `lib/settings.mjs` | `bin/agent.mjs:13` | breaks `ona` settings bootstrap only |
| `bin/agent.mjs` itself | bins `ona`, `ona-code` (`package.json:48-49`); also `start`/`repl` scripts (`package.json:54-55`) | removes the v1 entries entirely |

Everything else in `bin/agent.mjs`'s graph (35 lib modules) is a subset of
the nehanda-ui graph — `bin/agent.mjs` adds no lib dependency beyond §1–§3
except the two rows above (verified: agent closure 37 files = 35 lib
[shared] + `app.mjs` + `settings.mjs` + itself, modulo `lib/ui.mjs` dynamic
imports which are also bin-shared).

## 6. Orphans (in neither bin's closure)

| Module | References found | Classification |
|---|---|---|
| `lib/anthropicHeaders.mjs` (8 lines) | none in `lib/ bin/ v2/ tests/ scripts/` | dead |
| `lib/testgen.mjs` (146 lines) | none found | dead (verify before deleting) |
| `lib/hookShapeOrder.mjs` | `scripts/verify-sdlc-hook-order.mjs:2` only | script-only; not runtime. Moves with `scripts/` verification or stays |

## 7. v2-side vestiges (not v1, but do not confuse the move)

Found during the audit; these are v2-internal dead weight, separate from any
v1 deprecation:

- `v2/app.mjs` — standalone harness (`startApp` from `lib/app.mjs:1`,
  hard-coded `version: '1.6.0':35`, Ollama defaults `:19-23`); **no importer**.
  Note it is the *only* live-code importer of `lib/app.mjs` besides
  `bin/agent.mjs` — both dead/v1 paths.
- `v2/ui/controller.mjs`, `v2/ui/renderer.mjs`, `v2/lib/ui/shims.mjs` — no
  importers found (production UI is `bin/nehanda-ui.mjs` + `lib/ui.mjs`).
- `v2/prompts/*.md` (11 phases) — no importer found; the controller carries
  its phase prompts in code (`v2/lib/context.mjs`, `v2/lib/controller.mjs`).
- `v2/lib/tools/index.mjs` — stub Read/Glob/Grep; used only as the
  controller's default when `options.tools` is absent (`v2/lib/controller.mjs:53`).
  Production (bin) always injects lib-backed tools (§2).
- `v2/lib/mcp.mjs` — re-export shim, no live importer (§1 row 12).
- `v2/package.json` (`@asobacloud/nehanda-v2@0.1.0`) — independent manifest,
  never published separately (root `files` ships `v2/` inside
  `@asobacloud/nehanda`); version is stale by construction, not a mirror.
- `v2/schema.sql` — duplicate of root `schema.sql`, unread (§4).

## 8. Counts (static import graph, this checkout)

- `lib/` modules: **42**
  - depth-0 governed seeds (§1): **12**
  - transitive substrate (§3, depths 1–2): **18** → v2-direct closure **30**
  - TUI-shell additions via `bin/nehanda-ui.mjs` (§2): **+7**
    (`configureProvider`, `instructions`, `mcp-config`, `modelDiscovery`,
    `modelPicker`, `repoMap`, `slashCommands`) → nehanda-ui lib closure **37**
  - v1-agent-only (§5): **2** (`app`, `settings`)
  - orphans (§6): **3** (`anthropicHeaders`, `hookShapeOrder`, `testgen`)
  - check: 37 + 2 + 3 = 42 ✓
- `bin/nehanda-ui.mjs` static closure: 50 files (37 lib + 12 v2 + itself);
  `bin/agent.mjs` closure: 37 files (36 lib + itself).

## 9. Implication for a `.deprecated/` move (audit conclusion, no action taken)

1. **Move-first safe set is tiny:** `bin/agent.mjs` + `lib/app.mjs` +
   `lib/settings.mjs` (+ orphans §6 after a reference re-check). Everything
   else in `lib/` is loaded by the live `nehanda` (v2) TUI today.
2. **The real v1/v2 boundary is inside `lib/tools.mjs` + `lib/orchestrate.mjs`,**
   not between folders: governed v2 exercises `createTestsBashBlock` +
   Read/Glob/Grep execution, while static loading drags in the full tool
   dispatch, the subagent→`runUserTurn` dynamic import, and (via the bin
   fallback) `runUserTurn` itself. Deprecating v1 *engine* behaviour
   requires replacing (a) the declined-SDLC fallback and (b) `toolAgent`'s
   subagent turn — or accepting their loss — before `lib/orchestrate.mjs`
   (and its exclusive substrate: `lib/compact.mjs`, `lib/issues.mjs`,
   `lib/transcript.mjs`, `lib/sdlc-evidence.mjs`) can move.
3. **Substrate stays regardless:** `lib/store.mjs` + root `schema.sql`,
   Jev (`jev_read/write`), Laya (`laya`, `laya_sidecar`, `lib/scripts/laya_worker.py`),
   safety checkers, `lib/openaiCompat.mjs` token clamp, and the TUI shell
   modules are v2-live by direct exercised use, not by historical accident.
4. **Non-runtime breakage if files move without rewiring:** issue66 behavioral
   tests import lib modules directly; `scripts/sdlc-acceptance.sh` defaults
   `ONA=bin/agent.mjs` and imports `lib/store.mjs`/`lib/permissions.mjs`;
   `scripts/build-artifacts.sh` greps `lib/orchestrate.mjs`/`bin/agent.mjs`;
   `scripts/verify-sdlc-hook-order.mjs` imports `lib/hookShapeOrder.mjs`.
   A move must rewire or retire these explicitly.

*End of audit. No code was changed in producing this document.*
