# Issue #66 — Pre-Execution Adversarial Alignment & Anti-Drift Audit (Prompt 8.5)

**Date:** 2026-12-12 · **Mode:** read-only static audit (no `node --test`, no Python probes, no edits
to production or test code during this audit) · **Inputs:** `.issues/66/requirements.md`,
`.issues/66/inventory.md`, `.issues/66/test-plan.md`, `.issues/66/progress.md`, `AGENTS.md`.
**Audited files:** `tests/unit/issue66-harness_behavioral.mjs`,
`tests/unit/issue66-worker-laya_behavioral.mjs`, `tests/unit/issue66-explore-diagnose_behavioral.mjs`,
`tests/unit/issue66-workflow-gates_behavioral.mjs`, `tests/unit/issue66-ui_behavioral.mjs`
(8,070 lines across the five behavioral files + 512 harness lines = 8,582 total; harness helper `tests/unit/issue66-harness.mjs` audited as shared infrastructure).

## Verdict: ALIGNED (with 3 minor hygiene findings — none blocking execution semantics)

Drift issues per check (minor = assertion hygiene / dead code; major = wrong entrypoint, banned
technique, weakened AC predicate, or missing clause):

- Check 1 (entrypoint authenticity): **0 major, 1 minor** (private-helper cells are plan-sanctioned; one dead helper retained).
- Check 2 (Laya/provider fidelity): **0**. No `setLayaPredictOverride`, no `layaOpts.predict`; `layaOpts.timeoutMs` only.
- Check 3 (state progression / teleportation): **0**. Sole `INSERT` is the permitted identity bootstrap.
- Check 4 (assertion strength): **0 major, 2 minor** (one tautological terminal assertion; two correctly-scoped `||` predicates).
- Check 5 (source-text ban): **0 major, 0 minor** for production sources. Planning-artifact reads are confined to E-4/F-1/F-3 traceability cells.
- Check 6 (fixture realism): **0**. Fixtures exercise real packing/tiering/grounding paths; no degenerate inputs found.
- Check 7 (clause completeness): **0**. 183/183 requirements map 1:1 to active tests (184th is the G1 smoke test).

**Total drift items: 3 (all minor).** None weakens an AC predicate, bypasses a production boundary, or
drops a clause. Items are listed in §Findings with exact `file:line` and required fixes for Prompt 9.
**Recommendation: safe to proceed to Prompt 9 execution.** All RED/SPLIT expectations in the test-plan
remain honest: RED cells are written to fail against current production for the documented defect
reasons, not for test-construction artifacts — with the single execution-triage watch item in F-3 (§Findings F-03).

## Method

Static inspection only: full-text scans of all five behavioral files plus the shared harness;
machine comparison of every test name against test-plan §3–§6 detail rows and the §8 coverage index;
Req-ID citation audit of each test's header block; `readFileSync`/`INSERT`/banned-seam enumeration;
plan-sanction verification for every private-helper call site. Every claim below cites `file:line`
plus the governing document line (dual citation per `AGENTS.md:43`).

Counting note: `grep -c "^test("` + the multi-line smoke test = **184** `test()` definitions
(183 requirement tests + 1 G1 harness smoke test at `issue66-harness_behavioral.mjs:34`).
Zero `.skip(`, zero `it.skip`, zero `TODO` markers in any audited file.

### Governing boundary contract (what "permitted transport" means here)

The audit prompt's Check 2 names only three permitted doubles (scripted HTTP endpoint, `gh` runner,
Router doubles in `5b-fallback`/`5b-barecall`). The controlling approved document is stricter and
more precise — test-plan §1.1/§1.2 (`.issues/66/test-plan.md:42-53`): transport doubles (HTTP provider
replies, **stub worker**, fake `gh` runner) "script *inputs* at existing seams; they never replace the
code under test," and degraded judge scenarios in G3/G4/G5 "use the stub-worker transport (real sidecar
+ real JSON-lines protocol, worker returns errors/hangs) so the real `queryLaya→layaRequest→worker`
path is exercised." All five files conform to that contract; judging them against the prompt's narrower
three-item list alone would misclassify the entire G3–G5 judge scripting. Per `AGENTS.md:3` (this
document is the absolute authority) and the recorded §7 hierarchy resolutions, the test-plan boundary
governs Check 2. The real-venv `live-real` cells are opt-in and never required for GREEN
(test-plan §1.2 item 6) — correctly absent from the default suite.

