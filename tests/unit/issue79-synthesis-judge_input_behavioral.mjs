// Issue #79 — behavioral tests: explore→diagnose sufficiency judge input.
//
// Contract: the System-1 judge (asoba/nehanda-decision-v2 fine-tune) must
// receive ONLY the explore agent's factual-conclusion synthesis — NOT the
// raw "Task: <task>" scaffolding and NOT the _packJudgeState bullet dump.
// The judge was trained on short factual-conclusion narratives, so a
// "Task:" prefix or the raw observation bullets corrupts the verdict.
//
// Code cites verified against v2/lib/controller.mjs before writing:
//   _judgeSufficiency            v2/lib/controller.mjs:380
//   SYNTHESIS_MAX_CHARS          v2/lib/controller.mjs:348
//   _truncateAtSentenceBoundary  v2/lib/controller.mjs:354
//   _packJudgeState              v2/lib/controller.mjs:125 (header 'Exploration Sufficiency Assessment')
//   gate conjunction             v2/lib/controller.mjs:415  (THETA_SUFF/THETA_CONT)
//   degraded-judge throw         v2/lib/controller.mjs:412  (LayaUnavailableError)
//   record()                     v2/lib/controller.mjs:931
// laya predict-override seam:   lib/laya.mjs:222 setLayaPredictOverride / :274 _predictOverride
// explore system prompt:        v2/lib/loop.mjs (runAgentLoop initial system message)
//
// Approach (hermetic): construct a bare Controller instance via
// Object.create(Controller.prototype) with just the fields _judgeSufficiency /
// _packJudgeState / record() read (records[], layaOpts{}, conversationId,
// sessionId, projectRoot) — no DB, no provider, no sidecar. Install a
// setLayaPredictOverride that CAPTURES the state string handed to the judge and
// returns a fixed sufficient/insufficient probability. Assert on the captured
// state string.
//
// Run: node --test --test-concurrency=1 tests/unit/issue79-synthesis-judge_input_behavioral.mjs

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { Controller } from '../../v2/lib/controller.mjs'
import { setLayaPredictOverride, clearLayaPredictOverride } from '../../lib/laya.mjs'

const TASK = 'Add a small utility module lib/duration_format.mjs exporting formatDurationMs(ms) that formats non-negative milliseconds into human-readable strings, and throws a RangeError for negative or non-finite inputs.'

// A substantive factual-conclusion synthesis (the shape the explore agent
// is now instructed to produce). Concrete module path, consumer, test
// runner/location, then the settled-determination closing lines.
const SYNTHESIS = 'Determination complete. The module belongs in lib/duration_format.mjs (lib/ is the module home). lib/compact.mjs already imports formatDurationMs from lib/duration_format.mjs, so lib/compact.mjs is the single consumer to satisfy. The project runs unit tests with the built-in node:test runner and stores them in tests/unit/, so the unit tests for zero, sub-second, seconds, minutes, and invalid inputs go in tests/unit/ next to the existing behavioral tests. All sources have been located and cross-checked against each other. The evidence is complete and self-consistent.'

// Minimal evidence items shaped like explore observations (tool/args/result).
const EVIDENCE = [
  { tool: 'glob', args: { pattern: 'lib/*.mjs' }, result: { is_error: false, content: 'lib/anthropicHeaders.mjs lib/app.mjs lib/compact.mjs lib/sdlc-evidence.mjs lib/kev.mjs lib/laya.mjs' } },
  { tool: 'grep', args: { pattern: 'formatDurationMs' }, result: { is_error: false, content: 'lib/compact.mjs:12:function formatDurationMs(ms) { return ms + "ms" }' } },
  { tool: 'read', args: { file_path: 'lib/compact.mjs' }, result: { is_error: false, content: 'import { formatDurationMs } from "./duration_format.mjs"\nexport function x() { return formatDurationMs(1000) }' } },
]

