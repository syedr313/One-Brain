import { mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync, appendFileSync, realpathSync, lstatSync, unlinkSync } from 'node:fs';
import { join, dirname, relative, resolve, sep } from 'node:path';
import { parseMarkdown, renderMarkdown, normalizeItem, normalizeRead, itemPath, slugify, assertValidId } from './vault.mjs';
import { searchItems } from './rank.mjs';
import { compileContextPack } from './context.mjs';
import { redactSecrets } from './redact.mjs';
export class VaultStore{
  constructor(root,{create=true}={}){this.root=resolve(root);if(create)mkdirSync(this.root,{recursive:true});}
  #contained(relPath){
    const full=resolve(this.root,relPath);
    if(full!==this.root&&!full.startsWith(this.root+sep))
      throw Object.assign(new Error('path_outside_vault'),{code:'path_outside_vault'});
    // Symlink-safe: nearest existing ancestor must realpath inside vault.
    let dir=dirname(full);
    while(!existsSync(dir)&&dir!==this.root)dir=dirname(dir);
    if(existsSync(dir)){
      const realRoot=existsSync(this.root)?realpathSync(this.root):this.root;
      const realDir=realpathSync(dir);
      if(realDir!==realRoot&&!realDir.startsWith(realRoot+sep))
        throw Object.assign(new Error('symlink_outside_vault'),{code:'symlink_outside_vault'});
    }
    if(existsSync(full)&&lstatSync(full).isSymbolicLink())
      throw Object.assign(new Error('symlink_outside_vault'),{code:'symlink_outside_vault'});
    return full;
  }
  #walk(dir,out=[]){
    if(!existsSync(dir))return out;
    for(const e of readdirSync(dir,{withFileTypes:true})){
      if(e.name.startsWith('.')||e.isSymbolicLink())continue;
      const p=join(dir,e.name);
      if(e.isDirectory())this.#walk(p,out);
      else if(e.name.endsWith('.md'))out.push(p);
    }return out;
  }
  list(){
    const items=[];
    for(const p of this.#walk(this.root)){
      try{ // malformed file isolation: one bad file never breaks the vault
        const{frontmatter,body}=parseMarkdown(readFileSync(p,'utf8'));
        if(!frontmatter.id)continue;
        assertValidId(frontmatter.id);
        items.push({...normalizeRead(frontmatter),body,path:relative(this.root,p)});
      }catch{continue;}
    }
    return items.sort((a,b)=>String(b.captured_at||'').localeCompare(String(a.captured_at||'')));
  }
  get(id){try{assertValidId(id);}catch{return null;}return this.list().find(i=>i.id===id)||null;}
  upsert(input){return this.save(input);}
  // Truthful delete: true only when a file was actually removed.
  deleteByPath(relPath){
    if(!relPath||typeof relPath!=='string')return false;
    let full; try{full=this.#contained(relPath);}catch{return false;}
    if(full===this.root||!existsSync(full))return false;
    const st=lstatSync(full);
    if(st.isDirectory()||st.isSymbolicLink())return false;
    unlinkSync(full);
    return true;
  }
  delete(id){
    const item=this.get(id);
    if(!item)return false;
    return this.deleteByPath(item.path);
  }
  save(input){
    const item=normalizeItem(input);
    if(item.source_ref){ // dedupe Entire checkpoints / external refs
      const existing=this.list().find(i=>i.source_ref===item.source_ref);
      if(existing)return{...existing,deduped:true};
    }
    if(item.kind==='project'){
      const dup=this.list().find(i=>i.kind==='project'&&slugify(i.title)===slugify(item.title));
      if(dup&&dup.id!==item.id)throw Object.assign(new Error(`duplicate_project: ${slugify(item.title)} already exists`),{code:'duplicate_project'});
    }
    if(item.supersedes){
      const old=this.get(item.supersedes);
      if(!old)throw Object.assign(new Error(`supersedes_not_found: ${item.supersedes}`),{code:'supersedes_not_found'});
      old.superseded_by=item.id;old.updated_at=new Date().toISOString();
      writeFileSync(this.#contained(old.path),renderMarkdown(old));
    }
    const path=itemPath(item);
    const full=this.#contained(path);
    mkdirSync(dirname(full),{recursive:true});
    writeFileSync(this.#contained(path),renderMarkdown(item));
    return{...item,path};
  }
  linkToProject(id,project){
    const item=this.get(id);if(!item)return null;
    item.projects=[...new Set([...(item.projects||[]),slugify(project)])];
    item.updated_at=new Date().toISOString();
    writeFileSync(this.#contained(item.path),renderMarkdown(item));
    return item;
  }
  projects(){
    const map=new Map();
    for(const i of this.list()){
      for(const p of i.projects||[]){
        if(!map.has(p))map.set(p,{slug:p,items:0,decisions:0,lastActivity:null});
        const r=map.get(p);r.items++;if(i.kind==='decision'&&!i.superseded_by)r.decisions++;
        if(!r.lastActivity||i.captured_at>r.lastActivity)r.lastActivity=i.captured_at;
      }
      if(i.kind==='project'){const s=slugify(i.title);if(!map.has(s))map.set(s,{slug:s,items:0,decisions:0,lastActivity:i.captured_at});map.get(s).goal=i.body;}
    }
    return[...map.values()].sort((a,b)=>a.slug.localeCompare(b.slug));
  }
  search(query,opts={}){return searchItems(this.list(),query,{...opts,project:opts.project?slugify(opts.project):null});}
  context(opts={}){return compileContextPack(this.list(),{...opts,project:opts.project?slugify(opts.project):null});}
  feedback({itemId,useful,note=''}){
    const row={at:new Date().toISOString(),itemId:String(itemId||''),useful:!!useful,note:redactSecrets(note).text.slice(0,500)};
    appendFileSync(this.#contained('feedback.jsonl'),JSON.stringify(row)+'\n');
    return row;
  }
  status(){ // never leaks absolute vault path
    const items=this.list();
    return{items:items.length,projects:this.projects().length,
      inbox:items.filter(i=>i.status==='inbox'||i.status==='needs_input').length,
      decisions:items.filter(i=>i.kind==='decision'&&!i.superseded_by).length};
  }
}
export function defaultVaultPath(){return resolve(process.env.ONE_BRAIN_VAULT||join(process.cwd(),'vault-data'));}
