import test from "node:test";
import assert from "node:assert/strict";
import { OutputThumbnailService, resizeOutputPreview } from "../src/media/output-thumbnail-service.js";

test("thumbnail cache deduplicates requests and bounds resize concurrency", async () => {
  let calls = 0, active = 0, peak = 0;
  const service = new OutputThumbnailService({ maxEntries: 2, fetchImpl: async () => ({ ok: true, headers: new Headers(), body: [Buffer.from("original")] }), resize: async () => {
    calls++; active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 5)); active--; return Buffer.from("preview");
  } });
  const first = service.get("a"), same = service.get("a");
  assert.equal(first, same);
  await Promise.all([first, same, service.get("b"), service.get("c")]);
  assert.equal(calls, 3); assert.equal(peak, 2); assert.equal(service.cache.size, 2);
  await service.get("c"); assert.equal(calls, 3);
});
test("preview failure clears locks and can recover without altering original URLs", async () => {
  let failed = true;
  const service = new OutputThumbnailService({ fetchImpl: async () => ({ ok: true, headers: new Headers(), body: [Buffer.from("original")] }), resize: async () => { if (failed) throw new Error("failed"); return Buffer.from("small"); } });
  await assert.rejects(service.get("https://example.com/original.png"), /failed/);
  failed = false;
  assert.equal((await service.get("https://example.com/original.png")).toString(), "small");
});
test("real PNG preview decodes with Pillow and never exceeds 400x480", async () => {
  const source = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jHmsAAAAASUVORK5CYII=", "base64");
  const preview = await resizeOutputPreview(source);
  assert.equal(preview.subarray(1,4).toString(), "PNG");
  assert.ok(preview.readUInt32BE(16) <= 400); assert.ok(preview.readUInt32BE(20) <= 480);
});
