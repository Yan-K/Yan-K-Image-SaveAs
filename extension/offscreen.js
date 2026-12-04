// Runs in an offscreen document: fetches image bytes with the extension's host access,
// decodes, re-encodes (JPG / PNG / WebP / PDF) and builds ZIP files.

const MAX_SIDE = 16384;

// in Firefox this runs inside the background page, which can't message itself
const toBackground = msg => globalThis.YKBackground ? globalThis.YKBackground(msg) : chrome.runtime.sendMessage(msg);
const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

// ---------- fetching ----------

function sniffExt(bytes, mime) {
  const b = bytes;
  const s = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpg';
  if (b[0] === 0x89 && s(1, 3) === 'PNG') return 'png';
  if (s(0, 4) === 'GIF8') return 'gif';
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'WEBP') return 'webp';
  if (s(4, 4) === 'ftyp') return /avi[fs]/.test(s(8, 4)) ? 'avif' : (/hei|mif1/.test(s(8, 4)) ? 'heic' : 'mp4');
  if (s(0, 2) === 'BM') return 'bmp';
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return 'ico';
  if (s(0, 4) === '\x1aE\xdf\xa3') return 'webm';
  const head = s(0, Math.min(b.length, 256)).trimStart();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'svg';
  const sub = (mime || '').split(';')[0].split('/')[1];
  return { jpeg: 'jpg', 'svg+xml': 'svg', 'x-icon': 'ico' }[sub] || sub || 'bin';
}

async function getBytes(item, jobId) {
  const urls = [item.url, ...(item.fallbacks || [])];
  if (item.url.startsWith('data:')) {
    const blob = await (await fetch(item.url)).blob();
    return blob;
  }
  for (const u of urls) {
    try {
      const res = await fetch(u, { credentials: 'include' });
      if (!res.ok) continue;
      const blob = await res.blob();
      if (blob.size && !/^text\/html/.test(blob.type)) return blob;
    } catch { /* next */ }
  }
  // last resort: the page fetches it with its own cookies
  for (const u of urls) {
    const res = await toBackground({ type: 'pageFetch', jobId, url: u }).catch(() => null);
    if (res && res.dataUrl) return await (await fetch(res.dataUrl)).blob();
  }
  throw new Error('fetch failed');
}

// ---------- decode / encode ----------

// img.decode() never settles in an offscreen document (nothing is ever rendered),
// so decode with createImageBitmap; SVG needs an <img> load first.
async function decode(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    return { img: bmp, w: bmp.width, h: bmp.height };
  } catch { /* SVG and other formats createImageBitmap can't read from a blob */ }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode failed'));
      setTimeout(() => reject(new Error('decode timeout')), 15000);
      el.src = url;
    });
    const w = img.naturalWidth || 1024, h = img.naturalHeight || 1024;
    const bmp = await createImageBitmap(img, { resizeWidth: w, resizeHeight: h });
    return { img: bmp, w, h };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function render(src, w, h, opaque) {
  const k = Math.min(1, MAX_SIDE / Math.max(w, h)); // keep the aspect ratio when capping
  const out = new OffscreenCanvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
  const ctx = out.getContext('2d');
  if (opaque) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, out.width, out.height); }
  ctx.drawImage(src, 0, 0, out.width, out.height);
  return out;
}

const enc = new TextEncoder();

