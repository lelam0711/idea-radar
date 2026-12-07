import test from "node:test";
import assert from "node:assert/strict";
import { EtsyNavigationPacer } from "../extension/etsy-pacing.js";
import { extractEtsyPageSnapshot, assertReadable, confirmEtsyVerification, sendEtsyEvent } from "../extension/etsy-browser-agent.js";

function fixture() {
  let clock = 1_000_000;
  const data = {};
  const waits = [];
  const storage = { get: async (key) => ({ [key]: structuredClone(data[key]) }), set: async (value) => Object.assign(data, structuredClone(value)) };
  const create = (options = {}) => new EtsyNavigationPacer({
    storage, settings: { enabled: true, minIntervalSeconds: 10, pagesBeforeBreak: 3, breakMinutes: 1 },
    now: () => clock, sleep: async (ms) => { clock += ms; }, onWait: async (info) => waits.push(info), ...options,
  });
  return { create, waits, data, now: () => clock, advance: (ms) => { clock += ms; } };
}

test("paces every page and preserves the next batch break across job instances", async () => {
  const f = fixture();
  const pacer = f.create();
  await pacer.beforeNavigation();
  await pacer.beforeNavigation();
  await pacer.beforeNavigation();
  assert.equal(f.now(), 1_020_000);
  const nextJob = f.create();
  const fourth = await nextJob.beforeNavigation();
  assert.equal(f.now(), 1_080_000);
  assert.equal(fourth.pagesSinceBreak, 1);
  assert.ok(f.waits.some((item) => item.reason === "BATCH_BREAK"));
});

test("a cancelled wait sends no new navigation and a new instance honors the saved cooldown", async () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) await f.create().beforeNavigation();
  const last = f.data.ideaRadarEtsyPacingV1.lastNavigationAt;
  let checks = 0;
  await assert.rejects(f.create({ onCheck: async () => { if (++checks === 3) throw new Error("cancelled"); } }).beforeNavigation(), /cancelled/);
  assert.equal(f.data.ideaRadarEtsyPacingV1.lastNavigationAt, last);
  assert.equal(f.data.ideaRadarEtsyPacingV1.cooldownUntil, last + 60_000);
  await f.create().beforeNavigation();
  assert.equal(f.now(), last + 60_000);
  assert.equal(f.data.ideaRadarEtsyPacingV1.pages, 1);
});

test("a sufficiently long idle gap satisfies the rest without adding another cooldown", async () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) await f.create().beforeNavigation();
  f.advance(120_000);
  const now = f.now();
  const result = await f.create().beforeNavigation();
  assert.equal(f.now(), now);
  assert.equal(result.pagesSinceBreak, 1);
});

test("recognizes a challenge iframe and a verification title even when Etsy body text is empty", () => {
  const oldDocument = globalThis.document;
  const oldLocation = globalThis.location;
  const oldStyle = globalThis.getComputedStyle;
  globalThis.location = { href: "https://www.etsy.com/listing/123/test", hostname: "www.etsy.com", pathname: "/listing/123/test" };
  try {
    globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
    for (const iframe of [false, true]) {
      globalThis.document = { title: iframe ? "Etsy.com" : "Verification Required", body: { innerText: "" },
        querySelectorAll: (selector) => iframe && selector.startsWith("iframe") ? [{ getBoundingClientRect: () => ({ width: 300, height: 200 }) }] : [], querySelector: () => null };
      const snapshot = extractEtsyPageSnapshot();
      assert.equal(snapshot.state, "CAPTCHA");
      assert.throws(() => assertReadable(snapshot), (error) => error.code === "ETSY_VERIFICATION_REQUIRED");
    }
    globalThis.document = { title: "Etsy", body: { innerText: "" }, querySelectorAll: () => [], querySelector: () => null };
    assert.equal(extractEtsyPageSnapshot().state, "EMPTY_PAGE");
    assert.throws(() => assertReadable({ state: "EMPTY_PAGE" }), (error) => error.code === "ETSY_PAGE_NEEDS_REVIEW");
  } finally { globalThis.document = oldDocument; globalThis.location = oldLocation; globalThis.getComputedStyle = oldStyle; }
});

test("ignores hidden challenge frames and verification words inside listing/query content", () => {
  const old = { document: globalThis.document, location: globalThis.location, getComputedStyle: globalThis.getComputedStyle };
  try {
    globalThis.location = { href: "https://www.etsy.com/listing/123/captcha-shirt?q=captcha", hostname: "www.etsy.com", pathname: "/listing/123/captcha-shirt" };
    for (const hidden of ["hidden", "ancestor", "opacity", "tiny", "none"]) {
      const parent = hidden === "ancestor" ? { hidden: true } : null;
      const frame = { hidden: hidden === "hidden", parentElement: parent, getBoundingClientRect: () => ({ width: hidden === "tiny" ? 1 : 300, height: hidden === "tiny" ? 1 : 200 }) };
      globalThis.getComputedStyle = () => ({ display: hidden === "none" ? "none" : "block", visibility: "visible", opacity: hidden === "opacity" ? "0" : "1" });
      globalThis.document = { title: "Security check funny captcha shirt - Etsy", body: { innerText: "Security check shirt. A review mentions we detected unusual activity." },
        querySelectorAll: (selector) => selector.startsWith("iframe") ? [frame] : [],
        querySelector: (selector) => selector === "h1" || selector.startsWith("meta[property") ? {} : null };
      const result = extractEtsyPageSnapshot();
      assert.equal(result.state, "OK", hidden);
      assert.equal(result.verification.hiddenFrameCount, 1);
    }
    globalThis.location.hostname = "notetsy.com";
    assert.equal(extractEtsyPageSnapshot().state, "UNEXPECTED_PAGE");
  } finally { Object.assign(globalThis, old); }
});

test("confirms on the same page and accepts a transient challenge that disappears", async () => {
  let reads = 0;
  const initial = { state: "CAPTCHA", verification: { reason: "VISIBLE_CHALLENGE_FRAME" } };
  const healthy = { state: "OK", cards: [], body: "listing loaded" };
  assert.equal(await confirmEtsyVerification(initial, async () => { reads += 1; return healthy; }, async () => {}), healthy);
  assert.equal(reads, 1);
  const confirmed = await confirmEtsyVerification(initial, async () => initial, async () => {});
  assert.equal(confirmed.verification.confirmed, true);
  assert.equal(confirmed.verification.samples, 3);
  assert.throws(() => assertReadable(confirmed), (error) => error.verification.reason === "VISIBLE_CHALLENGE_FRAME");
  const unavailable = await confirmEtsyVerification(initial, async () => { throw new Error("document unloaded"); }, async () => {});
  assert.equal(unavailable.state, "EMPTY_PAGE");
});

test("retries bridge transport failures but never retries permission/validation failures", async () => {
  let count = 0;
  const event = { type: "checkpoint", checkpoint: { completedShops: ["catshop"] } };
  const result = await sendEtsyEvent(async (_url, options) => {
    assert.equal(options.body, event);
    if (++count < 3) throw new TypeError("Failed to fetch");
    return { status: "RUNNING" };
  }, "job-id", event, async () => {});
  assert.equal(result.status, "RUNNING");
  assert.equal(count, 3);
  count = 0;
  await assert.rejects(sendEtsyEvent(async () => { count++; throw Object.assign(new Error("unauthorized"), { status: 401 }); }, "job-id", event, async () => {}), /unauthorized/);
  assert.equal(count, 1);
});
