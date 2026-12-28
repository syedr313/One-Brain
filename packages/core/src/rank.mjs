// Hybrid ranking: keyword (BM25-lite) + semantic-ready vector.
// Local fallback embedding is a deterministic hashed bag-of-words vector.
// It is NOT a trained semantic model — labelled as such everywhere it surfaces.
export const EMBEDDING_LABEL='local-hash-embedding-fallback (deterministic, not a trained semantic model)';
const DIM=128;
export function tokenize(s=''){return String(s).toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*/gu)||[];}
function hash(str){let h=2166136261;for(let i=0;i<str.length;i++){h^=str.charCodeAt(i);h=Math.imul(h,16777619);}return h>>>0;}
export function embed(text=''){
  const v=new Float64Array(DIM);
  const toks=tokenize(text);
  for(let i=0;i<toks.length;i++){
    v[hash(toks[i])%DIM]+=1;
    if(i+1<toks.length)v[hash(toks[i]+' '+toks[i+1])%DIM]+=0.5; // bigrams
  }
  const norm=Math.sqrt(v.reduce((a,x)=>a+x*x,0))||1;
  return Array.from(v,x=>x/norm);
}
export function cosine(a,b){let s=0;for(let i=0;i<a.length;i++)s+=a[i]*b[i];return s;}
export function keywordScore(query,item){
  const q=[...new Set(tokenize(query))]; if(!q.length)return 0;
  const title=tokenize(item.title), body=tokenize(item.body), topics=tokenize((item.topics||[]).join(' '));
  let score=0;
  for(const t of q){
    score+=title.filter(x=>x===t).length*3;
    score+=topics.filter(x=>x===t).length*2;
    score+=Math.min(body.filter(x=>x===t).length,5);
  }
  return score/(q.length*3);
}
export function searchItems(items,query='',opts={}){
  const {project:rawProject=null,kind=null,limit:rawLimit=20,includeSuperseded=false,includeArchived=false}=opts;
  const project=rawProject?String(rawProject).toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu,'-').replace(/^-|-$/g,''):null;
  const limit=Math.max(1,Math.min(Number(rawLimit)||20,50));
  let pool=items.filter(i=>(includeArchived||i.status!=='archived')&&(includeSuperseded||!i.superseded_by));
  if(project)pool=pool.filter(i=>(i.projects||[]).includes(project));
  if(kind)pool=pool.filter(i=>i.kind===kind);
  if(!query.trim())return pool.slice(0,limit).map(item=>({item,score:0,why:'recent / unfiltered',embedding:EMBEDDING_LABEL}));
  const qv=embed(query);
  const scored=pool.map(item=>{
    const kw=keywordScore(query,item);
    const vec=Math.max(0,cosine(qv,embed(`${item.title} ${(item.topics||[]).join(' ')} ${item.body}`)));
    const projectBoost=project&&(item.projects||[]).includes(project)?0.15:0;
    const score=kw*0.65+vec*0.35+projectBoost;
    const why=[kw>0?`keyword match (${kw.toFixed(2)})`:null,vec>0.05?`vector similarity (${vec.toFixed(2)}, ${EMBEDDING_LABEL})`:null,projectBoost?'linked to project':null].filter(Boolean).join('; ')||'weak match';
    return{item,score,keyword:kw,vector:vec,why,embedding:EMBEDDING_LABEL};
  }).filter(r=>r.score>0.01).sort((a,b)=>b.score-a.score);
  return scored.slice(0,limit);
}
