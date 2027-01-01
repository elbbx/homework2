import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as d from './delivery.mjs';

const f=String.fromCharCode(96).repeat(3);
const body=(name,text)=>f+'python '+name+'\n'+text+'\n'+f;
const cfg={parallelPlanning:true,reviewEnabled:true,maxRounds:2};
const review=JSON.stringify({approved:true,issues:[]});
const make=(id='run1',code=body('app.py','print(1)'))=>({id,status:'completed',round:1,config:cfg,
  outputs:{requirements:body('requirements.py','print(99)'),design:body('design.py','print(2)'),code,review},
  nodeStates:{requirements:{status:'done'},design:{status:'done'},code:{status:'done',round:1},review:{status:'done',round:1}}});
const project=(s)=>d.deliveryArtifact(s,s.config,d.deliveryChoice(s.config));
const memory=()=>{let map=new Map();return { getItem:k=>map.get(k)||null, setItem:(k,v)=>map.set(k,v)}};
const validInput={status:'passed',command:'python app.py',exit:'0',passed:'1',failed:'0',unverified:'0',notes:'Exit 0, printed 1'};

test('fixed final code never falls back to the selected or other successful node',()=>{
 const s=make();
 assert.deepEqual(project(s).files.map(x=>x.name),['app.py']);
 assert.equal(d.currentNodeExport(s,cfg,'design').source,'design');
 assert.equal(d.currentNodeExport(s,cfg,'review').source,'code');
 delete s.outputs.code;s.nodeStates.code.status='failed';
 assert.deepEqual(project(s).files,[]);
 assert.equal(d.currentNodeExport(s,cfg,'review').source,'design');
});

test('custom pure plan preserves entire raw plan, whereas ambiguous custom leaves require explicit source',()=>{
 const cfg={kind:'custom',nodes:[
  {id:'requirements',name:'需求',type:'agent',dependsOn:[]},
  {id:'design',name:'方案',type:'agent',dependsOn:['requirements']},
  {id:'plan_review',type:'review',dependsOn:['design'],retryTarget:'design'},
 ]};
 const s={id:'p',config:cfg,outputs:{design:'完整方案\n'+body('example.py','print(1)')},nodeStates:{design:{status:'done',round:2}}};
 assert.equal(d.deliveryChoice(cfg).kind,'plan');
 const a=d.deliveryArtifact(s,cfg,d.deliveryChoice(cfg));
 assert.deepEqual(a.files,[{name:'architecture-plan.md',content:s.outputs.design}]);
 const multiple={kind:'custom',nodes:[{id:'requirements',name:'需求',type:'agent',dependsOn:[]},{id:'one',name:'one',type:'agent',dependsOn:['requirements']},{id:'two',name:'two',type:'agent',dependsOn:['requirements']}]};
 assert.equal(d.deliveryChoice(multiple).selected,'');
 assert.equal(d.deliveryChoice(multiple,'two').selected,'two');
});

test('SHA-256 covers complete downloaded ZIP bytes and names/content/omissions; review changes alone do not alter bytes',async()=>{
 const nested=body('app.py','print(1)')+'\n'+body('pkg/lib.py','x=1');
 const s=make('run1',nested);const a=await d.fingerprintArtifact(project(s));
 assert.equal(a.files.length,2);
 assert.equal(a.downloadName,'workflow-code.zip');
 const zipHash=createHash('sha256').update(Buffer.from(await a.blob.arrayBuffer())).digest('hex');
 assert.equal(a.downloadSha,zipHash);
 const reordered=await d.fingerprintArtifact(project(make('run1',body('pkg/lib.py','x=1')+'\n'+body('app.py','print(1)'))));
 assert.equal(reordered.manifestSha,a.manifestSha);
 assert.notEqual(reordered.downloadSha,a.downloadSha);
 s.outputs.review='{"approved":false,"issues":["Static only"]}';
 assert.equal((await d.fingerprintArtifact(project(s))).manifestSha,a.manifestSha);
 const changed=await d.fingerprintArtifact(project(make('run1',nested.replace('x=1','x=2'))));
 assert.notEqual(changed.manifestSha,a.manifestSha);
 assert.notEqual(changed.downloadSha,a.downloadSha);
});

