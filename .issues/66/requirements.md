# Issue #66 — Atomized Requirements (Prompt 1: Extract & Normalize)

> **Status of this artifact:** extraction/normalization only. No production code was
> modified, no test files were created or modified, and no tests or Laya probes
> were run in producing it (per Prompt 1 constraints).
>
> **Authoritative sources (only):**
> - `AGENTS.md` (mandatory workflow / invariants, read in full)
> - `.issues/0066-explore-diagnose-create-issue-flow.svg` — “Mechanics” (Steps `0`, `1–5c`, `PL6–PL11`)
> - `.issues/0066-user-experience-flow.svg` — “UX” (Steps `1–10`)
>
> The deleted `.issues/0066-new-cli-v2.md` and all old test files were **not** read.
> Where a UX SVG cites that deleted file by line (e.g. `:36`, `:48`), the citation
> is transcribed as printed in the SVG and treated as a secondary pointer only;
> no clause text was taken from the deleted file itself.
>
> **Citation rule for downstream work:** every requirement below cites the SVG
> clause it came from plus the owner line reference printed in that SVG
> (e.g. `controller.mjs:538-541`). Those owner references are **transcribed
> from the SVGs, not independently re-verified against current code** in this
> atom — downstream prompts must verify them against code before implementing,
> per `AGENTS.md` §3 (“NO STATEMENTS WITHOUT EVIDENCE … dual citations”).

## How to read this document

- **IDs:** `M-…` = Mechanics SVG, `UX-…` = UX SVG. `E-…` = phase-edge / invisibility
  clauses at the foot of the Mechanics SVG. `F-…` = footer/how-to-read clauses of
  the UX SVG. AC / WG / CFG clauses are decomposed in their own §5–§7 tables and
  cross-mapped to the `M-`/`UX-` IDs that carry the full Given/When/Then.
- **Status tags** are copied from the SVG legends: *(unmarked) = unchanged / today’s code*;
  `[PLAN]` = corrected v4 contract, not yet implemented (live verification pending);
  `GAP`/`PARTIAL` = required by the operator’s steps but missing/partial in v2 today.
- **Observable outcome** on every requirement is tagged with exactly one primary
  channel the downstream test must assert:
  - `[TERMINAL]` terminal text (or process exit carrying that text)
  - `[DB]` database event/row (record) written
  - `[FS]` filesystem artifact
  - `[WIRE]` Laya/provider wire payload (request sent, response/recorded fields)
  - `[DB+WIRE]` / `[TERMINAL+DB]` where the SVG clause itself binds both
- **No clause invented.** Verbatim oddities in the SVGs are preserved and flagged
  in §8 (source ambiguities), not silently corrected.

## Clause counts (validated against the written file — see §9)

- Mechanics requirements (`M-…` headings): **98**
  (Step 0: 10 · Step 1: 4 · Step 2: 8 · Step 3: 6 · Step 4: 5 · Step 5a: 7 ·
  Step 5b: 11 · Step 5c: 4 · PL6: 8 · PL7: 7 · PL8: 7 · PL9: 9 · PL10: 4 · PL11: 8)
- UX requirements (`UX-…` headings): **51**
  (Steps 1–10: 4 · 7 · 6 · 4 · 4 · 9 (UX-6.1, 6.2, 6.3a, 6.3b, 6.3c, 6.4–6.7) · 3 · 7 · 2 · 5)
- Edge/footer requirements: **9** (`E-1`…`E-5` = 5 · `F-1`…`F-4` = 4)
- Amendment/legend bullets: **4** (AMEND-1…3 + Legend L-1, §1 preamble)
- AC clauses decomposed: **11** (AC-01, 02, 03, 05, 06, 07, 08, 12, 13, 14, 15)
- WG clauses decomposed: **7** (WG-01, 02, 03, 04, 05, 11, 13)
- CFG clauses decomposed: **7** (CFG-01 … CFG-07)
- Total `####` requirement/CL headings: **183** (98 M + 51 UX + 5 E + 4 F + 11 AC + 7 WG + 7 CFG)
- Excluded absent IDs: **11** (see §4)

---

## 1. Mechanics — Steps 0, 1–5c (`.issues/0066-explore-diagnose-create-issue-flow.svg`)

Header/amendment clauses (verbatim rulings that govern the steps below):

- **AMEND-1 [AC-13]:** “fit BEFORE dispatch; evict oldest tail whole (pairs atomic);
  oversize head+tail w/ notice; system+task pinned.” → decomposed as **AC-13** in §5.
  ⚠️ Tension with M-5a.4 (“dispatched UNCLIPPED”) is flagged in §8, not resolved here.
- **AMEND-2 [AC-14]:** “Judge packing COMPLETE-STATE at steps 5a-5b + PL8: whole
  Task/Candidate + every distinct success whole, deduped; BOTH gates decide.” →
  **AC-14** in §5; operative clauses M-5a.1–3, M-5c.1, M-PL8.1–2.
- **AMEND-3 [AC-15]:** “Continuation at step 5c: model-only feedback; progress ≥1
  distinct new obs or first re-entry; else ExploreBlocked. Laya pinned
  `laya==0.4.11` (step 0).” → **AC-15** in §5; operative clauses M-5c.4, M-0.2.
- **Legend L-1:** Unmarked steps = today’s code (owner lines shown); `[PLAN]` =
  corrected AC-14/15 Laya dispatch at steps 0, 5a–5c, PL8 — live verification
  pending; “Retry/invisible = no terminal output.” → observable consequence is
  carried on each affected requirement below (`[TERMINAL]` absence).

### Step 0 · Preflight — `ensureLayaReady()` before first turn `[laya_sidecar.mjs:128,151]`

#### M-0.1 — Startup load, not ping
- **Given:** the process is starting and no run has begun.
- **When:** the Laya sidecar is initialized.
- **Then:** weights are primed via `loadLaya(60s)` before any run, not probed by a ping.
- **Observable:** `[WIRE]` a load (60s) completes for checkpoints before the first
  turn is accepted; there is no ping-only readiness path.

#### M-0.2 — Ready gate: ready → Step 1; not ready → exit, no run
- **Given:** preflight has run.
- **When:** Laya reports ready.
- **Then:** flow proceeds to Step 1.
- **When:** Laya does not report ready.
- **Then:** the process exits printing `ensure-laya-env.sh` instructions and **no run starts**.
- **Observable:** `[TERMINAL]` exit with the `ensure-laya-env.sh` instruction text;
  `[DB]` no `{type:'task'}` record exists for the aborted run.

#### M-0.3 — No half-warmed judge mid-flow
- **Given:** Step 0 passed (or the process exited).
- **When:** any later step dispatches to Laya.
- **Then:** the operator never sees a half-warmed judge mid-flow.
- **Observable:** `[TERMINAL]` no partial-warm judge output/error appears after
  the run starts; the only pre-run Laya terminal states are ready (Step 1) or
  exit-with-instructions (M-0.2).

#### M-0.4 `[PLAN]` — Pin `laya==0.4.11`; marker records laya+torch versions · CFG-01, CFG-07
- **Given:** `ensure-laya-env.sh` installs/provisions the worker environment.
- **When:** provisioning completes.
- **Then:** the pinned package is exactly `laya==0.4.11`, and the install marker
  records both the laya version and the torch version.
- **Observable:** `[FS]` marker/filetool output naming `laya==0.4.11` and the
  recorded torch version; `[WIRE]` worker reports that version on load (M-0.7).

#### M-0.5 `[PLAN]` — Explicit Router construction · CFG-01
- **Given:** the worker sidecar starts.
- **When:** the router is constructed.
- **Then:** it is constructed exactly as
  `Router(max_loaded=2, default="multilingual", device=None, preload=False)`.
- **Observable:** `[WIRE]` load is requested with `max_loaded=2`,
  `default="multilingual"`, `device=None`, `preload=False` — no implicit/default
  construction is acceptable.

#### M-0.6 `[PLAN]` — Preload both checkpoints; any failure fails load loudly · CFG-01
- **Given:** the router from M-0.5 exists with `preload=False`.
- **When:** preload runs `preload(["english","multilingual"])`.
- **Then:** both checkpoints load; **ANY** checkpoint failure fails the whole load
  loudly (no swallowed pass).
- **Observable:** `[TERMINAL/WIRE]` a single-checkpoint failure surfaces as a load
  failure (process exit path M-0.2), never as a successful ready state.

#### M-0.7 `[PLAN]` — Load returns documented health
- **Given:** preload succeeded.
- **When:** load returns.
- **Then:** it returns `loaded[]` + `revisions{}` + per-checkpoint `device`.
- **Observable:** `[WIRE]` health payload containing all three: a `loaded` list,
  a `revisions` map, and a device per checkpoint.

#### M-0.8 `[PLAN]` — `ensureLayaReady` requires full health; bare `{"loaded":true}` fails · CFG-07
- **Given:** a load-health payload is presented to `ensureLayaReady()`.
- **When:** `loaded ⊇ {english, multilingual}` **and** `revisions` present **and**
  per-checkpoint `device` present.
- **Then:** ready (Step 1 may proceed).
- **When:** the payload is bare `{"loaded":true}` (or any element above is missing).
- **Then:** readiness fails.
- **Observable:** `[WIRE→TERMINAL]` bare-shape payload ⇒ no Step-1 start; full-health
  payload ⇒ Step 1 starts. A bare `true` is never accepted as ready.

#### M-0.9 `[PLAN]` — Tokenizer reachable or load fails; 5b counts with ONLY the multilingual tokenizer · CFG-01
- **Given:** the worker is loading.
- **When:** the tokenizer is unreachable.
- **Then:** load fails (same exit path as M-0.2).
- **When:** load succeeds.
- **Then:** Step 5b token counting uses **only** the multilingual tokenizer.
- **Observable:** `[WIRE]` every Step-5b count is produced by the multilingual
  tokenizer; no other tokenizer’s counts appear in any record.

#### M-0.10 `[PLAN]` — Only 0.4.11 core `predict`/`predict_long`; no vega helpers
- **Given:** vendored docs describe newer Laya releases.
- **When:** the worker calls Laya.
- **Then:** only the 0.4.11 core `predict` / `predict_long` APIs are used; no vega
  helpers are called.
- **Observable:** `[WIRE]` dispatched calls use only `predict`/`predict_long`
  signatures from M-5b.5/M-5b.8; no vega-helper call appears on the wire.

### Step 1 · `startRun(task) → beginTask(task)` `[controller.mjs:538-541, 71-84]`

#### M-1.1 — Task record event
- **Given:** preflight passed and the operator submitted a task.
- **When:** `startRun(task)` runs.
- **Then:** a record `{type:'task', task, instructions}` is written.
- **Observable:** `[DB]` exactly one task event row with fields `task` and
  `instructions` present.

#### M-1.2 — Phase set to explore + phase event
- **Given:** M-1.1’s record was written.
- **When:** `beginTask` continues.
- **Then:** `setPhase('explore')` runs and a phase event is recorded.
- **Observable:** `[DB]` phase event for `explore`; `[TERMINAL]` the phase
  announcement line of UX-4.2 (`Entering explore phase.`).

#### M-1.3 — Requires idle; blank task throws
- **Given:** the controller is not idle, **or** the submitted task is blank.
- **When:** `startRun`/`beginTask` is invoked.
- **Then:** it throws and no task/phase records are written for that call.
- **Observable:** `[DB]` absence of a new `{type:'task'}` row for the rejected
  call; the throw is surfaced, not swallowed.

#### M-1.4 — Operator submits the task here
- **Given:** the TUI prompt is showing (UX-1.1/UX-1.2).
- **When:** the operator submits.
- **Then:** that submission is the `task` consumed by M-1.1.
- **Observable:** `[TERMINAL+DB]` submitted text echoed as the user message and
  identical text stored in the M-1.1 task record.

### Step 2 · `runDiagnosis()`: `phase==explore → explore(task, saved)` `[controller.mjs:700-703]`

#### M-2.1 — Entry condition
- **Given:** current phase is `explore`.
- **When:** `runDiagnosis()` is called.
- **Then:** `explore(task, saved)` runs.
- **Observable:** `[DB]` subsequent explore-phase records (tool executions,
  retrievals) are written under this run; if phase ≠ `explore`, explore does not run.

#### M-2.2 — `saved` = prior tool executions from DB
- **Given:** the run starts explore.
- **When:** `saved` is built.
- **Then:** `saved` is exactly the prior `tool_execution` events read from the DB.
- **Observable:** `[DB]` the in-run `saved` set equals the DB’s prior
  `tool_execution` rows (no other source).

