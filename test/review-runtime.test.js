import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fetchWithDeadline, reviewPage, newerReviewJobs, localRequestTimeout, outputAttemptNumber } from "../public/review-runtime.js";

test("a hung fetch times out and the next review request can succeed", async () => {
  await assert.rejects(fetchWithDeadline("/local", {}, { timeoutMs: 10, fetchImpl: () => new Promise(() => {}) }), { name: "TimeoutError" });
  assert.equal(await fetchWithDeadline("/local", {}, { fetchImpl: async () => "recovered" }), "recovered");
});

test("larger related source scans have enough request budget without affecting short review polls", () => {
  assert.equal(localRequestTimeout("/v1/bodong/jobs/a"), 15000);
  assert.equal(localRequestTimeout("/v1/marketplace/collect", { method: "POST", body: JSON.stringify({ collectionMode: "related_products", limit: 100, pages: 3 }) }), 100 * 8 * 45000 + 3 * 75000 + 30000);
});
test("timeout covers a hanging response body, not just response headers", async () => {
  await assert.rejects(fetchWithDeadline("/local", {}, { timeoutMs: 10, fetchImpl: async () => ({}), read: () => new Promise(() => {}) }), { name: "TimeoutError" });
});
test("request success/errors are preserved and signal is aborted on expiry", async () => {
  let signal;
  await assert.rejects(fetchWithDeadline("/local", {}, { timeoutMs: 10, fetchImpl: (_path, options) => { signal = options.signal; return new Promise(() => {}); } }), /timed out/);
  assert.equal(signal.aborted, true);
  await assert.rejects(fetchWithDeadline("/local", {}, { fetchImpl: async () => { throw new TypeError("network down"); } }), /network down/);
});
test("75+ outputs are paged in bounded image groups without losing all-page selection data", () => {
  const all = Array.from({ length: 75 }, (_, i) => i);
  assert.deepEqual(reviewPage(all, 3).items, [72,73,74]);
  assert.equal(reviewPage(all, 0).items.length, 24);
  assert.equal(reviewPage(all, 99).page, 3);
  assert.equal(all.length, 75);
  assert.deepEqual(reviewPage([], 8).items, []);
});

test("new-platform reference reuse is not labelled a retry; explicit retries and old QA history remain accurate", () => {
  assert.equal(outputAttemptNumber({ platform: 'aidesign-v1' }, { attemptNumberHint: 1 }, { attemptNumber: 3 }), 1);
  assert.equal(outputAttemptNumber({ platform: 'aidesign-v1', interruptionRecovery: { attempts: 2 } }, {}, { attemptNumber: 1 }), 3);
  assert.equal(outputAttemptNumber({ platform: 'aidesign-v1' }, { attemptNumberHint: 2 }, { attemptNumber: 5 }), 2);
  assert.equal(outputAttemptNumber({}, { variantSeriesMode: 'redesign_style' }, { attemptNumber: 4 }), 1);
  assert.equal(outputAttemptNumber({}, {}, { attemptNumber: 3 }), 3);
  assert.equal(outputAttemptNumber({}, { variantSeriesMode: 'redesign_auto', bodongOptions: { similarity: 70 } }, { attemptNumber: 3 }), 3);
});
test("watchdog remains independent of active polling and image rendering is keyed/lazy", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const refresh = app.split("async function refreshBodongReviewSnapshot()")[1].split("async function switchRun()")[0];
  assert.doesNotMatch(refresh, /\|\| state\.bodongJobId|\|\| state\.bodongBatchId/);
  assert.match(app, /data-output-card=/);
  assert.match(app, /loading="lazy" decoding="async"/);
  assert.match(refresh, /finally \{ state.bodongReviewRefreshInFlight = false/);
});

test("late stale responses cannot remove newer outputs; new sessions and newer explicit clears still work", () => {
  const current = { jobId: "a", runId: "one", updatedAt: "2026-11-10T10:00:00Z", attempts: [1,2] };
  assert.equal(newerReviewJobs([current], [{ ...current, updatedAt: "2026-11-10T09:00:00Z", attempts: [] }])[0], current);
  assert.equal(newerReviewJobs([current], [{ ...current, attempts: [] }])[0], current);
  assert.equal(newerReviewJobs([current], [{ ...current, updatedAt: "2026-11-10T11:00:00Z", attempts: [] }])[0].attempts.length, 0);
  assert.equal(newerReviewJobs([current], [{ ...current, runId: "two", attempts: [] }])[0].attempts.length, 0);
});
