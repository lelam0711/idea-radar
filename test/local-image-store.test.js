import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalImageStore } from "../src/media/local-image-store.js";

test("persists and serves a validated PNG upload", () => {
  const store = new LocalImageStore({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-upload-")) });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
  const saved = store.save(png, { filename: "source.png", mimeType: "image/png" });
  assert.match(saved.imageId, /\.png$/);
  assert.equal(saved.filename, "source.png");
  assert.deepEqual(store.read(saved.imageId).bytes, png);
  assert.equal(store.delete(saved.imageId), true);
  assert.throws(() => store.read(saved.imageId), /not found/i);
  assert.equal(store.delete(saved.imageId), false);
});

test("rejects a file whose bytes are not a supported image", () => {
  const store = new LocalImageStore({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-upload-invalid-")) });
  assert.throws(() => store.save(Buffer.from("not an image"), { mimeType: "image/png" }), /Only PNG/);
});