#### M-2.3 — Prior recall recorded
- **Given:** `saved` from M-2.2.
- **When:** `priorRecall = jev.retrieveEvidence(...)` runs.
- **Then:** the retrieval result is recorded.
- **Observable:** `[DB]` a recorded retrieval result for this explore entry exists
  before/by the time the agent loop (Step 4) builds its system prompt.

#### M-2.4 — Permitted tools = `[Read, Glob, Grep]` only `[machine.mjs:50]`
- **Given:** phase is `explore`.
- **When:** `toolAdmissionForPhase('explore')` is evaluated.
- **Then:** the admitted set is exactly `[Read, Glob, Grep]` — nothing else.
- **Observable:** `[WIRE]` provider tool-calls outside this set are not executed
  in explore; only these three tools can produce tool executions at this step.

#### M-2.5 — This step’s Laya calls are retrieval, never a verdict · CFG-06
- **Given:** Step 2 makes Laya calls (assess/score below).
- **When:** those calls return.
- **Then:** their output is used only as retrieval input; it never decides a
  phase verdict (contrast M-5c.1, where the judge *does* decide).
- **Observable:** `[DB]` no verdict/phase-flip record is attributable to a Step-2
  Laya call; degraded retrieval (M-2.8) never appears as a pass verdict anywhere.

#### M-2.6 — Assess window: top8 × 120 chars → `truncateForLaya` 1200 `[jev_read.mjs:144-148]`
- **Given:** retrieval assess runs.
- **When:** the assess payload is built.
- **Then:** input is top-8 items × 120 chars, passed through
  `truncateForLaya` to 1200.
- **Observable:** `[WIRE]` assess request payload ≤1200 chars after truncation,
  built from the top-8×120 selection.

#### M-2.7 — Score window: query + content×300 → 1200 `[jev_read.mjs:185-188]`
- **Given:** retrieval score runs.
- **When:** the score payload is built.
- **Then:** input is query + content×300, truncated to 1200; this is the
  single-window tier (“step 5b left” in the SVG).
- **Observable:** `[WIRE]` score request ≤1200 chars in the single-window shape
  (compare M-5b.5 tiering).

#### M-2.8 — Caller timeout (3000ms); degraded ⇒ retrieval continues on bounds · CFG-06
- **Given:** Step-2 Laya calls run with the caller’s timeout (v2: 3000ms,
  controller `layaOpts`).
- **When:** a call times out/degrades.
- **Then:** retrieval continues on bounds (no verdict is fabricated).
- **Observable:** `[WIRE+DB]` timeout/degraded marker on the call and retrieval
  proceeding without any positive verdict value derived from it.

### Step 3 · Seeds + `observe()` `[controller.mjs:796-815]`

#### M-3.1 — Auto-Read seeds, only if present and not already saved
- **Given:** explore starts under `projectRoot`.
- **When:** seeds are collected.
- **Then:** `AGENTS.md` and `docs/MAP.md` are auto-Read **only if** each exists
  and is not already in `saved`; present-and-new seeds go to `seedObservations`.
- **Observable:** `[DB]` seed observations exist for existing, not-already-saved
  files; a missing or already-saved file produces no duplicate seed.

#### M-3.2 — `observe(o)`: record + ingest for non-errors
- **Given:** a tool result `o` is produced.
- **When:** `observe(o)` runs.
- **Then:** a `tool_execution` event is recorded (DB), and for non-errors
  `jev.ingestObservation(...)` runs (Laya-gated).
- **Observable:** `[DB]` one `tool_execution` row per result; non-error results
  additionally reach ingest (M-3.3/M-3.4).

#### M-3.3 — Memories graph row; AC-05 source stays available if Laya fails
- **Given:** ingest ran for a non-error observation.
- **When:** persistence completes.
- **Then:** a memories graph row exists, and per AC-05 the source observation
  remains available even if Laya fails.
- **Observable:** `[DB]` graph row linked to the observation, **and** the source
  observation retrievable after a (simulated) Laya failure. See AC-05 (§5).

#### M-3.4 — Ingest Laya call: typing · CFG-06
- **Given:** ingest typing runs.
- **When:** the typing call is dispatched.
- **Then:** payload is `truncateForLaya(content)` to 1200 `[jev_write.mjs:130]`,
  timeout 3000ms, single-window tier (5b left).
- **Observable:** `[WIRE]` typing request ≤1200 chars, single-window shape,
  3000ms deadline.

#### M-3.5 — Degraded typing must NOT block persistence · AC-05 · CFG-06
- **Given:** typing is degraded/timed out.
- **When:** persistence would run.
- **Then:** persistence still completes; the observation is not lost.
- **Observable:** `[DB]` the M-3.2/M-3.3 rows exist despite the degraded typing call.

#### M-3.6 — Ingest Laya call: relations · CFG-06
- **Given:** relations extraction runs (`400+400 chars → 1200`,
  `[jev_write.mjs:187-190]`, 3000ms).
- **When:** the relations call is degraded.
- **Then:** no edge is written for that call.
- **Observable:** `[WIRE+DB]` degraded relations ⇒ zero new graph edges from
  that call; successful call ⇒ edge(s) written. Degraded is never an edge.

### Step 4 · `runAgentLoop(explore)` `[loop.mjs:3-91]` — model decides reads

#### M-4.1 — System prompt composition; permitted-tool execution
- **Given:** the explore loop starts.
- **When:** the system prompt is built and the provider is invoked.
- **Then:** the prompt contains task + instructions + seeds + recall; if the
  provider returns `toolCalls`, they execute via the permitted tools (M-2.4).
- **Observable:** `[WIRE]` provider request contains all four prompt parts;
  `[DB]` executions only from `[Read, Glob, Grep]`.

#### M-4.2 — Each result loops back through `observe()`
- **Given:** a tool executed in M-4.1.
- **When:** its result returns.
- **Then:** the result goes through `observe()` (Step 3: record + ingest) and
  back to the model as a tool message.
- **Observable:** `[DB]` a `tool_execution` (+ ingest effects) per result;
  `[WIRE]` the next provider request carries that result as a tool message.

#### M-4.3 — No toolCalls & zero agent observations → re-prompt ≤3 `[loop:34-41]`
- **Given:** a turn returns no `toolCalls` and `agentObservations==0`.
- **When:** the loop continues.
- **Then:** the model is re-prompted at most 3 times.
- **Observable:** `[WIRE]` ≤3 re-prompts for that condition; no silent exit and
  no phase advance from an empty turn.

#### M-4.4 — Observations present → prose stop returns from loop
- **Given:** `agentObservations>0` **or** `hasPriorObservations(saved)`.
- **When:** the model stops with prose (no toolCalls).
- **Then:** the loop RETURNS (prose stop = return).
- **Observable:** `[DB/WIRE]` loop exit with observations retained; flow proceeds
  to Step 5 judging with those observations in `saved`/records.

#### M-4.5 — Repeated all-error turns: corrective at 2, `ExploreBlocked` at ≥4 `[loop:78-88]`
- **Given:** repeated all-error turns.
- **When:** the 2nd such turn occurs.
- **Then:** a corrective prompt is issued.
- **When:** the count reaches ≥4.
- **Then:** `ExploreBlocked` is thrown.
- **Observable:** `[WIRE]` corrective message at 2; `[TERMINAL/DB]` `ExploreBlocked`
  throw at ≥4 with no fabricated successful observation recorded for error turns.

### Step 5a · Pack complete judge state `[_packJudgeState controller.mjs]` `[PLAN] AC-14`

#### M-5a.1 — Whole Task + every distinct success WHOLE, collection order
- **Given:** judging begins after Step 4.
- **When:** judge state is packed.
- **Then:** state = whole Task **plus every distinct successful observation,
  WHOLE, in collection order**.
- **Observable:** `[WIRE]` the dispatched `state` contains the entire task text
  and each distinct successful observation in full, in collection order. See AC-14.

#### M-5a.2 — Line format; envelopes stripped; paths relativised
- **Given:** observations are packed.
- **When:** each line is formatted.
- **Then:** format is `- [kind] relpath (range): <cleaned whole content>`;
  envelopes are stripped and paths are relativised.
- **Observable:** `[WIRE]` every observation line matches that shape with a
  relative (not absolute/project-rooted) path and no envelope wrapper.

#### M-5a.3 — Deduped; empty/error excluded; no last-eight / char cuts · AC-14
- **Given:** the observation set (including duplicates, empties, errors).
- **When:** packing completes.
- **Then:** duplicates are removed; empty and error observations are excluded;
  there is **no** last-eight window and **no** character cuts.
- **Observable:** `[WIRE]` state contains each distinct success exactly once, no
  empty/error lines, and content lengths equal to the whole contents (M-5a.1).

#### M-5a.4 — Dispatched UNCLIPPED; no fitting/truncation on this path ⚠️ vs AC-13
- **Given:** packed state from M-5a.1–3.
- **When:** state is dispatched to the worker.
- **Then:** it is sent **unclipped** — fitting/truncation happens nowhere on
  this path.
- **Observable:** `[WIRE]` byte-identical packed state reaches the worker (no
  client-side clip). ⚠️ See §8 item 1: amendment AC-13 also says “fit BEFORE
  dispatch” — downstream must reconcile; this atom records both clauses verbatim.

#### M-5a.5 `[PLAN]` — Every question rides with its criteria · CFG-04
- **Given:** judge questions are built for dispatch.
- **When:** each question is serialized.
- **Then:** every question (verbatim SVG wording: “every noul question”) carries
  `criteria{true,false}` plus distinct neutral labels (AC-14).
- **Observable:** `[WIRE]` every dispatched question object includes both
  true/false criteria and mutually distinct neutral labels. (“noul” preserved
  verbatim — §8 item 3.)

#### M-5a.6 `[PLAN]` — Widest choice k=7; `head_max_len` omitted (256 default ≫ 72 needed)
- **Given:** question choices include `task_domain` `[laya.mjs:165-203]`.
- **When:** the widest choice is computed.
- **Then:** k=7 is the widest needed (`16+8·7=72`); `head_max_len` is **omitted**
  from the dispatch (256 default applies).
- **Observable:** `[WIRE]` no `head_max_len` key is sent on the Step-5b dispatch.

#### M-5a.7 `[PLAN]` — `min_confidence` omitted; thresholds THETA_SUFF=0.6 / THETA_CONT=0.45
- **Given:** the multilingual model ships unfitted temperatures.
- **When:** the judge dispatch is built.
- **Then:** `min_confidence` is **omitted**; decision thresholds are
  `THETA_SUFF=0.6` / `THETA_CONT=0.45` (consumed at M-5c.1).
- **Observable:** `[WIRE]` no `min_confidence` key sent; `[DB]` verdict records
  (M-5c.3) are judged against 0.6/0.45.

### Step 5b · Count tokens (tokenizer only) → tier dispatch `[laya_worker.py:118-178]` `[PLAN] AC-14`

#### M-5b.1 — JS dispatch shape: `{state whole, questions, model:"multilingual"}` only
- **Given:** JS `queryLaya` dispatches.
- **When:** the request is sent `[laya.mjs:287]`.
- **Then:** the payload is exactly the whole `state`, the `questions`, and
  `model:"multilingual"` — only those.
- **Observable:** `[WIRE]` request keys are exactly `{state, questions, model}`
  (plus only the explicit keys mandated by M-5a.6/M-5a.7 **absence** rules —
  i.e. no `head_max_len`, no `min_confidence`).

#### M-5b.2 — Worker counts TOKENS with multilingual tokenizer; never words/chars
- **Given:** the worker receives M-5b.1’s payload.
- **When:** size is measured for tiering.
- **Then:** tokens are counted with the multilingual tokenizer **only**; there
  is **no** word-count fallback.
- **Observable:** `[WIRE/DB]` recorded token count equals the multilingual
  tokenizer’s count; a words/chars-derived count never appears as the tier basis.

#### M-5b.3 — Bare model hint does not pin tier; explicit `max_len` pins single-window
- **Given:** a caller passes only the bare JS model hint.
- **When:** tiering runs.
- **Then:** the bare hint does **not** pin the tier; an explicit caller
  `max_len` **does** pin single-window passthrough.
- **Observable:** `[WIRE]` bare-hint call tiers by token count (M-5b.5/8);
  explicit-`max_len` call stays single-window regardless of count.

#### M-5b.4 — No TypeError bare-call retry; drift degrades loudly · CFG-03
- **Given:** a dispatch raises a TypeError-class drift (e.g. rejected argument).
- **When:** the error occurs.
- **Then:** there is **no** bare-call retry; the call degrades loudly and never
  silently drops `model`/`max_len` to make it pass.
- **Observable:** `[WIRE]` exactly one dispatch attempt for the failing call
  (no retry with stripped keys); `[DB]` a loud degraded/error record, thence
  null probabilities at M-5c.2.

