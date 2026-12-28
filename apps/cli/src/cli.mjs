#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VaultStore, defaultVaultPath, collectEntire } from '../../../packages/core/src/index.mjs';
const ROOT=join(dirname(fileURLToPath(import.meta.url)),'../../..');
const[cmd,...rest]=process.argv.slice(2);
// Flag parsing: --name value | --name=value | --flag. A following --x is never a value.
const flags={},positional=[];
for(let i=0;i<rest.length;i++){
  const a=rest[i];
  if(a.startsWith('--')){
    const eq=a.indexOf('=');
    if(eq>0)flags[a.slice(2,eq)]=a.slice(eq+1);
    else if(i+1<rest.length&&!rest[i+1].startsWith('--'))flags[a.slice(2)]=rest[++i];
    else flags[a.slice(2)]=true;
  }else positional.push(a);
}
const flag=n=>typeof flags[n]==='string'?flags[n]:null;
const has=n=>n in flags;
let _store=null;
const store=()=>_store??=new VaultStore(defaultVaultPath()); // lazy: help/doctor/connect create nothing
function out(o){console.log(typeof o==='string'?o:JSON.stringify(o,null,2));}
const HELP=`One Brain CLI
  doctor
  connect [--write <mcp-config.json>]   (dry run without --write; existing file backed up to .bak)
  search <query> [--project slug]
  save --title T --body B [--project slug]
  pull|context --project slug [--query q] [--budget n] [--write-agents]
      pull prints a context pack; --write-agents writes AGENTS.one-brain.md for review (never merges into AGENTS.md itself)
  collect-entire --repo <exact repo root> [--project slug]
Vault: ONE_BRAIN_VAULT env or ./vault-data`;
switch(cmd){
  case undefined:case 'help':case '--help':case '-h':out(HELP);break;
  case 'doctor':{
    const vault=defaultVaultPath();
    const exists=existsSync(vault);
    out({ok:true,node:process.version,vaultExists:exists,
      vault:exists?new VaultStore(vault,{create:false}).status():null,
      mcpServer:join(ROOT,'apps/mcp/src/server.mjs'),api:'node apps/api/src/server.mjs (127.0.0.1 default, no auth Phase 0+1)',
      entire:'collector reads refs/entire/checkpoints/* metadata only; Entire itself unchanged',
      notLive:['GitHub vault sync','Supabase','Cloudflare deploy','AI extraction/transcription','remote MCP/OAuth','user auth']});
    break;}
  case 'connect':{
    const config={mcpServers:{'one-brain':{command:'node',args:[join(ROOT,'apps/mcp/src/server.mjs')],env:{ONE_BRAIN_VAULT:resolve(defaultVaultPath())}}}};
    const target=flag('write');
    if(!target){out('Dry run only. Re-run with --write <path-to-mcp-config.json> to write this config:');out(config);break;}
    let existing={};
    if(existsSync(target)){
      try{existing=JSON.parse(readFileSync(target,'utf8'));}
      catch{console.error('Existing config is not valid JSON; refusing to overwrite.');process.exit(1);}
      copyFileSync(target,target+'.bak');
    }
    existing.mcpServers={...(existing.mcpServers||{}),...config.mcpServers};
    mkdirSync(dirname(resolve(target)),{recursive:true});
    writeFileSync(target,JSON.stringify(existing,null,2)+'\n');
    out(`Wrote one-brain MCP config to ${target}${existsSync(target+'.bak')?' (backup: '+target+'.bak)':''}`);
    break;}
  case 'search':out(store().search(positional.join(' '),{project:flag('project')}).map(r=>({id:r.item.id,title:r.item.title,score:Number(r.score.toFixed(3)),why:r.why})));break;
  case 'save':{const title=flag('title')||positional[0]||'Note';const body=flag('body')||positional.slice(1).join(' ');
    out({saved:store().save({kind:'note',title,body,project:flag('project')})});break;}
  case 'pull':case 'context':{const project=flag('project')||positional[0]||null;
    const pack=store().context({project,query:flag('query')||'',tokenBudget:Number(flag('budget')||2000)});
    if(has('write-agents')){writeFileSync(join(process.cwd(),'AGENTS.one-brain.md'),pack.markdown);out('Wrote AGENTS.one-brain.md (review before merging into AGENTS.md)');}
    else out(pack.markdown);break;}
  case 'collect-entire':{const repo=flag('repo')||positional[0];const r=collectEntire(repo,{project:flag('project')});
    out({ok:r.ok,message:r.message,saved:r.notes.map(n=>store().save(n).id)});break;}
  default:console.error(`Unknown command: ${cmd}\n\n${HELP}`);process.exit(2);
}
