import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const MARKER = "idea-radar-private-data-v1";
const RELEASE_CONFIRMATION = "RELEASE_DELETE_ALL_PRIVATE_DATA";

export class SecureSettingsStore {
  constructor({
    baseDirectory = defaultDataDirectory(),
    encrypt = protectWithDpapi,
    decrypt = unprotectWithDpapi,
  } = {}) {
    this.baseDirectory = resolve(baseDirectory);
    this.settingsPath = join(this.baseDirectory, "vision-settings.json");
    this.markerPath = join(this.baseDirectory, ".idea-radar-private-data");
    this.encrypt = encrypt;
    this.decrypt = decrypt;
    this.lastError = null;
  }

  loadVisionConfig() {
    this.lastError = null;
    if (!existsSync(this.settingsPath)) return null;
    try {
      const stored = JSON.parse(readFileSync(this.settingsPath, "utf8"));
      if (stored.version === 1 && stored.encryptedApiKey) {
        const apiKey = this.decrypt(stored.encryptedApiKey);
        if (!apiKey) throw new Error("Saved Gemini API key could not be decrypted");
        return {
          provider: stored.provider ?? "gemini", model: stored.model,
          apiKeys: [{ keyId: "legacy-key-1", label: "Key 1", apiKey, createdAt: stored.updatedAt }],
          activeKeyId: "legacy-key-1",
        };
      }
      if (stored.version !== 2 || !Array.isArray(stored.encryptedApiKeys)) throw new Error("Unsupported private settings format");
      const apiKeys = stored.encryptedApiKeys.map((item) => ({
        keyId: item.keyId,
        label: item.label,
        apiKey: this.decrypt(item.ciphertext),
        createdAt: item.createdAt,
      })).filter((item) => item.apiKey);
      if (!apiKeys.length) throw new Error("Saved Gemini API keys could not be decrypted");
      return { provider: stored.provider ?? "gemini", model: stored.model, apiKeys, activeKeyId: stored.activeKeyId ?? apiKeys[0].keyId };
    } catch (error) {
      this.lastError = error.message;
      return null;
    }
  }

  saveVisionConfig({ provider, model, apiKey, apiKeys, activeKeyId }) {
    this.lastError = null;
    try {
      const values = Array.isArray(apiKeys)
        ? apiKeys
        : [{ keyId: "legacy-key-1", label: "Key 1", apiKey, createdAt: new Date().toISOString() }];
      if (!values.length || values.length > 5) throw new Error("Vision key pool must contain 1 to 5 keys");
      const encryptedApiKeys = values.map((item) => ({
        keyId: item.keyId,
        label: item.label,
        ciphertext: this.encrypt(item.apiKey),
        createdAt: item.createdAt ?? new Date().toISOString(),
      }));
      if (encryptedApiKeys.some((item) => !item.ciphertext)) throw new Error("Windows did not return encrypted key data");
      ensurePrivateDataRoot(this.baseDirectory);
      const payload = JSON.stringify({
        version: 2,
        provider,
        model,
        activeKeyId: activeKeyId ?? values[0].keyId,
        encryptedApiKeys,
        updatedAt: new Date().toISOString(),
      }, null, 2);
      const temporaryPath = `${this.settingsPath}.tmp`;
      writeFileSync(temporaryPath, payload, { encoding: "utf8", mode: 0o600 });
      renameSync(temporaryPath, this.settingsPath);
      return true;
    } catch (error) {
      this.lastError = error.message;
      throw new Error(`Could not securely save Vision settings: ${error.message}`);
    }
  }

  clearVisionConfig() {
    this.lastError = null;
    rmSync(this.settingsPath, { force: true });
    return true;
  }

  clearAllPrivateData(confirmation) {
    if (confirmation !== RELEASE_CONFIRMATION) throw new Error("Release cleanup confirmation is required");
    if (!existsSync(this.baseDirectory)) return false;
    if (!existsSync(this.markerPath) || readFileSync(this.markerPath, "utf8").trim() !== MARKER) {
      throw new Error("Refusing cleanup because the Idea Radar private-data marker is missing");
    }
    rmSync(this.baseDirectory, { recursive: true, force: true });
    return true;
  }

  status() {
    return {
      stored: existsSync(this.settingsPath),
      persistence: "windows-dpapi-local",
      loadError: this.lastError,
    };
  }
}

export function defaultDataDirectory() {
  if (process.env.IDEA_RADAR_DATA_DIR?.trim()) return resolve(process.env.IDEA_RADAR_DATA_DIR);
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) throw new Error("LOCALAPPDATA is unavailable; cannot create persistent private settings");
  return join(localAppData, "IdeaRadar");
}

export function ensurePrivateDataRoot(baseDirectory = defaultDataDirectory()) {
  const root = resolve(baseDirectory);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, ".idea-radar-private-data"), MARKER, { encoding: "utf8", mode: 0o600 });
  return root;
}

export function protectWithDpapi(plainText) {
  return runPowerShell(
    "$plain=[Console]::In.ReadToEnd(); Add-Type -AssemblyName System.Security; $bytes=[Text.Encoding]::UTF8.GetBytes($plain); $protected=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Convert]::ToBase64String($protected)",
    String(plainText),
  );
}

export function unprotectWithDpapi(cipherText) {
  return runPowerShell(
    "$cipher=[Console]::In.ReadToEnd().Trim(); Add-Type -AssemblyName System.Security; $bytes=[Convert]::FromBase64String($cipher); $plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Text.Encoding]::UTF8.GetString($plain)",
    String(cipherText),
  );
}

function runPowerShell(command, input) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    input,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 2_000_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || "Windows DPAPI command failed").trim());
  return String(result.stdout ?? "").trim();
}

export { RELEASE_CONFIRMATION };
