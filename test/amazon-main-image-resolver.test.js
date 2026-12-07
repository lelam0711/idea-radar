import test from "node:test";
import assert from "node:assert/strict";
import { AmazonMainImageResolver, extractAmazonLandingImage } from "../src/media/amazon-main-image-resolver.js";

const layer = "2140%2C2000%7C815I%2BzC9xuL.png%7C0%2C0%2C2140%2C2000%2B0.0%2C0.0%2C2140.0%2C2000.0";
const small = `https://m.media-amazon.com/images/I/B1pppR4gVKL._CLa%7C${layer}_AC_SX342_.png`;
const large = `https://m.media-amazon.com/images/I/B1pppR4gVKL._CLa%7C${layer}_AC_SX466_.png`;

test("extracts the largest composite from Amazon landingImage dynamic data", () => {
  const json = JSON.stringify({ [small]: [342, 320], [large]: [466, 473] }).replace(/"/g, "&quot;");
  const found = extractAmazonLandingImage(`<main><img class="a-dynamic-image" data-a-dynamic-image="${json}" id="landingImage" data-old-hires=""></main>`);
  assert.equal(found.url, large);
  assert.deepEqual([found.width, found.height], [466, 473]);
});

test("extracts the composite from Amazon mobile landing image state", () => {
  const mobile = `<script type="a-state" data-a-state="{&quot;key&quot;:&quot;mobile-landing-image-data&quot;}">${JSON.stringify({ landingImageUrl: large })}</script>`;
  assert.equal(extractAmazonLandingImage(mobile).url, large);
});

test("resolves product-detail composite and preserves its layer chain", async () => {
  let calls = 0;
  const json = JSON.stringify({ [large]: [466, 473] }).replace(/"/g, "&quot;");
  const resolver = new AmazonMainImageResolver({ fetchImpl: async () => {
    calls += 1;
    return { ok: true, text: async () => `<img id="landingImage" data-old-hires="" data-a-dynamic-image="${json}">` };
  } });
  const rows = await resolver.resolveRows([
    { productId: "B0FKY1QKMB", imageUrl: "https://m.media-amazon.com/images/I/fallback._AC_UL320_.jpg" },
    { productId: "B0FKY1QKMB", imageUrl: "https://m.media-amazon.com/images/I/fallback._AC_UL320_.jpg" },
  ]);
  assert.equal(calls, 1);
  assert.equal(rows[0].imageSource, "amazon-product-main-composite");
  assert.equal(rows[0].imageUrl, `https://m.media-amazon.com/images/I/B1pppR4gVKL._CLa%7C${layer}_AC_SX1000_.png`);
});

test("falls back softly when Amazon blocks the product page", async () => {
  const resolver = new AmazonMainImageResolver({ fetchImpl: async () => ({ ok: false, status: 503 }) });
  const result = await resolver.resolve({ productUrl: "https://www.amazon.com/dp/B0FKY1QKMB", imageUrl: "https://m.media-amazon.com/images/I/fallback._AC_UL320_.jpg" });
  assert.equal(result.imageUrl, "https://m.media-amazon.com/images/I/fallback.jpg");
  assert.equal(result.imageSource, "amazon-search-original");
});

test("retries a Continue shopping response with the mobile product page", async () => {
  const requests = [];
  const json = JSON.stringify({ [large]: [466, 473] }).replace(/"/g, "&quot;");
  const resolver = new AmazonMainImageResolver({ fetchImpl: async (url, options) => {
    requests.push({ url, userAgent: options.headers["user-agent"] });
    if (requests.length === 1) return {
      ok: true,
      text: async () => '<form action="/errors_page/validateCaptcha"><h4>Click the button below to continue shopping</h4></form>',
    };
    return { ok: true, text: async () => `<img id="landingImage" data-old-hires="" data-a-dynamic-image="${json}">` };
  } });
  const result = await resolver.resolve({ productUrl: "https://www.amazon.com/dp/B0GV783F17" });
  assert.equal(requests.length, 2);
  assert.match(requests[1].url, /B0GV783F17\?th=1&psc=1$/);
  assert.match(requests[1].userAgent, /iPhone/);
  assert.equal(result.imageSource, "amazon-product-main-composite");
  assert.match(result.imageUrl, /_AC_SX1000_\.png$/);
});