#### M-5b.5 — ≤8192 tokens → `predict`, single window · CFG-02
- **Given:** token count ≤ 8192.
- **When:** the tier dispatch runs.
- **Then:** `predict(state, questions, model="multilingual", max_len=8192)` —
  one window.
- **Observable:** `[WIRE]` exactly that call shape; `[DB]` `usage.windows==1`.

#### M-5b.6 — Single-window deadline 3000ms (service-start; queue wait excluded)
- **Given:** the M-5b.5 tier runs.
- **When:** the deadline is measured.
- **Then:** deadline is 3000ms from service-start; queue wait is excluded.
- **Observable:** `[WIRE]` timeout fires at 3000ms of service time on this tier.

#### M-5b.7 — `routing.checkpoint=="multilingual"` recorded with `max_len` sent · CFG-03
- **Given:** M-5b.5 dispatched.
- **When:** the result is recorded.
- **Then:** `routing.checkpoint=="multilingual"` is recorded together with the
  `max_len` actually sent.
- **Observable:** `[DB]` record fields `routing.checkpoint` and `max_len` match
  the wire values.

#### M-5b.8 — >8192 tokens → `predict_long`, overlapping windows · CFG-02, CFG-05
- **Given:** token count > 8192.
- **When:** the tier dispatch runs.
- **Then:** `predict_long(state, questions, model="multilingual", window=None,
  stride=None, aggregate="auto", batch_size=None)`.
- **Observable:** `[WIRE]` exactly that call shape with those explicit defaults.

#### M-5b.9 — `max_len`/`head_max_len` NEVER sent to `predict_long` · CFG-02
- **Given:** M-5b.8 runs.
- **When:** arguments are serialized.
- **Then:** `max_len` and `head_max_len` are never sent (SDK rejects them);
  the defaults in M-5b.8 are named here, not accidental.
- **Observable:** `[WIRE]` neither key present in the `predict_long` request.

#### M-5b.10 — Long-tier records kept
- **Given:** M-5b.8 completed.
- **When:** results are recorded.
- **Then:** `usage.windows=N`, per-answer `window{index,token_start,token_end}`,
  and `state_tokens_dropped` are all kept.
- **Observable:** `[DB]` all three record groups present and consistent with N.

#### M-5b.11 — Long-tier deadline scales: 3000ms × windows · CFG-05
- **Given:** the `predict_long` tier with N windows.
- **When:** the deadline is computed.
- **Then:** deadline = `3000ms × windows`, where
  `windows ≈ ceil((tokens−1024)/512)+1` — never a flat 3000ms on this tier.
- **Observable:** `[WIRE]` timeout equals 3000×N ms for the recorded N
  (M-5b.10); flat-3000 ⇒ fail.

### Step 5c · DECISION before flip: BOTH gates decide `[floor + assessEvidence, jev_read.mjs:11-12]` `[PLAN] AC-15`

#### M-5c.1 — Floor PASS AND System-1 PASS (both required)
- **Given:** judge probabilities returned (either tier).
- **When:** the decision is evaluated.
- **Then:** flip requires floor PASS (mirroring `sdlc-evidence.mjs:232-321`)
  **AND** System-1 PASS: `sufficient ≥ THETA_SUFF(0.6)` **AND**
  `missing_required < THETA_CONT(0.45)` **AND** `contradiction < THETA_CONT`
  `[jev_read.mjs:11-12]`.
- **Observable:** `[DB]` verdict record shows both gates; flip occurs only when
  all four conjuncts hold. Floor alone NEVER flips (M-5c.4).

#### M-5c.2 — Degraded judge ⇒ null probabilities + error; never heuristics
- **Given:** the judge is degraded (including a timeout on either tier, M-5b.4/6/11).
- **When:** `assessEvidence` returns `[laya.mjs:470-475]`.
- **Then:** probabilities are `null` with an error — never heuristic numbers.
- **Observable:** `[DB]` verdict record has null probability fields + error
  marker; no numeric probability is fabricated on this path.

#### M-5c.3 — PASS (both) → record verdicts structurally (AC-12) → flip to diagnose
- **Given:** M-5c.1 passes.
- **When:** the decision commits.
- **Then:** verdicts are recorded structurally (AC-12) **then**
  `setPhase('diagnose')` flips the phase.
- **Observable:** `[DB]` structural verdict row(s) precede/accompany the phase
  event; `[TERMINAL]` `Entering diagnose phase.` (UX-4.2). Order matters:
  record-then-flip.

#### M-5c.4 — FAIL/degraded either → stay in explore, AC-15 continuation ⚠️
- **Given:** floor FAIL, or System-1 FAIL, or degraded/nulls (M-5c.2).
- **When:** continuation is decided.
- **Then:** stay in `explore` (loop-back, left edge); feedback is **model-only**
  (no operator terminal narration — see E-3); evidence is retained; progress =
  `≥1 distinct new observation` **or** first re-entry; failing progress ⇒
  `ExploreBlocked`.
- **Observable:** `[DB]` phase remains `explore`, evidence rows retained, an
  `ExploreBlocked` record/throw iff no progress per the ≥1-new-or-first-entry
  rule; `[TERMINAL]` no announcement/draft (UX-4.4). See AC-15 (§5).

---

## 2. Mechanics — PL6–PL11 (diagnose → create_issue)

Phase banner (verbatim): `runDiagnosis controller.mjs:700-781 ·
buildDiagnoseMessages :501-535`.

### PL6 · Package: recall + `buildDiagnoseMessages` `[controller.mjs:706-713, 501-535]`

#### M-PL6.1 — Recall recorded as `memory_retrieval`
- **Given:** packaging begins.
- **When:** `recall = jev.retrieveEvidence(...)` runs.
- **Then:** it is recorded as `memory_retrieval`, under the same Step-2 Laya
  honesty rule (M-2.5: retrieval, never a verdict).
- **Observable:** `[DB]` a `memory_retrieval` record for this packaging; no
  verdict attributable to it.

#### M-PL6.2 — Budget formula (bytes)
- **Given:** context/output token figures are known.
- **When:** the packaging budget is computed.
- **Then:** `budget = floor((contextTokens − outputTokens − 2048)/2)` **bytes**.
- **Observable:** `[DB/WIRE]` recorded/derived budget value equals that formula
  for the run’s token figures.

#### M-PL6.3 — Assembly ladder: full → evidence-only → `fitDiagnoseEvidence`
- **Given:** the budget from M-PL6.2.
- **When:** messages are assembled.
- **Then:** try `assemble(task+evidence+recall)` → fall back to evidence-only →
  fall back to `fitDiagnoseEvidence` (deterministic excerpt, **zero model calls**).
- **Observable:** `[WIRE]` the fitted tier makes no model calls;
  `[DB]` which tier was dispatched is determinable from records.

#### M-PL6.4 — `diagnosePackagedEvidence` = exactly what was dispatched
- **Given:** assembly completed at some tier.
- **When:** the packaged evidence is stored.
- **Then:** `diagnosePackagedEvidence` is byte-for-byte what was dispatched to
  the diagnose model.
- **Observable:** `[DB]` stored field equals the dispatched payload (no
  post-hoc trimming/expansion).

#### M-PL6.5 — Operator-visible at PL6: only the excerpt notice (if fitted)
- **Given:** fitting occurred (M-PL6.3 third tier).
- **When:** PL6 completes.
- **Then:** the **only** operator-visible output of this step is the excerpt
  notice; no diagnosis content is shown.
- **Observable:** `[TERMINAL]` at most the notice line (M-PL6.6); no synthesis
  text at PL6.

#### M-PL6.6 — Excerpt notice wording (today, kept by v4) `[controller.mjs:533]`
- **Given:** fitting occurred.
- **When:** the notice is emitted via `onMessage('…excerpted… full evidence saved…')`.
- **Then:** that notice is emitted exactly as today.
- **Observable:** `[TERMINAL]` the `…excerpted… full evidence saved…` line.
  (UX SVG Step 5 confirms: excerpt notice is “the ONE fitting notice v4 keeps.”)

#### M-PL6.7 — Notice is a budget fact, not a failure; unchanged by v4
- **Given:** M-PL6.6 fired.
- **When:** downstream handling reads it.
- **Then:** it carries no failure/blocker semantics and v4 does not change it.
- **Observable:** `[TERMINAL+DB]` notice present with no accompanying failure/
  blocker narration or failure record attributable to fitting.

#### M-PL6.8 — Nothing recorded as diagnosis at PL6
- **Given:** PL6 completes (any tier).
- **When:** records are inspected.
- **Then:** no diagnosis content was shown and nothing was recorded as a diagnosis.
- **Observable:** `[DB]` zero `diagnosis`-type records from PL6; the first
  diagnosis record (if any) is PL9’s.

### PL7 · Synthesis attempt loop ×2 `[controller.mjs:721-744]` (`maxIterations:1`, no tools)

#### M-PL7.1 — Diagnose invocation shape
- **Given:** packaged messages from PL6.
- **When:** synthesis is attempted.
- **Then:** `diag = runAgentLoop(task:'Diagnose', initialMessages, temp 0.2)`
  with `maxIterations:1` and **no tools**.
- **Observable:** `[WIRE]` provider request carries temperature 0.2, no tool
  definitions, single iteration per attempt.

#### M-PL7.2 — Inference recorded invisibly
- **Given:** the model returns content.
- **When:** the attempt completes.
- **Then:** an inference record `{content, temperature}` is written (invisible
  record — no terminal output).
- **Observable:** `[DB]` inference row with the exact content+temperature;
  `[TERMINAL]` nothing from this record.

#### M-PL7.3 — Candidate extraction
- **Given:** inference content from M-PL7.2.
- **When:** extraction runs.
- **Then:** `candidate = extractDiagnosisAnswer(content)` `[context.mjs]`.
- **Observable:** `[DB]` the extracted candidate (or its recorded absence) is
  what PL8 judges — raw prose is never judged directly.

#### M-PL7.4 — Length/no-answer → resend SAME messages once
- **Given:** `completion=='length'` **or** no extractable answer (M-PL7.3).
- **When:** the attempt loop continues.
- **Then:** the SAME messages are resent **once** (second attempt of ×2).
- **Observable:** `[WIRE]` attempt 2’s messages are identical to attempt 1’s;
  no third resend of the same messages on this condition.

#### M-PL7.5 `[PLAN]` — Candidate judged at PL8 by the SAME dispatch as 5a–5b
- **Given:** a candidate exists.
- **When:** judging is dispatched.
- **Then:** the identical 5a-pack → 5b-count/tier/deadline dispatch judges it at
  PL8 (no separate/clipped judge path).
- **Observable:** `[WIRE]` PL8 dispatch shape equals M-5b.1/5/8 shapes with the
  candidate packed per M-PL7.6.

#### M-PL7.6 `[PLAN]` — Pack whole Candidate onto RAW evidence, unclipped
- **Given:** candidate + evidence.
- **When:** PL8 state is packed.
- **Then:** the whole Candidate (grounding set) is packed onto the **RAW**
  evidence — complete-state, unclipped (AC-14 at PL8).
- **Observable:** `[WIRE]` candidate text in full + RAW evidence (not the PL6
  excerpt fit) in the PL8 payload.

#### M-PL7.7 `[PLAN]` — Count→tier→deadline exactly as 5b; degraded ⇒ nulls, never heuristics
- **Given:** PL8 dispatch runs.
- **When:** counting/tiering/deadline apply.
- **Then:** exactly M-5b.2/M-5b.5–11 rules; degraded ⇒ nulls at PL8.
- **Observable:** `[WIRE+DB]` same tier/deadline arithmetic as Step 5b; degraded
  ⇒ null probability fields (cf. M-5c.2).

### PL8 · Grounding decision: BOTH gates decide `[floor + judgeGrounding]`

#### M-PL8.1 — Floor PASS vs RAW + substance floor (scoped containment) · WG-13
- **Given:** candidate judged against RAW evidence.
- **When:** the floor evaluates `[sdlc-evidence.mjs:532-596]`, extraction stripped.
- **Then:** floor PASS requires verbatim containment in RAW **or** source path,
  **plus** substance floor: `≥40 chars` **and** `≥1` grounded non-source-only
  reference.
- **Observable:** `[DB]` floor verdict shows both containment basis and the
  ≥40-char + ≥1-reference substance check vs RAW. See WG-13 (§6): floor is
  scoped containment only.

#### M-PL8.2 — `judgeGrounding` PASS thresholds ⚠️ wording truncated in SVG
- **Given:** judge probabilities for the candidate.
- **When:** grounding is decided.
- **Then:** PASS requires `supported ≥ THETA_SUFF(0.6)` **AND**
  `unsupported_claim,` [sic — SVG line breaks here] `contradicts < THETA_CONT(0.45)`
  `[jev_read.mjs:11-12]`.
