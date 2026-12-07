import { originalAmazonImageUrl } from "./amazon-image.js";

const AMAZON_PRODUCT = /^https?:\/\/(?:www\.)?amazon\.com\//i;

export class AmazonMainImageResolver {
  constructor({ fetchImpl = fetch, timeoutMs = 15_000, concurrency = 3, cache = new Map() } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.concurrency = concurrency;
    this.cache = cache;
  }

  async resolveRows(rows = []) {
    const output = new Array(rows.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < rows.length) {
        const index = cursor++;
        output[index] = { ...rows[index], ...(await this.resolve(rows[index])) };
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, rows.length) }, worker));
    return output;
  }

  async resolve(row = {}) {
    const fallback = originalAmazonImageUrl(row.originalImageUrl ?? row.imageUrl);
    const productUrl = amazonProductUrl(row);
    if (!productUrl) return { imageUrl: fallback, originalImageUrl: fallback, imageSource: "provided-image" };
    const key = row.productId || productUrl;
    if (!this.cache.has(key)) this.cache.set(key, this.#resolveProduct(productUrl, fallback));
    try { return await this.cache.get(key); }
    catch {
      this.cache.delete(key);
      return { imageUrl: fallback, originalImageUrl: fallback, imageSource: "amazon-search-original" };
    }
  }

  async #resolveProduct(productUrl, fallback) {
    let image = null;
    let lastError = "Amazon main image was not found";
    for (const request of amazonPageRequests(productUrl)) {
      try {
        const response = await this.fetchImpl(request.url, {
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            "user-agent": request.userAgent,
            "accept-language": "en-US,en;q=0.9",
            accept: "text/html,application/xhtml+xml",
          },
        });
        if (!response.ok) { lastError = `Amazon product page returned ${response.status}`; continue; }
        const html = await response.text();
        if (isAmazonContinueShopping(html)) { lastError = "Amazon returned Continue shopping"; continue; }
        image = extractAmazonLandingImage(html);
        if (image?.url) break;
      } catch (error) {
        lastError = error.message;
      }
    }
    if (!image?.url) throw new Error(lastError);
    const imageUrl = originalAmazonImageUrl(image.url);
    return {
      imageUrl,
      originalImageUrl: imageUrl,
      imageSource: /CLa%7C/i.test(imageUrl) ? "amazon-product-main-composite" : "amazon-product-main",
      imageWidth: image.width ?? null,
      imageHeight: image.height ?? null,
    };
  }
}

function amazonPageRequests(productUrl) {
  const desktop = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";
  const mobile = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
  const asin = String(productUrl).match(/\/(?:dp|gp\/(?:product|aw\/d))\/([A-Z0-9]{10})(?:[/?]|$)/i)?.[1]?.toUpperCase();
  const canonical = asin ? `https://www.amazon.com/dp/${asin}` : productUrl;
  return [
    { url: productUrl, userAgent: desktop },
    { url: `${canonical}${canonical.includes("?") ? "&" : "?"}th=1&psc=1`, userAgent: mobile },
    ...(asin ? [{ url: `https://www.amazon.com/gp/aw/d/${asin}`, userAgent: mobile }] : []),
  ].filter((item, index, values) => values.findIndex((other) => other.url === item.url && other.userAgent === item.userAgent) === index);
}

function isAmazonContinueShopping(html) {
  const text = String(html ?? "");
  return /Click the button below to continue shopping/i.test(text)
    || /\/errors_page\/validateCaptcha/i.test(text);
}

export function extractAmazonLandingImage(html) {
  const source = String(html ?? "");
  const tag = source.match(/<img\b(?=[^>]*\bid=["']landingImage["'])[^>]*>/i)?.[0];
  const oldHires = tag ? decodeHtml(attribute(tag, "data-old-hires")) : "";
  const dynamic = tag ? decodeHtml(attribute(tag, "data-a-dynamic-image")) : "";
  const choices = [];
  if (oldHires) choices.push({ url: oldHires, width: 0, height: 0 });
  if (dynamic) {
    try {
      for (const [url, size] of Object.entries(JSON.parse(dynamic))) {
        choices.push({ url, width: Number(size?.[0]) || 0, height: Number(size?.[1]) || 0 });
      }
    } catch { /* use old-hires or fallback */ }
  }
  const mobileState = source.match(/<script\b(?=[^>]*mobile-landing-image-data)[^>]*>([\s\S]*?)<\/script>/i)?.[1];
  if (mobileState) {
    try {
      const mobile = JSON.parse(decodeHtml(mobileState));
      if (/^https?:\/\//i.test(mobile?.landingImageUrl ?? "")) choices.push({ url: mobile.landingImageUrl, width: 0, height: 0 });
    } catch { /* use desktop choices */ }
  }
  return choices.sort((a, b) => {
    const composite = Number(/CLa%7C/i.test(b.url)) - Number(/CLa%7C/i.test(a.url));
    return composite || (b.width * b.height) - (a.width * a.height);
  })[0] ?? null;
}

function amazonProductUrl(row) {
  const supplied = String(row.productUrl ?? "").trim();
  if (AMAZON_PRODUCT.test(supplied)) return supplied;
  const asin = String(row.productId ?? "").trim();
  return /^[A-Z0-9]{10}$/i.test(asin) ? `https://www.amazon.com/dp/${asin}` : null;
}

function attribute(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return tag.match(new RegExp(`\\b${escaped}\\s*=\\s*(["'])(.*?)\\1`, "i"))?.[2] ?? "";
}

function decodeHtml(value) {
  return String(value ?? "")
    .replace(/&quot;|&#34;/gi, '"').replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">");
}