function makeControllerFixture() {
  const c = Object.create(Controller.prototype)
  c.records = []
  c.layaOpts = { timeoutMs: 3000 }
  c.conversationId = 'conv-79'
  c.sessionId = 'sess-79'
  c.projectRoot = null
  return c
}

// Capture the state string that reaches the judge via the laya predict-override.
let capturedState = null
function installCapture({ sufficient } = { sufficient: 0.8 }) {
  setLayaPredictOverride(async (full, questions) => {
    capturedState = full
    // Return a deterministic noul answer vector the judge will read.
    const answers = {
      sufficient: { type: 'noul', noul: sufficient },
      further_utility: { type: 'noul', noul: 1 - sufficient },
      missing_required: { type: 'noul', noul: 1 - sufficient },
      contradiction: { type: 'noul', noul: 0.0 },
    }
    return { answers }
  })
}

after(() => { clearLayaPredictOverride() })

test('AC-1: the synthesis is routed to the judge VERBATIM — no Task: prefix, no scaffolding', async () => {
  installCapture({ sufficient: 0.8 })
  const c = makeControllerFixture()
  await c._judgeSufficiency(TASK, EVIDENCE, SYNTHESIS)
  assert.ok(capturedState != null, 'judge was not invoked (predict override never fired)')
  // The judge must receive the synthesis itself, not the task framing.
  assert.ok(capturedState.includes(SYNTHESIS), 'judge state must carry the explore synthesis verbatim')
  // CRITICAL: no "Task: <task>" prefix may be prepended (the model rejects framing).
  assert.ok(!capturedState.startsWith('Task:'), 'judge state must NOT start with a "Task:" prefix (got: ' + String(capturedState).slice(0, 40) + ')')
  assert.ok(!capturedState.includes('Task: ' + TASK), 'judge state must NOT carry the raw task framing')
  // CRITICAL: no _packJudgeState scaffolding.
  assert.ok(!capturedState.startsWith('Exploration Sufficiency Assessment'),
    'judge state must NOT be the _packJudgeState bullet dump when a synthesis is present')
  assert.ok(!capturedState.includes('Evidence items ('),
    'judge state must NOT contain the "Evidence items (N):" scaffolding when a synthesis is present')
})

test('AC-6: no raw tool-call scaffolding ([glob]/[grep]/[read] bullets) reaches the judge when a synthesis is routed', async () => {
  installCapture({ sufficient: 0.8 })
  const c = makeControllerFixture()
  await c._judgeSufficiency(TASK, EVIDENCE, SYNTHESIS)
  assert.ok(capturedState != null, 'judge was not invoked')
  // The _packJudgeState bullets render as "- [glob] <source> (range): <basis>".
  // None of those bullet lines may be present when the synthesis path is taken.
  assert.ok(!/- \[(glob|grep|read)\] /.test(capturedState),
    'raw "[glob]/[grep]/[read]" observation bullets leaked into the judge state')
  assert.ok(!capturedState.includes('lib/compact.mjs (0:200)'),
    'raw path + range bullet from _packJudgeState leaked into the judge state')
})

test('AC-2: when no substantive synthesis is present, _judgeSufficiency falls back to _packJudgeState (existing behavior preserved)', async () => {
  installCapture({ sufficient: 0.2 })
  const c = makeControllerFixture()
  // No synthesis (empty) -> must use the existing _packJudgeState output.
  await c._judgeSufficiency(TASK, EVIDENCE, '')
  assert.ok(capturedState != null, 'judge was not invoked')
  assert.ok(capturedState.startsWith('Exploration Sufficiency Assessment'),
    'fallback path must still emit the _packJudgeState header (existing behavior)')
  assert.ok(capturedState.includes('Evidence items ('),
    'fallback path must still emit the Evidence items count line (existing behavior)')
})

