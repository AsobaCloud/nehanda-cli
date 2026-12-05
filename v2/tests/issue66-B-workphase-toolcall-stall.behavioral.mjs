import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, closeStore } from '../../lib/store.mjs'
import { Controller } from '../lib/controller.mjs'
import { shutdownLaya } from '../../lib/laya_sidecar.mjs'

test.after(shutdownLaya)

function scriptedProvider(turns) {
  const requests = []
  const toolChoices = []
  return {
    requests,
    toolChoices,
    setObserver() {},
    async invoke(args) {
      requests.push(args.messages)
      toolChoices.push(args.toolChoice)
      const turn = turns[requests.length - 1] || turns[turns.length - 1]
      return Object.assign({ content: null, reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null }, turn)
    },
  }
}

function project(phase) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda66B-'))
  const file = path.join(dir, 'session.db')
  const db = openStore(file)
  db.prepare('INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, ?)').run('run', dir, phase)
  const cleanup = () => { closeStore(file); fs.rmSync(dir, { recursive: true, force: true }) }
  return { dir, db, cleanup }
}

// ── Work phase re-prompts on a prose (no-tool-call) response ─────────────────
// Live E2E stalled in create_issue: the model returned a grounded issue mapping
// in prose with no structured tool call, and runWorkPhase returned false after a
// single turn. The phase must re-prompt the model to emit the required tool.

test('Given create_issue and a model that first returns prose with no tool call, when the work phase runs, then it re-prompts and the subsequent UseIssue call advances to create_tests', async () => {
  const { dir, db, cleanup } = project('create_issue')
  try {
    const provider = scriptedProvider([
      { content: 'Title: Missing sharing authorization. Observed: no license metadata. Expected: clear ownership. Evidence: MAP.md. I will proceed to generate the tool call.' },
      { content: null, toolCalls: [{ id: 'c1', name: 'UseIssue', arguments: JSON.stringify({ existingNumber: 1, title: 'Missing sharing authorization', observed: 'no license metadata', expected: 'clear ownership', evidence: ['MAP.md'], acceptance: ['owner approval recorded'] }) }] },
      { content: 'Now in create_tests; awaiting the next phase.' },
    ])
    const githubRunner = async (input) => input && input.number != null
      ? { stdout: JSON.stringify({ number: input.number, title: 'Missing sharing authorization', body: 'observed/expected', url: 'http://x/1' }) }
      : { stdout: '{}' }
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir, github: githubRunner })
    await controller.continueWorkflow('share normalized data')
    assert.ok(provider.requests.length >= 2, 'work phase must re-prompt after a no-tool-call response; calls=' + provider.requests.length)
    assert.equal(controller.phase, 'create_tests', 'phase must advance to create_tests after the tool call; got ' + controller.phase)
  } finally { cleanup() }
})

test('Given create_issue and a model that emits the tool call on the first turn, when the work phase runs, then it advances without a re-prompt', async () => {
  const { dir, db, cleanup } = project('create_issue')
  try {
    const provider = scriptedProvider([
      { content: null, toolCalls: [{ id: 'c1', name: 'UseIssue', arguments: JSON.stringify({ existingNumber: 1, title: 't', observed: 'o', expected: 'e', evidence: ['MAP.md'], acceptance: ['a'] }) }] },
      { content: 'In create_tests now.' },
    ])
    const gr = async (input) => input && input.number != null ? { stdout: JSON.stringify({ number: input.number, title: 't', body: 'b', url: 'u' }) } : { stdout: '{}' }
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir, github: gr })
    await controller.continueWorkflow('task')
    assert.ok(provider.requests.length >= 2, 'create_issue must advance on the first-turn tool call; calls=' + provider.requests.length)
    assert.equal(controller.phase, 'create_tests')
  } finally { cleanup() }
})

test('Given a cancelled work phase, when continueWorkflow runs, then it stops without advancing and without throwing', async () => {
  const { dir, db, cleanup } = project('create_issue')
  try {
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider: { setObserver() {}, async invoke() { controller.cancelRequested = true; return { content: 'prose', reasoning: null, toolCalls: [], completion: 'stop', usage: null, error: null } } }, cwd: dir, projectRoot: dir, github: async () => ({ stdout: '{}' }) })
    await controller.continueWorkflow('task')
    assert.equal(controller.phase, 'create_issue', 'cancelled phase must not advance; got ' + controller.phase)
  } finally { cleanup() }
})

