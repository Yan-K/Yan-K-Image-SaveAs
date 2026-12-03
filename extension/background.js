importScripts('shared.js');

const pending = new Map();       // downloadId -> direct download to retry if it fails
const blobDownloads = new Map(); // downloadId -> offscreen blob URL to revoke
const jobs = new Map();          // jobId -> { tabId, frameId }
let nextRuleId = 1;

// Referer rules are session rules and outlive a service worker that stopped mid-job: start clean.
const rulesReady = chrome.declarativeNetRequest.getSessionRules()
  .then(rules => rules.length && chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map(r => r.id) }))
  .catch(() => {});

// ---------- context menu ----------

async function buildMenus() {
  await chrome.contextMenus.removeAll();
  const add = props => chrome.contextMenus.create({ contexts: ['all'], ...props });
  add({ id: 'save:original', title: YK.msg('menuSaveOriginal') });
  for (const f of ['jpg', 'png', 'webp', 'pdf']) add({ id: `save:${f}`, title: YK.msg('menuSaveAs', [YK.fmtLabel(f)]) });
  add({ id: 'sep1', type: 'separator' });
  add({ id: 'zip', title: YK.msg('menuZip') });
}

// menus are built in the language chosen in the settings
async function rebuildMenus() {
  const { lang } = await chrome.storage.sync.get({ lang: '' }).catch(() => ({ lang: '' }));
  await YK.useLang(lang);
  await buildMenus();
}

function toTab(tabId, frameId, msg) {
  return chrome.tabs.sendMessage(tabId, msg, { frameId: frameId || 0 });
}

chrome.contextMenus.onClicked.addListener((info, tab) => onMenuClicked(info, tab));

async function onMenuClicked(info, tab) {
  if (!tab || tab.id == null) return;
  const id = String(info.menuItemId);
  if (id === 'zip') { toTab(tab.id, 0, { type: 'menu', action: 'zip' }).catch(() => {}); return; }
  const format = id.slice(5);
  let res = null;
  try {
    res = await toTab(tab.id, info.frameId, { type: 'menu', action: 'save', format });
  } catch { /* no content script here, e.g. a PDF viewer or a restricted page */ }
  // nothing found under the cursor (or no content script): use the image the browser saw
  if (!(res && res.ok) && info.srcUrl) {
    handleSave({ item: { url: info.srcUrl, fallbacks: [] }, format }, { tab, frameId: info.frameId }).catch(() => {});
  }
}

// ---------- downloads ----------

const ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/g;

function sanitize(name) {
  if (!name) return undefined;
  let n = name.replace(ILLEGAL, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (n.length > 180) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 ? n.slice(dot) : '';
    n = n.slice(0, 180 - ext.length) + ext;
  }
  return n || undefined;
}

// page the image came from, for the {site} / {title} name tokens
function pageCtx(sender, msg) {
  const tab = (sender && sender.tab) || {};
  const page = (msg && msg.page) || {};
  return { site: YK.siteOf(tab.url) || YK.siteOf(page.url), title: tab.title || page.title || '' };
}

// url -> { name, ctx }: the filename hook below must hand our name back,
// otherwise the browser falls back to its own (a GUID for blob: and data: URLs)
const requested = new Map();
const KNOWN_EXT = /\.(jpe?g|jfif|png|gif|webp|avif|bmp|svg|ico|tiff?|heic|heif|jxl|apng|mp4|webm|mov|m4v|ogv|pdf|zip)$/i;

async function startDownload(url, filename, saveAs, ctx) {
  const opts = { url, saveAs: !!saveAs, conflictAction: 'uniquify' };
  const name = sanitize(filename);
  if (name) opts.filename = name;
  requested.set(url, { name, ctx: { ...ctx, date: new Date() } });
  try {
    return await chrome.downloads.download(opts);
  } catch (e) {
    if (opts.filename) {
      delete opts.filename; // invalid name: let the browser choose one
      requested.set(url, { name: undefined, ctx: { ...ctx, date: new Date() } });
      try { return await chrome.downloads.download(opts); } catch (e2) { e = e2; }
    }
    requested.delete(url);
    throw e;
  }
}

// Folder, prefix and suffix. Browsers only allow paths inside their own download folder,
// so the custom folder is a subfolder there. Applied here so it also covers names the browser picks.
function onDeterminingFilename(item, suggest) {
  if (item.byExtensionId !== chrome.runtime.id) return;
  const req = requested.get(item.url) || { ctx: { date: new Date() } };
  requested.delete(item.url);
  const browserName = item.filename.split(/[\\/]/).pop();
  let name = req.name || browserName;
  if (req.name && !KNOWN_EXT.test(name)) {
    // our guess had no usable extension (e.g. ".../images?q=..."): take the one the browser found from the MIME type
    const ext = (browserName.match(KNOWN_EXT) || [''])[0];
    if (ext) name = name.replace(/\.[a-z0-9]{1,5}$/i, '') + ext;
  }
  chrome.storage.sync.get({ folder: '', namePrefix: '', nameSuffix: '' }).then(
    s => suggest({ filename: YK.buildPath(name, s, req.ctx), conflictAction: 'uniquify' }),
    () => suggest({ filename: name, conflictAction: 'uniquify' }));
  return true;
}

// Registered for good: a listener added just before downloads.download() isn't in place in time.
chrome.downloads.onDeterminingFilename.addListener(onDeterminingFilename);

