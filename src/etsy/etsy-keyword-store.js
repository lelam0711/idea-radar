import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {defaultDataDirectory,ensurePrivateDataRoot} from '../settings/secure-settings-store.js';

export const normalizeKeyword=value=>String(value??'').normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase().slice(0,200);
export function keywordSeeds(value) {
  const seeds=[...new Set((Array.isArray(value)?value:String(value??'').split(/\r?\n/)).map(normalizeKeyword).filter(Boolean))];
  if(!seeds.length || seeds.length>20)throw new Error('Nhập 1–20 keyword gốc, mỗi dòng một cụm.');
  return seeds;
}
export class EtsyKeywordStore {
  constructor({baseDirectory=defaultDataDirectory()}={}) {this.baseDirectory=baseDirectory;this.directory=join(baseDirectory,'etsy-spy');this.path=join(this.directory,'keyword-library.json');}
  read() {
    if(!existsSync(this.path))return {version:1,keywords:[],cache:{}};
    const data=JSON.parse(readFileSync(this.path,'utf8'));
    if(!Array.isArray(data.keywords)||!data.cache||typeof data.cache!=='object')throw new Error('Thư viện keyword lỗi; đã chặn ghi để bảo vệ dữ liệu.');
    return data;
  }
  write(data) {ensurePrivateDataRoot(this.baseDirectory);mkdirSync(this.directory,{recursive:true});writeFileSync(this.path+'.tmp',JSON.stringify(data,null,2),{mode:0o600});renameSync(this.path+'.tmp',this.path);}
  snapshot() {return this.read();}
  upsert(values=[]) {
    const data=this.read(),byKey=new Map(data.keywords.map(x=>[x.keyword,x])),now=new Date().toISOString();
    for(const raw of values.slice(0,1000)) {
      const keyword=normalizeKeyword(raw.keyword),seed=normalizeKeyword(raw.seed),source=raw.source;
      if(!keyword || !['ETSY_RELATED','TITLE_PHRASE','SOURCE_QUERY'].includes(source))continue;
      const old=byKey.get(keyword)||{};
      const provenance={seed,source,url:String(raw.url||'').slice(0,1500)};
      const sources=[...(old.provenance||[])];
      if(!sources.some(x=>x.seed===seed&&x.source===source&&x.url===provenance.url))sources.push(provenance);
      byKey.set(keyword,{...old,keyword,provenance:sources.slice(-100),firstSeenAt:old.firstSeenAt||now,lastObservedAt:now,status:old.status||'NEW'});
    }
    data.keywords=[...byKey.values()];this.write(data);return data;
  }
  cached(seed,now=Date.now()) {const row=this.read().cache[normalizeKeyword(seed)];return row && now-Date.parse(row.checkedAt)<86400000?row:null;}
  observe(seed,values) {this.upsert(values);const data=this.read();data.cache[normalizeKeyword(seed)]={checkedAt:new Date().toISOString(),count:values.length};this.write(data);}
  update(keywords,patch) {
    const data=this.read(),selected=new Set(keywords.map(normalizeKeyword));
    if(patch.status&&!['NEW','USED','IGNORED'].includes(patch.status))throw new Error('Trạng thái keyword không hợp lệ');
    data.keywords=data.keywords.map(x=>selected.has(x.keyword)?{...x,...(patch.status?{status:patch.status}:{}),...(patch.notes!==undefined?{notes:String(patch.notes).slice(0,2000)}:{})}:x);
    this.write(data);return data;
  }
  recordScan(keyword,newCandidates) {
    const data=this.read(),key=normalizeKeyword(keyword),row=data.keywords.find(x=>x.keyword===key);if(!row)return;
    row.lastScannedAt=new Date().toISOString();row.lastNewCandidates=Number(newCandidates)||0;row.scanCount=(row.scanCount||0)+1;
    if(row.status!=='IGNORED')row.status='USED';this.write(data);
  }
  discoverLocal(seeds,listings) {
    const values=[];
    for(const seed of keywordSeeds(seeds))for(const item of listings) {
      const queries=[item.sourceQuery,...(item.sourceQueries||[])].map(normalizeKeyword).filter(Boolean);
      for(const q of queries)if(q.includes(seed)||seed.includes(q))values.push({keyword:q,seed,source:'SOURCE_QUERY',url:item.productUrl});
      // Contiguous title phrases only; these are not buyer search statistics.
      for(const chunk of String(item.title||'').split(/[,|;:]+/)) {
        const phrase=normalizeKeyword(chunk);
        if(phrase.includes(seed)&&phrase.split(' ').length<=10&&phrase!==seed)values.push({keyword:phrase,seed,source:'TITLE_PHRASE',url:item.productUrl});
      }
    }
    return this.upsert(values);
  }
}
