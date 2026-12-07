import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aidesignMode, validateAidesignJob, functionExport, AIDESIGN_FUNCTIONS, aidesignValues, aidesignOutputs, aidesignTerminalError } from '../extension/aidesign-contract.js';
import { BodongJobService } from '../src/integrations/bodong-job-service.js';
import { aidesignPageCommand } from '../extension/aidesign-page-api.js';
import { runInNewContext } from 'node:vm';
import * as testContract from '../extension/aidesign-contract.js';

const row = { rowId: 'probe-row', candidateId: 'probe-candidate', imageUrl: 'https://example.com/input.png', changeInstruction: 'Change 10th to 2nd' };

test('terminal remote failure or done without PNG never remains running', () => {
  assert.equal(aidesignTerminalError({state:'running'}),null);
  assert.match(aidesignTerminalError({state:'done'}),/không có PNG/);
  assert.equal(aidesignTerminalError({state:'error',error:'upstream failure'}),'upstream failure');
  assert.equal(aidesignTerminalError({state:'done',result:{charged:0,results:[{success:false,error:'Tạo Design Lỗi, Vui lòng thử lại'}]}}),'Tạo Design Lỗi, Vui lòng thử lại');
  assert.equal(aidesignTerminalError({state:'done',result:{results:[{success:true,image_url:'https://example.com/result.png'}]}}),null);
});