test('Given create_issue and a tool call whose execution errors, when the work phase runs, then the error is surfaced and the phase does not advance', async () => {
  const { dir, db, cleanup } = project('create_issue')
  try {
    const shown = []
    const provider = scriptedProvider([
      { content: null, toolCalls: [{ id: 'c1', name: 'UseIssue', arguments: JSON.stringify({ existingNumber: 1, title: 't', observed: 'o', expected: 'e', evidence: ['MAP.md'], acceptance: ['a'] }) }] },
      { content: 'still blocked' },
    ])
    // runner returns an identity-mismatched issue so getIssue throws -> is_error
    const gr = async (input) => input && input.number != null ? { stdout: JSON.stringify({ number: 999, title: 'x', body: 'y' }) } : { stdout: '{}' }
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir, github: gr, onMessage: t => shown.push(t) })
    await controller.continueWorkflow('task')
    assert.equal(controller.phase, 'create_issue', 'errored tool must not advance the phase; got ' + controller.phase)
    assert.ok(shown.length >= 1, 'the tool error must be surfaced to the operator')
  } finally { cleanup() }
})
test('Given create_tests and a model that first issues a successful read (no finishing tool), when the work phase runs, then it returns without advancing and keeps the phase for retry', async () => {
  const { dir, db, cleanup } = project('create_tests')
  try {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# rules\n')
    const provider = scriptedProvider([
      { content: null, toolCalls: [{ id: 'r1', name: 'Read', arguments: JSON.stringify({ path: path.join(dir, 'AGENTS.md') }) }] },
      { content: 'need to run tests next' },
    ])
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir, github: async () => ({ stdout: '{}' }) })
    await controller.continueWorkflow('task')
    assert.equal(controller.phase, 'create_tests', 'a non-finishing read must not advance the phase; got ' + controller.phase)
  } finally { cleanup() }
})

// ── Evidence-based forcing: retry uses tool_choice, not just a prose re-prompt ──
// Grounded in OpenAI structured-outputs ("no need for strongly worded prompts") +
// Anthropic tool-use (tool_choice forces the tool) + a direct probe of the
// configured provider confirming tool_choice:"required" and forced-function both
// return valid tool_calls. The retry must force the phase's finishing tool.

test('Given create_issue and a prose first turn, when the work phase re-prompts, then the retry forces tool_choice required (UseIssue or DraftIssue)', async () => {
  const { dir, db, cleanup } = project('create_issue')
  try {
    const provider = scriptedProvider([
      { content: 'Title: X. Observed: Y. Expected: Z. I will now emit the tool call.' },
      { content: null, toolCalls: [{ id: 'c1', name: 'UseIssue', arguments: JSON.stringify({ existingNumber: 1, title: 'X', observed: 'Y', expected: 'Z', evidence: ['MAP.md'], acceptance: ['a'] }) }] },
      { content: 'advanced' },
    ])
    const githubRunner = async (input) => input && input.number != null
      ? { stdout: JSON.stringify({ number: input.number, title: 'X', body: 'b', url: 'http://x/1' }) }
      : { stdout: '{}' }
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir, github: githubRunner })
    await controller.continueWorkflow('task')
    assert.ok(provider.toolChoices.length >= 2, 'retry must occur; calls=' + provider.toolChoices.length)
    assert.deepEqual(provider.toolChoices[1], { type: 'required' }, 'create_issue retry must force any tool; got ' + JSON.stringify(provider.toolChoices[1]))
    assert.equal(controller.phase, 'create_tests')
  } finally { cleanup() }
})

test('Given planning and a prose first turn, when the work phase re-prompts, then the retry forces the SubmitPlan function tool_choice', async () => {
  const { dir, db, cleanup } = project('planning')
  try {
    const provider = scriptedProvider([
      { content: 'I will present the plan now.' },
      { content: null, toolCalls: [{ id: 'p1', name: 'SubmitPlan', arguments: JSON.stringify({ title: 't', files: ['a'], functions: ['f'], scenarios: [{ given: 'g', when: 'w', then: 't' }], testMapping: ['m'] }) }] },
      { content: 'advanced' },
    ])
    const controller = new Controller({ db, conversationId: 'run', sessionId: 'sess', provider, cwd: dir, projectRoot: dir })
    controller.ask = async () => 'yes'
    await controller.continueWorkflow('task')
    assert.ok(provider.toolChoices.length >= 2, 'retry must occur; calls=' + provider.toolChoices.length)
    assert.deepEqual(provider.toolChoices[1], { type: 'function', function: { name: 'SubmitPlan' } }, 'planning retry must force SubmitPlan; got ' + JSON.stringify(provider.toolChoices[1]))
    // planning→implement legitimately requires a verified issue + RED evidence (not
    // seeded here), so the phase stays planning; the plan is still recorded.
    const plan = db.prepare("SELECT detail FROM events WHERE conversation_id='run' AND event_type='v2_plan' ORDER BY id DESC LIMIT 1").get()
    assert.ok(plan, 'the forced SubmitPlan call must record a plan')
    assert.equal(controller.phase, 'planning', 'phase stays planning until prerequisites are met; got ' + controller.phase)
  } finally { cleanup() }
})
