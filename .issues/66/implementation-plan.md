# Issue #66 — Production Implementation Plan (Prompt 13, Phase 5)

- **Status:** PLAN only. No production code modified, no test file modified, no
  `node --test` or safety checker run in this step (AGENTS.md §1.3 plan-then-confirm;
  §2 Step 5). Implementation begins only after explicit human approval of this plan.
- **Baseline:** `.issues/66/results.md` (Prompt 12): 184 tests · PASS 142 · FAIL 42 ·
  Genuine Production RED 42 · Remaining Harness Defect 0. Every edit below is
  classified `UPDATED` (AGENTS.md §2 Step 5 functional-change categories);
  no function is created where an existing owner exists (AGENTS.md §1.4).
- **Commit format on completion:** `fix: <description> (#66)` (AGENTS.md §1.1).
- **Working-tree preservation:** the repo carries a pre-existing 18-file production
  `M` batch + untracked `lib/repoMap.mjs` (predating Prompts 12–13). All line
  numbers below are the CURRENT working-tree lines inspected in Prompt 13.
  Each batch must apply its minimal delta on top of that tree — never revert or
  overwrite the pre-existing batch hunks in the same files
  (`lib/laya.mjs`, `lib/laya_sidecar.mjs`, `lib/scripts/laya_worker.py`,
  `v2/lib/controller.mjs`, `bin/nehanda-ui.mjs` are all in that batch).
- **RTFM grounding (AGENTS.md §1.9):** laya 0.4.11 is installed locally
  (`pip show laya` → 0.4.11). Signatures verified against the installed package
  source: `Router.__init__(device=None, …, max_loaded=2, …, default="multilingual",
  …, preload=False, …)` (`router.py:680-701`); `Router.preload(names)` (`router.py:1066`)
  raises `max_loaded` to fit requested+resident and loads each name, propagating
  failure; `Router.predict_long(state, questions, model=None, task=None, lang=None,
  lang_guess=None, window=None, stride=None, aggregate="auto", batch_size=None, …)`
  (`router.py:1431-1438`) defaults exactly `window=None, stride=None,
  aggregate="auto", batch_size=None` and accepts NO `max_len`/`head_max_len`
  (`router.py:1452-1453`). The normative citations below are nonetheless the
  requirements clauses (`requirements.md`) + canonical doc (`docs/sdlc-architecture.md`)
  per the corrected hierarchy (AGENTS.md → canonical docs → SVG requirements;
  current code is the subject, never the authority).

## Batch dependency order (why A → B → C → D)

- **A first:** worker/sidecar primitives (Router contract, tokenizer-only
  counting, tier kwargs, scaled deadline, health) are the transport every
  later batch's judge/typing calls ride on. B's packing fixes are meaningless
  if the worker still bare-retries or word-counts; C/D drives would re-degrade.
- **B second:** packing/wording/persistence inside explore→diagnose
  (`_packJudgeState`, `buildDiagnoseMessages`, `_repairEvidenceLines`, typing
  degraded handling) — all judge-input correctness that C (workflow edges)
  and D (UI rendering of diagnose output) presuppose.
- **C third:** workflow machine edge, write-guard error surface, issue
  creation semantics — phase lifecycle that D's gate/spinner/output cells drive
  through. Batch C must land before D because UX-4.3's dual-gate guard lives
  in `setPhase`/`phasePrerequisite` (C-owned) while D owns only its UI cells.
- **D last:** bin bridge (gate prompt, decline answer, spinner dedup, cancel
  suppression) and RunTests output rendering — the operator-visible layer,
  validated over the already-correct A/B/C behaviour.
- **Cross-batch composites (single root, multiple requirement rows):**
  CFG-01 = M-0.5+M-0.6+M-0.9 · CFG-02 = M-5b.8 · CFG-03 = M-5b.4+M-5b.7 ·
  CFG-05 = M-5b.11 (+ M-PL7.7 RED half) · CFG-07 = M-0.4+M-0.7+M-0.8 ·
  UX-2.7 via UX-2.1 · UX-8.5/AC-01/AC-02 via UX-8.2/UX-8.6 · M-PL7.7 RED half
  via CFG-05 deadline. Fixing the root flips every row in its tuple; the
  per-batch commands below run the whole owning test file, which proves it.

## Coverage check (42/42)

- Batch A — 20: M-0.4, M-0.5, M-0.6, M-0.7, M-0.8, M-0.9, M-0.10, M-5b.2,
  M-5b.4, M-5b.7, M-5b.8, M-5b.10, M-5b.11, CFG-01, CFG-02, CFG-03, CFG-05,
  CFG-07, M-3.4, M-3.5.
