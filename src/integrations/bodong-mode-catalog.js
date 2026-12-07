export const BODONG_MODES = Object.freeze({
  cloner: mode("Clone", "Cloner", "images"),
  bulk_cloner: mode("Clone", "Bulk Cloner", "images"),
  cloner_hd: mode("Clone", "Cloner HD", "images"),
  bulk_cloner_hd: mode("Clone", "Bulk Cloner HD", "images"),
  cloner_full_hd: mode("Clone", "Cloner Full HD", "images"),
  bulk_cloner_full_hd: mode("Clone", "Bulk Cloner Full HD", "images"),
  redesign: mode("Redesign", "Redesign", "prompt"),
  bulk_redesign: mode("Redesign", "Bulk Redesign", "bulk-prompt"),
  single_hd: mode("Redesign", "Redesign HD", "prompt"),
  bulk_hd: mode("Redesign", "Bulk Redesign HD", "bulk-prompt"),
  redesign_full_hd: mode("Redesign", "Redesign Full HD", "prompt"),
  bulk_redesign_full_hd: mode("Redesign", "Bulk Redesign Full HD", "bulk-prompt"),
  redesign_custom: mode("Redesign", "Redesign Custom", "prompt"),
  custom_bootleg: mode("Redesign", "Custom Bootleg", "bootleg"),
  redesign_auto: mode("Redesign", "Redesign Auto", "similarity"),
  redesign_style: mode("Redesign", "Redesign Style", "studio"),
  redesign_sll: mode("Redesign", "Redesign SLL", "quantity"),
  mockup_2d: mode("Mockup", "Mockup 2D", "mockup-2d"),
  change_mockup: mode("Mockup", "Change Mockup", "niche"),
  add_mockup: mode("Mockup", "Add Mockup", "dual-images"),
});

const PAIRS = Object.freeze({
  cloner: "bulk_cloner", bulk_cloner: "cloner",
  cloner_hd: "bulk_cloner_hd", bulk_cloner_hd: "cloner_hd",
  cloner_full_hd: "bulk_cloner_full_hd", bulk_cloner_full_hd: "cloner_full_hd",
  redesign: "bulk_redesign", bulk_redesign: "redesign",
  single_hd: "bulk_hd", bulk_hd: "single_hd",
  redesign_full_hd: "bulk_redesign_full_hd", bulk_redesign_full_hd: "redesign_full_hd",
});

export function resolveBodongMode(requestedMode, rowCount) {
  if (!BODONG_MODES[requestedMode]) throw new Error("Unsupported Bodong mode");
  const pair = PAIRS[requestedMode];
  if (!pair) return requestedMode;
  const requestedIsBulk = requestedMode.startsWith("bulk_");
  if (rowCount > 1 && !requestedIsBulk) return pair;
  if (rowCount === 1 && requestedIsBulk) return pair;
  return requestedMode;
}

function mode(group, label, contract) { return Object.freeze({ group, label, contract }); }
