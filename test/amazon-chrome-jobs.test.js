import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AmazonChromeJobs } from '../src/marketplace/amazon-chrome-jobs.js';
import { RunStore } from '../src/runs/run-store.js';
import { amazonMarketFailures, amazonTitleMatches, amazonQueryMatches } from '../extension/amazon-rules.js';
import { resolveProductProfile } from '../src/marketplace/product-profiles.js';
import { CANDIDATE_FILTER_PROFILES } from '../src/marketplace/candidate-filter-profiles.js';
import { RELATED_RISK_TERMS, relatedRiskReason } from '../src/marketplace/amazon-related-policy.js';

function fixture(t) {
  const baseDirectory = mkdtempSync(join(tmpdir(), 'radar-chrome-test-'));
  t.after(()=>rmSync(baseDirectory, { recursive: true, force: true }));
  const runStore = new RunStore({ baseDirectory });
  const owner = runStore.saveRun({ data: { queryForm: { keyword: 'through the snow' }, promptLab: { queue: [{ id: 'preserve-me' }] } } });
  const service = new AmazonChromeJobs({ baseDirectory, runStore });
  return { service, owner, runStore, baseDirectory };
}
const item = { productId: 'B0HJRJSTY3', title: 'Smashing Through The Snow Baseball T-Shirt', isMerch: true,
  imageUrl: 'https://m.media-amazon.com/images/I/test.png', relatedSourceProductIds: ['B0CM9VN2RK'], relatedPosition: 1 };

test('Chrome jobs persist checkpoints and complete only their owning run', async t => {
  const { service, owner, runStore, baseDirectory } = fixture(t);
  const job = await service.create({ keyword: 'through the snow', collectionMode: 'related_products', limit: 1 }, owner.runId);
  assert.equal(job.status, 'QUEUED');
  const claim = service.claim(job.jobId);
  assert.equal(claim.config.productRules.id, 'standard-t-shirt');
  assert.ok(claim.config.variationUrls[0].startsWith('https://www.amazon.com/s?'));
  await service.event(job.jobId, { type: 'checkpoint', checkpoint: { items: [], sources: [{ productId: 'B0CM9VN2RK' }], sourceIndex: 0 }, message: 'Đọc nguồn 1' });
  const reloaded = new AmazonChromeJobs({ baseDirectory, runStore });
  assert.equal(reloaded.claim(job.jobId).checkpoint.sources.length, 1);
  const other = runStore.saveRun({ data: { queryForm: { keyword: 'other topic' }, collectedItems: [] } });
  const result = await reloaded.event(job.jobId, { type: 'complete', report: { status: 'OK', items: [item, { ...item, productId: 'B08KKP3TYG', brand: 'My Little Pony' }], statuses: [] } });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.result.collection.total, 1);
  assert.equal(result.result.candidateResult.run.chromeJobId, job.jobId);
  assert.equal(runStore.listRuns().activeRunId, other.runId);
  assert.equal(runStore.getRun(other.runId).data.collectedItems.length, 0);
  assert.equal(runStore.getRun(owner.runId).data.collectedItems.length, 1);
  assert.equal(runStore.getRun(owner.runId).data.promptLab.queue[0].id, 'preserve-me');
});

test('blocked jobs require explicit resume; cancel cannot be undone by a late event', async t => {
  const { service, owner } = fixture(t);
  const job = await service.create({ keyword: 'cat' }, owner.runId);
  service.claim(job.jobId);
  await service.event(job.jobId, { type: 'pause', message: 'Xác minh Amazon' });
  assert.equal(service.next(), null);
  assert.equal((await service.action(job.jobId, 'resume')).status, 'QUEUED');
  assert.equal(service.next().jobId, job.jobId);
  await service.action(job.jobId, 'cancel');
  await assert.rejects(service.event(job.jobId, { type: 'checkpoint' }), /CANCELLED/);
});

test('manual stop preserves the collected candidates and checkpoint without clearing queue', async t => {
  const { service, owner, runStore } = fixture(t);
  const job = await service.create({ keyword: 'snow', collectionMode: 'related_products', limit: 1 }, owner.runId);
  service.claim(job.jobId);
  await service.event(job.jobId, { type: 'checkpoint', checkpoint: { sources: [{ productId: 'B0CM9VN2RK' }], items: [item], statuses: [], sourceIndex: 0, childIndex: 1 } });
  const stopped = await service.action(job.jobId, 'cancel');
  assert.equal(stopped.status, 'CANCELLED');
  assert.equal(stopped.result.collection.total, 1);
  assert.equal(stopped.result.collection.cancelled, true);
  assert.equal(service.read(job.jobId).checkpoint.childIndex, 1);
  assert.equal(runStore.getRun(owner.runId).data.collectedItems.length, 1);
  assert.equal(runStore.getRun(owner.runId).data.promptLab.queue.length, 1);
});