- Batch B — 5: M-5a.2, M-PL6.4, M-PL6.6, M-PL8.3 (+ UX-5.4 wording twin,
  implemented in B, verified in D's file run).
- Batch C — 5: E-2, WG-02, UX-4.3, UX-6.2, UX-6.3c.
- Batch D — 12: UX-2.1, UX-2.6, UX-2.7, UX-3.3, UX-3.4, UX-3.5, UX-8.2, UX-8.5,
  UX-8.6, AC-01, AC-02 (+ UX-5.4 verification row).
- Total distinct genuine RED rows accounted: 20 + 5 + 5 + 12 = **42/42**.
  (`UX-5.4` is the 42nd row's twin of M-PL6.6 — counted once in B's 5,
  verified under D.) AC-15 is NOT a RED row (Prompt 12: unexpected GREEN —
  see §5 note); it carries a no-regression obligation only.

---

## Batch A — Laya Worker & Sidecar Provisioning / Tiering

**Requirements:** M-0.4, M-0.5, M-0.6, M-0.7, M-0.8, M-0.9, M-0.10, M-5b.2,
M-5b.4, M-5b.7, M-5b.8, M-5b.10, M-5b.11, CFG-01, CFG-02, CFG-03, CFG-05,
CFG-07, M-3.4, M-3.5 (20 rows).
**Test file:** `tests/unit/issue66-worker-laya_behavioral.mjs` (18 of the 20;
M-3.4/M-3.5 live in `issue66-explore-diagnose_behavioral.mjs`).

### A1. Provisioning marker records versions — M-0.4, CFG-07 (FS half)

- Test: `Given NEHANDA_HOME is a temp dir When ensure-laya-env.sh provisioning completes Then the marker records laya==0.4.11 and the torch version` (worker:432).
- `UPDATED` `lib/scripts/ensure-laya-env.sh`: the hard-verify heredoc (:35-45)
  already prints `laya=<__version__> torch=<torch.__version__>` to stderr (:39);
  the marker write (:55) writes only `date -u`. Minimal change: capture the
  verify output (or re-query `python -c` for both versions) and write
  `laya==<v> torch==<v> <timestamp>` to `$MARKER`, keeping the `pip install
  'laya==0.4.11'` pin (:31) untouched. No other script behaviour changes.

### A2. Explicit Router construction + all-or-loud preload + no legacy fallback — M-0.5, M-0.6, M-0.10, CFG-01

- Tests: `Given the stub laya Router records construction When the worker loads Then Router is constructed with max_loaded=2 default=multilingual device=None preload=False` (worker:450);
  `Given the stub Router preload fails for one checkpoint When load runs Then the whole load fails loudly with no swallowed pass` (worker:472);
  `Given stub Router/agent record every call When predict and predict_long dispatch Then only predict/predict_long (0.4.11 core) are called and no vega helper appears` (worker:605, legacy half);
  `Given the worker loads When router preload and tokenizer setup run Then explicit Router args all-or-loud preload and multilingual-tokenizer counting hold` (CFG-01, worker:950).
- `UPDATED` `lib/scripts/laya_worker.py` `_ensure_loaded` (:41-98):
  1. Replace both bare `Router()` constructions (:50, :73) with
     `_router = Router(max_loaded=2, default="multilingual", device=None, preload=False)`
     (kwargs verified against installed 0.4.11 `router.py:680-701`).
  2. Replace the preload try/except swallow block (:55-65) and the
     `TypeError` fallback (:69-95) with a single strict path:
     `_router.preload(["english", "multilingual"])` with NO per-checkpoint
     `except/pass` and NO `Router()` retry — any exception propagates to the
     existing outer handler (:96-98) which already sets `_load_error` and
     raises `RuntimeError("laya load failed: …")`. The test asserts the error
     names the failed checkpoint (`multilingual`), so the raised message must
     carry the checkpoint name — wrap as `RuntimeError(f"laya preload failed for {_name}: {e}")`
     per checkpoint if `preload()`'s own message does not name it (installed
     `preload` loads sequentially and propagates the failing `load()` error;
     naming is satisfied either way, but the explicit wrap guarantees it).
  3. DELETE the legacy fallback (:82-95 `laya.load("convaiinnovations/laya")`
     at :85 and the `_agent.predict` warm call :86-89) and the `_agent` predict
     fallthroughs in `predict` (:179) / `predict_long` (:188) / `predict_batch`
     (:198-200): with `_router is None` after a failed strict load, requests
     must fail loudly (`_ensure_loaded` already raised), never tier silently.
     Keep `_ensure_loaded`'s `_loaded`/`_load_error` latching (:43-46) byte-identical.
- Note: `ensure-laya-env.sh:51` bare `Router()` smoke is provisioning-side
  constructibility only; update it to the same explicit kwargs for consistency
  (not test-asserted; zero-risk).

### A3. Health payload + readiness strictness — M-0.7, M-0.8, CFG-07 (health half)

- Tests: `Given preload succeeded When load returns Then the health payload carries loaded list revisions map and per-checkpoint device` (worker:491);
  `Given a bare {"loaded":true} health payload When ensureLayaReady() checks readiness Then readiness fails and full health passes` (worker:518).
- `UPDATED` `lib/scripts/laya_worker.py` `handle` load branch (:241-243):
  return `{"loaded": ["english", "multilingual"], "revisions": {...},
  "device": {...}}` instead of `{"loaded": True}`. Source the values from the
  constructed router surface that 0.4.11 exposes — `router.models` keys /
  resident `router._agents` keys for the loaded list, per-model revision
  (`router.models[name]` pin or `None`-filled map entries for both names —
  the test asserts only that both keys exist), and `router.device` per
  checkpoint (`{"english": router.device, "multilingual": router.device}`;
  `device=None` is the configured value the gate requires present, M-0.5).
  Ping's `{"pong": True, "loaded": _loaded}` (:240) is untouched (not asserted).
- `UPDATED` `lib/laya_sidecar.mjs` `ensureLayaReady` (:151): replace
  `!warm.result?.loaded` acceptance with full-health validation —
  `Array.isArray(loaded) && loaded includes "english" and "multilingual"
  && revisions is an object containing both && (device||devices) object
  containing both` — else throw the existing warm-up-failed error (:152-155).
  A bare `{"loaded": true}` (boolean) fails the `Array.isArray` check by
  construction; no other readiness behaviour changes.

### A4. Tokenizer-only counting — M-0.9, M-5b.2, CFG-01 (counting half)

- Tests: `Given the stub agent has no tokenizer When token counting runs Then load/count fails with no word-count fallback value ever used` (worker:565);
  `Given a state whose word count and tokenizer count straddle 8192 When tiering runs Then tier follows the multilingual tokenizer count only` (M-5b.2, worker:674).
- `UPDATED` `lib/scripts/laya_worker.py` `_state_token_count` (:118-137):
  DELETE the word-count fallback `return len(str(state).split())` (:137) and
  every swallow around it (:135-136). When the multilingual agent/tokenizer/
  encode is unreachable, raise `RuntimeError` naming the tokenizer — `handle`'s
  dispatcher (:282) already converts it to `{ok:false}`. The tokenizer-present
  path (`agent.tok.encode(str(state))`, :125-134) is byte-identical.
  `_multilingual_agent` (:101-115) is unchanged (it returns `None`; the raise
  lives in the counting owner, per AGENTS.md §1.4 no-duplicate-functions).

### A5. No bare-call retry — M-5b.4, CFG-03 (retry half)

- Test: `Given stub Router.predict raises TypeError on kwargs When dispatch runs Then exactly one attempt is made degrading loudly with model/max_len never dropped` (worker:743).
- `UPDATED` `lib/scripts/laya_worker.py` `_router_predict` (:140-154): DELETE
  the `except TypeError:` bare retry (:150-154). A `TypeError` propagates to
  `handle` (:282) → `ok:false` with the SDK's message; exactly one wire
  attempt, kwargs never dropped. Same removal in `_ensure_loaded` is A2.3.
  `_router_predict_long` (:157-162) has no retry — unchanged here.

