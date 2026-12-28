// Ingestion: classify -> (link-card | extract | transcribe+extract) -> validate
// -> redact -> save. Jobs live in an in-memory Map here; the API layer
// persists them via a Supabase adapter (ingestions table) — this engine is
// the state machine, not the database.
// Instagram/Facebook/TikTok/X/LinkedIn are NEVER fetched or scraped:
// they become needs_input link cards. Article URLs go through ssrfSafeFetch.
import { createHash, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { classifyUrl, isPrivateHost, ipv6Hextets, embeddedIpv4, UNSUPPORTED_SOCIAL_PLATFORMS } from './url.mjs';
import { redactSecrets, redactUrl } from './redact.mjs';
import { validateExtraction } from './providers.mjs';
import { slugify } from './vault.mjs';

function coded(code, message) { return Object.assign(new Error(message || code), { code }); }

const SOCIAL = UNSUPPORTED_SOCIAL_PLATFORMS;

export function classifySource(raw) {
  const c = classifyUrl(raw);
  if (!c.ok) return { ...c, kind: 'invalid', needsInput: false };
  const platform = c.platform; // suffix hosts classified in url.mjs
  if (SOCIAL.includes(platform)) {
    return {
      ok: true, url: c.url, platform, kind: 'link-card', needsInput: true,
      unsupportedSocial: true,
      note: `${platform} does not allow automated access. We saved a link card only — add a file, screenshot, or your own note. We never scrape it.`,
    };
  }
  if (platform === 'youtube') {
    return { ok: true, url: c.url, platform, kind: 'youtube', needsInput: false, unsupportedSocial: false };
  }
  return { ok: true, url: c.url, platform: 'web', kind: 'article', needsInput: false, unsupportedSocial: false };
}

// ---- Quota -------------------------------------------------------------------
// Monthly window (H6b): committed + reserved counts are keyed by calendar
// month (UTC) and kind ('item' vs 'mediaMinutes'), so a new month starts at
// zero without any reset job. `now` is injectable per call (Date | ISO |
// epoch ms) or via the constructor nowFn, for tests and clock control.
export function quotaMonthKey(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const t = Number.isFinite(d.getTime()) ? d : new Date();
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`;
}
function quotaOpts(opts) {
  if (typeof opts === 'string') return { kind: opts };
  if (opts instanceof Date || typeof opts === 'number') return { now: opts };
  return opts || {};
}
export class QuotaLedger {
  constructor({ nowFn = () => new Date() } = {}) {
    this.reservations = new Map();
    this.committed = new Map(); // `${userId}|${month}|${kind}` -> units
    this.nowFn = nowFn;
  }
  #key(userId, month, kind) { return `${String(userId)}|${month}|${kind}`; }
  #month(now) { return quotaMonthKey(now ?? this.nowFn()); }
  /** used(userId, {kind='item', now} | kind | now) — current UTC month by default. */
  used(userId, opts) {
    const { kind = 'item', now } = quotaOpts(opts);
    const month = this.#month(now);
    let n = this.committed.get(this.#key(userId, month, kind)) || 0;
    for (const r of this.reservations.values())
      if (String(r.userId) === String(userId) && r.month === month && r.kind === kind) n += r.units;
    return n;
  }
  reserve(userId, units = 1, limit = Infinity, opts) {
    const { kind = 'item', now } = quotaOpts(opts);
    const month = this.#month(now);
    const used = this.used(userId, { kind, now });
    if (used + units > limit) {
      throw coded('quota_exceeded',
        `Monthly quota reached (${used}/${limit}). Existing data stays readable; upgrade or wait for the next period.`);
    }
    const id = 'q_' + randomBytes(8).toString('hex');
    this.reservations.set(id, { id, userId, units, kind, month });
    return id;
  }
  commit(id) {
    const r = this.reservations.get(id);
    if (!r) return false;
    this.reservations.delete(id);
    // Counts in the month it was RESERVED in, even if commit lands after
    // midnight on the 1st.
    const key = this.#key(r.userId, r.month, r.kind);
    this.committed.set(key, (this.committed.get(key) || 0) + r.units);
    return true;
  }
  release(id) { return this.reservations.delete(id); }
}

// ---- SSRF-safe fetch ------------------------------------------------------------
// Only http/https; hostname resolved and EVERY answer checked against
// private/loopback/link-local/reserved ranges (v4 + v6, incl. ::ffff: mapped);
// redirects followed manually (max 5) with re-validation of each hop; body
// capped while reading; overall timeout via AbortController.
// Note: DNS is re-resolved by fetch itself, so a TOCTOU/rebinding window
// remains with plain fetch — acceptable for article text, documented here.
export function isBlockedIp(ip) {
  const s = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (isPrivateHost(s)) return true;
  if (s.includes(':')) {
    const h = ipv6Hextets(s);
    if (!h) return true; // unparseable IPv6 literal -> block
    if (h.slice(0, 7).every((v) => v === 0)) return true;  // :: and ::1
    if ((h[0] & 0xffc0) === 0xfe80) return true;           // fe80::/10 link-local
    if ((h[0] & 0xfe00) === 0xfc00) return true;           // fc00::/7 unique-local
    if ((h[0] & 0xff00) === 0xff00) return true;           // ff00::/8 multicast
    // NAT64 64:ff9b::/96, Teredo 2001::/32, 6to4 2002::/16 embed an IPv4
    // (e.g. 64:ff9b::a9fe:a9fe = 169.254.169.254 metadata,
    // 2002:7f00:1:: = 127.0.0.1). Block the translation prefixes outright.
    if (embeddedIpv4(s) !== null) return true;
    if (h.slice(0, 5).every((v) => v === 0) && h[5] === 0xffff) {
      // ::ffff:a.b.c.d (incl. hex form ::ffff:7f00:1)
      return isBlockedIp(`${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`);
    }
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true;   // documentation
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // 100::/64 discard-only
    return false;
  }
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return true; // not an IP literal we understand -> block
  const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if ([a, b, c, Number(m[4])].some((x) => x > 255)) return true;
  return a === 0 || a === 10 || a === 127
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)          // link-local / cloud metadata
    || (a === 100 && b >= 64 && b <= 127) // CGNAT
    || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)
    || a >= 224;                          // multicast + reserved
}

async function assertPublicHost(hostname, lookupFn, deadline = Infinity) {
  const host = String(hostname).replace(/^\[|\]$/g, '');
  if (isPrivateHost(host)) throw coded('ssrf_blocked', `Refusing to fetch private/local address: ${host}`);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
    if (isBlockedIp(host)) throw coded('ssrf_blocked', `Refusing to fetch blocked IP: ${host}`);
    return;
  }
  let answers;
  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw coded('fetch_timeout', 'Fetching timed out (DNS deadline).');
    let dnsTimer;
    try {
      answers = await Promise.race([
        lookupFn(host, { all: true }),
        new Promise((_, reject) => {
          dnsTimer = setTimeout(
            () => reject(coded('fetch_timeout', 'Fetching timed out (DNS deadline).')), remaining);
          dnsTimer.unref?.();
        }),
      ]);
    } finally { clearTimeout(dnsTimer); }
  } catch (e) {
    if (e.code === 'fetch_timeout') throw e;
    throw coded('dns_failed', `Could not resolve ${host}: ${e.message}`);
  }
  const list = Array.isArray(answers) ? answers : [answers];
  if (!list.length) throw coded('dns_failed', `Could not resolve ${host}.`);
  for (const a of list) {
    const ip = typeof a === 'string' ? a : a.address;
    if (isBlockedIp(ip)) {
      throw coded('ssrf_blocked', `Refusing to fetch ${host}: it resolves to a private/reserved address.`);
    }
  }
}

export async function ssrfSafeFetch({
  fetchFn = fetch, lookupFn = dnsLookup, url,
  maxBytes = 2 * 1024 * 1024, timeoutMs = 15000, maxRedirects = 5,
} = {}) {
  let current = String(url || '');
  const deadline = Date.now() + timeoutMs; // TOTAL budget across all hops
  for (let hop = 0; hop <= maxRedirects; hop++) {
    let u;
    try { u = new URL(current); } catch { throw coded('invalid_url', 'That is not a valid URL.'); }
    if (!['http:', 'https:'].includes(u.protocol)) {
      throw coded('unsupported_scheme', 'Only http and https links are fetched.');
    }
    if (u.username || u.password) throw coded('credentials_in_url', 'Links with embedded credentials are refused.');
    // Re-classify every hop: a redirect into unsupported social is never
    // fetched (no scraping by redirect), nor is a social URL fetched direct.
    const classified = classifySource(current);
    if (classified.unsupportedSocial) {
      throw coded(hop === 0 ? 'unsupported_social' : 'unsupported_social_redirect',
        `Refusing to fetch ${classified.platform} link${hop ? ' reached by redirect' : ''}; it is a needs_input link card.`);
    }
    if (Date.now() >= deadline) throw coded('fetch_timeout', `Fetching timed out after ${timeoutMs}ms.`);
    await assertPublicHost(u.hostname, lookupFn, deadline);

    const remaining = deadline - Date.now();
    if (remaining <= 0) throw coded('fetch_timeout', `Fetching timed out after ${timeoutMs}ms.`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    let res;
    try {
      res = await fetchFn(u.toString(), {
        redirect: 'manual', signal: controller.signal,
        headers: { 'user-agent': 'one-brain/0.1 (+article extraction)', accept: 'text/html,text/plain' },
      });
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError') throw coded('fetch_timeout', `Fetching timed out after ${timeoutMs}ms.`);
      throw coded('fetch_failed', `Could not fetch the page: ${e.message}`);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      clearTimeout(timer);
      const loc = res.headers?.get?.('location');
      if (!loc) throw coded('fetch_failed', 'Redirect without a Location header.');
      if (hop === maxRedirects) throw coded('too_many_redirects', `More than ${maxRedirects} redirects.`);
      current = new URL(loc, u).toString(); // re-validated at top of loop
      continue;
    }
    const contentType = res.headers?.get?.('content-type') || '';
    let text = '';
    try {
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
            throw coded('response_too_large', `Page is larger than ${maxBytes} bytes; refusing to read more.`);
          }
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
      } else {
        text = await res.text();
        if (Buffer.byteLength(text) > maxBytes) {
          throw coded('response_too_large', `Page is larger than ${maxBytes} bytes.`);
        }
      }
    } catch (e) {
      if (e.code) throw e;
      if (e.name === 'AbortError') throw coded('fetch_timeout', `Fetching timed out after ${timeoutMs}ms.`);
      throw coded('fetch_failed', `Could not read the page: ${e.message}`);
    } finally {
      clearTimeout(timer);
    }
    return { status: res.status, contentType, text, url: u.toString() };
  }
  throw coded('too_many_redirects', `More than ${maxRedirects} redirects.`);
}

export function htmlToText(html = '') {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

// ---- Engine ---------------------------------------------------------------------
const TERMINAL = ['ready', 'needs_input', 'needs_review', 'failed'];

export class IngestionEngine {
  constructor({ store, providers, quota = new QuotaLedger(), fetchFn = fetch, lookupFn, paused = null, quotaLimit = Infinity, mediaMinutesLimit = Infinity, maxJobs = 500 } = {}) {
    this.store = store;               // {save(item)|upsert(item)}
    this.providers = providers;       // createProviders() shape, or a bare provider
    this.quota = quota;
    this.fetchFn = fetchFn;
    this.lookupFn = lookupFn;
    this.pausedFn = typeof paused === 'function' ? paused
      : paused && typeof paused.isPaused === 'function' ? () => paused.isPaused()
      : () => !!paused;
    this.quotaLimit = quotaLimit;
    this.mediaMinutesLimit = mediaMinutesLimit;
    this.maxJobs = Math.max(1, Number(maxJobs) || 500);
    this.jobs = new Map();
    this.byKey = new Map();
  }

  #extract() { return this.providers?.extract || this.providers; }
  #transcribe() { return this.providers?.transcribe || this.providers; }

  #save(item, job = null) {
    // Per-submit store = the submitting tenant's scoped store (isolation).
    const store = job?._store || this.store;
    if (!store) return item;
    if (typeof store.save === 'function') return store.save(item);
    if (typeof store.upsert === 'function') return store.upsert(item);
    if (typeof store.upsertItem === 'function') return store.upsertItem(item.vaultId, item);
    return item;
  }

  getJob(id) { return this.jobs.get(id) || null; }

  // Per-submit limits (H6a) override the constructor defaults: the API
  // handler and the Worker queue stamp the caller's plan limits on every
  // submit, so a shared engine (constructor Infinity) still enforces them.
  // null/undefined = not stamped -> constructor default. 0 is honoured.
  #limits(input = {}) {
    const pick = (v, fallback) => (v === undefined || v === null || Number.isNaN(Number(v)) ? fallback : Number(v));
    let mediaMinutes = pick(input.mediaMinutes, 0);
    if (!mediaMinutes && input.file) {
      const sec = Number(input.file.durationSec ?? input.file.duration_sec);
      if (Number.isFinite(sec) && sec > 0) mediaMinutes = Math.ceil(sec / 60);
    }
    return {
      quotaLimit: pick(input.quotaLimit, this.quotaLimit),
      mediaMinutes: Math.max(0, mediaMinutes),
      mediaMinutesLimit: pick(input.mediaMinutesLimit ?? input.mediaLimit, this.mediaMinutesLimit),
    };
  }

  async submit({ userId, vaultId, store = null, url, note = '', project = null, file = null, quotaLimit, mediaMinutes, mediaMinutesLimit, mediaLimit } = {}) {
    if (this.pausedFn()) throw coded('ingestion_paused', 'Ingestion is paused by the operator. Existing data is unaffected.');
    if (!userId) throw coded('user_required', 'Ingestion needs a userId.');
    // Idempotency key hashes the actual CONTENT (note text, file bytes via
    // base64/text), so two different notes/files never collide while an
    // identical resubmit still dedupes.
    const hash = createHash('sha256');
    hash.update(JSON.stringify({
      vaultId: vaultId ?? null,
      url: url ? normaliseUrl(url) : null,
      project: project ? slugify(project) : null,
      note: note || '',
      file: file ? { name: file.name || 'upload', mimeType: file.mimeType || '' } : null,
    }));
    if (file) {
      hash.update('\0file-bytes\0');
      hash.update(file.base64 ?? '');
      hash.update('\0file-text\0');
      hash.update(file.text ?? '');
    }
    const key = `${userId}:${hash.digest('hex')}`;
    const existing = this.byKey.get(key);
    if (existing && existing.status !== 'failed') return publicJob(existing); // idempotent

    const job = {
      id: 'job_' + randomBytes(8).toString('hex'),
      userId, vaultId: vaultId ?? null, url: url ? redactUrl(url) : null,
      status: 'queued', history: [{ status: 'queued', at: new Date().toISOString() }],
      itemId: null, error: null,
      createdAt: new Date().toISOString(),
      _input: { url, note, project, file },
      _store: store, // tenant-scoped store; dropped from publicJob
      // Stamped plan limits survive terminal input-drop so retry enforces
      // the same quota (numbers only, no raw content).
      _quota: this.#limits({ quotaLimit, mediaMinutes, mediaMinutesLimit, mediaLimit, file }),
      // Non-sensitive retry descriptor (redacted URL only). Raw note/file
      // input is dropped at terminal status; retrying those needs the
      // caller to resubmit the input to retry(id, input).
      _retry: url ? { url: redactUrl(url), project } : null,
    };
    this.jobs.set(job.id, job);
    this.byKey.set(key, job);
    await this.#run(job);
    this.#evictJobs();
    return publicJob(job);
  }

  async retry(id, input = null) {
    const job = this.jobs.get(id);
    if (!job) throw coded('job_not_found', `No such job: ${id}`);
    // failed AND needs_review are retryable; other terminal states are not.
    if (!['failed', 'needs_review'].includes(job.status)) return publicJob(job);
    if (this.pausedFn()) throw coded('ingestion_paused', 'Ingestion is paused by the operator.');
    const nextInput = input || job._input || job._retry;
    if (!nextInput) {
      throw coded('job_input_expired',
        'Raw input was dropped when the job finished; resubmit the note/file to retry(id, input).');
    }
    job._input = nextInput;
    if (input && (input.quotaLimit !== undefined || input.mediaMinutes !== undefined
      || input.mediaMinutesLimit !== undefined || input.mediaLimit !== undefined)) {
      job._quota = this.#limits({ ...job._quota, ...input, file: nextInput.file });
    }
    job.error = null;
    this.#transition(job, 'queued');
    await this.#run(job);
    this.#evictJobs();
    return publicJob(job);
  }

  #evictJobs() {
    // Cap retained jobs: evict oldest TERMINAL jobs beyond maxJobs.
    while (this.jobs.size > this.maxJobs) {
      let evicted = false;
      for (const job of this.jobs.values()) {
        if (TERMINAL.includes(job.status)) {
          this.jobs.delete(job.id);
          for (const [k, v] of this.byKey) if (v === job) this.byKey.delete(k);
          evicted = true;
          break;
        }
      }
      if (!evicted) break; // all in flight: never evict live work
    }
  }

  #transition(job, status) {
    job.status = status;
    job.history.push({ status, at: new Date().toISOString() });
    if (TERMINAL.includes(status)) delete job._input; // drop raw note/file bytes
  }

  // Reserve 1 item unit + any media minutes against the per-submit stamped
  // limits (H6a). Throws coded quota_exceeded; #run turns that into a failed
  // job with error.code quota_exceeded (the handler maps its pre-check and
  // any thrown quota_exceeded to 429; the Worker consumer fails the job).
  #reserveQuota(job) {
    const limits = job._quota || this.#limits({});
    const ids = [this.quota.reserve(job.userId, 1, limits.quotaLimit, { kind: 'item' })];
    try {
      if (limits.mediaMinutes > 0) {
        ids.push(this.quota.reserve(job.userId, limits.mediaMinutes,
          limits.mediaMinutesLimit, { kind: 'mediaMinutes' }));
      }
    } catch (e) {
      for (const id of ids) this.quota.release(id);
      throw e;
    }
    return ids;
  }

  async #run(job) {
    const { url, note = '', project = null, file = null } = job._input || {};
    let reservations = [];
    try {
      this.#transition(job, 'resolving');
      let extraction = null, platform = null, sourceUrl = url ? redactUrl(url) : null;

      if (file) {
        reservations = this.#reserveQuota(job);
        const mime = file.mimeType || '';
        if (/^(audio|video)\//.test(mime)) {
          this.#transition(job, 'extracting');
          const t = await this.#transcribe().transcribe({
            audioBase64: file.base64, filename: file.name, mimeType: mime,
          });
          this.#transition(job, 'summarising');
          extraction = await this.#extract().extractFromText({ text: t.text, title: file.name });
          // t.text (raw transcript) is dropped here — never persisted.
        } else if (/^(image\/|application\/pdf)/.test(mime)) {
          this.#transition(job, 'extracting');
          extraction = await this.#extract().extractFromFile({ mimeType: mime, base64: file.base64 });
        } else if (/^text\//.test(mime) || file.text) {
          this.#transition(job, 'summarising');
          const text = file.text || Buffer.from(file.base64 || '', 'base64').toString('utf8');
          extraction = await this.#extract().extractFromText({ text, title: file.name });
        } else {
          throw coded('unsupported_file', `Unsupported file type: ${mime || 'unknown'}.`);
        }
        platform = 'upload';
      } else if (url) {
        const c = classifySource(url);
        if (!c.ok) throw coded(c.code || 'invalid_url', c.message || 'Invalid URL.');
        platform = c.platform;
        if (c.needsInput) {
          // Link card only. The URL is NEVER fetched.
          const item = this.#save({
            kind: 'link-card', status: 'needs_input',
            title: redactSecrets(note || `${platform} link`).text.slice(0, 200),
            source_url: redactUrl(c.url), platform,
            projects: project ? [slugify(project)] : [],
            topics: [platform],
            body: redactSecrets([c.note, note].filter(Boolean).join('\n\n')).text,
            vaultId: job.vaultId,
          }, job);
          job.itemId = item?.id ?? null;
          this.#transition(job, 'needs_input');
          return;
        }
        reservations = this.#reserveQuota(job);
        if (c.kind === 'youtube') {
          this.#transition(job, 'extracting');
          extraction = await this.#extract().extractFromYouTube({ url: c.url });
        } else {
          this.#transition(job, 'extracting');
          const page = await ssrfSafeFetch({
            fetchFn: this.fetchFn, lookupFn: this.lookupFn, url: c.url,
          });
          if (page.status >= 400) throw coded('fetch_failed', `Page returned HTTP ${page.status}.`);
          const mediaType = String(page.contentType || '').split(';')[0].trim().toLowerCase();
          if (!['text/html', 'text/plain'].includes(mediaType)) {
            throw coded('unsupported_content_type',
              `Article fetch returned ${mediaType || 'no content-type'}; only text/html or text/plain are extracted. Add the file or a note instead.`);
          }
          const text = /html/i.test(page.contentType) || /^\s*</.test(page.text)
            ? htmlToText(page.text) : page.text;
          this.#transition(job, 'summarising');
          extraction = await this.#extract().extractFromText({ text, title: note || '' });
        }
      } else if (note) {
        reservations = this.#reserveQuota(job);
        this.#transition(job, 'summarising');
        extraction = await this.#extract().extractFromText({ text: note });
        platform = 'note';
      } else {
        throw coded('nothing_to_ingest', 'Give a url, a file, or a note.');
      }

      const v = validateExtraction(extraction);
      if (!v.ok) throw coded('needs_review', `Extraction failed validation: ${v.errors.join('; ')}`);
      const ex = v.value;
      const body = redactSecrets([
        ex.summary, '',
        ex.takeaways.length ? '## Takeaways\n' + ex.takeaways.map((t) => `- ${t}`).join('\n') : '',
        ex.claims.length
          ? '## Claims (unverified)\n' + ex.claims.map((cl) => `- ${cl.text}${cl.speaker_claim ? ' _(speaker claim)_' : ''}`).join('\n')
          : '',
        note && url ? `## Your note\n${note}` : '',
        extraction.provider ? `\n_Extracted by ${extraction.provider}${extraction.labelled ? ` — ${extraction.labelled}` : ''}; confidence: ${ex.confidence}._` : '',
      ].filter(Boolean).join('\n')).text;
      const item = this.#save({
        kind: 'knowledge', status: 'ready',
        title: redactSecrets(ex.title).text,
        source_url: sourceUrl, platform,
        projects: [...new Set([project, ...ex.suggested_projects].filter(Boolean).map(slugify))],
        topics: ex.topics.map((t) => redactSecrets(t).text),
        claims_verified: false,
        body, vaultId: job.vaultId,
      }, job);
      job.itemId = item?.id ?? null;
      for (const id of reservations) this.quota.commit(id);
      this.#transition(job, 'ready');
    } catch (e) {
      for (const id of reservations) this.quota.release(id);
      job.error = { code: e.code || 'ingestion_failed', message: String(e.message || e) };
      this.#transition(job, e.code === 'needs_review' ? 'needs_review' : 'failed');
    }
  }
}

function normaliseUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^utm_|^(fbclid|gclid)$/i.test(k)) u.searchParams.delete(k);
    }
    u.hostname = u.hostname.toLowerCase();
    return u.toString();
  } catch { return String(raw || ''); }
}

function publicJob(job) {
  const { _input, _retry, _quota, _store, ...rest } = job;
  return rest;
}
export { TERMINAL as INGESTION_TERMINAL_STATUSES };
