const normalize = v => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const generic = new Set('shirt shirts tee tees tshirt tshirts t apparel clothing outfit design gift gifts birthday bday party kid kids boy boys girl girls men women adult adults funny cute cool the and for with from your you my me its this that to of in long sleeve neck'.split(' '));
export function amazonRisk(item, terms = []) {
  const corpus = ` ${normalize(`${item.title} ${item.brand || ''}`)} `;
  const term = terms.find(t => corpus.includes(` ${normalize(t)} `));
  return term ? `brand/copyright: ${term}` : null;
}
export function amazonTitleMatches(title, rules) {
  const value = String(title || '').trim().replace(/\s+/g, ' ').replace(/\s*\|\s*(?:Straight|Classic|Regular|Relaxed|Slim) Fit\b.*$/i, '');
  return new RegExp(rules.titlePattern, 'i').test(value) && (!rules.excludePattern || !new RegExp(rules.excludePattern, 'i').test(value));
}
export function amazonQueryMatches(query, item, profile = {}, anchor = query) {
  const title = normalize(item.title); const corpus = new Set(normalize(`${item.title} ${item.brand || ''}`).split(' '));
  if (profile.exactAnchorPhrase) return ` ${title} `.includes(` ${normalize(anchor)} `);
  const strong = [...new Set(normalize(String(query).replace(/-"[^"]+"|-\S+/g, '')).split(' ').filter(t => t.length > 1 && !generic.has(t) && !/^\d+$/.test(t)))];
  const overlap = strong.filter(t => corpus.has(t)).length;
  return !strong.length || (overlap >= Math.min(strong.length, profile.minStrongMatches || 1) && overlap / strong.length >= (profile.minCoverage || 0));
}
export function amazonMarketFailures(item, profile = {}) {
  const reasons = [];
  if (item.isMerch !== true) reasons.push('NOT_MERCH');
  for (const [key, field, compare] of [
    ['price_min_exclusive','price',(x,n)=>x>n], ['review_count_max_exclusive','reviewCount',(x,n)=>x<n],
    ['sales_30d_min','sales30d',(x,n)=>x>=n], ['rating_min','rating',(x,n)=>x>=n],
  ]) if (profile[key] != null && (item[field] == null || !compare(item[field], profile[key]))) reasons.push(key);
  if (profile.sales_30d_required && !(item.sales30d > 0)) reasons.push('sales_30d_required');
  for (const [key, direction] of [['direct_competitor_count_max_inclusive','max'],['direct_competitor_count_min_inclusive','min']]) {
    if (profile[key] == null) continue;
    const n = item.directCompetitorCount, relation = item.directCompetitorCountRelation || 'eq', bound = profile[key];
    const valid = Number.isFinite(n) && (direction === 'max' ? relation === 'eq' && n <= bound : n >= bound);
    if (!valid) reasons.push(key);
  }
  return reasons;
}
