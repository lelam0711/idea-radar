import test from "node:test";
import assert from "node:assert/strict";
import { BODONG_MODES, resolveBodongMode } from "../src/integrations/bodong-mode-catalog.js";

test("exposes the complete probed Bodong 2D mode catalog", () => {
  assert.equal(Object.keys(BODONG_MODES).length, 20);
  assert.deepEqual(BODONG_MODES.custom_bootleg, { group: "Redesign", label: "Custom Bootleg", contract: "bootleg" });
  assert.deepEqual(BODONG_MODES.add_mockup, { group: "Mockup", label: "Add Mockup", contract: "dual-images" });
});

test("switches paired single and bulk modes from queue length", () => {
  assert.equal(resolveBodongMode("single_hd", 3), "bulk_hd");
  assert.equal(resolveBodongMode("bulk_redesign_full_hd", 1), "redesign_full_hd");
  assert.equal(resolveBodongMode("redesign_style", 4), "redesign_style");
});
