import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultDataDirectory, ensurePrivateDataRoot } from "../settings/secure-settings-store.js";

const IMAGE_ID = /^([0-9a-f-]{36})\.(png|jpg|webp)$/i;

export class LocalImageStore {
  constructor({ baseDirectory = defaultDataDirectory(), maxBytes = 20 * 1024 * 1024 } = {}) {
    this.directory = join(resolve(baseDirectory), "uploads");
    this.maxBytes = maxBytes;
  }

  save(bytes, { filename = "image", mimeType = "" } = {}) {
    const buffer = Buffer.from(bytes ?? []);
    if (!buffer.length) throw new Error("Image file is empty");
    if (buffer.length > this.maxBytes) throw new Error("Image file exceeds 20 MB");
    const detected = detectImage(buffer);
    if (!detected) throw new Error("Only PNG, JPG and WebP images are supported");
    if (mimeType && ![detected.mimeType, "application/octet-stream"].includes(String(mimeType).split(";")[0].toLowerCase())) {
      throw new Error("Image content does not match its file type");
    }
    ensurePrivateDataRoot(resolve(this.directory, ".."));
    mkdirSync(this.directory, { recursive: true });
    const imageId = `${randomUUID()}.${detected.extension}`;
    writeFileSync(join(this.directory, imageId), buffer, { mode: 0o600 });
    return { imageId, mimeType: detected.mimeType, size: buffer.length, filename: cleanFilename(filename) };
  }

  read(imageId) {
    const match = String(imageId ?? "").match(IMAGE_ID);
    if (!match) throw new Error("Invalid uploaded image id");
    const path = join(this.directory, imageId);
    if (!existsSync(path)) throw new Error("Uploaded image not found");
    return { bytes: readFileSync(path), mimeType: match[2].toLowerCase() === "jpg" ? "image/jpeg" : `image/${match[2].toLowerCase()}` };
  }

  delete(imageId) {
    const match = String(imageId ?? "").match(IMAGE_ID);
    if (!match) return false;
    const path = join(this.directory, imageId);
    const existed = existsSync(path);
    rmSync(path, { force: true });
    return existed;
  }
}

export function detectImage(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { extension: "png", mimeType: "image/png" };
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { extension: "jpg", mimeType: "image/jpeg" };
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return { extension: "webp", mimeType: "image/webp" };
  return null;
}

function cleanFilename(value) {
  return String(value ?? "image").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim().slice(0, 180) || "image";
}
