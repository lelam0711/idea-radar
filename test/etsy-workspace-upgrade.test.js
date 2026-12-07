import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EtsySpyStore,isEtsyListingAllowed} from '../src/etsy/etsy-spy-store.js';
import {EtsySpyService} from '../src/etsy/etsy-spy-service.js';
import {EtsyKeywordStore,keywordSeeds} from '../src/etsy/etsy-keyword-store.js';
import {mergeDetail,extractEtsyPageSnapshot} from '../extension/etsy-browser-agent.js';
import {extractEtsyRelatedSearches} from '../extension/etsy-keyword-reader.js';
import {filterEtsyLibrary,etsyPage} from '../public/etsy-library-view.js';

const listing={listingId:'123',title:'Funny Cat Shirt',productUrl:'https://www.etsy.com/listing/123/cat-shirt',imageUrl:'https://i.etsystatic.com/123/il_fullxfull.jpg',shopName:'CatShop',views24h:25,carts:3,sourceQuery:'cat shirt'};
function fixture(fn){const baseDirectory=mkdtempSync(join(tmpdir(),'etsy-upgrade-'));try{return fn(new EtsySpyStore({baseDirectory}),baseDirectory);}finally{rmSync(baseDirectory,{recursive:true,force:true});}}

test('filter uses primary title, never recommendation image alt or URL keyword',()=>{
  assert.equal(isEtsyListingAllowed({...listing,imageAlt:'A necklace and mug',sourceUrl:'https://etsy.com/listing/123/disney-ornament',productUrl:'https://etsy.com/listing/123/custom-shirt'}).allowed,true);
  const decision=isEtsyListingAllowed({...listing,title:'Disney Cat Shirt'});assert.equal(decision.allowed,false);assert.equal(decision.matchedField,'title');assert.equal(decision.policyVersion,2);
  assert.equal(isEtsyListingAllowed({...listing,title:'Embroidered Cat Shirt'},{excludeUnrelatedProducts:false}).allowed,false);
});
test('main detail badges do not inherit recommendation body signals',()=>{
  const empty=mergeDetail({...listing,views24h:null,carts:null},{body:'100 views in the last 24 hours. In 20 carts',interestText:'',detail:{}});
  assert.equal(empty.views24h,null);assert.equal(empty.carts,null);
  const primary=mergeDetail(listing,{interestText:'15 views in the last 24 hours. In 20+ carts. In demand. 3 people bought this in the last 24 hours',interestScope:'PRIMARY_BUY_BOX',detail:{}});
  assert.equal(primary.views24h,15);assert.equal(primary.carts,20);assert.equal(primary.sales24h,3);assert.equal(primary.interestScope,'PRIMARY_BUY_BOX');
});
test('current Etsy alp buybox is the scoped signal source',()=>{
  const old={document:globalThis.document,location:globalThis.location};
  try{
    globalThis.location={href:listing.productUrl,hostname:'www.etsy.com',pathname:'/listing/123/cat-shirt'};
    globalThis.document={title:'Cat Shirt',body:{innerText:'999 views in the last 24 hours'},querySelectorAll:()=>[],querySelector:s=>s.startsWith('.alp-primary__area--buybox')?{innerText:'In 7 carts',querySelectorAll:()=>[]}:null};
    const snapshot=extractEtsyPageSnapshot();assert.equal(snapshot.interestText,'In 7 carts');assert.equal(snapshot.interestScope,'PRIMARY_BUY_BOX');
  }finally{Object.assign(globalThis,old);}
});
test('missing metrics and invalid image on rescan retain values with old observation dates',()=>fixture(store=>{
  store.upsertListings([{...listing,interestSignals:['25 views in the last 24 hours','In 3 carts']}]);
  const first=store.snapshot().listings[0];store.updateListings(['123'],{workflowStatus:'WORTH_DOING',notes:'keep this'});
  store.upsertListings([{...listing,imageUrl:'https://i.etsystatic.com/iusa/avatar.jpg',views24h:null,carts:null,sourceQuery:'funny cat',viewsObserved:false,cartsObserved:false}]);
  const next=store.snapshot().listings[0];assert.equal(next.imageUrl,first.imageUrl);assert.equal(next.views24h,25);assert.equal(next.lastViewsObservedAt,first.lastViewsObservedAt);
  assert.equal(next.workflowStatus,'WORTH_DOING');assert.equal(next.notes,'keep this');assert.deepEqual(next.sourceQueries,['cat shirt','funny cat']);assert.deepEqual(next.interestSignals,first.interestSignals);
}));
test('ignore/archive/restore is non-destructive and ignored listings cannot reimport',()=>fixture(store=>{
  store.upsertListings([listing]);store.deleteListings(['123']);store.upsertListings([{...listing,views24h:999}]);
  assert.equal(store.snapshot().listings.length,0);assert.equal(store.snapshot().archivedListings[0].views24h,25);
  store.updateListings(['123'],{workflowStatus:'NEW'});assert.equal(store.snapshot().listings.length,1);
  store.updateListings(['123'],{workflowStatus:'ARCHIVED'});assert.equal(JSON.parse(readFileSync(store.dataPath)).listings.length,1);
}));
test('startup never cleans user data and corrupt JSON cannot be overwritten',()=>fixture(store=>{
  store.updateFilters({excludeCopyrightRisk:false});store.upsertListings([{...listing,title:'Disney Shirt'}]);
  const data=JSON.parse(readFileSync(store.dataPath));data.filters.excludeCopyrightRisk=true;data.extra={keep:1};writeFileSync(store.dataPath,JSON.stringify(data));
  new EtsySpyService({store});assert.equal(store.snapshot().listings.length,1);
  store.updateListings(['123'],{workflowStatus:'ARCHIVED'});assert.deepEqual(JSON.parse(readFileSync(store.dataPath)).extra,{keep:1});
  writeFileSync(store.dataPath,'broken');assert.throws(()=>store.deleteListings(['123']),/bảo vệ dữ liệu/);assert.equal(readFileSync(store.dataPath,'utf8'),'broken');
}));
test('pinned and partially inspected shops cannot be pruned as empty',()=>fixture(store=>{
  store.upsertShops([{shopName:'Pinned'},{shopName:'Partial'}]);store.pinShop('Pinned',true);
  assert.equal(store.completeShopScan('Pinned',{listingCount:0,status:'OK'}).removed,false);
  assert.equal(store.completeShopScan('Partial',{listingCount:0,status:'DETAIL_LIMIT'}).removed,false);assert.equal(store.snapshot().shops.length,2);
}));
test('selected refresh freezes only selected IDs through restart',()=>fixture(store=>{
  store.upsertListings([listing,{...listing,listingId:'456',productUrl:'https://etsy.com/listing/456/cat'}]);
  let service=new EtsySpyService({store});assert.throws(()=>service.startScan({scanScope:'EXISTING_LISTINGS',listingIds:[]}),/Không có/);
  const job=service.startScan({scanScope:'EXISTING_LISTINGS',listingIds:['456']});service=new EtsySpyService({store});assert.deepEqual(service.extensionJobConfig(job.jobId).existingListings.map(x=>x.listingId),['456']);
}));
test('library filters and pagination include archived only on explicit request',()=>{
  const items=Array.from({length:101},(_,i)=>({...listing,listingId:String(i),workflowStatus:i===100?'ARCHIVED':'NEW',sourceQueries:['cat'],lastUpdatedAt:'2020-01-01'}));
  const active=filterEtsyLibrary(items,{status:'ACTIVE',source:'cat',freshness:'STALE',carts:3});assert.equal(active.length,100);assert.equal(etsyPage(active,3).items.length,4);assert.equal(etsyPage(active,99).page,3);
  assert.equal(filterEtsyLibrary(items,{status:'ARCHIVED'}).length,1);
});
test('keyword cache/provenance are durable; ignore survives discovery; no fabricated volume',()=>fixture((_store,baseDirectory)=>{
  let store=new EtsyKeywordStore({baseDirectory});store.observe('cat',[{keyword:'Funny Cat Shirt',seed:'cat',source:'ETSY_RELATED',url:'https://www.etsy.com/search?q=funny+cat+shirt'}]);
  store.update(['funny cat shirt'],{status:'IGNORED'});store=new EtsyKeywordStore({baseDirectory});store.upsert([{keyword:'funny cat shirt',seed:'funny',source:'TITLE_PHRASE'}]);
  const row=store.snapshot().keywords[0];assert.equal(row.status,'IGNORED');assert.equal(row.provenance.length,2);assert.ok(store.cached('cat'));assert.equal(store.cached('cat',Date.now()+86400001),null);assert.equal(row.searchVolume,undefined);
  store.recordScan('funny cat shirt',2);assert.equal(store.snapshot().keywords[0].lastNewCandidates,2);assert.equal(store.snapshot().keywords[0].status,'IGNORED');
}));
test('local keyword phrases remain labelled local and bounded seed input',()=>fixture((_store,baseDirectory)=>{
  const store=new EtsyKeywordStore({baseDirectory});const result=store.discoverLocal('cat',[{...listing,title:'Funny Cat Shirt, Cat Mum Sweatshirt'}]);assert.ok(result.keywords.length);
  assert.ok(result.keywords.every(x=>x.provenance.every(p=>p.source!=='ETSY_RELATED')));assert.throws(()=>keywordSeeds(''),/1–20/);assert.throws(()=>keywordSeeds(Array.from({length:21},(_,i)=>String(i))),/1–20/);
}));
test('related reader only accepts explicit related search anchors, dedupes and bounds',()=>{
  const old={document:globalThis.document,location:globalThis.location};try{
    const related={innerText:'Related Searches',parentElement:{querySelectorAll:()=>[{href:'https://www.etsy.com/search?q=cat+shirt'},{href:'https://www.etsy.com/search?q=cat+shirt'},{href:'https://evil.test/search?q=cat'},{href:'https://www.etsy.com/shop/Test?q=not-a-search'}]}};
    globalThis.document={querySelectorAll:()=>[related,{innerText:'Expand your interests'}]};globalThis.location={href:'https://www.etsy.com/search?q=cat'};
    const rows=extractEtsyRelatedSearches();assert.equal(rows.length,1);assert.equal(rows[0].keyword,'cat shirt');assert.equal(rows[0].source,'ETSY_RELATED');
  }finally{Object.assign(globalThis,old);}
});
test('keyword discovery shares job lock, persists checkpoint, dedupes events and uses cache',()=>fixture(store=>{
  let service=new EtsySpyService({store});const job=service.startScan({scanScope:'KEYWORD_DISCOVERY',seeds:'cat'});
  assert.throws(()=>service.startScan({keyword:'dog'}),/đang chạy/);
  const event={type:'keywords',seed:'cat',keywords:[{keyword:'cat shirt',source:'ETSY_RELATED'}]};service.handleExtensionEvent(job.jobId,event);service.handleExtensionEvent(job.jobId,event);
  assert.equal(service.getJob(job.jobId).progress.discoveredKeywords,1);service.handleExtensionEvent(job.jobId,{type:'checkpoint',checkpoint:{keywordIndex:1}});
  service=new EtsySpyService({store});assert.equal(service.extensionJobConfig(job.jobId).resumeCheckpoint.keywordIndex,1);
  service.handleExtensionEvent(job.jobId,{type:'complete',result:{status:'OK'}});
  const cached=service.startScan({scanScope:'KEYWORD_DISCOVERY',seeds:'cat'});assert.equal(cached.status,'COMPLETED');assert.equal(service.claimableJob(),null);assert.equal(store.snapshot().listings.length,0);
}));
