"""Scoped related-products extraction. Never fall back to all PDP links."""
from __future__ import annotations
import re
import urllib.parse
from typing import Any

# Reads only the specifically named recommendation block. The explicit
# NEXT_PAGE action advances its carousel, never a product/ad link.
RELATED_BLOCK_SCRIPT = r"""
const clean = v => String(v || '').replace(/\s+/g, ' ').trim();
const headings = [...document.querySelectorAll('h2,h3,[role="heading"]')];
// Amazon uses these alternative labels for the same recommendation placement.
// Pick ONE block by priority; never merge unrelated widgets or eight per widget.
const names = [/^products related to this item\b/i, /^deals on related products\b/i, /^related products with free delivery\b/i];
const heading = names.map(pattern=>headings.find(h=>pattern.test(clean(h.textContent)))).find(Boolean);
if (!heading) return {status:'RELATED_BLOCK_NOT_FOUND', reason:'HEADING_NOT_LOADED', items:[], diagnostics:{
  pageReady:document.readyState, widgetExists:!!document.querySelector('#sp_detail'),
  relatedHeadings:headings.map(h=>clean(h.textContent)).filter(t=>/related|recommend|deals|sản phẩm/i.test(t)).slice(0,12)
}};
let section = heading.parentElement;
for (let depth=0; section && depth<7; depth++,section=section.parentElement) {
  if (section === document.body) break;
  if (section.querySelector('ol.a-carousel,.a-carousel-container,[data-a-carousel-options]')) break;
}
if (!section || section === document.body) return {status:'RELATED_BLOCK_NOT_FOUND',reason:'CAROUSEL_CONTAINER_NOT_FOUND',items:[]};
if (arguments[0] === 'NEXT_PAGE') {
  const next=section.querySelector('.a-carousel-goto-nextpage');
  if (!next || next.getAttribute('aria-disabled') === 'true' || next.classList.contains('a-carousel-disabled')) return {status:'NO_NEXT_PAGE'};
  next.click(); return {status:'PAGED'};
}
const viewport=section.querySelector('.a-carousel-viewport') || section;
const viewportRect=viewport.getBoundingClientRect();
const cards = [...section.querySelectorAll('.a-carousel-card')].filter(card => {
  const rect=card.getBoundingClientRect();
  return rect.width>0 && rect.right>viewportRect.left && rect.left<viewportRect.right;
});
if (!cards.length) return {status:'RELATED_BLOCK_EMPTY', items:[]};
const firstCard = cards[0];
const headerText = clean([...section.querySelectorAll('h2,h3,[class*="sponsored"],[aria-label*="Sponsored"],.a-color-secondary')]
  .filter(el => !el.closest('.a-carousel-card') && (!firstCard || !firstCard.contains(el))).map(el=>el.textContent || el.getAttribute('aria-label')).join(' '));
const blockSponsored = /\bsponsored\b/i.test(headerText) || /\bsponsored\b/i.test(clean(heading.textContent));
const asinFromLink = href => {
  let value=href;
  for(let depth=0; value && depth<4; depth++) {
    try {
      const url=new URL(value, 'https://www.amazon.com');
      if(!['amazon.com','www.amazon.com','m.amazon.com','sponsored-ads.amazon.com'].includes(url.hostname)) return '';
      const asin=url.pathname.match(/\/(?:dp|gp\/product)\/([a-z0-9]{10})\b/i)?.[1];
      if(asin) return asin.toUpperCase();
      const nested=url.searchParams.get('url') || url.searchParams.get('redirectUrl') || url.searchParams.get('u');
      if(nested) value=nested;
      else { const decoded=decodeURIComponent(value); if(decoded===value) return ''; value=decoded; }
    } catch { return ''; }
  }
  return '';
};
return {status:'OK',heading:clean(heading.textContent),blockSponsored,
  items:cards.slice(0,8).map((card,index) => {
    const links=[...card.querySelectorAll('a[href]')];
    const link=links.find(a=>/\/(?:dp|gp\/product)\/[a-z0-9]{10}\b/i.test(a.href)) || links.find(a=>/sspa\/click|slredirect|sponsored-ads\.amazon\./i.test(a.href));
    const href=link?.href || '';
    const asin=card.getAttribute('data-asin') || asinFromLink(href);
    const img=card.querySelector('img');
    const title=clean(card.querySelector('.a-truncate-full')?.textContent || links.map(a=>clean(a.getAttribute('title') || a.textContent)).find(t=>t.length>15) || img?.alt);
    const text=clean(card.innerText);
    const brand=clean(card.getAttribute('data-brand'));
    const sponsored=blockSponsored || /\bsponsored\b/i.test(text) || links.some(a=>/sspa\/click|slredirect|\/sp\/|sponsored-ads\.amazon\./i.test(a.href))
      || !!card.querySelector('[data-ad-id],[data-ad-feedback]');
    return {productId:asin.toUpperCase(),href,title,brand,imageUrl:img?.getAttribute('src') || img?.getAttribute('data-src') || '',text,position:index+1,sponsored};
  })};
"""

