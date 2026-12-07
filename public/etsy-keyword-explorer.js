const labels={ETSY_RELATED:'Related Searches · Etsy',TITLE_PHRASE:'Cụm title · thư viện',SOURCE_QUERY:'Query nguồn · thư viện'};
const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function setupKeywordExplorer({startScan,toast}) {
  const $=s=>document.querySelector(s);let rows=[],selected=new Set(),page=1;
  const request=async(method,body)=>{
    const r=await fetch('/v1/etsy/keywords',{method,headers:{'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
    const data=await r.json();if(!r.ok)throw new Error(data.error||'Không đọc được keyword');return data;
  };
  const render=()=>{
    const filter=$('#etsy-explorer-filter').value.toLowerCase(),status=$('#etsy-explorer-status').value;
    const matches=rows.filter(x=>(status==='ALL'||(status==='ACTIVE'?x.status!=='IGNORED':x.status===status))&&x.keyword.includes(filter)).sort((a,b)=>b.lastObservedAt.localeCompare(a.lastObservedAt));
    const pages=Math.max(1,Math.ceil(matches.length/30));page=Math.max(1,Math.min(page,pages));
    $('#etsy-explorer-page').textContent=`${matches.length} keyword · Trang ${page}/${pages} · tick ${selected.size}`;
    $('#etsy-explorer-prev').disabled=page===1;$('#etsy-explorer-next').disabled=page===pages;
    $('#etsy-explorer-list').innerHTML=matches.slice((page-1)*30,page*30).map(x=>`<label class="etsy-keyword-row"><input type="checkbox" data-etsy-keyword="${escape(x.keyword)}" ${selected.has(x.keyword)?'checked':''}><span><strong>${escape(x.keyword)}</strong><small>${[...new Set(x.provenance.map(p=>labels[p.source]))].map(escape).join(' · ')}<br>Gốc: ${escape([...new Set(x.provenance.map(p=>p.seed))].join(' · '))} · ${escape(new Date(x.lastObservedAt).toLocaleString('vi-VN'))}${x.lastScannedAt?`<br>Lần quét: ${escape(new Date(x.lastScannedAt).toLocaleString('vi-VN'))} · ${x.lastNewCandidates||0} ứng viên mới`:''} · ${x.status==='IGNORED'?'Bỏ qua':x.status==='USED'?'Đã dùng':'Chưa dùng'}</small></span></label>`).join('')||'<small>Chưa có keyword phù hợp. Nhập cụm gốc rồi chọn nguồn khám phá.</small>';
  };
  const load=async()=>{try{rows=(await request('GET')).keywords;render();}catch(e){toast(e.message,true);}};
  const run=fn=>async()=>{try{await fn();}catch(e){toast(e.message,true);}};
  const seeds=()=>$('#etsy-explorer-seeds').value;
  $('#etsy-explorer-local').onclick=run(async()=>{rows=(await request('POST',{seeds:seeds()})).keywords;render();toast('Đã lấy cụm từ thư viện; không phải thống kê tìm kiếm Etsy.');});
  $('#etsy-explorer-online').onclick=run(async()=>{await startScan('KEYWORD_DISCOVERY',{seeds:seeds(),force:$('#etsy-explorer-force').checked});});
  $('#etsy-explorer-reload').onclick=load;
  $('#etsy-explorer-filter').oninput=()=>{page=1;render();};$('#etsy-explorer-status').onchange=()=>{page=1;render();};
  $('#etsy-explorer-prev').onclick=()=>{page--;render();};$('#etsy-explorer-next').onclick=()=>{page++;render();};
  $('#etsy-explorer-list').onchange=e=>{const key=e.target.dataset.etsyKeyword;if(key){e.target.checked?selected.add(key):selected.delete(key);$('#etsy-explorer-page').textContent=$('#etsy-explorer-page').textContent.replace(/tick \d+/,`tick ${selected.size}`);}};
  const picked=()=>{const keys=[...selected].filter(key=>rows.some(x=>x.keyword===key));if(!keys.length)throw new Error('Hãy tick keyword muốn dùng');return keys;};
  $('#etsy-explorer-use').onclick=run(async()=>{const keys=picked();if(keys.length!==1)throw new Error('Chọn đúng một keyword để điền vào ô quét; nhiều keyword hãy thêm vào lịch.');$('#etsy-keyword').value=keys[0];$('#etsy-keyword').focus();toast('Đã điền keyword; chọn cách quét rồi bấm chạy khi sẵn sàng.');});
  $('#etsy-explorer-schedule').onclick=run(async()=>{
    const keys=[...new Set([...$('#etsy-schedule-keywords').value.split(/\r?\n/).filter(Boolean),...picked()])];if(keys.length>100)throw new Error('Lịch tối đa 100 keyword.');
    $('#etsy-schedule-keywords').value=keys.join('\n');$('#etsy-schedule-editor').open=true;$('#etsy-schedule-editor').scrollIntoView({block:'nearest'});toast('Đã thêm vào bản nháp lịch; chưa lưu hay chạy tự động.');
  });
  $('#etsy-explorer-ignore').onclick=run(async()=>{rows=(await request('PATCH',{keywords:picked(),patch:{status:'IGNORED'}})).keywords;selected.clear();render();});
  $('#etsy-explorer-restore').onclick=run(async()=>{rows=(await request('PATCH',{keywords:picked(),patch:{status:'NEW'}})).keywords;selected.clear();render();});
  $('#etsy-keyword-explorer').addEventListener('toggle',()=>{if($('#etsy-keyword-explorer').open)void load();});
  return {load};
}
