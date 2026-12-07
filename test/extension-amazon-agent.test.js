import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { firstRelatedRows } from '../extension/amazon-browser-agent.js';
test('Merch Spy is Chrome first with explicit Edge fallback, paired bridge and resumable jobs', () => {
  const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const manifest = JSON.parse(read('extension/manifest.json'));
  assert.equal(manifest.version, '0.11.35');
  assert.ok(manifest.host_permissions.includes('https://www.amazon.com/*'));
  assert.match(read('extension/idea-radar-download-bridge.js'), /START_AMAZON_SCAN/);
  assert.match(read('extension/background.js'), /pollAmazonJob/);
  const agent = read('extension/amazon-browser-agent.js');
  assert.doesNotMatch(agent, /active:\s*true|windows\.create|webdriver|selenium/i);
  assert.match(agent, /tab\.id !== workerId/);
  assert.match(agent, /RESTORE_SCROLL/);
  assert.match(agent, /checkpoint/);
  assert.match(agent, /browserWorkers\(\)\.ensure\('amazon'/);
  assert.match(agent, /browserWorkers\(\)\.close\('amazon'/);
  assert.match(read('extension/background.js'), /STOP_AMAZON_SCAN/);
  assert.match(read('public/index.html'), /value="chrome" selected/);
  assert.match(read('public/app.js'), /browser: 'edge'/);
});

test('Chrome related waits for the carousel and appends only position eight', async () => {
  const first = Array.from({ length: 7 }, (_,i)=>({productId:`A${i}`,position:i+1}));
  let polls = 0, clicked = false;
  const actions = [];
  const result = await firstRelatedRows(1, { items: first }, async (_id,action) => {
    actions.push(action || 'READ');
    if (action === 'NEXT') { clicked = true; return {}; }
    const changed = clicked && ++polls >= 3;
    return { related: { page: changed ? 2 : 1, pageCount: 2, inViewport: true, items: changed ? [{productId:'EIGHT'},{productId:'NINE'}] : first } };
  }, async ()=>{});
  assert.equal(result.rows.length, 8);
  assert.equal(result.rows[7].productId, 'EIGHT');
  assert.equal(result.rows[7].position, 8);
  assert.equal(result.advanced, true);
  assert.equal(actions[0], 'SCROLL_RELATED', 'must initialize an already-populated offscreen carousel');
  assert.equal(result.complete, true);
});

test('an offscreen populated carousel is scrolled before Next, not just when empty', async () => {
  const first = Array.from({ length: 7 }, (_,i)=>({productId:`A${i}`}));
  let initialized = false, page = 1;
  const result = await firstRelatedRows(1, { items: first }, async (_id, action) => {
    if (action === 'SCROLL_RELATED') initialized = true;
    if (action === 'NEXT' && initialized) page++;
    return { related: { page, pageCount: 2, inViewport: initialized, items: page === 1 ? first : [{productId:'EIGHT'}] } };
  }, async()=>{});
  assert.equal(result.rows.length, 8);
  assert.equal(result.rows[7].productId, 'EIGHT');
});

test('failed Next pauses instead of silently accepting only seven slots', async () => {
  const first = Array.from({ length: 7 }, (_,i)=>({productId:`A${i}`}));
  let nextCalls = 0;
  await assert.rejects(firstRelatedRows(1, { items: first }, async (_id, action) => {
    if (action === 'NEXT') nextCalls++;
    return { related: { page: 1, pageCount: 2, canNext: true, items: first } };
  }, async()=>{}), error=>error.code === 'BLOCKED' && error.relatedReadIncomplete);
  assert.equal(nextCalls, 2);
});

test('narrow carousels read multiple pages but only first eight positions, without backfill', async () => {
  let page = 1;
  const result = await firstRelatedRows(1, {}, async (_id, action) => {
    if (action === 'NEXT') page++;
    return { related: { page, pageCount: 3, items: Array.from({length:3},(_,i)=>({productId:`P${page}-${i}`})) } };
  }, async()=>{});
  assert.equal(result.rows.length, 8);
  assert.deepEqual(result.rows.map(row=>row.position), [1,2,3,4,5,6,7,8]);
  assert.equal(result.rows.at(-1).productId, 'P3-1');
  assert.equal(result.pagesRead, 3);
});

test('a genuinely exhausted short carousel is recorded as such', async () => {
  const rows = Array.from({length:5},(_,i)=>({productId:`A${i}`}));
  const result = await firstRelatedRows(1, {}, async (_id, action) => {
    assert.notEqual(action, 'NEXT');
    return { related: { page: 1, pageCount: 1, canNext: false, items: rows } };
  }, async()=>{});
  assert.equal(result.rows.length, 5);
  assert.equal(result.stopReason, 'END_OF_CAROUSEL');
  assert.equal(result.complete, true);
  assert.equal(result.endEvidence.reason, 'EXPLICIT_LAST_PAGE_STABLE');
  assert.equal(result.endEvidence.observations, 6);
});

test('reranked ads on the same page cannot masquerade as position eight', async () => {
  let clicked = false;
  await assert.rejects(firstRelatedRows(1, {}, async (_id, action) => {
    if (action === 'NEXT') clicked = true;
    return { related: { page:1, pageCount:2, items: Array.from({length:7},(_,i)=>({productId:`${clicked?'NEW':'OLD'}${i}`})) } };
  }, async()=>{}), /7\/8 vị trí/);
});

test('page two loading placeholders cannot be mistaken for the eighth product', async () => {
  const first = Array.from({length:7},(_,i)=>({productId:`A${i}`,title:`Product ${i}`}));
  let clicked = false, polls = 0;
  const result = await firstRelatedRows(1, {}, async (_id,action) => {
    if (action === 'NEXT') clicked = true;
    const ready = clicked && ++polls >= 4;
    return { related: { page:clicked?2:1, pageCount:2, items:!clicked?first:ready?[{productId:'EIGHT',title:'Eighth product'}]:[{productId:'',title:''}] } };
  }, async()=>{});
  assert.equal(result.rows[7].productId, 'EIGHT');
});

test('missing Next without an explicit page count is not end-of-carousel proof', async () => {
  const items = Array.from({length:7},(_,i)=>({productId:`P${i}`}));
  await assert.rejects(firstRelatedRows(1, {}, async()=>({related:{page:1,pageCount:null,canNext:false,nextControl:'MISSING',items}}),async()=>{}), /chưa xác nhận được hết carousel/);
});

test('transient Page 1 of 1 waits for initialized pagination before declaring the end', async () => {
  const items = Array.from({length:7},(_,i)=>({productId:`P${i}`}));
  let reads = 0, next = false;
  const result = await firstRelatedRows(1, {}, async(_id,action)=>{
    if(action === 'NEXT') next = true;
    if(!action) reads++;
    const ready = reads >= 6;
    return {related:{page:next?2:1,pageCount:ready?2:1,canNext:ready && !next,nextControl:ready?'AVAILABLE':'MISSING',
      items:next?[{productId:'EIGHT'}]:items}};
  },async()=>{});
  assert.equal(result.rows.length,8);
  assert.equal(result.rows[7].productId,'EIGHT');
  assert.equal(result.stopReason,'FIRST_EIGHT_READ');
});

test('busy carousel cannot be certified as a short final page', async()=>{
  const items = Array.from({length:7},(_,i)=>({productId:`P${i}`}));
  await assert.rejects(firstRelatedRows(1,{},async()=>({related:{page:1,pageCount:1,canNext:false,loading:true,items}}),async()=>{}), error=>error.code==='BLOCKED' && error.relatedDiagnostic.loading === true);
});

test('server-rendered Page 1 of 1 is ignored until the carousel initializes', async()=>{
  const items=Array.from({length:7},(_,i)=>({productId:`P${i}`}));
  let reads=0,next=false;
  const result=await firstRelatedRows(1,{},async(_id,action)=>{
    if(action === 'NEXT'){ assert.ok(reads>=10,'must not click before initialization'); next=true; }
    if(!action) reads++;
    const initialized=reads>=10;
    return {related:{initialized,configuredItemCount:400,page:next?2:1,pageCount:initialized?58:1,canNext:initialized,
      items:next?[{productId:'EIGHT'}]:items}};
  },async()=>{});
  assert.equal(result.rows[7].productId,'EIGHT');
});

test('configured remaining items contradict a premature last-page counter', async()=>{
  const items=Array.from({length:7},(_,i)=>({productId:`P${i}`}));
  await assert.rejects(firstRelatedRows(1,{},async()=>({related:{initialized:true,configuredItemCount:400,page:1,pageCount:1,canNext:false,items}}),async()=>{}), /chưa xác nhận được hết carousel/);
});

test('carousel API reads exactly eight raw positions even when DOM never initializes', async()=>{
  const rows=Array.from({length:8},(_,i)=>({productId:`B00000000${i}`,title:`Product ${i}`,position:i+1}));
  const actions=[];
  const result=await firstRelatedRows(1,{apiReady:true,initialized:false,heading:'Products related to this item'},async(_id,action)=>{
    actions.push(action);
    assert.equal(action,'RELATED_API');
    return {relatedApi:{status:'OK',rows,initialCount:7,apiOffset:7,apiItemsReceived:14,apiPath:'/sspa/paginate'}};
  },async()=>{throw new Error('should not wait for UI initialization');});
  assert.equal(result.readMethod,'CAROUSEL_API');
  assert.equal(result.rows.length,8);
  assert.equal(result.advanced,false,'API must not change the user carousel');
  assert.deepEqual(actions,['RELATED_API']);
});

test('carousel API refuses a missing slot rather than filtering or backfilling', async()=>{
  const rows=Array.from({length:7},(_,i)=>({productId:`B00000000${i}`,title:'Product',position:i+1}));
  await assert.rejects(firstRelatedRows(1,{apiReady:true},async()=>({relatedApi:{status:'OK',rows}}),async()=>{}),/chưa trả đủ đúng 8 vị trí/);
});

test('HTTP verification/rate-limit response pauses without trying to evade it through UI', async()=>{
  const actions=[];
  await assert.rejects(firstRelatedRows(1,{apiReady:true},async(_id,action)=>{
    actions.push(action);return {relatedApi:{status:'BLOCKED',reason:'PAGINATION_HTTP_429'}};
  },async()=>{}),/HTTP_429/);
  assert.deepEqual(actions,['RELATED_API']);
});