test('AC-3: the deterministic floor is a separate required signal (not collapsed into the judge call)', async () => {
  const c = makeControllerFixture()
  assert.equal(typeof c._deterministicSufficiency, 'function', '_deterministicSufficiency must remain a method')
  const floor = c._deterministicSufficiency(TASK, EVIDENCE)
  assert.equal(typeof floor.ok, 'boolean', 'deterministic floor must return an ok boolean')
  assert.ok(Array.isArray(floor.missingTargets), 'deterministic floor must report missingTargets array')
  // The judge call and the floor are distinct code paths: the judge reads a
  // state string via laya.assessEvidence; the floor reads evidence directly.
  capturedState = null
  installCapture({ sufficient: 0.8 })
  await c._judgeSufficiency(TASK, EVIDENCE, SYNTHESIS)
  assert.ok(capturedState != null, 'judge path ran independently of the deterministic floor')
})

test('AC-4: degraded judge still fails loud (LayaUnavailableError) — the synthesis path must not silently pass', async () => {
  setLayaPredictOverride(async () => { throw new Error('laya sidecar degraded (simulated)') })
  const c = makeControllerFixture()
  await assert.rejects(
    async () => { await c._judgeSufficiency(TASK, EVIDENCE, SYNTHESIS) },
    (err) => {
      assert.equal(err.name, 'LayaUnavailableError', 'degraded judge must throw LayaUnavailableError (got: ' + (err && err.name) + ')')
      assert.ok(/Laya sufficiency check failed/i.test(err.message), 'error message must indicate the sufficiency check failed')
      return true
    },
  )
  clearLayaPredictOverride()
})

test('AC-5: the explore system prompt instructs the factual-conclusion template and bans negation-style status', async () => {
  // AC-5 is about the explore agent's instruction to synthesize. The explore
  // system prompt is produced in runAgentLoop (v2/lib/loop.mjs). Read the
  // module source directly (no import cycle) and assert the factual-conclusion
  // template is specified, framing/bullets are banned, and concrete established
  // facts (not negations) are required.
  const fs = await import('node:fs')
  const path = await import('node:path')
  const here = new URL('.', import.meta.url).pathname
  const loopPath = path.resolve(here, '../../v2/lib/loop.mjs')
  const src = fs.readFileSync(loopPath, 'utf8')
  const promptLine = src.split('\n').find((l) => l.includes('Explore the workspace for evidence relevant'))
  assert.ok(promptLine, 'explore system prompt line not found in v2/lib/loop.mjs')
  // (a) Single plain-prose factual-determination paragraph instruction.
  assert.ok(/single plain-prose paragraph/i.test(promptLine),
    'explore prompt must instruct a single plain-prose factual-determination paragraph')
  // (b) The exact factual-conclusion template shape must be specified.
  assert.ok(/Determination complete\./.test(promptLine),
    'explore prompt must specify the "Determination complete." factual-conclusion template')
  // (b2) Evidence-grounding instruction: each finding must be tied to its source
  //      via the verb "confirms" (the probe-proven lever that moves the judge).
  assert.ok(/using the verb "confirms"/.test(promptLine),
    'explore prompt must instruct grounding each finding in its source using the verb "confirms"')
  assert.ok(/grounds that finding in the specific source you inspected/i.test(promptLine),
    'explore prompt must instruct grounding each finding in the specific inspected source')
  // (b3) Settled present/missing closing line: the synthesis must state explicitly
  //      whether the required facts are present or absent (probe-proven).
  assert.ok(/"nothing required for this task is missing"/.test(promptLine),
    'explore prompt must instruct an explicit "nothing required for this task is missing" present-closing')
  assert.ok(/name the specific required evidence that is still missing/i.test(promptLine),
    'explore prompt must instruct naming the specific missing evidence in the absent-closing')
  // (c) Framing / bullets / labels / unresolved-sections must be banned.
  assert.ok(/no bullet lists/i.test(promptLine),
    'explore prompt must explicitly ban bullet lists')
  assert.ok(/no "Task:" prefix/i.test(promptLine),
    'explore prompt must explicitly ban a "Task:" prefix in the conclusion')
  assert.ok(/no "Conclusion:" label/i.test(promptLine),
    'explore prompt must explicitly ban a "Conclusion:" label')
  // (c2) Raw tool-output / observation-bullet ban (probe: raw dumps hurt the verdict).
  assert.ok(/no "\- \[glob\]\/\[grep\]\/\[read\]/.test(promptLine),
    'explore prompt must explicitly ban pasting "- [glob]/[grep]/[read]" observation lines into the synthesis')
  assert.ok(/Never paste raw tool output/i.test(promptLine),
    'explore prompt must explicitly instruct never pasting raw tool output into the synthesis')
  // (d) Concrete established facts over repeated negations.
  assert.ok(/do not write|do not use|state concrete established facts|instead of repeated negation/i.test(promptLine),
    'explore prompt must instruct stating concrete established facts rather than repeated negations ("does not exist"/"0 matches")')
})

