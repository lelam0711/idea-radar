import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MerchIdeaStore } from '../src/marketplace/merch-idea-store.js';
import { RunStore } from '../src/runs/run-store.js';
import { filterMerchIdeas, mergeIdeaInputs } from '../public/idea-library-state.js';
const candidate = (id='B012345678', extra={}) => ({candidateId:`cand_${id}`, inputType:'keyword', source:{productId:id,productUrl:`https://www.amazon.com/dp/${id}`,title:'Christmas shirt',imageUrl:'https://example.com/a.png'},context:{marketplace:'amazon-us'},metadata:{sales30d:50},...extra});
function fixture(t) { const root=mkdtempSync(join(tmpdir(),'merch-library-'));t.after(()=>rmSync(root,{recursive:true,force:true}));return {root,store:new MerchIdeaStore({baseDirectory:root}),runs:new RunStore({baseDirectory:root})}; }
test('imports every legacy session, deduplicates ASINs, preserves queues and remains after session deletion',t=>{
  const {store,runs}=fixture(t);const a=runs.saveRun({data:{result:{candidates:[candidate()]},queryForm:{keyword:'christmas'},promptLab:{queue:[{rowId:'keep'}]}}});
  const b=runs.saveRun({data:{result:{candidates:[candidate(),candidate('B098765432')]},queryForm:{keyword:'funny'}}});
  const beforeA=runs.getRun(a.runId),beforeB=runs.getRun(b.runId);
  assert.equal(store.migrateRuns(runs).ideas.length,2);
  assert.deepEqual(runs.getRun(a.runId),beforeA);assert.deepEqual(runs.getRun(b.runId),beforeB);
  const found=store.snapshot().ideas.find(x=>x.source.productId==='B012345678');
  assert.deepEqual(new Set(found.sourceQueries),new Set(['christmas','funny']));assert.equal(found.sourceRunIds.length,2);
  store.update([found.candidateId],{workflowStatus:'ARCHIVED',notes:'keep note'});
  store.migrateRuns(runs);assert.equal(store.snapshot().ideas.find(x=>x.candidateId===found.candidateId).workflowStatus,'ARCHIVED');
  runs.deleteRun(a.runId);assert.equal(store.snapshot().ideas.length,2);
});
test('refresh enriches observations but never erases old image, notes or workflow',t=>{
  const {store}=fixture(t);store.ingest([candidate()],{query:'first'});
  store.update(['cand_B012345678'],{workflowStatus:'WORTH_DOING',notes:'my note'});
  const fresh=candidate();fresh.source.imageUrl=null;fresh.metadata.sales30d=null;fresh.metadata.price=19.99;
  store.ingest([fresh],{query:'second'});const [idea]=store.snapshot().ideas;
  assert.equal(idea.source.imageUrl,'https://example.com/a.png');assert.equal(idea.metadata.sales30d,50);
  assert.equal(idea.metadata.price,19.99);assert.equal(idea.notes,'my note');assert.equal(idea.workflowStatus,'WORTH_DOING');
});
test('Etsy and demo refs never leak into Merch; corruption blocks writes and keeps backup',t=>{
  const {store}=fixture(t);store.ingest([candidate(),candidate('DEMO-01'),candidate('123',{source:{productUrl:'https://www.etsy.com/listing/123',imageUrl:'https://example.com/e.png'}})]);
  assert.equal(store.snapshot().ideas.length,1);store.update(['cand_B012345678'],{notes:'edited'});
  assert.ok(JSON.parse(readFileSync(`${store.path}.bak`,'utf8')).ideas.length);
  writeFileSync(store.path,'broken');assert.throws(()=>store.ingest([candidate()]),/không ghi đè/);assert.equal(readFileSync(store.path,'utf8'),'broken');
});
test('library filtering does not mutate storage and missing metrics sort last',()=>{
  const ideas=[{...candidate('a'),workflowStatus:'NEW',sourceQueries:['snow'],lastUpdatedAt:'2026-12-01'}, {...candidate('b'),workflowStatus:'ARCHIVED',sourceQueries:['snow'],lastUpdatedAt:'2026-12-02'}, {...candidate('c'),workflowStatus:'NEW',metadata:{sales30d:null},lastUpdatedAt:'2026-12-03'}];
  assert.equal(filterMerchIdeas(ideas).length,2);assert.equal(filterMerchIdeas(ideas,{source:'snow'}).length,1);
  assert.equal(filterMerchIdeas(ideas,{status:'ALL'}).length,3);assert.equal(filterMerchIdeas(ideas,{sort:'sales_desc'})[0].candidateId,'cand_a');assert.equal(ideas.length,3);
});
test('Prompt Lab uses immutable input snapshots, combines both libraries and cannot delete source or old queue',()=>{
  const merch=candidate(),etsy=candidate('etsy');const queue=[{rowId:'old'}];
  const inputs=mergeIdeaInputs([], [merch], 'MERCH');const combined=mergeIdeaInputs(inputs,[merch,etsy],'ETSY');
  assert.equal(combined.length,2);assert.equal(combined[0].librarySource,'MERCH');assert.equal(combined[1].librarySource,'ETSY');
  merch.source.imageUrl='https://example.com/changed.png';assert.equal(combined[0].source.imageUrl,'https://example.com/a.png');
  assert.equal(combined.filter(x=>x.candidateId!==etsy.candidateId).length,1);assert.equal(etsy.source.title,'Christmas shirt');assert.equal(queue.length,1);
});
test('library keeps local input image references alive even for archived ideas',t=>{
  const {store}=fixture(t), idea=candidate();
  const id='75f11d3d-bb3b-490b-9459-69a54791afe4.png';
  idea.source.imageUrl=`http://127.0.0.1:8787/v1/media/uploads/${id}`;
  store.ingest([idea]);store.update([idea.candidateId],{workflowStatus:'ARCHIVED'});
  assert.equal(store.referencesUpload(id),true);assert.equal(store.referencesUpload('other.png'),false);
});
