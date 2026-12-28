// Secret redaction: run on EVERY persisted field before any vault write.
const PATTERNS=[
 [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,'[REDACTED:private-key]'],
 [/\b(sk-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,})\b/g,'[REDACTED:api-key]'],
 [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,'[REDACTED:github-token]'],
 [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,'[REDACTED:github-token]'],
 [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,'[REDACTED:aws-key]'],
 [/\bAIza[0-9A-Za-z_-]{30,}\b/g,'[REDACTED:google-key]'],
 [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,'[REDACTED:slack-token]'],
 [/\bsbp_[A-Za-z0-9]{20,}\b/g,'[REDACTED:supabase-token]'],
 [/\bglpat-[A-Za-z0-9_-]{20,}\b/g,'[REDACTED:gitlab-token]'],
 [/\bhf_[A-Za-z0-9]{20,}\b/g,'[REDACTED:huggingface-token]'],
 [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,'Bearer [REDACTED:token]'],
 [/\bBasic\s+[A-Za-z0-9+/=]{12,}/gi,'Basic [REDACTED:credentials]'],
 [/((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:)[^@\s]+(@)/gi,'$1[REDACTED]$2'],
 [/((?:password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|database[_-]?url)\s*[:=]\s*)("[^"]+"|'[^']+'|\S+)/gi,'$1[REDACTED]'],
 [/("(?:password|passwd|secret|client_secret|api_key|access_token|refresh_token|token)"\s*:\s*")[^"]+(")/gi,'$1[REDACTED]$2'],
 [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,'[REDACTED:jwt]'],
];
export function redactSecrets(text=''){
  let out=String(text),count=0;
  for(const[re,rep]of PATTERNS)out=out.replace(re,(...a)=>{count++;
    return rep.replace('$1',a[1]||'').replace('$2',a[2]||'');});
  return{text:out,redactions:count};
}
export function containsSecret(text=''){return redactSecrets(text).redactions>0;}
const SENSITIVE_PARAM=/^(token|access_token|refresh_token|api_key|apikey|key|secret|password|auth|signature|sig|x-amz-signature)$/i;
export function redactUrl(raw){
  if(!raw)return null;
  try{const u=new URL(String(raw));
    if(u.username)u.username='[REDACTED]'; if(u.password)u.password='[REDACTED]';
    for(const k of[...u.searchParams.keys()])if(SENSITIVE_PARAM.test(k))u.searchParams.set(k,'[REDACTED]');
    return redactSecrets(u.toString()).text;
  }catch{return redactSecrets(String(raw)).text;}
}
export function redactValue(v){
  if(typeof v==='string')return redactSecrets(v).text;
  if(Array.isArray(v))return v.map(redactValue);
  return v;
}