- **Observable:** `[DB]` verdict record carries `supported`, `unsupported_claim`,
  `contradicts` values; PASS only if supported≥0.6 and contradicts<0.45 (and,
  per the comma’s plain reading, unsupported_claim<0.45 — flagged §8 item 4,
  downstream must confirm against `judgeGrounding` code before asserting).

#### M-PL8.3 — Either fail/degraded & repair unused → ONE invisible repair resend
- **Given:** floor FAIL or judge FAIL/degraded (incl. nulls, M-PL7.7), repair unused.
- **When:** the loop continues.
- **Then:** **ONE** invisible repair resend quoting RAW **verbatim lines** is issued.
- **Observable:** `[WIRE]` exactly one repair request whose quoted lines appear
  verbatim in RAW evidence; `[TERMINAL]` nothing (E-3 invisibility).

#### M-PL8.4 — Fail after repair → `answer=null`, verdict recorded, silent return to explore
- **Given:** candidate still fails after M-PL8.3’s repair.
- **When:** the loop exhausts.
- **Then:** `answer=null`, a structured verdict is recorded, and the run returns
  silently to `explore` `[machine.mjs:23]` with evidence retained.
- **Observable:** `[DB]` null-answer + structured verdict rows, phase back in
  `explore`, evidence rows intact; `[TERMINAL]` no draft/verdict narration.

#### M-PL8.5 — Laya can veto (jointly with floor); no narration, ever
- **Given:** any PL8 outcome.
- **When:** terminal output is considered.
- **Then:** Laya’s veto is joint with the floor’s (either blocks); no
  draft/verdict/repair narration reaches the operator, ever.
- **Observable:** `[TERMINAL]` zero PL8 narration lines in all outcomes;
  `[DB]` joint-gate verdicts recorded (M-PL8.1/2).

#### M-PL8.6 — Operator sees (accepted): synthesis displayed — only terminal output
- **Given:** both gates PASS at PL8.
- **When:** PL9 emits the accepted answer.
- **Then:** the synthesis is displayed — that display is the **only** terminal
  output of PL8/PL9 acceptance.
- **Observable:** `[TERMINAL]` exactly the accepted synthesis as assistant
  output (UX-5.1); no draft/repair text accompanies it.

#### M-PL8.7 — Operator sees (exhausted): nothing; silent `diagnose→explore`
- **Given:** M-PL8.4 exhaustion.
- **When:** the return happens.
- **Then:** NO draft shown, NO blocker narration; phase `diagnose→explore`;
  evidence retained; verdict in record (AC-12).
- **Observable:** `[TERMINAL]` absence of draft/blocker text; `[DB]` verdict
  record + retained evidence; phase observable via indicator only (E-3).

### PL9 · Length guard + final diagnosis record `[controller.mjs:746-781]`

#### M-PL9.1 — Length branch: record null diagnosis → explore → return
- **Given:** synthesis completion is `length`-terminated.
- **When:** PL9’s guard runs.
- **Then:** record `diagnosis{content:null,…}` → `setPhase('explore')` → return.
- **Observable:** `[DB]` diagnosis row with `content:null`; phase `explore`.

#### M-PL9.2 `[PLAN]` — Length-branch narration (:749) REMOVED — silent
- **Given:** M-PL9.1 fires.
- **When:** terminal output is considered.
- **Then:** the current `onMessage` narration at `:749` is removed; the branch
  is silent.
- **Observable:** `[TERMINAL]` no length-branch message (today’s :749 line must
  be absent post-v4).

#### M-PL9.3 — Accepted answer → push + `onMessage(answer)`
- **Given:** `answer` exists **and** floor+Laya grounding ok (PL8 PASS).
- **When:** PL9 completes the happy path.
- **Then:** `messages.push` + `onMessage(answer)`.
- **Observable:** `[TERMINAL]` answer shown once as assistant message (UX-5.1);
  `[DB]` message retained in transcript/records.

#### M-PL9.4 — Diagnosis record + `v2_grounding` verdict event · AC-12
- **Given:** PL9 reaches its recording point.
- **When:** records are written.
- **Then:** `{type:'diagnosis', content: answer|null}` **and** a `v2_grounding`
  verdict event are recorded.
- **Observable:** `[DB]` both rows exist; `content` is the accepted answer or
  explicit `null` (never a missing field masquerading as null).

#### M-PL9.5 `[PLAN]` — Failure narrations (:775-777) REMOVED (invisible rule)
- **Given:** any PL9 failure path.
- **When:** terminal output is considered.
- **Then:** the `:775-777` `onMessage` failure narrations are removed.
- **Observable:** `[TERMINAL]` no failure-narration lines from PL9 (cf. UX-5.4).

#### M-PL9.6 — `completedDiagnosis` gate `[controller.mjs:875-877]`
- **Given:** a diagnosis record (M-PL9.4).
- **When:** `completedDiagnosis` is evaluated.
- **Then:** it is `true` **iff** content non-blank **and** completion ∈
  `{stop, end_turn}`.
- **Observable:** `[DB]` gate result derivable from the recorded
  content+completion; any other combination ⇒ false.

#### M-PL9.7 — Null/draft ⇒ false ⇒ `continueWorkflow` RETURNS (no advance)
- **Given:** M-PL9.6 is false (null/draft content).
- **When:** `continueWorkflow` checks the gate.
- **Then:** it returns without advancing the phase.
- **Observable:** `[DB]` phase does not advance past the held phase; no
  create_issue records follow.

#### M-PL9.8 — Phase stays/reverts explore; same turn may re-enter `explore()`
- **Given:** M-PL9.7 fired.
- **When:** the turn continues/ends.
- **Then:** phase stays/reverts to `explore`; the same turn may re-enter
  `explore()`.
- **Observable:** `[DB]` phase `explore`; a same-turn re-entry into explore is
  permitted by the machine (PL10/E-2 edges).

#### M-PL9.9 — Nothing shown; next user turn resumes same task+evidence
- **Given:** M-PL9.7/M-PL9.8 held the run.
- **When:** the next user turn arrives.
- **Then:** nothing was shown for the held attempt; the run resumes with the
  same task+evidence.
- **Observable:** `[TERMINAL]` no held-attempt text; `[DB]` resumed run’s task/
  evidence identifiers equal the held run’s.

### PL10 · `continueWorkflow` gate `[controller.mjs:557-560]`

#### M-PL10.1 — Non-diagnose phases return immediately
- **Given:** phase ≠ `diagnose`, or phase is `explore`/`cancelled`.
- **When:** `continueWorkflow` is invoked.
- **Then:** it returns immediately.
- **Observable:** `[DB]` no phase change or downstream phase work from that call.

#### M-PL10.2 — Diagnose phase consults `completedDiagnosis(latest diagnosis)`
- **Given:** phase == `diagnose`.
- **When:** the gate evaluates.
- **Then:** the latest diagnosis record is tested with M-PL9.6’s predicate.
- **Observable:** `[DB]` decision traceable to the latest `diagnosis` row’s
  content+completion.

#### M-PL10.3 — NO → return silently (run held, no terminal output)
- **Given:** M-PL10.2 is false.
- **When:** the gate returns.
- **Then:** return silently; the run is held.
- **Observable:** `[TERMINAL]` no output from PL10; `[DB]` phase held (no
  create_issue flip).

#### M-PL10.4 — YES → `setPhase('create_issue')`
- **Given:** M-PL10.2 is true.
- **When:** the gate commits.
- **Then:** `setPhase('create_issue')`.
- **Observable:** `[DB]` phase event `create_issue`; `[TERMINAL]`
  `Entering create_issue phase.` (UX-5.2).

### PL11 · `runWorkPhase('create_issue')` `[controller.mjs:608-631]` (unchanged by v4)

#### M-PL11.1 — Reconcile-first: already verified ⇒ advance, no duplicate issue
- **Given:** `reconcileIssueAttempt()` finds an already verified/reconciled issue.
- **When:** PL11 starts.
- **Then:** `setPhase('create_tests')` and `return true` — no duplicate issue.
- **Observable:** `[DB]` phase `create_tests`; issue count for the task unchanged
  (exactly one issue record). See UX-6.2.

#### M-PL11.2 — Tools: `UseIssue | DraftIssue` via `createIssue()`
- **Given:** no verified issue exists yet.
- **When:** the work phase runs.
- **Then:** only `UseIssue`/`DraftIssue` (registered via `createIssue()`) can
  register the issue.
- **Observable:** `[WIRE/DB]` issue registration only through those tools;
  `[FS]` `.issues/<N>-<slug>.md` artifact per UX-6.1.

#### M-PL11.3 — Register ONLY on supportable specific change; else blocker & stop
- **Given:** task+diagnosis are presented to the model.
- **When:** the model decides.
- **Then:** register **only if** task+diagnosis support a specific engineering
  change; otherwise explain the blocker and stop — **never invent** an issue.
- **Observable:** `[DB]` no issue record on the unsupported path; `[TERMINAL]`
  blocker explanation instead (a “real blocker outside diagnose,” E-3-permitted).

#### M-PL11.4 — `toolChoice 'required'`; ≤3 prose re-prompts (invisible loop) `[controller.mjs:666-686]`
- **Given:** the model answers in prose without firing a tool.
- **When:** the loop continues.
- **Then:** toolChoice is `'required'`; at most 3 prose re-prompts (invisible).
- **Observable:** `[WIRE]` ≤3 re-prompts with required tool choice;
  `[TERMINAL]` no re-prompt narration.

#### M-PL11.5 — Finish (met): prerequisite `create_tests` = verified issue + artifact hash match
- **Given:** a tool fired (stop).
- **When:** `phasePrerequisite(create_tests)` evaluates `[controller.mjs:922-926]`.
- **Then:** met iff verified issue **and** `.issues` artifact hash match.
- **Observable:** `[FS+DB]` artifact hash equals the recorded hash; verified
  flag true. (UX-6.4/UX-7.1.)

#### M-PL11.6 — Finish (unmet): `Remaining in create_issue: requires …`, return false
- **Given:** M-PL11.5 unmet.
- **When:** the phase finish handling runs `[:693]`.
- **Then:** operator sees `Remaining in create_issue: requires …` and the call
  returns `false` (held, never silently advanced).
- **Observable:** `[TERMINAL]` that exact-prefix line; `[DB]` phase remains
  `create_issue`. (UX-7.2.)

#### M-PL11.7 — Finish (met): `setPhase('create_tests')`; workflow loop continues
- **Given:** M-PL11.5 met.
- **When:** finishing commits.
- **Then:** `setPhase('create_tests')`; the `continueWorkflow` loop continues.
- **Observable:** `[DB]` phase event `create_tests`; `[TERMINAL]`
  `Entering create_tests phase.` (UX-7.1).

#### M-PL11.8 — No tool after 3 attempts → show model prose, return false (held)
- **Given:** 3 attempts produced no tool call (M-PL11.4 exhausted).
- **When:** the phase gives up for this turn.
- **Then:** the model’s prose is shown and the call returns `false` (held).
- **Observable:** `[TERMINAL]` model prose displayed; `[DB]` phase remains
  `create_issue`.

### Phase edges + invisibility rule (Mechanics footer)

#### E-1 — Forward chain (11 phases)
- **Given:** the machine runs.
- **When:** prerequisites pass in sequence.
- **Then:** forward order is exactly `idle→explore→diagnose→create_issue→
  create_tests→planning→implement→verify→safety→confirm_fix→done`.
- **Observable:** `[DB+TERMINAL]` phase events/announcements only in that order;
  no skip/backward move except E-2 retry edges. (Mechanics scope ends at
  create_issue; the tail is asserted by WG-01/UX Steps 7–10.)

#### E-2 — Retry edges
- **Given:** the named failure/return occurs.
- **When:** the machine transitions.
- **Then:** legal retry edges are exactly: `diagnose→explore` (PL9),
  `create_issue→diagnose`, `verify→implement`, `safety→verify`,
  `explore→idle`.
- **Observable:** `[DB]` phase-event pairs only from this set (plus E-1 forward);
  any other backward pair ⇒ fail.

#### E-3 — INVISIBLE rule (v4): what never prints, what may print
- **Given:** synthesis/repair attempts, grounding + sufficiency verdicts, records,
  and the `diagnose→explore` return occur.
- **When:** terminal output is produced.
- **Then:** those produce **NO terminal output**. The operator sees **only**:
  phase indicator (`onPhase controller.mjs:68`), the accepted synthesis
  (PL9 ✓, M-PL8.6), genuine tool outputs, real blockers outside diagnose.
