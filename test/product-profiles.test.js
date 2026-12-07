import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PRODUCT_PROFILES, matchesProductTitle, resolveProductProfile } from "../src/marketplace/product-profiles.js";
import { buildMarketplaceQuery } from "../src/marketplace/query-builder.js";
import { AmazonCollectorService } from "../src/marketplace/amazon-collector-service.js";

const titles = JSON.parse(readFileSync(new URL("./fixtures/amazon-product-titles.json", import.meta.url), "utf8"));

test("each Merch product profile matches its own product and rejects the other ten", () => {
  assert.equal(PRODUCT_PROFILES.length, 11);
  for (const profile of PRODUCT_PROFILES) {
    for (const sample of titles) assert.equal(matchesProductTitle(sample.title, profile.id), sample.id === profile.id, `${profile.id}: ${sample.title}`);
    assert.equal(matchesProductTitle("", profile.id), false);
  }
  assert.equal(matchesProductTitle("Funny Cat PopSockets Grip and Stand", "popsocket"), true);
  assert.equal(matchesProductTitle("Funny Cat Zip Hoodie", "hoodie"), true);
  assert.equal(resolveProductProfile("t-shirt").id, "standard-t-shirt");
  assert.equal(resolveProductProfile().id, "standard-t-shirt");
  assert.equal(matchesProductTitle("Christmas Baseball T-Shirts | Straight Fit"), true);
  assert.equal(matchesProductTitle("Christmas Baseball T Shirt"), true);
  assert.equal(matchesProductTitle("Christmas Baseball Long Sleeve T-Shirts | Straight Fit"), false);
});

test("all product profiles build the selected category, keyword and fallback", () => {
  for (const profile of PRODUCT_PROFILES) {
    const plan = buildMarketplaceQuery({ keyword: "funny cat", productType: profile.id, sort: "best_sellers", style: "retro" });
    assert.equal(plan.connectorProfile.productProfile, profile.id);
    assert.equal(plan.connectorProfile.productLabel, profile.label);
    assert.ok(plan.queryText.endsWith(profile.searchTerm));
    for (const value of [...plan.variations.map((item) => item.url), plan.connectorProfile.fallbackUrl]) {
      const url = new URL(value);
      assert.equal(url.searchParams.get("i"), profile.index);
      assert.equal(url.searchParams.get("bbn"), profile.browseNode);
      assert.equal(url.searchParams.get("s"), "exact-aware-popularity-rank");
      assert.equal(url.searchParams.get("rh"), "p_6:ATVPDKIKX0DER");
    }
    const alreadyTyped = buildMarketplaceQuery({ keyword: `funny cat ${profile.searchTerm}`, productType: profile.id });
    assert.equal(alreadyTyped.queryText, `funny cat ${profile.searchTerm}`);
  }
});

test("both keyword and pasted-URL collection pass the selected product to Python", async () => {
  for (const profile of PRODUCT_PROFILES) {
    const configs = [];
    const service = new AmazonCollectorService({ runWorker: async (config) => {
      configs.push(config);
      return { status: "OK", items: [] };
    } });
    await service.collect({ keyword: "funny cat", productType: profile.id });
    await service.collect({ searchUrl: "https://www.amazon.com/s?k=funny+cat", productType: profile.id });
    assert.equal(configs.length, 2);
    for (const config of configs) assert.equal(config.productProfile, profile.id);
  }
});

test("keyword and Search URL product menus match the shared catalog and default to T-Shirt", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  for (const id of ["product-type", "direct-product-type"]) {
    const menu = html.match(new RegExp(`<select id="${id}">(.*?)</select>`, "s"))[1];
    assert.deepEqual([...menu.matchAll(/<option value="([^"]+)"[^>]*>(.*?)<\/option>/g)].map((match) => ({ id: match[1], label: match[2] })), PRODUCT_PROFILES.map(({ id, label }) => ({ id, label })));
    assert.match(menu, /value="standard-t-shirt" selected>T-Shirt/);
  }
});
