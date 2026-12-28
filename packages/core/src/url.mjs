// SSRF-safe URL validation + social-platform classification.
// Unsupported social hosts (incl. short/mobile/suffix variants) are NEVER
// fetched server-side: they become needs_input link cards.

/** Expand an IPv6 literal to 8 hextets, or null if unparseable. */
export function ipv6Hextets(ip = '') {
  let s = String(ip).toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!s.includes(':')) return null;
  // Embedded dotted-quad tail, e.g. ::ffff:127.0.0.1
  const v4 = s.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    if ([a, b, c, d].some((x) => x > 255)) return null;
    s = s.slice(0, v4.index) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const [left, right] = s.split('::');
  if (right !== undefined && s.split('::').length > 2) return null;
  const parse = (part) => (part === '' || part === undefined ? [] : part.split(':').map((h) => {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return NaN;
    return parseInt(h, 16);
  }));
  const l = parse(left), r = parse(right);
  if ([...l, ...r].some(Number.isNaN)) return null;
  if (right === undefined) return l.length === 8 ? l : null;
  if (l.length + r.length > 7) return null;
  return [...l, ...Array(8 - l.length - r.length).fill(0), ...r];
}

/**
 * IPv4 embedded in a translation/tunnelling IPv6 prefix, or null:
 * NAT64 64:ff9b::/96 (+ local-use 64:ff9b:1::/48), 6to4 2002::/16.
 * Teredo 2001::/32 embeds an XOR-obscured IPv4 — reported as 'teredo'.
 */
export function embeddedIpv4(ip = '') {
  const h = ipv6Hextets(ip);
  if (!h) return null;
  const dotted = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return dotted(h[6], h[7]); // NAT64 well-known prefix
  }
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return dotted(h[6], h[7]); // NAT64 local-use
  if (h[0] === 0x2002) return dotted(h[1], h[2]); // 6to4
  if (h[0] === 0x2001 && h[1] === 0x0000) return 'teredo';
  return null;
}

export function isPrivateHost(hostname = '') {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h.includes(':')) { // IPv6
    const x = ipv6Hextets(h);
    if (!x) return true; // unparseable IPv6 literal: refuse
    if (x.every((v) => v === 0)) return true;                       // ::
    if (x.slice(0, 7).every((v) => v === 0) && x[7] === 1) return true; // ::1
    if ((x[0] & 0xffc0) === 0xfe80) return true;                    // fe80::/10 link-local
    if ((x[0] & 0xfe00) === 0xfc00) return true;                    // fc00::/7 unique-local
    if ((x[0] & 0xff00) === 0xff00) return true;                    // ff00::/8 multicast
    // Translation/tunnel prefixes can reach embedded IPv4 (incl. metadata
    // 169.254.169.254 via 64:ff9b::a9fe:a9fe, loopback via 2002:7f00:1::).
    // No legitimate article host needs them: block the prefixes outright.
    if (embeddedIpv4(h) !== null) return true;
    if (x.slice(0, 5).every((v) => v === 0) && x[5] === 0xffff) {  // ::ffff:a.b.c.d mapped
      return isPrivateHost(`${x[6] >> 8}.${x[6] & 255}.${x[7] >> 8}.${x[7] & 255}`);
    }
    return false;
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 169 && b === 254)
      || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  return false;
}

// Suffix-matched platform hosts: any subdomain counts (mobile.x.com,
// m.facebook.com, www.instagram.com, vm./vt.tiktok.com, ...), plus the
// short-link hosts that redirect into them (instagr.am, fb.com, lnkd.in).
const PLATFORM_HOSTS = [
  ['youtube', ['youtube.com', 'youtu.be', 'youtube-nocookie.com']],
  ['instagram', ['instagram.com', 'instagr.am']],
  ['facebook', ['facebook.com', 'fb.com', 'fb.watch', 'facebook.net']],
  ['threads', ['threads.net', 'threads.com']],
  ['tiktok', ['tiktok.com']],
  ['x', ['x.com', 'twitter.com', 't.co']],
  ['linkedin', ['linkedin.com', 'lnkd.in']],
];
export const UNSUPPORTED_SOCIAL_PLATFORMS = ['instagram', 'facebook', 'threads', 'tiktok', 'x', 'linkedin'];

export function platformForHost(hostname = '') {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  for (const [platform, suffixes] of PLATFORM_HOSTS) {
    if (suffixes.some((s) => host === s || host.endsWith('.' + s))) return platform;
  }
  return 'web';
}

export function classifyUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch {
    return { ok: false, code: 'invalid_url', message: 'That is not a valid URL.', fix: 'Paste a full https:// link.' };
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    return { ok: false, code: 'unsupported_scheme', message: 'Only http and https links are accepted.', fix: 'Paste an https:// link.' };
  }
  if (u.username || u.password) {
    return { ok: false, code: 'credentials_in_url', message: 'Links with embedded credentials are refused.', fix: 'Remove the username/password from the link.' };
  }
  if (isPrivateHost(u.hostname)) {
    return { ok: false, code: 'private_address', message: 'Private or local addresses are refused (SSRF protection).', fix: 'Use a public link.' };
  }
  const platform = platformForHost(u.hostname);
  const unsupportedSocial = UNSUPPORTED_SOCIAL_PLATFORMS.includes(platform);
  return {
    ok: true, url: u.toString(), platform, unsupportedSocial,
    needsInput: unsupportedSocial,
    note: unsupportedSocial
      ? `${platform} does not allow automated access. We saved a link card only — add a file, screenshot, or your own note. We never scrape it.`
      : 'Link card saved. Content extraction is not live in Phase 0+1; add a note so it is searchable.',
  };
}