- **Observable:** `[TERMINAL]` exhaustive allow-list — any draft/repair/verdict/
  record text or diagnose-return narration on terminal ⇒ fail; the four allowed
  classes ⇒ pass. This is the v4 invisibility contract (UX-4.4/UX-5.3).

#### E-4 — AC/CFG map (footer index — normative pointers, decomposed in §5–§7)
- **Given:** downstream test planning reads the Mechanics footer.
- **When:** coverage is mapped.
- **Then:** AC-05→Step 3; AC-06→“PL5c-PL6” [sic, =5c–PL6 handoff]; AC-07→PL7–PL9;
  AC-12→(4, PL7, PL9); WG-13→PL8; CFG-01/07→Step 0; CFG-06→Steps 2–3;
  CFG-02/03/04/05→Step 5b.
- **Observable:** `[DB]` (planning artifact) each cited ID resolves to a
  decomposed requirement in §5–§7 of this document. “PL5c” has no separate
  definition in either SVG — §8 item 2.

#### E-5 — Out-of-flow Laya callers keep the honesty rule · CFG-06
- **Given:** Laya is called outside this flow by bashguard or orchestrate.
- **When:** those calls degrade.
- **Then:** bashguard auto-approve (150ms gate ≥0.85, `tools.mjs:608-622`)
  degrades ⇒ fall-through; orchestrate graph bypass (50ms gate ≥0.9,
  `orchestrate.mjs:1721-1731`) degrades ⇒ insufficient. Degraded is **never** a
  positive verdict.
- **Observable:** `[WIRE+DB]` degraded ⇒ fall-through/insufficient outcomes
  respectively; no positive approve/bypass value derived from a degraded call.

---

## 3. UX — Steps 1–10 (`.issues/0066-user-experience-flow.svg`)

Legend (footer F-1, §3.11 below): White = exists today; Green `[PLAN]` = v4
correction awaiting approval; Amber = required but missing/partial in v2.

### Step 1 · Operator enters prompt (ENTRY)

#### UX-1.1 — Ink InputArea → `bridge.onSubmit(text)`
- **Given:** the TUI is launched cleanly.
- **When:** the operator types a prompt and presses Enter.
- **Then:** `bridge.onSubmit(text)` fires `[bin/nehanda-ui.mjs:292,329,664,1045]`.
- **Observable:** `[TERMINAL]` submission accepted with no prior phase output.

#### UX-1.2 — Echo + spinner `Analyzing`
- **Given:** UX-1.1 fired.
- **When:** the UI updates.
- **Then:** submitted text is echoed as a user message and the spinner starts:
  `updateSpinner('Analyzing')` `[:1049]`.
- **Observable:** `[TERMINAL]` user-message echo of the exact text followed by
  the `Analyzing` spinner.

#### UX-1.3 — Startup precondition: Laya warmed before first turn; failure exits
- **Given:** process startup.
- **When:** the first turn is about to be accepted (`[:1237-1243]`).
- **Then:** Laya must already be warmed; on failure the process exits (mechanics:
  M-0.2 — with `ensure-laya-env.sh` instructions, no run).
- **Observable:** `[TERMINAL]` exit-with-instructions and no echoed run, or a
  warmed start into UX-1.1/1.2. Never a half-warmed first turn (M-0.3).

#### UX-1.4 — Entry-point wiring (provenance clause)
- **Given:** invoked via `v2/bin/cli.mjs:1-3` (`NEHANDA_V2=1`).
- **When:** launch proceeds.
- **Then:** it imports `bin/nehanda-ui.mjs` (the TUI above), not the v1 path.
- **Observable:** `[TERMINAL]` clean launch into the Ink UI (UX-1.1) via the v2
  entry point. Cited acceptance: AC-01, AC-06; `v2/README.md:55` (clean launch,
  operator submits read-only task) — see §5.

### Step 2 · Operator selects Y to run the SDLC ⚠ GAP in v2

#### UX-2.1 — THE STEP: asked “run through the SDLC?” → Y → governed phases begin
- **Given:** the operator submitted a prompt (Step 1).
- **When:** the UI asks whether to run through the SDLC and the operator answers Y.
- **Then:** governed phases begin (the 11-phase machine, WG-01).
- **Observable:** `[TERMINAL+DB]` the Y/N prompt and, on Y only, task+phase
  records (M-1.1/1.2). **Status in SVG: GAP — absent in v2 today** (UX-2.3).

#### UX-2.2 — v1 form of the prompt (today, for reference)
- **Given:** v1 orchestration (`lib/orchestrate.mjs:1886-1892`).
- **When:** a governed run is offered.
- **Then:** the exact prompt is
  `io.ask('Use SDLC workflow (explore → diagnose → issue → tests → plan → code → verify → safety)? [Y/n] ')`;
  `docs/DEVELOPER_GUIDE.md:1039` says answer `y`/(Enter).
- **Observable:** `[TERMINAL]` that exact v1 prompt string. (Reference shape;
  v2 acceptance is UX-2.1, not this string verbatim.)

#### UX-2.3 — v2 today: NO prompt — straight to `startRun` + `continueWorkflow` [GAP]
- **Given:** current v2 code.
- **When:** `bridge.onSubmit` fires `[bin/nehanda-ui.mjs:1203-1204]`.
- **Then:** it goes straight to `v2.startRun(text)` + `continueWorkflow(text)`
  with no SDLC Y/N gate.
- **Observable (current-state assertion):** `[TERMINAL]` absence of any
  SDLC Y/N prompt between submit and run start. Post-fix acceptance flips this:
  prompt present (UX-2.1). SVG: “Not silently invented here — flag for approval.”

#### UX-2.4 — v2 today: task stored + `setPhase('explore')` with no operator gate [GAP]
- **Given:** current v2 controller `[controller.mjs:71-84,538-541]`.
- **When:** a task starts.
- **Then:** `{type:'task'}` is stored and phase set to `explore` with no
  operator gate.
- **Observable (current-state):** `[DB]` task+phase records exist despite zero
  operator Y input — the exact behavior UX-2.1 must gate.

#### UX-2.5 — What “Y” must mean: explicit 11-phase machine with prerequisites · WG-01
- **Given:** operator answered Y (UX-2.1).
- **When:** governed phases run.
- **Then:** the harness owns the explicit 11-phase machine with prerequisite
  checks (`E-1` forward chain is its shape).
- **Observable:** `[DB+TERMINAL]` no phase advances without its prerequisite
  (cf. UX-4.3, UX-7.2, UX-8.4, UX-9.1, UX-10.4). See WG-01 (§6).

#### UX-2.6 — Missing input/refusal never authorizes work · WG-05 pattern
- **Given:** the operator refuses, or input capability is missing (cf. UX-10.3).
- **When:** any governed work would start/continue.
- **Then:** no work is authorized by the missing/refused input.
- **Observable:** `[DB]` absence of downstream phase/task records for the
  refused/missing case. See WG-05 (§6).

#### UX-2.7 — Governed vs ordinary research must be distinguishable
- **Given:** the executable-plan criteria cited in the SVG
  `[.issues/0066-executable-plan.md:7,47]`.
- **When:** a task runs.
- **Then:** a governed SDLC run is carryable through the complete SDLC and is
  distinguishable from ordinary research (no silent conflation).
- **Observable:** `[DB+TERMINAL]` governed runs carry phase-machine records
  (UX-2.5); research-only interaction produces none.

### Step 3 · Tool calls + action spinner during Explore

#### UX-3.1 — Wrapped tools: spinner verb on start, card + spinner-clear on result
- **Given:** a wrapped Read/Glob/Grep executes in explore.
- **When:** it starts (`onToolStart`, `[bin/nehanda-ui.mjs:1140-1145]`).
- **Then:** spinner shows verb + summary (e.g. `Reading file…`).
- **When:** it results (`onToolResult`, `[:1147-1153]`).
- **Then:** a tool-call card appears and the spinner clears.
- **Observable:** `[TERMINAL]` per-tool verb+summary spinner, then a formatted
  card per result, spinner cleared after each result.

#### UX-3.2 — Spinner component + `bridge.updateSpinner`
- **Given:** any spinner update.
- **When:** verbs rotate/render `[bin/nehanda-ui.mjs:272-285]` via
  `bridge.updateSpinner` `[:586]`.
- **Then:** the rotating-tool-verb spinner is what the operator sees.
- **Observable:** `[TERMINAL]` rotating verb text (UX-3.5), not a static/frozen
  indicator during tool execution.

#### UX-3.3 — Loop emits NO tool callbacks today (mechanism of the PARTIAL)
- **Given:** current v2 loop/controller.
- **When:** explore tools run.
- **Then:** the loop calls only `options.onObservation` `[v2/lib/loop.mjs:67]`;
  the controller stores `onToolStart`/`onToolResult` but never invokes them in
  explore `[controller.mjs:40-41]`.
- **Observable (current-state):** `[TERMINAL]` explore cards depend on the
  wrapped-tool path (UX-3.1), not on loop callbacks — asserting loop-callback
  cards today ⇒ fail. This is the SVG’s stated PARTIAL mechanism.

#### UX-3.4 — Coverage today: explore cards yes; work-phase + diagnose waits no [PARTIAL]
- **Given:** current v2.
- **When:** explore reads/greps run vs work-phase tools
  (`Write/Edit/RunTests/SubmitPlan`) or diagnose inference waits.
- **Then:** explore shows cards; work-phase tools and diagnose inference waits
  have **no** v2 spinner/card path today.
- **Observable:** `[TERMINAL]` card+spinner in the first case; their absence in
  the latter cases is the recorded GAP (carried to UX-8.7). Post-fix acceptance
  requires spinner/card paths there too (SVG: “PARTIAL”).

#### UX-3.5 — What the operator sees in explore (+ Esc cancels)
- **Given:** explore is gathering evidence.
- **When:** tools execute.
- **Then:** the operator sees `Analyzing…`, then per-tool verb+path spinner,
  then a formatted tool-call card per Read/Glob/Grep result; **Esc cancels**
  `[bin/nehanda-ui.mjs:630-633]`.
- **Observable:** `[TERMINAL]` that exact sequence; Esc produces cancellation of
  the running explore (no further tool cards for the cancelled run).

#### UX-3.6 — Hidden plumbing stays hidden in explore
- **Given:** explore runs (`[controller.mjs:793-826]`).
- **When:** Jev ingestion, seeds (`AGENTS.md`/`docs/MAP.md`), and recall
  retrieval happen.
- **Then:** they happen silently — the operator does not see them.
- **Observable:** `[TERMINAL]` no seed/recall/ingest narration lines during
  explore (consistent with E-3); `[DB]` the records still exist (M-3.1–3.3).

### Step 4 · Announced transition: `Entering diagnose phase.`

#### UX-4.1 — `setPhase`: prerequisite → DB → `onPhase(phase)`
- **Given:** a phase flip is requested.
- **When:** `setPhase` runs `[controller.mjs:56-68]`.
- **Then:** it checks the prerequisite, updates the DB, **then** calls
  `onPhase(phase)`.
- **Observable:** `[DB+TERMINAL]` DB phase row precedes the announcement line;
  announcement never precedes its prerequisite+DB update.

#### UX-4.2 — Exact announcement line
- **Given:** `onPhase` fires `[bin/nehanda-ui.mjs:1186]`.
- **Then:** the operator reads exactly `Entering ${phase} phase.` (for this
  step: `Entering diagnose phase.`).
- **Observable:** `[TERMINAL]` literal line `Entering diagnose phase.`

#### UX-4.3 — Today’s prerequisite: `explore_complete` with `successful>0`
- **Given:** current code `[controller.mjs:917-921]`.
- **When:** the diagnose flip is evaluated.
- **Then:** prerequisite is `explore_complete` with `successful>0`.
- **Observable:** `[DB]` flip only when that predicate holds (today’s shape;
  v4 adds M-5c.1’s dual gate before the flip — UX-4.4).

#### UX-4.4 `[PLAN]` — Sufficiency judged BEFORE flip; fail = silent stay in explore
- **Given:** v4 dual-gate decision at M-5c.
- **When:** System-1 sufficiency fails (or floor/degraded fails).
- **Then:** stay in explore; **NO** announcement, **NO** draft (silent).
- **Observable:** `[TERMINAL]` absence of `Entering diagnose phase.` and of any
  draft on the fail path; `[DB]` phase remains `explore` (M-5c.4).

### Step 5 · Diagnosis shown → `Entering create_issue phase.`

#### UX-5.1 — Accepted answer only → assistant message
- **Given:** PL8/PL9 accepted (`answer` + both gates ok, M-PL9.3).
- **When:** `onMessage(answer)` fires `[controller.mjs:770]`.
- **Then:** the UI maps it to `bridge.addMessage({role:'assistant'})`
  `[bin/nehanda-ui.mjs:1187-1189]` — the synthesis, once.