for (const legacyFailedCheckpoint of [false, true]) {
test(`automatic background worker needs no React form${legacyFailedCheckpoint ? ' and clears a confirmed failed legacy receipt before retry' : ''}`, async () => {
  const messages = [], stored = {}, panels = new Map();
  let finish;
  const completed = new Promise(resolve => { finish = resolve; });
  const job = {jobId:'11111111-1111-4111-8111-111111111111',platform:'aidesign-v1',mode:'redesign_auto',rows:[row],autoRun:true,options:{}};
  if (legacyFailedCheckpoint) {
    job.history = [{status:'SUBMITTED'},{status:'FAILED'},{status:'QUEUED'},{status:'CLAIMED'}];
    stored[`ideaRadarAidesignCheckpointV1:${job.jobId}`] = {remoteId:'99999999-9999-4999-8999-999999999999'};
  }
  const source = readFileSync(new URL('../extension/aidesign-content.js',import.meta.url),'utf8')
    .replace("await import(chrome.runtime.getURL('aidesign-contract.js'))",'testContract');
  runInNewContext(source, {
    testContract, crypto:{randomUUID:()=> '22222222-2222-4222-8222-222222222222'},
    location:{href:'https://aidesignmmo.com/design-2d',pathname:'/design-2d'},
    document:{querySelectorAll(){throw new Error('Automatic create must not access the form');},
      createElement(){return {style:{},setAttribute(){}};},getElementById(id){return panels.get(id);},
      body:{appendChild(node){panels.set(node.id,node);}}},
    setInterval(){},
    chrome:{storage:{local:{async get(key){return {[key]:stored[key]};},async set(value){Object.assign(stored,value);}}},
      runtime:{getManifest:()=>({version:'test'}),onMessage:{addListener(){}},async sendMessage(message){
        messages.push(message);
        if(message.type==='GET_WORKER_CONTEXT') return {ok:true,allowed:true,isWorker:true};
        if(message.type==='CLAIM_NEXT') return {ok:true,job};
        if(message.type==='AIDESIGN_PAGE_API' && message.action==='describe') return {ok:true,modes:[{id:'redesign_auto',allowed:true,name:'Auto',price:1}]};
        if(message.type==='AIDESIGN_PAGE_API' && message.action==='create') return {ok:true,value:{job_id:'33333333-3333-4333-8333-333333333333'}};
        if(message.type==='UPDATE_JOB' && ['REMOTE_RUNNING','FAILED'].includes(message.payload.status)) finish(message.payload);
        return {ok:true};
      }}},
  });
  const timeout = setTimeout(()=>finish({status:'TIMEOUT'}),1500);
  try {
    const result = await completed;
    assert.equal(result.status,'REMOTE_RUNNING');
    assert.equal(messages.filter(message=>message.type==='AIDESIGN_PAGE_API' && message.action==='create').length,1);
    assert.equal(messages.some(message=>message.type==='BODONG_BACKGROUND_DELAY'),false);
    assert.ok(Object.values(stored).some(value=>value.remoteId==='33333333-3333-4333-8333-333333333333'));
    assert.match(panels.get('idea-radar-worker-status').textContent,/REMOTE_RUNNING/);
    assert.match(panels.get('idea-radar-worker-status').textContent,/Form gốc bên trên có thể không đổi/);
  } finally { clearTimeout(timeout); }
});
}
test('VIP modes are explicit; unavailable HD never silently downgrades', () => {
  assert.equal(aidesignMode('redesign_auto'), 'design_2d_vip_redesign_auto_ultra');
  assert.equal(aidesignMode('bulk_redesign'), 'design_2d_vip_redesign_ultra');
  assert.equal(aidesignMode('cloner'), 'design_2d_vip_clone_ultra');
  assert.equal(aidesignMode('redesign_style'), 'design_2d_vip_redesign_style');
  for (const mode of ['single_hd','custom_bootleg','redesign_full_hd']) assert.throws(() => aidesignMode(mode));
});
test('new platform preflight rejects unimplemented scheduling, bulk payloads and percentage variants', () => {
  assert.equal(validateAidesignJob({ mode: 'redesign', rows: [row] }), 'design_2d_vip_redesign_ultra');
  assert.throws(() => validateAidesignJob({ mode: 'redesign_auto', rows: [row], options: { dispatchStrategy: 'scheduled_bulk' } }));
  assert.throws(() => validateAidesignJob({ mode: 'redesign_auto', rows: [row,row] }));
  assert.throws(() => validateAidesignJob({ mode: 'redesign_auto', rows: [{...row,bodongOptions:{similarity:70}}] }));
  assert.throws(() => validateAidesignJob({ mode: 'redesign', rows: [{...row,changeInstruction:''}] }));
});
test('function discovery binds exact public function hash across minifier renames', () => {
  const source = `var wrong=p({method:\`POST\`}).middleware([h]).handler(l(\`other\`)),Pc=p({method:\`POST\`}).middleware([h]).handler(l(\`${AIDESIGN_FUNCTIONS.create}\`));export{wrong as a,Pc as b};`;
  assert.equal(functionExport(source,AIDESIGN_FUNCTIONS.create),'b');
  assert.throws(() => functionExport(source,AIDESIGN_FUNCTIONS.poll));
});
test('new API payload explicitly disables unrequested analytics and paid mockups', () => {
  const values = aidesignValues('redesign_auto',row);
  assert.deepEqual(values.image_urls,[row.imageUrl]);
  assert.equal(values.analytics_platform,'');
  assert.equal(values.mockup_enabled,undefined);
  assert.equal(values.similarity,undefined);
  assert.equal(aidesignValues('redesign',row).thay_doi,row.changeInstruction);
});
test('completed API results map output to exact queue row, never source image or failed result', () => {
  assert.deepEqual(aidesignOutputs({state:'running'},row.rowId),[]);
  assert.deepEqual(aidesignOutputs({state:'done',result:{results:[{success:true,image_url:'https://file.aidesignmmo.com/results/new.png'},{success:false,image_url:row.imageUrl}]}},row.rowId),[{imageUrl:'https://file.aidesignmmo.com/results/new.png',rowId:row.rowId,source:'aidesign-job-api'}]);
});
test('new workers never claim old untagged jobs while history remains intact', () => {
  const dir=mkdtempSync(join(tmpdir(),'idea-radar-domain-'));
  try {
    const service=new BodongJobService({baseDirectory:dir});
    const old=service.createJob({mode:'redesign_auto',rows:[row]});
    delete service.jobs.find(j=>j.jobId===old.jobId).platform;
    const current=service.createJob({mode:'redesign_auto',rows:[row]});
    assert.equal(service.claimNext({workerId:'new-worker',platform:'aidesign-v1'}).jobId,current.jobId);
    assert.equal(service.getJob(old.jobId).status,'QUEUED');
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('reloaded worker adopts only orphaned tracking without a new charged submission', () => {
  const dir=mkdtempSync(join(tmpdir(),'idea-radar-reload-'));
  try {
    const service=new BodongJobService({baseDirectory:dir});
    const job=service.createJob({mode:'redesign_auto',rows:[row],autoRun:true,options:{analyticsPlatform:'amazon'}});
    service.claimNext({workerId:'11',platform:'aidesign-v1',workerPool:['11']});
    const remoteId='55555555-5555-4555-8555-555555555555';
    service.updateJob(job.jobId,{status:'SUBMITTED',remoteRequest:{id:remoteId}});
    assert.equal(service.claimNext({workerId:'22',platform:'aidesign-v1',workerPool:['11','22']}),null,'do not steal a live worker');
    const adopted=service.claimNext({workerId:'22',platform:'aidesign-v1',workerPool:['22']});
    assert.equal(adopted.jobId,job.jobId);
    assert.equal(adopted.resumeTracking,true);
    assert.equal(adopted.remoteRequest.id,remoteId);
    assert.equal(adopted.history.filter(entry=>entry.status==='SUBMITTED').length,2,'only a tracking handoff is recorded');
    service.updateJob(job.jobId,{status:'COMPLETED',outputs:[{rowId:row.rowId,imageUrl:'https://file.aidesignmmo.com/results/probe.png',assetId:remoteId}]});
    const pending=service.listAnalyticsJobs()[0];
    assert.equal(pending.platform,'amazon');
    assert.equal(pending.executionPlatform,'aidesign-v1');
    assert.equal(pending.attempts[0].remoteAssetId,remoteId);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('manifest starts only the new worker runtime; legacy scripts are not injected', () => {
  const manifest=JSON.parse(readFileSync(new URL('../extension/manifest.json',import.meta.url),'utf8'));
  assert.equal(manifest.version,'0.11.35');
  assert.deepEqual(manifest.content_scripts[0].matches,['https://aidesignmmo.com/*']);
  assert.deepEqual(manifest.content_scripts[0].js,['aidesign-content.js']);
  assert.ok(!manifest.content_scripts.some(script=>script.matches.includes('https://bodongsocial.com/*')));
  const runtime=readFileSync(new URL('../extension/aidesign-content.js',import.meta.url),'utf8');
  assert.ok(runtime.indexOf("{ submitting: true") < runtime.indexOf("page('create'"));
  assert.match(runtime,/SUBMISSION_UNCERTAIN/);
  assert.doesNotMatch(runtime,/location\.reload|requestAnimationFrame|document\.hidden/);
});
test('single new-domain work wakes a missing worker; completed-without-output fails instead of hanging', () => {
  const dir=mkdtempSync(join(tmpdir(),'idea-radar-terminal-'));
  try {
    const service=new BodongJobService({baseDirectory:dir});
    assert.equal(service.bridgeInfo().hasActiveWork,false);
    const job=service.createJob({mode:'redesign_auto',rows:[row],autoRun:true});
    assert.equal(service.bridgeInfo().hasActiveWork,true);
    service.claimNext({workerId:'11',platform:'aidesign-v1'});
    service.updateJob(job.jobId,{status:'SUBMITTED'});
    const failed=service.updateJob(job.jobId,{status:'REMOTE_RUNNING',remoteRequest:{status:'done'}});
    assert.equal(failed.status,'FAILED');
    assert.match(failed.error,/không có ảnh/);
    assert.equal(service.bridgeInfo().hasActiveWork,false);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('a late tracking response cannot regress a captured new-domain output', () => {
  const dir=mkdtempSync(join(tmpdir(),'idea-radar-late-poll-'));
  try {
    const service=new BodongJobService({baseDirectory:dir});
    const job=service.createJob({mode:'redesign_auto',rows:[row]});
    service.updateJob(job.jobId,{status:'COMPLETED',outputs:[{rowId:row.rowId,imageUrl:'https://example.com/output.png'}]});
    assert.equal(service.updateJob(job.jobId,{status:'REMOTE_RUNNING',remoteRequest:{status:'running'}}).status,'COMPLETED');
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('page adapter persists receipt before create, deduplicates retries, and recovers exact job ID', async () => {
  const originals = Object.fromEntries(['location','document','localStorage','__ideaRadarAidesignPublicApiV1'].map(key=>[key,globalThis[key]]));
  const saved=new Map();
  const script='https://aidesignmmo.com/assets/index-fixture.js';
  // Mirror the actual split bundle: init is use-tier's O/r, while create and
  // poll are root exports. A single fake bundle hid this integration bug.
  const source='import{r as init}from"./use-tier-fixture.js";'+Object.entries(AIDESIGN_FUNCTIONS).filter(([key])=>key!=='startBatch').map(([key,hash])=>`var ${key}=p({method:\`POST\`}).middleware([h]).handler(l(\`${hash}\`));`).join('')+'export{modes as m,create as c,poll as p};';
  const batchUrl='https://aidesignmmo.com/assets/use-tier-fixture.js';
  const batchSource=`var other=i({method:\`POST\`}).middleware([a]).handler(r(\`other-hash\`)),O=i({method:\`POST\`}).middleware([a]).handler(r(\`${AIDESIGN_FUNCTIONS.startBatch}\`));export{other as a,O as r};`;
  const receiptId='11111111-1111-4111-8111-111111111111';
  const remoteId='22222222-2222-4222-8222-222222222222';
  const batchId='44444444-4444-4444-8444-444444444444';
  let charges=0;
  let initialized=0;
  let price=1;
  try {
    globalThis.location={origin:'https://aidesignmmo.com'};
    globalThis.document={querySelectorAll:()=>[{src:script}]};
    globalThis.localStorage={getItem:key=>saved.get(key)||null,setItem:(key,value)=>saved.set(key,value)};
    globalThis.__ideaRadarAidesignPublicApiV1={script,source,modules:{[batchUrl]:{source:batchSource,module:{r:async({data})=>{assert.deepEqual(data,{modeId:'redesign_auto',count:1});initialized++;return{batch_id:batchId,concurrency:16};}}}},module:{
      m:async()=>[{id:'redesign_auto',allowed:true,price,form_schema:Object.keys(aidesignValues('redesign_auto',row)).map(key=>({key}))}],
      c:async({data})=>{ assert.equal(initialized,1); assert.equal(JSON.parse(saved.get(`ideaRadarAidesignReceiptV1:${receiptId}`)).submitting,true); assert.equal(data.batch_id,batchId); assert.equal(data.batch_index,0,'single image is at zero-based position 0 in the official UI'); charges++; return {code:'PENDING',job_id:remoteId,charged:0}; },
      p:async()=>({state:'running'}),
    }};
    const command={action:'create',page:'design-2d',mode:'redesign_auto',values:aidesignValues('redesign_auto',row),localId:remoteId,receiptId,functions:AIDESIGN_FUNCTIONS};
    assert.equal((await aidesignPageCommand(command)).value.job_id,remoteId);
    assert.equal((await aidesignPageCommand(command)).value.job_id,remoteId);
    assert.equal(charges,1);
    assert.equal(initialized,1,'repeat create must reuse the receipt, not initialize or charge again');
    assert.equal((await aidesignPageCommand({action:'recover',receiptId})).value.job_id,remoteId);
    price=2;
    const rejected=await aidesignPageCommand({...command,receiptId:'33333333-3333-4333-8333-333333333333'});
    assert.equal(rejected.ok,false);
    assert.equal(rejected.notSubmitted,true);
    assert.match(rejected.error,/Giá mode đã đổi/);
    assert.equal(charges,1);
    saved.set(`ideaRadarAidesignReceiptV1:${receiptId}`,JSON.stringify({submitting:true}));
    const uncertain = await aidesignPageCommand(command);
    assert.equal(uncertain.ok,false);
    assert.equal(uncertain.notSubmitted,false,'an earlier in-flight receipt must never authorize a fresh charge');
    assert.equal(charges,1,'ambiguous submission never creates a second image');
    saved.delete(`ideaRadarAidesignReceiptV1:${receiptId}`);
    price=1;
    globalThis.__ideaRadarAidesignPublicApiV1.modules[batchUrl].module.r=async()=>{throw new Error('Không thể kiểm tra quyền chức năng');};
    const denied=await aidesignPageCommand(command);
    assert.equal(denied.ok,false);
    assert.equal(denied.notSubmitted,true);
    assert.equal(charges,1,'a failed batch initialization must never call image generation');
  } finally { for(const [key,value] of Object.entries(originals)) { if(value===undefined)delete globalThis[key];else globalThis[key]=value; } }
});