test('AC-7: a synthesis longer than SYNTHESIS_MAX_CHARS is truncated at a sentence boundary and the judge state carries NO trailing ellipsis', async () => {
  installCapture({ sufficient: 0.8 })
  const c = makeControllerFixture()

  // A synthesis well beyond SYNTHESIS_MAX_CHARS (800): many complete sentences
  // followed by a long tail that will be cut.
  const longSynthesis =
    'Determination complete. ' +
    'The module belongs in lib/duration_format.mjs and lib/compact.mjs is the single consumer. ' +
    'Unit tests go in tests/unit/ next to the existing behavioral tests. ' +
    'All relevant files have been inspected. ' +
    'The repository uses ESM modules throughout with a consistent naming convention. ' +
    'The existing stub at lib/compact.mjs is a placeholder that needs replacement. ' +
    'The test file tests/unit/issue66-e2e-duration-feature_behavioral.mjs already contains the specification. ' +
    'The formatting logic must handle edge cases such as zero, sub-second, and multi-minute durations. ' +
    'Negative or non-finite inputs must throw a RangeError. ' +
    'The implementation should follow the existing code style with no external dependencies. ' +
    'All sources have been located and cross-checked against each other. ' +
    'The evidence is complete and self-consistent. ' +
    'This trailing sentence should be cut because it exceeds the training median length. ' +
    'And another trailing sentence that the cap must remove entirely. ' +
    'Yet another trailing sentence to guarantee the cut lands on a real boundary.'

  const maxChars = Controller.SYNTHESIS_MAX_CHARS
  await c._judgeSufficiency(TASK, EVIDENCE, longSynthesis)
  assert.ok(capturedState != null, 'judge was not invoked')

  // 1) No "Task:" framing prefix.
  assert.ok(!capturedState.startsWith('Task:'), 'truncated judge state must NOT start with a "Task:" prefix')
  assert.ok(!capturedState.includes('Task: ' + TASK), 'truncated judge state must NOT carry the raw task framing')

  // 2) No trailing ellipsis — the sentence-boundary cap must end cleanly.
  assert.ok(!capturedState.endsWith('…'), 'truncated judge state must NOT end with a trailing ellipsis "…"')
  assert.ok(!capturedState.endsWith(' ...'), 'truncated judge state must NOT end with a trailing "..."')

  // 3) The truncation actually shortened the synthesis: capturedState is the
  //    synthesis (no task prefix), so it must be bounded to SYNTHESIS_MAX_CHARS
  //    plus a tiny sentence-boundary slack. It must NOT be the full long string.
  assert.ok(capturedState.length < longSynthesis.length,
    'judge state must be the truncated synthesis, not the full ' + longSynthesis.length + '-char input')
  const slack = 120
  assert.ok(capturedState.length <= maxChars + slack,
    'truncated judge state must be bounded to SYNTHESIS_MAX_CHARS (' + maxChars + ') + slack (got ' + capturedState.length + ' chars)')

  // 4) It ends on a complete sentence boundary (a period) — the cut is clean.
  assert.ok(/\.\s*$/.test(capturedState),
    'truncated judge state must end on a complete sentence boundary (period) (got tail: ' + JSON.stringify(capturedState.slice(-40)) + ')')

  // 5) The settled-determination opening is preserved at the head.
  assert.ok(capturedState.startsWith('Determination complete.'),
    'truncated judge state must preserve the "Determination complete." opening')
})

