# Issue #66 — Unified-Memory / MPS VRAM Lifecycle Audit (read-only)

Date: 2026-12-13 · Machine: 16 GiB unified memory (`sysctl hw.memsize` = 17179869184), page size 16384 B (`vm_stat`), Node v22.23.4, Python 3.14.6 (venv `~/.nehanda/venv`, `laya==0.4.11` per `lib/scripts/ensure-laya-env.sh:31,55-63`).

Scope honored: production/test code inspected read-only (`lib/scripts/laya_worker.py`, `lib/laya_sidecar.mjs`, `lib/laya.mjs`, `tests/unit/issue66-harness.mjs`, the five `issue66-*_behavioral.mjs` files, `package.json`, installed SDK under `~/.nehanda/venv/lib/python3.14/site-packages/laya/`). No `npm test` or behavioral suite was run; no new model worker was spawned by this audit; nothing committed. Live baseline used only `ps`, `vm_stat`, `sysctl`, and `footprint` on a pre-existing stray worker (below).

---

## Section 1 — Measured Footprint & Process Topology

### 1.1 Live baseline (measured, non-invasive)

At audit start one pre-existing `laya_worker.py` was resident, spawned by an unrelated `pytest` process — not by this audit and not by an interactive CLI:

| Item | T1 (audit start) | T2 (minutes later, after parent `pytest` PID 2059 exited) |
|---|---|---|
| `laya_worker.py` PID 2129, PPID 2059 (`ps -o pid,ppid,rss,etime`) | RSS 130,256 KiB (~127 MiB), elapsed 06:44 | process gone |
| `footprint 2129` | **4652 MB total; 3954 MB `IOAccelerator (graphics)` (85%); `phys_footprint_peak: 4902 MB`**; MALLOC_SMALL 345 MB; MALLOC_LARGE 90 MB | — |
| `vm_stat` wired down | 335,555 pages ≈ **5.50 GiB wired**; free only 4,135 pages (66 MiB) | 156,676 pages ≈ 2.56 GiB wired; free 208,907 pages (3.42 GiB) |
| Compressor | stored 627,744 pages (10.3 GiB of compressed backing), occupied 339,333 pages (5.6 GiB) | — (system-wide pressure indicator) |
| Other matches for `[l]aya_worker\|[n]ehanda` | `nehanda-vllm-tunnel` bash (928 KiB RSS) + its `ssh -L 127.0.0.1:8000` (3.2 MiB RSS) — negligible local memory; the LLM endpoint is remote | unchanged |

Reading: **RSS understates a loaded worker by ~36×** (127 MiB RSS vs 4,652 MB footprint) because MPS allocations live in `IOAccelerator` regions outside process RSS. Any budget, `ps`-based check, or "is it leaking?" judgement made from RSS alone is invalid on this machine; `footprint`/wired pages are the truth. The T1→T2 transition also proves release-on-death works (parent death → worker gone → ~2.9 GiB wired freed, though the exiting `pytest` tree shared that delta), and proves the hazard while the parent lives: the worker sat resident for 7+ minutes holding ~4.65 GiB.

Weights on disk are *not* the problem by themselves: the english checkpoint (`convaiinnovations/laya`, ModernBERT-large, 421M params, `max_len=512`) resolves to an 803 MiB fp32 `model.safetensors` blob; the multilingual checkpoint (`convaiinnovations/laya-multilingual`, mmBERT-base, 322M params, `max_len=1024`, vocab 256,000) resolves to 614 MiB (HF cache blobs under `~/.cache/huggingface/hub/models--convaiinnovations--laya/`). One worker therefore holds ~1.42 GiB of weights plus ~2.5 GiB of MPS activation/allocator-pool memory at the measured peak (3,954 MB IOAccelerator − weights resident on MPS). Pool retention (RC-6) is why footprint stays at peak after forwards finish.

### 1.2 Concurrency: standalone vs from an active CLI session

The sidecar singleton is **per Node process only**: module state `child` (`lib/laya_sidecar.mjs:14`) is reused by `ensureChild()` (`:122-126`), but every Node process (interactive CLI, each `node --test` file process, each nested child) spawns its own `laya_worker.py` over stdio pipes (`lib/laya_sidecar.mjs:137-140`). There is no socket, daemon, lockfile, or any inter-process sharing anywhere in the current code.