chrome.downloads.onChanged.addListener(delta => {
  if (!delta.state) return;
  const state = delta.state.current;
  if (state !== 'complete' && state !== 'interrupted') return;

  const blobUrl = blobDownloads.get(delta.id);
  if (blobUrl) {
    blobDownloads.delete(delta.id);
    revoke(blobUrl);
  }

  const p = pending.get(delta.id);
  if (!p) return;
  pending.delete(delta.id);
  if (state === 'interrupted') {
    chrome.downloads.search({ id: delta.id }).then(([item]) => {
      if (item && item.error === 'USER_CANCELED') return;
      if (item && /^FILE_(NO_SPACE|NAME_TOO_LONG|TOO_LARGE|ACCESS_DENIED|BLOCKED|VIRUS_INFECTED|SECURITY_CHECK_FAILED)$/.test(item.error)) {
        // the disk or the browser refused the file: fetching it again won't help
        if (p.sender.tab) toTab(p.sender.tab.id, p.sender.frameId, { type: 'failed' }).catch(() => {});
        return;
      }
      chrome.downloads.erase({ id: delta.id }).catch(() => {});
      // the browser's own request failed (usually hotlink protection): fetch it ourselves
      runConvert(p.msg, p.sender).catch(() => {
        if (p.sender.tab) toTab(p.sender.tab.id, p.sender.frameId, { type: 'failed' }).catch(() => {});
      });
    });
  }
});

// ---------- offscreen work ----------

let creating = null;
async function ensureOffscreen() {
  if (creating) return creating;
  const has = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (has.length) return;
  creating = creating || chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['BLOBS'],
    justification: 'Convert and zip images before saving them'
  }).finally(() => { creating = null; });
  await creating;
}

// Hotlink-protected hosts want the page as Referer. Requests from the extension carry
// no tab, so a short-lived session rule adds the page's origin, for our own requests only.
async function addRefererRule(urls, referrer) {
  if (!referrer || !/^https?:/.test(referrer)) return null;
  const hosts = [...new Set(urls.filter(u => /^https?:/.test(u)).map(u => new URL(u).hostname))];
  if (!hosts.length) return null;
  try {
    await rulesReady;
    const id = nextRuleId++;
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [{
        id,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Referer', operation: 'set', value: referrer }] },
        condition: { requestDomains: hosts, initiatorDomains: [chrome.runtime.id], tabIds: [chrome.tabs.TAB_ID_NONE] }
      }]
    });
    return id;
  } catch {
    return null;
  }
}

function dropRule(id) {
  if (id) chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {});
}

async function offscreenJob(sender, urls, referrer, payload) {
  await ensureOffscreen();
  const jobId = crypto.randomUUID();
  jobs.set(jobId, { tabId: sender.tab && sender.tab.id, frameId: sender.frameId || 0 });
  const ruleId = await addRefererRule(urls, referrer);
  try {
    const call = chrome.runtime.sendMessage({ target: 'offscreen', jobId, ...payload });
    // a single image never takes this long; don't leave the highlight pulsing forever
    const res = payload.op === 'zip' ? await call
      : await Promise.race([call, new Promise(r => setTimeout(() => r({ error: 'timeout' }), 90000))]);
    if (!res || res.error) throw new Error((res && res.error) || 'offscreen failed');
    return res;
  } finally {
    dropRule(ruleId);
    jobs.delete(jobId);
  }
}

async function runConvert(msg, sender) {
  const { item } = msg;
  const res = await offscreenJob(sender, [item.url, ...(item.fallbacks || [])], item.referrer, {
    op: 'convert', item, format: msg.format
  });
  const id = await startDownload(res.blobUrl, res.filename, msg.saveAs, pageCtx(sender, msg)).catch(e => { revoke(res.blobUrl); throw e; });
  blobDownloads.set(id, res.blobUrl);
  return id;
}

function revoke(url) {
  chrome.runtime.sendMessage({ target: 'offscreen', op: 'revoke', url }).catch(() => {});
}

async function handleSave(msg, sender) {
  const { item } = msg;
  if (msg.format === 'original' && !item.url.startsWith('data:')) {
    // let the browser download it directly: streams, keeps cookies, fastest
    const id = await startDownload(item.url, item.filename, msg.saveAs, pageCtx(sender, msg));
    pending.set(id, { msg, sender });
    return id;
  }
  return runConvert(msg, sender);
}

async function handleZip(msg, sender) {
  const urls = msg.items.flatMap(it => [it.url, ...(it.fallbacks || [])]);
  const res = await offscreenJob(sender, urls, msg.referrer, {
    op: 'zip', items: msg.items, format: msg.format, zipName: msg.zipName
  });
  const id = await startDownload(res.blobUrl, res.filename, false, pageCtx(sender, msg)).catch(e => { revoke(res.blobUrl); throw e; });
  blobDownloads.set(id, res.blobUrl);
  return { failed: res.failed };
}

// ---------- messaging ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return;

  if (msg.type === 'save') {
    handleSave(msg, sender).then(() => sendResponse({ ok: true }), e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'zip') {
    handleZip(msg, sender).then(r => sendResponse({ ok: true, ...r }), e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'pageFetch') {
    const job = jobs.get(msg.jobId);
    if (!job || job.tabId == null) { sendResponse(null); return; }
    toTab(job.tabId, job.frameId, { type: 'fetchAsDataUrl', url: msg.url }).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (msg.type === 'locale') {
    // content scripts can't read the extension's locale files themselves
    YK.readLocale(msg.lang).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (msg.type === 'zipProgress') {
    const job = jobs.get(msg.jobId);
    if (job && job.tabId != null) toTab(job.tabId, job.frameId, msg).catch(() => {});
    return;
  }
});

// ---------- install ----------

chrome.runtime.onStartup.addListener(rebuildMenus);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.lang) rebuildMenus();
});

chrome.runtime.onInstalled.addListener(async () => {
  await rebuildMenus();
  // make it work in tabs that were already open
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*', 'file:///*'] });
  for (const tab of tabs) {
    chrome.scripting
      .executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['shared.js', 'content.js'] })
      .catch(() => {});
  }
});
