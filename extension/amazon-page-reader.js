// Injected as a function; keep all helpers inside this scope. No ad links are clicked.
export async function extractAmazonPage(action = "READ", options = {}) {
  const clean = value => String(value || "").replace(/\s+/g, " ").trim();
  const text = selector => clean(document.querySelector(selector)?.textContent);
  const number = value => { const m = clean(value).replace(/,/g, "").match(/([\d.]+)\s*([km]?)/i); return m ? Number(m[1]) * ({ k: 1000, m: 1000000 }[m[2].toLowerCase()] || 1) : null; };
  const asinFrom = href => {
    let value = href;
    for (let i = 0; i < 4 && value; i++) {
      try {
        const url = new URL(value, "https://www.amazon.com");
        if (!["www.amazon.com", "amazon.com", "m.amazon.com", "sponsored-ads.amazon.com"].includes(url.hostname)) return "";
        const id = url.pathname.match(/\/(?:dp|gp\/product)\/([a-z0-9]{10})\b/i)?.[1];
        if (id) return id.toUpperCase();
        value = url.searchParams.get("url") || url.searchParams.get("redirectUrl") || url.searchParams.get("u") || "";
      } catch { return ""; }
    }
    return "";
  };
  const visible = el => !!el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const body = clean(document.body?.innerText);
  let state = "OK";
  if (document.querySelector('form[action*="validateCaptcha"], #captchacharacters') || /\/errors\/validateCaptcha/i.test(location.pathname)
    || /^(enter the characters you see below|type the characters you see in this image)/i.test(body)) state = "CAPTCHA";
  else if (/continue shopping/i.test(body) && /to continue shopping|button below/i.test(body)) state = "CONTINUE_SHOPPING";
  else if (/dogsofamazon/i.test(location.href) || /sorry! something went wrong/i.test(document.title)) state = "PAGE_ERROR";
  const headings = [...document.querySelectorAll('h2,h3,[role="heading"]')];
  const names = [/^products related to this item\b/i, /^deals on related products\b/i, /^related products with free delivery\b/i];
  const heading = names.map(re => headings.find(el => re.test(clean(el.textContent)))).find(Boolean);
  let section = heading?.parentElement;
  for (let i = 0; section && i < 7 && section !== document.body; i++, section = section.parentElement) {
    if (section.querySelector('ol.a-carousel,.a-carousel-container,[data-a-carousel-options]')) break;
  }
  if (action === "RESTORE_SCROLL") window.scrollTo(0, Number(options.y) || 0);
  if (action === "SCROLL_RELATED") {
    const anchor = heading || document.querySelector('#sp_detail,#voyagerAccordian_feature_div,#feature-bullets,#centerCol');
    anchor?.scrollIntoView({ block: heading ? "center" : "end" });
    if (!heading) window.scrollBy(0, 400);
  }
  if (["NEXT", "PREVIOUS"].includes(action) && section && section !== document.body) {
    const button = section.querySelector(action === "NEXT" ? ".a-carousel-goto-nextpage" : ".a-carousel-goto-prevpage");
    if (button && button.getAttribute("aria-disabled") !== "true" && !button.classList.contains("a-carousel-disabled")) button.click();
  }
  const cardData = (card, index, related = false) => {
    const links = [...card.querySelectorAll('a[href]')];
    const link = links.find(a => asinFrom(a.href));
    const img = card.querySelector(related ? "img" : "img.s-image");
    const title = related
      ? clean(card.querySelector('.a-truncate-full')?.textContent || link?.getAttribute('title') || img?.alt)
      : clean(card.querySelector('a.s-line-clamp-3,a.s-line-clamp-2,h2 a span,[data-cy="title-recipe"] h2')?.textContent || img?.alt);
    const raw = clean(card.innerText);
    return { productId: (card.getAttribute('data-asin') || asinFrom(link?.href)).toUpperCase(), title,
      imageUrl: img?.getAttribute('src') || img?.getAttribute('data-src') || "", position: index + 1,
      brand: related ? "" : clean(card.querySelector('h2')?.textContent),
      sponsored: /\bsponsored\b/i.test(raw) || !!card.querySelector('[data-ad-id],[data-ad-feedback]')
        || (!related && links.some(a => /sspa\/click|slredirect/i.test(a.href))),
      raw: raw.slice(0, 1500) };
  };
  let related = { status: "RELATED_BLOCK_NOT_FOUND", items: [] }, relatedConfig = null, relatedRoot = null;
  if (heading && section && section !== document.body) {
    const viewport = (section.querySelector('.a-carousel-viewport') || section).getBoundingClientRect();
    const cards = [...section.querySelectorAll('.a-carousel-card')].filter(card => {
      const r = card.getBoundingClientRect(); return r.width > 0 && r.right > viewport.left && r.left < viewport.right;
    });
    const pageText = clean(section.querySelector('.a-carousel-page-current')?.textContent);
    const nextButton = section.querySelector('.a-carousel-goto-nextpage');
    const pageCountText = clean(section.querySelector('.a-carousel-page-max')?.textContent);
    const nextDisabled = !!nextButton && (nextButton.getAttribute('aria-disabled') === 'true' || nextButton.classList.contains('a-carousel-disabled'));
    const carousel = section.matches('[data-a-carousel-options],.a-carousel-container') ? section : section.querySelector('[data-a-carousel-options],.a-carousel-container');
    relatedRoot = carousel;
    let configuredItemCount = null;
    try { relatedConfig = JSON.parse(carousel?.getAttribute('data-a-carousel-options') || '{}'); const n = Number(relatedConfig.set_size); if (Number.isFinite(n) && n > 0) configuredItemCount = n; } catch { /* malformed options are not end evidence */ }
    const loading = section.getAttribute('aria-busy') === 'true'
      || [...section.querySelectorAll('[aria-busy="true"],.a-spinner-wrapper,.a-carousel-card-empty')].some(el=>{
        const r=el.getBoundingClientRect(); return visible(el) && r.right>viewport.left && r.left<viewport.right;
      });
    related = { status: cards.length ? "OK" : "RELATED_BLOCK_EMPTY", heading: clean(heading.textContent),
      page: Number(pageText) || Number(clean(section.innerText).match(/Page\s+(\d+)\s+of/i)?.[1]) || 1,
      pageCount: Number(pageCountText) || Number(clean(section.innerText).match(/Page\s+\d+\s+of\s+(\d+)/i)?.[1]) || null,
      canNext: !!nextButton && nextButton.getAttribute('aria-disabled') !== 'true' && !nextButton.classList.contains('a-carousel-disabled'),
      nextControl: !nextButton ? 'MISSING' : nextDisabled ? 'DISABLED' : 'AVAILABLE', loading,
      initialized: !!carousel?.classList.contains('a-carousel-initialized'), configuredItemCount,
      apiReady: state === 'OK' && relatedConfig?.ajax?.url === '/sspa/paginate'
        && relatedConfig.ajax.params?.ASIN === asinFrom(location.href) && Array.isArray(relatedConfig.initialSeenAsins),
      inViewport: viewport.bottom > 0 && viewport.top < window.innerHeight,
      blockSponsored: !!section.querySelector('[id$="feedbackMessage"]') || /\bsponsored\b/i.test(clean(heading.parentElement?.textContent)),
      items: cards.slice(0, 8).map((card, i) => ({ ...cardData(card, i, true), sponsored: true })) };
  }
  if (action === 'RELATED_API') {
    const sourceId = asinFrom(location.href);
    const result = relatedApi => ({ state, asin: sourceId, related, relatedApi });
    if (!related.apiReady || related.page !== 1) return result({status:'UNSUPPORTED'});
    const ids = relatedConfig.initialSeenAsins;
    const initialCount = Math.min(8, ids.length);
    const initial = [...relatedRoot.querySelectorAll('.a-carousel-card')].slice(0,initialCount).map((card,index)=>cardData(card,index,true));
    const prefixMatches = () => initial.length === initialCount && initial.every((row,index)=>row.productId === ids[index] && row.title)
      && [...relatedRoot.querySelectorAll('.a-carousel-card')].slice(0,initialCount).every((card,index)=>cardData(card,index,true).productId === ids[index]);
    if (!initialCount || !prefixMatches()) return result({status:'INCOMPLETE',reason:'INITIAL_PREFIX_MISMATCH'});
    const rows = initial.map((row,index)=>({...row,position:index+1,sponsored:true}));
    let received = 0;
    if (rows.length < 8) {
      // Reproduce the observed Next GET with this widget's own parameters.
      // Parameters/tokens remain inside this Chrome page, never in checkpoints.
      const url = new URL(relatedConfig.ajax.url, location.origin);
      if (url.origin !== 'https://www.amazon.com' || url.pathname !== '/sspa/paginate') return result({status:'UNSUPPORTED'});
      const size = Number(relatedConfig.ajax.params.cc);
      if (!Number.isInteger(size) || size < 1 || size > 40 || ids.length !== initialCount) return result({status:'UNSUPPORTED'});
      for (const [key,value] of Object.entries(relatedConfig.ajax.params)) url.searchParams.set(key,String(value));
      for (const [key,value] of Object.entries({count:size*2,offset:ids.length,pg:2,tot:relatedConfig.set_size,num:size*2,oData:ids.join(''),_:Date.now()})) url.searchParams.set(key,String(value));
      try {
        const response = await fetch(url.href,{credentials:'same-origin',headers:{Accept:'application/json'},signal:AbortSignal.timeout(15000)});
        if (!response.ok) return result({status:'BLOCKED',reason:`PAGINATION_HTTP_${response.status}`});
        const destination = new URL(response.url || url.href);
        if (destination.origin !== url.origin || destination.pathname !== url.pathname) return result({status:'BLOCKED',reason:'PAGINATION_REDIRECT'});
        const payload = await response.json();
        if (!Array.isArray(payload.data)) return result({status:'INCOMPLETE',reason:'PAGINATION_INVALID_RESPONSE'});
        received = payload.data.length;
        const needed = 8-rows.length;
        if (received < needed) return result({status:'INCOMPLETE',reason:'PAGINATION_NOT_ENOUGH_POSITIONS'});
        for (const entry of payload.data.slice(0,needed)) {
          if (!entry || String(entry.isFilteredItem) === 'true' || typeof entry.content !== 'string') return result({status:'INCOMPLETE',reason:'PAGINATION_AMBIGUOUS_POSITION'});
          const parsed = new DOMParser().parseFromString(entry.content,'text/html');
          const row = cardData(parsed.body,rows.length,true);
          if (!/^[A-Z0-9]{10}$/.test(row.productId) || row.productId !== entry.oid || !row.title) return result({status:'INCOMPLETE',reason:'PAGINATION_INVALID_CARD'});
          rows.push({...row,position:rows.length+1,sponsored:true});
        }
      } catch (error) { return result({status:'INCOMPLETE',reason:error.name === 'TimeoutError' ? 'PAGINATION_TIMEOUT' : 'PAGINATION_READ_FAILED'}); }
    }
    if (asinFrom(location.href) !== sourceId || !relatedRoot.isConnected || !prefixMatches()
      || Number(clean(relatedRoot.querySelector('.a-carousel-page-current')?.textContent) || 1) !== 1) return result({status:'BLOCKED',reason:'SOURCE_CHANGED_DURING_PAGINATION'});
    return result({status:'OK',rows,sourceId,initialCount,apiOffset:initialCount,apiItemsReceived:received,apiPath:received?'/sspa/paginate':null});
  }
  const image = document.querySelector('#landingImage,#imgBlkFront');
  const params = new URLSearchParams(location.search);
  const price = text('#corePriceDisplay_desktop_feature_div .a-offscreen, #corePrice_feature_div .a-offscreen, #apex_desktop .priceToPay .a-offscreen');
  const info = text('[data-component-type="s-result-info-bar"],.s-result-info-bar') || body.slice(0, 1400);
  const count = info.match(/(?:of\s+)?(over\s+)?([\d,]+)\s+results?\b/i);
  return { state, url: location.href, asin: asinFrom(location.href), scrollY: window.scrollY,
    locationText: text('#glow-ingress-line2'), title: text('#productTitle'), brand: text('#bylineInfo,#brand').replace(/^Brand:\s*|^Visit the | Store$/gi, ''),
    imageUrl: image?.getAttribute('data-old-hires') || image?.getAttribute('src') || "",
    isMerch: (params.get('customizationToken') || '').startsWith('MC_Assembly_') || !!document.querySelector('#merchByAmazonBranding_feature_div img'),
    price: price.includes('$') ? number(price) : null, reviewCount: number(text('#acrCustomerReviewText')),
    rating: Number(text('#acrPopover,span[data-hook="rating-out-of-text"]').match(/([\d.]+)\s+out of/i)?.[1]) || null,
    sales30d: number((text('#socialProofingAsinFaceout_feature_div,.social-proofing-faceout') || '').match(/([\d,.]+\s*[km]?)\+?\s+bought in past month/i)?.[1]),
    resultCount: count ? number(count[2]) : /no results for/i.test(info) ? 0 : null, resultCountRelation: count?.[1] ? "gt" : "eq",
    cards: [...document.querySelectorAll('[data-component-type="s-search-result"][data-asin]')].map((card, index) => cardData(card, index)), related };
}