def normalized(value: Any) -> str:
    return " ".join(re.findall(r"[a-z0-9]+", str(value or "").lower()))

def risk_reason(title: str, brand: str, terms: list[str]) -> str | None:
    corpus = f" {normalized(title + ' ' + brand)} "
    for term in terms:
        token = normalized(term)
        if token and f" {token} " in corpus:
            return f"brand/copyright: {term}"
    return None

def product_asin_from_link(href: str) -> str:
    value = str(href or "")[:16000]
    for _ in range(4):
        parsed = urllib.parse.urlparse(value)
        if parsed.netloc and parsed.hostname not in {"amazon.com", "www.amazon.com", "m.amazon.com", "sponsored-ads.amazon.com"}:
            return ""
        if parsed.scheme and parsed.scheme not in {"https", "http"}:
            return ""
        match = re.search(r"/(?:dp|gp/product)/([a-z0-9]{10})\b", parsed.path, re.I)
        if match:
            return match.group(1).upper()
        params = urllib.parse.parse_qs(parsed.query)
        nested = next((params[key][0] for key in ("url", "redirectUrl", "u") if params.get(key)), None)
        decoded = nested or urllib.parse.unquote(value)
        if decoded == value:
            break
        value = decoded
    return ""


def select_related_rows(block: dict, risk_terms: list[str], source_asin: str, diagnostics: dict, allow_sponsored: bool = True) -> list[dict]:
    sponsored_block = block.get("blockSponsored") or block.get("status") == "SPONSORED_BLOCK"
    if sponsored_block:
        diagnostics["relatedSponsoredBlocks"] = diagnostics.get("relatedSponsoredBlocks", 0) + 1
    if sponsored_block and not allow_sponsored:
        return []
    result, seen = [], set()
    # This is eight source positions, not eight passing items with backfill.
    for item in (block.get("items") or [])[:8]:
        diagnostics["relatedSlotsRead"] = diagnostics.get("relatedSlotsRead", 0) + 1
        asin = str(item.get("productId", "")).upper() or product_asin_from_link(item.get("href", ""))
        audit = {"productId": asin, "title": str(item.get("title", ""))[:300], "position": item.get("position"), "decision": "PENDING_PDP"}
        diagnostics.setdefault("items", []).append(audit)
        sponsored = bool(sponsored_block or item.get("sponsored") or re.search(r"sspa/click|slredirect|/sp/|sponsored-ads\.amazon\.", item.get("href", ""), re.I))
        if sponsored and not allow_sponsored:
            audit.update(decision="REJECTED", reason="SPONSORED")
            diagnostics["sponsoredRejected"] = diagnostics.get("sponsoredRejected", 0) + 1
            continue
        if not re.fullmatch(r"[A-Z0-9]{10}", asin) or asin == source_asin or not item.get("title") or not item.get("imageUrl"):
            audit.update(decision="REJECTED", reason="SELF_OR_INVALID_CARD")
            diagnostics["invalidRelatedRejected"] = diagnostics.get("invalidRelatedRejected", 0) + 1
            continue
        if asin in seen:
            audit.update(decision="REJECTED", reason="DUPLICATE")
            diagnostics["duplicatesRejected"] = diagnostics.get("duplicatesRejected", 0) + 1
            continue
        seen.add(asin)
        risk = risk_reason(item.get("title", ""), item.get("brand", ""), risk_terms)
        if risk:
            audit.update(decision="REJECTED", reason=risk)
            diagnostics["riskRejected"] = diagnostics.get("riskRejected", 0) + 1
            continue
        result.append({**item, "productId": asin, "sponsored": sponsored})
    return result
