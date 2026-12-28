// SSRF-safe URL validation. User URLs are NEVER fetched server-side (Phase 0+1).
export function isPrivateHost(hostname=''){
  let h=String(hostname).toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'');
  if(h==='localhost'||h.endsWith('.localhost')||h.endsWith('.local')||h.endsWith('.internal'))return true;
  if(h.includes(':')){ // IPv6
    if(h==='::1'||h==='::')return true;
    if(/^fe[89ab]/.test(h))return true;              // link-local fe80::/10
    if(/^f[cd]/.test(h))return true;                 // unique-local fc00::/7
    const mapped=h.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if(mapped)return isPrivateHost(mapped[1]);
    if(h.startsWith('::ffff:'))return true;
    return false;
  }
  const m=h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if(m){const[a,b]=[Number(m[1]),Number(m[2])];
    return a===0||a===10||a===127||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===169&&b===254)||(a===100&&b>=64&&b<=127)||a>=224;}
  return false;
}
export function classifyUrl(raw){
  let u;try{u=new URL(String(raw));}catch{return{ok:false,code:'invalid_url',message:'That is not a valid URL.',fix:'Paste a full https:// link.'};}
  if(!['http:','https:'].includes(u.protocol))return{ok:false,code:'unsupported_scheme',message:'Only http and https links are accepted.',fix:'Paste an https:// link.'};
  if(u.username||u.password)return{ok:false,code:'credentials_in_url',message:'Links with embedded credentials are refused.',fix:'Remove the username/password from the link.'};
  if(isPrivateHost(u.hostname))return{ok:false,code:'private_address',message:'Private or local addresses are refused (SSRF protection).',fix:'Use a public link.'};
  const host=u.hostname.replace(/^www\./,'');
  let platform='web';
  if(/(^|\.)youtube\.com$/.test(host)||host==='youtu.be')platform='youtube';
  else if(/(^|\.)instagram\.com$/.test(host))platform='instagram';
  else if(/(^|\.)facebook\.com$/.test(host)||host==='fb.watch')platform='facebook';
  else if(/(^|\.)tiktok\.com$/.test(host))platform='tiktok';
  else if(host==='x.com'||/(^|\.)twitter\.com$/.test(host))platform='x';
  const unsupportedSocial=['instagram','facebook'].includes(platform);
  return{ok:true,url:u.toString(),platform,unsupportedSocial,
    note:unsupportedSocial?`${platform} does not allow automated access. We saved a link card only — add a file, screenshot, or your own note. We never scrape it.`:'Link card saved. Content extraction is not live in Phase 0+1; add a note so it is searchable.'};
}
