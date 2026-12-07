import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELEASE_CONFIRMATION, SecureSettingsStore, protectWithDpapi, unprotectWithDpapi } from "../src/settings/secure-settings-store.js";
import { VisionJobService } from "../src/vision/vision-job-service.js";

const encrypt = (value) => Buffer.from(`protected:${value}`).toString("base64");
const decrypt = (value) => Buffer.from(value, "base64").toString().replace(/^protected:/, "");

test("persists encrypted Vision settings across service restarts and never stores plaintext", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-settings-"));
  const store = new SecureSettingsStore({ baseDirectory: directory, encrypt, decrypt });
  const first = new VisionJobService({ settingsStore: store });
  first.configure({ provider: "gemini", model: "gemini-2.5-flash-lite", apiKey: "private-key-value" });
  const rawFile = readFileSync(store.settingsPath, "utf8");
  assert.equal(rawFile.includes("private-key-value"), false);

  const restarted = new VisionJobService({ settingsStore: new SecureSettingsStore({ baseDirectory: directory, encrypt, decrypt }) });
  const status = restarted.configurationStatus();
  assert.equal(status.configured, true);
  assert.equal(status.keyCount, 1);
  assert.equal(status.stored, true);
  assert.equal(JSON.stringify(status).includes("private-key-value"), false);

  assert.throws(() => store.clearAllPrivateData("wrong"), /confirmation/);
  assert.equal(store.clearAllPrivateData(RELEASE_CONFIRMATION), true);
});

test("stores up to five encrypted keys and rejects the sixth", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-key-pool-"));
  const service = new VisionJobService({ settingsStore: new SecureSettingsStore({ baseDirectory: directory, encrypt, decrypt }) });
  for (let index = 1; index <= 5; index += 1) service.configure({ apiKey: `private-key-value-${index}`, label: `Slot ${index}` });
  const status = service.configurationStatus();
  assert.equal(status.keyCount, 5);
  assert.deepEqual(status.keys.map((item) => item.label), ["Slot 1", "Slot 2", "Slot 3", "Slot 4", "Slot 5"]);
  assert.throws(() => service.configure({ apiKey: "private-key-value-6" }), /maximum of 5/);
  assert.equal(JSON.stringify(status).includes("private-key-value"), false);
});

test("Windows DPAPI round-trips a secret for the current user", { skip: process.platform !== "win32" }, () => {
  const secret = "gemini-test-secret-not-a-real-key";
  const cipher = protectWithDpapi(secret);
  assert.notEqual(cipher, secret);
  assert.equal(unprotectWithDpapi(cipher), secret);
});