test('manual evidence is scoped to run, node/round, both fingerprints and only user-entered fields',async()=>{
 const storage=memory();
 const a=await d.fingerprintArtifact(project(make()));
 assert.equal(d.readAcceptance(storage,a),null);
 const record=d.saveAcceptance(storage,a,{...validInput,key:'not-a-field'});
 assert.equal(d.readAcceptance(storage,a).status,'passed');
 assert.equal(record.attestation,'user-provided');
 assert.ok(!JSON.stringify(record).includes('not-a-field'));
 assert.equal(d.readAcceptance(storage,{...a,runId:'fork'}),null);
 assert.equal(d.readAcceptance(storage,{...a,source:'design'}),null);
 assert.equal(d.readAcceptance(storage,{...a,version:2}),null);
 assert.equal(d.readAcceptance(storage,{...a,downloadSha:'different'}),null);
 assert.equal(d.readAcceptance(storage,{...a,manifestSha:'different'}),null);
 const changed=await d.fingerprintArtifact(project(make('run1',body('app.py','print(3)'))));
 assert.equal(d.readAcceptance(storage,changed),null);
 assert.match(d.deliverySummary({workflow:'已完成',review:'静态审查通过',snapshot:a,record}),/用户记录：验收通过/);
});

test('cannot mark incomplete export or contradictory user results as passed',async()=>{
 const clean=await d.fingerprintArtifact(project(make()));
 const omitted=await d.fingerprintArtifact(project(make('run2',body('app.py','print(1)')+'\n'+f+'text unknown.xyz\nx\n'+f)));
 assert.equal(omitted.omitted.length,1);
 assert.throws(()=>d.buildAcceptance(omitted,validInput),/未导出/);
 assert.throws(()=>d.buildAcceptance(clean,{...validInput,exit:'1'}),/标记通过/);
 assert.throws(()=>d.buildAcceptance(clean,{...validInput,failed:'1'}),/标记通过/);
 assert.throws(()=>d.buildAcceptance(clean,{...validInput,notes:''}),/标记通过/);
 assert.equal(d.buildAcceptance(clean,{...validInput,method:'manual',exit:'',command:'人工验收方案',notes:'实际逐项核对'}).exit,null);
 assert.throws(()=>d.buildAcceptance(clean,{...validInput,method:'manual',exit:'1'}),/标记通过/);
 assert.equal(d.buildAcceptance(clean,{...validInput,status:'partial',unverified:'3'}).status,'partial');
 assert.equal(d.buildAcceptance(clean,{...validInput,status:'failed',failed:'1',exit:'1'}).status,'failed');
 assert.equal(d.buildAcceptance(clean,{...validInput,status:'error',passed:'0',exit:'',notes:'无法找到解释器'}).status,'error');
 assert.equal(d.buildAcceptance(clean,{...validInput,status:'unverified',passed:'0',exit:'',notes:''}).status,'unverified');
});

test('static review uses only actual current votes, never the delivery text or stale old round',()=>{
 const s=make();
 assert.match(d.reviewStatus(s,cfg).label,/通过/);
 s.outputs.review='{"approved":false,"issues":["missing"]}';
 assert.match(d.reviewStatus(s,cfg).label,/拒绝/);
 s.round=2;
 assert.match(d.reviewStatus(s,cfg).label,/未完成/);
 s.outputs.review='{"approved":true,"issues":["malformed"]}';s.nodeStates.review.round=2;
 assert.match(d.reviewStatus(s,cfg).label,/异常/);
 assert.match(d.reviewStatus(make(),{...cfg,reviewEnabled:false}).label,/通过/); // bound run config authoritative
 const noReviews={...cfg,reviewEnabled:false};
 assert.match(d.reviewStatus({...make(),config:noReviews},noReviews).label,/未启用/);
});
