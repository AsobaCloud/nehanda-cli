/**
 * #24 — documentation-backed System-1 runtime behavior.
 * Upstream SDK contract: https://pypi.org/project/laya/0.4.11/
 * The actual Node sidecar, Python worker, and Jev SQLite code execute. Only
 * the external SDK is substituted, to expose calls and inject controlled delays.
 * No hardware-specific latency target or model-accuracy assertion is imposed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const SDK = path.join(ROOT, 'tests/fixtures/laya-sdk-contract')
const PYTHON = [process.env.LAYA_PYTHON, process.env.PYTHON, 'python3', 'python'].filter(Boolean)
  .map(bin => spawnSync(bin, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }))
  .find(run => run.status === 0)?.stdout.trim()
const prelude = `
  import fs from 'node:fs'
  import { layaRequest, loadLaya, resetLayaSidecar, shutdownLaya } from './lib/laya_sidecar.mjs'
  const questions = { probe: { type: 'noul', instructions: 'Classify the probe.', criteria: {true:'positive probe',false:'negative probe'}, labels:{true:'A',false:'B'} } }
  const events = () => fs.existsSync(process.env.NEHANDA_LAYA_TEST_LOG) ? fs.readFileSync(process.env.NEHANDA_LAYA_TEST_LOG,'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse) : []
  const delay = ms => new Promise(resolve => setTimeout(resolve,ms))
  async function started(state) {
    for(let i=0;i<300;i++) {
      if(events().some(e => e.method==='work_start' && e.state===state)) return true
      await delay(10)
    }
    return false
  }
  const warm = await loadLaya(5000)
  if(!warm.ok || !warm.result?.loaded) throw new Error('Fixture warm-up failed: '+JSON.stringify(warm))
  let output
`
function runWorker(code, device, useDefault = false) {
  if (!PYTHON) throw new Error('Python interpreter required for actual sidecar contract')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nehanda-laya-contract-'))
  try {
    const log = path.join(dir, 'sdk.jsonl')
    const home = path.join(dir, 'home')
    fs.mkdirSync(path.join(home,'venv','bin'), { recursive: true })
    fs.writeFileSync(path.join(home,'.laya-ready'),'fixture')
    // Explicit LAYA_PYTHON is used for process execution. The provisioning marker
    // and path existence only isolate the dependency provisioning boundary.
    fs.writeFileSync(path.join(home,'venv','bin','python'),'fixture')
    const env = { ...process.env, LAYA_PYTHON: PYTHON, NEHANDA_HOME: home,
      NEHANDA_LAYA_TEST_LOG: log, PYTHONPATH: SDK, PYTHONDONTWRITEBYTECODE: '1',
      NEHANDA_TEST_AUTO_DEVICE: 'cpu', LAYA_TIMEOUT_MS: '3000' }
    if (useDefault) delete env.LAYA_TIMEOUT_MS
    delete env.LAYA_DEVICE
    if (device !== undefined) env.LAYA_DEVICE = device
    const child = spawnSync(process.execPath, ['--input-type=module','-e', prelude + `
      try { ${code} } finally { resetLayaSidecar() }
      console.log('CONTRACT_RESULT '+JSON.stringify(output))
    `], { cwd:ROOT, env, encoding:'utf8', timeout:20000, maxBuffer:4*1024*1024 })
    // An infrastructure/import failure is not a behavioral RED.
    if (child.status !== 0) throw new Error(`Worker test harness failed (${child.status}): ${child.error || child.stderr || child.stdout}`)
    const line = child.stdout.split('\n').find(s=>s.startsWith('CONTRACT_RESULT '))
    if (!line) throw new Error('Worker fixture returned no result: '+child.stdout)
    return { output:JSON.parse(line.slice('CONTRACT_RESULT '.length)),
      events:fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse), stderr:child.stderr }
  } finally { fs.rmSync(dir,{recursive:true,force:true}) }
}

for (const device of [undefined, 'cpu', 'cuda', 'mps', 'xpu']) {
  test(`LAYA-01: warm checkpoint reused; ${device ?? 'automatic'} device selection`, () => {
    const r = runWorker(`
      const a=await layaRequest('predict',{state:'positive',questions},2000)
      const b=await layaRequest('predict',{state:'negative',questions},2000)
      output={a,b}
    `,device)
    assert.equal(r.output.a.ok,true)
    assert.equal(r.output.b.ok,true)
    const loads=r.events.filter(e=>e.method==='load')
    assert.equal(loads.length,1,'checkpoint must remain resident for multiple requests')
    assert.equal(loads[0].requested_device ?? null,device ?? null,'explicit device overrides must reach the supported SDK; default remains automatic')
  })
}

test('LAYA-02: compatible states traverse the worker in a native batch, results retain input order', () => {
  const r=runWorker(`output=await layaRequest('predict_batch',{states:['positive','negative','positive'],questions},3000)`)
  assert.equal(r.output.ok,true,'worker must support native batch dispatch: '+JSON.stringify(r.output))
  const batches=r.events.filter(e=>e.method==='predict_batch')
  assert.equal(batches.length,1,'one compatible batch, not three sequential forward calls')
  assert.deepEqual(batches[0].states,['positive','negative','positive'])
  assert.deepEqual(r.output.result.map(item=>(item.answers??item).probe.noul),[.9,.1,.9])
  assert.equal(r.events.filter(e=>e.method==='predict_start' && ['positive','negative'].includes(e.state)).length,0)
})

test('LAYA-03: healthy warm inference is not rejected by the old universal deadline', () => {
  const r=runWorker(`output=await layaRequest('predict',{state:'__busy__',questions})`,undefined,true)
  assert.equal(r.output.ok,true,'a valid controlled warm prediction must not fail at the old 250ms default')
})

test('LAYA-03a: an otherwise healthy queued request receives its own service deadline', () => {
  const r=runWorker(`
    const first=layaRequest('predict',{state:'__busy__',questions},2000)
    const entered=await started('__busy__')
    const second=layaRequest('predict',{state:'positive',questions:{...questions,extra:questions.probe}},250)
    output={entered,first:await first,second:await second}
  `)
  assert.equal(r.output.entered,true,'fixture must place the first prediction in service')
  assert.equal(r.output.first.ok,true)
  assert.equal(r.output.second.ok,true,'queue wait must not consume the next inference deadline')
})

test('LAYA-03b: timed-out inference cannot leave a stale backlog blocking healthy work', () => {
  const r=runWorker(`
    const expired=await layaRequest('predict',{state:'__timeout__',questions},150)
    const next=await layaRequest('predict',{state:'positive',questions},1000)
    const later=await layaRequest('predict',{state:'negative',questions},1000)
    output={expired,next,later}
  `)
  assert.equal(r.output.expired.ok,false,'deliberately expired work must be reported as failed')
  assert.match(r.output.expired.error,/timeout|deadline/i)
  assert.equal(r.output.next.ok,true,'healthy work must recover after a timed-out inference')
  assert.equal(r.output.later.ok,true,'late replies must not corrupt subsequent requests')
  assert.equal((r.output.next.result.answers??r.output.next.result).probe.noul,.9)
  assert.equal((r.output.later.result.answers??r.output.later.result).probe.noul,.1)
  const staleEnd=r.events.findIndex(e=>e.method==='work_end'&&e.state==='__timeout__')
  const healthyStart=r.events.findIndex(e=>e.method==='work_start'&&e.state==='positive')
  assert.ok(healthyStart>=0 && (staleEnd<0||healthyStart<staleEnd),'abandoned inference must not hold the next healthy prediction behind it')
})

test('LAYA-04a: Python diagnostic output cannot block prediction and reaches the operator', () => {
  const r=runWorker(`output=await layaRequest('predict',{state:'__diagnostics__',questions},1500)`)
  assert.equal(r.output.ok,true,'drain child stderr so its pipe cannot block inference')
  assert.match(r.stderr,/\[fixture\] checkpoint diagnostic/,'actual worker diagnostic must be observable')
})

test('LAYA-04b: queue and inference durations are separately observable', () => {
  const r=runWorker(`output=await layaRequest('predict',{state:'positive',questions},2000)`)
  assert.equal(r.output.ok,true)
  for(const key of ['queue_wait_ms','inference_ms']) {
    assert.ok(Number.isFinite(r.output.metrics?.[key])&&r.output.metrics[key]>=0,`response must expose nonnegative ${key}`)
  }
})

test('LAYA-05: production semantic requests reach the SDK with task-specific boolean criteria and neutral labels', () => {
  const r=runWorker(`
    const mod=await import('./lib/laya.mjs')
    const results=[]
    for(const fn of ['classifyUserIntent','typeMemoryObservation','judgeRelations','routeQuery','assessEvidence','scoreCandidate','extractCanonicalState']) {
      results.push(await mod[fn]('specific evidence about a photovoltaic dataset'))
    }
    const families=['TYPE_QUESTIONS','RELATION_QUESTIONS','ROUTE_QUESTIONS','EVIDENCE_QUESTIONS','CANDIDATE_QUESTIONS','SESSION_STATE_QUESTIONS','INTENT_QUESTIONS']
    const expected=families.flatMap(name=>Object.entries(mod[name]).filter(([,q])=>q.type==='noul').map(([key])=>key))
    output={results,expected}
  `)
  assert.ok(r.output.results.every(v=>!v.degraded),'fixture SDK must remain available')
  const seen=new Map()
  for(const event of r.events.filter(e=>e.method==='predict_start'||e.method==='predict_batch'||e.method==='predict_long')) {
    if(event.state==='nehanda system-1 warm start')continue
    for(const [key,q] of Object.entries(event.questions||{})) if(q.type==='noul')seen.set(key,q)
  }
  assert.deepEqual([...seen.keys()].sort(),[...new Set(r.output.expected)].sort(),'exercise every defined noul in the production decision families')
  const invalid=[]
  for(const [key,q] of seen) {
    const yes=q.criteria?.true,no=q.criteria?.false,a=q.labels?.true,b=q.labels?.false
    if(typeof yes!=='string'||typeof no!=='string'||!yes.trim()||!no.trim()||yes===no||
       typeof a!=='string'||typeof b!=='string'||!a.trim()||!b.trim()||a===b||/^(true|false|yes|no)$/i.test(a)||/^(true|false|yes|no)$/i.test(b))invalid.push(key)
  }
  assert.deepEqual(invalid,[],'every production noul must describe both outcomes and use distinct neutral labels')
})

test('LAYA-06: a state within the SDK token window is not truncated at an unrelated character boundary', () => {
  const r=runWorker(`
    const {queryLaya}=await import('./lib/laya.mjs')
    const state='START_MARKER '+('alphabetical '.repeat(100))+'END_MARKER'
    output={state,result:await queryLaya(state,questions)}
  `)
  assert.ok(r.output.state.length>1200 && r.output.state.split(/\s+/).length<192)
  assert.equal(r.output.result.ok,true)
  const prediction=r.events.find(e=>e.questions?.probe && (e.method==='predict_start'||e.method==='predict_long'||e.method==='predict_batch'))
  const states=prediction?.states??[prediction?.state]
  assert.ok(states.includes(r.output.state),'complete state fits the token window and must reach the SDK unchanged')
})


test('LAYA-06: localized questions over an over-window state can inspect both ends through the documented SDK windowing/budget API', () => {
  const r=runWorker(`
    const {queryLaya}=await import('./lib/laya.mjs')
    const state='BEGIN_SIGNAL '+('sample '.repeat(900))+'END_SIGNAL'
    const qs={begin_signal:{...questions.probe,instructions:'Does the state contain BEGIN_SIGNAL?',criteria:{true:'BEGIN_SIGNAL present',false:'BEGIN_SIGNAL absent'}},end_signal:{...questions.probe,instructions:'Does the state contain END_SIGNAL?',criteria:{true:'END_SIGNAL present',false:'END_SIGNAL absent'}}}
    output=await queryLaya(state,qs)
  `)
  assert.equal(r.output.ok,true)
  // The SDK double models documented single-window visibility; this is not
  // a claim about actual classifier accuracy or a reason to use max pooling
  // for holistic decisions. Native windowing or a supported token budget works.
  assert.equal(r.output.answers.begin_signal.noul,.9,'do not silently lose the beginning of an over-window state')
  assert.equal(r.output.answers.end_signal.noul,.9,'do not silently lose the end of an over-window state')
})

const memoryPrelude=`
  const {fixture}=await import('./tests/fixtures/sdlcAcceptance.mjs')
  const {upsertMemoryNode,upsertMemoryEdge}=await import('./lib/store.mjs')
  const {ingestObservation}=await import('./lib/jev_write.mjs')
  const {retrieveEvidence}=await import('./lib/jev_read.mjs')
  const f=fixture('native-batch')
  function seed(id,text,ts){return upsertMemoryNode(f.db,{id,title:id,content:text,session_id:f.sid,conversation_id:f.cid,entities_json:[],observation_ts:ts})}
`

test('LAYA-07a: multiple relationship judgments use native batching and retain graph edges', () => {
  const r=runWorker(memoryPrelude+`
    try {
      for(let i=0;i<4;i++)seed('related-'+i,'photovoltaic plant record '+i,1000+i)
      const result=await ingestObservation(f.db,{sessionId:f.sid,conversationId:f.cid,text:'photovoltaic plant record new',title:'new observation',updateSessionState:false})
      output={candidateCount:result.candidateCount,edges:f.db.prepare("SELECT * FROM memory_edges WHERE src_id=? AND relation='semantic'").all(result.node.id)}
    } finally {f.close()}
  `)
  assert.ok(r.output.candidateCount>=2,'fixture must exercise multiple candidates')
  assert.equal(r.output.edges.length,r.output.candidateCount,'batch responses must still materialize the correct edges')
  const batches=r.events.filter(e=>e.method==='predict_batch'&&e.questions?.semantic_related)
  assert.equal(batches.reduce((n,e)=>n+e.states.length,0),r.output.candidateCount,'all selected relationship pairs must be scored via native batch')
  assert.equal(r.events.filter(e=>e.method==='predict_start'&&e.questions?.semantic_related).length,0)
})

test('LAYA-07b: graph retrieval scores multiple candidates through native batching, not Promise.all of single predictions', () => {
  const r=runWorker(memoryPrelude+`
    try {
      for(let i=0;i<9;i++)seed('anchor-'+i,'photovoltaic query '+i,2000+i)
      for(let i=0;i<4;i++){
        seed('neighbor-'+i,'secondary record '+i,100+i)
        upsertMemoryEdge(f.db,{src_id:'anchor-8',dst_id:'neighbor-'+i,relation:'semantic',weight:.9})
      }
      const result=await retrieveEvidence(f.db,'photovoltaic query',{sessionId:f.sid,conversationId:f.cid,topK:12})
      output={ids:result.evidence.map(e=>e.id),rounds:result.rounds}
    }finally{f.close()}
  `)
  assert.ok(r.output.ids.filter(id=>id.startsWith('neighbor-')).length>=2,'actual graph expansion must retrieve multiple neighbors')
  const batches=r.events.filter(e=>e.method==='predict_batch'&&e.questions?.relevance)
  assert.ok(batches.some(e=>e.states.length>=2),'compatible graph candidates must share a native forward batch')
  assert.equal(r.events.filter(e=>e.method==='predict_start'&&e.questions?.relevance).length,0,'no one-by-one prediction loop for that batch')
})


test('LAYA-07c: unchanged working state does not create new observations or repeat typing/relationship/state inference', () => {
  const r=runWorker(memoryPrelude+`
    const {buildJevSystem2Messages}=await import('./lib/compact.mjs')
    const {appendEntry,makeUserPayload}=await import('./lib/transcript.mjs')
    const task='Review the normalized dataset records'
    try {
      appendEntry(f.db,f.sid,'user',makeUserPayload(task))
      const messages=[{role:'user',content:task}]
      await buildJevSystem2Messages(f.db,f.rt,messages)
      const before=f.db.prepare('SELECT id,content FROM memories WHERE conversation_id=? ORDER BY id').all(f.cid)
      const cutoff=events().length
      const second=await buildJevSystem2Messages(f.db,f.rt,messages)
      const after=f.db.prepare('SELECT id,content FROM memories WHERE conversation_id=? ORDER BY id').all(f.cid)
      output={before,after,second,repeated:events().slice(cutoff).filter(e=>['predict_start','predict_batch','predict_long'].includes(e.method)&&['episodic','semantic_related','task_status'].some(k=>Object.hasOwn(e.questions||{},k))).map(e=>Object.keys(e.questions))}
    } finally {f.close()}
  `)
  assert.ok(r.output.before.length>0,'first request actually establishes durable memory')
  assert.ok(JSON.stringify(r.output.second).includes('Review the normalized dataset records'),'repeat prefill still carries original task')
  assert.deepEqual(r.output.after,r.output.before,'identical working-state refresh must not insert another observation')
  assert.deepEqual(r.output.repeated,[],'no redundant typing, relationship or canonical-state prediction on unchanged input')
})