### A6. Explicit predict_long defaults — M-5b.8, CFG-02

- Tests: `Given token count >8192 When dispatch runs Then predict_long is called with model=multilingual window=None stride=None aggregate=auto batch_size=None` (worker:841);
  `Given token counts on both sides of 8192 When tier dispatch runs Then <=8192 uses predict max_len=8192 windows==1 and >8192 uses predict_long explicit defaults` (CFG-02, worker:998).
- `UPDATED` `lib/scripts/laya_worker.py` `_router_predict_long` (:157-162):
  always send the full explicit shape
  `_router.predict_long(state, questions, model=<model or "multilingual">,
  window=None, stride=None, aggregate="auto", batch_size=None)` — defaults
  verified against installed 0.4.11 (`router.py:1434-1435`). `max_len`/
  `head_max_len` remain NEVER sent (M-5b.9 GREEN must stay green).

### A7. Recorded max_len + per-answer windows — M-5b.7, M-5b.10, CFG-03 (record half)

- Tests: `Given a single-tier dispatch completed When the verdict is recorded Then routing.checkpoint==multilingual with the max_len actually sent` (worker:817);
  `Given predict_long completed When results record Then usage.windows per-answer window ranges and state_tokens_dropped are all kept` (worker:885);
  `Given dispatch on either tier When sending recording and TypeError paths run Then checkpoint+max_len record and no bare retry ever drops model/max_len` (CFG-03, worker:1036).
- `UPDATED` `v2/lib/controller.mjs` `_judgeSufficiency` record (:263) and
  `_judgeGrounding` record (:285): add `max_len` (the value actually sent on
  this route — the worker's single-window tier sends `max_len=8192`, so the
  record carries `8192` on the single tier and `null` on the long tier,
  mirroring how `checkpoint` already rides from `routing`) and per-answer
  windows: capture each answer's `window{index,token_start,token_end}` into
  the record (`answers`/`perAnswerWindows` — the test accepts either field
  name; use `answers` keyed by question with `{window}` values, matching the
  wire shape) for every answer that carries one.
- Supporting surface: `assessEvidence`/`judgeGrounding` (`lib/laya.mjs:466-533`)
  already return `usage`/`routing` and pass answers through
  `normalizeAnswers` (:306-310) untouched — verify no production change is
  needed there beyond confirming `q.answers` retains per-answer `window`
  (it does: answers are returned verbatim). The worker `_to_dict` (:203-232)
  already deep-copies nested dicts, so `window` objects survive the wire.
  If implementation finds `window` stripped anywhere on that path, the fix
  lands in that same existing function (no new owner).

### A8. Scaled long-tier deadline 3000 × windows — M-5b.11, CFG-05, M-PL7.7 (RED half)

- Tests: `Given the predict_long tier with N windows When the deadline computes Then timeout equals 3000ms x N never flat 3000ms` (worker:919 — 0.9k-token
  stub state, N≈17, 3400ms stub service must be admitted under a 3000ms caller
  timeout);
  `Given predict_long with N windows/T tokens When deadlines set Then deadline is 3000ms x N (N≈ceil((T-1024)/512)+1) while single-window stays flat 3000ms service` (CFG-05, worker:1107);
  `Given PL8 dispatch runs When counting tiering deadline apply Then exactly M-5b rules apply` (M-PL7.7, explore:1637 — 3400ms predict_long service cut today).
- Design constraint (verified in Prompt 13 inspection): the window count N is
  known only worker-side after tokenizer counting; the JS sidecar cannot know
  N before dispatch. The test pins the OBSERVABLE contract only: a long-tier
  request carrying caller `timeoutMs=3000` is admitted for `3000 × N`, while
  single-window stays flat 3000 (M-5b.6 GREEN: service-start, queue excluded).
- `UPDATED` `lib/laya_sidecar.mjs` `pumpQueue` (:166-192) + `layaRequest`
  (:194-204): compute the effective service budget at dispatch —
  when `method === 'predict'`/`'predict_long'`, estimate windows from the
  state the way the requirement defines it (`N ≈ ceil((tokens−1024)/512)+1`
  per requirements M-5b.11/CFG-05) and set `budget = timeoutMs × max(1, N)`;
  single-window states keep `budget = timeoutMs` exactly. Token estimation
  JS-side must be an over-estimate-safe heuristic ONLY for the deadline (never
  for tiering — tiering stays worker-side tokenizer-only, A4): the stub
  tokenizer counts 1 token/char, and the test's 9000-token state is a
  10,000-char string, so any chars-based estimate ≥9000 tokens yields
  N≥17 → ≥51,000ms ≥ 3400ms service. Use chars as the conservative
  JS-side token proxy for deadline purposes only, documented as such in code;
  the worker remains the sole tiering authority. Timer start stays at
  service-entry (:183) — queue wait excluded on both tiers (M-5b.6).
- `UPDATED` `lib/laya.mjs` `queryLaya` (:253-287): no signature change;
  confirm the scaled budget flows through `layaRequest('predict', …, timeoutMs)`
  (:287) unchanged — the scaling owner is the sidecar (single owner, §1.4).
  M-PL7.7 flips via this same root (its explore-file run is in Batch B's
  command as a cross-check).

### A9. Typing tiering — M-3.4 (explore file; implemented in A, verified in B)

