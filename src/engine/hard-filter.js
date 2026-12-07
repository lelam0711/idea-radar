export function applyHardFilters(analysis) {
  const reasons = [];
  const risk = analysis.riskFlags;
  const quality = analysis.quality;

  if (risk.logoDetected) reasons.push("LOGO_DETECTED");
  if (risk.copyrightCharacter) reasons.push("COPYRIGHT_CHARACTER");
  if (risk.celebrityDetected) reasons.push("CELEBRITY_DETECTED");
  if (risk.trademarkSeverity === "high") reasons.push("HIGH_TRADEMARK_RISK");
  if (quality.imageQuality < 0.35) reasons.push("IMAGE_QUALITY_TOO_LOW");
  if (quality.artworkVisibility < 0.4) reasons.push("ARTWORK_NOT_VISIBLE");
  if (quality.occlusion > 0.65) reasons.push("ARTWORK_TOO_OCCLUDED");

  return { passed: reasons.length === 0, reasons };
}