function buildPdf(jpegBytes, pxW, pxH) {
  const W = +(pxW * 0.75).toFixed(2), H = +(pxH * 0.75).toFixed(2); // 96 dpi → points
  const parts = [];
  const offsets = [];
  let len = 0;
  const push = p => { const b = typeof p === 'string' ? enc.encode(p) : p; parts.push(b); len += b.length; };
  const obj = (n, body) => { offsets[n] = len; push(`${n} 0 obj\n`); body(); push('\nendobj\n'); };
  const content = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;

  push('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  obj(1, () => push('<< /Type /Catalog /Pages 2 0 R >>'));
  obj(2, () => push('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'));
  obj(3, () => push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`));
  obj(4, () => {
    push(`<< /Type /XObject /Subtype /Image /Width ${pxW} /Height ${pxH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`);
    push(jpegBytes);
    push('\nendstream');
  });
  obj(5, () => push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`));
  const xref = len;
  let table = 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) table += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  push(table + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}

// format: original | jpg | png | webp | pdf
async function transform(blob, format) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const srcExt = sniffExt(bytes, blob.type);
  if (format === 'original') return { blob, ext: srcExt };

  const { img, w, h } = await decode(blob);
  const outExt = format;
  const canvas = render(img, w, h, outExt === 'jpg' || outExt === 'pdf');
  img.close(); // free the decoded pixels now, not at GC (matters for big ZIPs)

  if (outExt === 'pdf') {
    const jpg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
    return { blob: buildPdf(new Uint8Array(await jpg.arrayBuffer()), canvas.width, canvas.height), ext: 'pdf' };
  }
  const out = await canvas.convertToBlob({ type: MIME[outExt], quality: 0.92 });
  return { blob: out, ext: outExt };
}

function nameWith(base, ext) {
  return `${(base || 'image').replace(/\.[a-z0-9]{2,5}$/i, '')}.${ext}`;
}

// ---------- ZIP (store only: images are already compressed) ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}

function buildZip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  const { time, date } = dosTime(new Date());
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.bytes);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, 0, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, f.bytes.length, true);
    local.setUint32(22, f.bytes.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    parts.push(local.buffer, name, f.bytes);

    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(10, 0, true);
    c.setUint16(12, time, true);
    c.setUint16(14, date, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, f.bytes.length, true);
    c.setUint32(24, f.bytes.length, true);
    c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    central.push(c.buffer, name);
    offset += 30 + name.length + f.bytes.length;
  }
  const cdSize = central.reduce((n, p) => n + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

function uniqueName(name, used) {
  let n = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') || 'image';
  if (!used.has(n.toLowerCase())) { used.add(n.toLowerCase()); return n; }
  const dot = n.lastIndexOf('.');
  const stem = dot > 0 ? n.slice(0, dot) : n;
  const ext = dot > 0 ? n.slice(dot) : '';
  for (let i = 2; ; i++) {
    const c = `${stem} (${i})${ext}`;
    if (!used.has(c.toLowerCase())) { used.add(c.toLowerCase()); return c; }
  }
}

// ---------- ops ----------

async function opConvert({ jobId, item, format }) {
  const src = await getBytes(item, jobId);
  const { blob, ext } = await transform(src, format);
  return { blobUrl: URL.createObjectURL(blob), filename: nameWith(item.filename, ext) };
}

async function opZip({ jobId, items, format, zipName }) {
  const files = [];
  const used = new Set();
  let done = 0, failed = 0;
  const queue = items.map((it, i) => ({ it, i }));
  const results = new Array(items.length);

  async function worker() {
    while (queue.length) {
      const { it, i } = queue.shift();
      try {
        const src = await getBytes(it, jobId);
        const { blob, ext } = await transform(src, format);
        results[i] = { name: nameWith(it.filename, ext), bytes: new Uint8Array(await blob.arrayBuffer()) };
      } catch {
        failed++;
      }
      done++;
      toBackground({ type: 'zipProgress', jobId, done, total: items.length }).catch(() => {});
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
  for (const r of results) if (r) files.push({ name: uniqueName(r.name, used), bytes: r.bytes });
  if (!files.length) throw new Error('nothing downloaded');
  return { blobUrl: URL.createObjectURL(buildZip(files)), filename: zipName, failed };
}

function runJob(msg) {
  if (msg.op === 'revoke') { URL.revokeObjectURL(msg.url); return Promise.resolve(); }
  const op = msg.op === 'zip' ? opZip : opConvert;
  return op(msg).catch(err => ({ error: String(err && err.message || err) }));
}

// Chrome / Edge: an offscreen document the service worker talks to by message.
// Firefox: no offscreen documents, but its background is a page that can do this itself,
// so this file is loaded there too and the background calls runJob directly.
globalThis.YKOffscreen = runJob;
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return;
  runJob(msg).then(sendResponse);
  return msg.op !== 'revoke';
});
