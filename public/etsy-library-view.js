export const ETSY_WORKFLOW_LABELS={NEW:'Chưa xem',WORTH_DOING:'Đáng làm',QUEUED:'Đã đưa vào queue',ARCHIVED:'Lưu trữ',IGNORED:'Bỏ qua'};
export function listingFreshness(item,now=Date.now()) {
  const t=Date.parse(item.lastInterestCheckedAt||item.lastUpdatedAt||item.lastSeenAt||'');
  return !Number.isFinite(t)?'UNKNOWN':now-t>7*86400000?'STALE':now-t>86400000?'OLDER':'FRESH';
}
export function filterEtsyLibrary(items,filters={},now=Date.now()) {
  return items.filter(item=>{
    const status=item.workflowStatus||'NEW';
    if(filters.status==='ACTIVE' && ['ARCHIVED','IGNORED'].includes(status))return false;
    if(filters.status && !['ACTIVE','ALL'].includes(filters.status) && status!==filters.status)return false;
    if(filters.query && !`${item.title||''} ${item.shopName||''}`.toLowerCase().includes(filters.query.toLowerCase()))return false;
    if(filters.source && ![item.sourceQuery,...(item.sourceQueries||[])].includes(filters.source))return false;
    if(filters.shop && !String(item.shopName||'').toLowerCase().includes(filters.shop.toLowerCase()))return false;
    if(filters.freshness && listingFreshness(item,now)!==filters.freshness)return false;
    if(filters.type && !new RegExp(filters.type,'i').test(item.title||''))return false;
    for(const key of ['views24h','carts','sales24h']) if(Number(filters[key])>0 && !(Number(item[key])>=Number(filters[key])))return false;
    return true;
  });
}
export function etsyPage(items,page=1,size=48) {
  const pages=Math.max(1,Math.ceil(items.length/size)),current=Math.max(1,Math.min(pages,Math.trunc(page)||1));
  return {items:items.slice((current-1)*size,current*size),page:current,pages,total:items.length};
}
