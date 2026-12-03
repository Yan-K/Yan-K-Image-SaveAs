// chrome.i18n can't switch languages, so load the chosen one before drawing any text
(async () => {
  const { lang } = await chrome.storage.sync.get({ lang: '' }).catch(() => ({ lang: '' }));
  await YK.useLang(lang);
  main();
})();

function main() {
  const KEYS = ['hotkey', 'saveAsHotkey'];
  const hotkeys = { hotkey: { ...YK.DEFAULTS.hotkey }, saveAsHotkey: { ...YK.DEFAULTS.saveAsHotkey } };
  let recording = null; // key of the recorder currently listening

  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = YK.msg(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-ph]')) el.placeholder = YK.msg(el.dataset.ph);
  document.documentElement.lang = (YK.lang || chrome.i18n.getUILanguage()).replace('_', '-');
  document.documentElement.dir = YK.msg('@@bidi_dir');

  // ---------- language ----------

  const langSel = document.getElementById('lang');
  langSel.setAttribute('aria-label', YK.msg('optLanguage'));
  for (const [code, name] of [['', YK.msg('optAuto')], ...YK.LANGS]) langSel.add(new Option(name, code, false, code === YK.lang));
  langSel.addEventListener('change', async () => {
    await chrome.storage.sync.set({ lang: langSel.value });
    location.reload();
  });

  // ---------- toolbar popup: ZIP for the current tab ----------

  if (new URLSearchParams(location.search).has('popup')) {
    document.documentElement.classList.add('popup');
    const zip = document.getElementById('zip');
    zip.hidden = false;
    zip.addEventListener('click', async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: 'normal' });
        await chrome.tabs.sendMessage(tab.id, { type: 'menu', action: 'zip' }, { frameId: 0 });
        window.close();
      } catch {
        zip.disabled = true;
        zip.lastElementChild.textContent = YK.msg('uiUnavailable');
      }
    });
  }

  // ---------- hotkey recorders ----------

  const cards = Object.fromEntries([...document.querySelectorAll('.hk')].map(sec => [sec.dataset.key, {
    sec,
    rec: sec.querySelector('.rec'),
    toggle: sec.querySelector('.switch input')
  }]));
  for (const { sec, toggle } of Object.values(cards)) toggle.setAttribute('aria-label', sec.querySelector('h2').textContent);

  function renderHotkey(key) {
    const { sec, rec, toggle } = cards[key];
    const hk = hotkeys[key];
    const isRec = recording === key;
    rec.classList.toggle('recording', isRec);
    rec.classList.remove('err');
    rec.textContent = isRec ? YK.msg('optRecord') : YK.hotkeyLabel(hk);
    toggle.checked = hk.enabled;
    sec.classList.toggle('off', !hk.enabled);
  }

  function stopRecording() {
    const was = recording;
    recording = null;
    if (was) renderHotkey(was);
  }

  function showError(key, text) {
    const { rec } = cards[key];
    rec.textContent = text;
    rec.classList.add('err');
  }

  for (const key of KEYS) {
    const { rec, toggle } = cards[key];
    const other = KEYS.find(k => k !== key);

    rec.addEventListener('pointerdown', e => {
      e.preventDefault(); // no middle-click autoscroll, no text selection
      rec.focus();
      if (recording !== key) {
        const plain = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.button !== 1;
        if (plain) { stopRecording(); recording = key; renderHotkey(key); return; }
      }
      const hk = { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, button: e.button, enabled: true };
      if (![0, 1, 2].includes(hk.button)) return;
      if (recording !== key) { stopRecording(); recording = key; }
      if (!YK.validHotkey(hk)) return showError(key, YK.msg('optNeedModifier'));
      if (YK.sameCombo(hk, hotkeys[other])) return showError(key, YK.msg('optInUse'));
      hotkeys[key] = hk;
      recording = null;
      chrome.storage.sync.set({ [key]: hk });
      renderHotkey(key);
      rec.classList.remove('saved');
      void rec.offsetWidth;
      rec.classList.add('saved');
    });
    rec.addEventListener('contextmenu', e => e.preventDefault());
    rec.addEventListener('keydown', e => {
      if (e.key === 'Escape' && recording === key) stopRecording();
      else if ((e.key === 'Enter' || e.key === ' ') && recording !== key) { e.preventDefault(); stopRecording(); recording = key; renderHotkey(key); }
    });
    rec.addEventListener('blur', () => { if (recording === key) stopRecording(); });

    toggle.addEventListener('change', () => {
      hotkeys[key] = { ...hotkeys[key], enabled: toggle.checked };
      chrome.storage.sync.set({ [key]: hotkeys[key] });
      renderHotkey(key);
    });
  }

  // ---------- format ----------

  const fmt = document.getElementById('fmt');
  function renderFormat(current) {
    fmt.innerHTML = '';
    for (const f of YK.FORMATS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = YK.fmtLabel(f);
      b.className = f === current ? 'on' : '';
      b.addEventListener('click', () => chrome.storage.sync.set({ clickFormat: f }));
      fmt.appendChild(b);
    }
  }

  // ---------- download location ----------

  const loc = document.getElementById('loc');
  const pathRow = document.getElementById('pathRow');
  const folderIn = document.getElementById('folder');
  let saveTimer = 0;

  function renderLocation(mode) {
    for (const b of loc.children) b.classList.toggle('on', b.dataset.v === mode);
    pathRow.hidden = mode !== 'custom';
    renderPreview();
  }

  loc.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    renderLocation(b.dataset.v);
    if (b.dataset.v === 'default') {
      chrome.storage.sync.set({ folder: '' });
    } else {
      folderIn.focus();
      if (folderIn.value) chrome.storage.sync.set({ folder: YK.cleanFolder(folderIn.value) });
    }
  });

  folderIn.addEventListener('input', () => {
    renderPreview();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => chrome.storage.sync.set({ folder: YK.cleanFolder(folderIn.value) }), 300);
  });
  folderIn.addEventListener('blur', () => {
    clearTimeout(saveTimer);
    const clean = YK.cleanFolder(folderIn.value);
    folderIn.value = clean.replace(/\//g, ' / ');
    chrome.storage.sync.set({ folder: clean });
  });

  // ---------- file name: prefix + original name + suffix ----------

  const naming = document.getElementById('naming');
  const prefixIn = document.getElementById('prefix');
  const suffixIn = document.getElementById('suffix');
  const tokens = document.getElementById('tokens');
  const preview = document.getElementById('preview');
  const sample = { site: 'x.com', title: 'Example', name: 'photo.jpg' };
  let target = prefixIn;
  let nameTimer = 0;

  for (const [tok, key] of YK.TOKENS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = '<code></code><small></small>';
    b.firstChild.textContent = tok;
    b.lastChild.textContent = YK.msg(key);
    b.title = `${tok}  →  ${YK.expand(tok, { ...sample, date: new Date() })}`;
    b.addEventListener('pointerdown', e => e.preventDefault()); // keep the caret in the field
    b.addEventListener('click', () => {
      const { selectionStart: a, selectionEnd: z, value } = target;
      target.value = value.slice(0, a) + tok + value.slice(z);
      target.focus();
      target.setSelectionRange(a + tok.length, a + tok.length);
      onNameInput();
    });
    tokens.appendChild(b);
  }

  function renderPreview() {
    const path = YK.buildPath(sample.name, {
      folder: pathRow.hidden ? '' : YK.cleanFolder(folderIn.value),
      namePrefix: prefixIn.value, nameSuffix: suffixIn.value
    }, { ...sample, date: new Date() });
    preview.textContent = path.replace(/\//g, ' / ');
  }

  function onNameInput() {
    renderPreview();
    clearTimeout(nameTimer);
    nameTimer = setTimeout(() => chrome.storage.sync.set({ namePrefix: prefixIn.value, nameSuffix: suffixIn.value }), 300);
  }

  for (const input of [prefixIn, suffixIn]) {
    input.addEventListener('focus', () => { target = input; tokens.hidden = false; });
    input.addEventListener('input', onNameInput);
  }
  naming.addEventListener('focusout', e => { if (!naming.contains(e.relatedTarget)) tokens.hidden = true; });

  // preview the tab the popup was opened on
  chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
    if (tab && /^https?:/.test(tab.url || '')) { sample.site = YK.siteOf(tab.url); sample.title = tab.title || sample.title; }
    renderPreview();
  }, () => {});

  // ---------- reset / sync ----------

  document.getElementById('reset').addEventListener('click', () => {
    stopRecording();
    folderIn.value = '';
    prefixIn.value = suffixIn.value = '';
    const defaults = JSON.parse(JSON.stringify(YK.DEFAULTS));
    delete defaults.lang; // reset the settings, not the language the page is shown in
    chrome.storage.sync.set(defaults);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const key of KEYS) {
      if (changes[key]) {
        hotkeys[key] = YK.normHotkey(changes[key].newValue, YK.DEFAULTS[key]);
        if (recording !== key) renderHotkey(key);
      }
    }
    if (changes.clickFormat) renderFormat(changes.clickFormat.newValue);
    if (changes.folder && document.activeElement !== folderIn) {
      const f = changes.folder.newValue || '';
      renderLocation(f ? 'custom' : 'default');
      folderIn.value = f.replace(/\//g, ' / ');
    }
    if (changes.namePrefix && document.activeElement !== prefixIn) prefixIn.value = changes.namePrefix.newValue || '';
    if (changes.nameSuffix && document.activeElement !== suffixIn) suffixIn.value = changes.nameSuffix.newValue || '';
    renderPreview();
  });

  chrome.storage.sync.get(YK.DEFAULTS).then(s => {
    for (const key of KEYS) { hotkeys[key] = YK.normHotkey(s[key], YK.DEFAULTS[key]); renderHotkey(key); }
    renderFormat(s.clickFormat);
    folderIn.value = (s.folder || '').replace(/\//g, ' / ');
    renderLocation(s.folder ? 'custom' : 'default');
    prefixIn.value = s.namePrefix || '';
    suffixIn.value = s.nameSuffix || '';
    renderPreview();
  });
  for (const key of KEYS) renderHotkey(key);
  renderLocation('default');
}
