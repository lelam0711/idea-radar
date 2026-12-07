import test from "node:test";
import assert from "node:assert/strict";
import { VisionJobService } from "../src/vision/vision-job-service.js";

test("can activate and remove keys without exposing their values", () => {
  const service = new VisionJobService();
  const first = service.configure({ apiKey: "secret-test-key-one", label: "Primary" });
  const second = service.configure({ apiKey: "secret-test-key-two", label: "Fallback" });
  const fallbackId = second.keys.find((item) => item.label === "Fallback").keyId;
  const activated = service.activateKey(fallbackId);
  assert.equal(activated.activeKeyId, fallbackId);
  const remaining = service.removeKey(first.keys[0].keyId);
  assert.equal(remaining.keyCount, 1);
  assert.equal(JSON.stringify(remaining).includes("secret-test-key"), false);
});

