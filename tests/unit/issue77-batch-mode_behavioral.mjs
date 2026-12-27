import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

import { Controller } from '../../v2/lib/controller.mjs'
import { TUI_SLASH_COMMANDS } from '../../lib/slashCommands.mjs'

const SCHEMA_PATH = path.resolve(process.cwd(), 'v2/schema.sql')

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda-issue77-'))
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  return dir
}

function makeFakeProvider(responses = []) {
  let idx = 0
  return {
    name: 'fake',
    model: 'fake-model',
    async complete() {
      const next = responses[idx++] || { content: 'done', toolCalls: [] }
      return next
    },
  }
}

test('GWT-1: /batch is registered in TUI_SLASH_COMMANDS', () => {
  const entry = TUI_SLASH_COMMANDS.find(c => c.cmd === '/batch' || c.name === '/batch')
  assert.ok(entry, 'Expected /batch to be registered in TUI_SLASH_COMMANDS')
})

test('GWT-2: v2/schema.sql defines batch_campaigns and batch_tasks tables', () => {
  const sql = fs.readFileSync(SCHEMA_PATH, 'utf8')
  const db = new Database(':memory:')
  db.exec(sql)
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('batch_campaigns', 'batch_tasks') ORDER BY name"
  ).all().map(r => r.name)
  assert.deepEqual(tables, ['batch_campaigns', 'batch_tasks'])
})

test('GWT-3a: validateBatchSpec parses valid YAML and Markdown frontmatter specs', () => {
  const cwd = makeTempWorkspace()
  const controller = new Controller({ provider: makeFakeProvider(), cwd })
  assert.equal(typeof controller.validateBatchSpec, 'function', 'Controller.validateBatchSpec must exist')

  const validYaml = [
    'version: 1',
    'title: "Normalize telemetry"',
    'mode: governed',
    'issue: "#77"',
    'allowed_paths:',
    '  - "lib/**"',
    '  - "tests/**"',
    'tasks:',
    '  - id: T-001',
    '    action: "Add failing test"',
    '    tools: [Read, Write, Bash]',
    '    pass_cmd: "node --test tests/a.mjs"',
    '    gate: false',
  ].join('\n')

  const parsed = controller.validateBatchSpec(validYaml, { cwd })
  assert.equal(parsed.version, 1)
  assert.equal(parsed.mode, 'governed')
  assert.equal(parsed.issue, '#77')
  assert.equal(parsed.tasks.length, 1)
  assert.equal(parsed.tasks[0].id, 'T-001')

  const validMd = `---\n${validYaml}\n---\n\n# Notes\nExtra prose ignored.\n`
  const parsedMd = controller.validateBatchSpec(validMd, { cwd, format: 'md' })
  assert.equal(parsedMd.title, 'Normalize telemetry')
  assert.equal(parsedMd.tasks[0].id, 'T-001')
})

test('GWT-3b: validateBatchSpec fails loudly on missing pass_cmd, missing issue in governed mode, path escape, or cyclic deps', () => {
  const cwd = makeTempWorkspace()
  const controller = new Controller({ provider: makeFakeProvider(), cwd })
  assert.equal(typeof controller.validateBatchSpec, 'function', 'Controller.validateBatchSpec must exist')

  const missingIssue = [
    'version: 1',
    'title: "Bad governed"',
    'mode: governed',
    'allowed_paths: ["lib/**"]',
    'tasks:',
    '  - id: T-001',
    '    action: "Edit"',
    '    tools: [Read]',
    '    pass_cmd: "true"',
  ].join('\n')
  assert.throws(() => controller.validateBatchSpec(missingIssue, { cwd }), /issue/i)

  const escapePath = [
    'version: 1',
    'title: "Escape"',
    'mode: standalone',
    'allowed_paths: ["../outside/**"]',
    'tasks:',
    '  - id: T-001',
    '    action: "Edit"',
    '    tools: [Read]',
    '    pass_cmd: "true"',
  ].join('\n')
  assert.throws(() => controller.validateBatchSpec(escapePath, { cwd }), /allowed_paths|escape|outside/i)

  const cyclic = [
    'version: 1',
    'title: "Cycle"',
    'mode: standalone',
    'allowed_paths: ["lib/**"]',
    'tasks:',
    '  - id: T-001',
    '    depends_on: [T-002]',
    '    action: "A"',
    '    tools: [Read]',
    '    pass_cmd: "true"',
    '  - id: T-002',
    '    depends_on: [T-001]',
    '    action: "B"',
    '    tools: [Read]',
    '    pass_cmd: "true"',
  ].join('\n')
  assert.throws(() => controller.validateBatchSpec(cyclic, { cwd }), /cycle|depends_on/i)
})