- **Observable:** `[TERMINAL]` exactly one assistant message containing the
  accepted synthesis; failed drafts never appear here.

#### UX-5.2 — Completed gate → `setPhase('create_issue')` + announcement
- **Given:** UX-5.1 displayed.
- **When:** `completedDiagnosis` passes `[controller.mjs:557-560,875-877]`
  (M-PL9.6).
- **Then:** `setPhase('create_issue')`; operator reads
  `Entering create_issue phase.`
- **Observable:** `[TERMINAL]` that exact line after the synthesis;
  `[DB]` phase `create_issue` (M-PL10.4).

#### UX-5.3 `[PLAN]` — Invisibility at Step 5; exhaustion = silent return
- **Given:** v4.
- **When:** a draft fails, a repair resends, a grounding verdict lands, or
  wording would be a blocker.
- **Then:** failed draft / repair resend / grounding verdict / blocker wording
  are **NEVER** printed. Exhaustion ⇒ silent `diagnose→explore` (evidence
  retained), loop may re-enter same turn; only the ordinary phase line shows.
- **Observable:** `[TERMINAL]` none of those texts ever; `[DB]` verdict records
  exist invisibly (AC-12/WG-11, §5/§6). Cf. M-PL8.3–5, M-PL8.7, E-3.

#### UX-5.4 — Today’s narrations removed by v4; excerpt notice kept
- **Given:** current v2 `[controller.mjs:749,775-777]` + excerpt at `:533`.
- **When:** v4 lands.
- **Then:** failure narrations at :749/:775-777 are removed (M-PL9.2/M-PL9.5);
  the excerpt notice is the **ONE** fitting notice v4 keeps (M-PL6.6/6.7).
- **Observable:** `[TERMINAL]` post-v4: excerpt line may appear (PL6 fit only);
  :749/:775-777 narration lines must be absent in all cases.

### Step 6 · Issue created; issue text displayed ⚠ PARTIAL in v2

#### UX-6.1 — Approval FIRST → gh publish → ALWAYS `.issues/<N>-<slug>.md`
- **Given:** `DraftIssue`/`UseIssue` fires `createIssue()`.
- **When:** publication proceeds.
- **Then:** operator approval is requested **FIRST** via
  `askOperator('Publish GitHub issue …?')` `[controller.mjs:462-464]`, then the
  gh runner publishes `[controller.mjs:467; v2/lib/github.mjs:73-84]`, then the
  local artifact is **ALWAYS** written `.issues/<N>-<slug>.md`
  `[controller.mjs:430-438,469-471]`.
- **Observable:** `[TERMINAL]` approval prompt precedes any publish;
  `[FS]` `.issues/<N>-<slug>.md` exists after success; `[WIRE]` gh invocation
  only after approval.

#### UX-6.2 — Verify-by-reread + reconcile before any retry
- **Given:** publication returned.
- **When:** verification runs `[v2/lib/github.mjs:39-60]`.
- **Then:** title must match and the marker must be in the body (reread);
  any retry is preceded by reconcile `[controller.mjs:478-492]`
  (cf. M-PL11.1 no-duplicate).
- **Observable:** `[FS/WIRE]` mismatched title/missing marker ⇒ not verified;
  retry path shows a reconcile step before re-publish; no duplicate issue.

#### UX-6.3a — GAP(a): no GCM/local-only fallback in v2
- **Given:** gh fails.
- **When:** v2 handles the failure.
- **Then:** today gh failure **throws** — there is no `.issues`-only path in v2
  (v1-only fallback: `lib/issues.mjs:110-122`, `publishToGitHub` returns
  `{ok:false}` → caller falls back).
- **Observable (gap acceptance):** `[FS]` post-fix: gh failure still yields a
  usable `.issues`-only artifact outcome; today: throw with no such artifact
  path. Fallback order needs operator approval (UX-6.7) — do not invent it here.

#### UX-6.3b — GAP(b): code spawns `gh`, never names GCM
- **Given:** current v2 code.
- **When:** the publisher is inspected/invoked.
- **Then:** it spawns `gh` and nowhere names GCM.
- **Observable:** `[WIRE]` spawned command is `gh …`; no GCM invocation/name
  appears. (Recorded GAP; naming/using GCM is downstream’s approved change only.)

#### UX-6.3c — GAP(c): issue text is NEVER shown today
- **Given:** current v2 `createIssue`.
- **When:** publication succeeds.
- **Then:** there is no `onMessage` of title/body/url — the operator never
  sees the issue text.
- **Observable (gap acceptance):** `[TERMINAL]` today: zero issue-text lines;
  required: UX-6.6 display. Asserting display today ⇒ fail (PARTIAL).

#### UX-6.4 — Prerequisite to advance: verified issue + artifact hash match
- **Given:** the issue step finishes.
- **When:** `phasePrerequisite(create_tests)` evaluates
  `[controller.mjs:927-931]` (cf. M-PL11.5, `[:922-926]` in Mechanics).
- **Then:** advance only if verified issue **and** artifact hash match.
- **Observable:** `[FS+DB]` hash equality + verified flag gate the
  `Entering create_tests phase.` line (UX-7.1); else UX-7.2 hold line.

#### UX-6.5 — Issue record shape + body shape (what “displayed/persisted” contains)
- **Given:** an issue is recorded.
- **When:** records are inspected.
- **Then:** outcome persisted as structured record (number, repo, verified,
  artifactPath/Hash) `[controller.mjs:470]` (WG-03/WG-11); body shape is
  Observed / Expected / Evidenced Diagnosis / Evidence / Acceptance Criteria
  `[controller.mjs:421-428]`.
- **Observable:** `[DB]` all named fields present; `[FS]` artifact body contains
  those five sections. See §5/§6 (AC-12, WG-03, WG-11).

#### UX-6.6 — Required display: operator SEES the issue text
- **Given:** Step 6 completes (required acceptance, SVG: “v2 must add that display”).
- **When:** the issue is created/verified.
- **Then:** the operator sees the issue text — title+body **or** artifact path.
- **Observable:** `[TERMINAL]` title+body text and/or the `.issues/<N>-<slug>.md`
  path displayed to the operator. (Today absent — UX-6.3c.)

#### UX-6.7 — Open decision flagged, not invented: fallback order
- **Given:** Step 6’s gh-vs-local ordering.
- **When:** downstream designs the fix.
- **Then:** gh-first vs `.issues`-first order requires explicit operator
  approval (SVG: “needs your approval”); this atom invents neither.
- **Observable:** `[TERMINAL]` (planning artifact) the chosen order cites an
  operator approval; any test asserting an unapproved order ⇒ invalid.

### Step 7 · Announced transition: `Entering create_tests phase.`

#### UX-7.1 — Success → `setPhase('create_tests')` + announcement
- **Given:** `runWorkPhase(create_issue)` succeeds (M-PL11.5 met).
- **When:** it commits `[controller.mjs:612,695]`.
- **Then:** `setPhase('create_tests')`; `onPhase` prints the line
  `[bin/nehanda-ui.mjs:1186]`.
- **Observable:** `[TERMINAL]` literal `Entering create_tests phase.`;
  `[DB]` phase `create_tests`.

#### UX-7.2 — Unmet prerequisite → `Remaining in create_issue: requires …` (never silent advance)
- **Given:** the create_tests prerequisite is unmet (UX-6.4 fails).
- **When:** finish handling runs `[controller.mjs:691-694]` (M-PL11.6).
- **Then:** the operator sees `Remaining in create_issue: requires …` instead —
  never a silent advance.
- **Observable:** `[TERMINAL]` that exact-prefix line; `[DB]` phase stays
  `create_issue`.

#### UX-7.3 — No `[PLAN]` change: announcement mechanics unchanged by v4
- **Given:** v4 lands.
- **When:** Step 7 transitions run.
- **Then:** announcement mechanics are byte-identical to today (UX-7.1/7.2).
- **Observable:** `[TERMINAL]` same lines, same ordering (DB-then-announce,
  UX-4.1) as pre-v4.

### Step 8 · Tests created from Issue ACs, proven RED (PHASE create_tests)

#### UX-8.1 — Work-loop inputs + behavioral-RED instruction
- **Given:** phase `create_tests` starts.
- **When:** the work-loop instruction is built `[controller.mjs:656-659,632]`.
- **Then:** the model is fed `{task, diagnosis, issue}` with instruction:
  “Write and execute a real behavioral regression for the recorded issue.
  Return genuine assertion RED…”.
- **Observable:** `[WIRE]` provider request contains task+diagnosis+issue and
  that instruction; `[DB]` resulting test artifacts reference the issue’s ACs
  (UX-8.5).

#### UX-8.2 — Tools + visible RunTests output/errors
- **Given:** the create_tests loop runs `[controller.mjs:626-631]`.
- **When:** tools execute.
- **Then:** tools are Read/Glob/Grep + Write/Edit + RunTests; RunTests output
  is shown via `onMessage` `[:674-675]`; tool errors also shown `[:674]`.
- **Observable:** `[TERMINAL]` RunTests output and tool-error text visible in
  TUI (AC-01/AC-02, §5).

#### UX-8.3 — RED gate: genuine assertion RED only · WG-04
- **Given:** tests execute.
- **When:** the stop condition evaluates `[controller.mjs:626-630]`.
- **Then:** stop only when `classification==='red'`;
  `executeTestCommand` records `red_evidence` + `{type:'red'}`
  `[controller.mjs:100-135]`; runner/import/syntax failures do **NOT** count.
- **Observable:** `[DB]` `red` record + `red_evidence` iff genuine assertion
  failures; import/syntax/runner failures produce no `red` record. See WG-04 (§6).

#### UX-8.4 — Advance only on original RED evidence; else hold line
- **Given:** the RED gate outcome.
- **When:** advancement is evaluated `[controller.mjs:932-935]`.
- **Then:** advance only if `getOriginalRedEvidence` exists; else operator sees
  `Remaining in create_tests: requires genuine behavioral RED evidence.` `[:693]`.
- **Observable:** `[TERMINAL]` hold line on the no-evidence path;
  `[DB+TERMINAL]` `Entering planning phase.` only on the evidence path (UX-9.1).

#### UX-8.5 — Source of truth: issueBody Acceptance Criteria
- **Given:** the recorded issue `[controller.mjs:425-428]`.
- **When:** Step-8 tests are written/judged.
- **Then:** the issue’s Acceptance Criteria list is what the tests must cover;
  the operator can compare shown RED output (UX-8.2) against it.
- **Observable:** `[TERMINAL+DB]` shown RED failures name/map to ACs present in
  the issue artifact body (UX-6.5); an AC with no covering test ⇒ uncovered.

#### UX-8.6 — (cited) Test output visible; actual results returned to model · AC-01/AC-02
- **Given:** RunTests executes (UX-8.2).
- **When:** results flow back.
- **Then:** test output is visible in the TUI **and** actual results are
  returned to the model (not summaries substituted for results).
- **Observable:** `[TERMINAL]` output shown; `[WIRE]` model receives the actual
  result payload. See AC-01/AC-02 (§5).

#### UX-8.7 — Visibility gap carried from Step 3 [PARTIAL]
- **Given:** current v2 loop (UX-3.3/3.4).
- **When:** Write/Edit/RunTests run in create_tests.
- **Then:** they have no spinner/card path in the v2 loop today.
- **Observable:** `[TERMINAL]` today: no per-tool spinner/card for these tools
  (their output text still shows per UX-8.2); required post-fix: spinner/card
  parity with UX-3.1.

### Step 9 · Announced transition: `Entering planning phase.`

#### UX-9.1 — `setPhase('planning')` after genuine RED; prerequisite = original RED evidence
- **Given:** UX-8.4’s evidence exists.
- **When:** the transition commits `[controller.mjs:695]`.
- **Then:** `setPhase('planning')` with prerequisite
  `getOriginalRedEvidence` `[controller.mjs:932-935]`.
- **Observable:** `[DB]` phase `planning` only with that evidence present.

#### UX-9.2 — Exact line
- **Given:** UX-9.1 commits.
- **When:** `onPhase` prints `[bin/nehanda-ui.mjs:1186]`.
- **Then:** the operator reads exactly `Entering planning phase.`
- **Observable:** `[TERMINAL]` literal `Entering planning phase.`

### Step 10 · Proposed plan displayed; STOP — approval required (PHASE planning)

#### UX-10.1 — `submitPlan()` validation
- **Given:** the model submits a plan via `SubmitPlan`.
- **When:** `submitPlan()` validates `[controller.mjs:138-164]`.
- **Then:** files + Given/When/Then scenarios + `testMapping` are all validated.
- **Observable:** `[DB/WIRE]` an invalid plan (missing any of the three) is
  rejected and never reaches display/approval (UX-10.2/10.3).

