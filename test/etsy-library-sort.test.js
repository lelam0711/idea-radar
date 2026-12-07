import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("Etsy library exposes persistent descending update, carts, and views sorting", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(html, /id="etsy-library-sort"/);
  assert.match(html, /value="updated_desc"/);
  assert.match(html, /value="carts_desc"/);
  assert.match(html, /value="views_desc"/);
  assert.match(html, /value="sales_desc"/);
  assert.match(html, /id="etsy-metric-sales"/);
  assert.match(app, /ETSY_LIBRARY_SORT_STORAGE_KEY/);
  assert.match(app, /compareEtsyListings\(left, right, sortMode\)/);
  assert.match(app, /leftSignal === null && rightSignal !== null/);
  assert.match(app, /updated\(right\) - updated\(left\)/);
  assert.match(app, /sales24h/);
});

test("Etsy Spy offers separate shop and direct keyword-result scan modes", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(html, /id="etsy-keyword-scan-mode"/);
  assert.match(html, /value="search_results"/);
  assert.match(html, /id="etsy-listing-target"[^>]+max="100"/);
  assert.match(app, /SEARCH_RESULTS/);
  assert.match(app, /ETSY_LISTING_TARGET_STORAGE_KEY/);
  assert.match(app, /Quét thẳng kết quả keyword/);
  assert.match(html, /id="etsy-shop-sort"/);
  assert.match(html, /value="date_desc"/);
  assert.match(html, /value="custom"/);
  assert.match(app, /ETSY_SHOP_SORT_STORAGE_KEY/);
});

test("Etsy keyword and listing controls use aligned captions and a full-width compact hint", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const css = await readFile(new URL("../public/font-fix.css", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(html, /id="etsy-listing-target-field"[^>]*><span class="etsy-field-caption">Number of Listing<\/span>/);
  assert.doesNotMatch(html, /Số listing cần kiểm tra/);
  assert.match(css, /\.etsy-field-caption \{[^}]*white-space: nowrap/);
  assert.match(css, /\.etsy-discovery-fields > \.etsy-target-help \{[^}]*grid-column: 1 \/ -1/);
  assert.match(html, /id="etsy-target-help" class="etsy-target-help"/);
  assert.match(app, /\$\("#etsy-target-help"\)\.textContent = direct/);
});
