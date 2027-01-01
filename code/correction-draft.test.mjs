import test from 'node:test';
import assert from 'node:assert/strict';
import { fingerprintArtifact, deliveryArtifact, deliveryChoice, buildAcceptance } from './delivery.mjs';
import { correctionDraft, correctionEligibility, verifyCorrectionSource, feedbackText } from './correction-draft.mjs';

function make(task='demo') {
 const f=String.fromCharCode(96).repeat(3);
 const config={parallelPlanning:false,reviewEnabled:false,maxRounds:1,agentPrompts:{}};
 return {id:'original',status:'completed',task,config,round:1,outputs:{
   code:f+'python src/main.py\nprint(3)\n'+f+'\n'+f+'python tests/test_main.py\nassert 1 == 2\n'+f+'\n'+f+'text docs/note.txt\nNot required\n'+f,
 },nodeStates:{code:{status:'done',round:1}}};
}
async function sample() {
 const state=make(), artifact=deliveryArtifact(state,state.config,deliveryChoice(state.config));
 const snapshot=await fingerprintArtifact(artifact);
 const record=buildAcceptance(snapshot,{status:'failed',method:'command',command:'python -m unittest',exit:'1',passed:'6',failed:'1',unverified:'0',notes:'test_disjoint expected omitted [9,11]'});
 return {state,artifact,snapshot,record};
}
const opts=(x,extra={})=>({snapshot:x.snapshot,artifact:x.artifact,record:x.record,selected:['src/main.py','tests/test_main.py'],feedback:'Actual failure: test expectation missing [9,11]; preserve implementation.',confirmed:true,...extra});

test('verified failure is eligible only for the exact project, not passed or plan results', async()=>{
 const x=await sample();
 assert.equal(correctionEligibility(x.snapshot,x.record).ok,true);
 assert.match(correctionEligibility({...x.snapshot,kind:'plan'},x.record).reason,/方案/);
 assert.match(correctionEligibility(x.snapshot,{...x.record,status:'passed'}).reason,/失败/);
 assert.equal(correctionEligibility({...x.snapshot,downloadSha:'wrong'},x.record).ok,false);
 assert.match(feedbackText(x.record),/test_disjoint/);
});

test('explicit selected source bytes and editable feedback become visible text; unselected content is not forwarded',async()=>{
 const x=await sample();
 const draft=await correctionDraft(opts(x));
 assert.match(draft.task,/src\/main.py/);
 assert.match(draft.task,/print\(3\)/);
 assert.match(draft.task,/assert 1 == 2/);
 assert.match(draft.task,/Actual failure: test expectation/);
 assert.match(draft.task,/docs\/note.txt/);
 assert.ok(!draft.task.includes('Not required'));
 assert.equal(draft.source.files.length,2);
 assert.equal(draft.source.completeSelection,false);
 assert.ok(!draft.task.includes('demo')); // old task deliberately not copied
 assert.ok(draft.task.includes(x.snapshot.downloadSha));
 assert.ok(draft.task.includes('未选择'));
});

test('draft rejects missing selection, stale bytes, nonfailure and oversized text without truncation',async()=>{
 const x=await sample();
 await assert.rejects(()=>correctionDraft(opts(x,{selected:[]})),/选择/);
 await assert.rejects(()=>correctionDraft(opts(x,{confirmed:false})),/确认/);
 await assert.rejects(()=>correctionDraft(opts(x,{selected:['unknown.py']})),/文件/);
 await assert.rejects(()=>correctionDraft(opts(x,{record:{...x.record,status:'passed'}})),/失败/);
 await assert.rejects(()=>correctionDraft(opts(x,{artifact:{...x.artifact,files:[...x.artifact.files.slice(0,2),{name:'docs/note.txt',content:'changed'}]}})),/不一致|变化/);
 await assert.rejects(()=>correctionDraft(opts(x,{feedback:'a'.repeat(8000)})),/8000/);
});