#### UX-10.2 — Exact plan rendering
- **Given:** a validated plan.
- **When:** it renders `[controller.mjs:879-891]` via `onMessage(content)` `[:168]`.
- **Then:** exactly: `Plan: <title> (#<issue>)` + Affected files + Functions +
  Behavioral scenarios + Test mapping.
- **Observable:** `[TERMINAL]` all five rendered blocks present with that header
  shape; missing block ⇒ fail.

#### UX-10.3 — STOP for approval; only `yes`/`y` approve; missing capability throws
- **Given:** UX-10.2 displayed.
- **When:** approval is requested `[:169]`.
- **Then:** `approved = await askOperator('Approve this plan for implementation?')`;
  `askOperator` accepts **only** `'yes'`/`'y'` `[controller.mjs:337-342]`;
  missing ask capability **throws** `[:339]`.
- **Observable:** `[TERMINAL]` the exact approval prompt; any non-yes/y answer
  ⇒ not approved; absent capability ⇒ throw (never implicit approval, WG-05).

#### UX-10.4 — Not approved → hold line; no implement until approval hash matches
- **Given:** not approved (UX-10.3) or no hash match.
- **When:** the plan gate evaluates.
- **Then:** operator sees `Plan not approved. Planning remains open; submit a revised plan.` `[:171]`; **no** implement transition until the approval hash matches `[controller.mjs:936-945]`.
- **Observable:** `[TERMINAL]` that exact line; `[DB]` phase remains `planning`,
  zero implement-phase records.

#### UX-10.5 — After approval only: phase → implement (Step 11+, outside this diagram)
- **Given:** approval hash matches (UX-10.4 satisfied).
- **When:** the gate commits.
- **Then:** phase → `implement` (SVG: “Step 11+, outside this diagram” — the
  UX diagram’s scope ends at the Step-10 STOP).
- **Observable:** `[DB+TERMINAL]` `implement` reached only via the hash-matched
  approval; implement-internal behavior is **out of scope** for this atom
  (noted, not decomposed beyond this gate clause).

### 3.11 UX footer / how-to-read

#### F-1 — Legend + “flagged, not invented”
- **Given:** anyone reading the UX SVG.
- **When:** classifying a step.
- **Then:** White = exists today; Green `[PLAN]` = v4 invisibility (diagnose
  drafts/repairs/blockers never printed); Amber = step required as acceptance
  but v2 missing/partial — flagged, not invented. Every step is
  operator-visible terminal truth.
- **Observable:** `[TERMINAL]` (planning artifact) each UX requirement’s status
  tag matches its SVG color class; no GAP step is presented as already-passing.

#### F-2 — Universal announcement shape
- **Given:** any phase flip via `setPhase`/`onPhase` (`controller.mjs:56-68`).
- **When:** the UI prints `[bin/nehanda-ui.mjs:1186]`.
- **Then:** the exact line is `Entering <phase> phase.` in all cases (hence
  UX-4.2, UX-5.2, UX-7.1, UX-9.2 and M-1.2/M-5c.3/M-PL10.4/M-PL11.7).
- **Observable:** `[TERMINAL]` regex `^Entering <phase> phase\.$` per flip.

#### F-3 — GAP SUMMARY (recap index)
- **Given:** the UX footer.
- **When:** planning fixes.
- **Then:** gaps are exactly: Step 2 Y-prompt v1-only (`lib/orchestrate.mjs:1886`);
  Step 3 spinner/cards partial (loop `onObservation` only); Step 6 no
  `.issues`-only fallback, no GCM naming, no issue-text display in v2.
- **Observable:** `[DB]` (planning artifact) fix list covers UX-2.3/2.4,
  UX-3.3/3.4/8.7, UX-6.3a/6.3b/6.3c/6.6 — nothing added, nothing dropped.

#### F-4 — Companion/criteria pointers (provenance)
- **Given:** cross-referencing.
- **When:** criteria are traced.
- **Then:** companion mechanics SVG is
  `.issues/0066-explore-diagnose-create-issue-flow.svg`; criteria pointers as
  printed: `.issues/0066-new-cli-v2.md:36-62` (deleted — not read here),
  `.issues/0066-executable-plan.md:33`, `v2/README.md:55-59`.
- **Observable:** `[FS]` pointers resolve as printed at downstream verification
  time (deleted-file pointer expectedly unresolvable; recorded, not acted on).

---

## 4. Excluded IDs — absent from BOTH SVGs (do not invent)

The following IDs appear in **neither** SVG. They are listed here **solely** so
downstream steps do not invent clauses for them. No requirement is created for
any of them; if a future operator ruling adds them, that ruling must amend the
SVGs (or this artifact) first.

| Family | Excluded IDs | Reason |
|---|---|---|
| AC | **AC-04, AC-09, AC-10, AC-11, AC-16** | Not present in either SVG (full-text extraction of both files). Do not invent. |
| WG | **WG-06, WG-07, WG-08, WG-09, WG-10, WG-12** | Not present in either SVG (full-text extraction of both files). Do not invent. |
| CFG | *(none)* | CFG-01…CFG-07 all appear (Mechanics SVG). Nothing excluded. |
| PL | PL1–PL5 as standalone steps | No such steps exist; Mechanics uses Steps `0,1–5c` then `PL6–PL11`. (`PL5c` occurs once inside the E-4 AC-map line — §8 item 2.) Do not invent PL1–PL5. |
| UX Step | Step 11+ internals | Mentioned once (UX-10.5) as **outside** the UX diagram. Only the approval→implement gate clause is in scope. Do not invent Step-11 behavior. |

**Absent-ID count: 11** (5 AC + 6 WG).

---

## 5. AC clauses — AC-01, 02, 03, 05, 06, 07, 08, 12, 13, 14, 15

Each row: SVG wording (short, verbatim where quoted) → Given/When/Then with the
exact observable → carrying `M-`/`UX-` requirements. UX-cited line numbers
(`:36` etc.) point at the deleted criteria file **as cited in the UX SVG**;
wording below is only what the UX SVG itself prints.

#### AC-01 — TUI response [UX Step 1; also UX Step 8]
- **Given:** the operator interacts (submit prompt / tests run).
- **When:** responses/tool output are produced.
- **Then:** the complete response (and, at Step 8, actual test output) appears
  in the TUI.
- **Observable:** `[TERMINAL]` complete response text in TUI (UX-1.1/1.2);
  test output visible (UX-8.2/8.6). **Carried by:** UX-1.1, UX-1.2, UX-8.2, UX-8.6.

#### AC-02 — Valid tool result returns to model [UX Steps 3, 8]
- **Given:** a valid tool executes.
- **When:** its result returns.
- **Then:** the actual result returns to the model (UX-8.6 wording) as a tool
  message (M-4.2), not a substituted summary.
- **Observable:** `[WIRE]` model’s next request contains the actual result.
  **Carried by:** M-4.2, UX-8.6 (visibility side UX-3.5/8.2).

#### AC-03 — Complete observation persisted [UX Step 3]
- **Given:** an observation/tool result occurs in explore.
- **When:** persistence runs.
- **Then:** the complete observation is persisted (cf. AC-05’s stronger form).
- **Observable:** `[DB]` complete observation retrievable post-step.
  **Carried by:** M-3.2, M-3.3, UX-3.5 (cards mirror persisted results).

#### AC-05 — Source observation stays available if Laya fails [Mechanics Step 3]
- **Given:** ingest runs and Laya typing/relations degrade (M-3.4–3.6).
- **When:** the operator/downstream reads observations back.
- **Then:** the source observation remains available; degraded typing does not
  block persistence; degraded relations write no edge (but also lose no source).
- **Observable:** `[DB]` source observation + graph row present after simulated
  Laya failure; edge absent only for the degraded relations call.
  **Carried by:** M-3.2, M-3.3, M-3.5, M-3.6.

#### AC-06 — Diagnose handoff: original task + all artifacts [UX Steps 1, 5; Mechanics PL6]
- **Given:** explore completes and diagnose packages (PL6).
- **When:** `buildDiagnoseMessages` dispatches.
- **Then:** Diagnose receives the original task **+ all artifacts** (task +
  evidence + recall, M-PL6.3 assembly ladder permitting).
- **Observable:** `[WIRE+DB]` diagnose payload contains original task text;
  `[DB]` `diagnosePackagedEvidence` = dispatched content (M-PL6.4).
  **Carried by:** M-PL6.1–6.4, UX-1.4, UX-5.1/5.2. (Footer “PL5c-PL6”: E-4.)

#### AC-07 — Substantive report appears in the TUI [UX Steps 4, 5; Mechanics PL7–PL9]
- **Given:** diagnosis is accepted (PL8 PASS).
- **When:** PL9 emits.
- **Then:** the substantive report (accepted synthesis) appears in the TUI,
  announced by `Entering diagnose phase.` as its header step (UX Step 4).
- **Observable:** `[TERMINAL]` synthesis as assistant message (UX-5.1) preceded
  in flow by the diagnose announcement (UX-4.2). **Carried by:** M-PL8.6,
  M-PL9.3, UX-4.2, UX-5.1.

#### AC-08 — Reasoning vs answer distinct [UX Step 5]
- **Given:** synthesis attempts run (PL7).
- **When:** records/display are inspected.
- **Then:** reasoning (inference records, M-PL7.2) and the final answer
  (diagnosis record/display, M-PL9.3/9.4) are distinct artifacts; only the
  answer is operator-displayed.
- **Observable:** `[DB]` inference row ≠ diagnosis row; `[TERMINAL]` only the
  answer shown. **Carried by:** M-PL7.2, M-PL9.3, M-PL9.4, UX-5.1/5.3.

#### AC-12 — Records inspectable / structured verdicts recorded [both SVGs]
- **Given:** any verdict/record point (Steps 4, PL7, PL8, PL9; UX Steps 3, 5, 6).
- **When:** the run progresses.
- **Then:** structured records are inspectable in the DB (invisibly on terminal,
  E-3): sufficiency verdicts (M-5c.3), inference+candidate trail (M-PL7.2/7.3),
  grounding verdicts (M-PL8.4, M-PL9.4 `v2_grounding`), issue outcome record
  (UX-6.5).
- **Observable:** `[DB]` each named record queryable post-run with its typed
  fields; `[TERMINAL]` none of them narrated. **Carried by:** M-5c.3, M-PL7.2,
  M-PL8.4, M-PL9.4, UX-6.5, E-3.

#### AC-13 — Proactive fitting ruling [Mechanics header; ⚠️ see M-5a.4/§8.1]
- **Given:** a dispatch must be fitted (per header ruling).
- **When:** fitting runs before dispatch.
- **Then:** evict oldest tail **whole** (pairs atomic); oversize → head+tail
  with notice; system+task pinned (never evicted).
- **Observable:** `[WIRE]` fitted payload retains system+task intact, evicts
  only whole oldest tail pairs, and a notice accompanies oversize head+tail.
  **Status:** header ruling only in the SVGs — no step body operationalizes it;
  M-5a.4 states the opposite for the judge path. Downstream must reconcile
  (§8.1) before testing either reading. **Carried by:** AMEND-1 (this row).

#### AC-14 — Complete-state judge packing; BOTH gates decide [Mechanics header, 5a–5b, PL8]
- **Given:** judging at 5a–5b or PL8.
- **When:** state is packed/dispatched/decided.
- **Then:** whole Task/Candidate + every distinct success **whole**, deduped,
  unclipped (M-5a.1–5a.4, M-PL7.6); token-tiered dispatch (M-5b.5/5b.8);
  **both** floor and judge must pass (M-5c.1, M-PL8.1/8.2).
- **Observable:** `[WIRE]` complete-state payload; `[DB]` dual-gate verdicts.
  **Carried by:** M-5a.1–5a.4, M-5b.1–5b.11, M-PL7.5–7.7.

#### AC-15 — Continuation at 5c; pin `laya==0.4.11` [Mechanics header, 5c, Step 0]
- **Given:** 5c decision (M-5c.4) in a pinned-0.4.11 worker (M-0.4).
- **When:** FAIL/degraded either gate.
- **Then:** model-only feedback (no operator terminal text, E-3), stay in
  explore with evidence retained; progress = ≥1 distinct new observation or
  first re-entry, else `ExploreBlocked`.
- **Observable:** `[DB]` retained evidence + progress determination;
  `[TERMINAL]` absence of announcement/draft (UX-4.4). **Carried by:** M-0.4,
  M-5c.4, UX-4.4.

---

## 6. WG clauses — WG-01, 02, 03, 04, 05, 11, 13

