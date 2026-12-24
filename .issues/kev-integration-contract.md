# Configurable System-1 Engine (`laya` | `kev-0.8b`) via `/config`

- **Status:** Spec + acceptance criteria defined (2026-12-23). GitHub issue to be created in Project #4 — see task T2 in `.issues/kev-integration-tasks.md`.
- **Provenance:** Issue #74 A/B evaluation — verdict **Conditional** (`docs/kev-0-8b-ab-results.md`, `.issues/0074-kev-0-8b-ab-evaluation.md`). The contract below was supplied verbatim by the operator (2026-12-23) as the acceptance criteria for the integration; only paste artifacts were removed (a linkified URL, stray empty bullets, a `[cite: 1]` marker).
- **Companion task list:** `.issues/kev-integration-tasks.md` — atomic, checked off as each item is completed.

## Why — measured rationale (Issue #74)

| Fact | Measured value | Source |
|---|---|---|
| kev cold long-state prefill | `67,811 ms` on a ~95.8K-char state (42,094 input tokens) | `docs/kev-0-8b-ab-results.md` (S4 GREEN run) |
| kev warm latency | `427–455 ms` (long state), `267–935 ms` medians (short states) | `docs/kev-0-8b-ab-results.md` |
| Laya short-state latency | `68–75 ms` medians — 4–13× faster than kev | `docs/kev-0-8b-ab-results.md` |
| 422 truncation at 42,094 tokens | None — under `SERVE_MAX_STATE=65,536` tokens | `docs/kev-0-8b-ab-results.md` |
| `GET /health` on `kev.serve` | `404` — probes must use `POST /v1/systemone` | `docs/kev-0-8b-ab-results.md` |
| Omitting `questions` in request body | `422` | `docs/kev-0-8b-ab-results.md` |
| Production timeout budget | `LAYA_TIMEOUT_MS` default `3000` ms | `lib/laya_sidecar.mjs:12` |
| Harness gap (fixed by this contract) | cold call completed at `67,811 ms` under a `3000 ms` budget **without aborting** → adapter must use `AbortSignal.timeout` | `docs/kev-0-8b-ab-results.md`; `/tmp/kev-eval/ab-compare_behavioral.mjs` |

The `coldTimeoutMs: 90000` default in the schema below is sized to cover the measured `67,811 ms` cold prefill with headroom.

---

## Contract (verbatim)

### Contract: Configurable System-1 Engine (`laya` | `kev-0.8b`)

#### 1. Config Schema

Add a `system1` block to user/project config:

```json
{
  "system1": {
    "engine": "laya",
    "kevUrl": "http://127.0.0.1:8008/v1/systemone",
    "timeoutMs": 3000,
    "coldTimeoutMs": 90000
  }
}
```

* `system1.engine`: enum `"laya"` | `"kev-0.8b"`. Default: `"laya"`. Any other value **fails loudly** at load/validation time (no silent fallback to `"laya"`).
* `system1.kevUrl`: string URL for the `kev.serve` `/v1/systemone` endpoint. Default: `http://127.0.0.1:8008/v1/systemone`.
* `system1.timeoutMs`: positive integer (ms) for steady-state calls. Default: `3000` (matching current `LAYA_TIMEOUT_MS` behavior).
* `system1.coldTimeoutMs`: positive integer (ms) for cold long-state prefills on `kev-0.8b` (e.g., `90000` to cover the measured `67,811 ms` cold prefill on a ~95.8K-char state).

#### 2. Adapter Contract (`lib/kev.mjs`)

Export two functions matching the `lib/laya.mjs:253` override seam:

