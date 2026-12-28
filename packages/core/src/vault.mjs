import { redactSecrets, redactUrl, redactValue } from './redact.mjs';
export const KINDS=['knowledge','note','decision','project','link-card','session-note'];
export const STATUSES=['inbox','ready','needs_review','archived','needs_input'];
export const ID_RE=/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export function assertValidId(id){if(!ID_RE.test(String(id||'')))throw Object.assign(new Error('invalid_id: id must be alphanumeric, dash or underscore'),{code:'invalid_id'});return String(id);}
export function slugify(s='item'){return String(s).toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu,'-').replace(/^-|-$/g,'').slice(0,60)||'item';}
export function newId(now=new Date()){return now.toISOString().replace(/[-:T.Z]/g,'').slice(0,14)+'-'+Math.random().toString(36).slice(2,8);}
// Frontmatter scalars can never contain CR/LF (injection into other fields).
export function cleanScalar(v){return redactSecrets(String(v??'').replace(/[\r\n]+/g,' ')).text.trim();}
function parseScalar(v){
  v=v.trim();
  if(v.startsWith('[')&&v.endsWith(']')){const inner=v.slice(1,-1).trim();return inner?inner.split(',').map(x=>parseScalar(x)):[];}
  if(v.startsWith('"')){try{return JSON.parse(v);}catch{return v.slice(1,-1);}}
  if(v.startsWith("'")&&v.endsWith("'"))return v.slice(1,-1).replace(/''/g,"'");
  if(v==='true')return true;if(v==='false')return false;if(v==='null'||v==='')return null;
  if(/^-?\d+(\.\d+)?$/.test(v))return Number(v);
  return v;
}
export function parseMarkdown(content=''){
  const m=String(content).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if(!m)return{frontmatter:{},body:String(content).trim()};
  const fm={};let key=null;
  for(const line of m[1].split(/\r?\n/)){
    const item=line.match(/^\s+-\s+(.*)$/);
    if(item&&key){if(!Array.isArray(fm[key]))fm[key]=fm[key]==null?[]:[fm[key]];fm[key].push(parseScalar(item[1]));continue;}
    const kv=line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if(kv){key=kv[1];fm[key]=kv[2]===''?null:parseScalar(kv[2]);}
  }
  return{frontmatter:fm,body:m[2].trim()};
}
function renderScalar(v){
  if(Array.isArray(v))return '['+v.map(x=>JSON.stringify(cleanScalar(x))).join(', ')+']';
  if(v==null)return '';
  if(typeof v==='boolean'||typeof v==='number')return String(v);
  return JSON.stringify(cleanScalar(v)); // always quoted: safe for : # [] newline-stripped
}
export function renderMarkdown(item){
  const order=['id','kind','type','title','status','source_url','platform','project','projects','topics','captured_at','created_at','updated_at','supersedes','superseded_by','claims_verified','source_ref'];
  const fm={...item};delete fm.body;delete fm.path;
  const keys=[...order.filter(k=>k in fm),...Object.keys(fm).filter(k=>!order.includes(k))];
  const lines=keys.filter(k=>fm[k]!==undefined).map(k=>`${k}: ${renderScalar(fm[k])}`);
  return `---\n${lines.join('\n')}\n---\n\n${redactSecrets(item.body||'').text.trim()}\n`;
}
export function normalizeItem(input={},now=new Date()){
  const kind=KINDS.includes(input.kind||input.type)?(input.kind||input.type):'note';
  const projects=[...new Set([].concat(input.projects||[],input.project||[]).filter(Boolean).map(slugify))];
  return{
    id:assertValidId(input.id||newId(now)),kind,type:kind,
    title:cleanScalar(input.title||'Untitled').slice(0,300)||'Untitled',
    status:STATUSES.includes(input.status)?input.status:(kind==='link-card'?'needs_input':'inbox'),
    source_url:input.source_url||input.sourceUrl?redactUrl(cleanScalar(input.source_url||input.sourceUrl)):null,
    platform:input.platform?cleanScalar(input.platform):null,
    projects,
    topics:[].concat(input.topics||[]).filter(Boolean).map(t=>cleanScalar(t)),
    captured_at:cleanScalar(input.captured_at||now.toISOString()),
    created_at:cleanScalar(input.created_at||now.toISOString()),
    updated_at:now.toISOString(),
    supersedes:input.supersedes?assertValidId(input.supersedes):null,
    superseded_by:input.superseded_by?assertValidId(input.superseded_by):null,
    claims_verified:input.claims_verified??false,
    source_ref:input.source_ref?cleanScalar(input.source_ref):null,
    body:redactSecrets(input.body||input.summary||input.text||'').text,
  };
}
// Normalize items read back from disk (hand-edited files may have scalars).
export function normalizeRead(item){
  const arr=v=>v==null?[]:Array.isArray(v)?v.map(String):[String(v)];
  return{...item,projects:arr(item.projects).map(slugify),topics:arr(item.topics),
    title:String(item.title||'Untitled'),body:String(item.body||'')};
}
export function itemPath(item){
  assertValidId(item.id);
  const d=new Date(item.captured_at||Date.now());
  const y=isNaN(d)?new Date().getUTCFullYear():d.getUTCFullYear();
  const mo=String((isNaN(d)?new Date():d).getUTCMonth()+1).padStart(2,'0');
  if(item.kind==='project')return `projects/${slugify(item.title)}/project.md`;
  if(item.kind==='decision')return `projects/${slugify(item.projects?.[0]||'personal')}/decisions/${item.id}-${slugify(item.title)}.md`;
  const folder=item.kind==='note'?'notes':item.kind==='session-note'?'sessions':'knowledge';
  return `${folder}/${y}/${mo}/${item.id}-${slugify(item.title)}.md`;
}
export function validateItem(item){
  const errors=[];
  if(!ID_RE.test(item.id||''))errors.push('invalid id');
  if(!item.title)errors.push('title required');
  if(!KINDS.includes(item.kind))errors.push('invalid kind');
  return{ok:errors.length===0,errors};
}
export { redactValue };
