import { randomUUID } from "node:crypto";
import { GeminiKeyPoolProvider } from "../providers/gemini-key-pool-provider.js";
import { GeminiTemplateSeriesProvider } from "../providers/gemini-template-series-provider.js";

const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash-lite";

export class VisionJobService {
  constructor({ settingsStore = null } = {}) {
    this.settingsStore = settingsStore;
    this.config = settingsStore?.loadVisionConfig() ?? null;
  }

  configure({ provider = "gemini", model = DEFAULT_GEMINI_MODEL, apiKey, label } = {}) {
    if (provider !== "gemini") throw new Error("Only Gemini is enabled in this version");
    if (!apiKey || String(apiKey).trim().length < 10) throw new Error("A valid Gemini API key is required");
    const cleanKey = String(apiKey).trim();
    const currentKeys = this.config?.apiKeys ?? [];
    if (currentKeys.some((item) => item.apiKey === cleanKey)) throw new Error("This Gemini API key is already in the pool");
    if (currentKeys.length >= 5) throw new Error("Gemini key pool already contains the maximum of 5 keys");
    const keyId = randomUUID();
    const nextConfig = {
      provider,
      model: String(model).trim() || DEFAULT_GEMINI_MODEL,
      apiKeys: [...currentKeys, {
        keyId,
        label: cleanLabel(label, currentKeys.length + 1),
        apiKey: cleanKey,
        createdAt: new Date().toISOString(),
      }],
      activeKeyId: this.config?.activeKeyId ?? keyId,
    };
    this.settingsStore?.saveVisionConfig(nextConfig);
    this.config = nextConfig;
    return this.configurationStatus();
  }

  activateKey(keyId) {
    this.#requireKey(keyId);
    this.config.activeKeyId = keyId;
    this.#persistConfig();
    return this.configurationStatus();
  }

  removeKey(keyId) {
    this.#requireKey(keyId);
    const apiKeys = this.config.apiKeys.filter((item) => item.keyId !== keyId);
    if (!apiKeys.length) {
      this.config = null;
      this.settingsStore?.clearVisionConfig();
      return this.configurationStatus();
    }
    this.config = {
      ...this.config,
      apiKeys,
      activeKeyId: this.config.activeKeyId === keyId ? apiKeys[0].keyId : this.config.activeKeyId,
    };
    this.#persistConfig();
    return this.configurationStatus();
  }

  configurationStatus() {
    const storage = this.settingsStore?.status() ?? { stored: false, persistence: "memory-only", loadError: null };
    return {
      configured: Boolean(this.config), provider: this.config?.provider ?? "gemini",
      model: this.config?.model ?? DEFAULT_GEMINI_MODEL,
      keyCount: this.config?.apiKeys?.length ?? 0,
      maxKeys: 5,
      activeKeyId: this.config?.activeKeyId ?? null,
      keys: (this.config?.apiKeys ?? []).map((item) => ({
        keyId: item.keyId,
        label: item.label,
        createdAt: item.createdAt,
        active: item.keyId === this.config.activeKeyId,
      })),
      stored: storage.stored, persistence: storage.persistence, loadError: storage.loadError,
    };
  }

  createKeyPool(providerFactory) {
    if (!this.config) throw new Error("Configure Gemini API key before using AI analysis");
    const onActiveKeyChange = (keyId) => {
      if (!this.config?.apiKeys.some((item) => item.keyId === keyId)) return;
      this.config.activeKeyId = keyId;
      this.#persistConfig();
    };
    return new GeminiKeyPoolProvider({ ...this.config, onActiveKeyChange, providerFactory });
  }

  async analyzeTemplateSeriesSource({ imageUrl, axis, sourceValue } = {}) {
    if (!this.config) throw new Error("Hãy cấu hình Gemini API key trước khi nhận diện yếu tố giữ");
    if (!/^https?:\/\//i.test(String(imageUrl ?? ""))) throw new Error("Ảnh nguồn Template Series không hợp lệ");
    const provider = this.createKeyPool((config) => new GeminiTemplateSeriesProvider(config));
    const recommendation = await provider.analyze({ imageUrl, axis, sourceValue });
    return { ...recommendation, keyPool: provider.status() };
  }

  #persistConfig() {
    if (this.config) this.settingsStore?.saveVisionConfig(this.config);
  }

  #requireKey(keyId) {
    if (!this.config?.apiKeys.some((item) => item.keyId === keyId)) throw new Error("Gemini API key was not found");
  }
}

function cleanLabel(label, ordinal) {
  const value = String(label ?? "").trim().slice(0, 40);
  return value || `Key ${ordinal}`;
}
