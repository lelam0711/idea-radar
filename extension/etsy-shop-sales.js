// Input must come from the storefront header, not listing cards or reviews.
export function parseShopTotalSales(value) {
  const matches = [...String(value ?? "").matchAll(/\b([\d][\d,]*(?:\.\d+)?)\s*([kKmM]?)\s+sales\b/ig)];
  const match = matches.find((item) => !item[2]) ?? matches[0];
  if (!match) return null;
  const count = Number(match[1].replaceAll(",", "")) * ({ k: 1000, m: 1000000 }[match[2].toLowerCase()] || 1);
  if (!Number.isFinite(count) || count < 0) return null;
  return { totalSales: Math.round(count), totalSalesApproximate: Boolean(match[2]), totalSalesText: match[0] };
}
