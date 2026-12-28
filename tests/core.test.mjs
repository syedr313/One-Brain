import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { parseMarkdown, renderMarkdown, normalizeItem, redactSecrets, searchItems, compileContextPack, classifyUrl, VaultStore, parseEntireRefs, normalizeCheckpoint, collectEntire } from '../packages/core/src/index.mjs';

test('frontmatter round-trip',()=>{
  const item=normalizeItem({title:'Use Supabase auth',body:'Decided: Supabase. Why: free tier.',kind:'decision',projects:['Shop App'],topics:['auth']});
  const parsed=parseMarkdown(renderMarkdown(item));
  assert.equal(parsed.frontmatter.title,'Use Supabase auth');
  assert.deepEqual(parsed.frontmatter.projects,['shop-app']);
  assert.match(parsed.body,/free tier/);
});
test('secret redaction removes keys and passwords',()=>{
  const {text,redactions}=redactSecrets('key sk-1234567890abcdefghij password=hunter2 Bearer abcdefghijklmnop1234');
  assert.ok(redactions>=3); assert.ok(!text.includes('hunter2')); assert.ok(!text.includes('sk-1234'));
});
test('hybrid search ranks relevant decision first, excludes superseded',()=>{
  const old=normalizeItem({id:'old',title:'Use custom JWT auth',body:'custom jwt refresh broke',kind:'decision',superseded_by:'new'});
  const cur=normalizeItem({id:'new',title:'Use Supabase auth',body:'supabase auth free tier less code',kind:'decision'});
  const other=normalizeItem({id:'x',title:'Cooking rice',body:'water ratio'});
  const r=searchItems([old,cur,other],'supabase auth decision');
  assert.equal(r[0].item.id,'new'); assert.ok(!r.some(x=>x.item.id==='old'));
  assert.match(r[0].why,/keyword|vector/);
});
test('context pack respects token budget and excludes superseded',()=>{
  const items=[normalizeItem({id:'d1',title:'Decision one',body:'x'.repeat(4000),kind:'decision',projects:['shop-app']}),
               normalizeItem({id:'d0',title:'Old',body:'old',kind:'decision',projects:['shop-app'],superseded_by:'d1'})];
  const pack=compileContextPack(items,{project:'shop-app',tokenBudget:300});
  assert.ok(pack.estimatedTokens<=300+50); assert.ok(!pack.markdown.includes('## Old'));
});
test('URL classification: instagram unsupported, SSRF blocked, no fetch',()=>{
  const ig=classifyUrl('https://www.instagram.com/reel/abc/');
  assert.equal(ig.platform,'instagram'); assert.equal(ig.unsupportedSocial,true);
  assert.equal(classifyUrl('http://127.0.0.1/admin').ok,false);
  assert.equal(classifyUrl('http://169.254.169.254/latest/meta-data').ok,false);
  assert.equal(classifyUrl('file:///etc/passwd').ok,false);
  assert.equal(classifyUrl('https://user:pass@example.com/').ok,false);
  assert.equal(classifyUrl('https://www.youtube.com/watch?v=abc').platform,'youtube');
});
test('Entire fixture refs parse + normalize without raw transcript',()=>{
  const refs=parseEntireRefs(readFileSync(new URL('../fixtures/entire/refs.txt',import.meta.url),'utf8'));
  assert.equal(refs.length,2);
  const note=normalizeCheckpoint(refs[0],{project:'shop-app',tool:'antigravity'});
  assert.equal(note.kind,'session-note'); assert.match(note.body,/Raw transcript stays/);
  assert.equal(note.source_ref,'entire-checkpoint:abc1234');
});
test('Entire collector graceful when absent',()=>{
  const r=collectEntire('/nonexistent/path/xyz');
  assert.equal(r.present,false); assert.deepEqual(r.notes,[]);
});
test('VaultStore persists, supersedes, links, feedback',()=>{
  const store=new VaultStore(mkdtempSync(join(tmpdir(),'ob-')));
  const a=store.save({kind:'decision',title:'Custom JWT',body:'jwt',project:'shop-app',status:'ready'});
  const b=store.save({kind:'decision',title:'Supabase auth',body:'supabase',project:'shop-app',supersedes:a.id,status:'ready'});
  assert.equal(store.get(a.id).superseded_by,b.id);
  const n=store.save({kind:'note',title:'Note',body:'hello brain'});
  assert.deepEqual(store.linkToProject(n.id,'Shop App').projects,['shop-app']);
  assert.equal(store.search('supabase')[0].item.id,b.id);
  assert.equal(store.feedback({itemId:b.id,useful:true}).useful,true);
  assert.ok(store.projects().some(p=>p.slug==='shop-app'));
  assert.ok(store.context({project:'shop-app'}).markdown.includes('Supabase auth'));
});
test('secrets never persisted to vault file',()=>{
  const dir=mkdtempSync(join(tmpdir(),'ob-')); const store=new VaultStore(dir);
  const item=store.save({kind:'note',title:'creds',body:'api_key=supersecretvalue123'});
  const raw=readFileSync(join(dir,item.path),'utf8');
  assert.ok(!raw.includes('supersecretvalue123'));
});
