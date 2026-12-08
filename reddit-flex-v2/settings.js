/* Shared settings for the popup and every content module. */
(() => {
  'use strict';
  const KEY = 'redditFlex';
  const RESET_KEY = 'redditFlexReset';
  const MIN_W = 420, MAX_W = 2400;
  // Numeric settings are clamped to these ranges (nested keys use dots, e.g. 'widths.home').
  const PAGE_TYPES = ['home', 'subreddit', 'post', 'other'];
  const RANGES = {width: [MIN_W, MAX_W], commentsHeight: [180, 1400], ...Object.fromEntries(PAGE_TYPES.map(t => [`widths.${t}`, [MIN_W, MAX_W]]))};
  // Settings limited to a fixed set of values; the first one listed is the fallback.
  // commentSort uses the values of Reddit's `sort` parameter; 'confidence' is "Best".
  // feedPosition: where the feed column sits; the sidebars wrap to its other side.
  const ENUMS = {commentSort: ['confidence', 'top', 'new', 'controversial', 'old', 'qa'], feedPosition: ['center', 'left', 'right']};
  const defaults = Object.freeze({
    enabled: true,
    width: 900,
    // Off: one width everywhere. On: each page type keeps its own (see pageType).
    widthPerPage: false,
    widths: Object.freeze({home: 900, subreddit: 900, post: 900, other: 900}),
    hideRight: false,
    hideLeft: false,
    feedPosition: 'center',
    media: true,
    lockRatio: true,
    autoplay: true,
    autoFloat: false,
    rememberVolume: false,
    accordion: true,
    singleAccordion: false,
    allPosts: true,
    prefetch: true,
    autoComments: false,
    commentsHeight: 440,
    keyboard: false,
    commentSort: 'confidence',
    collapseAutoMod: true,
    threadColors: true,
    filterPosts: true,
    filterComments: true,
    pauseFilters: false,
    filterKeywords: [],
    filterSubs: [],
    filterUsers: [],
    filterFlairs: [],
    filterDomains: [],
    hideNsfw: false,
    hideSpoiler: false,
    markRead: true,
    dimRead: true,
    hideRead: false,
    subWidths: Object.freeze({}),
    hidePromoted: false,
    hideUpsells: false,
    hideRecommended: false,
    hideTrending: false,
    hideAwards: false,
    scrollToTop: true,
    unstickHeader: false,
    exactTimes: true,
  });

  // Validates one value against the type of its default: booleans, clamped numbers, enums,
  // lists of strings, and nested objects. Anything unexpected falls back to the default.
  function normalizeValue(def, value, key) {
    if (Object.hasOwn(RANGES, key)) {
      const n = Number(value), [min, max] = RANGES[key];
      return Number.isFinite(n) ? Math.round(Math.min(max, Math.max(min, n))) : def;
    }
    if (Object.hasOwn(ENUMS, key)) return ENUMS[key].includes(value) ? value : def;
    if (typeof def === 'boolean') return typeof value === 'boolean' ? value : def;
    if (Array.isArray(def)) {
      if (!Array.isArray(value)) return [...def];
      return value.filter(v => typeof v === 'string').map(v => v.trim().slice(0, 300)).filter(Boolean).slice(0, 500);
    }
    if (key === 'subWidths') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
      const out = {};
      for (const [rawSub, rawW] of Object.entries(value)) {
        if (Object.keys(out).length >= 100) break;
        const sub = bare(rawSub).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
        const n = Number(rawW);
        if (!sub || !Number.isFinite(n)) continue;
        out[sub] = Math.round(Math.min(MAX_W, Math.max(MIN_W, n)));
      }
      return out;
    }
    if (def && typeof def === 'object') {
      const out = {};
      for (const k of Object.keys(def)) out[k] = normalizeValue(def[k], value?.[k], `${key}.${k}`);
      return out;
    }
    if (typeof def === 'number') return Number.isFinite(value) ? value : def;
    return typeof value === typeof def ? value : def;
  }

  function normalize(value) {
    const src = value && typeof value === 'object' ? value : {};
    const out = {};
    for (const key of Object.keys(defaults)) out[key] = normalizeValue(defaults[key], src[key], key);
    return out;
  }

  // ---- filters ----------------------------------------------------------------------------
  // One entry per line. "/pattern/flags" is a regular expression; anything else is a word or
  // phrase (whole words, any case) or, for subreddits and users, a name with optional r/ or u/.
  // Returns {test} or {error}.
  function parsePattern(line, kind) {
    // "/u/name" and "/r/name" are names, not a regex "u" with flags "name".
    const isName = kind !== 'keyword' && /^\/?(r|u|user)\/[\w-]+\/?$/i.test(line);
    const rx = !isName && /^\/(.+)\/([dgimsuvy]*)$/.exec(line);
    if (rx) {
      try {
        const re = new RegExp(rx[1], rx[2].replace(/[gy]/g, '')); // g/y would make test() stateful
        return {test: v => re.test(v)};
      } catch (e) { return {error: e.message}; }
    }
    if (kind === 'keyword') {
      const esc = line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?<![\\p{L}\\p{N}_])${esc}(?![\\p{L}\\p{N}_])`, 'iu');
      return {test: v => re.test(v)};
    }
    const name = bare(line).trim().replace(/\/$/, '').toLowerCase();
    return {test: v => bare(v).trim().toLowerCase() === name};
  }
  // "r/name", "/u/name" and "user/name" all mean "name".
  const bare = v => String(v || '').replace(/^\/?(r|u|user)\//i, '');

  const cleanDomain = v => String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
  const compileDomains = list => list.map(line => {
    const isRx = /^\/(.+)\/([dgimsuvy]*)$/.test(line);
    const rx = parsePattern(line, 'keyword');
    if (rx.error) return null;
    if (isRx) return v => !!v && rx.test(v);
    const d = cleanDomain(line);
    return d ? v => { const h = cleanDomain(v); return !!h && (h === d || h.endsWith(`.${d}`)); } : null;
  }).filter(Boolean);
  const compileFlairs = list => list.map(line => {
    const m = /^\/?r\/([\w-]+)\s*:\s*(.+)$/i.exec(line);
    const sub = m ? m[1].toLowerCase() : '';
    const pat = (m ? m[2] : line).trim();
    if (!pat) return null;
    const isRx = /^\/(.+)\/([dgimsuvy]*)$/.test(pat);
    const rx = parsePattern(pat, 'keyword');
    if (rx.error) return null;
    const lower = pat.toLowerCase();
    const test = v => !!v && (isRx ? rx.test(v) : String(v).trim().toLowerCase() === lower || rx.test(v));
    return {sub, test};
  }).filter(Boolean);

  // Compiles the filter lists in settings `s`. post()/comment() return why something matched
  // ('nsfw' | 'spoiler' | 'user' | 'subreddit' | 'domain' | 'flair' | 'keyword') or '' when it doesn't.
  function makeFilter(s) {
    const compile = (list, kind) => list.map(l => parsePattern(l, kind).test).filter(Boolean);
    const kw = compile(s.filterKeywords, 'keyword'), subs = compile(s.filterSubs, 'name'), users = compile(s.filterUsers, 'name');
    const domains = compileDomains(s.filterDomains || []), flairs = compileFlairs(s.filterFlairs || []);
    const hit = (tests, v) => !!v && tests.some(t => t(v));
    return {
      post: ({title, sub, author, flair, domain, nsfw, spoiler}) => {
        if (!s.filterPosts || s.pauseFilters) return '';
        if (s.hideNsfw && nsfw) return 'nsfw';
        if (s.hideSpoiler && spoiler) return 'spoiler';
        if (hit(users, bare(author))) return 'user';
        if (hit(subs, bare(sub))) return 'subreddit';
        if (domain && domains.some(t => t(domain))) return 'domain';
        const subName = bare(sub).trim().toLowerCase();
        if (flair && flairs.some(f => (!f.sub || f.sub === subName) && f.test(flair))) return 'flair';
        return hit(kw, title) ? 'keyword' : '';
      },
      comment: ({text, author}) => (!s.filterComments || s.pauseFilters) ? ''
        : hit(users, bare(author)) ? 'user' : hit(kw, text) ? 'keyword' : '',
    };
  }

  // Changes only when something that affects filtering changes (not, say, the column width).
  const FILTER_KEYS = ['filterPosts', 'filterComments', 'pauseFilters', 'filterKeywords', 'filterSubs', 'filterUsers', 'filterFlairs', 'filterDomains', 'hideNsfw', 'hideSpoiler'];
  const filterKey = s => JSON.stringify(FILTER_KEYS.map(k => s[k]));

  // ---- storage ----------------------------------------------------------------------------
  // Pages always read and write chrome.storage.local. When this computer's AREA_KEY says 'sync',
  // the background worker (sync.js) mirrors the settings to chrome.storage.sync and brings other
  // computers' changes back. Only the settings object syncs: read history (redditFlexRead), the
  // floating player's spot (redditFlexFloat) and the reset signal stay on this computer.
  const AREA_KEY = 'redditFlexArea';
  const SYNC_ERROR_KEY = 'redditFlexSyncError';

  // The settings as this page last knew them: from storage, or its own latest save. A save sends
  // only what differs from these, so it can't undo a change this page hadn't heard of yet.
  let seen = null;
  // This page's own latest save (not others' changes, unlike seen).
  let last = null;
  try { chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes[KEY]) seen = normalize(changes[KEY].newValue); }); } catch {}

  async function read() {
    try {
      const s = normalize((await chrome.storage.local.get(KEY))[KEY]);
      seen ||= s;
      return s;
    } catch { return {...defaults}; }
  }

  // Asks the background worker; rejects when it can't be reached.
  async function ask(msg) {
    const r = await chrome.runtime.sendMessage(msg);
    if (!r?.ok) throw new Error(r?.error || 'No answer from Reddit Flex');
    return r.result;
  }

  // Saves go through the background worker, one at a time in the order made, so they can't race
  // turning sync on or off or a change from another page. Never rejects: callers fire and forget.
  function save(value) {
    // (Before its first read, a page's settings are the defaults it started from, plus its changes.)
    const s = normalize(value), base = seen || normalize(defaults);
    seen = last = s;
    // Without the worker (none answering, or it stopped before saying it was done; also the test
    // harness), the page applies its own changes itself, the same way the worker would. Another page
    // doing the same at that moment writes back the settings as it read them, which can put back the
    // old value of what this page changed: so it looks again a little later and reapplies what was
    // put back (a few times at most), unless this page has changed it again since.
    const direct = async () => {
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      let todo = Object.keys(s).filter(k => !same(s[k], base[k]));
      for (let i = 0; todo.length && i < 5; i++) {
        if (i) await new Promise(resolve => setTimeout(resolve, 50 + Math.random() * 100));
        const now = normalize((await chrome.storage.local.get(KEY))[KEY]);
        if (i) todo = todo.filter(k => same(last[k], s[k]) && same(now[k], base[k]));
        if (todo.length) await chrome.storage.local.set({[KEY]: normalize({...now, ...Object.fromEntries(todo.map(k => [k, s[k]]))})});
      }
    };
    let sent;
    try { sent = chrome.runtime?.sendMessage ? ask({type: 'rf-save', settings: s, base}) : null; } catch { sent = null; }
    if (!sent) return direct().catch(() => {});
    return sent.catch(() => direct()).catch(() => {}); // (extension reloaded under the page: nothing to save to)
  }

  // Turns syncing on or off for this computer: 'adopted' | 'merged' | 'uploaded' | 'on' | 'local'. Rejects
  // (changing nothing) when turning on with settings too big to sync.
  const setSync = on => ask({type: 'rf-sync', on: !!on});
  async function syncOn() {
    try { return (await chrome.storage.local.get(AREA_KEY))[AREA_KEY] === 'sync'; }
    catch { return false; }
  }

  function requestReset() {
    try { return chrome.storage.local.set({[RESET_KEY]: Date.now()}); }
    catch { return Promise.resolve(); }
  }

  // Calls onChange with the current settings now and after every change.
  function subscribe(onChange, onReset) {
    read().then(onChange);
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes[KEY]) onChange(normalize(changes[KEY].newValue));
        if (changes[RESET_KEY] && onReset) onReset();
      });
    } catch {}
  }

  // Which width a page uses when "Width per page type" is on. Front-page feeds (including
  // r/popular and r/all) are home; a post's own page is post; the rest of /r/ is subreddit.
  function pageType(path) {
    const p = String(path || '/').toLowerCase();
    if (/^\/(?:(?:r|u|user)\/[^/]+\/)?comments\//.test(p)) return 'post';
    if (/^\/(?:(?:best|hot|new|top|rising)\/?)?$/.test(p) || /^\/r\/(?:popular|all)(?:\/|$)/.test(p)) return 'home';
    if (/^\/r\/[^/]+/.test(p)) return 'subreddit';
    return 'other';
  }
  function subredditOf(path) {
    const m = String(path || '').toLowerCase().match(/^\/r\/([^/]+)/);
    if (!m) return '';
    const sub = m[1];
    return sub === 'popular' || sub === 'all' ? '' : sub;
  }
  // The column width settings `s` give a page of type `type` (and optional `path` for per-subreddit overrides).
  const widthFor = (s, type, path = '') => {
    const sub = path ? subredditOf(path) : '';
    if (sub && s.subWidths && Object.hasOwn(s.subWidths, sub)) return s.subWidths[sub];
    return s.widthPerPage ? s.widths[type] : s.width;
  };

  function headerBottom() {
    const header = document.querySelector('reddit-header-large, header');
    const bottom = header?.getBoundingClientRect().bottom;
    return bottom > 0 && bottom < 200 ? bottom : 0;
  }

  // True when something (Reddit's image viewer, a dialog, a menu) sits on top of `el`.
  // Checks a few points so a small popup over one corner doesn't count.
  // `ignoreFloating` treats our floating players as transparent (keyboard nav wants that;
  // the rails and inline media handles should still hide under them).
  function isCovered(el, scope = el, {ignoreFloating = false} = {}) {
    const r = el?.getBoundingClientRect();
    if (!r || !r.width || !r.height) return false;
    const top = Math.max(r.top, headerBottom()), bottom = Math.min(r.bottom, innerHeight);
    if (bottom - top < 20) return false;
    const xs = [r.left + r.width * .25, r.left + r.width * .5, r.left + r.width * .75];
    const ys = [top + (bottom - top) * .3, top + (bottom - top) * .7];
    let covered = 0, total = 0;
    for (const x of xs) for (const y of ys) {
      if (x < 0 || x >= innerWidth) continue;
      const hit = document.elementFromPoint(x, y);
      if (!hit) continue;
      total++;
      // Our own UI (rails, media handles, the back-to-top button) never counts as covering.
      const ours = hit.id === 'rf-media-ui' || hit.id === 'rf-layout-ui' || hit.id === 'rf-top-ui' ||
        (ignoreFloating && !!hit.closest?.('[data-rf-floating]'));
      if (!ours && !scope.contains(hit) && !hit.contains(scope)) covered++;
    }
    return total > 0 && covered / total > .5;
  }

  // Shared SPA route-change listener (Navigation API when available, observer/popstate fallback).
  const navListeners = new Set();
  let navInit = false;
  let navPath = typeof location !== 'undefined' ? location.pathname : '';
  function onNavigate(cb) {
    if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
    if (!navInit) {
      navInit = true;
      let navTimer = 0;
      const checkNav = () => {
        if (location.pathname === navPath) return;
        navPath = location.pathname;
        for (const fn of navListeners) fn(navPath);
      };
      if (window.navigation?.addEventListener) {
        window.navigation.addEventListener('navigatesuccess', checkNav);
      } else {
        new MutationObserver(() => {
          if (navTimer) return;
          navTimer = setTimeout(() => { navTimer = 0; checkNav(); }, 150);
        }).observe(document.documentElement, {childList: true, subtree: true});
        addEventListener('click', () => setTimeout(checkNav, 120), true);
        setInterval(checkNav, 1000); // fallback for browsers without Navigation API on pushState
      }
      addEventListener('popstate', checkNav);
      addEventListener('hashchange', checkNav);
    }
    navListeners.add(cb);
    return () => navListeners.delete(cb);
  }

  globalThis.RedditFlex = {defaults, normalize, read, save, subscribe, requestReset, setSync, syncOn, onNavigate, KEY, AREA_KEY, SYNC_ERROR_KEY, headerBottom, isCovered, parsePattern, makeFilter, filterKey, pageType, subredditOf, widthFor, PAGE_TYPES, MIN_W, MAX_W, RANGES, ENUMS};
})();
