import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { diagnoseGate, buildSystemPrompt } from '../../lib/orchestrate.mjs'
import { closeStore, openStore } from '../../lib/store.mjs'
import { loadInstructions } from '../../lib/instructions.mjs'
import { getPhase } from '../../lib/workflow.mjs'

const phaseRegistration = `[Phase: DIAGNOSE]
[Trigger Condition: phase_continue]
[Registration Token: 9c82489f]
[Context Injection: Context files detected]
Loading rank-ordered source records from semantic block isolation:

    1. Match verification: textual boundary verification before continuation.`

async function submitDiagnosis(t, text, { finishReason = 'stop', publication = true } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'issue63-registration-'))
  const dbPath = join(cwd, 'runtime.db')
  const db = openStore(dbPath)
  t.after(() => {
    closeStore(dbPath)
    rmSync(cwd, { recursive: true, force: true })
  })
  const conversationId = 'issue63'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'diagnose')").run(conversationId, cwd)
  const rt = { conversationId, cwd, _lastPhaseMeta: { phase: 'diagnose', finishReason } }
  const displayed = []
  const io = {
    async publishDiagnosis(text) {
      assert.equal(getPhase(db, conversationId), 'diagnose')
      assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE event_type = 'diagnosis_recorded'").get().n, 0)
      if (!publication) return false
      displayed.push(text)
      return true
    },
    println: text => displayed.push(text),
  }
  const advanced = await diagnoseGate(db, rt, io, text)
  const recorded = db.prepare("SELECT detail FROM events WHERE conversation_id = ? AND event_type = 'diagnosis_recorded'").get(conversationId)
  return { advanced, phase: getPhase(db, conversationId), recorded, displayed }
}

test('#63: a completed answer is not rejected by a formatting regex', async t => {
  const result = await submitDiagnosis(t, phaseRegistration)
  assert.equal(result.advanced, true)
  assert.equal(result.phase, 'create_issue')
  assert.equal(JSON.parse(result.recorded.detail).diagnosis, phaseRegistration)
  assert.ok(result.displayed.includes(phaseRegistration))
})

test('#63: a plain-language evidence synthesis is recorded and advances', async t => {
  const answer = 'The PVDAQ CSV is a sharing candidate. Its header and sample rows establish the schema, while redistribution terms remain unconfirmed. Sibaya is excluded as requested.'
  const result = await submitDiagnosis(t, answer)
  assert.equal(result.advanced, true)
  assert.equal(result.phase, 'create_issue')
  assert.equal(JSON.parse(result.recorded.detail).diagnosis, answer)
  assert.ok(result.displayed.includes(answer))
})

test('#63: Diagnose prompt excludes other phase mandates', () => {
  const prompt = buildSystemPrompt('/project', 'openai_compatible', 'model', 'diagnose', 'CORE WORKFLOW SENTINEL', null, null, { diagnoseInstructions: 'Use a Findings section.' })
  assert.match(prompt, /Use a Findings section/)
  assert.doesNotMatch(prompt, /CORE WORKFLOW SENTINEL|ISSUE WORKFLOW POLICY/)
})


test('#63: project Diagnose instructions are isolated from adjacent phases', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'issue63-instructions-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, 'AGENTS.md'), '# Workflow\n## Explore\nUSE_TOOLS\n## Diagnose\nUse Findings.\n### Evidence\nList sources.\n## Create Issue\nCREATE_ISSUE_NOW\n')
  const instructions = loadInstructions(cwd)
  assert.match(instructions.content, /USE_TOOLS/)
  assert.match(instructions.diagnoseInstructions, /Use Findings[\s\S]*List sources/)
  assert.doesNotMatch(instructions.diagnoseInstructions, /USE_TOOLS|CREATE_ISSUE_NOW/)
})

test('#63: cancelled publication retains Diagnose without recording a report', async t => {
  const result = await submitDiagnosis(t, 'Complete report', { publication: false })
  assert.equal(result.advanced, false)
  assert.equal(result.phase, 'diagnose')
  assert.equal(result.recorded, undefined)
})

test('#63: incomplete or empty inference never advances', async t => {
  for (const [text, finishReason] of [['partial report', 'length'], ['', 'stop']]) {
    const result = await submitDiagnosis(t, text, { finishReason })
    assert.equal(result.advanced, false)
    assert.equal(result.phase, 'diagnose')
    assert.equal(result.recorded, undefined)
  }
})
