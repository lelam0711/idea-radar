import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { groupTrackedShops, shopSalesGroup } from "../public/etsy-shop-groups.js";
import { parseShopTotalSales } from "../extension/etsy-shop-sales.js";
import { EtsySpyStore, parseEtsyShopReference } from "../src/etsy/etsy-spy-store.js";
import { EtsySpyService } from "../src/etsy/etsy-spy-service.js";

function setup(t) {
  const baseDirectory = mkdtempSync(join(tmpdir(), "etsy-shop-groups-"));
  t.after(() => rmSync(baseDirectory, { recursive: true, force: true }));
  const store = new EtsySpyStore({ baseDirectory });
  return { store, service: new EtsySpyService({ store }) };
}

test("sales groups are mutually exclusive at every requested boundary and keep unknown separate", () => {
  for (const [count, level] of [[0,1],[5000,1],[5001,2],[10000,2],[10001,3],[20000,3],[20001,4],[50000,4],[50001,5],[100000,5],[100001,6],[null,0],[undefined,0],["",0],["oops",0],[-1,0]]) {
    assert.equal(shopSalesGroup(count).level, level, String(count));
  }
  const groups = groupTrackedShops([{shopName:"First",totalSales:5000},{shopName:"Second",totalSales:5001},{shopName:"Unknown"}]);
  assert.equal(groups.flatMap((group)=>group.shops).length,3);
});

test("parses lifetime sales including explicit zero and marks abbreviated counts", () => {
  assert.equal(parseShopTotalSales("4.9 rating · 123,456 Sales").totalSales,123456);
  assert.equal(parseShopTotalSales("0 sales").totalSales,0);
  assert.equal(parseShopTotalSales("20.7k sales · 20737 Sales").totalSales,20737);
  assert.equal(parseShopTotalSales("20.7k sales · 20737 Sales").totalSalesApproximate,false);
  assert.deepEqual(parseShopTotalSales("12.3k sales"),{totalSales:12300,totalSalesApproximate:true,totalSalesText:"12.3k sales"});
  assert.equal(parseShopTotalSales("3 people bought this in the last 24 hours"),null);
  assert.equal(parseShopTotalSales(""),null);
});

test("imports names and Etsy shop URLs safely, deduplicates, and persists unknown sales without scanning", (t) => {
  const {store,service}=setup(t);
  assert.equal(parseEtsyShopReference("https://www.etsy.com/uk/shop/GoodShop?ref=header"),"GoodShop");
  assert.equal(parseEtsyShopReference("GoodShop.etsy.com"),"goodshop");
  for(const bad of ["https://evil.test/shop/Fake","https://www.etsy.com/listing/123/foo","https://etsy.com@evil.test/shop/Fake","<script>","https://www.etsy.com/shop/GoodShop/other"]) assert.equal(parseEtsyShopReference(bad),null);
  const result=service.importShops("GoodShop\nhttps://www.etsy.com/shop/goodshop?ref=x\nNextShop\nhttps://evil.test/shop/Fake");
  assert.equal(result.added,2); assert.equal(result.duplicates,1); assert.equal(result.invalidEntries.length,1);
  assert.equal(result.library.shops.length,2);
  assert.equal(service.latestJob(),null);
  assert.equal(result.library.shops[0].totalSales,undefined);
  assert.equal(new EtsySpyStore({baseDirectory:store.baseDirectory}).trackedShops().length,2);
});

test("missing sales observations preserve the previous total, including actual zero",(t)=>{
  const {store}=setup(t);
  store.upsertShops([{shopName:"OldShop",totalSales:5000,sourceQuery:"cat"}]);
  store.upsertShops([{shopName:"OldShop",totalSales:null}]);
  let shop=store.trackedShops()[0];
  assert.equal(shop.totalSales,5000); assert.equal(shop.sourceQuery,"cat");
  store.upsertShops([{shopName:"OldShop",totalSales:0}]);
  shop=store.trackedShops()[0]; assert.equal(shop.totalSales,0);
  assert.ok(shop.totalSalesObservedAt);
});

test("group updates freeze the selected shops and restore that exact list after a restart",(t)=>{
  const {store,service}=setup(t);
  store.upsertShops([{shopName:"SmallShop",totalSales:100},{shopName:"MidShop",totalSales:8000},{shopName:"BigShop",totalSales:200000},{shopName:"UnknownShop"}]);
  const job=service.startScan({scanScope:"ALL_TRACKED",shopSalesGroup:"sales_5k_10k"});
  assert.deepEqual(service.extensionJobConfig(job.jobId).trackedShops.map(s=>s.shopName),["MidShop"]);
  service.handleExtensionEvent(job.jobId,{type:"shop_metadata",shop:{shopName:"MidShop",totalSales:12000}});
  assert.equal(store.trackedShops().find(s=>s.shopName==="MidShop").totalSales,12000);
  service.handleExtensionEvent(job.jobId,{type:"shop_metadata",shop:{shopName:"SmallShop",totalSales:99999}});
  assert.equal(store.trackedShops().find(s=>s.shopName==="SmallShop").totalSales,100);
  store.upsertShops([{shopName:"NewMidShop",totalSales:6000}]);
  const restored=new EtsySpyService({store});
  assert.deepEqual(restored.extensionJobConfig(job.jobId).trackedShops.map(s=>s.shopName),["MidShop"]);
  assert.equal(restored.getJob(job.jobId).shopSalesGroup,"sales_5k_10k");
});

test("rejects empty or unknown group scans and keeps all-shops behavior unchanged",(t)=>{
  const {store,service}=setup(t);
  store.upsertShops([{shopName:"UnknownShop"}]);
  assert.throws(()=>service.startScan({scanScope:"ALL_TRACKED",shopSalesGroup:"invalid"}),/không hợp lệ/);
  assert.throws(()=>service.startScan({scanScope:"ALL_TRACKED",shopSalesGroup:"sales_over_100k"}),/chưa có shop/);
  const job=service.startScan({scanScope:"ALL_TRACKED"});
  assert.equal(service.extensionJobConfig(job.jobId).trackedShops.length,1);
});
