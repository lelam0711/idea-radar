import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../collector/amazon_related.py", import.meta.url), "utf8")
  .match(/RELATED_BLOCK_SCRIPT = r"""([\s\S]*?)"""/)[1];

function extract(labels) {
  const body = {};
  const headings = labels.map((label, index) => {
    const title = `Baseball Christmas ${index} T-Shirt`;
    const asin = `B${index}00000001`;
    const link = { href: `https://www.amazon.com/dp/${asin}`, textContent: title, getAttribute: () => null };
    const card = {
      innerText: title, getBoundingClientRect: () => ({ width: 100, left: 0, right: 100 }),
      getAttribute: name => name === "data-asin" ? asin : "",
      querySelectorAll: () => [link],
      querySelector: selector => selector === "img" ? { alt: title, getAttribute: () => "https://example.com/tee.jpg" } : null,
      contains: () => false,
    };
    const section = {
      parentElement: body,
      querySelector: selector => selector.includes("ol.a-carousel") ? {} : null,
      querySelectorAll: selector => selector === ".a-carousel-card" ? [card] : [],
      getBoundingClientRect: () => ({ left: 0, right: 800 }),
    };
    return { textContent: label, parentElement: section, closest: () => null };
  });
  const document = { body, readyState: "complete", querySelectorAll: () => headings, querySelector: () => null };
  return JSON.parse(JSON.stringify(runInNewContext(`(function(){${script}})()`, { document, URL })));
}

test("recognizes the observed Deals on related products label", () => {
  const result = extract(["Deals on related products"]);
  assert.equal(result.status, "OK");
  assert.equal(result.heading, "Deals on related products");
  assert.equal(result.items.length, 1);
});

test("uses one preferred related block, never merges every carousel", () => {
  const result = extract(["Deals on related products", "Products related to this item", "Related products with free delivery on eligible orders"]);
  assert.equal(result.heading, "Products related to this item");
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].productId, "B100000001");
});

test("never substitutes a same-design or also-viewed widget", () => {
  const result = extract(["More products with this design", "Customers also viewed these products"]);
  assert.equal(result.status, "RELATED_BLOCK_NOT_FOUND");
  assert.deepEqual(result.items, []);
});