- Test: `Given ingest typing runs When dispatched Then payload is truncateForLaya(content) <=1200 single-window with 3000ms deadline` (explore:714; failing assertion: `>8192-token typing content tiers to predict_long`).
- **Satisfiability analysis (evidence for the approver):** the test's long
  source is `IDENT + 'paddingword '.repeat(400)` ≈ 4,800 chars, and the stub
  tokenizer (`issue66-harness.mjs:442-452`) encodes 1 token/char by default →
  ~4,800 tokens ≤ 8192 even UNtruncated; the ≤1200-char truncate assertion in
  the same test (`call.state.length <= 1200` for every typing call) forbids
  dispatching the whole source. As written, no production change can satisfy
  BOTH halves of this one test simultaneously. Options for approval:
  1. **Recommended:** dispatch typing on the WHOLE content (drop
     `truncateForLaya` at `jev_write.mjs:130`) and amend the ≤1200 assertion
     half via the normal issue-#66 test-correction route — the tiering half
     is the normative criterion (requirements M-3.4: typing call exists;
     CFG-06/AC-14 tiering governs dispatch; test-plan §4 M-3.4 row already
     marks the tiering half RED-expected). Whole-content typing of a
     ~4,800-token source still single-windows (≤8192) under the default stub
     tokenizer, so even then `predict_long` would not fire… unless the test
     fixture's tokenizer is scripted — it is not.
  2. Keep truncate; accept M-3.4's tiering half as an open spec/test defect
     (hierarchy: SVG-derived criterion vs test-plan's own SPLIT marking) and
     record it as such — do NOT contort production code to chase an
     unsatisfiable assertion.
  3. Dispatch typing twice (truncated + whole) — rejected: duplicate calls,
     violates minimal-change (§2 Step 6) and M-3.4's single-call shape.
- **Plan position:** STOP-and-ask at Batch A review; default recommendation
  is option 1 only if the operator amends the test's ≤1200 half AND enlarges
  the fixture past 8192 stub tokens (test edit, separate approval) — otherwise
  option 2 (documented open defect, production unchanged on this row).
  `UPDATED` candidate (option 1): `lib/jev_write.mjs:130`
  `typeMemoryObservation(content, layaOpts)` (remove `truncateForLaya(...)`);
  `lib/laya.mjs` `typeMemoryObservation` (:431-440) unchanged (already routes
  through `queryLaya` tiering worker-side). Batch A does not count M-3.4 as
  GREEN-flippable without that test amendment.

### A10. Degraded typing stores no heuristic score — M-3.5 (explore file)

- Test: `Given typing is degraded When persistence runs Then persistence still completes and the observation is not lost` (explore:753; failing assertion: `degraded typing stores no heuristic type score (today: heuristic episodic 0.6 persisted)`).
- `UPDATED` `lib/laya.mjs` `typeMemoryObservation` (:431-440): when
  `q.degraded`, return `t_episodic/t_semantic/t_procedural/t_preference = null`
  (persistence still completes — `jev_write.mjs:143-146` writes the nulls;
  the memories row exists with NULL type scores, satisfying both the
  persistence half and the no-heuristic-score half). Judge paths
  (`assessEvidence:470-474`, `judgeGrounding:520-522`) already null on
  degraded — this mirrors that existing convention, no new behaviour invented.
  `heuristicAnswers` (:350-392) itself is NOT changed (other degraded
  fallbacks — retrieval bounds, intent classification — legitimately consume
  it); only the typing persistence surface stops storing its numbers.

### Batch A validation (after approval; no test edits)

- `node --test tests/unit/issue66-worker-laya_behavioral.mjs` → expect 27/27
  pass (18 RED rows flip; 9 current passes stay green, incl. M-5b.6
  service-start and M-5b.9 never-send-max_len).
- `node --test tests/unit/issue66-explore-diagnose_behavioral.mjs` → M-3.5
  flips (73→74 pass expected at this stage; M-3.4 per A9 disposition).
- Safety (AGENTS.md §1.5/§2 Step 8): `node lib/scripts/js-safety-checker.cjs .` ·
  `bash lib/scripts/shell-safety-checker.sh .` · `python3 lib/scripts/python-safety-checker.py .`

---

## Batch B — Explore & Diagnose Packing / Wording / Persistence

**Requirements:** M-5a.2, M-PL6.4, M-PL6.6, M-PL8.3 (4 rows) + UX-5.4 wording
twin (verified in Batch D's file) + M-PL7.7 cross-check (flips via A8).
**Test file:** `tests/unit/issue66-explore-diagnose_behavioral.mjs`.

### B1. Envelope stripping in judge packing — M-5a.2

- Test: `Given observations pack When lines format Then each is "- [kind] relpath (range): <cleaned whole>" with envelopes stripped and paths relativised` (explore:979; failing assertion `[WIRE] envelope wrapper stripped`).
- Root (Prompt 12 probe-verified): `cleanBasis` (`controller.mjs:129-141`)
  strips line-number prefixes and relativises paths but a JSON envelope body
  (`{"wrapped":true,"content":"…"}` or a tool-result envelope) survives whole.
- `UPDATED` `v2/lib/controller.mjs` `_packJudgeState` (:103-173), inside
  `cleanBasis` before the per-line loop: if the raw content (trimmed) parses
  as a JSON object carrying a string `content` field (the tool-result
  envelope shape `observe()` ingests at :1114 via
  `observation.result.content || JSON.stringify(observation.result)`), unwrap
  to that `content` string first; recursively unwrap one level if the inner
  value is itself such an envelope. Non-JSON content is untouched (plain file
  bodies, including JSON source files the operator asked to read, must NOT be
  unwrapped — guard: only unwrap when the object has BOTH the envelope keys
  and no other payload keys beyond a small allowlist e.g.
  `{content, is_error, structuredContent}`; a source file that happens to be
  a JSON object with a `content` key but additional keys stays whole).
  Line-prefix stripping, relativisation, dedupe, and the `- [kind] source
  (range): basis` format (:170) are byte-identical.

### B2. Packaged evidence survives resume — M-PL6.4

- Test: `Given assembly completed When packaged evidence stores Then diagnosePackagedEvidence equals byte-for-byte what was dispatched and survives resume` (explore:1355; failing assertion: fresh controller's `diagnosePackagedEvidence` is null — today in-memory only at :828/:842/:855, never persisted/read).
- `UPDATED` `v2/lib/controller.mjs` `buildDiagnoseMessages` (:820-857): each
  of the three assignment sites (:828 full tier, :842 evidence-only tier,
  :855 fitted tier) additionally persists the exact dispatched evidence via
  the existing `this.record(...)` channel (:815-818, typed `v2_` rows) under
  a dedicated type (e.g. `{type:'diagnose_packaged', evidence: <the exact
  value assigned>}`) AND/OR a `state` row keyed by conversation — reuse
  `record` (the established structured-persistence owner) rather than a new
  store path. `UPDATED` constructor (:39-68): after the saved-phase read
  (:64-65), hydrate `this.diagnosePackagedEvidence` from the latest persisted
  row for this conversation when present (else leave `undefined`, today's
  fresh-run behaviour). Byte-for-byte equality is preserved because the
  persisted value is the same object graph assigned at dispatch (JSON
  round-trip through the events table; the test compares `JSON.stringify`
  equality against the dispatched payload).

### B3. Excerpt-notice wording — M-PL6.6 (+ UX-5.4 twin)

- Tests: `Given fitting occurred When the notice emits Then the exact excerpted/full-evidence-saved line is emitted` (M-PL6.6, explore:1406);
  `Given v4 lands When failures occur Then :749/:775-777 narrations absent and only PL6 excerpt notice may appear` (UX-5.4, ui:1677; failing assertion on `'full evidence saved'` substring).
- `UPDATED` `v2/lib/controller.mjs:854`: replace `The full evidence is saved
  and the diagnosis continues with the excerpts.` with `The full evidence
  saved and the diagnosis continues with the excerpts.` — the single-word
  deletion makes the criterion substring `full evidence saved` literally
  present (requirements M-PL6.6). Opening sentence, `excerpted` wording, and
  the sole-output property (M-PL6.5 GREEN) are untouched.

### B4. Unclipped repair lines — M-PL8.3

- Test: `Given floor or judge FAIL with repair unused When the loop continues Then exactly ONE invisible repair quoting RAW verbatim lines issues` (explore:1764; failing assertion: every quoted line verbatim substring of RAW — the 284-char line is clipped by `slice(0,200)`).
- `UPDATED` `v2/lib/controller.mjs` `_repairEvidenceLines` (:294-332): delete
  `.slice(0, 200)` at :327 so each quoted line is the full stripped line
  (`- [<source>] <trimmed>`). The ≤6-line cap (:328), line-prefix stripping
  (:296-306), `Read …lines.` header skip (:318), and relativisation
  (:319-326) are unchanged — the test's RAW-substring assertion is over the
  post-strip line bodies, which remain verbatim substrings of RAW.

### B5. AC-15 — no RED row; no-regression obligation only

- Prompt 12 classification: AC-15 **PASS** (unexpected GREEN). Requirements
  AC-15 (continuation feedback at 5c + pin) decomposes to M-5c.4 (PASS),
  UX-4.4 (PASS), and M-0.4 (Batch A1). The continuation feedback itself
  (`explore` :1213 model-only feedback message; :1201-1215 progress rule;
  `ExploreBlocked` :1165-1169) already conforms — Batch B makes NO change
  for AC-15 and its GREEN status is re-verified by the Batch B file run
  (any regression there fails the batch gate). The Batch A1 marker fix is
  what closes AC-15's carried pin half.

### Batch B validation

- `node --test tests/unit/issue66-explore-diagnose_behavioral.mjs` → expect
  M-5a.2, M-PL6.4, M-PL6.6, M-PL8.3 flip; M-PL7.7 flips via A8 (cross-check);
  M-3.4 per A9 disposition. No test edits.
- Safety triplet as Batch A.

---

## Batch C — Workflow Edges, Write Guards & Issue Creation

**Requirements:** E-2, WG-02, UX-4.3, UX-6.2, UX-6.3c (5 rows).
**Test files:** `issue66-workflow-gates_behavioral.mjs` (E-2, WG-02),
`issue66-ui_behavioral.mjs` (UX-4.3, UX-6.2, UX-6.3c).

### C1. `planning -> planning` retry edge — E-2

- Test: `Given named failures When retry transitions occur Then legal pairs are exactly the canonical retry edges and any other backward pair fails` (workflow:829; canonical set incl. `planning->planning` per `docs/sdlc-architecture.md:21` "planning→create_tests/planning").
- `UPDATED` `v2/lib/workflow/machine.mjs` `RETRY_TRANSITIONS` (:21-31): add
  the self-edge — `planning: ['create_tests', 'planning']` (keeping the
  existing `planning -> create_tests` backward edge). `PHASE_TRANSITIONS`
  composition (:38-44) and `canTransition` (:46-48) are unchanged; the test's
  backward-pairs enumeration excludes self-pairs (`idx[to] < idx[from]`), so
  no other table cell moves. `setPhase('planning')` re-entry on plan
  rejection (canonical: "Rejection at a plan/confirmation prompt remains in
  that phase", sdlc-architecture.md:21) becomes legal through the existing
  guarded path (`controller.mjs:74-87`) with prerequisite re-check — no
  controller change.

### C2. Write-guard denial surface in create_tests — WG-02

- Test: `Given phases before implement When writes would occur Then zero production-file writes attributable to explore..planning and no plan without RED` (workflow:1004; failing cell: `assert.rejects(applyEdit Write prod-module.mjs, /Write denied in create_tests/)` — actual rejection is `Path outside workspace: prod-module.mjs`).
- Root (Prompt 13 inspection + P12 TAP stack): the test harness CWD is the
  repo root while fixtures live in a temp workspace; `applyEdit`
  (`controller.mjs:453`) calls `canWritePath(this.phase, target, …)` with the
  RELATIVE target `'prod-module.mjs'`; `permissions.mjs:33`
  `resolveWithinWorkspace(filePath, workspace)` resolves the relative path
  against `process.cwd()` (`sandbox.mjs:9` `path.resolve(target)`), lands
  outside the temp workspace, and THROWS `Path outside workspace` before the
  phase policy at :34 ever runs. Production callers pass workspace-resolved
  paths (`runWorkPhase` edits :919-920 carry model-supplied paths resolved
  the same way — the throw is arguably correct sandbox behaviour for escapes,
  but the WG-02 criterion is that a production-path write in create_tests is
  DENIED as `Write denied in create_tests` with the workspace unchanged;
  a throw from the resolver surfaces the wrong contract).
- `UPDATED` `v2/lib/execution/permissions.mjs` `canWritePath` (:28-44):
  resolve the target against the WORKSPACE (not CWD) before the containment
  check — `resolveWithinWorkspace(path.isAbsolute(filePath) ? filePath :
  path.join(workspace, filePath), workspace)` — so a workspace-relative
  production path resolves inside the workspace and falls through to the
  phase policy (`create_tests` → `isTestPath` false → `false` →
  `applyEdit:454` throws `Write denied in create_tests: prod-module.mjs`,
  matching the asserted regex). Absolute targets and symlink escapes behave
  exactly as today (resolver still throws on true escapes). `applyEdit`
  (:448-471), `isTestPath` (:15-26), and the v1 `lib/tools.mjs` guard
  (`toolWrite:380`) are unchanged — single owner, minimal delta.
- Reviewer note: this also hardens the model-supplied relative-path case in
  `runWorkPhase` (a model emitting `Write path=src/x.mjs` in create_tests
  now gets the phase denial instead of a resolver throw). If the approver
  prefers CWD-relative semantics preserved for absolute-escape signalling,
  the alternative is try/catch in `applyEdit` mapping the resolver throw to
  the `Write denied` error — flagged as the fallback option; the
  `canWritePath` resolution fix is recommended (one owner).

### C3. Dual-gate-before-flip in setPhase — UX-4.3

- Test: `Given diagnose flip evaluates When prerequisite checks Then explore_complete+successful>0 plus dual gate required` (ui:1447; failing cell: bare `setPhase('diagnose')` after records-only satisfaction must refuse while the judge gate FAILS — today `phasePrerequisite` checks only `successful>0` at :1294-1298).
- `UPDATED` `v2/lib/controller.mjs` `phasePrerequisite` diagnose branch
  (:1294-1298): after the existing `explore_complete`/`successful>0`
  predicate, additionally require the latest `sufficiency` verdict record to
  be a PASSING dual gate — `ok === true && gateOk === true` (the record
  shape written at :263) — else return an unmet string naming the dual gate
  (e.g. `'dual-gate exploration sufficiency (floor + System-1)'`). `setPhase`
  (:74-87) already throws `Phase prerequisite not met (diagnose): …` before
  any DB write, so ordering (prereq → DB → announce, UX-4.1 GREEN) is
  preserved. The in-loop flip at `explore:1196-1199` already requires both
  gates before calling `setPhase`, so it is unaffected; only records-only
  bypass flips (the test cell, any future caller) gain the guard.
  `latestEvent` is the existing reader (:1300 pattern) — no new helper.

### C4. Fallback scope: verification failures never fall back locally — UX-6.2

- Test: `Given publication returned When verification runs Then title+marker reread verified and retry reconciles first with no duplicate` (ui:1766; failing cell: title-mismatch reread must REJECT with zero verified issue records — today the catch-all at `controller.mjs:759-785` swallows `github.mjs:46-48`'s title-mismatch throw into the local fallback).
- `UPDATED` `v2/lib/controller.mjs` `createIssue` catch block (:761-785):
  scope the local fallback to TRANSPORT failures only. Discriminate the
  caught error: if it is a verification-identity failure (the error texts
  `github.mjs:46-48` 'Published issue title mismatch', :49-50 'body does not
  contain the attempt marker', and `getIssue:31-32` 'Issue identity mismatch')
  — RETHROW immediately (no reconcile, no local artifact, zero verified
  records — the run surfaces not-verified, phase held in create_issue).
  Only spawn/transport/unreachable failures (gh missing, unauthenticated,
  runner throw without an issue created) take the existing reconcile-then-
  local path (:769-785 unchanged, incl. its `title mismatch` reconError
  rethrow at :772, which already encodes exactly this distinction).
  Implementation shape: a small predicate on the error message (the same
  string-matching precedent as :772) tested at the top of the catch, before
  `reconcileIssueAttempt` — no new exported helper in `github.mjs` (keep the
  change in the existing owner, §1.4). UX-6.3a local-fallback GREEN cell
  (gh spawn failure → local artifact) is preserved by construction.

### C5. Issue number in announcement — UX-6.3c

- Test: `Given publication succeeds When createIssue returns Then operator sees issue text display via announce` (ui:1907; failing assertion: announcement carries the issue number — today `Issue #undefined`).
- Root: `github.createIssue` returns `{issueNumber, url, verified, title,
  body}` (`github.mjs:52`, no `.number`); `_announceIssue` reads
  `where.number` (`controller.mjs:723`); the success path passes
  `Object.assign({}, published, artifact)` (:790) — `published.issueNumber`
  never lands on `.number`.
- `UPDATED` `v2/lib/controller.mjs` `_announceIssue` (:721-728): read
  `where.number ?? where.issueNumber` for the `Issue #<N>` line. This is the
  single fix point — every caller (:750 existing-issue path passes
  `getIssue`'s `{number,…}`, :777 reconciled, :784 local `{number}`, :790
  published, :811 reconcile) renders correctly through it. Alternatively/additionally
  normalise at :790 (`Object.assign({number: published.issueNumber}, …)`) —
  plan specifies the `_announceIssue` read as primary (covers all five
  callers with one delta); do not also change `github.mjs:52`'s return shape
  (other consumers read `issueNumber`, e.g. :787's outcome record).

### Batch C validation

- `node --test tests/unit/issue66-workflow-gates_behavioral.mjs` → E-2 + WG-02
  flip (15→17 pass expected).
- `node --test tests/unit/issue66-ui_behavioral.mjs` → UX-4.3, UX-6.2, UX-6.3c
  flip; no regressions in UX-6.1/6.3a/6.3b/6.4/6.5/GREEN issue cells.
- Safety triplet as Batch A.

---

## Batch D — UI Bridge, Gate Prompts & Output Rendering

**Requirements:** UX-2.1, UX-2.6, UX-2.7, UX-3.3, UX-3.4, UX-3.5, UX-8.2,
UX-8.5, UX-8.6, AC-01, AC-02 (11 rows) + UX-5.4 verification (implemented B3).
**Test file:** `tests/unit/issue66-ui_behavioral.mjs` (15 current REDs in file;
Batch C flips 3, Batch B3 flips UX-5.4 → Batch D target: remaining 11).

### D1. Cancelled gate input never authorizes — UX-2.6

- Test: `Given refusal or missing/cancelled input When governed work would start Then no work authorized and missing ask throws` (ui:1032; failing cell: `bin:1214 maps "" to Y` — `useSdlcOnCancel === true`).
- `UPDATED` `bin/nehanda-ui.mjs` gate predicate (:1212-1214): a
  null/undefined gate answer (capability missing / cancelled ask) must NOT
  authorize. Today `gateText === ''` conflates null→'' with an explicit
  empty (Enter) answer. Minimal change: treat `gateAnswer == null` as
  decline (`useSdlc = false`) before the text test; explicit `''` (Enter)
  keeps today's Y semantics (UX-2.2 v1 reference: `y`/Enter enters; the
  test's Y cell asserts `''`→true via its local `gateUse` mirror — note the
  mirror at ui:~850 replicates the OLD predicate for the Y half only; the
  production fix is judged by the cancel cell, which drives the production
  predicate shape). Decline path then falls into D2's plain-answer branch
  (no governed records — UX-2.6 DB half already holds).
  `Controller.askOperator` (:600-606, missing ask throws) is GREEN and
  unchanged.

### D2. Decline yields a plain model answer — UX-2.1, UX-2.7 (via UX-2.1)

- Tests: `Given submit When SDLC Y/N asks and operator answers Y Then governed phases begin and on decline no governed records start` (UX-2.1, ui:839; failing cell: `declineReply === ''`);
  `Given a task runs When governed vs research-only compared Then …` (UX-2.7, ui:1057; failing cell via the same empty decline transcript).
- Root: on decline, `bin:1219` prints a notice and falls through to
  `bridge.endAssistant({text: stripThink(fullText)})` (:1228-1229) with
  `fullText === ''` — no model call is ever made on the decline branch
  (the v1 `runUserTurn` at :1223 runs only in the non-v2 branch).
- `UPDATED` `bin/nehanda-ui.mjs` v2Mode submit branch (:1203-1221): on
  decline, produce the plain answer through the existing non-governed owner —
  invoke `runUserTurn(sessionDb, rt, text, io)` (the :1223 v1 call, same
  `io` whose `write` accumulates `fullText` at :1133-1136) instead of only
  printing the notice. `runUserTurn` streams into `fullText` via `io.write`,
  so :1228-1229 renders the actual reply; no governed records are created
  (runUserTurn starts no v2 phase machine — UX-2.7's zero-record half holds).
  The notice line (:1219) may stay or go; keep it (operator feedback) — it
  does not affect the assertions. Guard: only on the explicit-decline/null
  branch from D1; the Y branch (:1215-1217) is untouched.

### D3. Single spinner/card per tool execution — UX-3.3

- Test: `Given explore tools run When loop and wrapped paths both fire Then exactly one spinner/card per tool execution appears` (ui:1170; failing: 2 Read starts per execution).
- Root (verified Prompt 13): explore Reads fire callbacks TWICE — the
  wrapped tool `execute` calls `io.onToolStart/onToolResult` (bin:1173/1178)
  AND `runAgentLoop` calls `options.onToolStart/onToolResult` around the same
  `tool.execute` (loop.mjs:64/73), with controller forwarding both channels to
  the same `io` handlers (`controller:1179-1180`; bin wires
  `onToolStart: io.onToolStart` at :1196-1197). The loop even documents the
  duplication (`loop.mjs` comment: "tolerate the duplicate by keying on tool
  name upstream") — but no upstream keying exists in bin's handlers
  (:1146-1160 fires unconditionally).
- `UPDATED` `bin/nehanda-ui.mjs` io handlers (:1146-1160): deduplicate at the
  bridge boundary — key in-flight tool displays by tool name + args summary:
  `onToolStart` ignores a start for a name already in-flight (the wrapper
  fires first — sync inside `execute` before the awaited builtin; the loop's
  call arrives around the same execution); `onToolResult` paints the card and
  clears the in-flight entry exactly once, ignoring the duplicate result for
  an already-cleared name. `toolStarts`/`lastToolArgs` maps (:1148-1149,
  :1155-1157) already exist for this keying — extend them with an
  in-flight/cleared set rather than replacing the handlers. Work-phase tools
  (which fire ONLY via the loop, controller:993-994) are unaffected (single
  fire → single paint). Do NOT remove the loop callbacks (UX-3.4 work-phase
  parity depends on them) and do NOT remove the wrapper hooks (v1 path at
  :1223 shares `io`). Alternative considered and rejected: removing bin's
  wrapper hook calls (:1173/1178) — would break the v1/non-loop callers of
  the same `io` and the UX-3.1 GREEN wrapped-path cell.

### D4. Diagnose-wait indicator — UX-3.4

- Test: `Given explore reads vs work-phase Write/Edit/RunTests/SubmitPlan vs diagnose waits When each runs Then spinner/card parity holds for all tool classes` (ui:1222; failing cell: diagnose wait shows ≥1 `updateSpinner` — today `runDiagnosis`' loop call at controller:1052 passes no spinner callbacks and the cell's controller carries no onToolStart, so zero spinner events fire during the wait).
- `UPDATED` `v2/lib/controller.mjs` `runDiagnosis` (:1051-1052): wrap the
  synthesis loop call so the wait is visible through the existing callback
  surface — pass `onToolStart`/`onToolResult` shims that emit the
  Analyzing-class indicator via `this.onToolStart?.('Diagnose', …)` before
  the loop invoke and `this.onToolResult?.('Diagnose', …)` after (or,
  equivalently, drive `this.onToolStart` with a diagnose-wait label). The
  bin bridge maps tool starts to `bridge.updateSpinner(verbForTool(name)…)`
  (:1151) — `verbForTool('Diagnose')` must yield an Analyzing-class label;
  if it does not, extend the verb map at that single site. No draft/verdict
  text is emitted (E-3 invisibility preserved; only the spinner event).
  Work-phase parity cell (GREEN half, controller:993-994) unchanged.

### D5. No tool cards after abort — UX-3.5

- Test: `Given explore gathering When tools execute and Esc pressed Then Analyzing -> verb+path -> card sequence shows and Esc cancels with no further cards` (ui:1293; failing: 1 card after cancel).
- Root (Prompt 13 inspection): the test cancels synchronously after dispatch;
  the in-flight Read still completes (the harness tool ignores the signal),
  and `runAgentLoop` fires `onToolResult` (loop.mjs:73) UNCONDITIONALLY after
  `tool.execute` resolves — no cancellation re-check between execute and the
  result callback. The bin handler guards `if (aborted) return` (:1154), but
  the test's direct handlers (harness `makeBinStyleCallbacks`-equivalent
  inline handlers) paint the card regardless — the production-owned fix must
  stop the callback at the loop, the only surface both drivers share.
- `UPDATED` `v2/lib/loop.mjs` tool dispatch (:64-73): after
  `res = await tool.execute(args)`, re-check cancellation
  (`options.isCancelled?.()`) BEFORE firing `onToolResult` — if cancelled,
  skip the result callback (and the card) and return the cancelled outcome
  on the next loop-top check (:32-34 already handles it). `onToolStart`
  pre-execution (:64) already happened before the cancel landed (spinner
  shows `Cancelling…` via the abort chain — asserted present, GREEN).
  Observation recording (`onObservation` :75) likewise must not paint after
  cancel; gate it with the same check (the run's evidence retention is
  governed by controller logic, not by this callback). No change to bin's
  `aborted` guards.

### D6. Actual RunTests output to TUI and model — UX-8.2, UX-8.6, UX-8.5, AC-01, AC-02

- Tests: `Given create_tests loop runs When RunTests executes Then actual test output visible in TUI and tool errors shown` (UX-8.2, ui:2225);
  `Given RunTests executes When results flow Then output visible in TUI AND actual results (not summaries) returned to model` (UX-8.6, ui:2432);
  `Given recorded issue When Step-8 tests judge Then AC list in artifact is coverage target comparable against shown RED` (UX-8.5, ui:2396 — via UX-8.2);
  `Given operator interacts When responses/tool outputs produce Then complete response and Step-8 actual test output appear in TUI` (AC-01, ui:2861 — composite);
  `Given a valid tool executes When result returns Then actual result returns to model as tool message not substituted summary` (AC-02, ui:2915 — composite).
- Root: `executeTestCommand` (`controller.mjs:363-396`) computes the actual
  combined `output` (:377) but returns only the `execution` record
  (`captureTestExecution`, `lib/workflow.mjs:112-133`), whose `outputDigest`
  is a sha256 of the first 1000 chars (:133). The RunTests action returns
  `{classification, output: result.outputDigest}` (:951); the `onObservation`
  TUI emit at :998 fires on `result.result.output` — which is therefore the
  HASH, never the text (dead display path, inventory D-16). The model
  likewise receives only the hash via the tool message (loop.mjs:80-ish
  `JSON.stringify(res)`).
- `UPDATED` `v2/lib/controller.mjs`:
  1. `executeTestCommand` (:363-396): include the actual combined output in
     the return — `return Object.assign({}, execution, { output: output })`
     (the local `output` at :377). The `execution` record shape persisted to
     DB/red_evidence (`captureTestExecution` :378-387, controller :391-393)
     is UNCHANGED (digest stays the stored identity; `getOriginalRedEvidence`
     and verify identity are unaffected).
  2. RunTests action (:947-952): return
     `{classification: result.classification, output: result.output}` —
     now the actual runner text. This single delta activates BOTH consumers
     with zero further edits: the model tool message (`JSON.stringify(res)`,
     loop) carries the real output (UX-8.6/AC-02 wire half), and
     `onObservation`'s existing emit (:998 `if (result.tool === 'RunTests' &&
     result.result.output) onMessage(...)`) shows it in the TUI (UX-8.2/
     AC-01). The `:997` error-text emit already shows tool errors; the
     UX-8.2 denial-error cell rides the same path once output flows.
  3. Size discipline: actual runner output can be large; the model-message
     and TUI surfaces should carry it bounded but REAL (e.g. tail-cap at the
     same magnitude `runOriginalRegression` already uses for its TUI report,
     :512 `report.slice(-4000)`) — apply the cap at the :951 return and the
     :998 emit consistently so wire and terminal carry identical text
     (UX-8.5 comparability: shown RED must name the failing expectation —
     the fixture's `AssertionError … 1.6.0/1.7.0` line must appear verbatim
     in both, which a tail-cap preserves since assertions print last).
     Implementation must confirm the fixture's failing-assertion line sits
     inside the capped tail (it does — node:test TAP assertion errors are
     terminal lines) at implementation time.

### Batch D validation

- `node --test tests/unit/issue66-ui_behavioral.mjs` → expect all 59 pass
  (UX-2.1, UX-2.6, UX-2.7, UX-3.3, UX-3.4, UX-3.5, UX-8.2, UX-8.5, UX-8.6,
  AC-01, AC-02 flip here; UX-4.3/UX-6.2/UX-6.3c via Batch C; UX-5.4 via B3).
- Full-suite confirmation (all batches): the five per-file commands in
  results.md §1 verbatim → 184 pass / 0 fail expected (subject to A9/M-3.4
  disposition).
- Safety triplet (AGENTS.md §1.5/§2 Step 8) + changed-production branch
  coverage ≥70% measured on the touched files (Step 8 gate).

---

## 5. Explicit non-goals & open dispositions (for approver)

- **AC-15:** PASS today (unexpected GREEN, results.md §3). No Batch B change;
  A1 closes its carried pin half (M-0.4). Re-verified by file runs.
- **M-3.4:** unsatisfiable as jointly asserted (≤1200-char cap AND
  >8192-token tiering on a ~4,800-char fixture under a 1-token/char stub
  tokenizer). Batch A9 presents options; default = documented open defect
  unless the operator approves a test amendment (separate approval, never a
  silent test edit). This is the ONLY row this plan does not flip in
  production code.
- **Unexpected GREENs retained, untouched:** M-3.6, AC-05, CFG-06, AC-13,
  AC-14, M-PL7.4, UX-6.7, WG-05 (row-scoped pass owned by UX-2.1/2.6, which
  Batch D flips). No batch weakens or re-scopes them.
- **No test edits** in any batch (AGENTS.md §2 Step 6: production
  implementation owns production changes; test creation owns test files).
  The sole contemplated test amendment is A9/M-3.4, and only with separate
  explicit approval.
- **No new functions** (§1.4): every delta lands in an existing owner —
  `ensure-laya-env.sh`, `_ensure_loaded`, `_state_token_count`,
  `_router_predict`, `_router_predict_long`, `handle`, `ensureLayaReady`,
  `pumpQueue`/`layaRequest`, `typeMemoryObservation`, `_packJudgeState`,
  `buildDiagnoseMessages`, `_repairEvidenceLines`, `_judgeSufficiency`/
  `_judgeGrounding` records, `RETRY_TRANSITIONS`, `canWritePath`,
  `phasePrerequisite`, `createIssue` catch, `_announceIssue`,
  `executeTestCommand`/RunTests action, `runDiagnosis`,
  `runAgentLoop`, bin gate predicate + io handlers.
- **Behavioural specification:** each test named above IS the
  Given/When/Then specification (AGENTS.md §1.6 ≥70% behavioural-path
  validation = full-file runs per batch, not ping checks).
- **Sequencing:** A → B → C → D, each batch gated by its file command(s) +
  safety triplet before the next begins (retry edges per §2: on failure,
  return to the owning phase and revalidate changed inputs).