test('deleted sessions cannot be recreated by the Chrome worker', async t => {
  const { service, owner, runStore } = fixture(t);
  const job = await service.create({ keyword: 'cat' }, owner.runId);
  runStore.deleteRun(owner.runId);
  assert.equal(service.next(), null);
  await assert.rejects(service.event(job.jobId, { type: 'complete', report: { items: [] } }), /Run not found/);
});

test('Chrome filter boundaries preserve cents, 50 sales and inclusive exact-title counts', () => {
  const value = { isMerch: true, price: 15.01, sales30d: 50, directCompetitorCount: 1000, directCompetitorCountRelation: 'eq' };
  assert.deepEqual(amazonMarketFailures(value, CANDIDATE_FILTER_PROFILES.potential_standard), []);
  assert.deepEqual(amazonMarketFailures(value, CANDIDATE_FILTER_PROFILES.potential_strict), []);
  assert.ok(amazonMarketFailures({ ...value, price: 15 }, CANDIDATE_FILTER_PROFILES.potential_50_plus).length);
  assert.ok(amazonMarketFailures({ ...value, directCompetitorCountRelation: 'gt' }, CANDIDATE_FILTER_PROFILES.potential_standard).length);
  assert.deepEqual(amazonMarketFailures({ ...value, directCompetitorCountRelation: 'gt' }, CANDIDATE_FILTER_PROFILES.potential_strict), []);
  assert.equal(amazonTitleMatches('Baseball Christmas Ornament', resolveProductProfile()), false);
  assert.equal(amazonQueryMatches('through the snow shirt', { title: 'Through The Snow T-Shirt' }, CANDIDATE_FILTER_PROFILES.balanced), true);
});

test('generic rock band is allowed while named brands remain blocked', () => {
  assert.ok(!RELATED_RISK_TERMS.includes('rock band'));
  assert.equal(relatedRiskReason({title:'Cat Rock Band Funny T-Shirt'}),null);
  assert.match(relatedRiskReason({title:'Star Wars Christmas T-Shirt'}), /star wars/);
  assert.match(relatedRiskReason({title:'My Little Pony T-Shirt'}), /little pony/);
  assert.match(relatedRiskReason({title:'Metallica Christmas T-Shirt'}), /metallica/);
});

test('legacy related resume rechecks unproven short reads and removed-rule rejects without clearing candidates', async t => {
  const { service, owner, runStore } = fixture(t);
  const created = await service.create({ keyword:'snow',collectionMode:'related_products',limit:5 }, owner.runId);
  const job = service.read(created.jobId);
  job.status='BLOCKED'; job.config.relatedRiskTerms.push('rock band');
  job.checkpoint = {sourceIndex:3,childIndex:1,sourceRows:[{productId:'B000000004'}],items:[item],
    sources:[1,2,3,4,5].map(i=>({productId:`B00000000${i}`})), statuses:[
      {stage:'RELATED_SOURCE',productId:'B000000001',relatedSlotsRead:8,items:[]},
      {stage:'RELATED_SOURCE',productId:'B000000002',relatedSlotsRead:7,relatedStopReason:'END_OF_CAROUSEL',items:[]},
      {stage:'RELATED_SOURCE',productId:'B000000003',relatedSlotsRead:8,items:[{reason:'brand/copyright: rock band'}]},
      {stage:'RELATED_SOURCE',productId:'B000000004',relatedSlotsRead:7,items:[]},
    ]};
  service.save(job);
  await service.action(job.jobId,'resume');
  const resumed=service.read(job.jobId);
  assert.equal(resumed.status,'QUEUED');
  assert.equal(resumed.checkpoint.sourceIndex,1);
  assert.equal(resumed.checkpoint.relatedResumeThrough,3);
  assert.deepEqual(resumed.checkpoint.relatedRecheckSourceIds,['B000000002','B000000003','B000000004']);
  assert.deepEqual(resumed.checkpoint.items,[item]);
  assert.equal(resumed.checkpoint.sourceRows,null);
  assert.equal(resumed.checkpoint.childIndex,0);
  assert.equal(resumed.checkpoint.relatedReadPolicyVersion,2);
  assert.ok(!resumed.config.relatedRiskTerms.includes('rock band'));
  assert.equal(runStore.getRun(owner.runId).data.promptLab.queue[0].id,'preserve-me');
  assert.equal((await service.action(job.jobId,'resume')).status,'QUEUED');
});

test('new-policy resume preserves an in-flight source and does not rewind again', async t=>{
  const { service, owner }=fixture(t);
  const created=await service.create({keyword:'snow',collectionMode:'related_products',limit:2},owner.runId);
  const job=service.read(created.jobId);
  job.status='BLOCKED';job.checkpoint={relatedReadPolicyVersion:2,sourceIndex:1,childIndex:3,sourceRows:[{productId:'B000000002'}],items:[item],sources:[],statuses:[]};
  service.save(job);
  await service.action(job.jobId,'resume');
  const cp=service.read(job.jobId).checkpoint;
  assert.equal(cp.sourceIndex,1);assert.equal(cp.childIndex,3);assert.equal(cp.sourceRows.length,1);
});
