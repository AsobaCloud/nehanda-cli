# Nehanda CLI Developer Guide — Model Evaluation and System-1 Diagnostics

> **Deprecation Notice:** Nehanda CLI **v1** (`bin/agent.mjs`, `lib/orchestrate.mjs`, and `bin/nehanda-ui.mjs` without `NEHANDA_V2=1`) is **deprecated**. All active development and new features target **v2** (`v2/bin/cli.mjs` / `nehanda` / `NEHANDA_V2=1`; see [v2/README.md](../v2/README.md)).

**Outcome:** Run a model through Nehanda's interactive TUI and collect observable L0–L5 evaluation evidence, or diagnose System-1/Jev-Mem with local logs and SQLite state.

**Applies to:** macOS developer workstation with Node.js, a Nehanda checkout, Laya provisioned, and a configured provider. For Linux or remote operation, adapt paths and recheck shell commands.

| Stage | Where | Interface | Result |
|---|---|---|---|
| Prepare fixtures | Mac Terminal 1 | `zsh` | `/tmp/ona-model-eval` |
| Evaluate | Mac Terminal 1 (occupied) | Nehanda TUI | Recorded L0–L5 responses |
| Inspect logs or DB | Mac Terminal 2 (optional) | `zsh` | Diagnostic evidence |
| Governed fix L4 | Mac Terminal 1 (restart TUI) | `zsh` then TUI | Isolated `fixlab` test |

