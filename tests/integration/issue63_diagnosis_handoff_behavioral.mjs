// #63: production OpenAI-compatible workflow, external inference transport replaced only.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { openStore, closeStore } from '../../lib/store.mjs'
import { runUserTurn } from '../../lib/orchestrate.mjs'
import { setLayaPredictOverride, clearLayaPredictOverride } from '../../lib/laya.mjs'
import { startMockLlmServer, makeOpenAiToolCallChunks, makeOpenAiTextChunks } from '../fixtures/mockLlmServer.mjs'

test('D1/D3/D7: all explored artifacts are summarized and their findings reach synthesis; natural diagnosis advances', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue63-'))
  const cwd = path.join(dir, 'project'); fs.mkdirSync(path.join(cwd, 'src'), {recursive:true})
  fs.writeFileSync(path.join(cwd,'src/boundary.mjs'), 'export function checkBoundary(value) { return value > 100 }\n')
  fs.writeFileSync(path.join(cwd,'src/caller.mjs'), 'import { checkBoundary } from "./boundary.mjs"\nexport const run = (v) => checkBoundary(v)\n')
  const dbPath = path.join(dir,'phase.db'); const db = openStore(dbPath)
  const cid = 'issue63-conv', sid = 'issue63-session'
  db.prepare("INSERT INTO conversations(id, project_dir, phase) VALUES (?, ?, 'idle')").run(cid,cwd)
  db.prepare('INSERT INTO sessions(session_id, conversation_id) VALUES (?, ?)').run(sid,cid)
  setLayaPredictOverride(async (text) => ({answers:{sufficient:{noul:String(text).startsWith('Exploration Sufficiency Assessment') ? .95 : .05},missing_required:{noul:.01},contradiction:{noul:.01},further_utility:{noul:.1},causal_influence:{noul:.9},supports_evidence:{noul:.9},relevance:{noul:.9}}}))
  const mock = await startMockLlmServer()
  const task = 'Fix checkBoundary in src/boundary.mjs to accept 100 and check callers'
  const findings = ['Glob finding: caller and boundary modules exist.', 'Grep finding: the caller invokes checkBoundary directly.', 'Read finding: strict comparison rejects the inclusive boundary.']
  const report = '## Observed Behavior\ncheckBoundary rejects 100.\n## Expected Behavior\ncheckBoundary should accept 100.\n## Root Cause\nA strict greater-than comparison excludes the boundary.\n## Evidence\nThe comparison in src/boundary.mjs and the call in src/caller.mjs explain the discrepancy.'
  mock.queueResponse(makeOpenAiToolCallChunks('Glob',{pattern:'src/*.mjs'}))
  mock.queueResponse(makeOpenAiToolCallChunks('Grep',{pattern:'checkBoundary',output_mode:'content'}))
  mock.queueResponse(makeOpenAiToolCallChunks('Read',{file_path:'src/boundary.mjs'}))
  mock.queueResponse(makeOpenAiTextChunks('Exploration complete.'))
  for (const finding of findings) mock.queueResponse(makeOpenAiTextChunks(finding))
  mock.queueResponse(makeOpenAiTextChunks(report))
  mock.queueResponse(makeOpenAiTextChunks('Issue generation deliberately stopped after diagnosis.'))
  const rt = {sessionId:sid,conversationId:cid,cwd,runtimeDbPath:dbPath,settings:{permissions:{defaultMode:'default'},resource_limits:{max_diagnose_requests:4},model_config:{provider:'openai_compatible',custom_model_name:'test',base_url:mock.baseUrl,api_key:'test'}}}
  const logs=[]
  try {
    await runUserTurn(db,rt,task,{println:m=>logs.push(m),write:()=>{},ask:async()=> 'y'})
    const requests = mock.requests.filter(r=>r.url.includes('/chat/completions'))
    const diagnosisIndex = requests.findIndex(r=>JSON.stringify(r.body.messages).includes('DIAGNOSE:'))
    assert.ok(diagnosisIndex >= 0, `Synthesis was not dispatched: ${logs.join('\n')}`)
    const diag = JSON.stringify(requests[diagnosisIndex].body.messages)
    assert.equal(diagnosisIndex,7,'All three successful artifact results must receive summarization calls before synthesis')
    assert.ok(diag.includes(task),'Original task must reach synthesis')
    for (const finding of findings) assert.ok(diag.includes(finding),`Missing synthesis finding: ${finding}`)
    const phases = db.prepare("SELECT detail FROM events WHERE conversation_id=? AND event_type='phase' ORDER BY id").all(cid).map(r=>r.detail)
    assert.ok(phases.includes('create_issue'),'Valid natural diagnosis must advance without operator intervention')
  } finally { await mock.close(); clearLayaPredictOverride(); closeStore(dbPath); fs.rmSync(dir,{recursive:true,force:true}) }
})