| Scenario | Concurrent `laya_worker.py` instances | Worst-case aggregate footprint |
|---|---|---|
| Standalone `npm test` (no CLI running), most of the run | 1 shared sidecar worker per test-file process (`tests/unit/issue66-harness.mjs:386-468` P24 RC1 keeps it across tests in a file) | ~4.7 GiB |
| Standalone, inside `issue66-worker-laya_behavioral.mjs` direct-worker cells and UI CLI-probe cells | **2** — the resident shared sidecar plus a transient direct/nested worker (`runRealWorker` harness `:617-648`; `runSidecarChild` worker file `:209-245`; `probeCli` UI `:379-407`) | ~9.3 GiB |
| Standalone, parallel `node --test` without `--test-concurrency=1` | N test processes × 1 worker each (guarded: harness `:48-58` refuses to start; `package.json:62` serializes with `&&`) | unbounded without the guard |
| `npm test` launched **from an active CLI session** (the operator's normal posture) | **3** — CLI's own worker (warmed at startup, `bin/nehanda-ui.mjs:1277` → `ensureLayaReady`) + test file's shared worker + transient direct/nested worker | ~13.9 GiB on a 16 GiB machine → compressor thrash / jetsam risk. This is the "run and walk away" failure. |

Serial file execution does not save the standalone case either: each of the five files is a fresh Node process (`package.json:62`), so the shared worker is torn down and cold-loaded again per file, and within the worker file it is additionally duplicated transiently (Section 1.3).

### 1.3 Weight load/unload counts across the five files (static call-site counts)

Counting method: every code call site that can trigger `Router` construction + preload, per file, assuming each test executes once (no loops over these helpers exist). One "pair load" = one `_ensure_loaded()` = both checkpoints (`english` + `multilingual`) read into MPS (`lib/scripts/laya_worker.py:96-109`). The production predict path only ever routes to `multilingual` (`lib/laya.mjs:287` always sends `model:'multilingual'`; worker tiering `laya_worker.py:232-234`), so the english half of every pair load is resident-but-idle in production traffic (pinned by tests M-0.6/M-0.7, worker file `:443-480`).

| File | In-process shared sidecar | Direct `runRealWorker` workers (harness `:617`) | Nested child workers | Pair loads / unloads |
|---|---|---|---|---|
| `issue66-harness_behavioral.mjs` (103 lines, smoke) | none — `beginTask` + live HTTP provider only (`:53,84-87`); no judge call | 0 | 0 | **0 / 0** |
| `issue66-workflow-gates_behavioral.mjs` | 1 lazy spawn (first `queryLaya` warms via `lib/laya.mjs:238-247,286`); `withJudgeStub`×4 wrappers / `withJudge`×19 calls are signature-clean (shared tracer dir excluded, harness `:417-424`) so no restarts | 0 | 0 | **1 / 1** (harness `after()` `:381-384`) |
| `issue66-worker-laya_behavioral.mjs` | 1 initial + fault restarts: delay cells M-5b.6 (`:757-761`), M-5b.11 (`:890-900`, double reset), CFG-05 (`:1084-1103`) each restart on install *and* restore ≈ +9 cold loads | **22 calls** (`:424,446,464,543,554,579,631,642,665,672,698,727,809,830,924,935,947,974,984,1025,1134,1150`), each a fresh Python process triggering a full pair preload; 5 are fault-site workers (tokenizer-absent ×3 `:554,642,947`; TypeError ×2 `:698,1025`) | `runSidecarChild` real-weight cells ×2 (`:326,518`); bare-health stub ×2 loads no weights (`:186-207` minimal no-laya worker); cold-exit cell ×1 spawns nothing (`:358`) | **≈34 / ≈34** (10 shared-sidecar + 22 direct + 2 nested) |
| `issue66-explore-diagnose_behavioral.mjs` | 1 lazy spawn; 66 `withJudgeStub` call sites all signature-clean tracer installs (`:68-97`); its own `after()` (`:54-57`) plus harness `after()` | 0 | 0 | **1 / 1** |
| `issue66-ui_behavioral.mjs` | 1 lazy spawn (19 `withJudgeStub` sites, `:107-141`) | 0 | `probeCli`×3 (`:730,755,776`): cold exits before warm (0 loads); warm `:755` and v2-entry `:776` each spawn a real CLI whose `ensureLayaReady` pair-loads in the child | **3 / 3** |
| **Total (`npm test` / `test:unit:issue66`)** | | | | **≈39 pair loads = 78 checkpoint loads; ≈39 teardowns** |

Direct workers are killed with `child.kill()` (SIGTERM) on reply completion without awaiting `close` (harness `:638-642`) and with SIGKILL on timeout (`:627-630`), so "unloads" overlap the next spawn (RC-8). The worker file alone accounts for 22 of 39 pair loads, and for most of its duration two workers are simultaneously resident (shared + direct).

---

## Section 2 — Exact Root Causes of Unified-Memory Exhaustion Against Real Assets

**RC-1 — No inter-process sharing; singleton scope is one Node process.** `lib/laya_sidecar.mjs:14,122-149` spawns a stdio child per importing process; `package.json:62` runs five sequential Node processes; `bin/nehanda-ui.mjs:1277` warms a sixth potential worker for the CLI itself. Each instance independently pair-loads ~1.42 GiB of weights into its own MPS context. This is the dominant multiplier (Section 1.2).

**RC-2 — Direct-worker bypass duplicates the shared worker.** `runRealWorker` (harness `:617-648`), driven 22 times by `workerRoundTrip` (worker file `:126-139`), spawns a second full `laya_worker.py` while the P24 RC1 shared sidecar (harness `:386-468`) stays resident for the whole file. Every direct call that sends `load`/`predict` pays a fresh english+multilingual preload (`laya_worker.py:87-116`) — the exact per-test cold-load churn P24 RC1 removed from the sidecar path, reintroduced on the direct path.

**RC-3 — Nested child processes spawn private workers concurrently with the parent's.** `runSidecarChild` (worker file `:209-245`, real cells `:326,518`) and `probeCli`→`spawnCli` (harness `:732-762`, UI `:379-407`, warm `:755`, v2 `:776`) each run a full Node+sidecar stack whose worker pair-loads while the parent test process's shared worker is also resident. `spawnCli` children are detached process-group leaders (harness `:752`) precisely so groups can be SIGKILLed (`issue66-ui_behavioral.mjs:386-388`) — an admission that the grandchild worker otherwise survives.

**RC-4 — Both checkpoints always preloaded; english is idle weight in every production instance.** `_ensure_loaded` preloads `english` then `multilingual` (`laya_worker.py:96-108`; documented contract in `docs/MAP.md` "worker preloads english+multilingual"), yet tier routing sends all production traffic to multilingual (`:232-234`; `lib/laya.mjs:287`). The english 803 MiB checkpoint and its MPS buffers are held for the worker's entire lifetime for zero production predictions. (Tests M-0.6/M-0.7 pin "both resident," worker file `:443-480` — see Section 3 for preserving semantics safely.)

**RC-5 — Activation peak is uncapped: 8192-token single-window override + unbounded batches.**
(a) States ≤8192 tokens are forced through one forward with `max_len=8192` (`laya_worker.py:82,232-233`) — 8× the multilingual checkpoint's native `max_len=1024` (its `rl_agent_config.json`) and 16× english's 512. The SDK forwards this override into `system_one`→`predict_batch` (installed `laya/agent.py:1882,1923`, `router.py:1374-1385`), building an 8192-token sequence (plus question head) in one pass.
(b) The long tier passes `batch_size=None` (`laya_worker.py:208-219`), which the SDK honors as "all windows in one forward pass" (`common.py:window_batch_cap` returns `None` when the window is uncapped; `agent.py:1498` `chunk = len(states)`). A >8192-token judge state (whole-state dispatch is the #66 contract, `lib/laya.mjs:255-263`) becomes dozens of overlapping windows in a single activation blowup.
(c) `predict_batch` likewise forwards no cap (`laya_worker.py:244-249`).
The sidecar's only response is to *scale the timeout* by estimated windows (`lib/laya_sidecar.mjs:226-233`) — memory is never bounded, only patience is.

**RC-6 — MPS allocator pool retention looks like a leak and never shrinks during the worker's life.** Measured: 3,954 MB IOAccelerator held by a worker whose weights are ~1.42 GiB. The SDK correctly runs inference under `@torch.no_grad()` (`agent.py:908,1408,1882`) — **retained autograd graphs are disproven as a cause** — but freed intermediates return to the MPS caching allocator pool, and `empty_cache()` is called only on evict/unload/shutdown (worker `_release_model_cache` `laya_worker.py:44-61`, finally block `:359-360`; SDK `router.py:1027-1030,1105-1110`). Heterogeneous shapes across a suite (8192-token singles, long-window batches, warmup shapes `agent.py:905-908`) grow and fragment the pool to the largest historical peak, per instance, for up to three instances at once.

**RC-7 — No idle reaping or unload while the parent lives.** `_loaded` stays true and `Router(max_loaded=2)` never evicts its two residents (`laya_worker.py:96-109`; SDK `router.py:687,749,1008-1036`). The worker exits only on `shutdown` method (`:297-298,348-349`), stdin EOF (`:330-333`), or parent-death watchdog (`:64-79,320-325`). The harness deliberately keeps the shared worker for an entire file (harness `:360-363,451-468`), and the CLI keeps its worker for the whole session — correct locally, unbounded across processes (RC-1).

**RC-8 — Cleanup races create overlap windows where dying + newborn workers coexist.**
- `runRealWorker` resolves on the last reply line immediately after `child.kill()`, before `close` (harness `:638-642`); the next test spawns at once.
- `resetLayaSidecar()` kills without awaiting close (`lib/laya_sidecar.mjs:302-314`); the harness compensates with a 60 ms settle guess (`settleSidecarReset`, harness `:723-725`) on direct-reset paths.
- `shutdownLaya()` sends `shutdown` through the serial queue (`:293-299` + `pumpQueue :239-267`): if a long predict is in service, shutdown waits behind it, the 2 s timeout settles the caller, and `child.kill()` SIGTERMs mid-forward.
- `probeCli` SIGKILLs the whole group (`issue66-ui_behavioral.mjs:386-407`); the CLI's worker grandchild then relies solely on the 0.5 s ppid watchdog (`laya_worker.py:64-79`) — a real overlap window on the next probe.
- Parent-exit hooks (`lib/laya_sidecar.mjs:33-54`; harness `:474-476`) cannot run under SIGKILL of the parent (OOM/timeout kill), again leaving only the watchdog.

**RC-9 — Global `pgrep` wait couples fault restarts to unrelated workers (the walk-away breaker).** `resetLayaSidecarForTests`' restart path polls `pgrep -f laya_worker\.py` until *zero* workers exist system-wide, 60 s deadline (harness `:430-461`). Run from an active CLI session, the CLI's worker makes zero impossible: every fault-signature restart (≈5 delay cells × install+restore in the worker file) stalls the full 60 s, returns false (ignored), and proceeds anyway. Unattended runs from a CLI session therefore crawl by minutes with no error — and the poll also matches any other suite's worker.

**RC-10 — Timeout ≠ cancellation; timed-out work keeps holding MPS.** Queue/service-start deadlines (`lib/laya_sidecar.mjs:253-266`) settle the JS caller, but the worker's serial readline loop (`laya_worker.py:330-357`) continues the in-flight forward and then drains queued requests. A timed-out long judge (admitted for `timeoutMs × N` by `:226-233`) thus keeps its peak pool while subsequent requests pile up behind it — perceived as a hang with full memory held.

**RC-11 — Restart budget is defeated on warm paths.** `loadLaya`/`pingLaya` reset `restartCount = 0` on every call (`lib/laya_sidecar.mjs:282-291`), so `MAX_RESTARTS = 3` (`:21,127`) never binds for callers that warm between crashes — a crash-looping worker can be respawned unboundedly (sequentially, so a time-thrash rather than a memory multiplier).

**RC-12 — Harness wire-tracer journal is captured once at worker spawn, coupling correctness to worker lifetime.** The shared `sitecustomize.py` reads `ISSUE66_WIRE_JOURNAL` into a module global at import (harness `:670-679`). `resetLayaSidecarForTests` deliberately keeps the worker across journal-path changes (journal excluded from the spawn signature, `:417-424,459`) on the stated theory that the journal env "does not change worker behavior" (`:654-660`) — but already-running Python never re-reads its environ, so kept-alive workers keep journaling to the first workspace's path (silently swallowed after that dir is cleaned, `:676-680`). Any sharing redesign must make the journal per-request, or kept-alive reuse races its own assertions. (By inspection; suites were not executed in this audit.)

Negative findings (checked, not causes): test-file parallelism is already serialized (`package.json:62`, harness guard `:48-58`); within one Node process both sidecar queue (`lib/laya_sidecar.mjs:239-267`) and worker loop are strictly serial; tokenizer counting is CPU-transient (`laya_worker.py:174-192`); the vLLM tunnel/ssh processes are negligible (Section 1.1).

---

## Section 3 — Concrete Remediation Plan (Real Assets Preserved)

Design: **one machine-wide Laya daemon** (the existing `laya_worker.py` core) serving every Node process over a Unix socket, with bounded activations, scoped lifecycle waits, and idle self-reaping. Real checkpoints, real Router, real answers throughout; stdio mode retained as fallback and for fault injection. Target bound: **1 worker process machine-wide in normal operation** (~4.7 GiB footprint peak), **≤2 transiently** only during named fault-injection cells in the worker file, **0** within the idle timeout after last use — with no manual PID/GPU management by the operator.

### 3.1 `lib/scripts/laya_worker.py`

1. **Daemon mode** (new `--daemon` entry, same `handle()` dispatcher `:288-314`): serve newline-JSON over a Unix socket (`socketserver.ThreadingMixIn` + one global inference lock around `handle` for predict/load, preserving today's serial semantics). Parent-death watchdog (`:64-79,320-325`) is **disabled in daemon mode** (a detached daemon's ppid becomes 1 immediately) and replaced by the idle reaper (item 4). Stdio mode (`main()` `:317-360`) unchanged for fallback/fault paths.
2. **Bounded activations:** `_router_predict_long` (`:208-219`) sends `batch_size=8` (env `LAYA_MAX_BATCH`, default 8) instead of `None`; `predict_batch` (`:244-249`) passes the same cap. Single-window tier (`:232-233`): keep the documented `max_len=8192` semantics in stage 1 (pinned by M-5b.5/CFG-02), but make it env-tunable (`LAYA_SINGLE_WINDOW_TOKENS`) so stage 2 can amend the requirement to the checkpoint-native budget + `predict_long` if the instance bound alone proves insufficient in validation.
3. **Real unload:** `_release_model_cache` (`:44-61`) calls `Router.unload()` (SDK: drops agents, gc, `empty_cache` — `router.py:1128-1160`) before dropping `_router`, so daemon idle/client-release actually returns MPS pool memory instead of only on process exit.
4. **Idle reaper (daemon loop):** track last-request time; after `LAYA_DAEMON_IDLE_MS` (default 120000) with an empty queue, unload both checkpoints (item 3), close the listening socket, remove socket+lockfile, exit 0. A subsequent client transparently respawns — this replaces every manual PID/GPU step.
5. **Health observability:** `_health_payload` (`:119-154`) reports per-checkpoint *device strings* from the resident agents (`agent.device`, fixing today's `None` values from `router.device`), plus `pid`, `uptime_s`, and `loaded`. Add a `release` method (unload checkpoints, keep process) and an `admin_shutdown` method gated by a per-boot token file (see 3.2) — plain client `shutdown` (`:297-298`) in daemon mode maps to `release`-lease semantics, never process exit, so one test file cannot kill another client's worker.
6. **Per-request journal:** in `handle()` (`:288-292`), if `params._journal` is present, set `os.environ["ISSUE66_WIRE_JOURNAL"]` under the inference lock before dispatch and delete the private key before any Router call — making the harness tracer correct under reuse (fixes RC-12) in both modes.

### 3.2 `lib/laya_sidecar.mjs`

1. **Socket client (new `ensureDaemon`, replacing the spawn half of `ensureChild:122-156` in socket mode):** socket path = short hashed name under the NEHANDA_HOME dir's parent tmp space, e.g. `$TMPDIR/laya-<sha256(NEHANDA_HOME)[:12]>.sock` (macOS socket paths must stay <104 chars; test temp homes are too long for a literal path). Lockfile (same stem, `:10-12` adjacency) created with `open(path,'wx')` containing pid+token: creator spawns `python laya_worker.py --daemon` detached/unref'd (`stdio:'ignore'`); losers wait-connect (≤60 s budget aligning with `loadLaya(60_000)` at `:190`) and adopt the winner. Dead socket (ECONNREFUSED on connect) → unlink stale socket+lockfile, retry once as creator. `LAYA_TRANSPORT=stdio` (or win32) forces today's exact spawn/attach path (`:74-120,137-149`) untouched.
2. **`shutdownLaya` (`:293-299`) → lease release in socket mode:** send `release` (or simply close the client socket; daemon refcounts connections), never `child.kill()`. **`resetLayaSidecar` (`:302-314`) → close client socket only** in socket mode; add exported `restartLayaDaemon()` (admin token → daemon exits; caller awaits *that pid* via lockfile, scoped poll on `kill(pid,0)`) used solely by the harness fault path. Stdio mode keeps current semantics verbatim.
3. **Parent-exit hooks (`:33-54`):** socket mode registers only "close the client socket" (daemon idle-reaps itself); current SIGTERM/stdin-end logic retained for stdio mode. The worker watchdog remains the stdio backstop.
4. **Restart budget (`:21,127,282-291`):** stop resetting `restartCount` in `loadLaya`/`pingLaya`; reset only after a successful full-health `ensureLayaReady` (`:194-209`). Restores the MAX_RESTARTS bound (RC-11).
5. **Timeout honesty (`:226-266`):** cap `effectiveBudgetMs` at 120 s; on client disconnect/timeout while a request is still *queued* (not in service), the daemon drops it (its socket/file pair is gone — implement by checking the connection is alive before dequeue). In-service forwards are not interruptible in PyTorch; document that timeout settles the caller only (RC-10 mitigated for the queue, bounded by item 3.1.2 caps for service).

### 3.3 `lib/laya.mjs`, `bin/nehanda-ui.mjs`, `lib/scripts/ensure-laya-env.sh`

No semantic changes: `queryLaya` (`lib/laya.mjs:287`) and lazy warm (`:238-247`) ride the sidecar unchanged; CLI startup (`bin/nehanda-ui.mjs:1277`) connects to/starts the shared daemon and its exit merely drops a lease (idle reap follows). Provisioning script unchanged; daemon creates its socket dir under NEHANDA_HOME/tmp on first spawn.

### 3.4 `tests/unit/issue66-harness.mjs`

1. **Scoped waits replace global `pgrep`** (`_waitNoLayaWorker :430-449`, `resetLayaSidecarForTests :451-468`): in socket mode, a signature change calls `restartLayaDaemon()` and awaits exit of the lockfile pid only (poll `process.kill(pid,0)`, 15 s deadline, then SIGTERM/SIGKILL that pid). Clean-signature calls remain no-ops (keep checkpoints resident — semantics of P24 RC1 preserved). A CLI session's worker is never waited on, never killed (fixes RC-9).
2. **`runRealWorker` (`:617-648`): await close before resolving** (grace 5 s → SIGKILL → await `close`), eliminating dying+newborn overlap (RC-8).
3. **Direct-worker reuse groups:** cache one direct stdio worker per `(python, tracerDir, faultDir)` signature *per test file*, keyed like `_layaSpawnSig` (`:417-424`); `workerRoundTrip` requests join/reuse it; suite `after()` sends `shutdown` and awaits close. Normalize fault sites to shared dirs (content-identical `sitecustomize.py` written once under `os.tmpdir()/issue66-fault-<kind>`, mirroring `SHARED_TRACER_DIR :414,664-709`; fault makers live in the worker file `:76-122`): direct pair loads drop **22 → 3** (clean-tracer group ×17 calls, tokenizer group ×3, TypeError group ×2 — counts from Section 1.3). Before a fault group activates, harness sends daemon `release` (unload) so fault cells run at ≤1 loaded instance + 1 tiny daemon shell; next clean predict reloads once.
4. **Delay cells** (worker file `:757-761,890-900,1084-1103`): PYTHONPATH delay sites now apply at daemon spawn; harness install = `restartLayaDaemon` with that env (scoped await per item 1), restore = restart clean. Assertion contracts unchanged; restarts become prompt instead of 60 s `pgrep` stalls.
5. **Wire tracer (`:664-709`):** `_wlog` reads the journal env per call *and* each dispatch carries `params._journal` (worker sets it per request, 3.1.6); stop excluding the tracer dir from the spawn signature as a correctness crutch (keep the exclusion only as a no-restart optimization, now sound). `makeWireTracer` journal paths become per-request, so kept-alive workers journal correctly (fixes RC-12).
6. **Teardown (`:364-384,470-476`):** `after()` = lease release (socket close) in socket mode; keep stdio `closeLayaSidecarForTests` path for `LAYA_TRANSPORT=stdio`. Exit backstop closes the client socket only.

### 3.5 Suite files & `package.json`

- `issue66-worker-laya_behavioral.mjs`: `workerRoundTrip` (`:126-139`) passes signer groups through the harness (item 3.4.3); `runSidecarChild` (`:209-245`) sets `LAYA_SOCKET` to the suite-shared socket for real cells (`:326,518` — nested nodes become daemon clients, zero extra loads) and forces `LAYA_TRANSPORT=stdio` for the two bare-health cells (`:500,1147`, whose shell-wrapper venv python must stay on the stdio path). No assertion text changes anticipated except, if stage-2 (3.1.2) is later approved, the pinned `max_len=8192` expectations (M-5b.5 `:733-734`, CFG-02 `:979`) — explicitly out of stage 1.
- `issue66-ui_behavioral.mjs`: `probeCli` (`:379-407`) CLI children inherit `LAYA_SOCKET`; warm/v2 probes (`:755,776`) share the daemon (0 extra loads), cold probe (`:730`) still exits pre-connect. `killTree` group-SIGKILL retained for the CLI client itself; it no longer needs to reach any worker (daemon survives client death by design).
- `issue66-explore-diagnose_behavioral.mjs`, `issue66-workflow-gates_behavioral.mjs`, `issue66-harness_behavioral.mjs`: no changes (they ride the shared sidecar/daemon; their `after()` hooks already funnel through the harness).
- `package.json:62`: keep the serial `&&` chain (determinism for live-provider/journal isolation). No operator steps added; optional documented escape hatch `LAYA_TRANSPORT=stdio npm test` reproduces today's topology for debugging.

### 3.6 Validation required before this design is called done (future approved work, per AGENTS.md TDD)

Behavioral (Given/When/Then, real daemon + real checkpoints): (1) two concurrent Node processes `ensureLayaReady` → health reports same daemon pid, exactly one `laya_worker.py` in `ps`; (2) CLI session active + `npm test` → completes unattended, worker count never exceeds 2 (fault cells) and is 1 otherwise; (3) `LAYA_DAEMON_IDLE_MS=2000` → daemon unloads and exits on its own, socket/lockfile removed, next request respawns; (4) direct-group reuse → one `Router.__init__` journal entry per signature group across the worker file; (5) `predict_long` on a >8192-token state honors `batch_size` cap (journal/usage windows + forward chunking) with peak `footprint` materially below the 4,902 MB measured peak; (6) kill a client mid-queue → daemon drops its queued request and serves the next client. Plus the three safety checkers and ≥70% changed-branch coverage per `AGENTS.md`.

Residual risks noted for approval: socket-path length (mitigated by hashed short names, 3.2.1); daemon same-user trust assumption (socket under user tmp + token file; no network surface — Unix socket only, never TCP); english-checkpoint idle weight remains inside the single daemon by design (both-resident semantics preserved; eliminating it needs a requirements amendment, out of stage 1); Windows keeps stdio topology (single-instance guarantee is macOS/Linux only, matching current supported test platforms).

---

*End of audit. No production or test files were modified by this audit; the only file written is this document. Stopping for approval before any code edits.*
