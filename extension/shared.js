// Shared by the service worker, content scripts and the options page.
// `var` so a re-injected content script can redeclare it.
var YK = {
  FORMATS: ['original', 'jpg', 'png', 'webp', 'pdf'],
  DEFAULTS: {
    clickFormat: 'original',
    // quick save: straight to the download folder
    hotkey: { ctrl: false, alt: true, shift: false, meta: false, button: 0, enabled: true },
    // choose where to save first
    saveAsHotkey: { ctrl: true, alt: true, shift: false, meta: false, button: 0, enabled: true },
    // '' = browser default; otherwise a subfolder inside the browser's download folder
    folder: '',
    // added around the file name; may hold {tokens}
    namePrefix: '',
    nameSuffix: '',
    // '' = follow the browser; otherwise a folder name under _locales
    lang: ''
  },

  // [locale folder, name in that language]
  LANGS: [
    ['en', 'English'], ['zh_TW', '繁體中文'], ['zh_CN', '简体中文'], ['ja', '日本語'], ['ko', '한국어'],
    ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch'], ['it', 'Italiano'], ['pt_BR', 'Português (Brasil)'],
    ['ru', 'Русский'], ['uk', 'Українська'], ['pl', 'Polski'], ['nl', 'Nederlands'], ['tr', 'Türkçe'],
    ['vi', 'Tiếng Việt'], ['th', 'ไทย'], ['id', 'Bahasa Indonesia'], ['ar', 'العربية'], ['hi', 'हिन्दी']
  ],
  lang: '',   // language in use when it isn't the browser's
  dict: null, // its messages.json

  // chrome.i18n always follows the browser, so a chosen language is read from its file
  async readLocale(lang) {
    if (!YK.LANGS.some(([l]) => l === lang)) return null;
    const res = await fetch(chrome.runtime.getURL(`_locales/${lang}/messages.json`));
    return res.json();
  },

  // extension pages and the service worker read the file; content scripts ask the service worker
  async useLang(lang) {
    lang = YK.LANGS.some(([l]) => l === lang) ? lang : '';
    let dict = null;
    if (lang) {
      try {
        const inPage = typeof location !== 'undefined' && location.protocol !== 'chrome-extension:';
        dict = inPage ? await chrome.runtime.sendMessage({ type: 'locale', lang }) : await YK.readLocale(lang);
      } catch { dict = null; }
    }
    YK.lang = dict ? lang : '';
    YK.dict = dict || null;
  },

  msg(key, sub) {
    if (YK.dict) {
      if (key === '@@bidi_dir') return /^(ar|he|fa|ur)/.test(YK.lang) ? 'rtl' : 'ltr';
      if (key === '@@ui_locale') return YK.lang;
      const e = YK.dict[key];
      if (e && typeof e.message === 'string') {
        const subs = sub == null ? [] : [].concat(sub).map(String);
        const ph = e.placeholders || {};
        return e.message
          .replace(/\$([A-Za-z0-9_@]+)\$/g, (m, n) => {
            const p = ph[n.toLowerCase()];
            return p ? String(p.content).replace(/\$(\d)/g, (_, i) => subs[i - 1] ?? '') : m;
          })
          .replace(/\$\$/g, '$');
      }
    }
    try { return chrome.i18n.getMessage(key, sub) || key; } catch { return key; }
  },

  fmtLabel(f) {
    return { original: YK.msg('fmtOriginal'), jpg: 'JPG', png: 'PNG', webp: 'WebP', pdf: 'PDF' }[f] || f;
  },

  // fill in fields missing from settings saved by an older version
  normHotkey(hk, fallback) {
    if (!hk || typeof hk !== 'object' || ![0, 1, 2].includes(hk.button)) return { ...fallback };
    return {
      ctrl: !!hk.ctrl, alt: !!hk.alt, shift: !!hk.shift, meta: !!hk.meta,
      button: hk.button, enabled: hk.enabled !== false
    };
  },

  hotkeyLabel(hk) {
    const parts = [];
    if (hk.ctrl) parts.push('Ctrl');
    if (hk.alt) parts.push('Alt');
    if (hk.shift) parts.push('Shift');
    if (hk.meta) parts.push(YK.msg('keyWin'));
    parts.push(YK.msg(['btnLeft', 'btnMiddle', 'btnRight'][hk.button] || 'btnLeft'));
    return parts.join(' + ');
  },

  sameCombo(a, b) {
    return a.button === b.button && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta;
  },

  matches(hk, e) {
    return !!hk && hk.enabled !== false && e.button === hk.button &&
      e.ctrlKey === !!hk.ctrl && e.altKey === !!hk.alt && e.shiftKey === !!hk.shift && e.metaKey === !!hk.meta;
  },

  // plain left / right clicks would break every page; middle click alone is fine
  validHotkey(hk) {
    return !!hk && (hk.button === 1 || hk.ctrl || hk.alt || hk.shift || hk.meta);
  },

  // "Images / X" -> "Images/X", dropping characters Windows won't accept
  cleanFolder(folder) {
    return String(folder || '')
      .split(/[\\/]+/)
      .map(s => s
        // also bidi and zero-width marks, which make Chrome reject the whole name
        .replace(/[<>:"|?*\u0000-\u001f\u007f​-‏‪-‮⁦-⁩﻿]/g, '_')
        .replace(/^[.\s]+|[.\s]+$/g, '')
        .replace(/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i, '$1_$2'))
      .filter(s => s && s !== '..')
      .join('/');
  },

  // ---------- file name prefix / suffix ----------

  // [token, message key]
  TOKENS: [
    ['{date}', 'tokDate'], ['{time}', 'tokTime'],
    ['{YYYY}', 'tokYear'], ['{YY}', 'tokYear2'], ['{MM}', 'tokMonth'], ['{DD}', 'tokDay'],
    ['{hh}', 'tokHour'], ['{mm}', 'tokMinute'], ['{ss}', 'tokSecond'],
    ['{site}', 'tokSite'], ['{title}', 'tokTitle']
  ],

  // ctx: { date: Date, site, title }
  expand(tpl, ctx) {
    const d = ctx.date || new Date();
    const p2 = n => String(n).padStart(2, '0');
    const flat = s => String(s || '').replace(/[\\/]+/g, '_').trim();
    const v = {
      YYYY: d.getFullYear(), YY: p2(d.getFullYear() % 100), MM: p2(d.getMonth() + 1), DD: p2(d.getDate()),
      hh: p2(d.getHours()), mm: p2(d.getMinutes()), ss: p2(d.getSeconds()),
      site: flat(ctx.site), title: flat(ctx.title).slice(0, 60)
    };
    v.date = `${v.YYYY}-${v.MM}-${v.DD}`;
    v.time = `${v.hh}-${v.mm}-${v.ss}`;
    return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m));
  },

  siteOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
  },

  // "photo.jpg" -> "<folder>/<prefix>photo<suffix>.jpg"
  buildPath(name, s, ctx) {
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    const part = tpl => YK.expand(tpl, ctx).replace(/[\\/]/g, '_');
    let file = part(s.namePrefix) + base + part(s.nameSuffix);
    file = file.slice(0, 200 - ext.length) + ext; // stay well under the 255 limit, keep the extension
    return YK.cleanFolder([s.folder, file].filter(Boolean).join('/')) || name;
  }
};
