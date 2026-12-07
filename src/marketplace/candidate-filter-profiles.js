export const CANDIDATE_FILTER_PROFILES = Object.freeze({
  balanced: Object.freeze({
    id: "balanced", label: "Cân bằng", minStrongMatches: 2, minCoverage: 0,
    description: "Giữ độ liên quan tốt nhưng vẫn đủ rộng để tìm nhiều cách thể hiện của cùng niche.",
  }),
  focused: Object.freeze({
    id: "focused", label: "Khớp chặt", minStrongMatches: 2, minCoverage: 0.67,
    description: "Ít nhất 67% từ khóa chính khớp trong title/brand; hữu ích cho query dài. Đây là khớp từ, không đánh giá ngữ nghĩa.",
  }),
  exact_phrase: Object.freeze({
    id: "exact_phrase", label: "Cụm từ chính xác", minStrongMatches: 1, minCoverage: 0, exactAnchorPhrase: true,
    description: "Title phải chứa nguyên cụm keyword, đúng thứ tự từ; bỏ qua hoa/thường và dấu câu. Phù hợp tìm quote cụ thể.",
  }),
  potential_50_plus: Object.freeze({
    id: "potential_50_plus", label: "50+", minStrongMatches: 2, minCoverage: 0,
    is_merch_required: true, price_min_exclusive: 15, review_count_max_exclusive: null,
    sales_30d_required: true, sales_30d_min: 50, direct_competitor_count_max_inclusive: null, direct_competitor_count_min_inclusive: null, rating_min: null,
    description: "Giá > $15 · sales ≥ 50/30 days. Không giới hạn review, rating hoặc cạnh tranh exact-title.",
  }),
  potential_standard: Object.freeze({
    id: "potential_standard", label: "50+ · Giá > $15 · sales ≥ 50/30 days · exact-title ≤ 1000", minStrongMatches: 2, minCoverage: 0,
    is_merch_required: true, price_min_exclusive: 15, review_count_max_exclusive: null,
    sales_30d_required: true, sales_30d_min: 50, direct_competitor_count_max_inclusive: 1000, direct_competitor_count_min_inclusive: null, rating_min: null,
    description: "Giá > $15 · sales ≥ 50/30 days · exact-title ≤ 1000. Không giới hạn review hoặc rating.",
  }),
  potential_strict: Object.freeze({
    id: "potential_strict", label: "50+ · Giá > $15 · sales ≥ 50/30 days · exact-title ≥ 1000", minStrongMatches: 2, minCoverage: 0,
    is_merch_required: true, price_min_exclusive: 15, review_count_max_exclusive: null,
    sales_30d_required: true, sales_30d_min: 50, direct_competitor_count_max_inclusive: null, direct_competitor_count_min_inclusive: 1000, rating_min: null,
    description: "Giá > $15 · sales ≥ 50/30 days · exact-title ≥ 1000. Không giới hạn review hoặc rating.",
  }),
});

export function resolveCandidateFilterProfile(profileId = "balanced") {
  return CANDIDATE_FILTER_PROFILES[profileId] ?? CANDIDATE_FILTER_PROFILES.balanced;
}

export function portablePotentialProfiles() {
  const fields = ["id", "is_merch_required", "price_min_exclusive", "review_count_max_exclusive", "sales_30d_required", "sales_30d_min", "direct_competitor_count_max_inclusive", "direct_competitor_count_min_inclusive", "rating_min"];
  const pick = (profile) => Object.fromEntries(fields.map((field) => [field, profile[field]]));
  return {
    profile_b: pick(CANDIDATE_FILTER_PROFILES.potential_standard),
    profile_c: pick(CANDIDATE_FILTER_PROFILES.potential_strict),
  };
}