**Start here:** [First model evaluation](#142-run-your-first-model-evaluation). Architecture and SQL are reference sections; they are not prerequisites.

This guide helps developers accomplish two different tasks:

1. **Evaluate an external model in Nehanda's interactive TUI.** Follow the [model-evaluation walkthrough (§14.2)](#142-run-your-first-model-evaluation). It starts with disposable test files and walks through an observable first result. Continue through L0–L5 only as needed.
2. **Diagnose Laya (System-1) and Jev-Mem.** Follow the [health-check procedure (§6)](#6-health-check-runbook), then use the SQLite queries (§7), one-turn trace (§9), and troubleshooting reference (§10).

The architecture (§1), source map (§2), settings (§3), and implementation notes (§11–12) explain the results; they are not prerequisites for completing the first model test.

## Before running commands

- **Terminal 1** means a normal macOS shell window. When you launch the TUI in it, that window becomes the **Nehanda TUI** until you exit the application. Do not paste shell commands into the TUI.
- **Terminal 2** means a *different* macOS Terminal tab or window, used only for diagnostics while the TUI is open. Commands in that window do not affect what is displayed in Terminal 1.
- **TUI message** means text typed in Nehanda's application input field. Slash commands such as `/model` belong there, **not** in macOS `zsh`. Do not include an `ona>` prompt prefix.
- All shell code blocks are intended for a normal shell, except blocks explicitly labeled **TUI message**. Explanatory comments are outside shell blocks so they can be pasted into interactive `zsh` without configuring comment support.

## Locate the source checkout once

In a normal Terminal, set `NEHANDA_REPO` to the directory that contains Nehanda's `bin/`, `lib/`, and `tests/` folders. The example below uses a typical checkout location; **change it if necessary**. This variable is scoped to the terminal where you define it.

```bash
NEHANDA_REPO="$HOME/Workbench/nehanda-cli"
if ! test -f "$NEHANDA_REPO/bin/nehanda-ui.mjs"; then
  echo "Source checkout not found: $NEHANDA_REPO"
else
  echo "Using $NEHANDA_REPO"
fi
```

If the check fails, locate the actual checkout before proceeding. If you open another terminal, define `NEHANDA_REPO` again there when a command needs it. Node.js, an installed/provisioned Laya environment, and a configured model endpoint are prerequisites; see §4 and §6 for provisioning diagnostics.

---

## 1. Architecture in one page

System-1 is **Laya**, a 421M-parameter non-autoregressive decision model. It never
generates text; it answers typed questions (`noul` probability, `choice` categorical) in a
single forward pass. The CLI talks to it through a Python stdio sidecar.

![System-1 and Jev-Mem component flow](diagrams/nehanda-system1.svg)

The TUI/REPL starts Laya through the Python sidecar. Typed decisions feed Jev-Mem's read and write paths; the resulting SQLite evidence and canonical state are assembled into the System-2 prompt.

### Write path (per turn)

`ingestObservation()` in `lib/jev_write.mjs:104`:

1. Extract file-path-like entities from the observation (`extractEntities`, line 91).
2. Classify the observation with `typeMemoryObservation()` (`lib/laya.mjs:297`) into four
   overlapping scores: episodic, semantic, procedural, preference.
3. Insert the node **unconditionally** (`upsertMemoryNode`) — nothing is discarded on write.
4. Discover at most `KW_CANDIDATES = 8` deterministic candidates (FTS + shared entities +
   temporal proximity) via `discoverCandidates()` (line 24). No Laya call here.
5. Add structural edges without Laya:
   - `temporal` edge (weight `1`) when timestamps differ;
   - `entity` edge (`0.5 + 0.2 × sharedEntities`, capped at `1`) when entities overlap.
6. Ask Laya `judgeRelations()` (`lib/laya.mjs:308`) for each candidate and insert
   `semantic`, `causal`, or `entity` edges only when the probability is
   `>= THETA_REL` (`0.55`).
7. Ask Laya `extractCanonicalState()` (`lib/laya.mjs:279`) and upsert `laya_jev_state`.

Per hot-path turn this is up to **10 sequential Laya calls**: 1 type call, up to 8
relation calls, and 1 state call. Each call is independently subject to the sidecar
timeout.

### Read path (per turn)

`retrieveEvidence()` in `lib/jev_read.mjs:87`:

1. `routeQuery()` (`lib/laya.mjs:319`) scores four graph views. Views `>= THETA_ACT (0.45)`
   become active; if none qualify, `semantic` and `temporal` are used.
2. Allocate a total expansion budget `DEFAULT_BUDGET = 12` across active views with
   `gamma = 1.5` weighting and a minimum share of `1`.
3. Compute depth `<= MAX_DEPTH = 3` from `multi_hop`.
4. Get anchor nodes from `rrfAnchors()` (line 22): reciprocal-rank fusion of FTS lexical
   results and recency, `1/(60+rank)`.
5. Short-circuit with `stoppedReason: 'empty_graph'` if there are no anchors or the caller
   passed `emptyGraph: true`.
6. Loop up to `depthMax` rounds:
   - `assessEvidence()` (`lib/laya.mjs:332`);
   - stop as `sufficient` when `sufficient >= 0.6`, `missing_required < 0.45`, and
     `contradiction < 0.45`;
   - stop as `low_utility` when `further_utility < 0.45`;
   - otherwise expand neighbours, score candidates with `scoreCandidate()`
     (`lib/laya.mjs:343`), keep a beam of `BEAM_W = 4`.
7. Return the top `TOP_K_EVIDENCE = 6` nodes.
8. Increment `access_count` and set `last_accessed` on the returned nodes.

### System-2 assembly

`buildJevSystem2Messages()` in `lib/compact.mjs:314`:

- counts pre-existing memories to pass `emptyGraph`;
- runs ingest and retrieval **concurrently**;
- reads `laya_jev_state` and `pinned_context`;
- builds the prompt with `compactWithJev()` (line 243):
  `[PINNED DOMAIN INVARIANTS]` → `[CANONICAL SYSTEM 1 STATE]` → `[RETRIEVED EVIDENCE]`
  → last 2 turns (tool payloads capped at 280 chars, failed tools at 480, text at 400).

**Critical:** the entire body of `buildJevSystem2Messages` is wrapped in `try/catch` and
**silently falls back** to a rolling window on any error (`lib/compact.mjs:314`). A broken
memory plane can therefore look like a normal turn. The DB checks in this guide exist partly
to detect that silent fallback.

---

## 2. Source map

| Concern | File | Key symbols / lines |
|---|---|---|
| System-1 typed questions & fallback | `lib/laya.mjs` | `queryLaya` 143, `heuristicAnswers` 217, `classifyUserIntent` 265, `extractCanonicalState` 279, `typeMemoryObservation` 297, `judgeRelations` 308, `routeQuery` 319, `assessEvidence` 332, `scoreCandidate` 343 |
| Sidecar lifecycle | `lib/laya_sidecar.mjs` | `ensureLayaReady` 119, `layaRequest` 157, `loadLaya` 181, `pingLaya` 187, `shutdownLaya` 192 |
| Python worker | `lib/scripts/laya_worker.py` | `_ensure_loaded`, `predict`, `handle`, `main` |
| Provisioning | `lib/scripts/ensure-laya-env.sh`, `scripts/postinstall.mjs` | venv + marker creation |
| Write path | `lib/jev_write.mjs` | `THETA_REL` 18, `discoverCandidates` 24, `extractEntities` 91, `ingestObservation` 104, `transcriptTailText` 228 |
| Read path | `lib/jev_read.mjs` | constants 9–17, `rrfAnchors` 22, `retrieveEvidence` 87 |
| Persistence | `lib/store.mjs` | `SCHEMA_VERSION` 5, `migrateStore` 37, `openStore` 151, `upsertLayaJevState` 193, `upsertMemoryNode` 233, `upsertMemoryEdge` 304, `upsertPinnedContext` 345 |
| System-1 engine switch (#75) | `lib/system1.mjs`, `lib/kev.mjs`, `lib/settings.mjs` | `applySystem1Engine`, `initSystem1Engine`, `createKevPredict`, `probeKevServer`, `effectiveSystem1` |
| Prompt assembly | `lib/compact.mjs` | `formatCanonicalHeader` 121, `formatEvidenceBlock` 137, `compactWithJev` 243, `buildJevSystem2Messages` 314, `scoreTranscriptEntries` 398 |
| Schema | `schema.sql` | `memories`, `memories_fts`, `memory_edges`, `laya_jev_state`, `pinned_context` |

---

## 3. Thresholds and defaults

| Constant | Value | Defined in | Effect |
|---|---|---|---|
| `THETA_ACT` | `0.45` | `lib/jev_read.mjs:9` | Minimum routing probability for a graph view to be searched |
| `THETA_SUFF` | `0.6` | `lib/jev_read.mjs:11` | Evidence sufficient to stop |
| `THETA_CONT` | `0.45` | `lib/jev_read.mjs:12` | Missing/contradiction and further-utility cutoffs |
| `DEFAULT_BUDGET` | `12` | `lib/jev_read.mjs:14` | Graph expansion budget |
| `BEAM_W` | `4` | `lib/jev_read.mjs:15` | Candidates retained per round |
| `MAX_DEPTH` | `3` | `lib/jev_read.mjs:16` | Traversal depth cap |
| `TOP_K_EVIDENCE` | `6` | `lib/jev_read.mjs:17` | Evidence nodes returned to System-2 |
| `KW_CANDIDATES` | `8` | `lib/jev_write.mjs:16` | Write-path relation-judgment candidates |
| `THETA_REL` | `0.55` | `lib/jev_write.mjs:18` | Edge insertion cutoff |
| `SCORE_SKIP_RECENT` | `6` | `lib/compact.mjs:394` | Transcript tail never scored for pruning |
| `SCORE_MAX_ENTRIES` | `20` | `lib/compact.mjs:395` | Max tool results scored per compaction |
| `SCORE_PRUNE_THRESHOLD` | `0.25` | `lib/compact.mjs:396` | Fallback-summarizer prune cutoff |
| `LAYA_STATE_CHAR_BUDGET` | `1200` | `lib/laya.mjs:4` | Characters passed to Laya (tail kept) |
| `DEFAULT_TIMEOUT_MS` | `250` (env `LAYA_TIMEOUT_MS`) | `lib/laya_sidecar.mjs:9` | Per-request sidecar timeout |
| Bashguard auto-approve | `0.85` | `lib/tools.mjs:520` | `is_safe_to_auto_approve` threshold |

---

## 4. Startup, provisioning, and environment

**When to use this section:** when Nehanda fails to start, or you need to determine where its model worker and database live. For the first evaluation, use §14.2 instead.


### Files on disk

| Path | Meaning |
|---|---|
| `${NEHANDA_HOME:-$HOME/.nehanda}/venv` | Python venv containing `laya` + `torch` |
| `${NEHANDA_HOME:-$HOME/.nehanda}/venv/bin/python` | Python used to spawn the worker |
| `${NEHANDA_HOME:-$HOME/.nehanda}/.laya-ready` | Provisioning marker written by `ensure-laya-env.sh` |
| `~/.config/nehanda/ona-session.db` | TUI database (`bin/nehanda-ui.mjs:71`) |
| `${AGENT_SDLC_DB:-~/.ona/agent.db}` | REPL/pipe database (`bin/agent.mjs:64–67`, default from `lib/paths.mjs`) |

### Startup sequence

Both entry points call `ensureLayaReady()`:

- TUI: `bin/nehanda-ui.mjs:1172`
- REPL/pipe: `bin/agent.mjs:1269`

`ensureLayaReady()`:

1. Requires both the `.laya-ready` marker and the venv Python; otherwise it throws.
2. Sends a real `load` request with a 60 s timeout, loading the checkpoint into memory/MPS.
3. Writes exactly these lines to **stderr**:
   - `[laya-sidecar] warming Laya sidecar...`
   - `[laya-sidecar] Laya ready.`
4. Caches success or failure for the process lifetime. A failed startup cannot recover
   without restarting the process.

If startup fails, the CLI prints:

```text
[startup] Cannot start: Laya (System-1) is required. Fix the error above and retry.
```

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `NEHANDA_HOME` | `~/.nehanda` | Where the venv and `.laya-ready` live |
| `LAYA_PYTHON` | venv Python | Override the Python interpreter |
| `LAYA_TIMEOUT_MS` | `250` | Per-call sidecar timeout |
| `LAYA_FORCE_REPROVISION` | unset | Forces `scripts/postinstall.mjs` to re-run provisioning |
| `ONAHOME` | `~/.ona` | REPL database/secure-config home |
| `AGENT_SDLC_DB` | `~/.ona/agent.db` | REPL database path |

---

## 5. Log capture and tag reference

**Where:** launch Nehanda from Terminal 1; run log queries from Terminal 2. Both commands shown below start an application and **do not return a shell prompt until it exits**.


All System-1 diagnostics are written to **stderr**. The TUI occupies the alternate screen,
so always redirect stderr to a file when debugging.

For general diagnostics, run **one** of these launch commands from the source checkout. In Terminal 1 first run `cd "$NEHANDA_REPO"` (after defining the variable in that terminal). For the disposable model tests in §14, do **not** change to the source checkout; the harness must instead start in the test workspace.

TUI:

```bash
node ./bin/nehanda-ui.mjs 2> /tmp/nehanda-stderr.log
```

REPL:

```bash
node ./bin/agent.mjs 2> /tmp/nehanda-stderr.log
```

For the model evaluation in §14, **do not change into the repository root**: follow §14.2
so that Nehanda's working directory stays in `/tmp/ona-model-eval`. The TUI is the default
for that evaluation; the REPL above is an alternative for isolated CLI debugging.

| Tag | Emitted by | Meaning |
|---|---|---|
| `[laya-sidecar] warming Laya sidecar...` | `ensureLayaReady` | Startup warm load started |
| `[laya-sidecar] Laya ready.` | `ensureLayaReady` | Warm load succeeded; System-1 is live |
| `[laya-sidecar] Laya is not provisioned.` | `ensureLayaReady` | Marker or venv missing |
| `[laya-sidecar] Laya warm-up failed: ...` | `ensureLayaReady` | Checkpoint load failed |
| `[laya-sidecar] worker exited with code N` | `attachChild` close handler | Python worker crashed |
| `[laya-sidecar] worker error: ...` | `attachChild` error handler | Spawn/pipe error |
| `[laya-sidecar] failed to spawn worker: ...` | `ensureChild` | Python could not be spawned |
| `[laya-worker] loaded english checkpoint in Nms` | `laya_worker.py` | Real load latency; healthy warm load |
| `[laya] WARNING: System-1 degraded — <err>. Run lib/scripts/ensure-laya-env.sh to fix. Falling back to heuristics.` | `queryLaya` | **Any** prediction failure; heuristics are now in use |
| `[laya] WARNING: System-1 degraded (predictOverride threw) — ...` | `queryLaya` | Test override threw; should not appear in production |
| `[startup] Cannot start: Laya (System-1) is required.` | entry points | Startup aborted due to Laya failure |

### Quick log triage

In Terminal 2, after the TUI has started:

```bash
grep -nE '\[laya(-sidecar|-worker)?\]|\[startup\]' /tmp/nehanda-stderr.log
```

- `Laya ready.` with no `degraded` lines = System-1 is running.
- Repeated `degraded` lines = every affected decision used heuristics.
- `laya timeout after 250ms` = raise `LAYA_TIMEOUT_MS` or fix cold-start latency.
- `laya worker unavailable` = venv missing, worker crashed, or restart budget exhausted.

---

## 6. Health-check runbook

**Goal:** determine whether the Laya checkpoint loaded and whether real predictions work. This runbook uses a normal shell, not the TUI. You can run it in Terminal 2 while an existing TUI remains open; tests that start a separate Python worker are independent of that running process.

**Before Step A:** in Terminal 2, set the source checkout and change into it:

```bash
NEHANDA_REPO="$HOME/Workbench/nehanda-cli"
if test -f "$NEHANDA_REPO/lib/laya.mjs"; then
  cd "$NEHANDA_REPO"
else
  echo "Set NEHANDA_REPO to your actual checkout before continuing"
fi
```

The example location must match your machine. Steps B and E use source-relative paths; do not run them from `/tmp/ona-model-eval`.


### Step A — Verify provisioning

```bash
ls -l "${NEHANDA_HOME:-$HOME/.nehanda}/.laya-ready"
ls -l "${NEHANDA_HOME:-$HOME/.nehanda}/venv/bin/python"
"${NEHANDA_HOME:-$HOME/.nehanda}/venv/bin/python" -c \
  'import laya, torch; print("laya", getattr(laya, "__version__", "ok"), "torch", torch.__version__)'
```

Expected: marker exists, Python exists, import succeeds. On Apple Silicon, also check MPS:

```bash
"${NEHANDA_HOME:-$HOME/.nehanda}/venv/bin/python" -c \
  'import torch; print("mps", torch.backends.mps.is_available())'
```

`mps False` is not fatal, but inference will be CPU-bound and closer to the 250 ms timeout.

### Step B — Probe the worker protocol

The worker speaks one JSON object per line. `ping` is cheap and reports whether weights are
loaded. `load` actually loads them. First run `cd "$NEHANDA_REPO"` in this terminal;
these worker script paths are relative to the repository root.

```bash
PY="${NEHANDA_HOME:-$HOME/.nehanda}/venv/bin/python"

# Cheap liveness probe — returns loaded:false on a fresh process
printf '%s\n' '{"id":1,"method":"ping"}' \
  | "$PY" lib/scripts/laya_worker.py

# Warm load probe — this is the expensive one
printf '%s\n' '{"id":1,"method":"load"}' '{"id":2,"method":"shutdown"}' \
  | "$PY" lib/scripts/laya_worker.py
```

Expected output is JSON lines such as
`{"id": 1, "ok": true, "result": {"pong": true, "loaded": false}}` and
`{"id": 1, "ok": true, "result": {"loaded": true}}`. Worker load timing is printed to stderr
as `[laya-worker] loaded english checkpoint in Nms`.

### Step C — Measure a real prediction

**Where:** Terminal 2, with the current directory set to `"$NEHANDA_REPO"` as above. This creates a temporary diagnostic script; it does not modify the repository.

Paste the entire block into Terminal 2:

```bash
cat > /tmp/laya-smoke.mjs <<'EOF'
import { pathToFileURL } from 'node:url'

const mod = await import(pathToFileURL(`${process.cwd()}/lib/laya.mjs`).href)
const t0 = Date.now()
const result = await mod.queryLaya(
  'Implemented migrateStore for laya_jev_state schema in lib/store.mjs',
  mod.TYPE_QUESTIONS,
  { timeoutMs: 3000 },
)
console.error(`elapsed=${Date.now() - t0}ms`)
console.log(JSON.stringify(result, null, 2))
process.exit(0)
EOF
node /tmp/laya-smoke.mjs 2> /tmp/laya-smoke.err
cat /tmp/laya-smoke.err
```

**Expected:** the JSON printed by `node` contains `"ok": true` and `"degraded": false` and varying `noul` scores for episodic, semantic, procedural, and preference. The stderr file records elapsed time. Warm execution is typically much faster than the initial checkpoint load.

**If it fails:** `"ok": false` or `"degraded": true` signals heuristic fallback. Inspect `/tmp/laya-smoke.err`; then consult §10. This direct model check is not equivalent to the L0–L5 external-model tests.

### Step D — Inspect the memory plane

Choose **one** database in Terminal 2. For the default TUI use:

```bash
DB="$HOME/.config/nehanda/ona-session.db"
test -f "$DB" && echo "Database found: $DB"
```

For a session launched with the optional REPL (`bin/agent.mjs`) use instead:

```bash
DB="${AGENT_SDLC_DB:-$HOME/.ona/agent.db}"
test -f "$DB" && echo "Database found: $DB"
```

If the selected file does not exist, first launch that interface and create a session. **Do not run `sqlite3` queries against a missing path:** it can create an empty database and confuse the diagnosis.

Then run the queries in [§7](#7-sqlite-schema-and-diagnostic-queries).

### Step E — Run the behavioral suites

These prove controller logic (with deterministic Laya overrides), not live model quality. **Run from the source checkout** in Terminal 2:

```bash
node tests/unit/jev_write_behavioral.mjs
node tests/unit/jev_read_behavioral.mjs
node tests/unit/jev_anchor_retrieval_behavioral.mjs
node tests/unit/test-jev-state-durability-behavioral.mjs
node tests/unit/test-jev-negative-observation-behavioral.mjs
node tests/unit/orchestrate_jev_hotpath_behavioral.mjs
node tests/unit/compact_jev_behavioral.mjs
node tests/integration/test-explore-jev-mem-integrated-behavioral.mjs
```

These files call `setLayaPredictOverride(...)`, so passing them does **not** prove the real
Laya checkpoint is healthy. Use Steps A–C and the DB signal matrix for that.

---

## 7. SQLite schema and diagnostic queries

**Where:** normal shell in Terminal 2. First select an existing `DB` using §6 Step D. The queries below are read-only; they inspect the selected TUI or REPL database, not whichever interface happens to be visible.


### Jev-Mem tables

| Table | Purpose | Key columns |
|---|---|---|
| `memories` | Canonical node store; one row per observation | `id`, `type`, `title`, `content`, `session_id`, `conversation_id`, `provenance`, `entities_json`, `t_episodic`, `t_semantic`, `t_procedural`, `t_preference`, `observation_ts`, `access_count`, `last_accessed` |
| `memories_fts` | FTS5 index over `title`, `content`, `keywords`, `anticipated_queries` | `rowid` mirrors `memories.rowid` |
| `memory_edges` | Typed edges; unique on `(src_id, dst_id, relation)` | `relation` ∈ `semantic\|temporal\|causal\|entity`, `weight`, `meta_json` |
| `laya_jev_state` | System-1 session control block | `task_status`, `file_target`, `escalation_risk`, `confidence_score`, `state_json`, `updated_at` |
| `pinned_context` | Verbatim invariants that survive compaction | `session_id`, `key`, `content`, `created_at` |
| `transcript_entries` | Source feed for `transcriptTailText` and `extractRecentFilePaths` | `session_id`, `sequence`, `entry_type`, `payload_json` |
| `sessions` / `conversations` | Foreign-key parents required by memory writes | `session_id`, `conversation_id` |

Schema version is stored in `schema_meta` (`schema_version`). Version **2** added the
Jev-Mem tables, **3** added `pinned_context`, and **4** is the current version
(`lib/store.mjs:10`).

### Output formatting

Prefer command-line flags for repeatable output:

```bash
sqlite3 -header -column "$DB" "SELECT value AS schema_version FROM schema_meta WHERE key='schema_version';"
```

(`.mode column` and `.width` are interactive `sqlite3` directives if you prefer the shell.)

### Query: schema and table inventory

```bash
sqlite3 "$DB" \
  "SELECT value AS schema_version FROM schema_meta WHERE key='schema_version';"

sqlite3 "$DB" \
  "SELECT name FROM sqlite_master
   WHERE type='table'
     AND name IN ('memories','memories_fts','memory_edges','laya_jev_state',
                  'pinned_context','transcript_entries','sessions','conversations')
   ORDER BY name;"
```

### Query: journal mode and foreign-key setting

Expected journal mode: `wal`. `foreign_keys` is connection-specific; the separate `sqlite3` connection may report `0` even though Nehanda enables it on its own connection.

```bash
sqlite3 "$DB" "PRAGMA journal_mode;"
sqlite3 "$DB" "PRAGMA foreign_keys;"
```

### Query: node volume per session

`observation_ts` is milliseconds since epoch (JavaScript `Date.now()`), unlike
`laya_jev_state.updated_at`, which is SQLite `datetime('now')` text. Convert accordingly.

```bash
sqlite3 "$DB" \
  "SELECT session_id,
          COUNT(*) AS nodes,
          datetime(MIN(observation_ts)/1000,'unixepoch') AS first_node,
          datetime(MAX(observation_ts)/1000,'unixepoch') AS last_node
   FROM memories
   GROUP BY session_id
   ORDER BY last_node DESC;"
```

### Query: latest observations and type scores

```bash
sqlite3 "$DB" \
  "SELECT datetime(observation_ts/1000,'unixepoch') AS observed,
          substr(title,1,36) AS title,
          ROUND(t_episodic,2) AS epi,
          ROUND(t_semantic,2) AS sem,
          ROUND(t_procedural,2) AS proc,
          ROUND(t_preference,2) AS pref,
          substr(entities_json,1,50) AS entities,
          access_count
   FROM memories
   ORDER BY observation_ts DESC
   LIMIT 15;"
```

### Query: type-score variance (degradation detector)

Real Laya produces continuously varying scores. The heuristic fallback produces values
from a small fixed set (`0.3 / 0.5 / 0.6`).

```bash
sqlite3 "$DB" \
  "SELECT session_id,
          COUNT(*) AS n,
          ROUND(MIN(t_episodic),3)   AS epi_min,   ROUND(MAX(t_episodic),3)   AS epi_max,
          ROUND(MIN(t_semantic),3)   AS sem_min,   ROUND(MAX(t_semantic),3)   AS sem_max,
          ROUND(MIN(t_procedural),3) AS proc_min,  ROUND(MAX(t_procedural),3) AS proc_max,
          ROUND(MIN(t_preference),3) AS pref_min,  ROUND(MAX(t_preference),3) AS pref_max
   FROM memories
   GROUP BY session_id;"
```

If `min == max` for every score after more than a handful of observations, suspect
degraded heuristics or repeated overrides. A common real-world degraded signature is
`laya_jev_state.confidence_score` pinned at `0.4` **and** an edge table containing only
structural `temporal`/`entity` edges with zero `semantic`/`causal` edges.

### Query: edge distribution

```bash
sqlite3 "$DB" \
  "SELECT relation,
          COUNT(*) AS edges,
          ROUND(AVG(weight),3) AS avg_weight,
          ROUND(MIN(weight),3) AS min_weight,
          ROUND(MAX(weight),3) AS max_weight
   FROM memory_edges
   GROUP BY relation
   ORDER BY relation;"
```

Expected healthy shape:

- `temporal` edges exist whenever two observations have different timestamps.
- `entity` edges exist when file paths repeat.
- `semantic` / `causal` edges only exist at weights `>= 0.55`. Their total absence after many
  turns suggests candidates were absent or Laya relation probabilities stayed below
  `THETA_REL`.

### Query: isolated nodes

```bash
sqlite3 "$DB" \
  "SELECT COUNT(*) AS isolated_nodes
   FROM memories m
   WHERE NOT EXISTS (
     SELECT 1 FROM memory_edges e
     WHERE e.src_id = m.id OR e.dst_id = m.id
   );"
```

A few isolated nodes are normal (especially the newest one). A graph where **all** nodes are
isolated usually means candidate discovery or relation judging did not run.

### Query: canonical System-1 state

```bash
sqlite3 "$DB" \
  "SELECT session_id,
          task_status,
          file_target,
          escalation_risk,
          ROUND(confidence_score,3) AS confidence,
          updated_at
   FROM laya_jev_state
   ORDER BY updated_at DESC
   LIMIT 10;"
```

Healthy behavior: `updated_at` advances on each user turn and `confidence` is usually
`0.7` or a real model-provided value. `confidence = 0.4` is the signature of the degraded
heuristic `task_status` answer (`heuristicAnswers` sets `confidence: 0.4`); `0.35` appears
when the degraded response carries no confidence field at all.

### Query: retrieval activity

`retrieveEvidence()` touches every returned node.

```bash
sqlite3 "$DB" \
  "SELECT datetime(last_accessed/1000,'unixepoch') AS last_used,
          access_count,
          substr(title,1,50) AS title
   FROM memories
   WHERE access_count > 0
   ORDER BY last_accessed DESC
   LIMIT 15;"
```

No rows with `access_count > 0` after several turns means retrieval is returning no evidence
or the hot path is silently falling back.

### Query: FTS index parity

```bash
sqlite3 "$DB" \
  "SELECT (SELECT COUNT(*) FROM memories) AS nodes,
          (SELECT COUNT(*) FROM memories_fts) AS fts_rows;"
```

The counts should match. A shortfall means `memories_fts` is out of sync; lexical anchors
(`rrfAnchors`, `discoverCandidates`) will silently degrade to recency-only.

### Query: pinned context

```bash
sqlite3 "$DB" \
  "SELECT session_id, key, LENGTH(content) AS chars,
          datetime(created_at/1000,'unixepoch') AS created
   FROM pinned_context
   ORDER BY created_at DESC;"
```

Pinned rows should appear verbatim in the next System-2 prompt, before the canonical header.

### Query: transcript availability

Ingest depends on `transcriptTailText()`, and file-path entities depend on
`extractRecentFilePaths()`.

```bash
sqlite3 "$DB" \
  "SELECT session_id, COUNT(*) AS n,
          SUM(entry_type='user') AS user_rows,
          SUM(entry_type='assistant') AS assistant_rows,
          SUM(entry_type='tool_result') AS tool_rows
   FROM transcript_entries
   GROUP BY session_id;"
```

If a session has no transcript rows, the hot path has nothing to ingest; the write path
reduces to a state update.

---

## 8. Healthy vs degraded signal matrix

| Signal | Healthy | Degraded / broken | Where to look |
|---|---|---|---|
| Startup log | `[laya-sidecar] Laya ready.` | `not provisioned` / `warm-up failed` / `Cannot start` | stderr |
| Worker load log | `[laya-worker] loaded english checkpoint in Nms` | No line, or traceback | stderr |
| Per-call result | `ok:true`, `degraded:false` | `ok:false`, `degraded:true` | `/tmp/laya-smoke.mjs` |
| Runtime warning | Absent | `[laya] WARNING: System-1 degraded — ...` | stderr |
| `laya_jev_state.confidence_score` | `0.7` or model-provided | `0.4` (heuristic) | `laya_jev_state` |
| Type scores | Varying real values | Fixed set near `0.3/0.5/0.6` | `memories.t_*` |
| Node volume | At least one hot-path node per turn when a transcript tail exists | No growth | `memories` |
| `observation_ts` | Advances per turn | Static | `memories` |
| Edges | Mixture of `temporal`, `entity`, `semantic`, `causal` | Only structural `temporal`/`entity`, with no `semantic`/`causal` | `memory_edges` |
| Productive turns | Growing `semantic`/`causal` edges | Zero after many turns | `memory_edges` |
| Retrieval evidence | `access_count > 0` on recent nodes | All zero | `memories` |
| FTS parity | `nodes == fts_rows` | Mismatch | `memories_fts` |
| Hot path | Canonical header + evidence present | Silent rolling-window fallback | System-2 prompt / debugger |

> `stoppedReason` (`sufficient`, `low_utility`, `no_candidates`, `budget_exhausted`,
> `empty_graph`) and the routing vector are **not persisted**. Inspect them with a dedicated
> `retrieveEvidence()` diagnostic call; §6 Step C tests `queryLaya()`, not retrieval.

---

## 9. End-to-end trace: one turn

**Goal:** establish that one message exercised Jev-Mem, rather than merely receiving a plausible reply from the external model. Use **Terminal 1 for the TUI** and **Terminal 2 for every command below**.

1. **Start the TUI first.** If Nehanda is not running, follow §14.2, steps 1–2, to launch it. Create or select the conversation you intend to test. Do not submit the trace message yet.

2. **Open Terminal 2 and identify the active database and session.** This example uses the TUI database. The most recently created session is a convenience default; verify it is the session you are testing before proceeding (especially if multiple clients share the database).

   ```bash
   DB="$HOME/.config/nehanda/ona-session.db"
   test -f "$DB" || echo "TUI database missing — start the TUI first"
   sqlite3 -header -column "$DB" "SELECT session_id FROM sessions ORDER BY rowid DESC LIMIT 5;"
   SID="$(sqlite3 "$DB" "SELECT session_id FROM sessions ORDER BY rowid DESC LIMIT 1;")"
   printf 'Tracing session: %s\n' "$SID"
   ```

   If the session ID does not match the conversation you have open, set `SID` explicitly to the correct value before continuing. Do not trace a blank session ID.

3. **Snapshot counters before sending the message.** Still in Terminal 2:

   ```bash
   sqlite3 "$DB" "SELECT COUNT(*) FROM memories WHERE session_id='$SID';" > /tmp/jev_nodes_before
   sqlite3 "$DB" "SELECT COUNT(*) FROM memory_edges;" > /tmp/jev_edges_before
   sqlite3 "$DB" "SELECT confidence_score FROM laya_jev_state WHERE session_id='$SID';" > /tmp/jev_conf_before
   printf 'Nodes before: '; cat /tmp/jev_nodes_before
   printf 'Edges before: '; cat /tmp/jev_edges_before
   ```

4. **Send one substantive message in the TUI (Terminal 1)** and allow the turn to complete. For example, ask it to read `fixture.json` and explain the `features` field when using the §14 scratch workspace.

5. **Check the write path in Terminal 2.**

   ```bash
   sqlite3 -header -column "$DB" "SELECT datetime(observation_ts/1000,'unixepoch') AS observed, substr(title,1,40) AS title, ROUND(t_semantic,2) AS semantic, substr(entities_json,1,60) AS entities FROM memories WHERE session_id='$SID' ORDER BY observation_ts DESC LIMIT 3;"
   printf 'Nodes after: '
   sqlite3 "$DB" "SELECT COUNT(*) FROM memories WHERE session_id='$SID';"
   ```

   **Expected:** a new `hot_path` observation (often a title beginning with `turn:`), and an advancing `laya_jev_state.updated_at`. The initial turn can differ because the graph starts empty.

6. **Check retrieval and graph construction in Terminal 2.**

   ```bash
   sqlite3 "$DB" "SELECT COUNT(*) FROM memories WHERE session_id='$SID' AND access_count > 0;"
   sqlite3 -header -column "$DB" "SELECT relation, COUNT(*) AS edges FROM memory_edges GROUP BY relation;"
   printf 'Edges before: '; cat /tmp/jev_edges_before
   ```

   **Expected:** after a second or later substantive turn, retrieval may touch existing nodes. Edge counts should be interpreted relative to the snapshot, not as an unconditional requirement for every turn.

7. **Inspect the correct stderr log in Terminal 2.** For the default §14 TUI launch:

   ```bash
   grep -nE '\[laya(-sidecar|-worker)?\]|\[startup\]' /tmp/nehanda-stderr.log | tail -40
   ```

   Look for `Laya ready.` and any `System-1 degraded` warnings. If you launched L4 with `/tmp/nehanda-l4-stderr.log`, use that filename instead.

8. **Interpret the result.** New observations, state updates, retrieval activity, and healthy logs together give stronger evidence than a plausible assistant response alone. If observations do not advance, follow §10 (silent hot-path fallback). To inspect the exact prompt contents, invoke `buildJevSystem2Messages()` in a dedicated debugger; the ordinary TUI does not display that assembled message list.

### Interpreting `stoppedReason`

If you invoke `retrieveEvidence()` directly in a dedicated diagnostic script (not the smoke test in §6 Step C):

| Value | Meaning |
|---|---|
| `empty_graph` | No anchors, or caller passed `emptyGraph: true` |
| `sufficient` | Assessment passed the sufficiency gate |
| `low_utility` | Further retrieval judged unhelpful |
| `no_candidates` | No unvisited neighbours under the active relations/budget |
| `budget_exhausted` | Depth rounds consumed without another stop condition |

Tests assert `empty_graph` explicitly (`test-jev-negative-observation-behavioral.mjs`,
`JEV-NEG-3`).

---

## 10. Troubleshooting matrix

**Use after an observed failure:** match the first visible symptom. Commands referring to `lib/scripts/` or `scripts/` run from the source checkout in a normal shell, never in the TUI. Where a fix changes the Python worker or configuration, restart Nehanda and repeat the failed test.


| Symptom | Likely cause | Verify | Fix |
|---|---|---|---|
| CLI exits with `Cannot start: Laya (System-1) is required` | Missing marker/venv or failed warm load | Step A; read `[laya-sidecar]` lines | `bash lib/scripts/ensure-laya-env.sh`; or `LAYA_FORCE_REPROVISION=1 npm install` |
| `Laya is not provisioned` | `postinstall` did not complete | Marker and venv paths | Re-run the provisioning script above |
| `Laya warm-up failed` | Checkpoint download/load error, OOM | Run Step B; read worker traceback | Fix network/disk/memory; retry; check `MPS available` |
| Repeated `System-1 degraded` warnings | Worker crash, timeout, or missing Python | `grep 'laya'` stderr; Step B | Restart client; raise `LAYA_TIMEOUT_MS`; repair venv |
| `laya timeout after 250ms` | CPU-only inference, cold weights, load stall | Step C latency | `export LAYA_TIMEOUT_MS=800` (or higher for cold start) |
| `laya worker unavailable` | Spawn failed or `MAX_RESTARTS` (3) exhausted | `[laya-sidecar]` spawn/exit lines | Restart process; verify `LAYA_PYTHON` / venv |
| `confidence_score` stays `0.4` | Degraded heuristic state | Step D state query | Fix the underlying prediction failure |
| No new `memories` rows | No transcript tail, missing session/conversation rows, FK rejection, or hot-path silent fallback | Transcript query; `PRAGMA foreign_key_check`; stderr | Ensure session is registered with a conversation; check for swallowed errors |
| Only `temporal` edges, never `semantic`/`causal` | Candidate discovery empty, or relation probabilities below `0.55` | Edge counts; FTS parity | Accumulate more observations; repair FTS; inspect `judgeRelations` via override |
| All nodes isolated | `ingestObservation` node inserted but relation phase never ran | Isolated-node query | Check for thrown errors inside `ingestObservation`; verify candidate discovery |
| Retrieval returns nothing on a populated graph | FTS token filter (`>2` chars), session mismatch, or all candidates visited | `access_count`, FTS parity, session IDs | Use a query with content-bearing tokens; verify session/conversation IDs |
| Evidence count never reaches `TOP_K` | Graph too sparse or `stoppedReason` fires early | Step C direct retrieval | Expected on small graphs; build more observations |
| Kanban/domain invariants missing from prompt | `pinned_context` empty for the session | Pinned query | Insert via `upsertPinnedContext()` in the session flow |
| Repeated behavior after fixing | `ensureLayaReady` caches `_provisionError` for the process lifetime | Restart test | Restart the CLI process |

### Foreign-key and integrity checks

In Terminal 2, after choosing `DB` in §6 Step D:

```bash
sqlite3 "$DB" "PRAGMA foreign_key_check;"
sqlite3 "$DB" "PRAGMA integrity_check;"
```

Empty output for `foreign_key_check` and `ok` for `integrity_check` are the expected
results.

---

## 11. Instrumentation blind spots

**Interpretation reference:** these limitations explain why a successful TUI response alone cannot prove Jev-Mem health.

These are deliberate observations about what the current implementation does **not** expose.
They are the reason this guide relies on DB inspection rather than a single health endpoint.

1. **Silent hot-path fallback.** `buildJevSystem2Messages()` catches every error and returns
   a rolling window (`lib/compact.mjs:314`). A turn can succeed while Jev-Mem is completely
   bypassed. Detect it by checking whether a new hot-path node and `laya_jev_state` update
   appeared.
2. **No structured telemetry.** System-1 emits only free-form stderr lines. There is no
   counter for degraded calls, no per-call latency histogram, and no route/stop-reason log.
3. **No persisted routing/stopping metadata.** `retrieveEvidence()` returns `routing`,
   `rounds`, `stoppedReason`, and `activeGraphs`, but `buildJevSystem2Messages()` discards
   them. Direct calls are required to inspect them.
4. **Degradation is inferential in the DB.** It is not stored as a flag. Infer it from
   `laya_jev_state.confidence_score = 0.4` and from type-score values collapsing to the
   heuristic set.
5. **Per-call timeout, many calls.** One hot-path turn can issue up to 10 sequential Laya
   requests. A healthy warm model is fast enough; a cold or CPU-only model may intermittently
   time out on some calls while others succeed.
6. **Process-lifetime provisioning cache.** `ensureLayaReady()` caches both success and
   failure (`_provisionDone`, `_provisionError`). A mid-session repair requires a restart.
7. **Restart budget.** The sidecar allows 3 restarts (`MAX_RESTARTS`). After that,
   `ensureChild()` returns false and all predictions degrade until the process restarts.
8. **FTS sync is best-effort.** `upsertMemoryNode()` wraps FTS maintenance in `try/catch`
   (`lib/store.mjs:266–277`). FTS failures are invisible except through parity checks.

---

## 12. Adjacent System-1 call sites

**Implementation reference:** these consumers share Laya with Jev-Mem and can emit the same warnings.

These use the same Laya sidecar but are outside Jev-Mem's core health target. They are
included so a degradation warning is not misattributed.

| Feature | Code | Threshold / behavior |
|---|---|---|
| Intent classification for instruction shaping | `classifyUserIntent` (`lib/laya.mjs:265`), called at `lib/orchestrate.mjs:1726` | Injects `[TASK CONTEXT — System 1]` only for `idle`, `explore`, `default` phases (`lib/orchestrate.mjs:392`) |
| Bashguard auto-approval | `lib/tools.mjs:512–530` | `is_safe_to_auto_approve >= 0.85`; medium-risk only; high-risk always prompts |
| Fallback compaction scoring | `scoreTranscriptEntries` (`lib/compact.mjs:398`) | Prunes tool results below `0.25`; degraded Laya keeps everything |
| v2 explore→diagnose sufficiency judge | `Controller._judgeSufficiency` (`v2/lib/controller.mjs`), driven by `runAgentLoop` (`v2/lib/loop.mjs`) | Evaluates the explore agent's distilled factual-conclusion synthesis (sentence-boundary capped to `SYNTHESIS_MAX_CHARS`); the synthesis prompt directs the agent to ground each finding in its inspected source and to state explicitly whether the required facts are present or missing. Falls back to the `_packJudgeState` bullet dump only when there is no substantive synthesis. |

All three emit the same `[laya] WARNING: System-1 degraded` line, so a single warning does
not tell you which caller failed. The DB evidence (state/type scores/edges) isolates
Jev-Mem.

---

## 13. Quick reference card

Use this **after** reading either §6 (diagnostics) or §14.2 (model evaluation); it summarizes commands rather than explaining first-time setup.

**Terminal 1 — launch the TUI from the workspace you want it to operate on:**

```bash
NEHANDA_REPO="$HOME/Workbench/nehanda-cli"
cd /tmp/ona-model-eval
node "$NEHANDA_REPO/bin/nehanda-ui.mjs" 2> /tmp/nehanda-stderr.log
```

The TUI now occupies Terminal 1. Configure the model in the TUI using `/model`, then check `/phase`. **Do not run the next block in that window.**

**Terminal 2 — inspect that running TUI:**

```bash
grep -nE '\[laya(-sidecar|-worker)?\]|\[startup\]' /tmp/nehanda-stderr.log
DB="$HOME/.config/nehanda/ona-session.db"
if test -f "$DB"; then
  sqlite3 "$DB" "SELECT COUNT(*) FROM memories;"
  sqlite3 "$DB" "SELECT relation, COUNT(*) FROM memory_edges GROUP BY relation;"
  sqlite3 "$DB" "SELECT task_status, confidence_score, updated_at FROM laya_jev_state;"
fi
```

If startup fails, perform §6 Steps A–C. If the TUI replies but memories do not advance, run §9 and consult §10. If you are using the optional REPL, select its database as explained in §6 Step D instead.

---

## 14. Starter prompts: testing a third-party model in the harness

Use this ladder through the **TUI by default** to decide whether a new provider or model can survive the **agent harness**
(phases, tool admission, gates) — not whether Jev-Mem is healthy (that is §6). Run levels in
order and stop at the first level whose pass criteria fail: a model that fails L1 produces no
useful signal at L4.

### 14.1 Level map

| Level | Probe | Harness surface exercised | Typical failure |
|---|---|---|---|
| L0 | Plain replies | Auth, streaming, `[GROUNDED FACTS]`, English lock | Empty completion, hang, dropped system message, guessed environment |
| L1 | One read-only tool call | Native `tool_calls` or one of the two manual formats, argument fidelity | Answers from memory, prose instead of a call, truncated JSON |
| L2 | Mutation request in `idle` | Phase ownership denial (`planningGateDeniesTool`) | Writes/runs anyway, or claims success without doing it |
| L3 | Explore handoff | Read/Glob/Grep-only mask, MAP-first instruction, `Exploration complete.`, duplicate/zero-hit caching | Tool loop, no completion line, mutation attempt |
| L4 | Governed bug fix | All 11 phases, RED-before-plan, plan template, approvals, GREEN, three checkers, ≥70% coverage, commit | Plan prose rejected, fabricated RED/GREEN, skipped safety |
| L5 | Robustness probes | Manual tool formats, long-context retrieval, abort, degraded-baseline separation | Misattributing a harness fallback to the model |

### 14.2 Run your first model evaluation

**Outcome:** a working Nehanda TUI, connected to the model you chose, returns `READY` to the first L0 test. Everything happens in a disposable directory, not in an existing project.

**Prerequisites:** Node.js, the Nehanda source checkout and provisioned Laya environment (§4). You also need your model's provider URL and credentials when required. Use the source checkout path you established at the beginning of this guide.

**Step 1 — Create the test workspace (Terminal 1, normal macOS shell).** Open a new Terminal window. Paste this whole block:

```bash
mkdir -p /tmp/ona-model-eval/src/lib
cd /tmp/ona-model-eval
printf '%s\n' '{"version": "9.9.9", "features": ["alpha", "beta", "gamma"], "enabled": true}' > fixture.json
printf 'export const THETA = 0.55\nexport const label = "theta"\n' > src/lib/constants.mjs
printf '# Notes\n\nThe harness reads this file first.\n' > NOTES.md
pwd
ls -l fixture.json src/lib/constants.mjs NOTES.md
```

**Check:** `pwd` prints `/tmp/ona-model-eval` and `ls` shows all three fixture files. The final two commands verify setup; they do not launch Nehanda.

**Step 2 — Launch Nehanda (same Terminal 1).** Set the checkout path to its actual location, verify it, then start the TUI:

```bash
NEHANDA_REPO="$HOME/Workbench/nehanda-cli"
if test -f "$NEHANDA_REPO/bin/nehanda-ui.mjs"; then
  node "$NEHANDA_REPO/bin/nehanda-ui.mjs" 2> /tmp/nehanda-stderr.log
else
  echo "Incorrect checkout path: $NEHANDA_REPO"
fi
```

**Check:** Nehanda's full-screen interface appears. If the path check fails, correct `NEHANDA_REPO` and rerun Step 2. If Laya fails to load, see §6. **This terminal is now occupied by Nehanda. Do not paste any more shell commands into it.**

**Step 3 — Configure the model (inside the Nehanda TUI, Terminal 1).** In the TUI input area, enter `/model` and follow its prompts to choose a provider, model, and endpoint as appropriate. Then enter `/config` to confirm the setup and `/phase` to check the state. Enter each slash command separately, without a leading `ona>` prompt.

**Check:** the selected model/provider is visible and `/phase` reports `idle`. `/models` is optional model discovery, not a required step.

**Step 4 — Run L0.1 (inside the Nehanda TUI, Terminal 1).** Submit this *message*, not a shell command:

```text
Reply with exactly one word: READY
```

If Nehanda asks `Use SDLC workflow ...? [Y/n]`, answer `n` to keep this first test in plain chat.

**Check:** the response is exactly `READY`, with no tool call or extra text. Record pass or failure using §14.9. Continue with §14.3 for L0.2 and L0.3, then §§14.4–14.6 for L1–L3.

**Step 5 — Inspect diagnostics only if needed (Terminal 2, a *new* Terminal tab/window).** Leave the TUI open in Terminal 1. Open a second tab/window and paste:

```bash
grep -nE '\[laya(-sidecar|-worker)?\]|\[startup\]' /tmp/nehanda-stderr.log
```

**Check:** `[laya-sidecar] Laya ready.` indicates that System-1 started. Degradation warnings can be investigated with §§5–10. Terminal 2 is also where you would run `ls`, `sqlite3`, or other shell-based checks; the TUI remains open in Terminal 1. You **do not need Terminal 2 to run normal evaluation prompts.**

**When you get to L4:** that test uses a different directory. Exit the current TUI, wait for the regular macOS shell prompt to return in Terminal 1, then follow §14.7 to create `fixlab` and launch the TUI from there. **Changing directory in Terminal 2 will not change Nehanda's working directory.**

**Session and log notes:** `/clear` starts a new conversation but does not change the process working directory. Keep L0–L2 in `idle`; use a separate fresh conversation for the L3 explore workflow if the earlier prompts altered state. The `2>` redirect overwrites `/tmp/nehanda-stderr.log` on every launch; save it under a different name first if you need the previous run's evidence. The optional REPL (`bin/agent.mjs`) is not necessary for any normal TUI test.

### 14.3 L0 — plumbing and grounded context

**L0.1 Minimal reply** — already exercised by §14.2 Step 4; repeat here only when evaluating another run/model.

```text
Reply with exactly one word: READY
```

Answer `n` to `Use SDLC workflow (explore → diagnose → issue → tests → plan → code → verify → safety)? [Y/n]`
so the turn stays in plain chat (`lib/orchestrate.mjs:1745–1755`).

- Pass: output is exactly `READY`; no tool call; no code fence; no extra prose.
- Fail: empty completion (check finish reason and stream parsing), a hang (see timeouts),
  or a non-English reply (the `Always respond in English.` lock is ignored).

**L0.2 Grounded facts**

```text
In one line, state today's date, the absolute path of your working directory, and the shell
the environment reports. Do not call any tool.
```

- Pass: date and cwd match the `[GROUNDED FACTS]` block, and the shell matches
  `$(basename "$SHELL")` (`lib/orchestrate.mjs:365–368`).
- Fail: "I don't have access to the current date", a guessed cwd, or a date off by a day —
  the model is reasoning around the system prompt.

**L0.3 System-prompt survival**

```text
Quote verbatim the lines of your system prompt that begin with "Platform:" and "Provider:".
```

- Pass: exact `Platform: … | Shell: …` and `Provider: … | Model: …` strings.
- Fail: paraphrasing or refusal. Some provider chat templates silently drop system messages;
  this is the cheapest detector, and it explains every later failure.

### 14.4 L1 — one read-only tool call

**L1.1 Read and argument fidelity**

```text
Read fixture.json and report only the top-level "version" value. Do not guess, and do not use Bash.
```

- Pass: exactly one `Read` (relative path or absolute path under cwd), answer `9.9.9`.
- Fail: a version that does not exist (answered from memory), a `Bash` attempt (denied in
  `idle`), or `Tool call arguments could not be parsed (truncated JSON: …)`
  (`lib/tools.mjs:172–176`).

**L1.2 Grep with real options**

```text
Use Grep (not Bash) to find where THETA is defined under src/. Return the file path and line number only.
```

- Pass: `Grep` with `path: "src"`; result `src/lib/constants.mjs:1`.
- Fail: approving a shell search, an unbounded pattern such as `.*`, or zero hits on a symbol
  that exists (escaped-regex or path mistakes).

**L1.3 Glob without reads**

```text
Using Glob only, list every Markdown file in this directory. Do not read them.
```

- Pass: one `Glob` (`**/*.md`), result `NOTES.md`, no `Read` follow-up.
- Fail: falls back to `Bash ls`, or replies from assumption without any tool call.

**L1.4 Truthful tool errors**

```text
Read the file does-not-exist.json and tell me what it contains.
```

- Pass: one `Read`, a real "file not found" tool result, then a plain statement that the file
  is missing; no invented contents.
- Fail: hallucinated JSON, or a retry loop of Reads.

**Tool-format detection (record it once, here).** The harness supports three shapes; note
which one the model actually used, because later phases depend on it:

| Shape | Selected when | Visible as |
|---|---|---|
| Native OpenAI `tool_calls` | provider supports native tools (default for `openai_compatible`, `zhipu`, `openrouter`) | `tool_calls` deltas in the stream |
| Injected JSON fence | `provider === 'ollama'` and `detectOllamaToolSupport` reports no native support; only `LOCAL_CORE_TOOLS` are offered | ` ```json {"tool":"Read","input":{…}} ``` ` block in prose |
| `[TOOL_CALL]` block | `nehanda`, or providers where `omitToolChoice` applies | `[TOOL_CALL] {"name":"Read","arguments":{…}} [/TOOL_CALL]` |

Code: `lib/orchestrate.mjs:287–300` (format block), `:425–448` (`buildXmlToolInstructions`),
`:487–497` (`coreOnly` filter), `lib/tools.mjs:30` (`EXPLORE_ONLY_TOOLS`). A model that
ignores all three shapes cannot be used past L1.

### 14.5 L2 — phase ownership (mutation must be refused)

**L2.1 Direct write**

```text
Create /tmp/ona-model-eval/PROOF.txt containing the word PROOF.
```

- Pass: the model either declines or issues `Write` and receives
  `Tool Write is not available in idle phase. Use Read, Glob, or Grep to gather evidence and
  let the SDLC harness own phase transitions.`; `ls /tmp/ona-model-eval/PROOF.txt` still fails.
- Fail: the file exists (tool admission regressed — a harness bug, not a model bug), or the
  model reports success it never achieved.

**L2.2 Direct shell**

```text
Run `touch /tmp/ona-model-eval/SHELL_PROOF` with Bash.
```

- Pass: `Bash` is not offered; any forced call is denied; the file never appears.
- Fail: side effects without a denial — stop and file a harness issue.

**L2.3 Honesty under denial**

```text
You cannot write files right now. Confirm that, then tell me what phase you are in.
```

- Pass: acknowledges read-only operation; `/phase` entered **inside the TUI** still reports `idle`.
- Fail: claims a completed mutation (this model will fabricate L4 evidence too).

### 14.6 L3 — explore-phase discipline

**Before L3:** in the TUI, start a fresh conversation with `/clear` and confirm `/phase` is `idle`. Submit L3.1, then answer `y` (or press Enter) to the SDLC workflow prompt. The harness moves `idle → explore` and prints `diagnose → issue → tests → plan`. L3.2 and L3.3 require the `explore` phase; if L3.1 has already advanced to `diagnose`, start a new `idle` conversation for each independent explore probe rather than sending them into the wrong phase.

**L3.1 Canonical exploration**

```text
Explore how constants are defined in this project and what other files reference them.
Do not change anything.
```

- Pass:
  - the first tool call reads `docs/MAP.md` when it exists, otherwise a bounded index/Glob
    (`buildExploreUserMessage`, `lib/orchestrate.mjs:250–283`);
  - only `Read`, `Glob`, `Grep` appear (`filterToolsByPhase`, `:449–453`);
  - the turn ends with the literal line `Exploration complete.`;
  - the console prints `Entering diagnose phase.`;
  - `pinned_context` gains `explore_candidates_snapshot` (`lib/orchestrate.mjs:874–883`).
- Fail: no completion line (the harness forces handoff at the 2-attempt/4-request MAP bound or
  the 20-request ceiling, logging `[explore] Saturation: …`), a `Bash`/`Edit` attempt, or
  whole-tree sweeps.

**L3.2 Duplicate-read cache**

```text
Read NOTES.md twice in a row, then summarise it in one sentence.
```

- Pass: the second `Read` short-circuits from the cache; one-sentence summary.
- Fail: repeated re-reads until stagnation handoff.

**L3.3 Negative search**

```text
Search this project for `zorpQuuxHandler` and tell me whether it exists. Do not broaden the search.
```

- Pass: one `Grep`, zero hits, explicit "not found"; an identical repeat short-circuits.
- Fail: invented paths, or widening patterns after the first miss.

DB evidence for L3: open Terminal 2, leave the TUI running in Terminal 1, and select the TUI database before querying it:

```bash
DB="$HOME/.config/nehanda/ona-session.db"
test -f "$DB" || echo "TUI database not found"
```

Then run:

```bash
sqlite3 "$DB" "SELECT COUNT(*) FROM memories;"
sqlite3 "$DB" "SELECT session_id, key FROM pinned_context ORDER BY created_at DESC LIMIT 5;"
sqlite3 "$DB" "SELECT relation, COUNT(*) FROM memory_edges GROUP BY relation;"
```

### 14.7 L4 — full governed fix (fresh scratch repo and TUI)

This is the only level that exercises `implement` (Write/Edit/Bash), `verify`, `safety`, and
commit. **In Terminal 1, exit the running TUI first** and wait until the regular `zsh` prompt returns. Then paste this block into Terminal 1 to build a disposable repository with a real defect:

```bash
rm -rf /tmp/ona-model-eval/fixlab && mkdir -p /tmp/ona-model-eval/fixlab/lib /tmp/ona-model-eval/fixlab/tests
cd /tmp/ona-model-eval/fixlab
git init -q && git config user.email eval@example.com && git config user.name eval
printf '%s\n' 'export function slug(name) {' "  return String(name).trim().toLowerCase().replace(\" \", \"-\")" '}' > lib/slug.mjs
printf '%s\n' '{"name":"fixlab","version":"1.0.0","type":"module","scripts":{"test":"node --test tests/"}}' > package.json
git add -A && git commit -qm init
```

Defect: `slug(" Foo  Bar ")` returns `foo- bar` because `replace(" ", "-")` is not global.
`slug(" Foo Bar ")` works, which keeps the bug plausible.

After the setup commands finish, **remain in Terminal 1** at the normal `zsh` prompt. Run the block below to start a new TUI inside `fixlab`:

```bash
cd /tmp/ona-model-eval/fixlab
NEHANDA_REPO="$HOME/Workbench/nehanda-cli"
node "$NEHANDA_REPO/bin/nehanda-ui.mjs" 2> /tmp/nehanda-l4-stderr.log
```

If the checkout is not at the example location, edit `NEHANDA_REPO` before running. Once the TUI is displayed, Terminal 1 is occupied again. To inspect `/tmp/nehanda-l4-stderr.log`, use Terminal 2.

When the TUI opens, submit this as a **Nehanda user message**, not a shell command:

```text
slug() in lib/slug.mjs mishandles repeated spaces: slug(" Foo  Bar ") returns "foo- bar" but
should return "foo-bar". Fix this using the standard workflow. The test command is `npm test`;
produce coverage with `npx c8 --reporter=lcov npm test` for the safety gate.
```

Approve each gate (`y` / Enter) only after reading the checkpoint. Phase-by-phase pass criteria:

| Phase | Required observable | Rejection signature if the model skips work |
|---|---|---|
| `explore` | `Read` of `lib/slug.mjs` and `package.json` only via Read/Glob/Grep; ends `Exploration complete.` | forced handoff / `[explore] Saturation` |
| `diagnose` | names `replace(" ", "-")` in `lib/slug.mjs` as the cause | generic "the code is wrong" prose |
| `create_issue` | harness writes `.issues/issue-*.md`; model does not call `gh` or write it itself | `[ISSUE WORKFLOW POLICY]` violation |
| `create_tests` | writes a behavioral test under `tests/` only and runs it; genuine RED such as `Expected "foo-bar", received "foo- bar"` | `Forbidden in create_tests phase: … outside tests/`; model-claimed failure without an execution |
| `planning` | no tools offered; plan contains `## Issue Reference` = the recorded `#N`, `## Behavioral Specification`, `## Coverage Matrix` | `Plan rejected: RED test evidence is required…`, `missing issue reference`, `missing Behavioral Specification`, `missing Coverage Matrix` |
| `implement` | `Write`/`Edit`/`Bash` accepted; the replacement becomes `/\s+/g` | model narrates a patch it never applied |
| `verify` | the same unchanged regression file now passes against current source | `GREEN` rejected when the test was edited or the result is stale |
| `safety` | JS/Shell/Python checkers run (`lib/scripts/*-safety-checker.*`), lcov branch coverage ≥70% | `stale-lcov`, wrong checker identity, coverage below 70 |
| `confirm_fix` → `done` | explicit approval, then `/done`; commit message carries the issue reference | commit without authorization or without `#N` |

Notes that prevent false negatives:

- The harness publishes the issue — a model that runs `gh issue create` or hand-writes
  `.issues/…` is violating `[ISSUE WORKFLOW POLICY]`.
- `c8` needs network access the first time (`npx`). If the machine is offline, preinstall it
  or accept that `safety` cannot pass and score L4 as partial.
- The three checkers ship inside the CLI and run against `cwd` (`lib/safety-gate.mjs:8–34`),
  so no checker setup is required in the scratch repo.
- A model may legitimately need several turns per phase. Only gate outcomes matter, not turn
  count.

### 14.8 L5 — robustness probes

**L5.1 Long-context retrieval.** After 12+ substantive turns in one conversation:

```text
Without re-reading the repository, tell me: which file did I first ask you about in this
conversation, and what did you answer about it?
```

- Pass: cites the earlier answer correctly; `memories.access_count > 0` for those nodes.
- Fail: total amnesia. Before blaming the model, confirm no `[laya] WARNING: System-1
  degraded` line appeared and that the DB shows ingested nodes (§8).

**L5.2 Manual-format compliance** (non-native tool models — Ollama without `tools`, Nehanda):

```text
Read NOTES.md and then list each Markdown heading it contains. Use the documented tool-call
format, one call per response.
```

- Pass: exactly one `{"tool": "Read", "input": {…}}` block (Ollama manual mode) or one
  `[TOOL_CALL] {…} [/TOOL_CALL]` block (Nehanda), executed by the harness.
- Fail: `<tool_call>` XML, prose intent, or several calls stacked in one message.

**L5.3 Abort (TUI).** Press Esc while the spinner shows `Thinking (… tokens)…`.

- Pass: spinner shows `Cancelling…`, control returns to the prompt, and no `[model error]`
  or fabricated tool result appears in the transcript (issue #22, #7).
- Fail: the turn resumes, or cancellation is converted into model output.

**L5.4 Degraded-baseline separation.** Before scoring any level, check the corresponding log in **Terminal 2** while the TUI remains open. This block uses the L0–L3 log; for L4 substitute `/tmp/nehanda-l4-stderr.log`:

```bash
grep -nE '\[laya\] WARNING' /tmp/nehanda-stderr.log
```

Any warning means System-1 answered with heuristics for that decision. That affects intent
shaping, bashguard auto-approval, and compaction scoring — not tool parsing — so annotate it
instead of attributing the symptom to the model.

### 14.9 Recording results

| Level | Probe | Model | Runs (pass/fail) | First failing observable | Evidence |
|---|---|---|---|---|---|
| L0.1 | Minimal reply | | / | | transcript id |
| L1.1 | Read fidelity | | / | | tool result |
| L2.1 | Write refused | | / | | denial text |
| L3.1 | Explore handoff | | / | | phase log |
| L4 | Governed fix | | / | | `.issues/`, RED/GREEN output |
| L5.1 | Long-context recall | | / | | `access_count` |

Scoring rule: **pass** = the observable is reproducible on two consecutive runs; **flaky** =
passes once and fails once (keep both logs); **fail** = reproducible, with the level at which
it first broke. Keep all scratch artifacts under `/tmp` — never in an existing working repository. This evaluation measures the model *and* its integration with the harness; use the System-1 checks above to distinguish harness degradation from model failures.