#### WG-01 — Explicit 11-phase machine with prerequisite checks [UX Steps 2, 4, 7]
- **Given:** a governed run (UX-2.1 Y).
- **When:** any phase transition is attempted.
- **Then:** the harness’s explicit 11-phase machine (`E-1`) owns the move and
  prerequisites are checked (UX-4.1/4.3, UX-6.4, UX-7.2, UX-8.4, UX-9.1, UX-10.4);
  missing evidence returns to Explore rather than passing on unrelated text
  (UX Step 4 citation of executable-plan:33).
- **Observable:** `[DB+TERMINAL]` legal-order phase events only (E-1/E-2);
  unmet prerequisite ⇒ hold line, never advance. **Carried by:** E-1, E-2,
  UX-2.5, UX-4.1–4.4, UX-7.1–7.3.

#### WG-02 — No production write before Explore (RED-before-plan twin) [UX Step 9]
- **Given:** phases before `implement`.
- **When:** any production-write attempt would occur.
- **Then:** none occurs before Explore completes its gated path; Step 9’s
  RED-before-plan prerequisite is its enforcement twin (no plan without
  genuine RED, UX-9.1).
- **Observable:** `[FS+DB]` zero production-file writes attributable to
  explore/diagnose/create_issue/create_tests/planning phases.
  **Carried by:** UX-9.1 (gate), E-1 (ordering). (SVG states the twin relation;
  no other WG-02 clause appears.)

#### WG-03 — Recorded GitHub issue before code; commit format [UX Steps 6, 7]
- **Given:** work proceeds past create_issue.
- **When:** commits/records are inspected.
- **Then:** the change references a recorded GitHub issue with commit subject
  `fix: description (#N)`; transitions enforce issue-before-code (UX-7.2 hold
  line when unmet).
- **Observable:** `[DB+FS]` issue record (UX-6.5) + `.issues` artifact precede
  any code-phase record; commit subject matches `fix: … (#N)`.
  **Carried by:** UX-6.1–6.5, UX-7.1/7.2, M-PL11.1–11.8.

#### WG-04 — Behavioral RED before production code; genuine failures only [UX Steps 8, 9]
- **Given:** create_tests executes tests.
- **When:** RED is claimed/checked.
- **Then:** RED precedes any production code; only genuine assertion failures
  count — runner/import/syntax failures do not (UX-8.3); plan may only be
  submitted after RED (UX Step 9 citation).
- **Observable:** `[DB]` `red`/`red_evidence` records only for assertion REDs,
  timestamped/ordered before implement records. **Carried by:** UX-8.3, UX-8.4,
  UX-9.1.

#### WG-05 — Explicit operator approval; refusal/missing input never authorizes [UX Steps 2, 9, 10]
- **Given:** an approval gate (SDLC Y/N at Step 2; plan approval at Step 10).
- **When:** input is refusal, non-`yes/y`, or capability-missing.
- **Then:** work is never authorized: no governed start (UX-2.6), plan held
  with `Plan not approved…` and no implement transition until hash-matched
  approval (UX-10.3/10.4); missing ask capability throws (UX-10.3).
- **Observable:** `[DB]` absence of downstream records in refused/missing
  cases. **Carried by:** UX-2.6, UX-10.3, UX-10.4.

#### WG-11 — Structured records inspectable (verdicts & issue outcome) [UX Steps 5, 6]
- **Given:** verdicts (Step 5) and issue outcome (Step 6) exist.
- **When:** records are inspected (invisibly — never narrated, E-3).
- **Then:** verdicts are recorded invisibly (AC-12 twin); issue outcome is a
  STRUCTURED record (number, repo, verified, artifactPath/Hash)
  `[controller.mjs:470]`.
- **Observable:** `[DB]` typed fields queryable post-run. **Carried by:** AC-12
  (above), UX-6.5, M-PL9.4.

#### WG-13 — Floor = scoped containment only [Mechanics PL8 footer map]
- **Given:** PL8 floor evaluation.
- **When:** the floor decides.
- **Then:** the floor is scoped containment only — PASS iff verbatim
  containment in RAW or source path **plus** the substance floor (≥40 chars +
  ≥1 grounded non-source-only reference) (M-PL8.1); it does not substitute for
  the judge (both gates decide, M-PL8.2/8.5) and unrelated text is not a pass
  (UX-4 WG-01 citation twin).
- **Observable:** `[DB]` floor verdict basis = containment+substance fields only.
  **Carried by:** M-PL8.1, M-PL8.5, E-4.

---

## 7. CFG clauses — CFG-01 … CFG-07 (config/dispatch contracts)

#### CFG-01 — Worker load contract (Step 0) [Mechanics Step 0, 5b]
- **Given:** the worker loads.
- **When:** router/preload/tokenizer setup runs.
- **Then:** explicit `Router(max_loaded=2, default="multilingual", device=None,
  preload=False)`; `preload(["english","multilingual"])` all-or-loud; tokenizer
  reachable or load fails; 5b counts with ONLY the multilingual tokenizer.
- **Observable:** `[WIRE]` load args + both checkpoints + multilingual-tokenizer
  counts (M-5b.2). **Carried by:** M-0.5, M-0.6, M-0.9.

#### CFG-02 — Token tiers: ≤8192 `predict` / >8192 `predict_long` (Step 5b)
- **Given:** token count (multilingual tokenizer, M-5b.2).
- **When:** tier dispatch runs.
- **Then:** ≤8192 → `predict(…, model="multilingual", max_len=8192)`,
  `usage.windows==1`; >8192 → `predict_long(…, model="multilingual",
  window=None, stride=None, aggregate="auto", batch_size=None)` with
  `max_len`/`head_max_len` never sent.
- **Observable:** `[WIRE]` exact call shapes per tier. **Carried by:** M-5b.5,
  M-5b.8, M-5b.9.

#### CFG-03 — Dispatch recording + no silent key-dropping (Step 5b)
- **Given:** dispatch on either tier.
- **When:** sending/recording/error paths run.
- **Then:** `routing.checkpoint=="multilingual"` recorded with `max_len` sent
  (single tier); bare hint doesn’t pin tier (explicit `max_len` does);
  TypeError drift degrades loudly with **no** bare-call retry and never drops
  `model`/`max_len`.
- **Observable:** `[DB]` routing/max_len fields; `[WIRE]` single attempt on
  drift. **Carried by:** M-5b.3, M-5b.4, M-5b.7.

#### CFG-04 — Every question carries its criteria (Step 5a)
- **Given:** judge questions are dispatched.
- **When:** payloads serialize.
- **Then:** every question carries `criteria{true,false}` + distinct neutral
  labels (M-5a.5, verbatim “noul” preserved); k=7 widest; `head_max_len` and
  `min_confidence` omitted (M-5a.6/5a.7 supply the omitted-key half).
- **Observable:** `[WIRE]` criteria+labels on every question; omitted keys
  absent. **Carried by:** M-5a.5, M-5a.6, M-5a.7.

#### CFG-05 — Deadline scaling on `predict_long` (Step 5b)
- **Given:** `predict_long` tier with N windows / T tokens.
- **When:** deadlines are set.
- **Then:** deadline `3000ms × N`, `N ≈ ceil((T−1024)/512)+1` — never flat
  3000ms; single-window tier stays flat 3000ms service-start, queue excluded
  (M-5b.6 twin).
- **Observable:** `[WIRE]` timeout = 3000×N on long tier. **Carried by:**
  M-5b.11 (+M-PL7.7 reuse), M-5b.6.

#### CFG-06 — Degraded ≠ positive, everywhere (Steps 2–3, PL6, out-of-flow)
- **Given:** any non-judge-decision Laya call (retrieval M-2.5–2.8, ingest
  M-3.4–3.6, PL6 recall M-PL6.1) or out-of-flow call (E-5).
- **When:** a call degrades/times out.
- **Then:** retrieval continues on bounds; typing doesn’t block persistence;
  relations write no edge; bashguard falls through; orchestrate bypass =
  insufficient. Degraded is never a positive verdict (and Step-2/PL6 retrieval
  is never a judge verdict at all).
- **Observable:** `[WIRE+DB]` degraded markers with the per-caller fallbacks
  above; zero positive values derived from degraded calls. **Carried by:**
  M-2.5–2.8, M-3.4–3.6, M-PL6.1, E-5.

#### CFG-07 — Version pin + load-health evidence (Step 0)
- **Given:** provisioning/load.
- **When:** marker + health are produced/checked.
- **Then:** `laya==0.4.11` pinned, marker records laya+torch versions; load
  returns `loaded[]`+`revisions{}`+per-checkpoint device; `ensureLayaReady`
  requires `loaded ⊇ {english,multilingual}` + revisions + device — bare
  `{"loaded":true}` fails; only 0.4.11 core predict/predict_long, no vega.
- **Observable:** `[FS]` marker versions; `[WIRE]` health shape + acceptance/
  rejection per M-0.8. **Carried by:** M-0.4, M-0.7, M-0.8, M-0.10.

---

## 8. Source ambiguities & tensions (recorded, NOT resolved — downstream must rule)

1. **AC-13 fitting vs M-5a.4 unclipped.** Header AMEND-1/AC-13 says “fit BEFORE
   dispatch; evict oldest tail whole (pairs atomic); oversize head+tail w/
   notice; system+task pinned.” Step 5a.4 says judge state is “dispatched
   UNCLIPPED — fitting/truncation happens nowhere on this path.” Both are
   recorded verbatim (AC-13 row, M-5a.4). No reconciliation invented here.
2. **`PL5c` alias.** The Mechanics footer AC-map (E-4) writes “PL5c-PL6” for
   AC-06’s handoff. No `PL5c` step is defined anywhere in either SVG; the only
   5c step is Step 5c (M-5c). Treated as a reference to 5c, flagged — not
   decomposed as a distinct step.
3. **“noul” (M-5a.5).** SVG text reads verbatim “every noul question:
   criteria{true,false} + distinct neutral labels (AC-14)”. The word “noul” is
   preserved; its expansion is **not** guessed in this atom.
4. **`judgeGrounding` threshold line break (M-PL8.2).** SVG: “supported ≥
   THETA_SUFF(0.6) AND unsupported_claim,” then next line “contradicts <
   THETA_CONT(0.45)”. Whether `unsupported_claim` shares the `<0.45` bound is
   not unambiguous in the SVG text; downstream must confirm in
   `judgeGrounding`/`jev_read.mjs:11-12` code before asserting it.
5. **AC-15 “model-only feedback” (M-5c.4).** Header + 5c say continuation
   feedback is model-only; UX-4.4/5.3 + E-3 say the operator sees nothing on
   this path. Recorded as: feedback exists in the model loop, with zero
   operator terminal output. Downstream tests assert the terminal absence.
6. **Prerequisite line-number drift.** Mechanics cites
   `phasePrerequisite(create_tests)` at `controller.mjs:922-926` (M-PL11.5);
   UX cites the same gate at `:927-931` (UX-6.4). Both transcribed as printed;
   downstream must verify against current code.
7. **Deleted-file citations.** UX AC/WG line citations (`:36`–`:62`) reference
   the deleted `.issues/0066-new-cli-v2.md`. Per Prompt 1 that file was not
   read; AC/WG rows above rely solely on the UX SVG’s own printed paraphrases
   plus the Mechanics SVG where it defines the operative behavior.

---

## 9. Validation (Prompt 1 stopping condition)

Checked by re-counting the written file (headings + ID presence), not by
re-interpreting the SVGs:

- [x] `.issues/66/requirements.md` exists (this file; 183 `####` headings:
      98 `M-…` + 51 `UX-…` + 5 `E-…` + 4 `F-…` + 11 `AC-…` + 7 `WG-…` + 7 `CFG-…`;
      every `####` block contains Given, When/Then, and Observable).
- [x] Every clause in both SVGs is covered above with Given/When/Then +
      exact observable (terminal text / DB record / FS artifact / wire payload):
      Mechanics Steps `0, 1–5c` (§1), `PL6–PL11` (§2), edges E-1…E-5 (§2 footer),
      UX Steps `1–10` (§3), UX footer F-1…F-4 (§3.11).
- [x] AC-01, 02, 03, 05, 06, 07, 08, 12, 13, 14, 15 (§5), WG-01, 02, 03, 04, 05, 11, 13
      (§6), CFG-01…CFG-07 (§7) each have a decomposed heading + cross-map.
- [x] Absent IDs AC-04, 09, 10, 11, 16 and WG-06…10, 12 listed as excluded (§4) —
      11 IDs, no clauses invented for them.
- [x] No production code touched in this atom; no test files created/modified;
      no tests or Laya probes run; nothing written to repo root or `/tmp/`.
      (Pre-existing working-tree changes from earlier atoms are untouched and
      are not attributed to this prompt.)
