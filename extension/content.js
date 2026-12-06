(() => {
  // Without the extension APIs (a copy left over from a reloaded or removed extension,
  // or a frame the browser gives a restricted context) there is nothing this script can do.
  let alive = false;
  try { alive = !!(chrome.runtime && chrome.runtime.id && chrome.storage && chrome.storage.sync); } catch {}
  if (!alive) return;

  // A reloaded extension re-injects this script; make any older copy stand down. A copy from
  // this same extension shares our isolated world; an orphaned one (extension reloaded) only
  // hears the DOM event, which it obeys only once its own extension context is gone.
  const DISPOSE = '__yank_image_saveas_dispose__';
  if (typeof globalThis.__yankDispose === 'function') globalThis.__yankDispose();
  document.dispatchEvent(new CustomEvent(DISPOSE));

  const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|bmp|svg|ico|tiff?|jfif|heic|apng)$/i;
  const VIDEO_EXT = /\.(mp4|webm|mov|m4v|ogv)$/i;
  const FOLLOW_UPS = ['pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'dblclick', 'dragstart', 'contextmenu'];

  let settings = { ...YK.DEFAULTS };
  let armedUntil = 0;
  let lastEl = null;
  let lastContext = null; // { x, y, hit }
  let progress = null;    // ZIP progress callback while the picker is saving

  chrome.storage.sync.get(YK.DEFAULTS).then(s => { settings = s; YK.useLang(s.lang); }).catch(() => {});
  const onStorage = (changes, area) => {
    if (area !== 'sync') return;
    for (const k of Object.keys(changes)) settings[k] = changes[k].newValue;
    if (changes.lang) YK.useLang(changes.lang.newValue);
  };
  chrome.storage.onChanged.addListener(onStorage);

  // =====================================================================
  // Finding images
  // =====================================================================

  function stackAt(x, y, root = document, seen = new Set()) {
    const out = [];
    let list;
    try { list = root.elementsFromPoint(x, y); } catch { return out; }
    for (const el of list) {
      if (seen.has(el) || el === ui.host) continue;
      if (el.shadowRoot && el.shadowRoot.mode === 'open') {
        seen.add(el);
        out.push(...stackAt(x, y, el.shadowRoot, seen));
        seen.delete(el);
      }
      if (!seen.has(el)) { seen.add(el); out.push(el); }
    }
    return out;
  }

  function abs(u) {
    try { return new URL(u, document.baseURI).href; } catch { return null; }
  }

  // srcset parser that tolerates commas inside URLs (Cloudinary, imgix, ...)
  function parseSrcset(s) {
    const out = [];
    if (!s) return out;
    let i = 0;
    while (i < s.length) {
      while (i < s.length && /[\s,]/.test(s[i])) i++;
      if (i >= s.length) break;
      let start = i;
      while (i < s.length && !/\s/.test(s[i])) i++;
      let url = s.slice(start, i);
      let desc = '';
      if (url.endsWith(',')) {
        url = url.replace(/,+$/, '');
      } else {
        start = i;
        let depth = 0;
        while (i < s.length) {
          const c = s[i];
          if (c === '(') depth++;
          else if (c === ')') depth--;
          else if (c === ',' && depth <= 0) break;
          i++;
        }
        desc = s.slice(start, i).trim();
      }
      let w = 0, x = 0;
      const m = desc.match(/^(\d+(?:\.\d+)?)([wx])$/i);
      if (m) (m[2].toLowerCase() === 'w' ? (w = +m[1]) : (x = +m[1]));
      if (url) out.push({ url, w, x: x || (w ? 0 : 1) });
    }
    return out;
  }

  const isPlaceholder = src => !src || (src.startsWith('data:') && src.length < 400) || /^about:/.test(src);

  function bestFromImg(img) {
    const cands = parseSrcset(img.getAttribute('srcset'));
    const pic = img.parentElement && img.parentElement.tagName === 'PICTURE' ? img.parentElement : null;
    if (pic) for (const s of pic.querySelectorAll('source')) cands.push(...parseSrcset(s.getAttribute('srcset')));
    // currentSrc can be a placeholder (browser lazy-load interventions, lazy-load libraries)
    let base = [img.currentSrc, img.src, img.getAttribute('src')].find(u => u && !isPlaceholder(u)) || '';
    if (isPlaceholder(base)) {
      for (const a of ['data-src', 'data-original', 'data-lazy-src', 'data-full', 'data-large', 'data-hi-res-src', 'data-url']) {
        const v = img.getAttribute(a);
        if (v && !isPlaceholder(v)) { base = v; break; }
      }
      cands.push(...parseSrcset(img.getAttribute('data-srcset')));
    }
    let best = null;
    for (const c of cands) if (!best || c.w > best.w || (c.w === best.w && c.x > best.x)) best = c;
    if (best && (best.w > 0 || best.x > 1)) return abs(best.url);
    return isPlaceholder(base) ? null : abs(base);
  }

  function cssUrl(value) {
    if (!value || value === 'none') return null;
    const m = value.match(/url\(\s*(['"]?)(.*?)\1\s*\)/);
    return m && m[2] ? abs(m[2]) : null;
  }

  // -> { url, el, w?, h? } where w/h are the natural size when known
  function sourceOf(el, minRendered = 4) {
    const tag = el.tagName;
    const r = el.getBoundingClientRect();
    if (minRendered && (r.width < minRendered || r.height < minRendered)) return null;

    if (tag === 'IMG') {
      const u = bestFromImg(el);
      if (u) return { url: u, el, w: el.naturalWidth, h: el.naturalHeight };
    }
    if (tag === 'PICTURE') {
      const img = el.querySelector('img');
      const u = img && bestFromImg(img);
      if (u) return { url: u, el, w: img.naturalWidth, h: img.naturalHeight };
    }
    if (tag === 'VIDEO') {
      const src = el.currentSrc || el.src;
      if (src && /^https?:/.test(src)) return { url: abs(src), el, video: true };
      if (el.poster) return { url: abs(el.poster), el };
    }
    if (tag === 'CANVAS') {
      try { return { url: el.toDataURL('image/png'), el, w: el.width, h: el.height }; } catch { /* tainted */ }
    }
    if (tag === 'INPUT' && el.type === 'image' && el.src) return { url: abs(el.src), el };
    if (tag === 'image' || tag === 'IMAGE') {
      const h = el.href && el.href.baseVal;
      if (h) return { url: abs(h), el };
    }
    if (tag === 'HTML' || tag === 'BODY') return null;

    const cs = getComputedStyle(el);
    const bg = cssUrl(cs.backgroundImage) || cssUrl(cs.content);
    if (bg) return { url: bg, el };
    for (const p of ['::before', '::after']) {
      const pbg = cssUrl(getComputedStyle(el, p).backgroundImage);
      if (pbg) return { url: pbg, el };
    }
    return null;
  }

  function findAt(x, y) {
    for (const el of stackAt(x, y)) {
      const hit = sourceOf(el);
      if (hit) return hit;
    }
    return null;
  }

  // Every image on the page, for the ZIP picker.
  function collectAll() {
    const found = new Map();
    const walk = root => {
      for (const el of root.querySelectorAll('*')) {
        if (el === ui.host) continue;
        if (el.shadowRoot && el.shadowRoot.mode === 'open') walk(el.shadowRoot);
        if (el.tagName === 'SOURCE' || (el.tagName === 'IMG' && el.parentElement && el.parentElement.tagName === 'PICTURE')) continue;
        let hit;
        try { hit = sourceOf(el, 0); } catch { hit = null; }
        if (!hit || hit.video || found.has(hit.url)) continue;
        const r = el.getBoundingClientRect();
        const w = hit.w || 0, h = hit.h || 0;
        const known = w && h;
        if (known ? Math.max(w, h) < 48 || Math.min(w, h) < 16
                  : (r.width && r.height && (Math.max(r.width, r.height) < 48 || Math.min(r.width, r.height) < 16))) continue;
        if (/\.svg(\?|#|$)/i.test(hit.url) && Math.max(r.width, r.height) < 64) continue; // icon sprites
        found.set(hit.url, hit);
      }
    };
    walk(document);
    return [...found.values()];
  }

  // =====================================================================
  // Original-size rules for social media
  // =====================================================================

  const TW_SIZE = /_(normal|bigger|mini|reasonably_small|x96|200x200|400x400)(?=\.\w+$)/;

  // -> { url, filename?, fallbacks? }
  function upgrade(url) {
    let u;
    try { u = new URL(url); } catch { return { url }; }
    const host = u.hostname;

    // Twitter / X
    if (host === 'pbs.twimg.com') {
      const m = u.pathname.match(/^\/media\/([^.:/]+)(?:\.(\w+))?/);
      if (m) {
        const fmt = (u.searchParams.get('format') || m[2] || 'jpg').toLowerCase();
        return {
          url: `https://pbs.twimg.com/media/${m[1]}?format=${fmt}&name=orig`,
          filename: `${m[1]}.${fmt}`,
          fallbacks: [`https://pbs.twimg.com/media/${m[1]}?format=${fmt}&name=4096x4096`, `https://pbs.twimg.com/media/${m[1]}?format=${fmt}&name=large`]
        };
      }
      if (u.pathname.startsWith('/profile_images/')) {
        u.pathname = u.pathname.replace(TW_SIZE, '');
        return { url: u.href };
      }
      if (/_thumb\//.test(u.pathname)) {
        const fmt = u.searchParams.get('format');
        const id = u.pathname.split('/').pop().replace(/\.\w+$/, '');
        if (fmt) u.searchParams.set('name', 'orig');
        return { url: u.href, filename: `${id}.${fmt || (u.pathname.match(/\.(\w+)$/) || [, 'jpg'])[1]}` };
      }
      if (u.pathname.startsWith('/profile_banners/')) {
        u.pathname = u.pathname.replace(/\/\d+x\d+$/, '/1500x500');
        return { url: u.href, filename: u.pathname.split('/').slice(-2).join('_') + '.jpg' };
      }
    }

    // Pinterest: /236x/ab/cd/ef/hash.jpg -> /originals/...
    if (host === 'i.pinimg.com') {
      const m = u.pathname.match(/^\/(\d+x\d*(?:_RS)?|originals)\/(.+)$/);
      if (m && m[1] !== 'originals') {
        return {
          url: `https://i.pinimg.com/originals/${m[2]}`,
          fallbacks: [`https://i.pinimg.com/736x/${m[2]}`]
        };
      }
    }

    // Reddit
    if (host === 'preview.redd.it') return { url: `https://i.redd.it${u.pathname}` };

    // Plurk: mx_<id>.jpg is a 200px thumbnail. The original is <id> with its own
    // extension, which the thumbnail doesn't tell, so prepare() checks which one exists.
    if (host === 'images.plurk.com') {
      const m = u.pathname.match(/^\/(?:mx_|tn_|tx_)([A-Za-z0-9]+)\.\w+$/);
      if (m) {
        const [first, ...rest] = ['jpg', 'png', 'gif'].map(e => `https://images.plurk.com/${m[1]}.${e}`);
        return { url: first, fallbacks: rest, probe: true };
      }
    }
    // Plurk avatars: <uid>-medium44.gif (45px) -> <uid>-big44.jpg
    if (host === 'avatars.plurk.com') {
      const m = u.pathname.match(/^\/(\d+)-(?:small|medium)(\d*)\.\w+$/);
      if (m) return { url: `https://avatars.plurk.com/${m[1]}-big${m[2]}.jpg` };
    }

    // Instagram / Facebook CDN URLs are signed and can't be rewritten;
    // the largest srcset candidate (picked above) is already the full-size file.

    // Bluesky
    if (host === 'cdn.bsky.app') {
      u.pathname = u.pathname.replace('/img/feed_thumbnail/', '/img/feed_fullsize/');
      const m = u.pathname.match(/\/([^/@]+)@(\w+)$/);
      return { url: u.href, filename: m ? `${m[1]}.${m[2]}` : undefined };
    }

    // Wikimedia thumbnails
    if (host === 'upload.wikimedia.org' && u.pathname.includes('/thumb/')) {
      u.pathname = u.pathname.replace('/thumb/', '/').replace(/\/[^/]+$/, '');
      return { url: u.href };
    }

    // Mastodon (any instance, remote cache included): .../media_attachments/files/<id>/small/<name>.
    // A video's preview has another extension than the original, so check the guess loads.
    if (/\/media_attachments\/files\/(?:\d+\/)+small\/[^/]+$/.test(u.pathname)) {
      u.pathname = u.pathname.replace(/\/small\/(?=[^/]+$)/, '/original/');
      return { url: u.href, probe: true };
    }

    // Misskey media proxy (any instance): /proxy/<name>.webp?url=<file>,
    // and misskey.io's proxy.misskeyusercontent.jp/image/<host%2Fpath>
    let inner = null;
    if (/^\/proxy\/[^/]+$/.test(u.pathname)) inner = u.searchParams.get('url');
    else if (/^proxy\.misskeyusercontent\.\w+$/.test(host) && u.pathname.startsWith('/image/')) {
      try { inner = 'https://' + decodeURIComponent(u.pathname.slice(7)); } catch { /* malformed */ }
    }
    if (inner && /^https?:\/\/[^/]+\/./.test(inner) && inner !== url) {
      const up = upgrade(inner);
      return { ...up, fallbacks: [...(up.fallbacks || []), inner].filter(f => f !== up.url) };
    }

    return { url };
  }

  const MIME_EXT = { jpeg: 'jpg', 'svg+xml': 'svg', 'x-icon': 'ico', 'vnd.microsoft.icon': 'ico' };
  const extFromMime = mime => { const sub = (mime || '').split('/')[1] || 'png'; return MIME_EXT[sub] || sub.split(';')[0]; };

  // the top page, for the {site} / {title} name tokens (the browser doesn't always expose the tab's URL)
  function pageInfo() {
    const ao = location.ancestorOrigins;
    let title = document.title;
    try { title = window.top.document.title; } catch {}
    return { url: ao && ao.length ? ao[ao.length - 1] : location.href, title };
  }

  function guessFilename(url) {
    if (url.startsWith('data:')) return `image-${Date.now()}.${extFromMime((url.match(/^data:([^;,]*)/) || [])[1] || '')}`;
    let u;
    try { u = new URL(url); } catch { return undefined; }
    let name = u.pathname.split('/').pop() || '';
    try { name = decodeURIComponent(name); } catch { /* keep raw */ }
    name = name.replace(/:(large|orig|small|medium|thumb)$/, '');
    if (IMAGE_EXT.test(name) || VIDEO_EXT.test(name)) return name;
    const fmt = u.searchParams.get('format') || u.searchParams.get('fm') || u.searchParams.get('ext');
    if (name && fmt && /^[a-z0-9]{2,5}$/i.test(fmt)) return `${name}.${fmt.toLowerCase()}`;
    return name || undefined;
  }

  async function fetchAsDataUrl(url) {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    return await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  // first URL in the list that loads as an image (checked in parallel), or null
  function firstLoadable(urls, timeout = 8000) {
    const tries = urls.map(u => new Promise(resolve => {
      const img = new Image();
      const done = ok => { img.onload = img.onerror = null; resolve(ok); };
      img.onload = () => done(img.naturalWidth > 0);
      img.onerror = () => done(false);
      setTimeout(() => done(false), timeout);
      img.src = u;
    }));
    return Promise.all(tries).then(ok => urls[ok.indexOf(true)] || null);
  }

  // An image wrapped in a link straight to an image file (Mastodon, blogs, forums):
  // the link is usually the full-size one.
  function linkedImage(el, url) {
    if (!el || !el.closest || el.tagName === 'VIDEO') return null;
    const a = el.closest('a[href]');
    if (!a) return null;
    const href = abs(a.getAttribute('href'));
    if (!href || href === url || !/^https?:/.test(href)) return null;
    let name;
    try { name = decodeURIComponent(new URL(href).pathname.split('/').pop()); } catch { return null; }
    // MediaWiki's /wiki/File:Foo.jpg is a page, not the file
    return IMAGE_EXT.test(name) && !name.includes(':') ? href : null;
  }

  // Misskey (and forks) show a thumbnail whose file name shares nothing with the original,
  // so ask the instance's public API which file of the note it belongs to.
  const mkNotes = new Map(); // note id -> Promise<files[]>
  function misskeyFiles(id) {
    if (!mkNotes.has(id)) {
      const ctl = new AbortController();
      setTimeout(() => ctl.abort(), 5000);
      mkNotes.set(id, fetch(`${location.origin}/api/notes/show`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ noteId: id }), signal: ctl.signal
      }).then(r => r.ok ? r.json() : null).then(n => {
        const out = [];
        for (const x of [n, n && n.renote, n && n.reply, n && n.renote && n.renote.renote]) if (x && x.files) out.push(...x.files);
        return out;
      }).catch(() => { mkNotes.delete(id); return []; }));
    }
    return mkNotes.get(id);
  }

  async function misskeyOriginal(el, url) {
    if (!el || !el.closest || !document.querySelector('meta[name="instance_url"], meta[name="application-name"][content="Misskey" i]')) return null;
    const art = el.closest('article');
    if (!art) return null;
    const ids = [];
    for (const a of art.querySelectorAll('a[href]')) {
      let u;
      try { u = new URL(a.href); } catch { continue; }
      const m = u.origin === location.origin && u.pathname.match(/^\/notes\/(\w+)$/);
      if (m && !ids.includes(m[1])) ids.push(m[1]);
    }
    const here = location.pathname.match(/^\/notes\/(\w+)$/);
    if (here && !ids.includes(here[1])) ids.push(here[1]);
    for (const id of ids.slice(0, 4)) {
      const f = (await misskeyFiles(id)).find(f => f.thumbnailUrl === url || f.url === url);
      if (f) return f.url && f.url !== url ? f.url : null;
    }
    return null;
  }

  // page URL -> what the extension should fetch; el is the element it came from, when known
  async function prepare(url, el) {
    if (url.startsWith('blob:')) {
      const data = await fetchAsDataUrl(url);
      return { url: data, fallbacks: [], filename: guessFilename(data) };
    }
    if (url.startsWith('data:')) return { url, fallbacks: [], filename: guessFilename(url) };
    const start = (await misskeyOriginal(el, url).catch(() => null)) || linkedImage(el, url) || url;
    const up = upgrade(start);
    const extra = start === url ? [] : [start, upgrade(url).url];
    if (up.probe) {
      // several possible originals: use the first one that actually loads.
      // A lone guess that doesn't load is dropped for what the page shows.
      const found = await firstLoadable([up.url, ...(up.fallbacks || [])]);
      if (found) up.url = found;
      else if (!(up.fallbacks || []).length) up.url = start;
    }
    const fallbacks = [...(up.fallbacks || []), ...extra, url].filter((u, i, a) => u !== up.url && a.indexOf(u) === i);
    return {
      url: up.url,
      fallbacks,
      filename: up.filename || guessFilename(up.url) || guessFilename(url),
      referrer: location.origin + '/'
    };
  }

  // =====================================================================
  // UI layer (shadow DOM, so page CSS can't touch it)
  // =====================================================================

  const CSS = `
:host { all: initial; }
.layer { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;
  font: 13px/1.4 system-ui, "Segoe UI", "Microsoft JhengHei UI", "PingFang TC", sans-serif;
  --bg: #fff; --fg: #18181b; --muted: #71717a; --line: #e4e4e7; --chip: #f1f1f3;
  --accent: #16a34a; --accent-fg: #fff; --ok: #22c55e; --busy: #3b82f6; --bad: #ef4444;
  --checker: repeating-conic-gradient(#8881 0 25%, transparent 0 50%) 0 0 / 16px 16px;
  color-scheme: light; }
@media (prefers-color-scheme: dark) {
  .layer { --bg: #1d1d21; --fg: #f4f4f5; --muted: #a1a1aa; --line: #35353c; --chip: #2a2a30; color-scheme: dark; }
}
.mark { position: fixed; box-sizing: border-box; border: 3px solid var(--ok); border-radius: 4px;
  background: color-mix(in srgb, var(--ok) 14%, transparent);
  transition: opacity .45s ease-out, border-color .15s, background-color .15s; }
.mark.busy { border-color: var(--busy); background: color-mix(in srgb, var(--busy) 10%, transparent);
  animation: pulse 1s ease-in-out infinite; }
.mark.bad { border-color: var(--bad); background: color-mix(in srgb, var(--bad) 14%, transparent); }
.mark.fade { opacity: 0; }
.dot { position: fixed; width: 26px; height: 26px; margin: -13px 0 0 -13px; box-sizing: border-box;
  border: 3px solid var(--bad); border-radius: 50%; transition: opacity .45s ease-out, transform .45s ease-out; }
.dot.fade { opacity: 0; transform: scale(1.6); }
@keyframes pulse { 50% { opacity: .45; } }
@keyframes pop { from { opacity: 0; transform: scale(.97); } }
@keyframes fadein { from { opacity: 0; } }

.backdrop { position: fixed; inset: 0; pointer-events: auto; background: rgba(0,0,0,.4);
  display: flex; align-items: center; justify-content: center; padding: 16px; animation: fadein .12s; }
.dlg { background: var(--bg); color: var(--fg); border: 1px solid var(--line); border-radius: 12px;
  box-shadow: 0 16px 48px rgba(0,0,0,.3); animation: pop .14s ease-out; box-sizing: border-box; }
button, input { font: inherit; color: inherit; }
button { cursor: pointer; }

.seg { display: flex; gap: 2px; padding: 2px; background: var(--chip); border-radius: 8px; }
.seg button { flex: 1; border: 0; background: transparent; padding: 5px 9px; border-radius: 6px; white-space: nowrap; }
.seg button:hover { background: color-mix(in srgb, var(--bg) 50%, transparent); }
.seg button.on { background: var(--bg); font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,.18); }
.btn { border: 1px solid var(--line); background: var(--bg); padding: 6px 16px; border-radius: 8px; }
.btn:hover { background: var(--chip); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); font-weight: 600;
  min-width: 88px; font-variant-numeric: tabular-nums; }
.btn.primary:hover { filter: brightness(1.08); }
.btn.primary:disabled { opacity: .5; cursor: default; filter: none; }
.btn.primary.bad { background: var(--bad); border-color: var(--bad); }
.icon { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; padding: 0;
  border: 0; border-radius: 8px; background: transparent; color: var(--muted); }
.icon:hover { background: var(--chip); color: var(--fg); }
.icon svg { width: 16px; height: 16px; }

.badge { position: absolute; right: 6px; bottom: 6px; padding: 1px 7px; border-radius: 5px; font-size: 11px;
  background: rgba(0,0,0,.62); color: #fff; font-variant-numeric: tabular-nums; }
button:focus { outline: none; }
button:focus-visible { outline: 2px solid color-mix(in srgb, var(--accent) 70%, transparent); outline-offset: 2px; }
[hidden] { display: none !important; }

/* zip picker */
.picker { width: min(980px, 100%); height: min(82vh, 780px); display: flex; flex-direction: column; overflow: hidden; }
.bar { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.bar .seg { flex: 0 0 auto; }
.check-all { display: inline-flex; align-items: center; gap: 6px; padding: 0 4px; user-select: none; cursor: pointer; }
.check-all input { accent-color: var(--accent); width: 15px; height: 15px; margin: 0; cursor: pointer; }
.spacer { flex: 1; }
.grid { flex: 1; overflow: auto; padding: 12px; display: grid; gap: 10px; align-content: start;
  grid-template-columns: repeat(auto-fill, minmax(132px, 1fr)); }
.tile { position: relative; aspect-ratio: 1; padding: 0; border: 2px solid transparent; border-radius: 9px;
  overflow: hidden; background: var(--checker); }
.tile img { width: 100%; height: 100%; object-fit: contain; display: block; transition: opacity .12s; }
.tile:not(.on) img { opacity: .35; }
.tile.on { border-color: var(--accent); }
.tile .tick { position: absolute; top: 6px; left: 6px; width: 20px; height: 20px; border-radius: 50%; box-sizing: border-box;
  border: 2px solid #fff; background: rgba(0,0,0,.3); display: flex; align-items: center; justify-content: center; }
.tile.on .tick { background: var(--accent); border-color: var(--accent); }
.tile .tick svg { width: 12px; height: 12px; color: #fff; opacity: 0; }
.tile.on .tick svg { opacity: 1; }
.tile .badge { right: 5px; bottom: 5px; }
.empty { flex: 1; display: flex; align-items: center; justify-content: center; color: var(--muted); }
`;

  const ICON = {
    tick: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>'
  };

  const ui = {
    host: null,
    layer: null,
    ensure() {
      if (this.host && this.host.isConnected) return this.layer;
      this.host = document.createElement('yank-image-saveas');
      const root = this.host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = CSS;
      this.layer = document.createElement('div');
      this.layer.className = 'layer';
      this.layer.dir = YK.msg('@@bidi_dir');
      root.append(style, this.layer);
      (document.documentElement || document.body).appendChild(this.host);
      return this.layer;
    }
  };

  // markup here is our own, with page-supplied text passed through esc()
  function h(html) {
    return document.importNode(new DOMParser().parseFromString(html.trim(), 'text/html').body.firstElementChild, true);
  }

  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Highlight that follows the element: busy (pulsing blue) -> green / red, then fades.
  function mark(el) {
    const layer = ui.ensure();
    const d = h('<div class="mark busy"></div>');
    layer.appendChild(d);
    let alive = true;
    const place = () => {
      if (!alive) return;
      const r = el.isConnected ? el.getBoundingClientRect() : null;
      if (r) Object.assign(d.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      requestAnimationFrame(place);
    };
    place();
    return {
      done(ok) {
        d.classList.remove('busy');
        if (!ok) d.classList.add('bad');
        setTimeout(() => d.classList.add('fade'), ok ? 120 : 500);
        setTimeout(() => { alive = false; d.remove(); }, ok ? 650 : 1050);
      }
    };
  }

  function missAt(x, y) {
    const d = h('<div class="dot"></div>');
    Object.assign(d.style, { left: `${x}px`, top: `${y}px` });
    ui.ensure().appendChild(d);
    requestAnimationFrame(() => requestAnimationFrame(() => d.classList.add('fade')));
    setTimeout(() => d.remove(), 600);
  }

  // Keep page shortcuts (e.g. X's j/k/l) from firing while typing in our dialogs.
  function modal(dlg, onKey) {
    const layer = ui.ensure();
    const back = h('<div class="backdrop"></div>');
    back.appendChild(dlg);
    layer.appendChild(back);
    const close = () => back.remove();
    for (const t of ['keydown', 'keyup', 'keypress']) {
      back.addEventListener(t, e => {
        e.stopPropagation();
        if (t === 'keydown') {
          if (e.key === 'Escape') { e.preventDefault(); close(); } else if (onKey) onKey(e);
        }
      });
    }
    back.addEventListener('pointerdown', e => { if (e.target === back) close(); });
    for (const t of ['wheel', 'contextmenu', 'click', 'pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      back.addEventListener(t, e => e.stopPropagation());
    }
    return close;
  }

  function seg(items, value, cls = '') {
    return `<div class="seg ${cls}">${items.map(([v, label]) =>
      `<button type="button" data-v="${esc(v)}" class="${v === value ? 'on' : ''}">${esc(label)}</button>`).join('')}</div>`;
  }

  function bindSeg(el, onChange) {
    el.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      for (const x of el.children) x.classList.toggle('on', x === b);
      onChange(b.dataset.v);
    });
  }

  // =====================================================================
  // Actions
  // =====================================================================

  async function save(hit, format, saveAs) {
    lastEl = hit.el;
    const m = mark(hit.el);
    try {
      if (!format) {
        // read it now rather than trusting the cached copy, which can trail a change made a moment ago
        format = await chrome.storage.sync.get({ clickFormat: 'original' })
          .then(s => s.clickFormat, () => settings.clickFormat) || 'original';
      }
      const item = await prepare(hit.url, hit.el);
      if (hit.video) format = 'original'; // videos can't be converted
      const res = await chrome.runtime.sendMessage({ type: 'save', item, format, saveAs, page: pageInfo() });
      m.done(!!(res && res.ok));
    } catch {
      m.done(false);
    }
  }

  async function openPicker() {
    const hits = collectAll();
    let format = 'original', minSide = 0;
    const fmts = ['original', 'jpg', 'png', 'webp'].map(f => [f, YK.fmtLabel(f)]);
    const dlg = h(`<div class="dlg picker">
      <div class="bar">
        <label class="check-all"><input type="checkbox" checked>${esc(YK.msg('uiSelectAll'))}</label>
        ${seg([['0', YK.msg('uiAll')], ['300', '≥ 300px'], ['800', '≥ 800px']], '0', 'size')}
        ${seg(fmts, 'original', 'fmt')}
        <span class="spacer"></span>
        <button type="button" class="btn primary go"></button>
        <button type="button" class="icon x" aria-label="${esc(YK.msg('uiCancel'))}">${ICON.close}</button>
      </div>
      <div class="grid"></div>
    </div>`);
    const $ = s => dlg.querySelector(s);
    const grid = $('.grid'), go = $('.go'), all = $('.check-all input');

    const tiles = hits.map(hit => {
      const t = h(`<button type="button" class="tile on"><img alt="" loading="lazy" decoding="async"><span class="tick">${ICON.tick}</span><span class="badge" hidden></span></button>`);
      const img = t.querySelector('img');
      const badge = t.querySelector('.badge');
      const state = { hit, el: t, w: hit.w || 0, h: hit.h || 0 };
      const showDims = () => { if (state.w) { badge.textContent = `${state.w} × ${state.h}`; badge.hidden = false; } };
      img.addEventListener('load', () => {
        if (!state.w) { state.w = img.naturalWidth; state.h = img.naturalHeight; showDims(); applyFilter(); }
      });
      img.src = hit.url;
      showDims();
      t.setAttribute('aria-pressed', 'true');
      t.setAttribute('aria-label', (hit.url.split(/[?#]/)[0].split('/').pop() || 'image').slice(0, 80));
      t.addEventListener('click', () => { t.setAttribute('aria-pressed', String(t.classList.toggle('on'))); count(); });
      grid.appendChild(t);
      return state;
    });

    const visible = s => !minSide || !s.w || Math.max(s.w, s.h) >= minSide;
    function count() {
      const shown = tiles.filter(s => !s.el.hidden);
      const n = shown.filter(s => s.el.classList.contains('on')).length;
      go.textContent = YK.msg('uiSaveN', [String(n)]);
      go.disabled = !n;
      all.checked = n > 0 && n === shown.length;
      all.indeterminate = n > 0 && n < shown.length;
    }
    function applyFilter() {
      for (const s of tiles) s.el.hidden = !visible(s);
      count();
    }
    all.addEventListener('change', () => {
      for (const s of tiles) if (!s.el.hidden) { s.el.classList.toggle('on', all.checked); s.el.setAttribute('aria-pressed', String(all.checked)); }
      count();
    });
    bindSeg($('.size'), v => { minSide = +v; applyFilter(); });
    bindSeg($('.fmt'), v => { format = v; });

    if (!hits.length) grid.replaceWith(h(`<div class="empty">${esc(YK.msg('uiNoImages'))}</div>`));

    let busy = false;
    const close = modal(dlg, e => {
      if (e.key !== 'Enter' || busy) return;
      const f = dlg.getRootNode().activeElement;
      if (f && f !== go && dlg.contains(f) && f.tagName === 'BUTTON') return; // let Enter press that button
      e.preventDefault();
      start();
    });
    $('.x').addEventListener('click', () => { if (!busy) close(); });
    go.addEventListener('click', () => start());
    applyFilter();
    go.focus();

    async function start() {
      const chosen = tiles.filter(s => !s.el.hidden && s.el.classList.contains('on'));
      if (!chosen.length || busy) return;
      busy = true;
      go.disabled = true;
      go.textContent = `0 / ${chosen.length}`;
      progress = (done, total) => {
        go.textContent = `${done} / ${total}`;
        const p = Math.round((done / total) * 100);
        go.style.background = `linear-gradient(90deg, var(--accent) ${p}%, color-mix(in srgb, var(--accent) 55%, transparent) ${p}%)`;
      };
      const items = [];
      for (const s of chosen) {
        try { items.push(await prepare(s.hit.url, s.hit.el)); } catch { /* skip unreadable blob */ }
      }
      const d = new Date();
      const p2 = n => String(n).padStart(2, '0');
      const zipName = `${location.hostname || 'images'}_${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.zip`;
      let res = null;
      try {
        res = await chrome.runtime.sendMessage({ type: 'zip', items, format, zipName, referrer: location.origin + '/', page: pageInfo() });
      } catch { /* extension reloaded */ }
      progress = null;
      go.style.background = '';
      const failed = res && res.ok ? res.failed + (chosen.length - items.length) : chosen.length;
      if (res && res.ok && !failed) {
        go.replaceChildren(h(ICON.tick.replace('<svg', '<svg style="width:16px;height:16px;vertical-align:-3px"')));
        setTimeout(close, 650);
      } else {
        go.classList.add('bad');
        go.textContent = YK.msg('uiFailed', [String(failed)]);
        setTimeout(close, res && res.ok ? 1600 : 2200);
      }
    }
  }

  // =====================================================================
  // Events
  // =====================================================================

  const fromOurUi = e => ui.host && e.composedPath().includes(ui.host);

  function swallow(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onPointerDown(e) {
    if (!e.isTrusted || fromOurUi(e)) return;
    const quick = YK.normHotkey(settings.hotkey, YK.DEFAULTS.hotkey);
    const pick = YK.normHotkey(settings.saveAsHotkey, YK.DEFAULTS.saveAsHotkey);
    const kind = YK.matches(quick, e) ? 'save' : YK.matches(pick, e) ? 'saveAs' : null;
    if (!kind) return;
    const hit = findAt(e.clientX, e.clientY);
    if (!hit) return;
    swallow(e);
    armedUntil = performance.now() + 1500;
    save(hit, null, kind === 'saveAs'); // null: the hotkey's format, read when saving
  }

  function onFollowUp(e) {
    if (performance.now() > armedUntil) return;
    swallow(e); // includes the native context menu when the hotkey uses the right button
    if (e.type === 'click' || e.type === 'auxclick' || e.type === 'contextmenu') armedUntil = performance.now() + 300; // eat a trailing dblclick too
  }

  function onContextMenu(e) {
    if (fromOurUi(e)) return;
    lastContext = { x: e.clientX, y: e.clientY, hit: findAt(e.clientX, e.clientY) };
  }

  function onMessage(msg, _sender, sendResponse) {
    if (!msg) return;
    if (msg.type === 'fetchAsDataUrl') {
      fetchAsDataUrl(msg.url).then(d => sendResponse({ dataUrl: d }), err => sendResponse({ error: String(err) }));
      return true;
    }
    if (msg.type === 'failed') {
      if (lastEl && lastEl.isConnected) mark(lastEl).done(false);
      return;
    }
    if (msg.type === 'zipProgress') {
      if (progress) progress(msg.done, msg.total);
      return;
    }
    if (msg.type === 'menu') {
      if (msg.action === 'zip') {
        if (window === window.top) openPicker();
        sendResponse({ ok: true });
        return;
      }
      const ctx = lastContext;
      if (!ctx || !ctx.hit) {
        if (ctx) missAt(ctx.x, ctx.y);
        sendResponse({ ok: false });
        return;
      }
      save(ctx.hit, msg.format || 'original', false);
      sendResponse({ ok: true });
    }
  }

  const opts = { capture: true, passive: false };
  window.addEventListener('pointerdown', onPointerDown, opts);
  for (const t of FOLLOW_UPS) window.addEventListener(t, onFollowUp, opts);
  window.addEventListener('contextmenu', onContextMenu, true);
  chrome.runtime.onMessage.addListener(onMessage);

  function dispose() {
    window.removeEventListener('pointerdown', onPointerDown, opts);
    for (const t of FOLLOW_UPS) window.removeEventListener(t, onFollowUp, opts);
    window.removeEventListener('contextmenu', onContextMenu, true);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorage);
    } catch { /* orphaned */ }
    if (ui.host) ui.host.remove();
    document.removeEventListener(DISPOSE, onDisposeEvent);
    if (globalThis.__yankDispose === dispose) globalThis.__yankDispose = null;
  }
  function onDisposeEvent() {
    let alive = false;
    try { alive = !!chrome.runtime.id; } catch {}
    if (!alive) dispose();
  }
  globalThis.__yankDispose = dispose;
  document.addEventListener(DISPOSE, onDisposeEvent);
})();