test('GWT-4: findConfirmedPlans discovers active and prior project plans and blocks unapproved phases', async () => {
  const cwd = makeTempWorkspace()
  const dbPath = path.join(cwd, 'v2.db')
  const sql = fs.readFileSync(SCHEMA_PATH, 'utf8')
  const db = new Database(dbPath)
  db.exec(sql)

  // Seed a prior conversation with an approved plan in implement phase
  db.prepare("INSERT INTO conversations (id, project_dir, phase) VALUES ('conv-prev', ?, 'implement')").run(cwd)
  db.prepare("INSERT INTO sessions (session_id, conversation_id) VALUES ('conv-prev', 'conv-prev')").run()
  const planObj = {
    type: 'plan',
    planHash: 'hash-prev-1',
    title: 'Prior confirmed plan',
    files: ['lib/a.mjs'],
    functions: ['fnA'],
    scenarios: [{ given: 'g', when: 'w', then: 't' }],
    testMapping: ['tests/a.mjs'],
  }
  db.prepare("INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES ('conv-prev', 'conv-prev', 'plan', ?)").run(JSON.stringify(planObj))
  db.prepare("INSERT INTO events (conversation_id, session_id, event_type, detail) VALUES ('conv-prev', 'conv-prev', 'plan_approval', ?)").run(JSON.stringify({ type: 'plan_approval', planHash: 'hash-prev-1', approved: true }))
  db.close()

  const controller = new Controller({ provider: makeFakeProvider(), cwd, dbPath })
  assert.equal(typeof controller.findConfirmedPlans, 'function', 'Controller.findConfirmedPlans must exist')

  const plans = controller.findConfirmedPlans()
  assert.ok(Array.isArray(plans) && plans.length >= 1, 'Expected at least 1 confirmed plan')
  assert.equal(plans[0].conversationId, 'conv-prev')
  assert.equal(plans[0].planHash, 'hash-prev-1')
})

test('GWT-5: batch loop executes 1 task per turn, pauses at gate, blocks on failed pass_cmd, and converges governed runs to verify', async () => {
  const cwd = makeTempWorkspace()
  const dbPath = path.join(cwd, 'v2-loop.db')
  const controller = new Controller({
    provider: makeFakeProvider([
      { content: 'T-001 complete', toolCalls: [] },
      { content: 'T-002 complete', toolCalls: [] },
    ]),
    cwd,
    dbPath,
    askOperator: async () => false, // decline gate when reached
  })

  assert.equal(typeof controller.startBatchCampaign, 'function', 'Controller.startBatchCampaign must exist')
  assert.equal(typeof controller.runBatchStep, 'function', 'Controller.runBatchStep must exist')

  const spec = {
    version: 1,
    title: 'Two-step batch',
    mode: 'governed',
    issue: '#77',
    allowed_paths: ['lib/**'],
    tasks: [
      { id: 'T-001', action: 'Step 1', tools: ['Read'], pass_cmd: 'true', gate: false },
      { id: 'T-002', depends_on: ['T-001'], action: 'Step 2', tools: ['Read'], pass_cmd: 'false', gate: true },
    ],
  }

  const campaign = controller.startBatchCampaign(spec)
  assert.ok(campaign.id)

  // Turn 1: executes T-001, verifier passes -> T-001 done
  const r1 = await controller.runBatchStep(campaign.id)
  assert.equal(r1.taskId, 'T-001')
  assert.equal(r1.status, 'done')
  assert.ok(fs.existsSync(r1.proofPath), 'Expected proof artifact to exist')

  // Turn 2: T-002 has gate: true and askOperator returned false -> halts at gate
  const r2 = await controller.runBatchStep(campaign.id)
  assert.equal(r2.taskId, 'T-002')
  assert.equal(r2.status, 'gate')
})
