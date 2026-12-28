#!/usr/bin/env node
// MCP stdio: newline-delimited JSON-RPC 2.0. Local trust boundary:
// whoever can launch this process can read/write the vault. No network auth.
import { createInterface } from 'node:readline';
import { VaultStore, defaultVaultPath } from '../../../packages/core/src/index.mjs';
export const SUPPORTED_PROTOCOLS=['2024-11-05','2025-03-26','2025-06-18'];
export const TOOLS=[
 {name:'search_knowledge',description:'Search the brain by keyword + local vector fallback. Returns source ids and why each result matched.',inputSchema:{type:'object',properties:{query:{type:'string'},project:{type:'string'},kind:{type:'string'},limit:{type:'number'}},required:['query']}},
 {name:'get_project_context',description:'Compact token-budgeted context pack for a project. Superseded decisions excluded.',inputSchema:{type:'object',properties:{project:{type:'string'},query:{type:'string'},tokenBudget:{type:'number'}},required:['project']}},
 {name:'get_source',description:'Get one item with provenance by id.',inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id']}},
 {name:'save_knowledge',description:'Save a note/finding to Inbox. Secrets are redacted before writing.',inputSchema:{type:'object',properties:{title:{type:'string'},body:{type:'string'},project:{type:'string'},topics:{type:'array',items:{type:'string'}}},required:['title','body']}},
 {name:'record_decision',description:'Record a decision, optionally superseding an older decision id.',inputSchema:{type:'object',properties:{title:{type:'string'},body:{type:'string'},project:{type:'string'},supersedes:{type:'string'}},required:['title','body']}},
 {name:'link_to_project',description:'Link an existing item to a project slug.',inputSchema:{type:'object',properties:{id:{type:'string'},project:{type:'string'}},required:['id','project']}},
 {name:'report_feedback',description:'Report whether a retrieved item was useful.',inputSchema:{type:'object',properties:{id:{type:'string'},useful:{type:'boolean'},note:{type:'string'}},required:['id','useful']}},
];
function requireArgs(name,args){
  const tool=TOOLS.find(t=>t.name===name);
  for(const k of tool?.inputSchema.required||[])
    if(args[k]===undefined||args[k]===null||args[k]==='')throw Object.assign(new Error(`missing_argument: ${k} is required for ${name}`),{code:-32602});
}
export function callTool(store,name,args={}){
  if(!TOOLS.some(t=>t.name===name))throw Object.assign(new Error('unknown_tool: '+name),{code:-32602});
  requireArgs(name,args);
  switch(name){
    case 'search_knowledge':return{results:store.search(args.query,{project:args.project||null,kind:args.kind||null,limit:Math.max(1,Math.min(Number(args.limit)||10,50))}).map(r=>({id:r.item.id,title:r.item.title,kind:r.item.kind,score:Number(r.score.toFixed(3)),why:r.why,source_url:r.item.source_url,snippet:(r.item.body||'').slice(0,300)}))};
    case 'get_project_context':return store.context({project:args.project,query:args.query||'',tokenBudget:args.tokenBudget||2000});
    case 'get_source':{const item=store.get(args.id);if(!item)throw new Error('not_found: no item with that id');return{item};}
    case 'save_knowledge':return{item:store.save({kind:'note',title:args.title,body:args.body,project:args.project,topics:args.topics})};
    case 'record_decision':return{item:store.save({kind:'decision',title:args.title,body:args.body,project:args.project,supersedes:args.supersedes||null,status:'ready'})};
    case 'link_to_project':{const item=store.linkToProject(args.id,args.project);if(!item)throw new Error('not_found: no item with that id');return{item};}
    case 'report_feedback':return{feedback:store.feedback({itemId:args.id,useful:args.useful,note:args.note||''})};
  }
}
export function handle(store,msg){
  if(!msg||typeof msg!=='object'||msg.jsonrpc!=='2.0'||typeof msg.method!=='string')
    return{jsonrpc:'2.0',id:msg?.id??null,error:{code:-32600,message:'invalid request'}};
  const{id,method,params={}}=msg;
  const isNotification=id===undefined||id===null;
  try{
    if(method.startsWith('notifications/'))return null;
    if(method==='initialize'){
      const requested=params.protocolVersion;
      const protocolVersion=SUPPORTED_PROTOCOLS.includes(requested)?requested:SUPPORTED_PROTOCOLS[0];
      return{jsonrpc:'2.0',id,result:{protocolVersion,capabilities:{tools:{}},serverInfo:{name:'one-brain',version:'0.1.0'}}};
    }
    if(method==='ping')return isNotification?null:{jsonrpc:'2.0',id,result:{}};
    if(method==='tools/list')return{jsonrpc:'2.0',id,result:{tools:TOOLS}};
    if(method==='tools/call'){
      const out=callTool(store,params.name,params.arguments||{});
      return{jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify(out,null,2)}],structuredContent:out}};
    }
    return isNotification?null:{jsonrpc:'2.0',id,error:{code:-32601,message:'method not found: '+method}};
  }catch(e){
    if(isNotification)return null;
    // Tool errors are reported in-band per MCP convention.
    if(method==='tools/call')return{jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:String(e.message||e)}]}};
    return{jsonrpc:'2.0',id,error:{code:e.code||-32000,message:String(e.message||e)}};
  }
}
export function handleLine(store,line){
  let msg;
  try{msg=JSON.parse(line);}
  catch{return{jsonrpc:'2.0',id:null,error:{code:-32700,message:'parse error'}};}
  return handle(store,msg);
}
if(import.meta.url===`file://${process.argv[1]}`){
  const store=new VaultStore(defaultVaultPath());
  const rl=createInterface({input:process.stdin});
  rl.on('line',line=>{if(!line.trim())return;const out=handleLine(store,line);if(out)process.stdout.write(JSON.stringify(out)+'\n');});
}