- **AC-01** · issue66-ui_behavioral.mjs:2745 · `RED` · bin bridge.onSubmit:1051-1060 + Controller.runWorkPhase:995-999 (composite UX-1.1/1.2/8.2/8.6) · **PASS**
- **AC-02** · issue66-ui_behavioral.mjs:2799 · `RED` · loop.runAgentLoop:80 tool message + Controller RunTests:947-952 (composite M-4.2/UX-8.6) · **PASS**
- **AC-03** · issue66-explore-diagnose_behavioral.mjs:2278 · `GREEN` · Controller.explore:observe:1107-1120 + lib/jev_write.mjs:ingestObservation:124-155 (composite M-3.2/3.3) · **PASS**
- **AC-05** · issue66-explore-diagnose_behavioral.mjs:2307 · `RED` · lib/jev_write.mjs:ingestObservation:130,153-155,187-201 degraded fixture (composite M-3.3/3.5/3.6) · **PASS**
- **AC-06** · issue66-explore-diagnose_behavioral.mjs:2346 · `SPLIT` · Controller.buildDiagnoseMessages:820-857 + runDiagnosis:1030-1040 (composite M-PL6.1-6.4) · **PASS**
- **AC-07** · issue66-explore-diagnose_behavioral.mjs:2373 · `GREEN` · Controller.runDiagnosis:1085-1087 + context.deterministicGrounding:407-409 (composite M-PL8.6/9.3/UX-4.2/5.1) · **PASS**
- **AC-08** · issue66-explore-diagnose_behavioral.mjs:2397 · `GREEN` · Controller.runDiagnosis:1055 inference vs :1087 diagnosis (composite M-PL7.2/9.4) · **PASS**
- **AC-12** · issue66-explore-diagnose_behavioral.mjs:2425 · `SPLIT` · Controller._judgeSufficiency:263 _judgeGrounding:285 runDiagnosis:1055,1087 createIssue:789 (captured terminal audit) · **PASS**
- **AC-13** · issue66-explore-diagnose_behavioral.mjs:2459 · `RED` · Header ruling only — nearest code lib/laya.mjs:queryLaya:255-263 + Controller._packJudgeState:103-172 (CONFLICT fixture: oversize judge dispatch) · **PASS**
- **AC-14** · issue66-explore-diagnose_behavioral.mjs:2483 · `RED` · Controller._packJudgeState:103-172 _judgeSufficiency:258-266 _judgeGrounding:280-292 + laya_worker.py:predict:165-179 (composite) · **PASS**
- **AC-15** · issue66-explore-diagnose_behavioral.mjs:2520 · `RED` · Controller.explore:1201-1215 + ensure-laya-env.sh:31,55 pin (composite M-5c.4/M-0.4) · **PASS**
- **CFG-01** · issue66-worker-laya_behavioral.mjs:937 · `RED` · laya_worker.py:_ensure_loaded:41-98 + _state_token_count:118-137 (composite of M-0.5/M-0.6/M-0.9 fixtures) · **PASS**
- **CFG-02** · issue66-worker-laya_behavioral.mjs:985 · `SPLIT` · laya_worker.py:predict:165-179 + _router_predict_long:157-162 (composite M-5b.5/5b.8/5b.9 boundary pair) · **PASS**
- **CFG-03** · issue66-worker-laya_behavioral.mjs:1023 · `RED` · laya_worker.py:_router_predict:148-154 + Controller._judgeSufficiency:263 (composite M-5b.4/M-5b.7) · **PASS**
- **CFG-04** · issue66-worker-laya_behavioral.mjs:1058 · `GREEN` · lib/laya.mjs EVIDENCE_QUESTIONS:108-133 GROUNDING_QUESTIONS:489-508 + queryLaya:287 captured at stub worker · **PASS**
- **CFG-05** · issue66-worker-laya_behavioral.mjs:1094 · `RED` · lib/laya_sidecar.mjs:pumpQueue:183-185 + lib/laya.mjs:queryLaya:253-254 (composite M-5b.6/M-5b.11 pair) · **PASS**
- **CFG-06** · issue66-explore-diagnose_behavioral.mjs:2611 · `RED` · lib/jev_read.mjs:150-161 lib/jev_write.mjs:130,187-201 lib/tools.mjs:604-630 lib/orchestrate.mjs:1715-1750 (composite; E-5 cells in G5) · **PASS**
- **CFG-07** · issue66-worker-laya_behavioral.mjs:1135 · `RED` · ensure-laya-env.sh:31,39,55 + laya_worker.py:handle:241-243 + laya_sidecar.mjs:ensureLayaReady:151 (composite M-0.4/0.7/0.8/0.10) · **PASS**
- **E-1** · issue66-workflow-gates_behavioral.mjs:717 · `GREEN` · machine.PHASES:1 FORWARD:4-16 canTransition:45-47 + Controller.setPhase:74-87 full-chain drive (harness §2.4 reaching implement gate only; tail ass... · **PASS**
- **E-2** · issue66-workflow-gates_behavioral.mjs:779 · `RED` · machine.RETRY_TRANSITIONS:21-31 driven via canTransition + Controller retry drives (diagnose->explore etc.) · **PASS**
- **E-3** · issue66-ui_behavioral.mjs:444 · `SPLIT` · Exhaustive terminal audit harness: full-run capture across G3/G4 fixtures through bin onMessage/onPhase/onTool* (allow-list classifier) · **PASS**
- **E-4** · issue66-workflow-gates_behavioral.mjs:857 · `GREEN` · Static mapping check against .issues/66/test-plan.md coverage index (§8) — planning-artifact assertion, no production entrypoint · **PASS**
- **E-5** · issue66-ui_behavioral.mjs:548 · `GREEN` · lib/tools.mjs toolBash:604-630 150ms>=0.85 + lib/orchestrate.mjs graph gate:1715-1750 50ms>=0.9 (degraded stub-worker cells; positive-control cells) · **PASS**
- **F-1** · issue66-ui_behavioral.mjs:2656 · `GREEN` · Planning-artifact check: this plan coverage index vs current RED/GREEN expectations (no production entrypoint) · **PASS**
- **F-2** · issue66-ui_behavioral.mjs:2678 · `GREEN` · bin:1192 single template driven across every reachable flip (G3/G4 fixtures) · **PASS**
- **F-3** · issue66-ui_behavioral.mjs:2709 · `SPLIT` · Planning-artifact check vs UX-2.3/2.4 3.3/3.4/8.7 6.3a/6.3b/6.3c/6.6 rows in this plan · **PASS**
- **F-4** · issue66-ui_behavioral.mjs:2730 · `GREEN` · FS existence check in temp-copy workspace: .issues/0066-explore-diagnose-create-issue-flow.svg .issues/0066-executable-plan.md v2/README.md (delete... · **PASS**
- **M-0.1** · issue66-worker-laya_behavioral.mjs:328 · `GREEN` · ensureLayaReady() lib/laya_sidecar.mjs:128-160 -> loadLaya(60_000):207-210 -> layaRequest("load"):194-204 (stub worker via LAYA_PYTHON, harness §2.5) · **PASS**
- **M-0.10** · issue66-worker-laya_behavioral.mjs:592 · `SPLIT` · laya_worker.py predict:165-179 / _router_predict:140-154 / _router_predict_long:157-162 over stdio · **PASS**
- **M-0.2** · issue66-worker-laya_behavioral.mjs:365 · `SPLIT` · ensureLayaReady() lib/laya_sidecar.mjs:134-156 + bin/nehanda-ui.mjs:1252-1258 catch (child-process half in G5/UX-1.3) · **PASS**
- **M-0.3** · issue66-worker-laya_behavioral.mjs:393 · `GREEN` · bin/nehanda-ui.mjs:1251-1262 warm-before-render + Controller._judgeSufficiency v2/lib/controller.mjs:258-266 via harness fake judge probabilities · **PASS**
- **M-0.4** · issue66-worker-laya_behavioral.mjs:419 · `RED` · bash lib/scripts/ensure-laya-env.sh (NEHANDA_HOME=temp) + read $NEHANDA_HOME/.laya-ready FS artifact · **PASS**
- **M-0.5** · issue66-worker-laya_behavioral.mjs:437 · `RED` · lib/scripts/laya_worker.py:_ensure_loaded:41-98 driven over stdio JSON-lines {"method":"load"} with stubbed laya module on PYTHONPATH (harness §2.5) · **PASS**
- **M-0.6** · issue66-worker-laya_behavioral.mjs:459 · `RED` · laya_worker.py:_ensure_loaded:56-95 via stdio load with stub Router.preload raising for "multilingual" · **PASS**
- **M-0.7** · issue66-worker-laya_behavioral.mjs:478 · `RED` · laya_worker.py:handle load branch :241-243 over stdio · **PASS**
- **M-0.8** · issue66-worker-laya_behavioral.mjs:505 · `RED` · ensureLayaReady() lib/laya_sidecar.mjs:151 readiness check (stub worker returns scripted load payloads) · **PASS**
- **M-0.9** · issue66-worker-laya_behavioral.mjs:552 · `RED` · laya_worker.py:_state_token_count:118-137 + _multilingual_agent:101-115 via stdio predict with tokenizer-less stub agent · **PASS**
- **M-1.1** · issue66-explore-diagnose_behavioral.mjs:244 · `GREEN` · Controller.beginTask:334-347 record():815-818 via harness makeController (hermetic DB) · **PASS**
- **M-1.2** · issue66-explore-diagnose_behavioral.mjs:269 · `GREEN` · Controller.beginTask:345-346 + setPhase:74-87 (DB update :81-83 then onPhase :86) with captured onPhase · **PASS**
- **M-1.3** · issue66-explore-diagnose_behavioral.mjs:283 · `GREEN` · Controller.beginTask:335-337 guards · **PASS**
- **M-1.4** · issue66-explore-diagnose_behavioral.mjs:301 · `GREEN` · bridge.onSubmit bin/nehanda-ui.mjs:1051-1060 echo + startRun(text):1216 (G5 child-process/bridge half) coupled to beginTask DB row (G3 half) · **PASS**
- **M-2.1** · issue66-explore-diagnose_behavioral.mjs:328 · `GREEN` · Controller.runDiagnosis:1023-1029 phase branch · **PASS**
- **M-2.2** · issue66-explore-diagnose_behavioral.mjs:361 · `GREEN` · Controller.runDiagnosis:1024 taskEvents(tool_execution):1233-1241 (rows created by a prior real explore round in-fixture, never INSERT-seeded) · **PASS**
- **M-2.3** · issue66-explore-diagnose_behavioral.mjs:389 · `GREEN` · Controller.explore:1091-1099 -> jev.retrieveEvidence (v2/lib/memory/jev.mjs -> lib/jev_read.mjs:87-241) + record memory_retrieval:1098 · **PASS**
- **M-2.4** · issue66-explore-diagnose_behavioral.mjs:417 · `GREEN` · machine.toolAdmissionForPhase:52-57 enforced controller:1100 + loop.mjs:51-52 Tool-not-permitted throw (scripted provider toolCall Write) · **PASS**
- **M-2.5** · issue66-explore-diagnose_behavioral.mjs:450 · `SPLIT` · lib/jev_read.mjs:retrieveEvidence:95,148,188 consumed for ranking only + Controller.explore:1195-1199 flip requires separate _judgeSufficiency · **PASS**
- **M-2.6** · issue66-explore-diagnose_behavioral.mjs:481 · `GREEN` · lib/jev_read.mjs:retrieveEvidence:144-148 -> truncateForLaya lib/laya.mjs:208-213 (captured at stub worker via real sidecar) · **PASS**
- **M-2.7** · issue66-explore-diagnose_behavioral.mjs:523 · `GREEN` · lib/jev_read.mjs:retrieveEvidence:185-188 via stub-worker capture · **PASS**
- **M-2.8** · issue66-explore-diagnose_behavioral.mjs:566 · `GREEN` · Controller layaOpts {timeoutMs:3000} :1095,1032,1117 + jev_read:150-161 degraded-continue (stub worker timeout/hang sub-case) · **PASS**
- **M-3.1** · issue66-explore-diagnose_behavioral.mjs:598 · `GREEN` · Controller.explore:1121-1133 seed loop (temp workspace with/without files; prior saved round) · **PASS**
- **M-3.2** · issue66-explore-diagnose_behavioral.mjs:627 · `GREEN` · Controller.explore:observe:1107-1120 (record :1108 always; ingest only if !is_error :1109) · **PASS**
- **M-3.3** · issue66-explore-diagnose_behavioral.mjs:659 · `GREEN` · lib/jev_write.mjs:ingestObservation:104-210 -> upsertMemoryNode lib/store.mjs:218-287 (Laya failure via stub-worker error, not override) · **PASS**
- **M-3.4** · issue66-explore-diagnose_behavioral.mjs:690 · `SPLIT` · lib/jev_write.mjs:130 typeMemoryObservation -> lib/laya.mjs:typeMemoryObservation:431-440 (stub-worker capture) · **PASS**
- **M-3.5** · issue66-explore-diagnose_behavioral.mjs:728 · `SPLIT` · lib/jev_write.mjs:130 typing awaited before upsert:153 + lib/laya.mjs degraded heuristics :270,282,298 (stub-worker failure) · **PASS**
- **M-3.6** · issue66-explore-diagnose_behavioral.mjs:756 · `RED` · lib/jev_write.mjs:187-201 judgeRelations THETA_REL 0.55 (stub worker degraded sub-case; successful sub-case asserts edges) · **PASS**
- **M-4.1** · issue66-explore-diagnose_behavioral.mjs:789 · `GREEN` · v2/lib/loop.mjs:runAgentLoop:3-34 prompt :12 seeds :13-17 recall :21-23 via scripted provider capture (OpenAI-compat endpoint harness) · **PASS**
- **M-4.2** · issue66-explore-diagnose_behavioral.mjs:820 · `GREEN` · v2/lib/loop.mjs:64-80 onToolStart->execute->onToolResult->observe :77 -> tool message :80 · **PASS**
- **M-4.3** · issue66-explore-diagnose_behavioral.mjs:847 · `SPLIT` · v2/lib/loop.mjs:36-45 requireObservation re-prompt throw at >=3 :39 (scripted provider: prose-only turns) · **PASS**
- **M-4.4** · issue66-explore-diagnose_behavioral.mjs:870 · `GREEN` · v2/lib/loop.mjs:25,46 agentObservations seeding + prose return (explore requireObservation:true path) · **PASS**
- **M-4.5** · issue66-explore-diagnose_behavioral.mjs:895 · `GREEN` · v2/lib/loop.mjs:86-98 corrective :88-90 ExploreBlocked :91-95 (scripted provider + failing Read path) · **PASS**
- **M-5a.1** · issue66-explore-diagnose_behavioral.mjs:927 · `GREEN` · Controller._packJudgeState:103-172 head Task :166 candidate :167 count :168 entries (captured at stub worker) · **PASS**
- **M-5a.2** · issue66-explore-diagnose_behavioral.mjs:952 · `GREEN` · Controller._packJudgeState:105-127 stripLine/relativize/collapseWs line format :171 · **PASS**
- **M-5a.3** · issue66-explore-diagnose_behavioral.mjs:978 · `GREEN` · Controller._packJudgeState:collect:142-164 dedupe kind\ · **PASS**
- **M-5a.4** · issue66-explore-diagnose_behavioral.mjs:1005 · `GREEN` · lib/laya.mjs:queryLaya:255-263,287 passes full whole to layaRequest predict (stub-worker byte capture) · **PASS**
- **M-5a.5** · issue66-explore-diagnose_behavioral.mjs:1027 · `GREEN` · lib/laya.mjs EVIDENCE_QUESTIONS:108-133 GROUNDING_QUESTIONS:489-508 via assessEvidence/judgeGrounding capture · **PASS**
- **M-5a.6** · issue66-explore-diagnose_behavioral.mjs:1058 · `SPLIT` · lib/laya.mjs INTENT_QUESTIONS task_domain:177-189 (7 choices) + queryLaya:287 dispatch keys · **PASS**
- **M-5a.7** · issue66-explore-diagnose_behavioral.mjs:1085 · `GREEN` · lib/laya.mjs:queryLaya:287 (no min_confidence) + lib/jev_read.mjs THETA_SUFF/THETA_CONT:11-12 consumed Controller._judgeSufficiency:259 · **PASS**
- **M-5b.1** · issue66-worker-laya_behavioral.mjs:636 · `GREEN` · queryLaya() lib/laya.mjs:253-304 dispatch :287 via real layaRequest to stub worker (real JSON-lines protocol) · **PASS**
- **M-5b.10** · issue66-worker-laya_behavioral.mjs:872 · `SPLIT` · lib/laya.mjs:resultUsage:316-319 + Controller records :263,:285 (stub worker returns usage{windows,state_tokens_dropped} + per-answer window{}) · **PASS**
- **M-5b.11** · issue66-worker-laya_behavioral.mjs:906 · `RED` · lib/laya_sidecar.mjs:pumpQueue:183-185 + lib/laya.mjs:queryLaya:253-254 timeout plumbing (stub worker delaying >3000ms on long tier) · **PASS**
- **M-5b.2** · issue66-worker-laya_behavioral.mjs:661 · `RED` · laya_worker.py:_state_token_count:118-137 + predict:176-178 tier branch (stub tokenizer with known encode length) · **PASS**
- **M-5b.3** · issue66-worker-laya_behavioral.mjs:695 · `GREEN` · laya_worker.py:predict:165-179 (bare hint via queryLaya path; explicit max_len=8192 via direct stdio params.max_len) · **PASS**
- **M-5b.4** · issue66-worker-laya_behavioral.mjs:730 · `RED` · laya_worker.py:_router_predict:140-154 TypeError branch over stdio (explicit worker error-injection sub-case, harness §2.5) · **PASS**
- **M-5b.5** · issue66-worker-laya_behavioral.mjs:752 · `GREEN` · laya_worker.py:predict:176-177 -> _router_predict (stub Router records call; ~100-token state) · **PASS**
- **M-5b.6** · issue66-worker-laya_behavioral.mjs:776 · `SPLIT` · lib/laya_sidecar.mjs:pumpQueue:166-192 service-start timer :183-185 via layaRequest with stub worker delaying first reply ~3500ms · **PASS**
- **M-5b.7** · issue66-worker-laya_behavioral.mjs:804 · `SPLIT` · Controller._judgeSufficiency:263 / _judgeGrounding:285 record path + lib/laya.mjs resultRouting/resultUsage (stub worker returns routing{model} usa... · **PASS**
- **M-5b.8** · issue66-worker-laya_behavioral.mjs:828 · `SPLIT` · laya_worker.py:predict:178 -> _router_predict_long:157-162 (stub Router.predict_long records kwargs; >8192-token state) · **PASS**
- **M-5b.9** · issue66-worker-laya_behavioral.mjs:850 · `GREEN` · laya_worker.py:_router_predict_long:157-162 over stdio (same >8192 fixture as M-5b.8) · **PASS**
- **M-5c.1** · issue66-explore-diagnose_behavioral.mjs:1117 · `GREEN` · Controller._judgeSufficiency:258-266 ok conjunction + _deterministicSufficiency:184-252 floor (scripted judge probs via stub worker) · **PASS**
- **M-5c.2** · issue66-explore-diagnose_behavioral.mjs:1145 · `GREEN` · lib/laya.mjs:assessEvidence:466-487 degraded nulls :470-475 (stub-worker timeout/error, NO predict override) · **PASS**
- **M-5c.3** · issue66-explore-diagnose_behavioral.mjs:1168 · `GREEN` · Controller._judgeSufficiency:263 record-then explore:1196-1199 setPhase(diagnose) · **PASS**
- **M-5c.4** · issue66-explore-diagnose_behavioral.mjs:1198 · `SPLIT` · Controller.explore AC-15 loop:1170-1215 distinctKey:1148-1153 madeProgress feedback:1213 blocked:1165-1169 (scripted rounds) · **PASS**
- **M-PL10.1** · issue66-explore-diagnose_behavioral.mjs:2155 · `SPLIT` · Controller.continueWorkflow:876-877 early return · **PASS**
- **M-PL10.2** · issue66-explore-diagnose_behavioral.mjs:2180 · `GREEN` · Controller.continueWorkflow:879 completedDiagnosis(latestEvent diagnosis) · **PASS**
- **M-PL10.3** · issue66-explore-diagnose_behavioral.mjs:2220 · `GREEN` · Controller.continueWorkflow:879 silent return (captured onMessage) · **PASS**
- **M-PL10.4** · issue66-explore-diagnose_behavioral.mjs:2249 · `GREEN` · Controller.continueWorkflow:880 setPhase(create_issue) -> bin:1192 (G5 renders line) · **PASS**
- **M-PL11.1** · issue66-workflow-gates_behavioral.mjs:379 · `GREEN` · Controller.runWorkPhase create_issue:930-934 reconcileIssueAttempt/verified-issue branch (prior real createIssue in-fixture) · **PASS**
- **M-PL11.2** · issue66-workflow-gates_behavioral.mjs:418 · `GREEN` · Controller.runWorkPhase:939-942 tools + register->createIssue:935-938 (scripted provider) · **PASS**
- **M-PL11.3** · issue66-workflow-gates_behavioral.mjs:458 · `SPLIT` · Controller.runWorkPhase:943 instruction + createIssue validation :744-745 (informational-task scripted provider prose path) · **PASS**
- **M-PL11.4** · issue66-workflow-gates_behavioral.mjs:494 · `GREEN` · Controller.runWorkPhase:945 toolChoice required + prose loop attempt<3 :987-1008 (providers/openai.mjs:24-25 mapping via endpoint capture) · **PASS**
- **M-PL11.5** · issue66-workflow-gates_behavioral.mjs:532 · `GREEN` · Controller.phasePrerequisite(create_tests):1304-1308 + artifactMatches:1280-1284 · **PASS**
- **M-PL11.6** · issue66-workflow-gates_behavioral.mjs:602 · `GREEN` · Controller.runWorkPhase:1014-1017 hold branch · **PASS**
- **M-PL11.7** · issue66-workflow-gates_behavioral.mjs:643 · `GREEN` · Controller.runWorkPhase:1019-1020 + continueWorkflow:882-909 loop · **PASS**
- **M-PL11.8** · issue66-workflow-gates_behavioral.mjs:680 · `GREEN` · Controller.runWorkPhase:1010-1012 !stop branch (scripted prose-only provider) · **PASS**
- **M-PL6.1** · issue66-explore-diagnose_behavioral.mjs:1239 · `GREEN` · Controller.runDiagnosis:1030-1036 retrieveEvidence layaOpts 3000ms + record memory_retrieval · **PASS**
- **M-PL6.2** · issue66-explore-diagnose_behavioral.mjs:1268 · `SPLIT` · Controller.buildDiagnoseMessages:824 formula (defaults 32768/4096) driven via tiny-contextTokens fixture · **PASS**
- **M-PL6.3** · issue66-explore-diagnose_behavioral.mjs:1294 · `GREEN` · Controller.buildDiagnoseMessages:826-856 + context.assembleDiagnoseRequest:1-17 fitDiagnoseEvidence:69-161 · **PASS**
- **M-PL6.4** · issue66-explore-diagnose_behavioral.mjs:1320 · `RED` · Controller.buildDiagnoseMessages:828,842,855 assignments read back after resumeRun:864-874 (hermetic DB) · **PASS**
- **M-PL6.5** · issue66-explore-diagnose_behavioral.mjs:1352 · `GREEN` · Controller.buildDiagnoseMessages:854 sole fit-tier onMessage (captured onMessage list) · **PASS**
- **M-PL6.6** · issue66-explore-diagnose_behavioral.mjs:1371 · `RED` · Controller.buildDiagnoseMessages:854 onMessage literal · **PASS**
- **M-PL6.7** · issue66-explore-diagnose_behavioral.mjs:1390 · `GREEN` · Controller.buildDiagnoseMessages:854 + records scan (fit-tier fixture) · **PASS**
- **M-PL6.8** · issue66-explore-diagnose_behavioral.mjs:1408 · `GREEN` · Controller.runDiagnosis:1055,1081,1087 first diagnosis record only at PL9 (tier matrix fixtures) · **PASS**
- **M-PL7.1** · issue66-explore-diagnose_behavioral.mjs:1439 · `GREEN` · Controller.runDiagnosis:1051-1052 runAgentLoop call via captured provider requests · **PASS**
- **M-PL7.2** · issue66-explore-diagnose_behavioral.mjs:1463 · `GREEN` · Controller.runDiagnosis:1055 record inference · **PASS**
- **M-PL7.3** · issue66-explore-diagnose_behavioral.mjs:1491 · `GREEN` · context.extractDiagnosisAnswer:192-229 (>=20-char floor :228) called runDiagnosis:1057 (filler-wrapped fixture) · **PASS**
- **M-PL7.4** · issue66-explore-diagnose_behavioral.mjs:1520 · `RED` · Controller.runDiagnosis:1057,1068-1071 degenerate continue (scripted provider length/empty x2) · **PASS**
- **M-PL7.5** · issue66-explore-diagnose_behavioral.mjs:1552 · `GREEN` · Controller._judgeGrounding:280-292 -> _packJudgeState:281 -> laya.judgeGrounding (stub-worker shape capture) · **PASS**
- **M-PL7.6** · issue66-explore-diagnose_behavioral.mjs:1572 · `GREEN` · Controller.runDiagnosis:1040 rawEvidence=evidence + _packJudgeState:167 Candidate head (fit-tier fixture where excerpt != RAW) · **PASS**
- **M-PL7.7** · issue66-explore-diagnose_behavioral.mjs:1595 · `SPLIT` · Controller._judgeGrounding:282,283 same layaOpts/thresholds (boundary + degraded fixtures) · **PASS**
- **M-PL8.1** · issue66-explore-diagnose_behavioral.mjs:1657 · `GREEN` · context.deterministicGrounding:360-411 via Controller._deterministicGrounding:272-274 (containment/substance matrix) · **PASS**
- **M-PL8.2** · issue66-explore-diagnose_behavioral.mjs:1683 · `GREEN` · Controller._judgeGrounding:283 conjunction (scripted probs boundary matrix via stub worker) · **PASS**
- **M-PL8.3** · issue66-explore-diagnose_behavioral.mjs:1708 · `RED` · Controller.runDiagnosis:1060-1066 repairUsed guard + _repairEvidenceLines:294-332 slice(0,200) cap6 · **PASS**
- **M-PL8.4** · issue66-explore-diagnose_behavioral.mjs:1748 · `GREEN` · Controller.runDiagnosis:1079-1083 null path + setPhase(explore) · **PASS**
- **M-PL8.5** · issue66-explore-diagnose_behavioral.mjs:1778 · `GREEN` · Controller.runDiagnosis:1058-1066,1079-1088 joint gateOk&&ok + captured onMessage (pass/fail/repair matrix) · **PASS**
- **M-PL8.6** · issue66-explore-diagnose_behavioral.mjs:1805 · `GREEN` · Controller.runDiagnosis:1085-1087 messages.push + onMessage(answer) · **PASS**
- **M-PL8.7** · issue66-explore-diagnose_behavioral.mjs:1827 · `GREEN` · Controller.runDiagnosis:1080-1083 silent return (exhaustion fixture) · **PASS**
- **M-PL9.1** · issue66-explore-diagnose_behavioral.mjs:1858 · `GREEN` · Controller.runDiagnosis:1079-1083 length path (scripted provider completion=length) · **PASS**
- **M-PL9.2** · issue66-explore-diagnose_behavioral.mjs:1888 · `GREEN` · Controller.runDiagnosis:1080-1083 (captured onMessage; old :749 site behavioral absence, not source grep) · **PASS**
- **M-PL9.3** · issue66-explore-diagnose_behavioral.mjs:1916 · `GREEN` · Controller.runDiagnosis:1085-1086 happy path · **PASS**
- **M-PL9.4** · issue66-explore-diagnose_behavioral.mjs:1939 · `GREEN` · Controller.runDiagnosis:1081,1087 + _judgeGrounding:285 grounding record · **PASS**
- **M-PL9.5** · issue66-explore-diagnose_behavioral.mjs:1968 · `GREEN` · Controller.runDiagnosis:1080-1083 silent fail paths (captured onMessage across fail matrix) · **PASS**
- **M-PL9.6** · issue66-explore-diagnose_behavioral.mjs:1990 · `GREEN` · Controller.completedDiagnosis:1252-1254 predicate matrix (records produced via runDiagnosis fixtures) · **PASS**
- **M-PL9.7** · issue66-explore-diagnose_behavioral.mjs:2058 · `GREEN` · Controller.continueWorkflow:878-880 held gate · **PASS**
- **M-PL9.8** · issue66-explore-diagnose_behavioral.mjs:2086 · `SPLIT` · Controller.runDiagnosis:1082 revert + resumeRun:864-874 / explore internal loop re-entry · **PASS**
- **M-PL9.9** · issue66-explore-diagnose_behavioral.mjs:2118 · `GREEN` · Controller.resumeRun:864-874 reloads v2_task + retained tool_execution via runDiagnosis:1024 · **PASS**
- **UX-1.1** · issue66-ui_behavioral.mjs:630 · `GREEN` · bin/nehanda-ui.mjs bridge.onSubmit:1051+ via child-process v2/bin/cli.mjs:1-3 (scripted stdin submit) or direct bridge handler (harness §2.6) · **PASS**
- **UX-1.2** · issue66-ui_behavioral.mjs:658 · `GREEN` · bin/nehanda-ui.mjs:1055 updateSpinner(Analyzing) + :1060 echo (direct bridge handler with captured bridge methods) · **PASS**
- **UX-1.3** · issue66-ui_behavioral.mjs:686 · `GREEN` · Child process v2/bin/cli.mjs -> bin/nehanda-ui.mjs:1251-1259 warm-or-exit (missing-marker env cell + warmed cell) · **PASS**
- **UX-1.4** · issue66-ui_behavioral.mjs:732 · `GREEN` · Child process spawn node v2/bin/cli.mjs:1-3 (NEHANDA_V2 set :2 dynamic import :3) in temp HOME/workspace · **PASS**
- **UX-10.1** · issue66-ui_behavioral.mjs:2461 · `GREEN` · Controller.submitPlan:401-436 validation :409-416 (each-missing-field cells in planning phase) · **PASS**
- **UX-10.2** · issue66-ui_behavioral.mjs:2493 · `GREEN` · Controller.renderPlan:1256-1268 via submitPlan onMessage:431 (captured) · **PASS**
- **UX-10.3** · issue66-ui_behavioral.mjs:2523 · `GREEN` · Controller.submitPlan:432 askOperator + askOperator:600-606 (yes/y/YES/no/null/missing-ask matrix) · **PASS**
- **UX-10.4** · issue66-ui_behavioral.mjs:2576 · `GREEN` · Controller.submitPlan:433-435 hold :434 + phasePrerequisite(implement):1313-1322 hash gate · **PASS**
- **UX-10.5** · issue66-ui_behavioral.mjs:2604 · `GREEN` · Controller.phasePrerequisite(implement):1313-1322 -> runWorkPhase:1019 in continueWorkflow (approval-binding cells only) · **PASS**
- **UX-2.1** · issue66-ui_behavioral.mjs:762 · `RED` · bin/nehanda-ui.mjs:1212-1220 gate -> startRun:1216 (direct bridge.onSubmit with scripted bridge.ask Y / n cells) · **PASS**
- **UX-2.2** · issue66-ui_behavioral.mjs:801 · `GREEN` · lib/orchestrate.mjs:runUserTurn:1885-1894 prompt :1886 via direct runUserTurn with scripted io.ask (hermetic DB) · **PASS**
- **UX-2.3** · issue66-ui_behavioral.mjs:858 · `GREEN` · bin/nehanda-ui.mjs:1212-1217 direct bridge handler (prompt-capture ordering vs startRun record) · **PASS**
- **UX-2.4** · issue66-ui_behavioral.mjs:884 · `SPLIT` · Controller.beginTask:343-346 ungated in isolation + bin gate :1212-1217 sole v2 path (both cells) · **PASS**
- **UX-2.5** · issue66-ui_behavioral.mjs:916 · `GREEN` · machine.canTransition:45-47 + Controller.setPhase/phasePrerequisite (G4 WG-01 matrix driven through onSubmit Y) · **PASS**
- **UX-2.6** · issue66-ui_behavioral.mjs:937 · `RED` · Controller.askOperator:600-606 throw :602 + bin:1213-1214 gateText=='' => useSdlc (scripted ask null/""/"n" cells) · **PASS**
- **UX-2.7** · issue66-ui_behavioral.mjs:962 · `SPLIT` · bin gate :1215-1219 Y vs decline paths + Controller records scan · **PASS**
- **UX-3.1** · issue66-ui_behavioral.mjs:994 · `GREEN` · bin io.onToolStart:1146-1152 / onToolResult:1153-1160 direct handler drive with real executeBuiltinTool Read · **PASS**
- **UX-3.2** · issue66-ui_behavioral.mjs:1049 · `GREEN` · lib/ui.mjs Spinner:352-410 currentLabel rotation + bridge.updateSpinner:587-593 (fake-timer frame drive) · **PASS**
- **UX-3.3** · issue66-ui_behavioral.mjs:1075 · `RED` · loop.mjs:64-73 callbacks + Controller explore wrapper (bin:1173,1178) + bin wrapped execute io.onToolStart/Result (real Read via endpoint script) · **PASS**
- **UX-3.4** · issue66-ui_behavioral.mjs:1127 · `SPLIT` · Loop callbacks loop:64,73 forwarded Controller:993-994 for work tools + diagnose inference wait cell (direct + endpoint drives) · **PASS**
- **UX-3.5** · issue66-ui_behavioral.mjs:1192 · `GREEN` · bin:1055 Analyzing + :1146-1160 verb/card + useInput Esc:631-632 abortCurrent (direct bridge abort drive; no pty) · **PASS**
- **UX-3.6** · issue66-ui_behavioral.mjs:1249 · `GREEN` · Controller.explore:1093-1099,1121-1133 + observe:1110 (captured terminal audit) · **PASS**
- **UX-4.1** · issue66-ui_behavioral.mjs:1286 · `GREEN` · Controller.setPhase:74-87 canTransition:75 prereq:79 DB:81-83 onPhase:86 with ordered event+callback log · **PASS**
- **UX-4.2** · issue66-ui_behavioral.mjs:1316 · `GREEN` · bin:1192 onPhase template io.println (direct Controller setPhase diagnose drive) · **PASS**
- **UX-4.3** · issue66-ui_behavioral.mjs:1346 · `SPLIT` · Controller.phasePrerequisite(diagnose):1294-1298 (successful>0 :1296) + _judgeSufficiency dual gate (G3 M-5c.1 cells) · **PASS**
- **UX-4.4** · issue66-ui_behavioral.mjs:1399 · `SPLIT` · Controller.explore:1195-1215 fail path (captured onPhase/onMessage; fail fixtures from G3) · **PASS**
- **UX-5.1** · issue66-ui_behavioral.mjs:1443 · `GREEN` · Controller:1086 onMessage -> bin:1193-1195 bridge.addMessage assistant (direct drive) · **PASS**
- **UX-5.2** · issue66-ui_behavioral.mjs:1472 · `GREEN` · Controller.continueWorkflow:878-880 -> bin:1192 (accepted-diagnosis fixture) · **PASS**
- **UX-5.3** · issue66-ui_behavioral.mjs:1511 · `GREEN` · Full diagnose matrix terminal audit (G3 PL7-PL9 fixtures through bin onMessage/onPhase capture) · **PASS**
- **UX-5.4** · issue66-ui_behavioral.mjs:1576 · `SPLIT` · Controller PL9 fail paths + buildDiagnoseMessages:854 (captured terminal across fail matrix) · **PASS**
- **UX-6.1** · issue66-ui_behavioral.mjs:1630 · `GREEN` · Controller.createIssue:730-792 approval:753 gh:760 artifact writeIssueArtifact:707-715 (fake runner + scripted ask order log) · **PASS**
- **UX-6.2** · issue66-ui_behavioral.mjs:1665 · `GREEN` · github.getIssue:27-35 createIssue:45-51 marker check + Controller.reconcileIssueAttempt:796-813 (fake runner mismatch/ambiguous cells) · **PASS**
- **UX-6.3a** · issue66-ui_behavioral.mjs:1732 · `GREEN` · Controller.createIssue catch:761-785 local fallback reconcile-first:769 _nextLocalIssueNumber:695-705 (runner throws gh-missing cell) · **PASS**
- **UX-6.3b** · issue66-ui_behavioral.mjs:1762 · `RED` · github.runGitHub:77 spawnSync(gh) captured via harness PATH-stub gh executable recording argv (real spawn, stub binary) · **PASS**
- **UX-6.3c** · issue66-ui_behavioral.mjs:1806 · `GREEN` · Controller._announceIssue:721-728 onMessage path (captured) · **PASS**
- **UX-6.4** · issue66-ui_behavioral.mjs:1833 · `GREEN` · Controller.phasePrerequisite:1304-1308 + artifactMatches:1280-1284 (tampered/unverified cells, G4 M-PL11.5 twin via UI line) · **PASS**
- **UX-6.5** · issue66-ui_behavioral.mjs:1872 · `GREEN` · Controller.createIssue:789 record + writeIssueArtifact + issueBody:684-691 (DB+FS readback) · **PASS**
- **UX-6.6** · issue66-ui_behavioral.mjs:1907 · `GREEN` · Controller._announceIssue:721-728 (same entrypoint as UX-6.3c, display-content cell) · **PASS**
- **UX-6.7** · issue66-ui_behavioral.mjs:1939 · `RED` · Planning-artifact assertion over this plan + createIssue order log (gh-first :759-785 captured) · **PASS**
- **UX-7.1** · issue66-ui_behavioral.mjs:1982 · `GREEN` · Controller.runWorkPhase:1019 setPhase + bin:1192 (success fixture) · **PASS**
- **UX-7.2** · issue66-ui_behavioral.mjs:2013 · `GREEN` · Controller.runWorkPhase:1016 hold template (unmet fixture) · **PASS**
- **UX-7.3** · issue66-ui_behavioral.mjs:2046 · `GREEN` · Controller.setPhase:74-87 + bin:1192 unchanged-path drive (ordering log vs UX-4.1) · **PASS**
- **UX-8.1** · issue66-ui_behavioral.mjs:2083 · `GREEN` · Controller.runWorkPhase(create_tests):946-955 instruction:953 payload:979 (endpoint capture) · **PASS**
- **UX-8.2** · issue66-ui_behavioral.mjs:2117 · `RED` · Controller.runWorkPhase RunTests:947-952 visibility onObservation:995-999 onMessage(result.output):998 (real temp failing test via endpoint script) · **PASS**
- **UX-8.3** · issue66-ui_behavioral.mjs:2176 · `GREEN` · Controller.executeTestCommand:363-396 -> workflow.captureTestExecution:112-140 classification:132 (G4 WG-04 fixtures via UI hold/advance lines) · **PASS**
- **UX-8.4** · issue66-ui_behavioral.mjs:2214 · `GREEN` · Controller.phasePrerequisite(planning):1309-1312 + runWorkPhase hold:1016 (no-evidence + evidence cells) · **PASS**
- **UX-8.5** · issue66-ui_behavioral.mjs:2288 · `SPLIT` · Controller.issueBody:687-688 AC section -> runWorkPhase payload issue:979 (RED output visibility via UX-8.2 fix) · **PASS**
- **UX-8.6** · issue66-ui_behavioral.mjs:2324 · `RED` · loop.mjs:80 tool message JSON.stringify(res) + Controller RunTests result {classification output:outputDigest} (endpoint next-request capture) · **PASS**
- **UX-8.7** · issue66-ui_behavioral.mjs:2362 · `SPLIT` · loop:64,73 + Controller:993-994 forwarding (work-phase tool drive; duplicate-fire cell shared UX-3.3) · **PASS**
- **UX-9.1** · issue66-ui_behavioral.mjs:2405 · `GREEN` · Controller.runWorkPhase:1019 + phasePrerequisite(planning) (evidence/no-evidence cells) · **PASS**
- **UX-9.2** · issue66-ui_behavioral.mjs:2431 · `GREEN` · bin:1192 template (planning flip drive) · **PASS**
- **WG-01** · issue66-workflow-gates_behavioral.mjs:890 · `SPLIT` · machine.canTransition:45-47 + Controller.setPhase:74-87 + phasePrerequisite:1288-1352 (full prereq matrix) · **PASS**
- **WG-02** · issue66-workflow-gates_behavioral.mjs:948 · `GREEN` · permissions.canWritePath:28-44 + phasePrerequisite(planning):1309-1312 + applyEdit:448-471 denials per phase (temp workspace FS snapshot diff) · **PASS**
- **WG-03** · issue66-workflow-gates_behavioral.mjs:1017 · `GREEN` · Controller.createIssue:730-792 + phasePrerequisite(create_tests):1304-1308 + github.composeCommitMessage:13-15 (composite UX-6.1-6.5) · **PASS**
- **WG-04** · issue66-workflow-gates_behavioral.mjs:1077 · `GREEN` · Controller.executeTestCommand:363-396 runWorkPhase:950 + lib/workflow.mjs captureTestExecution:112-140 classification:132 (real temp test files: as... · **PASS**
- **WG-05** · issue66-workflow-gates_behavioral.mjs:1135 · `RED` · bin/nehanda-ui.mjs:1212-1220 + Controller.askOperator:600-606 submitPlan:431-435 (composite UX-2.1/2.6/10.3/10.4; cancel cell in G5) · **PASS**
- **WG-11** · issue66-workflow-gates_behavioral.mjs:1247 · `SPLIT` · Controller createIssue:789 issue record + _judgeSufficiency:263 _judgeGrounding:285 verdict records (composite AC-12/UX-6.5/M-PL9.4) · **PASS**
- **WG-13** · issue66-explore-diagnose_behavioral.mjs:2562 · `GREEN` · context.deterministicGrounding:360-411 via Controller._deterministicGrounding:272-274 (composite M-PL8.1/8.2/8.5) · **PASS**

## Findings (minor only — fix in one targeted pass before or during Prompt 9; none requires re-planning)

### F-01 · Check 4 — tautological terminal assertion (UX-10.1)

- **Where:** `tests/unit/issue66-ui_behavioral.mjs:2482`
  (`assert.equal((controller.messages || []).length >= 0, true, ...)`).
- **Why it drifts:** `length >= 0` is true for every array; the assertion can never fail and therefore
  proves nothing about "no plan render emitted." The requirement's real teeth are already present in
  the same test (`:2480-2481`: zero `plan` and zero `plan_approval` records), so the AC is not weakened —
  but the `[TERMINAL]` half of UX-10.1 is currently asserted by a tautology plus the DB zeros.
- **Fix:** replace with a capture-based check, e.g. assert no `controller.messages` entry matching
  `/^Plan:/` (and/or no `onMessage` render) for the four invalid cells, mirroring the UX-10.2 render
  assertion at `:2493+`. One-line change; no behavioral semantics change.

### F-02 · Check 1 — dead helper retained (M-PL9.6)

- **Where:** `tests/unit/issue66-explore-diagnose_behavioral.mjs:1990` block retains an unused
  `produce()`/`void produce` drafting residue (parse-clean; the live cells drive real runs).
- **Why it drifts:** none semantically — the test still asserts the `completedDiagnosis` predicate
  matrix (`stop`/`end_turn` true; `length`/blank/null false) against records produced by
  `runDiagnosis`. Recorded here only so Prompt 9 does not mistake the residue for a skipped cell.
- **Fix:** delete the dead helper in the same pass as F-01 (optional; harmless if left).

### F-03 · Check 4/7 — F-3 RED-verify regex matches plan prose (execution watch item)

- **Where:** `tests/unit/issue66-ui_behavioral.mjs:2723`
  (`/UX-2\.3.*defect|no SDLC|NO prompt/` asserted `false` against §6 text).
- **Evidence:** the regex matches the §6 UX-2.3 row itself —
  `**UX-2.3** (implemented) | Given current v2 submit … ordering defect owned by UX-2.1`
  — because `.*defect` spans from `UX-2.3` to the word "defect" later in that row's expected-cell.
  The assertion as written therefore evaluates `true` (footer-claims-gap) and the
  `assert.equal(footerClaimsGap, false)` fails — which is the RED-verify intent, but for the wrong
  textual reason (plan-row prose, not the SVG footer claim).
- **Fix (before Prompt 9 if convenient):** tighten to the footer claim itself, e.g.
  `/UX-2\.3[^\n]{0,40}defect/` or match against the requirements.md F-3 heading text, so the RED half
  fails because the printed footer is stale — not because §6 mentions a defect. Until fixed, treat an
  F-3 RED at execution as *expected-by-construction* (audit-verified above), not as a new product defect.

### Verified-non-issues (scanned and cleared — recorded so Prompt 9 need not re-litigate)

- **`layaOpts` occurrences** (G3 + UI E-5): every call site passes only `{ timeoutMs: ... }`
  (e.g. `issue66-explore-diagnose_behavioral.mjs:493,578,676`; `issue66-ui_behavioral.mjs:582,585`).
  Timeout is a pre-existing production seam (`lib/laya.mjs:253-254`), not a predict override.
  `setLayaPredictOverride`: **zero** occurrences in test code (only ban-notices in comments at
  `issue66-harness_behavioral.mjs:12`, `issue66-harness.mjs:12`).
- **Canned probability dicts** (`SUFF_PASS`/`GROUND_PASS`/`answersByQuestion`, G3 `:78-115` and twins in
  G4/G5): scripted *inside the generated stub-Python-module fixture*, transported over the real
  worker JSON-lines protocol. This is the test-plan §1.2 item-3 sanctioned stub-worker transport, not a
  JS-side monkeypatch. Real-sidecar → real-worker → stub-`Router` executes on every judge cell.
- **`||` predicates**: G3 `:1956` (`content === CANDIDATE_OK || content === null`) restates the
  requirements.md M-PL9.4 Then verbatim ("explicit null or answer", requirements.md M-PL9.4 heading) and
  is preceded by the strict `content === CANDIDATE_OK` assertion at `:1952`; G2 `:893`
  (`detail.answers || detail.perAnswerWindows || null`) is a *lookup* feeding the failing assertion
  that follows (M-5b.10 RED half), not a loosened pass condition.
- **`INSERT`**: sole site is `tests/unit/issue66-harness.mjs:73,76` — identity-only bootstrap
  (`INSERT OR IGNORE INTO conversations/sessions`), explicitly permitted by test-plan §1.2 item 2(a)
  mirroring `bin/nehanda-ui.mjs:1097-1105`. Zero lifecycle seeding anywhere.
- **`readFileSync` (Check 5)**: all 21 sites read (i) the *generated stub fixture* the test itself
  wrote (`worker:186`, `explore:156`, `ui:182`, `gates:167` — patch-then-run scripting of the fake
  transport), (ii) system-produced artifacts (`.laya-ready` marker `worker:308`, pip argv log `:309`,
  issue artifact body/hash `gates:253`, `ui:280,1855,1892,2302`), (iii) a workspace production file
  *snapshot for change detection* (`gates:955`, WG-02 zero-writes proof — reads the file the system
  allegedly did not write, compares bytes; asserts behavior, not source text), or (iv) planning
  artifacts for traceability cells (E-4 `gates:858-859`; F-1/F-3 `ui:1970-1971,2657,2710`). **Zero**
  reads of production `.mjs`/`.py`/`.sh` sources with `.includes()` assertions. UX-6.3b's `gh` argv log
  read (`ui:1792`) is the transport recording its own inputs — the one allowed stub-log read
  (test-plan §1.3).
- **Private-helper calls (Check 1)**: `_judgeSufficiency`/`_judgeGrounding` direct calls
  (`worker:400,811,887,1030`; `explore:217,226` via `judgeSufficiencyOnly`/`judgeGroundingOnly`) are the
  plan's named entrypoints for M-0.3/M-5b.7/M-5b.10/CFG-03 and the M-5c/M-PL8 matrix cells — each still
  traverses real `queryLaya→sidecar→worker` and writes real DB records; orchestration-level cells
  (explore flip, PL9 emit) separately drive `startRun`/`runDiagnosis`. `_packJudgeState` at
  `explore:1015` is used to *compute the expected wire bytes* for the M-5a.4 byte-identity assertion —
  the dispatched state still arrives via the stub worker (assertion compares worker-received state to
  packer output; a packer regression fails the M-5a.1 whole/packaged cells, so this is not circular).
  `buildDiagnoseMessages` calls (`explore:1274`, `ui:1615`) are the plan-named entrypoints for
  M-PL6.2/M-PL6.4/UX-5.4 with tier outcomes asserted on wire/DB.
- **E-5 v1 `setPhase` positioning** (`ui:561-562,608-609`): lifecycle position reached via the *other
  production* phase writer (`lib/workflow.mjs:setPhase`), importing no fake rows; the hermetic
  conversation is fresh (`idle`) and transitions are legal. Recorded in progress.md. No INSERT.
- **G1 smoke** (`issue66-harness_behavioral.mjs:34`, 184th test): no Req ID by design (test-plan §2.7);
  asserts real provider HTTP round-trip + real `Read` + `v2_task` row. Not clause drift.

## Check-by-check evidence notes

- **Check 1:** plan §1.1 entrypoint list matches every invocation site found. Multi-phase cells route
  through `driveToDiagnose→driveToCreateTests→driveToPlanning` (`workflow-gates:284-326`; UI twin at
  `:331-365+`), each asserting landing phase; G3 drives `startRun`/`runDiagnosis`/`explore` inline.
  G5 two-boundary design (child-process startup + direct bridge/handler execution, zero `bin` import —
  the module has no exports) matches test-plan §6/D-c. `phasePrerequisite` is never called directly
  (unexported; driven via `setPhase`/`runWorkPhase`/`continueWorkflow`), as the plan requires.
- **Check 2:** zero banned seams (above). Provider = local scripted HTTP endpoint (harness §2.3);
  `gh` = fake runner seam or PATH-stub (UX-6.3b). Laya = real sidecar + real worker + stub `Router`
  module on `PYTHONPATH` in *all* groups (plan-sanctioned transport), with question-signature answer
  scripting inside the fixture (G3 `:94-115`). No JS monkey-patching of exports anywhere.
- **Check 3:** zero lifecycle `INSERT`s (above). `driveToPlanning` reaches `planning` only through a
  genuine RED `executeTestCommand` run classified `red` (`workflow-gates:321-322` asserts it), and
  every `driveTo*` helper asserts the landing phase before proceeding. Artifact-tamper cells (UX-6.4)
  mutate a *system-produced* artifact and restore it — negative-testing the hash gate, not seeding it.
- **Check 4:** beyond F-01/F-03, terminal/DB/wire assertions compare exact strings, typed fields, and
  ordered capture sequences (e.g. exact hold line `Remaining in create_issue: requires …`,
  `Plan:` header regex, byte-identical synthesis == `CANDIDATE_OK`, message/wire *slices* in UX-8.x so
  announcement text cannot false-pass). Negative assertions are present where requirements demand them
  (no verdict/draft narration on terminal: E-3 allow-list, M-PL9.2/9.5, UX-5.3/5.4; zero `file_write`
  in WG-02; zero duplicate issue in M-PL11.1/UX-6.2).
- **Check 5:** cleared (above). No `.toString()`-on-source assertions; the only `startsWith` uses are
  on captured wire/state strings (e.g. `explore:500,553` score-payload `Query:` head) and the excerpt
  notice *output* (`explore:1383`) — behavior at the boundary, not source inspection.
- **Check 6:** provider scripts use realistic completions (`{content, completion:'length'}`,
  tool-call steps with file args — `explore:186,423,1528+`); grounding fixtures are engineered against
  `deterministicGrounding` rules (contained identifiers + substance), not 1-word stubs; tier cells use
  9,000-char tails / 300-line evidence / >8,192-token states (`explore:1008,1298,2464`) so packing,
  PL6 fitting, and `predict_long` paths genuinely execute.
- **Check 7:** §8 index (183 rows) == §3–§6 detail rows (183) == test headers (183 primaries, each cited
  with `Doc: requirements.md <ID>` + code cite) == active tests (183 + G1 smoke). Zero skipped/TODO.
  Names byte-identical between test-plan detail rows and test definitions (machine-verified, 183/183).

## Clause-by-clause traceability (183 requirements + verdict)

Format: **Req ID** · test `file:line` · plan expectation · plan-named entrypoint · **PASS**.
(PASS = traceable, active, plan-conformant entrypoint/assertion shape; RED/SPLIT expectations are
pre-registered failures against current production, per test-plan §0 — a PASS here certifies the
*test* is aligned, not that production passes.)


## What ALIGNED does and does not claim

- **Claims:** every requirement has exactly one active, non-skipped test; every test enters through a
  production entrypoint named in the approved test-plan; every judge/provider/`gh` double sits at a
  plan-sanctioned transport seam with the real sidecar/worker/provider code executing; all lifecycle
  state is built organically; no banned technique is used; assertions check the exact observables the
  requirements name (with the two minor exceptions in F-01/F-03).
- **Does not claim:** that the suite passes. By design (test-plan §0 derivation from inventory.md
  statuses: GREEN 117 · SPLIT 32 · RED 34 at §8 level; G5 §6-cell semantics GREEN 40 · SPLIT 10 · RED 9),
  34 requirements are expected RED and 32 SPLIT against current production until the separately-approved
  production fixes land. Execution is Prompt 9 — this audit ran nothing.
- **Spawn/flag carry-overs:** `.issues/66/` is untracked (tests committed as `df1f2d06`, deletions as
  `2e83ff0d`); E-4/F-1/F-3/UX-6.7 read `.issues/66/*.md` at runtime, so a clean checkout needs those
  artifacts committed (or present) before Prompt 9. UX-6.7's approval-record scan will flip GREEN once
  an approval-shaped record lands in the planning artifacts.
