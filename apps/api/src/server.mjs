import { createServer } from 'node:http';
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { join, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VaultStore, defaultVaultPath, classifyUrl, collectEntire, slugify } from '../../../packages/core/src/index.mjs';
// AUTH BOUNDARY (Phase 0+1): no user auth yet. Binds 127.0.0.1 by default.
// Do NOT expose beyond loopback until Phase 2 auth (GitHub + tokens) lands.
const WEB=join(fileURLToPath(new URL('.',import.meta.url)),'../../web');
const MIME={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.svg':'image/svg+xml'};
function send(res,status,obj){res.writeHead(status,{'content-type':'application/json','x-content-type-options':'nosniff'});res.end(JSON.stringify(obj));}
function err(res,status,code,message,fix){send(res,status,{error:{code,message,cause:message,fix:fix||'Check the request and retry.',docs:'/docs/errors/'+code}});}
async function body(req){
  let d='';for await(const c of req){d+=c;if(d.length>1_000_000)throw Object.assign(new Error('too_large'),{code:'too_large'});}
  if(!d)return{};
  try{return JSON.parse(d);}catch{throw Object.assign(new Error('malformed_json'),{code:'malformed_json'});}
}
export function createApp(store=new VaultStore(defaultVaultPath())){
  return createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');const p=url.pathname;
    try{
      if(p==='/health')return send(res,200,{ok:true,service:'one-brain-api',phase:'0+1',vault:store.status()});
      if(p==='/v1/knowledge'&&req.method==='POST'){
        const b=await body(req);
        if(!b.title&&!b.body)return err(res,400,'missing_content','A title or body is required.','Send {title, body}.');
        let source_url=null,platform=b.platform||null;
        if(b.source_url){const c=classifyUrl(b.source_url);if(!c.ok)return err(res,400,c.code,c.message,c.fix);source_url=c.url;platform=platform||c.platform;}
        return send(res,201,{item:store.save({kind:b.kind||'note',title:b.title||'Untitled note',body:b.body||'',projects:b.projects,project:b.project,topics:b.topics,status:b.status,supersedes:b.supersedes||null,source_url,platform})});
      }
      if(p==='/v1/notes'&&req.method==='POST'){
        const b=await body(req);
        if(!b.body&&!b.title)return err(res,400,'missing_content','Note text is required.','Send {title, body}.');
        return send(res,201,{item:store.save({kind:'note',title:b.title||String(b.body).slice(0,60),body:b.body||'',project:b.project})});
      }
      if(p==='/v1/knowledge/search'&&(req.method==='POST'||req.method==='GET')){
        const b=req.method==='POST'?await body(req):{query:url.searchParams.get('q')||'',project:url.searchParams.get('project')};
        const results=store.search(b.query||'',{project:b.project||null,kind:b.kind||null,limit:b.limit||20});
        return send(res,200,{results:results.map(r=>({id:r.item.id,title:r.item.title,kind:r.item.kind,status:r.item.status,projects:r.item.projects,source_url:r.item.source_url,score:Number(r.score.toFixed(3)),why:r.why,snippet:(r.item.body||'').slice(0,240)}))});
      }
      const src=p.match(/^\/v1\/(?:knowledge|sources)\/([^/]+)$/);
      if(src&&req.method==='GET'){const item=store.get(decodeURIComponent(src[1]));return item?send(res,200,{item}):err(res,404,'not_found','No item with that id.','Search first, then open a result id.');}
      const link=p.match(/^\/v1\/knowledge\/([^/]+)\/links$/);
      if(link&&req.method==='POST'){const b=await body(req);if(!b.project)return err(res,400,'missing_project','Project slug required.');const item=store.linkToProject(decodeURIComponent(link[1]),b.project);return item?send(res,200,{item}):err(res,404,'not_found','No item with that id.');}
      if(p==='/v1/projects'&&req.method==='GET')return send(res,200,{projects:store.projects()});
      if(p==='/v1/projects'&&req.method==='POST'){const b=await body(req);if(!b.name)return err(res,400,'missing_name','Project name required.');return send(res,201,{item:store.save({kind:'project',title:b.name,body:b.goal||'',status:'ready'})});}
      const ctx=p.match(/^\/v1\/projects\/([^/]+)\/context$/);
      if(ctx&&(req.method==='POST'||req.method==='GET')){
        const b=req.method==='POST'?await body(req):{};
        return send(res,200,{pack:store.context({project:slugify(decodeURIComponent(ctx[1])),query:b.query||'',tokenBudget:b.tokenBudget||2000})});
      }
      if(p==='/v1/ingestions'&&req.method==='POST'){
        const b=await body(req);
        if(b.url){
          const c=classifyUrl(b.url);
          if(!c.ok)return err(res,400,c.code,c.message,c.fix);
          const item=store.save({kind:'link-card',title:b.title||`${c.platform} link`,body:[b.note||'',c.note].filter(Boolean).join('\n\n'),source_url:c.url,platform:c.platform,project:b.project,status:'needs_input'});
          return send(res,201,{ingestion:{id:item.id,status:'needs_input',platform:c.platform,unsupportedSocial:c.unsupportedSocial,message:c.note},item});
        }
        if(b.note||b.body){const item=store.save({kind:'note',title:b.title||'Captured note',body:b.note||b.body,project:b.project});return send(res,201,{ingestion:{id:item.id,status:'inbox'},item});}
        return err(res,400,'missing_input','Send a url or a note.','Paste a link, or write a note.');
      }
      if(p==='/v1/collect/entire'&&req.method==='POST'){
        // Restricted: only repos explicitly allowlisted by the operator.
        const allow=(process.env.ONE_BRAIN_ENTIRE_REPOS||'').split(',').map(s=>s.trim()).filter(Boolean).map(s=>resolve(s));
        const b=await body(req);
        if(!allow.length)return err(res,403,'entire_not_configured','Entire collection over HTTP is disabled.','Set ONE_BRAIN_ENTIRE_REPOS to a comma-separated allowlist of exact repo paths, or use the local CLI.');
        if(!b.repoPath||!allow.includes(resolve(b.repoPath)))return err(res,403,'entire_repo_not_allowed','That repository is not in the operator allowlist.','Add its exact path to ONE_BRAIN_ENTIRE_REPOS.');
        const result=collectEntire(b.repoPath,{project:b.project,tool:b.tool});
        const saved=result.notes.map(n=>store.save(n));
        return send(res,200,{ok:result.ok,present:result.present,message:result.message,saved:saved.map(s=>s.id)});
      }
      if(p==='/v1/vault/status')return send(res,200,{...store.status(),sync:'local vault only in Phase 0+1; GitHub sync not live'});
      if(p.startsWith('/v1/'))return err(res,404,'not_found','Unknown API route.','See README API list.');
      // Static web/PWA with containment (no traversal, no symlink escape)
      let file;try{file=p==='/'?'index.html':decodeURIComponent(p.slice(1));}catch{return err(res,400,'bad_path','Bad path.');}
      const full=resolve(WEB,file);
      if(full!==WEB&&!full.startsWith(WEB+sep))return err(res,403,'forbidden','Path outside web root.');
      if(existsSync(full)){
        const real=realpathSync(full),realWeb=realpathSync(WEB);
        if(real!==realWeb&&!real.startsWith(realWeb+sep))return err(res,403,'forbidden','Path outside web root.');
        res.writeHead(200,{'content-type':MIME[extname(full)]||'application/octet-stream','x-content-type-options':'nosniff'});
        return res.end(readFileSync(full));
      }
      res.writeHead(200,{'content-type':'text/html'});return res.end(readFileSync(join(WEB,'index.html')));
    }catch(e){
      if(e.code==='too_large')return err(res,413,'too_large','Request body too large (1 MB limit).');
      if(e.code==='malformed_json')return err(res,400,'malformed_json','Request body is not valid JSON.','Send valid JSON.');
      if(['invalid_id','supersedes_not_found','duplicate_project','path_outside_vault','symlink_outside_vault'].includes(e.code))
        return err(res,400,e.code,e.message);
      return err(res,500,'internal','Internal error.'); // never leak internals
    }
  });
}
if(import.meta.url===`file://${process.argv[1]}`){
  const port=Number(process.env.PORT||8787);
  const host=process.env.HOST||'127.0.0.1';
  createApp().listen(port,host,()=>console.log(`One Brain API+Web http://${host}:${port} (loopback default; no auth in Phase 0+1 — do not expose)`));
}