* `createKevPredict({ kevUrl, timeoutMs, coldTimeoutMs })` → returns `async ({ state, questions, ... }) => result`
* Sends `POST` to `kevUrl` with JSON body `{ state, questions }` (both required; omitting `questions` returns `422`).
* Enforces timeout with `AbortSignal.timeout(activeTimeoutMs)`. Do **not** let calls run unbounded past the budget (fixes the Issue #74 harness gap where cold calls completed at `67,811 ms` under a `3000 ms` budget without aborting).
* Validates response: HTTP `200`, all returned probabilities in `[0, 1]`, and routes `model = "kev-0.8b"`.
* On timeout, non-200, or malformed body: throws a typed error surfaced as degraded/error—never silently retries against Laya.
* `probeKevServer({ kevUrl, timeoutMs })` → returns `{ ok: true, latencyMs }` or `{ ok: false, status, error }`
* Uses `POST` to `kevUrl` with a minimal `{ state, questions }` payload (`GET /health` returns `404` on `kev.serve`).

#### 3. Initialization & Switching Contract

* On REPL/controller startup and whenever `/config` updates `system1`:
  * If `system1.engine === "laya"`: call `clearLayaPredictOverride()` so the provisioned sidecar at `~/.nehanda/.laya-ready` handles System-1 calls.
  * If `system1.engine === "kev-0.8b"`: call `setLayaPredictOverride(createKevPredict(config.system1))`.
* `lib/laya.mjs` and `lib/laya_sidecar.mjs` remain unmodified.

#### 4. `/config` UX Contract

* When the user switches `system1.engine` to `"kev-0.8b"`:
  1. Run `probeKevServer()` against `system1.kevUrl` **before** persisting the change.
  2. If the probe succeeds, persist `system1` to config, call `setLayaPredictOverride()`, and print the active engine + probe latency.
  3. If the probe fails, **do not persist** the change, do not silently fall back to `"laya"`, print the exact HTTP/network error, and print the launch command:
     ```bash
     python -m kev.serve --run jaredpalmer/kev-0.8b --port 8008
     ```
* When switching back to `"laya"`, call `clearLayaPredictOverride()` and persist immediately.

---

## Acceptance Criteria (TDD Checklist)

* **AC-01 (Schema validation):** Setting `system1.engine` to an invalid string (e.g., `"foo"`) throws/exits non-zero with a clear validation error and does **not** fall back to `"laya"`.
* **AC-02 (Default purity):** With no `system1` block in config, `engine` defaults to `"laya"`, `clearLayaPredictOverride()` is active, and no outbound request is made to port `8008`.
* **AC-03 (Switch to KEV — unreachable):** Selecting `kev-0.8b` in `/config` when port `8008` is down fails the `POST /v1/systemone` preflight, does **not** persist `"kev-0.8b"`, prints the error + `python -m kev.serve` command, and leaves the previous active engine intact.
* **AC-04 (Switch to KEV — reachable):** Selecting `kev-0.8b` in `/config` when the server is up passes `probeKevServer()`, persists `"kev-0.8b"`, registers `setLayaPredictOverride()`, and subsequent System-1 calls report `model=kev-0.8b` with probabilities in `[0, 1]`.
* **AC-05 (Hard timeout enforcement):** With a mock `/v1/systemone` server sleeping longer than `timeoutMs`, `kevPredict` aborts at `timeoutMs` via `AbortSignal.timeout` and returns a timeout error (does not hang until completion).
* **AC-06 (Round-trip switch back):** Switching from `"kev-0.8b"` back to `"laya"` calls `clearLayaPredictOverride()`, persists `"laya"`, and routes the next System-1 call to the Laya sidecar.
* **AC-07 (Live `odse-mcp` payload smoke check):** At least one real `ConvertToODSE` / `ValidateODSERecord` JSON payload >8K chars completes on `kev-0.8b` with no 422 truncation and `warm` latency under `1000 ms`.
* **AC-08 (Zero regressions):** Existing safety checkers pass for JS and shell (`lib/scripts/js-safety-checker.cjs`, `lib/scripts/shell-safety-checker.sh`) with no new failures introduced in `npm test` or `lib/scripts/laya_worker.py`.

---

## Implementation anchors (verified 2026-12-23)

| Concern | Owner (current) |
|---|---|
| Config defaults | `lib/settings.mjs:5` — `DEFAULT_EFFECTIVE` |
| Config bootstrap at startup | `lib/settings.mjs:32` — `bootstrapSettings(db, projectRoot)` |
| Config read | `lib/settings.mjs:116` — `getEffectiveSettings(db)` (SQLite `settings_snapshot` table) |
| Config persist | `lib/settings.mjs:122` — `updateEffectiveSettings(db, patch)` |
| `/config` command (active product) | `bin/nehanda-ui.mjs:766` — `handleCommand(cmd, bridge)`, currently display-only |
| Controller creation | `bin/nehanda-ui.mjs:1214` → `v2/lib/controller.mjs:1289` — `createController(options)` |
| Slash command catalog | `lib/slashCommands.mjs:16` — `/config` description |
| System-1 override seam | `lib/laya.mjs:222` `setLayaPredictOverride`, `:226` `clearLayaPredictOverride`, honored in `queryLaya` at `:253` |
| v2 entrypoint | `v2/bin/cli.mjs:2` — `NEHANDA_V2=1` + `await import('../../bin/nehanda-ui.mjs')` (the v2 REPL **is** `bin/nehanda-ui.mjs`) |
| Behavioral test pattern | `tests/unit/*_behavioral.mjs`; free-port mock-server helpers at `tests/unit/vllm_tunnel_behavioral.mjs:25,42` |
| Laya timeout budget | `lib/laya_sidecar.mjs:12` — `LAYA_TIMEOUT_MS` default `3000` |

## Invariants & process mandates

* `lib/laya.mjs` and `lib/laya_sidecar.mjs` remain **unmodified** (Contract §3).
* Engine switching happens exclusively through the process-local override seam (`lib/laya.mjs:222/226`); override state dies with the Node process.
* No code without a GitHub issue in Project #4; commit format `fix: description (#NNN)` (AGENTS.md §1.1).
* TDD Red-Green-Refactor: behavioral test created *before* the logic change (AGENTS.md §1.7); behavioral spec is Given/When/Then (AGENTS.md §1.6).
* Safety checkers must pass before completion: `node lib/scripts/js-safety-checker.cjs .`, `bash lib/scripts/shell-safety-checker.sh .`, `python3 lib/scripts/python-safety-checker.py .`; ≥70% branch coverage on changed production (AGENTS.md §1.5, §2.8).
* Zero root clutter — all scratch in `/tmp/kev-integration/` (AGENTS.md §1.8).

## Open implementation decisions (resolve in planning phase, after RED)

Resolved in the operator-approved T4 plan (2026-12-23 13:07 -0600, approver: operator (shingi)):

1. **Cold vs. steady timeout selection → D1:** `coldTimeoutMs` is a **one-shot** budget consumed by the FIRST call after each `createKevPredict` factory is created (per-factory boolean `coldRemaining`, consumed pre-fetch); every subsequent call uses `timeoutMs`. Rationale: `kev.serve` has a server-side one-off cost per new (sequence-length, question-template) shape (MLX lazy kernel compile + long prefill) — see AC-07 evidence below.
2. **`db` access from `/config` → D2:** `sessionDb` is already module-scoped in `bin/nehanda-ui.mjs:119`; `handleSystem1Config` (added above `handleCommand`) calls `applySystem1Engine(sessionDb, patch, {print})` directly.
3. **`coldTimeoutMs` default → D3:** `90000` in `DEFAULT_EFFECTIVE` — **validated live in AC-07** (56,025 ms < 90,000 ms at 49,793 input tokens, the largest state observed in this integration, larger than #74's 42,094-token case).

Also resolved by the T4 plan: D4 — the adapter sends `model: 'kev-0.8b'` and strictly verifies the server's echo (mismatch → `KevMalformedError`); D5 — validation enforces `noul`/`confidence`/every `probabilities` value ∈ [0,1] (not `score`/`choice`); D6 — `probeKevServer` runs under the `coldTimeoutMs` budget with a minimal single-noul question payload.

## AC-07 live evidence (T17) — 2026-12-23 17:38 local, PASS

**Setup.** Real `kev.serve` launched from a fresh shallow clone of `jaredpalmer/kev` at `/tmp/kev-integration/kev` (task text's `/tmp/kev-eval/kev` reconciled to the actual clone location), `uv run --extra serve python -m kev.serve --run jaredpalmer/kev-0.8b --port 8008`. Server line: `serving jaredpalmer/kev-0.8b on mps via mlx (bfloat16) 127.0.0.1:8008; states over 65,536 tokens refused (422)`. HF weights cached locally (no download).

**Payload sources (real ODSE, not synthetic filler).**

* `ConvertToODSE` — 17,778 chars: real MCP tool call, `name` + `input_schema` from `odse-mcp/rules/ConvertToODSE.json`; `payload` = 300-row Huawei FusionSolar KPI CSV (17,384 chars) in the exact `odse-mcp/tests/fixtures/huawei_kpi.csv` column format (`Time,Active Power(kW),Inverter State,a_u,b_u,c_u,pv1_u,active_power`), deterministic 300-minute solar bell curve with a 10-minute fault window.
* `ValidateODSERecord` — 98,315 chars: real MCP tool call, `name` + `input_schema` from `odse-mcp/rules/ValidateODSERecord.json`; `records` = 300 ODS-E records (86,217-char JSON) produced by the odse 0.12.0 `transformer` (editable install resolving to `/Users/shingi/Workbench/ona-protocol/src/python/odse`) on that CSV.
* Generator: `/tmp/kev-integration/t17-payloads/gen.py`; artifacts: `t17-payloads/{convert_to_odse_payload.json,validate_odse_payload.json,huawei_kpi_300min.csv,odse_records.json,gen_meta.json}`.

**Flow (the exact `/config` production path: `applySystem1Engine` → override seam → `lib/kev.mjs` → `POST /v1/systemone`; System-1 entry = `assessEvidence` with the 4 EVIDENCE_QUESTIONS).**

| # | step | elapsed | notes |
|---|------|---------|-------|
| 1 | `/config system1 engine kev-0.8b` (switch #1) | 133 ms wall | probe 132 ms, printed `System-1 engine: "kev-0.8b" (probe 132 ms) — active.` |
| 2 | `assessEvidence(ConvertToODSE)` **cold** | **13,488 ms** | 17,517 input tokens; `coldTimeoutMs` 90,000 budget absorbed the per-shape one-off |
| 3 | `assessEvidence(ConvertToODSE)` **warm** | **329 ms** | steady `timeoutMs` 3,000; **< 1,000 ms ✓** |
| 4 | `/config system1 engine laya` (AC-06 round-trip) | 1 ms wall | persisted immediately, override cleared, **no probe** (contract: laya is always local) |
| 5 | `/config system1 engine kev-0.8b` (switch #2) | 28 ms wall | fresh factory, fresh cold budget, re-probe |
| 6 | `assessEvidence(ValidateODSERecord)` **cold** | **56,025 ms** | 49,793 input tokens (larger than #74's 42,094-token case); **< 90,000 ✓ (D3 sizing validated live)** |
| 7 | `assessEvidence(ValidateODSERecord)` **warm** | **630 ms** | steady `timeoutMs` 3,000; **< 1,000 ms ✓** |

**Assertions (all PASS).** Payloads >8,192 chars (17,778 / 98,315). No 422 truncation — all 4 calls `degraded:false`, `routing.model === 'kev-0.8b'`, `usage.input_tokens > 0`; the 49,793-token state is under `SERVE_MAX_STATE` 65,536. Warm latency < 1,000 ms on both payloads (329 / 630 ms). All 4 evidence probabilities are numbers in [0,1] (e.g. sufficient 0.4641 / 0.5336). Server log: **6/6 POSTs 200 OK** (2 probes + 4 evidence calls).

**New server-behavior finding (drives D1/D3).** `kev.serve` pays a **one-off per (sequence-length, question-template) shape** on first use — MLX lazy kernel compile + long prefill: ~13.5 s for the 17,517-token shape, 56,025 ms for the 49,793-token shape; repeated identical-shape calls then run 292–630 ms. The probe's minimal 1-question shape does **not** warm the real 4-question template, so the cold budget belongs on the first *evidence* call per factory — exactly D1's one-shot `coldRemaining` design. Model weights stay RAM-hot across server restarts (probes 132–222 ms on a restarted server, not the ~67 s cold prefill of #74).

**Artifacts.** `/tmp/kev-integration/t17-live.mjs` (live test), `t17-live-results.json` (machine-readable run record), `t17-server.log` (timestamped access log), `t17-run-server.sh` (launcher). Machine run ID: `2026-12-23T23:36:52.277Z` (UTC).