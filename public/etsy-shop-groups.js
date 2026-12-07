export const ETSY_SHOP_SALES_GROUPS = Object.freeze([
  { id: "sales_0_5k", label: "Nhóm 1 · 0–5k", max: 5000, level: 1 },
  { id: "sales_5k_10k", label: "Nhóm 2 · >5–10k", max: 10000, level: 2 },
  { id: "sales_10k_20k", label: "Nhóm 3 · >10–20k", max: 20000, level: 3 },
  { id: "sales_20k_50k", label: "Nhóm 4 · >20–50k", max: 50000, level: 4 },
  { id: "sales_50k_100k", label: "Nhóm 5 · >50–100k", max: 100000, level: 5 },
  { id: "sales_over_100k", label: "Nhóm 6 · >100k", max: Infinity, level: 6 },
  { id: "sales_unknown", label: "Chưa có dữ liệu sales", level: 0 },
].map(Object.freeze));

export function shopSalesGroup(value) {
  if (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) || Number(value) < 0) return ETSY_SHOP_SALES_GROUPS.at(-1);
  return ETSY_SHOP_SALES_GROUPS.find((group) => Number(value) <= group.max);
}

export function groupTrackedShops(shops = []) {
  return ETSY_SHOP_SALES_GROUPS.map((group) => ({ ...group,
    shops: shops.filter((shop) => shopSalesGroup(shop.totalSales).id === group.id)
      .sort((a, b) => (Number(b.totalSales) || 0) - (Number(a.totalSales) || 0) || String(a.shopName).localeCompare(String(b.shopName))),
  }));
}

