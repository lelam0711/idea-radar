import { readFileSync } from "node:fs";

// One shared catalog for the query planner and Python collector.
export const PRODUCT_PROFILES = Object.freeze(JSON.parse(
  readFileSync(new URL("./product-profiles.json", import.meta.url), "utf8"),
).map((profile) => Object.freeze(profile)));

export function resolveProductProfile(id) {
  return PRODUCT_PROFILES.find((profile) => profile.id === id) ?? PRODUCT_PROFILES[0];
}

export function matchesProductTitle(title, productType = "standard-t-shirt") {
  const profile = resolveProductProfile(productType);
  const normalized = String(title ?? "").trim().replace(/\s+/g, " ")
    .replace(/\s*\|\s*(?:Straight|Classic|Regular|Relaxed|Slim) Fit\b.*$/i, "");
  return new RegExp(profile.titlePattern, "i").test(normalized)
    && (!profile.excludePattern || !new RegExp(profile.excludePattern, "i").test(normalized));
}
