import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { VaultStore } from '../packages/core/src/index.mjs';
import { createApp } from '../apps/api/src/server.mjs';
import { handle, TOOLS } from '../apps/mcp/src/server.mjs';

async function withServer(fn){
  const store=new VaultStore(mkdtempSync(join(tmpdir(),'ob-api-')));
  const server=createApp(store);
  await new Promise(r=>server.listen(0,r));
  const base=`http://127.0.0.1:${server.address().port}`;
  try{await fn(base,store);}finally{server.close();}
}
const post=(base,p,b)=>fetch(base+p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});

test('API health, note, search, project context, structured error',async()=>{
  await withServer(async(base)=>{
    assert.equal((await (await fetch(base+'/health')).json()).ok,true);
    const created=await (await post(base,'/v1/notes',{title:'Auth decision',body:'Use Supabase auth',project:'shop-app'})).json();
    assert.ok(created.item.id);
    const found=await (await post(base,'/v1/knowledge/search',{query:'supabase auth'})).json();
    assert.equal(found.results[0].id,created.item.id);
    const pack=await (await post(base,'/v1/projects/shop-app/context',{tokenBudget:1000})).json();
    assert.match(pack.pack.markdown,/Auth decision/);
    const bad=await post(base,'/v1/notes',{});
    assert.equal(bad.status,400); assert.equal((await bad.json()).error.code,'missing_content');
    const html=await (await fetch(base+'/')).text(); assert.match(html,/One Brain/);
    assert.match(await (await fetch(base+'/manifest.webmanifest')).text(),/share_target/);
  });
});
test('API ingestion: instagram link-card unsupported, SSRF rejected',async()=>{
  await withServer(async(base)=>{
    const ig=await (await post(base,'/v1/ingestions',{url:'https://www.instagram.com/reel/x/',note:'pricing idea'})).json();
    assert.equal(ig.ingestion.unsupportedSocial,true); assert.equal(ig.ingestion.status,'needs_input');
    assert.match(ig.ingestion.message,/never scrape/i);
    const ssrf=await post(base,'/v1/ingestions',{url:'http://localhost:8787/health'});
    assert.equal(ssrf.status,400);
  });
});
test('MCP tools/list + all 7 tools persist to vault',()=>{
  const store=new VaultStore(mkdtempSync(join(tmpdir(),'ob-mcp-')));
  assert.equal(handle(store,{jsonrpc:'2.0',id:1,method:'tools/list'}).result.tools.length,7);
  assert.deepEqual(TOOLS.map(t=>t.name),['search_knowledge','get_project_context','get_source','save_knowledge','record_decision','link_to_project','report_feedback']);
  const call=(name,args)=>handle(store,{jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:args}}).result.structuredContent;
  const saved=call('save_knowledge',{title:'Cursor tip',body:'reuse context pack',project:'shop-app'});
  const dec=call('record_decision',{title:'Use MCP',body:'one brain link',project:'shop-app'});
  assert.equal(call('search_knowledge',{query:'context pack'}).results[0].id,saved.item.id);
  assert.equal(call('get_source',{id:dec.item.id}).item.title,'Use MCP');
  assert.match(call('get_project_context',{project:'shop-app'}).markdown,/Use MCP/);
  assert.deepEqual(call('link_to_project',{id:saved.item.id,project:'other-app'}).item.projects,['shop-app','other-app']);
  assert.equal(call('report_feedback',{id:dec.item.id,useful:true}).feedback.useful,true);
});
test('MCP stdio JSON-RPC round trip',async()=>{
  const vault=mkdtempSync(join(tmpdir(),'ob-stdio-'));
  const proc=spawn('node',['apps/mcp/src/server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,ONE_BRAIN_VAULT:vault}});
  const out=await new Promise((resolve,reject)=>{
    let buf=''; proc.stdout.on('data',d=>{buf+=d; if(buf.includes('\n')){proc.kill();resolve(buf);}});
    proc.on('error',reject);
    proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{}})+'\n');
  });
  assert.match(out,/one-brain/);
});
test('CLI doctor, save, search, connect dry-run vs explicit write',()=>{
  const vault=mkdtempSync(join(tmpdir(),'ob-cli-'));
  const cwd=new URL('..',import.meta.url).pathname;
  const run=(...a)=>execFileSync('node',['apps/cli/src/cli.mjs',...a],{cwd,env:{...process.env,ONE_BRAIN_VAULT:vault},encoding:'utf8'});
  assert.match(run('doctor'),/"ok": true/);
  run('save','--title','CLI note','--body','brain from cli','--project','shop-app');
  assert.match(run('search','brain','cli'),/CLI note/);
  assert.match(run('context','--project','shop-app'),/CLI note/);
  const cfg=join(vault,'mcp.json');
  assert.match(run('connect'),/Dry run/); assert.equal(existsSync(cfg),false);
  run('connect','--write',cfg); assert.match(readFileSync(cfg,'utf8'),/one-brain/);
});
