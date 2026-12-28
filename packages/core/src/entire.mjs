import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { redactSecrets } from './redact.mjs';
import { slugify, cleanScalar } from './vault.mjs';
// Entire unchanged; collector reads checkpoint ref metadata only.
export function parseEntireRefs(text=''){
  return String(text).split(/\r?\n/).filter(Boolean).map(line=>{
    const[ref,sha,...rest]=line.split('\t');
    return{ref:ref?.trim(),sha:sha?.trim(),subject:rest.join('\t').trim()};
  }).filter(r=>r.ref&&r.ref.includes('entire/checkpoints'));
}
export function normalizeCheckpoint(cp,{project='unknown',tool='entire'}={}){
  const subject=cleanScalar(cp.subject||'Session checkpoint').slice(0,200);
  return{kind:'session-note',status:'inbox',title:`Session note: ${subject}`,
    projects:[slugify(project)],topics:['entire','session'],
    source_ref:`entire-checkpoint:${cleanScalar(cp.sha||cp.ref)}`,claims_verified:false,
    body:`Short note collected from an Entire checkpoint. Raw transcript stays in the project repository; it is never copied into the brain vault.\n\n- project: ${slugify(project)}\n- tool: ${cleanScalar(tool)}\n- checkpoint: ${cleanScalar(cp.sha||'')}\n- ref: ${cleanScalar(cp.ref||'')}\n- summary: ${subject}\n\nAdd decided / why / failed / next here, or let the agent record a decision.`};
}
function git(repo,args){
  try{return execFileSync('git',['-C',repo,...args],{encoding:'utf8',timeout:10000,maxBuffer:5*1024*1024}).trim();}
  catch(e){
    if(e.code==='ETIMEDOUT'||e.signal==='SIGTERM')throw Object.assign(new Error('entire_timeout: git took too long'),{code:'entire_timeout'});
    if(e.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')throw Object.assign(new Error('entire_too_large: checkpoint list too large'),{code:'entire_too_large'});
    throw e;
  }
}
export function collectEntire(repoPath,{project,tool}={}){
  if(!repoPath)return{ok:false,present:false,notes:[],code:'no_repo',message:'No repository path given. Entire collection skipped.'};
  const repo=resolve(repoPath);
  if(!existsSync(join(repo,'.git')))
    return{ok:false,present:false,notes:[],code:'not_repo_root',message:'Not a Git repository root (no .git here). Point at the exact project root; parent/child folders are refused.'};
  let toplevel;
  try{toplevel=resolve(git(repo,['rev-parse','--show-toplevel']));}
  catch(e){return{ok:false,present:false,notes:[],code:e.code||'git_error',message:String(e.message||e)};}
  if(toplevel!==repo)
    return{ok:false,present:false,notes:[],code:'not_repo_root',message:'Repository top-level does not match the given path. Refusing to collect from a different repo.'};
  let refs;
  try{refs=git(repo,['for-each-ref','--format=%(refname)%09%(objectname)%09%(subject)','refs/entire/checkpoints/']);}
  catch(e){return{ok:false,present:false,notes:[],code:e.code||'git_error',message:String(e.message||e)};}
  const checkpoints=parseEntireRefs(refs);
  const name=project||repo.split('/').pop();
  return{ok:true,present:checkpoints.length>0,checkpoints:checkpoints.length,
    notes:checkpoints.map(cp=>normalizeCheckpoint(cp,{project:name,tool})),
    message:checkpoints.length?`Collected ${checkpoints.length} Entire checkpoint note(s); raw transcripts not read. Dedupe by source_ref on save.`:'No Entire checkpoints found. Nothing collected.'};
}
