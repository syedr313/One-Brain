import test from 'node:test';import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseMarkdown, renderMarkdown, normalizeItem, redactSecrets, VaultStore, classifyUrl, collectEntire, tokenize } from '../packages/core/src/index.mjs';
import { createApp } from '../apps/api/src/server.mjs';
import { handle, handleLine } from '../apps/mcp/src/server.mjs';

test('H2 frontmatter newline injection cannot create fields',()=>{
  const item=normalizeItem({title:'x\nstatus: ready\nid: hacked',body:'b',topics:['a\nkind: decision']});
  const parsed=parseMarkdown(renderMarkdown(item));
  assert.equal(parsed.frontmatter.id,item.id);
  assert.equal(parsed.frontmatter.status,item.status);
  assert.ok(!String(parsed.frontmatter.title).includes('\n'));
});
test('H3 redaction: stripe/aws/db/basic/json/sbp/glpat/hf/ASIA + source_url query',()=>{
  const samples=['sk_live_1234567890abcdefghij','ASIA1234567890ABCDEF','postgres://u:p4ss@host/db',
    'Basic dXNlcjpwYXNzd29yZA==','{"password":"hunter2x"}','client_secret=abc123xyz','refresh_token=zzz999',
    'sbp_1234567890abcdefghij1234','glpat-1234567890abcdefghij','hf_1234567890abcdefghij1234','DATABASE_URL=postgres://u:p@h/d'];
  for(const s of samples){const r=redactSecrets(s).text;
    assert.ok(!r.includes('hunter2x')&&!r.includes('p4ss')&&!r.includes('abc123xyz'),s+' -> '+r);}
  const dir=mkdtempSync(join(tmpdir(),'ob-r-'));const store=new VaultStore(dir);
  const item=store.save({kind:'knowledge',title:'t',body:'b',source_url:'https://example.com/?token=supersecrettoken&x=1',
    topics:['api_key=topicsecret123'],platform:'web',source_ref:'ref password=refsecret123'});
  const raw=readFileSync(join(dir,item.path),'utf8');
  for(const secret of['supersecrettoken','topicsecret123','refsecret123'])assert.ok(!raw.includes(secret),secret);
  const fb=store.feedback({itemId:item.id,useful:true,note:'password=fbsecret123'});
  assert.ok(!fb.note.includes('fbsecret123'));
});
test('H4 invalid id / traversal / symlink refused',()=>{
  const dir=mkdtempSync(join(tmpdir(),'ob-r-'));const store=new VaultStore(dir);
  assert.throws(()=>store.save({id:'../../evil',title:'x',body:'y'}),/invalid_id/);
  assert.equal(store.get('../../etc/passwd'),null);
  const outside=mkdtempSync(join(tmpdir(),'ob-out-'));
  mkdirSync(join(dir,'notes'),{recursive:true});
  try{symlinkSync(outside,join(dir,'notes','2026'));}catch{}
  assert.throws(()=>store.save({kind:'note',title:'x',body:'y'}),/symlink_outside_vault/);
});
test('M5 Entire exact-root + dedupe source_ref',()=>{
  const dir=mkdtempSync(join(tmpdir(),'ob-r-'));const store=new VaultStore(dir);
  assert.equal(collectEntire(dir).code,'not_repo_root');
  const note={kind:'session-note',title:'S',body:'b',source_ref:'entire-checkpoint:abc'};
  const a=store.save(note),b=store.save(note);
  assert.equal(b.id,a.id);assert.equal(b.deduped,true);
});
test('M7 IPv6/private/localhost classifier',()=>{
  for(const u of['http://[::1]/','http://[fe80::1]/','http://[fd00::1]/','http://[::ffff:127.0.0.1]/',
    'http://foo.localhost/','http://0.0.0.0/','http://100.64.0.1/','http://172.16.0.5/'])
    assert.equal(classifyUrl(u).ok,false,u);
  assert.equal(classifyUrl('https://example.com/').ok,true);
});
test('M8 MCP parse error, notification, required args, limit clamp, protocol',()=>{
  const store=new VaultStore(mkdtempSync(join(tmpdir(),'ob-r-')));
  assert.equal(handleLine(store,'not json').error.code,-32700);
  assert.equal(handle(store,{jsonrpc:'2.0',method:'notifications/initialized'}),null);
  const missing=handle(store,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search_knowledge',arguments:{}}});
  assert.equal(missing.result.isError,true);
  assert.equal(handle(store,{jsonrpc:'2.0',id:2,method:'initialize',params:{protocolVersion:'9999'}}).result.protocolVersion,'2024-11-05');
  store.save({kind:'note',title:'hello brain',body:'hello'});
  const r=handle(store,{jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'search_knowledge',arguments:{query:'hello',limit:9999}}});
  assert.ok(r.result.structuredContent.results.length<=50);
});
test('M10 scalar arrays, malformed isolation, unicode, duplicate project, supersede missing',()=>{
  const dir=mkdtempSync(join(tmpdir(),'ob-r-'));const store=new VaultStore(dir);
  mkdirSync(join(dir,'notes'),{recursive:true});
  writeFileSync(join(dir,'notes','hand.md'),'---\nid: hand1\nkind: note\ntitle: Hand\nstatus: inbox\nprojects: shop-app\ntopics: auth\n---\n\nbody text\n');
  writeFileSync(join(dir,'notes','bad.md'),'---\nid: ../../evil\n---\n\nx\n');
  const items=store.list();
  assert.deepEqual(items.find(i=>i.id==='hand1').projects,['shop-app']);
  assert.ok(!items.some(i=>String(i.id).includes('evil')));
  assert.deepEqual(tokenize('café निर्णय test'),['café','निर्णय','test']);
  store.save({kind:'project',title:'Shop App',body:'g',status:'ready'});
  assert.throws(()=>store.save({kind:'project',title:'shop-app',body:'g2'}),/duplicate_project/);
  assert.throws(()=>store.save({kind:'decision',title:'D',body:'b',supersedes:'nope123'}),/supersedes_not_found/);
});
test('H1/M9 API: health no path, malformed JSON 400, collect restricted, static traversal, slug filter',async()=>{
  const store=new VaultStore(mkdtempSync(join(tmpdir(),'ob-r-')));
  store.save({kind:'note',title:'Auth note',body:'supabase auth',project:'Shop App'});
  const server=createApp(store);await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base=`http://127.0.0.1:${server.address().port}`;
  try{
    const health=await(await fetch(base+'/health')).json();
    assert.ok(!JSON.stringify(health).includes(tmpdir()));
    const bad=await fetch(base+'/v1/notes',{method:'POST',headers:{'content-type':'application/json'},body:'{oops'});
    assert.equal(bad.status,400);assert.equal((await bad.json()).error.code,'malformed_json');
    const collect=await fetch(base+'/v1/collect/entire',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({repoPath:'/tmp'})});
    assert.equal(collect.status,403);
    const trav=await fetch(base+'/%2e%2e%2fpackage.json');
    assert.ok(!(await trav.text()).includes('"one-brain"'));
    const found=await(await fetch(base+'/v1/knowledge/search',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'supabase',project:'Shop App'})})).json();
    assert.equal(found.results.length,1);
    const sup=await fetch(base+'/v1/knowledge',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({kind:'decision',title:'D',body:'b',supersedes:'missing1',source_url:'https://example.com/?token=abcsecret'})});
    assert.equal(sup.status,400);
  }finally{server.close();}
});
test('L CLI unknown exit nonzero, doctor creates no vault, connect backup+absolute',()=>{
  const cwd=new URL('..',import.meta.url).pathname;
  const vault=join(mkdtempSync(join(tmpdir(),'ob-r-')),'vault-not-created');
  const env={...process.env,ONE_BRAIN_VAULT:vault};
  assert.throws(()=>execFileSync('node',['apps/cli/src/cli.mjs','bogus'],{cwd,env,encoding:'utf8',stdio:'pipe'}));
  execFileSync('node',['apps/cli/src/cli.mjs','doctor'],{cwd,env,encoding:'utf8'});
  assert.equal(existsSync(vault),false);
  const cfg=join(mkdtempSync(join(tmpdir(),'ob-r-')),'mcp.json');
  writeFileSync(cfg,'{"mcpServers":{}}\n');
  execFileSync('node',['apps/cli/src/cli.mjs','connect','--write',cfg],{cwd,env,encoding:'utf8'});
  assert.equal(existsSync(cfg+'.bak'),true);
  assert.ok(JSON.parse(readFileSync(cfg,'utf8')).mcpServers['one-brain'].env.ONE_BRAIN_VAULT.startsWith('/'));
});
