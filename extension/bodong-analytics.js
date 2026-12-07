export const ANALYTICS_PLATFORMS = Object.freeze(["amazon", "etsy", "teepublic", "redbubble"]);

export function analyticsPlatform(value) {
  const platform = String(value ?? "").trim().toLowerCase().replace(/^amazon_merch$/, "amazon");
  return ANALYTICS_PLATFORMS.includes(platform) ? platform : null;
}

// The same image may have analyses for multiple marketplaces. Never use an
// Etsy assessment for an Amazon job, or infer ownership from time/title.
export function matchAnalytics(attempt, records, platform) {
  const target = analyticsPlatform(platform);
  return (records ?? []).filter((record) => record?.image_url === attempt.imageUrl
    && analyticsPlatform(record.platform) === target && record.analysis && typeof record.analysis === "object")
    .sort((a, b) => Date.parse(b.updated_at || b.created_at || 0) - Date.parse(a.updated_at || a.created_at || 0))[0] ?? null;
}
