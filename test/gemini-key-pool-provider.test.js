import test from "node:test";
import assert from "node:assert/strict";
import { GeminiKeyPoolProvider } from "../src/providers/gemini-key-pool-provider.js";
import { GeminiProviderError } from "../src/providers/gemini-provider-error.js";

const keys = [
  { keyId: "one", label: "Primary", apiKey: "key-one-value" },
  { keyId: "two", label: "Fallback", apiKey: "key-two-value" },
];

test("rotates immediately on quota error", async () => {
  const calls = [];
  const provider = new GeminiKeyPoolProvider({
    apiKeys: keys, activeKeyId: "one", sleep: async () => {}, now: () => 1_000,
    providerFactory: ({ apiKey }) => ({ analyze: async () => {
      calls.push(apiKey);
      if (apiKey === "key-one-value") throw new GeminiProviderError("429 quota", { category: "quota" });
      return { ok: true };
    } }),
  });
  assert.deepEqual(await provider.analyze({}), { ok: true });
  assert.deepEqual(calls, ["key-one-value", "key-two-value"]);
  assert.equal(provider.status().rotations, 1);
  assert.equal(provider.status().keys[0].state, "COOLDOWN");
});

test("soft retries transient failures twice before rotating", async () => {
  const calls = [];
  const provider = new GeminiKeyPoolProvider({
    apiKeys: keys, activeKeyId: "one", sleep: async () => {}, now: () => 1_000,
    providerFactory: ({ apiKey }) => ({ analyze: async () => {
      calls.push(apiKey);
      if (apiKey === "key-one-value") throw new GeminiProviderError("503 unavailable", { category: "transient" });
      return { ok: true };
    } }),
  });
  await provider.analyze({});
  assert.deepEqual(calls, ["key-one-value", "key-one-value", "key-one-value", "key-two-value"]);
  assert.equal(provider.status().retries, 2);
  assert.equal(provider.status().rotations, 1);
});

test("does not burn fallback keys for candidate-specific errors", async () => {
  let calls = 0;
  const provider = new GeminiKeyPoolProvider({
    apiKeys: keys, activeKeyId: "one",
    providerFactory: () => ({ analyze: async () => {
      calls += 1;
      throw new GeminiProviderError("invalid image", { category: "candidate" });
    } }),
  });
  await assert.rejects(provider.analyze({}), /invalid image/);
  assert.equal(calls, 1);
  assert.equal(provider.status().rotations, 0);
});

test("disables an unauthorized key and falls back", async () => {
  const provider = new GeminiKeyPoolProvider({
    apiKeys: keys, activeKeyId: "one", sleep: async () => {},
    providerFactory: ({ apiKey }) => ({ analyze: async () => {
      if (apiKey === "key-one-value") throw new GeminiProviderError("401 invalid key", { category: "auth" });
      return { ok: true };
    } }),
  });
  await provider.analyze({});
  assert.equal(provider.status().keys[0].state, "DISABLED");
  assert.equal(provider.status().activeKeyId, "two");
});
