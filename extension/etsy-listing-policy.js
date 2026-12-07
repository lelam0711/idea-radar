export const ETSY_POLICY_VERSION = 2;
export function normalizeEtsyText(value) {
  return String(value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
}
function matches(text,term) {
  const needle=normalizeEtsyText(term); if(!needle) return false;
  const words=needle.split(' '),last=words.pop();
  const plural=last.endsWith('y')&&!/[aeiou]y$/.test(last)?`${last.slice(0,-1)}ies`:/(?:s|x|z|ch|sh)$/.test(last)?`${last}es`:`${last}s`;
  return [` ${needle} `,` ${[...words,plural].join(' ')} `].some(n=>` ${text} `.includes(n));
}
// Only primary product evidence can reject a listing. Tracking URLs and
// recommendation/gallery alt text must not override an explicit product title.
export function evaluateEtsyListing(value={},filters={}) {
  const title=String(value.title||'').trim();
  const fields=title?[['title',title],['primaryCategory',String(value.primaryCategory||'')]]:[['imageAlt',String(value.imageAlt||'')]];
  const reject=(category,term,field,evidence)=>({allowed:false,category,term,matchedField:field,evidence:String(evidence).slice(0,500),policyVersion:ETSY_POLICY_VERSION});
  for(const [field,text] of fields) {
    const normalized=normalizeEtsyText(text);
    for(const term of ['embroidery','embroidered']) if(matches(normalized,term)) return reject('UNRELATED_PRODUCT',term,field,text);
    if(filters.excludeCopyrightRisk!==false) for(const term of filters.copyrightTerms||[]) if(matches(normalized,term)) return reject('COPYRIGHT_RISK',term,field,text);
    if(filters.excludeUnrelatedProducts!==false) for(const term of filters.unrelatedProductTerms||[]) if(matches(normalized,term)) return reject('UNRELATED_PRODUCT',term,field,text);
  }
  if(filters.requireApparelProduct!==false && !(filters.allowedProductTerms||[]).some(term=>fields.some(([,text])=>matches(normalizeEtsyText(text),term)))) {
    return reject('NON_APPAREL','missing apparel signal',fields[0][0],fields[0][1]);
  }
  return {allowed:true,category:null,term:null,matchedField:null,evidence:null,policyVersion:ETSY_POLICY_VERSION};
}
