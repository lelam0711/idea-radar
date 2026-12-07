import { GeminiProviderError } from "./gemini-provider-error.js";

export class GeminiKeyPoolProvider {
  constructor({
    apiKeys, activeKeyId, model,
    providerFactory,
    sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    now = () => Date.now(),
    onActiveKeyChange = () => {},
    maxTransientRetries = 2,
  } = {}) {
    if (!Array.isArray(apiKeys) || !apiKeys.length) throw new Error("Gemini key pool is empty");
    if (typeof providerFactory !== "function") throw new Error("Gemini provider factory is required");
    this.keys = apiKeys.slice(0, 5).map((item) => ({ ...item, cooldownUntil: 0, disabled: false, failures: 0, lastError: null }));
    this.activeKeyId = this.keys.some((item) => item.keyId === activeKeyId) ? activeKeyId : this.keys[0].keyId;
    this.model = model;
    this.providerFactory = providerFactory;
    this.sleep = sleep;
    this.now = now;
    this.onActiveKeyChange = onActiveKeyChange;
    this.maxTransientRetries = maxTransientRetries;
    this.rotations = 0;
    this.retries = 0;
  }

  async analyze(candidate) {
    const attempted = new Set();
    while (attempted.size < this.keys.length) {
      const key = this.#nextAvailable(attempted);
      if (!key) break;
      attempted.add(key.keyId);
      this.#activate(key);
      let transientRetries = 0;
      while (true) {
        try {
          const result = await this.providerFactory({ apiKey: key.apiKey, model: this.model }).analyze(candidate);
          key.failures = 0;
          key.lastError = null;
          return result;
        } catch (rawError) {
          const error = classifyError(rawError);
          key.lastError = error.message;
          key.failures += 1;
          if (error.category === "candidate" || error.category === "fatal") throw error;
          if (error.category === "transient" && transientRetries < this.maxTransientRetries) {
            transientRetries += 1;
            this.retries += 1;
            await this.sleep((transientRetries * 800) + Math.floor(Math.random() * 250));
            continue;
          }
          if (error.category === "auth") key.disabled = true;
          else if (error.category === "quota") key.cooldownUntil = this.now() + (error.retryAfterMs ?? 15 * 60_000);
          else key.cooldownUntil = this.now() + 2 * 60_000;
          break;
        }
      }
    }
    const nextReadyAt = this.keys.filter((item) => !item.disabled && item.cooldownUntil > this.now()).sort((a, b) => a.cooldownUntil - b.cooldownUntil)[0]?.cooldownUntil ?? null;
    const error = new GeminiProviderError("All Gemini API keys are unavailable", { category: "pool_exhausted", retryAfterMs: nextReadyAt ? Math.max(0, nextReadyAt - this.now()) : null });
    error.keyPoolStatus = this.status();
    throw error;
  }

  status() {
    return {
      activeKeyId: this.activeKeyId,
      activeLabel: this.keys.find((item) => item.keyId === this.activeKeyId)?.label ?? null,
      total: this.keys.length,
      available: this.keys.filter((item) => !item.disabled && item.cooldownUntil <= this.now()).length,
      cooldown: this.keys.filter((item) => item.cooldownUntil > this.now()).length,
      disabled: this.keys.filter((item) => item.disabled).length,
      rotations: this.rotations,
      retries: this.retries,
      keys: this.keys.map((item) => ({ keyId: item.keyId, label: item.label, state: item.disabled ? "DISABLED" : item.cooldownUntil > this.now() ? "COOLDOWN" : "READY", cooldownUntil: item.cooldownUntil || null, failures: item.failures })),
    };
  }

  #nextAvailable(attempted) {
    const active = this.keys.find((item) => item.keyId === this.activeKeyId);
    if (active && !attempted.has(active.keyId) && !active.disabled && active.cooldownUntil <= this.now()) return active;
    return this.keys.find((item) => !attempted.has(item.keyId) && !item.disabled && item.cooldownUntil <= this.now()) ?? null;
  }

  #activate(key) {
    if (this.activeKeyId === key.keyId) return;
    this.activeKeyId = key.keyId;
    this.rotations += 1;
    this.onActiveKeyChange(key.keyId);
  }
}

function classifyError(error) {
  if (error instanceof GeminiProviderError) return error;
  const message = String(error?.message ?? error);
  const lowered = message.toLowerCase();
  if (/\b429\b|resource_exhausted|quota|rate limit/.test(lowered)) return new GeminiProviderError(message, { category: "quota" });
  if (/\b401\b|\b403\b|api key not valid|permission denied/.test(lowered)) return new GeminiProviderError(message, { category: "auth" });
  if (/\b50[0234]\b|connection reset|forcibly closed|service unavailable|try again later|high demand|network/.test(lowered)) return new GeminiProviderError(message, { category: "transient" });
  return new GeminiProviderError(message, { category: "fatal" });
}
