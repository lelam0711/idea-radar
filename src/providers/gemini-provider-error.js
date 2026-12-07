export class GeminiProviderError extends Error {
  constructor(message, { category = "fatal", status = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = "GeminiProviderError";
    this.category = category;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}
