import {ETSY_WORKFLOW_LABELS,listingFreshness} from './etsy-library-view.js';
export function setupEtsyWorkspace({state,render,scan,toast,refreshLibrary,loadKeywords}) {
  const $=s=>document.querySelector(s);
  const patch=async(path,body)=>{
    const response=await fetch(path,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const data=await response.json();if(!response.ok)throw new Error(data.error||'Không lưu được');return data;
  };
  const update=async(ids,values)=>{if(!ids.length)return toast('Hãy tick ít nhất một ứng viên');try{state.etsyLibrary=await patch('/v1/etsy/library/listings',{listingIds:ids,patch:values});render();}catch(e){toast(e.message,true);}};
  document.addEventListener('focusout',()=>{if(state.etsyRenderDeferred)setTimeout(()=>{if(!document.activeElement?.closest('#etsy-listing-grid,#etsy-shop-list,#etsy-source-filter')){state.etsyRenderDeferred=false;render();}},0);});
  try{$('#etsy-detail-budget').value=localStorage.getItem('idea-radar.etsy-detail-budget')||'10';}catch{}
  $('#etsy-detail-budget').onchange=()=>{const n=Math.max(0,Math.min(60,Number($('#etsy-detail-budget').value)||0));$('#etsy-detail-budget').value=n;try{localStorage.setItem('idea-radar.etsy-detail-budget',n);}catch{}};
  $('#etsy-library-filter').addEventListener('input',()=>{state.etsyLibraryPage=1;render();});
  $('#etsy-library-sort').addEventListener('change',()=>{state.etsyLibraryPage=1;render();});
  for(const node of document.querySelectorAll('[data-etsy-library-filter]'))node.addEventListener('input',()=>{state.etsyLibraryPage=1;render();});
  $('#etsy-library-prev').onclick=()=>{state.etsyLibraryPage=Math.max(1,(state.etsyLibraryPage||1)-1);render();};
  $('#etsy-library-next').onclick=()=>{state.etsyLibraryPage=(state.etsyLibraryPage||1)+1;render();};
  $('#etsy-bulk-status-apply').onclick=()=>update([...state.etsySelectedIds],{workflowStatus:$('#etsy-bulk-status').value});
  $('#etsy-refresh-selected').onclick=()=>scan('EXISTING_LISTINGS',{listingIds:[...state.etsySelectedIds]});
  $('#etsy-refresh-stale').onclick=()=>{
    const ids=(state.etsyLibrary.listings||[]).filter(x=>listingFreshness(x)==='STALE').map(x=>x.listingId);
    if(!ids.length)return toast('Không có mẫu quá hạn 7 ngày');return scan('EXISTING_LISTINGS',{listingIds:ids});
  };
  $('#etsy-listing-grid').addEventListener('change',e=>{
    if(e.target.matches('[data-etsy-workflow]'))void update([e.target.dataset.etsyWorkflow],{workflowStatus:e.target.value});
    if(e.target.matches('[data-etsy-notes]'))void update([e.target.dataset.etsyNotes],{notes:e.target.value});
  });
  $('#etsy-shop-list').addEventListener('click',async e=>{
    const b=e.target.closest('[data-etsy-pin-shop]');if(!b)return;
    try{state.etsyLibrary=await patch('/v1/etsy/library/shops',{shopName:b.dataset.etsyPinShop,pinned:b.dataset.pinned!=='true'});render();}catch(error){toast(error.message,true);}
  });
}
export function workflowSelect(item,escape) {
  return `<label class="etsy-workflow-field">Trạng thái<select data-etsy-workflow="${escape(item.listingId)}">${Object.entries(ETSY_WORKFLOW_LABELS).map(([key,label])=>`<option value="${key}" ${key===(item.workflowStatus||'NEW')?'selected':''}>${label}</option>`).join('')}</select></label>`;
}
