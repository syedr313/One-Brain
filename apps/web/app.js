const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const DEMO=[{id:'demo-1',title:'Demo seed (offline): use Supabase auth',kind:'decision',status:'ready',projects:['shop-app'],snippet:'Demo data shown only because the local API is unreachable. Start: node apps/api/src/server.mjs',why:'labelled demo seed'}];
let online=false;
async function api(path,opts={}){const r=await fetch(path,{headers:{'content-type':'application/json'},...opts});const d=await r.json();if(!r.ok)throw new Error(d.error?.message||'Request failed');return d;}
function safeHref(u){try{const x=new URL(u);return['http:','https:'].includes(x.protocol)?x.toString():null;}catch{return null;}}
function esc(s=''){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
function renderItems(el,items){el.innerHTML=items.length?items.map(i=>`<article class="item"><div class="meta">${esc(i.kind)} · ${esc(i.status)} · ${esc((i.projects||[]).join(', '))} · ${esc(i.id)}</div><h3>${esc(i.title)}</h3><p>${esc(i.snippet||i.body||'')}</p>${i.why?`<p class="hint">Why: ${esc(i.why)}</p>`:''}${safeHref(i.source_url)?`<a href="${esc(safeHref(i.source_url))}" rel="noreferrer noopener">Source</a>`:''}</article>`).join(''):'<p class="hint">Nothing here yet.</p>';}
$$('#tabs button').forEach(b=>b.onclick=()=>{$$('#tabs button').forEach(x=>x.classList.toggle('active',x===b));$$('.view').forEach(v=>v.classList.toggle('active',v.id==='view-'+b.dataset.view));refresh();});
async function refresh(){
  try{const h=await api('/health');online=true;$('#status').textContent=`vault online · ${h.vault.items} items · ${h.vault.projects} projects`;
    const inbox=await api('/v1/knowledge/search',{method:'POST',body:JSON.stringify({query:'',limit:50})});
    renderItems($('#inboxList'),inbox.results);
    const p=await api('/v1/projects');
    $('#projectList').innerHTML=p.projects.length?p.projects.map(x=>`<div class="card"><h3>${esc(x.slug)}</h3><p>${x.items} items · ${x.decisions} current decisions</p><p class="hint">${esc(x.goal||'')}</p></div>`).join(''):'<p class="hint">No projects yet.</p>';
    const v=await api('/v1/vault/status');$('#vaultCard').innerHTML=`<p><strong>${v.items}</strong> items · <strong>${v.projects}</strong> projects · <strong>${v.inbox}</strong> in inbox · <strong>${v.decisions}</strong> current decisions</p><p class="hint">${esc(v.sync)}</p>`;
  }catch{online=false;$('#status').textContent='offline — labelled demo seed';renderItems($('#inboxList'),DEMO);renderItems($('#searchList'),DEMO);}
}
$('#noteForm').onsubmit=async e=>{e.preventDefault();const f=new FormData(e.target);
  try{await api('/v1/notes',{method:'POST',body:JSON.stringify(Object.fromEntries(f))});$('#captureMsg').textContent='Saved to vault inbox.';e.target.reset();refresh();}
  catch(err){$('#captureMsg').textContent='Could not save: '+err.message;}};
$('#linkForm').onsubmit=async e=>{e.preventDefault();const f=Object.fromEntries(new FormData(e.target));
  try{if(!f.url){await api('/v1/notes',{method:'POST',body:JSON.stringify({title:(f.note||'Shared note').slice(0,60),body:f.note||'',project:f.project})});$('#captureMsg').textContent='Saved shared note (no link).';}
    else{const d=await api('/v1/ingestions',{method:'POST',body:JSON.stringify(f)});$('#captureMsg').textContent=d.ingestion.message;}
    e.target.reset();localStorage.removeItem('ob-pending-share');refresh();}
  catch(err){$('#captureMsg').textContent='Could not save: '+err.message;}};
$('#searchForm').onsubmit=async e=>{e.preventDefault();const q=new FormData(e.target).get('q');
  if(!online)return renderItems($('#searchList'),DEMO);
  const d=await api('/v1/knowledge/search',{method:'POST',body:JSON.stringify({query:q})});renderItems($('#searchList'),d.results);};
$('#projectForm').onsubmit=async e=>{e.preventDefault();await api('/v1/projects',{method:'POST',body:JSON.stringify(Object.fromEntries(new FormData(e.target)))});e.target.reset();refresh();};
$('#mcpConfig').textContent=JSON.stringify({mcpServers:{'one-brain':{command:'node',args:['<one-brain>/apps/mcp/src/server.mjs'],env:{ONE_BRAIN_VAULT:'<your-private-vault-folder>'}}}},null,2);
$('#copyConfig').onclick=()=>navigator.clipboard?.writeText($('#mcpConfig').textContent);
// Share target: /?title=&text=&url=
const q=new URLSearchParams(location.search);
if(q.get('url')||q.get('text')){try{localStorage.setItem('ob-pending-share',JSON.stringify(Object.fromEntries(q)));}catch{}$('#captureMsg').textContent='Shared content received — review and save.';const f=$('#linkForm');if(f){f.url.value=q.get('url')||'';f.note.value=[q.get('title'),q.get('text')].filter(Boolean).join(' — ');}}
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{});
refresh();