test('AC-8: the winning synthesis shape (grounded facts + explicit present/missing) passes S02 and fails S01 on the live judge', async () => {
  // Behavioral validation of the AC-5 prompt calibration. The two syntheses
  // below are exactly the probe-validated winning shapes for the two real
  // issue-66 states:
  //   S02 (label=True):  suff=0.6463, missing_required=0.2921 -> PASS (>=0.6)
  //   S01 (label=False): suff=0.0201, missing_required=0.9764 -> FAIL (<0.6)
  // The winning shape is: opens with "Determination complete.", grounds each
  // finding in its source via the verb "confirms", and closes with an explicit
  // present/missing settled line. It does NOT inline raw grep/read excerpts
  // (the probe showed that lowers the score) and does NOT use _packJudgeState
  // framing.
  const WINNING_S02 = 'Determination complete. The collected evidence confirms the facts required to author lib/duration_format.mjs: the package.json read confirms the repo is the @asobacloud/nehanda ESM package (type:module) with a test:unit:issue66 runner that serially invokes the tests/unit/issue66-*_behavioral.mjs files, and the lib/ grep confirms existing formatting helpers (lib/modelDiscovery.mjs returns human-readable KB/MB/GB strings). Both required facts are present in the evidence, so nothing required for this task is missing.'
  const WINNING_S01 = 'Determination complete. The collected evidence does not confirm the facts required to author lib/duration_format.mjs: the reads confirm only lib/version.mjs and lib/anthropicHeaders.mjs were captured, and none of them confirms the package.json manifest, the test:unit:issue66 runner wiring, or any existing formatting helper. The module-location and formatting facts are not present in the evidence, so required evidence for this task is missing.'

  const url = 'http://127.0.0.1:8008/v1/systemone'
  async function score(synthesis) {
    const body = JSON.stringify({
      state: synthesis,
      questions: {
        sufficient: {
          type: 'noul',
          instructions: 'Is the current evidence set sufficient to answer?',
          criteria: { true: 'the evidence set contains everything needed to answer the task', false: 'required evidence is still missing to answer the task' },
        },
        missing_required: {
          type: 'noul',
          instructions: 'Is required evidence still missing?',
          criteria: { true: 'evidence required to answer the task is still missing', false: 'no required evidence is missing' },
        },
      },
      model: 'multilingual',
    })
    const resp = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
    if (!resp.ok) throw new Error('judge ' + resp.status)
    const data = await resp.json()
    return { suff: data.answers.sufficient.noul, miss: data.answers.missing_required.noul }
  }

  let s02, s01
  try {
    s02 = await score(WINNING_S02)
    s01 = await score(WINNING_S01)
  } catch (e) {
    console.log('skip AC-8: judge not reachable at ' + url + ' (' + e + ')')
    return
  }
  // S02: the genuinely-sufficient state must be deemed sufficient by the judge.
  assert.ok(s02.suff >= 0.6 && s02.miss < 0.6,
    'S02 winning synthesis must PASS the gate (suff>=0.6 and missing<0.6); got suff=' + s02.suff.toFixed(4) + ' miss=' + s02.miss.toFixed(4))
  // S01: the genuinely-insufficient state must be deemed insufficient by the judge.
  assert.ok(s01.suff < 0.6,
    'S01 winning synthesis must FAIL the gate (suff<0.6); got suff=' + s01.suff.toFixed(4))
  // The framing must discriminate: the gap must be substantial.
  assert.ok((s02.suff - s01.suff) >= 0.5,
    'winning framing must separate the states (S02-S01 gap); got ' + (s02.suff - s01.suff).toFixed(4))
})