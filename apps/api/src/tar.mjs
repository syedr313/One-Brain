// Minimal ustar writer (no dependencies) for vault export.
// buildTar([{name, content}]) -> Buffer. Names >100 chars use the ustar
// prefix field when they split cleanly at a '/', otherwise they are truncated
// at a path boundary (vault paths are short in practice).
function octal(value, length) {
  const s = Math.floor(value).toString(8);
  return s.padStart(length - 1, '0') + '\0';
}
function header(name, size, mtime) {
  const buf = Buffer.alloc(512, 0);
  let prefix = '';
  let field = name;
  if (Buffer.byteLength(name) > 100) {
    const idx = name.lastIndexOf('/', 155);
    if (idx > 0 && Buffer.byteLength(name.slice(idx + 1)) <= 100) {
      prefix = name.slice(0, idx);
      field = name.slice(idx + 1);
    } else {
      field = name.slice(0, 100);
    }
  }
  buf.write(field, 0, 100, 'utf8');
  buf.write(octal(0o644, 8), 100, 8, 'ascii');       // mode
  buf.write(octal(0, 8), 108, 8, 'ascii');           // uid
  buf.write(octal(0, 8), 116, 8, 'ascii');           // gid
  buf.write(octal(size, 12), 124, 12, 'ascii');      // size
  buf.write(octal(mtime, 12), 136, 12, 'ascii');     // mtime
  buf.write('        ', 148, 8, 'ascii');            // checksum placeholder (spaces)
  buf.write('0', 156, 1, 'ascii');                   // typeflag: regular file
  buf.write('ustar\0', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  if (prefix) buf.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of buf) sum += b;
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return buf;
}
// L1: entry names can never escape the extraction directory: absolute
// paths, drive letters, backslashes and `.`/`..` segments are stripped,
// and duplicate names are de-duplicated with a numeric suffix.
export function sanitizeTarName(name, seen = new Set()) {
  const segments = String(name ?? '')
    .replace(/\\/g, '/')
    .replace(/^[a-zA-Z]:/, '')
    .split('/')
    .filter(seg => seg && seg !== '.' && seg !== '..');
  let clean = segments.join('/') || 'unnamed';
  if (seen.has(clean)) {
    const dot = clean.lastIndexOf('.');
    const stem = dot > clean.lastIndexOf('/') ? clean.slice(0, dot) : clean;
    const ext = dot > clean.lastIndexOf('/') ? clean.slice(dot) : '';
    let n = 2;
    while (seen.has(`${stem}-${n}${ext}`)) n++;
    clean = `${stem}-${n}${ext}`;
  }
  seen.add(clean);
  return clean;
}
export function buildTar(files, { mtime = Math.floor(Date.now() / 1000) } = {}) {
  const parts = [];
  const seen = new Set();
  for (const f of files) {
    const content = Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content ?? ''), 'utf8');
    const name = sanitizeTarName(f.name, seen);
    parts.push(header(name, content.length, mtime));
    parts.push(content);
    const pad = (512 - (content.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(1024, 0)); // two zero blocks = end of archive
  return Buffer.concat(parts);
}
