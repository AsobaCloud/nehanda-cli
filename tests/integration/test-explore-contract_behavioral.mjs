/** Revised Explore contract AC-1..8. Real tools, SQLite and orchestrator; only inference is controlled. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fixture, layaAnswers, yesIo } from '../fixtures/sdlcAcceptance.mjs'
import { executeBuiltinTool } from '../../lib/tools.mjs'
import { exploreGateOpenAICompat } from '../../lib/orchestrate.mjs'
import { getPhase } from '../../lib/workflow.mjs'
import { setLayaPredictOverride, clearLayaPredictOverride } from '../../lib/laya.mjs'
import { openStore, closeStore } from '../../lib/store.mjs'

function observations(f) {
  return f.db.prepare("SELECT id,content,entities_json,provenance FROM memories WHERE conversation_id=? AND provenance='explore_tool'").all(f.cid)
}
function put(f, name, content) {
  const target = path.join(f.cwd, name)
  fs.mkdirSync(path.dirname(target), {recursive:true})
  fs.writeFileSync(target, content)
}
async function read(f, name, extra={}) {
  return executeBuiltinTool(f.db,f.rt,'Read',{file_path:name,...extra},yesIo)
}
function control(t, label, phase='explore') {
  const f=fixture(label,phase)
  setLayaPredictOverride(async()=>layaAnswers(0.05))
  t.after(()=>{clearLayaPredictOverride();f.close()})
  return f
}

test('AC-2/7: complete returned Read ranges survive in Jev; repeated unchanged range does not duplicate', async t=>{
  const f=control(t,'complete-ranges')
  const text=Array.from({length:100},(_,i)=>`record ${i}: ${'measurement '.repeat(12)}`).join('\n')+'\nLATE_DECISIVE_OBSERVATION\n'
  const name='normalized/site.csv'
  put(f,name,text)
  const a=await read(f,name,{offset:0,limit:60})
  const b=await read(f,name,{offset:60,limit:60})
  assert.equal(a.is_error,false);assert.equal(b.is_error,false)
  assert.ok(a.content.length>1000 && b.content.length>1000)
  assert.match(b.content,/LATE_DECISIVE_OBSERVATION/)
  const before=observations(f)
  await read(f,'./'+name,{offset:0,limit:60})
  assert.deepEqual(observations(f),before,'unchanged range must not be ingested twice')
  for(const result of [a,b]){
    const row=before.find(r=>r.content===result.content)
    assert.ok(row,'Jev must preserve complete returned observation, not a prefix')
    assert.ok(JSON.stringify(row.entities_json).includes('site.csv'),'source identity must be retained')
  }
})

for(const [name, bytes] of [
  ['normalized/site.parquet',Buffer.concat([Buffer.from('PAR1'),Buffer.from([0,255,254,128,0,10]),Buffer.from('PAR1')])],
  ['encoders.pkl',Buffer.from([0x80,0x04,0x95,0,0,0,0xff,0xfe,0x2e])],
  ['normalized/opaque.dat',Buffer.from([0,255,254,128,0,10,0,0])],
]){
  for(const phase of ['explore','idle']) test(`AC-8: ${phase} Read identifies binary ${name} without decoding raw bytes`,async t=>{
    const f=control(t,`binary-${phase}-${path.basename(name)}`,phase)
    put(f,name,bytes)
    const result=await read(f,name)
    assert.doesNotMatch(result.content,/\uFFFD|\u0000/,'raw binary must not be injected into model context')
    assert.match(result.content,/binary|unsupported|schema|metadata|inspect|format/i,'response must identify unsupported format or describe format-aware inspection')
    assert.ok(!observations(f).some(r=>/[\uFFFD\u0000]/.test(r.content)))
    put(f,'normalized/control.csv','timestamp,power\n2024-01-01,42\n')
    const text=await read(f,'normalized/control.csv')
    assert.equal(text.is_error,false);assert.match(text.content,/2024-01-01,42/)
  })
}

test('AC-2/4/5: persisted Jev observations alone support Explore convergence without model summarization',async t=>{
  const f=control(t,'jev-handoff')
  put(f,'normalized/plant.csv',Array.from({length:80},(_,i)=>`${i},${'sample '.repeat(20)}`).join('\n')+'\nTAIL_DECISIVE_FACT,42\n')
  const result=await read(f,'normalized/plant.csv')
  assert.equal(result.is_error,false)
  assert.match(result.content,/TAIL_DECISIVE_FACT/)
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM transcript_entries WHERE session_id=? AND entry_type='tool_result'").get(f.sid).n,0,'no transcript fallback populated by this direct tool fixture')
  closeStore(f.dbPath)
  f.db=openStore(f.dbPath)
  setLayaPredictOverride(async()=>{ throw new Error('Explore completion must not invoke Laya') })
  f.rt._lastPhaseMeta = { phase: 'explore', finishReason: 'stop', pendingToolCalls: 0 }
  const accepted = await exploreGateOpenAICompat(f.db, f.rt, yesIo, 'openai_compatible', null, null, 'Which datasets can researchers reuse?')
  assert.equal(accepted,true,'persisted Jev evidence must support convergence without transcript copies')
  assert.equal(getPhase(f.db,f.cid),'diagnose')
  assert.ok(observations(f).some(r=>r.content===result.content),'complete source is still durably available to Diagnose')

})

