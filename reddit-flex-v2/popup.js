'use strict';
(() => {
  const RF = RedditFlex;
  const $ = id => document.getElementById(id);
  const toggles = [
    'enabled', 'hideRight', 'hideLeft', 'media', 'lockRatio', 'autoplay', 'autoFloat', 'rememberVolume',
    'accordion', 'singleAccordion', 'allPosts', 'prefetch', 'autoComments', 'keyboard',
    'collapseAutoMod', 'threadColors', 'filterPosts', 'filterComments', 'pauseFilters',
    'hideNsfw', 'hideSpoiler', 'markRead', 'dimRead', 'hideRead',
    'hidePromoted', 'hideUpsells', 'hideRecommended', 'hideTrending', 'hideAwards',
    'scrollToTop', 'unstickHeader', 'exactTimes',
  ];
  const lists = {filterKeywords: 'keyword', filterSubs: 'name', filterUsers: 'name', filterFlairs: 'flair', filterDomains: 'domain'};
  let s = {...RF.defaults};
  let saveTimer = 0;
  let editingList = null;
  let activeSub = '';
  let pageHiddenCount = 0;
  let resetTimer = 0;
  // With "Width per page type" on, the slider and presets edit the picked type's width.
  let editType = 'home';
  const TYPE_NAMES = {home: 'Home', subreddit: 'Subreddit', post: 'Post', other: 'Other'};
  const shownWidth = () => {
    if (activeSub && s.subWidths && Object.hasOwn(s.subWidths, activeSub)) return s.subWidths[activeSub];
    return RF.widthFor(s, editType);
  };
  const setWidth = (w, immediate) => {
    if (activeSub && s.subWidths && Object.hasOwn(s.subWidths, activeSub)) {
      commit({subWidths: {...s.subWidths, [activeSub]: w}}, immediate);
    } else {
      commit(s.widthPerPage ? {widths: {...s.widths, [editType]: w}} : {width: w}, immediate);
    }
  };

  function validateListLine(line, kind) {
    if (kind === 'flair') {
      const m = /^\/?r\/[\w-]+\s*:\s*(.+)$/i.exec(line);
      return RF.parsePattern((m ? m[1] : line).trim(), 'keyword').error;
    }
    if (kind === 'domain') return RF.parsePattern(line, 'keyword').error;
    return RF.parsePattern(line, kind).error;
  }

  function renderSubWidths(w) {
    const subs = Object.entries(s.subWidths || {});
    $('subPinRow').hidden = !activeSub;
    if (activeSub) {
      const pinned = Object.hasOwn(s.subWidths || {}, activeSub);
      $('subPinBtn').textContent = pinned ? `Unpin r/${activeSub}` : `Pin ${w}px to r/${activeSub}`;
    }
    const chips = $('subChips');
    chips.replaceChildren();
    for (const [sub, sw] of subs) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `sub-chip${sub === activeSub ? ' active' : ''}`;
      chip.dataset.sub = sub;
      chip.title = `Remove width override for r/${sub}`;
      chip.textContent = `r/${sub} · ${sw}px ×`;
      chips.append(chip);
    }
    $('subWidthBox').hidden = !activeSub && !subs.length;
  }

  function renderHiddenStatus() {
    if (pageHiddenCount > 0) {
      $('hiddenCount').textContent = `${pageHiddenCount} ${pageHiddenCount === 1 ? 'post' : 'posts'} hidden on this page${s.pauseFilters ? ' (paused)' : ''}`;
      $('hiddenCount').hidden = false;
      const badge = pageHiddenCount > 99 ? '99+' : String(pageHiddenCount);
      $('tab-filters').textContent = s.pauseFilters ? 'Filters' : `Filters · ${badge}`;
    } else {
      $('hiddenCount').hidden = true;
      $('tab-filters').textContent = 'Filters';
    }
  }

  function render() {
    for (const key of toggles) $(key).checked = s[key];
    $('widthPerPage').checked = s.widthPerPage;
    $('pageTypes').hidden = !s.widthPerPage;
    const subPinned = activeSub && Object.hasOwn(s.subWidths || {}, activeSub);
    $('subOverrideHint').hidden = !(s.widthPerPage && subPinned);
    if (s.widthPerPage && subPinned) $('subOverrideHint').textContent = `Using r/${activeSub} override · unpin below to edit per-page widths.`;
    for (const b of document.querySelectorAll('[data-type]')) {
      b.classList.toggle('on', !subPinned && b.dataset.type === editType);
      b.disabled = !!subPinned;
    }
    const w = shownWidth();
    $('width').value = w;
    $('commentSort').value = s.commentSort;
    $('feedPosition').value = s.feedPosition;
    for (const [key, kind] of Object.entries(lists)) {
      // Never rewrite the box being typed in: normalizing would eat a fresh empty line.
      if (document.activeElement !== $(key) && editingList !== key) $(key).value = s[key].join('\n');
      const bad = s[key].map(line => [line, validateListLine(line, kind)]).filter(([, err]) => err);
      $(`${key}Warn`).hidden = !bad.length;
      $(`${key}Warn`).textContent = bad.map(([line, err]) => `Ignored ${line}: ${err.replace(/^Invalid regular expression: .*?: (?=[^:]+$)/, '')}`).join('\n');
    }
    $('widthOut').textContent = subPinned
      ? `r/${activeSub} · ${w}px`
      : s.widthPerPage ? `${TYPE_NAMES[editType]} · ${w}px` : `${s.width}px`;
    for (const b of document.querySelectorAll('[data-width]')) b.classList.toggle('on', Number(b.dataset.width) === w);
    renderSubWidths(w);
    renderHiddenStatus();
    document.body.classList.toggle('off', !s.enabled);
    for (const sec of document.querySelectorAll('.tab-panel section:not([data-always-on])')) sec.inert = !s.enabled;
  }

  function refreshPageInfo() {
    if (!globalThis.chrome?.tabs?.query || !globalThis.chrome?.tabs?.sendMessage) return;
    try {
      chrome.tabs.query({active: true, currentWindow: true}).then(tabs => {
        const tab = tabs?.[0];
        if (!tab?.id) return;
        chrome.tabs.sendMessage(tab.id, {type: 'rf-page-info'}).then(setPageInfo, () => {});
      }, () => {});
    } catch {}
  }

  let pageRefreshTimer = 0;
  function commit(patch, immediate) {
    s = RF.normalize({...s, ...patch});
    render();
    // The slider saves at ~30fps so the page follows it live without flooding storage.
    if (immediate) { clearTimeout(saveTimer); saveTimer = 0; RF.save(s); }
    else if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = 0; RF.save(s); }, 30);
    if (Object.keys(patch).some(k => /filter|Nsfw|Spoiler|enabled/i.test(k))) {
      clearTimeout(pageRefreshTimer);
      pageRefreshTimer = setTimeout(refreshPageInfo, 180);
    }
  }

  // ---- tabs -------------------------------------------------------------------------------
  const tabBtns = [...document.querySelectorAll('[role="tab"]')];
  const tabPanels = [...document.querySelectorAll('[role="tabpanel"]')];
  function setTab(name) {
    for (const btn of tabBtns) btn.setAttribute('aria-selected', String(btn.dataset.tab === name));
    for (const panel of tabPanels) panel.hidden = panel.dataset.panel !== name;
  }
  for (const btn of tabBtns) {
    btn.addEventListener('click', () => setTab(btn.dataset.tab));
    btn.addEventListener('keydown', e => {
      const i = tabBtns.indexOf(btn);
      if (e.key === 'ArrowRight') { const next = tabBtns[(i + 1) % tabBtns.length]; next.focus(); setTab(next.dataset.tab); }
      else if (e.key === 'ArrowLeft') { const prev = tabBtns[(i - 1 + tabBtns.length) % tabBtns.length]; prev.focus(); setTab(prev.dataset.tab); }
    });
  }

  for (const key of toggles) $(key).addEventListener('change', e => commit({[key]: e.target.checked}, true));
  for (const key of Object.keys(lists)) {
    let typing = 0;
    const save = () => { clearTimeout(typing); typing = 0; commit({[key]: $(key).value.split('\n')}, true); };
    $(key).addEventListener('input', () => { editingList = key; clearTimeout(typing); typing = setTimeout(save, 400); });
    $(key).addEventListener('change', () => { editingList = null; save(); });
    $(key).addEventListener('blur', () => {
      editingList = null;
      if (typing) save();
      else setTimeout(render);
    });
  }
  // Read history lives under its own storage key, apart from the settings.
  const READ_KEY = 'redditFlexRead';
  // Counted the way the page reads it: distinct non-empty strings.
  const readCount = v => Math.min(3000, new Set((Array.isArray(v?.ids) ? v.ids : []).filter(id => typeof id === 'string' && id)).size);
  const showReadCount = n => { $('clearRead').textContent = n ? `Clear read history (${n.toLocaleString()})` : 'Read history is empty'; $('clearRead').disabled = !n; };
  chrome.storage.local.get(READ_KEY).then(r => showReadCount(readCount(r[READ_KEY])));
  $('clearRead').addEventListener('click', () => chrome.storage.local.set({[READ_KEY]: {ids: []}}));
  $('commentSort').addEventListener('change', e => commit({commentSort: e.target.value}, true));
  $('feedPosition').addEventListener('change', e => commit({feedPosition: e.target.value}, true));
  $('width').addEventListener('input', e => setWidth(Number(e.target.value)));
  $('width').addEventListener('change', e => setWidth(Number(e.target.value), true));
  for (const b of document.querySelectorAll('[data-width]')) b.addEventListener('click', () => setWidth(Number(b.dataset.width), true));
  // Switching per-page widths on for the first time starts every type at the current width.
  $('widthPerPage').addEventListener('change', e => {
    const fresh = RF.PAGE_TYPES.every(t => s.widths[t] === RF.defaults.widths[t]);
    commit(e.target.checked && fresh
      ? {widthPerPage: true, widths: Object.fromEntries(RF.PAGE_TYPES.map(t => [t, s.width]))}
      : {widthPerPage: e.target.checked}, true);
  });
  for (const b of document.querySelectorAll('[data-type]')) b.addEventListener('click', () => { editType = b.dataset.type; render(); });
  $('subPinBtn').addEventListener('click', () => {
    if (!activeSub) return;
    const next = {...(s.subWidths || {})};
    if (Object.hasOwn(next, activeSub)) delete next[activeSub];
    else next[activeSub] = shownWidth();
    commit({subWidths: next}, true);
  });
  $('subChips').addEventListener('click', e => {
    const btn = e.target.closest?.('.sub-chip');
    if (!btn?.dataset.sub) return;
    const next = {...(s.subWidths || {})};
    delete next[btn.dataset.sub];
    commit({subWidths: next}, true);
  });
  let mediaResetTimer = 0;
  $('resetMedia').addEventListener('click', () => {
    RF.requestReset();
    const btn = $('resetMedia');
    btn.textContent = 'Media reset ✓';
    clearTimeout(mediaResetTimer);
    mediaResetTimer = setTimeout(() => { btn.textContent = 'Reset media'; }, 1500);
  });
  $('resetAll').addEventListener('click', () => {
    const btn = $('resetAll');
    if (!btn.dataset.armed) {
      btn.dataset.armed = '1';
      btn.textContent = 'Confirm reset?';
      btn.classList.add('confirm');
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        delete btn.dataset.armed;
        btn.textContent = 'Reset all';
        btn.classList.remove('confirm');
      }, 3000);
      return;
    }
    clearTimeout(resetTimer);
    delete btn.dataset.armed;
    btn.textContent = 'Reset all';
    btn.classList.remove('confirm');
    commit(RF.defaults, true);
    RF.requestReset();
  });

  // ---- Export / Import JSON ---------------------------------------------------------------
  function showBackup(text, isErr = false) {
    const el = $('backupMsg');
    el.textContent = text;
    el.className = isErr ? 'warn' : 'hint';
    el.hidden = !text;
  }
  function applyImport(rawText) {
    let parsed;
    try { parsed = JSON.parse(String(rawText || '')); }
    catch { showBackup('Import failed: invalid JSON file.', true); return false; }
    const payload = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.redditFlex && typeof parsed.redditFlex === 'object'
      ? parsed.redditFlex : parsed;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Object.keys(RF.defaults).some(k => k in payload)) {
      showBackup('Import failed: not a valid Reddit Flex settings file.', true);
      return false;
    }
    commit(RF.normalize(payload), true);
    showBackup('Settings imported.');
    return true;
  }
  $('exportSettings').addEventListener('click', () => {
    const data = JSON.stringify({redditFlex: s, exportedAt: new Date().toISOString()}, null, 2);
    const url = URL.createObjectURL(new Blob([data], {type: 'application/json'}));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'reddit-flex-settings.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showBackup('Settings exported.');
  });
  $('importSettings').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    applyImport(await file.text());
  });

  // Sync: on/off, which extension ID other computers need, and the last sync error.
  const extensionId = globalThis.chrome?.runtime?.id;
  // note: what turning on just did ('On. Using …'), said before which installs share the settings.
  async function showSync(note = '') {
    const on = await RF.syncOn();
    const err = on && (await chrome.storage.local.get(RF.SYNC_ERROR_KEY))[RF.SYNC_ERROR_KEY];
    $('sync').checked = on;
    $('syncNote').textContent = on
      ? `${note || 'On.'} Another computer shares these settings only if its Reddit Flex has the same extension ID${extensionId ? ` (${extensionId})` : ''}. Installs from the same store listing share one; unpacked copies need the same manifest key.`
      : 'Off: settings are kept on this computer only.';
    $('syncWarn').hidden = !err?.message;
    $('syncWarn').textContent = err?.message ? `Not synced: ${err.message} Your change is kept on this computer.` : '';
  }
  $('sync').addEventListener('change', async e => {
    const on = e.target.checked;
    $('sync').disabled = true;
    try {
      const result = await RF.setSync(on);
      const notes = {
        adopted: 'On. Using the settings already synced from another computer.',
        merged: 'On. Using the synced settings, plus what you changed here since this computer last synced.',
      };
      await showSync(notes[result] || '');
    } catch (err) {
      await showSync();
      $('syncWarn').hidden = false;
      $('syncWarn').textContent = err?.message || 'Could not turn sync on';
    } finally {
      $('sync').disabled = false;
    }
  });

  function setPageInfo(res) {
    if (!res?.ok) return;
    if (RF.PAGE_TYPES.includes(res.pageType)) editType = res.pageType;
    activeSub = res.subreddit || '';
    pageHiddenCount = Number(res.hiddenCount) || 0;
    render();
  }

  // Auto-select active page type, subreddit, and hidden post count from the active Reddit tab.
  refreshPageInfo();

  globalThis.RedditFlexPopup = {applyImport, setTab, setPageInfo};

  RF.subscribe(v => { s = v; render(); });
  showSync();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[READ_KEY]) showReadCount(readCount(changes[READ_KEY].newValue));
    // (While the switch is busy, its own handler shows the outcome.)
    if (area === 'local' && (changes[RF.SYNC_ERROR_KEY] || changes[RF.AREA_KEY]) && !$('sync').disabled) showSync();
  });
})();
