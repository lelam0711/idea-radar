// Runs in the page. Read only explicit Related Searches, never navigation,
// pagination, product titles, recent searches or an invented autocomplete API.
export function extractEtsyRelatedSearches() {
  const result=new Map();
  for(const heading of document.querySelectorAll('h2,h3')) {
    if(!/^related searches$/i.test(heading.innerText.trim()))continue;
    const region=heading.parentElement;
    for(const anchor of region.querySelectorAll('a[data-reformulation-url], [data-is-query-suggestion] a[href*="/search?"]')) {
      try {
        const url=new URL(anchor.href,location.href),keyword=(url.searchParams.get('q')||'').trim().replace(/\s+/g,' ');
        if(url.hostname!=='www.etsy.com'||url.pathname!=='/search'||!keyword||keyword.length>200)continue;
        result.set(keyword.toLowerCase(),{keyword,source:'ETSY_RELATED',url:url.href});
      }catch{}
    }
  }
  return [...result.values()].slice(0,20);
}