test('server rebinds historical source by exact hashes and selected files, records edited task honestly',async()=>{
 const x=await sample();
 const draft=await correctionDraft(opts(x,{selected:x.snapshot.files.map(f=>f.name)}));
 assert.equal(draft.source.completeSelection,true);
 const a=await verifyCorrectionSource(x.state,draft.source,draft.task);
 assert.equal(a.sourceRunId,'original');
 assert.equal(a.taskEdited,false);
 assert.equal(a.userReportedFailure,true);
 assert.equal(a.completeSelection,true);
 const b=await verifyCorrectionSource(x.state,draft.source,draft.task+'\nEdited');
 assert.equal(b.taskEdited,true);
 await assert.rejects(()=>verifyCorrectionSource(x.state,{...draft.source,manifestSha:'0'.repeat(64)},draft.task),/指纹/);
 await assert.rejects(()=>verifyCorrectionSource(x.state,{...draft.source,files:[{name:'src/main.py',sha256:'0'.repeat(64)}]},draft.task),/文件/);
 assert.equal(x.state.outputs.code,make().outputs.code);
});
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openHistory, HISTORY_LIMIT } from './history.mjs';
import { createWorkflowServer } from './server-app.mjs';
import { createPresetConfig } from './preset-catalog.mjs';

async function fixture(t, full=false) {
 const root=await mkdtemp(join(tmpdir(),'correction-qa-'));
 const storage=pathToFileURL(root+'/');
 const x=await sample();
 Object.assign(x.state,{createdAt:'2026-12-31T00:00:00Z',completedAt:'2026-12-31T00:01:00Z',provider:'ollama',model:'fixture',demo:false,messages:[],events:[],iterations:[]});
 const history=await openHistory(storage);
 await history.save(x.state);
 if(full) for(let i=1;i<HISTORY_LIMIT;i++)
   await history.save({...x.state,id:'other'+i,createdAt:'2026-12-31T00:00:01Z'});
 const calls=[];
 const server=await createWorkflowServer({storage,env:{LLM_PROVIDER:'ollama'},modelCall:async(agent,input)=>{
   calls.push({node:agent.id,task:JSON.parse(input).task});
   return agent.type==='review'||agent.nodeType==='review'?JSON.stringify({approved:true,issues:[]}):'controlled output';
 }});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.();});await rm(root,{recursive:true,force:true});});
 const url='http://127.0.0.1:'+server.address().port;
 const draft=await correctionDraft(opts(x));
 const body={task:draft.task,provider:'ollama',model:'fixture',demo:false,workflow:createPresetConfig('repair'),correctionSource:draft.source};
 return {x,root,url,body,calls};
}

test('actual HTTP rejects stale correction provenance before calls, permits new source-bound run, preserves original bytes',async(t)=>{
 const x=await fixture(t);
 const old=await readFile(join(x.root,'runs/original.json'));
 const request=data=>fetch(x.url+'/api/run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
 const stale=await request({...x.body,correctionSource:{...x.body.correctionSource,downloadSha:'0'.repeat(64)}});
 assert.equal(stale.status,400);
 assert.match((await stale.json()).error,/指纹/);
 assert.equal(x.calls.length,0);
 const ok=await request(x.body);assert.equal(ok.status,200);
 const events=(await ok.text()).trim().split('\n').map(JSON.parse);
 const state=events.at(-1).state;
 assert.equal(state.status,'completed');
 assert.notEqual(state.id,'original');
 assert.equal(state.correctionSource.sourceRunId,'original');
 assert.equal(state.correctionSource.taskEdited,false);
 assert.equal(x.calls.length,5);
 assert.ok(x.calls.every(c=>c.task===x.body.task));
 assert.deepEqual(await readFile(join(x.root,'runs/original.json')),old);
});

test('actual HTTP at the existing 30-item history limit refuses a correction that would evict its oldest source',async(t)=>{
 const x=await fixture(t,true);
 const original=await readFile(join(x.root,'runs/original.json'));
 const index=await readFile(join(x.root,'history-index.json'));
 const r=await fetch(x.url+'/api/run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(x.body)});
 assert.equal(r.status,400);
 assert.match((await r.json()).error,/淘汰原记录/);
 assert.equal(x.calls.length,0);
 assert.deepEqual(await readFile(join(x.root,'runs/original.json')),original);
 assert.deepEqual(await readFile(join(x.root,'history-index.json')),index);
});
