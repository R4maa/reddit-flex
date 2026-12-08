/* Text posts expand inline like an accordion instead of navigating away. */
(() => {
  'use strict';
  if (window.top !== window || window.__rfAccordion) return;
  window.__rfAccordion = true;

  const RF = RedditFlex;
  let s = {...RF.defaults};
  let filter = RF.makeFilter(s), filterKey = RF.filterKey(s);
  const pending = new Map();  // post id -> Promise<data>
  const resolved = new Map(); // post id -> data
  const open = new Map();     // shreddit-post -> {panel, snippet, h0, comments}
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const TOP_LEVEL = 10;
  const MORE_BATCH = 100; // Reddit's limit on ids per /api/morechildren request
  const [MIN_H, MAX_H] = RF.RANGES.commentsHeight; // comment box height limits
  // Loaded posts kept for reopening; past this many the least recently opened go (open ones stay).
  let cacheMax = 60;
  const SORTS = [['confidence', 'Best'], ['top', 'Top'], ['new', 'New'], ['controversial', 'Controversial'], ['old', 'Old'], ['qa', 'Q&A']];
  const moreActions = new WeakMap(); // "load more" button -> what clicking it does
  const composeActions = new WeakMap(); // .rf-compose form -> {submit, cancel}
  const commentMeta = new WeakMap(); // .rf-c node -> {d, depth, ctx}
  const COMMENT_MEDIA_HOST = /(^|\.)(redd\.it|redditmedia\.com|giphy\.com)$/i;
  let meCache = null;
  let listingModhash = '';
  let lastAutoMod = s.collapseAutoMod;

  // ---- helpers ----------------------------------------------------------------------------
  const isElement = n => n instanceof Element;
  const postIdOf = post => (post.getAttribute('permalink') || '').match(/\/comments\/([a-z0-9]+)/i)?.[1] || post.id?.replace(/^t3_/, '');

  function isTextPost(post) {
    return ['text', 'self'].includes((post.getAttribute('post-type') || '').toLowerCase());
  }
  // Text posts expand their body; every other kind (image, video, gallery, link) expands comments.
  function eligible(post) {
    return isTextPost(post) || s.allPosts;
  }
  // Media can sit under the card's full-size link overlay, so also check the click point.
  function onMedia(post, x, y) {
    for (const m of post.querySelectorAll('[slot="post-media-container"], [slot="thumbnail"], faceplate-img, img, video')) {
      const r = m.getBoundingClientRect();
      if (r.width && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
    }
    return false;
  }
  function inFeed(post) {
    const ctx = (post.getAttribute('view-context') || '').toLowerCase();
    if (ctx) return ctx.includes('feed');
    return !!post.closest('shreddit-feed') && !/\/comments\//.test(location.pathname);
  }
  function samePost(href, post) {
    if (!href) return false;
    try {
      const id = new URL(href, location.href).pathname.match(/\/comments\/([a-z0-9]+)/i)?.[1];
      return !!id && id === postIdOf(post);
    } catch { return false; }
  }

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v; else node.setAttribute(k, v === true ? '' : v);
    }
    node.append(...children.filter(c => c != null));
    return node;
  }

  const escapeHtml = str => String(str || '').replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));

  function compact(n) {
    n = Number(n) || 0;
    if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}m`;
    if (Math.abs(n) >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
    return String(n);
  }
  function ago(utc) {
    if (!Number.isFinite(utc)) return 'now';
    const sec = Math.max(1, Date.now() / 1000 - utc);
    for (const [size, unit] of [[31536000, 'y'], [2592000, 'mo'], [86400, 'd'], [3600, 'h'], [60, 'm']]) {
      if (sec >= size) return `${Math.floor(sec / size)}${unit}`;
    }
    return 'now';
  }

  // ---- sanitizer (Reddit's HTML is parsed inertly, then reduced to an allowlist) -----------
  const ALLOWED = new Set(['P', 'A', 'EM', 'STRONG', 'B', 'I', 'U', 'DEL', 'S', 'SUP', 'SUB', 'CODE', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'BR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'SPAN', 'DIV', 'IMG', 'FIGURE', 'FIGCAPTION']);
  const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'TEMPLATE', 'NOSCRIPT', 'FORM', 'INPUT', 'TEXTAREA', 'BUTTON', 'SELECT', 'LINK', 'META']);
  const KEEP_ATTR = new Set(['href', 'src', 'alt', 'title', 'colspan', 'rowspan', 'align']);

  function sanitize(markup) {
    const doc = new DOMParser().parseFromString(`<div>${markup || ''}</div>`, 'text/html');
    const root = doc.body.firstElementChild;
    for (const node of [...root.querySelectorAll('*')]) {
      const tag = node.tagName.toUpperCase();
      if (DROP.has(tag)) { node.remove(); continue; }
      if (!ALLOWED.has(tag)) { node.replaceWith(...node.childNodes); continue; }
      const spoiler = node.classList.contains('md-spoiler-text');
      for (const {name} of [...node.attributes]) if (!KEEP_ATTR.has(name)) node.removeAttribute(name);
      if (spoiler) node.className = 'md-spoiler-text';
      if (node.hasAttribute('href')) {
        try {
          const url = new URL(node.getAttribute('href'), location.origin);
          if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) throw 0;
          node.setAttribute('href', url.href);
          if (url.origin !== location.origin) { node.target = '_blank'; node.rel = 'noopener noreferrer'; }
        } catch { node.removeAttribute('href'); }
      }
      if (tag === 'IMG') {
        const src = node.getAttribute('src') || '';
        if (!src.startsWith('https://')) { node.remove(); continue; }
        node.loading = 'lazy';
        node.decoding = 'async';
      }
    }
    const frag = document.createDocumentFragment();
    frag.append(...document.adoptNode(root).childNodes);
    return frag;
  }

  // ---- requests & rate limits -------------------------------------------------------------
  // Every request goes through redditFetch so we can respect Reddit's per-user limits.
  // Things the user clicks always go out; background work (preloading, avatars) is optional
  // and backs off when Reddit says the budget is getting low.
  const PREFETCH_PER_MIN = 15;   // max background preloads per rolling minute
  const LOW_WATER = 20;          // stop background work when fewer requests than this remain
  const rate = {remaining: Infinity, resetAt: 0, pausedUntil: 0};
  const prefetchLog = [];        // timestamps of recent preloads

  class RateLimited extends Error {
    constructor(retryAt) { super('rate limited'); this.retryAt = retryAt; }
  }

  function readRateHeaders(r) {
    const remaining = parseFloat(r.headers.get('x-ratelimit-remaining'));
    const reset = parseFloat(r.headers.get('x-ratelimit-reset')); // seconds until the window resets
    if (Number.isFinite(remaining)) rate.remaining = remaining;
    if (Number.isFinite(reset)) rate.resetAt = Date.now() + reset * 1000;
    if (rate.resetAt && Date.now() > rate.resetAt) rate.remaining = Infinity;
  }

  function backgroundAllowed() {
    const now = Date.now();
    if (now < rate.pausedUntil) return false;
    if (rate.resetAt && now > rate.resetAt) rate.remaining = Infinity;
    return rate.remaining >= LOW_WATER;
  }

  function prefetchAllowed() {
    if (!s.prefetch || !backgroundAllowed()) return false;
    const now = Date.now();
    while (prefetchLog.length && now - prefetchLog[0] > 60000) prefetchLog.shift();
    return prefetchLog.length < PREFETCH_PER_MIN;
  }

  async function redditFetch(url, init = {}, background = false) {
    if (background && !backgroundAllowed()) throw new RateLimited(rate.pausedUntil || rate.resetAt);
    const r = await fetch(url, {credentials: 'include', ...init});
    readRateHeaders(r);
    if (r.status === 429) {
      // Pause background work until Reddit's window resets (at least a minute).
      const retry = parseFloat(r.headers.get('retry-after'));
      const wait = Math.max(60000, Number.isFinite(retry) ? retry * 1000 : 0, rate.resetAt - Date.now());
      rate.pausedUntil = Date.now() + wait;
      rate.remaining = 0;
      throw new RateLimited(rate.pausedUntil);
    }
    return r;
  }

  // ---- data -------------------------------------------------------------------------------
  function load(post, prefetch = false) {
    const id = postIdOf(post);
    if (!id) return Promise.reject(new Error('no id'));
    if (pending.has(id)) return pending.get(id);
    if (prefetch) {
      if (!prefetchAllowed()) return Promise.resolve(null); // skipped, nothing cached
      prefetchLog.push(Date.now());
    }
    const permalink = post.getAttribute('permalink');
    const sort = s.commentSort;
    const p = redditFetch(jsonUrl(permalink, sort), {headers: {accept: 'application/json'}}, prefetch)
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then(json => {
        const mh = json?.[0]?.data?.modhash;
        if (typeof mh === 'string' && mh) listingModhash = mh;
        const d = json?.[0]?.data?.children?.[0]?.data;
        if (!d) throw new Error('unexpected response');
        const cp = !(d.selftext_html || '').trim() ? d.crosspost_parent_list?.[0] : null;
        const crosspost = cp ? {
          sub: cp.subreddit_name_prefixed || (cp.subreddit ? `r/${cp.subreddit}` : ''),
          author: cp.author || '',
          title: cp.title || '',
          permalink: cp.permalink || '',
          html: cp.selftext_html || '',
        } : null;
        return {html: d.selftext_html || '', author: d.author, numComments: d.num_comments || 0,
          permalink: d.permalink || permalink, linkId: d.name || `t3_${id}`, score: d.score, upvoteRatio: d.upvote_ratio,
          locked: !!d.locked, archived: !!d.archived, subreddit: d.subreddit || '', crosspost,
          sorts: {[sort]: json?.[1]?.data?.children || []}, full: true};
      })
      // Fall back to Reddit's own post page markup, unless we're being rate limited.
      .catch(err => { if (err instanceof RateLimited) throw err; return loadFromPage(permalink); })
      .then(data => { resolved.set(id, data); trimCache(); return data; });
    pending.set(id, p);
    p.catch(() => pending.delete(id));
    return p;
  }

  // Drops the least recently opened posts past cacheMax (Map order: oldest first), never an open one.
  function trimCache() {
    if (resolved.size <= cacheMax) return;
    const inUse = new Set([...open.keys()].map(postIdOf));
    for (const id of resolved.keys()) {
      if (resolved.size <= cacheMax) break;
      if (!inUse.has(id)) { resolved.delete(id); pending.delete(id); }
    }
  }

  async function loadFromPage(permalink) {
    const r = await redditFetch(new URL(permalink, location.origin));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
    const body = doc.querySelector('shreddit-post [slot="text-body"] .md, shreddit-post [slot="text-body"]');
    if (!body) throw new Error('no body');
    return {html: body.innerHTML, numComments: Number(doc.querySelector('shreddit-post')?.getAttribute('comment-count')) || 0,
      permalink, sorts: {}, full: false};
  }

  function jsonUrl(permalink, sort) {
    const url = new URL(permalink, location.origin);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}.json`;
    url.search = `?raw_json=1&limit=40&depth=4&sort=${encodeURIComponent(sort)}`;
    return url;
  }

  // Comments in another sort order: one request per post and sort, then cached with the post.
  const sortPending = new Map(); // `${id}:${sort}` -> Promise<children>
  function loadSort(post, sort) {
    const id = postIdOf(post), data = resolved.get(id);
    if (!data) return Promise.reject(new Error('post not loaded'));
    if (data.sorts[sort]) return Promise.resolve(data.sorts[sort]);
    const key = `${id}:${sort}`;
    if (!sortPending.has(key)) {
      sortPending.set(key, redditFetch(jsonUrl(data.permalink, sort), {headers: {accept: 'application/json'}})
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
        .then(json => {
          const list = json?.[1]?.data?.children;
          if (!Array.isArray(list)) throw new Error('unexpected response');
          const pendingPosts = data.pendingPosted?.[sort] || [];
          if (data.pendingPosted) delete data.pendingPosted[sort];
          return (data.sorts[sort] = [...pendingPosts, ...list]);
        })
        .finally(() => sortPending.delete(key)));
    }
    return sortPending.get(key);
  }

  async function getSession(force = false) {
    if (meCache && !force) return meCache;
    const r = await redditFetch(new URL('/api/me.json', location.origin), {headers: {accept: 'application/json'}});
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const json = await r.json();
    const u = json?.data || json?.json?.data || {};
    const modhash = u.modhash || listingModhash || '';
    const name = u.name || '';
    const fullname = u.id ? (u.id.startsWith('t2_') ? u.id : `t2_${u.id}`) : '';
    meCache = {modhash, name, fullname, loggedIn: !!(name && modhash)};
    return meCache;
  }

  async function postComment(thingId, text, retried = false) {
    let me;
    try { me = await getSession(retried); }
    catch (err) {
      if (err instanceof RateLimited) return {ok: false, error: 'Reddit is limiting requests · try again shortly'};
      return {ok: false, error: err?.message || 'Could not reach Reddit'};
    }
    if (!me.loggedIn) return {ok: false, error: 'Log in to Reddit to post a comment.'};
    const body = new URLSearchParams({api_type: 'json', raw_json: '1', thing_id: thingId, text, uh: me.modhash});
    let r;
    try {
      r = await redditFetch(new URL('/api/comment?raw_json=1', location.origin), {
        method: 'POST',
        headers: {'content-type': 'application/x-www-form-urlencoded', 'x-modhash': me.modhash, accept: 'application/json'},
        body: body.toString(),
      });
    } catch (err) {
      if (err instanceof RateLimited) return {ok: false, error: 'Reddit is limiting requests · try again shortly'};
      return {ok: false, error: err?.message || 'Could not post comment.'};
    }
    if (r.status === 403 && !retried) {
      meCache = null;
      return postComment(thingId, text, true);
    }
    if (!r.ok) return {ok: false, error: `Could not post comment (HTTP ${r.status})`};
    const json = await r.json();
    const errors = json?.json?.errors;
    if (Array.isArray(errors) && errors.length) {
      return {ok: false, error: errors[0][1] || errors[0][0] || 'Could not post comment.'};
    }
    const thing = json?.json?.data?.things?.[0];
    const raw = thing?.kind === 't1' && thing.data ? thing.data : null;
    const rawId = raw?.id || raw?.name || `tmp_${Date.now()}`;
    const id = String(rawId).replace(/^t1_/, '');
    const name = raw?.name || (String(rawId).startsWith('t1_') ? String(rawId) : `t1_${id}`);
    const rawUtc = raw?.created_utc != null && raw.created_utc !== '' ? Number(raw.created_utc) : NaN;
    const createdUtc = Number.isFinite(rawUtc) && rawUtc > 0 ? rawUtc : Math.floor(Date.now() / 1000);
    const rawScore = raw?.score != null && raw.score !== '' ? Number(raw.score) : NaN;
    const score = Number.isFinite(rawScore) ? rawScore : 1;
    let bodyHtml = raw?.body_html || raw?.contentHTML || '';
    if (typeof bodyHtml === 'string' && /^\s*&lt;div\b/i.test(bodyHtml)) {
      bodyHtml = new DOMParser().parseFromString(bodyHtml, 'text/html').documentElement.textContent || '';
    }
    if (!bodyHtml) bodyHtml = `<div class="md"><p>${escapeHtml(text).replace(/\r?\n/g, '<br>')}</p></div>`;
    return {
      ok: true,
      comment: {
        kind: 't1',
        data: {
          ...(raw || {}),
          id,
          name,
          author: raw?.author || me.name,
          author_fullname: raw?.author_fullname || me.fullname,
          score,
          created_utc: createdUtc,
          body_html: bodyHtml,
          permalink: raw?.permalink || '',
          replies: raw?.replies || '',
        },
      },
    };
  }

  // "N more replies": fetch the hidden comments and rebuild their tree from parent_id.
  async function fetchMore(data, sort, ids) {
    const url = new URL('/api/morechildren.json', location.origin);
    url.search = `?api_type=json&raw_json=1&limit_children=false&link_id=${data.linkId}&sort=${encodeURIComponent(sort)}&children=${ids.join(',')}`;
    const r = await redditFetch(url, {headers: {accept: 'application/json'}});
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const things = (await r.json())?.json?.data?.things;
    if (!Array.isArray(things)) throw new Error('unexpected response');
    // Two passes, so a reply listed before its parent still lands under it.
    const nodes = things.map(t => ({kind: t.kind, data: {...t.data, replies: {data: {children: []}}}}));
    const byName = new Map(nodes.filter(n => n.kind === 't1' && n.data.name).map(n => [n.data.name, n]));
    const roots = [];
    for (const n of nodes) (byName.get(n.data.parent_id)?.data.replies.data.children ?? roots).push(n);
    return roots;
  }

  // ---- rendering --------------------------------------------------------------------------
  function skeleton() {
    return el('div', {class: 'rf-acc-skel', 'aria-busy': 'true'},
      ...[92, 100, 96, 70].map(w => el('div', {class: 'rf-skel', style: `width:${w}%`})));
  }

  function renderBody(panel, data, post) {
    let body = el('div', {class: 'rf-acc-body rf-md'});
    if (data.html.trim()) body.append(sanitize(data.html));
    else if (data.crosspost?.html?.trim()) {
      const xpLink = data.crosspost.permalink
        ? el('a', {href: new URL(data.crosspost.permalink, location.origin).href}, data.crosspost.sub || 'original post')
        : (data.crosspost.sub || 'original post');
      body.append(
        el('p', {class: 'rf-acc-xpost'}, 'Crossposted from ', xpLink, data.crosspost.author ? ` by u/${data.crosspost.author}` : ''),
        sanitize(data.crosspost.html));
    }
    else if (isTextPost(post)) body.append(el('p', {class: 'rf-acc-empty'}, 'This post has no body text.'));
    else body = null; // media/link posts already show their content in the card
    const sub = data.subreddit || (post.getAttribute('subreddit-prefixed-name') || '').replace(/^r\//i, '');
    const canMute = !!(sub || (data.author && data.author !== '[deleted]'));
    const readApi = globalThis.RedditFlexRead;
    const isRead = !!(s.enabled && s.markRead && readApi?.isRead(post));
    const actions = el('div', {class: 'rf-acc-actions'},
      (data.numComments || (data.full && !data.locked && !data.archived))
        ? el('button', {type: 'button', class: 'rf-acc-btn', 'data-rf': 'comments'}, data.numComments ? `💬 ${compact(data.numComments)} comments` : '💬 Comment')
        : null,
      el('a', {class: 'rf-acc-btn', href: new URL(data.permalink, location.origin).href, 'data-rf': 'thread'}, 'Open thread ↗'),
      el('button', {type: 'button', class: 'rf-acc-btn', 'data-rf': 'collapse'}, 'Collapse ▴'),
      canMute ? el('button', {type: 'button', class: 'rf-acc-btn', 'data-rf': 'quick-mute', 'aria-expanded': 'false', title: 'Quick-filter this subreddit or author'}, 'Mute…') : null,
      isRead ? el('button', {type: 'button', class: 'rf-acc-btn', 'data-rf': 'mark-unread'}, 'Mark unread') : null,
      (s.enabled && s.markRead) ? el('button', {type: 'button', class: 'rf-acc-btn', 'data-rf': 'mark-above'}, 'Mark above read') : null,
      Number.isFinite(data.upvoteRatio) ? el('span', {class: 'rf-acc-stat', title: 'Score · share of votes that are upvotes'},
        `▲ ${compact(data.score)} · ${Math.round(data.upvoteRatio * 100)}% upvoted`) : null);
    panel.replaceChildren(...[body, actions].filter(Boolean));
    const st = open.get(post);
    if (st && (st.comments || s.autoComments)) showComments(post, false);
  }

  function renderError(panel, post, err) {
    const secs = err instanceof RateLimited ? Math.max(5, Math.ceil((err.retryAt - Date.now()) / 1000)) : 0;
    const msg = secs ? `Reddit is limiting requests right now. Try again in about ${secs > 90 ? `${Math.ceil(secs / 60)} min` : `${secs}s`}, or ` : 'Couldn’t load this post. ';
    panel.replaceChildren(el('div', {class: 'rf-acc-body rf-acc-empty'}, msg,
      el('a', {href: new URL(post.getAttribute('permalink'), location.origin).href}, secs ? 'open the full post →' : 'Open it instead →')));
  }

  // Avatars: an initial on a colour picked from the name, upgraded to the real picture once
  // one batched request for everyone in the thread comes back.
  const avatarCache = new Map(); // t2_ id -> image URL ('' = none)
  function avatar(name, uid) {
    let hue = 0;
    for (const ch of name || '?') hue = (hue * 31 + ch.charCodeAt(0)) % 360;
    const node = el('span', {class: 'rf-c-avatar', 'data-uid': uid || null, 'data-rf': 'toggle-comment', style: `--rf-hue:${hue}`, title: 'Collapse'},
      (name || '?').replace(/^[-_]+/, '').charAt(0).toUpperCase() || '?');
    const url = uid && avatarCache.get(uid);
    if (url) setAvatar(node, url);
    return node;
  }
  function setAvatar(node, url) {
    const img = new Image();
    img.alt = '';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.onload = () => node.replaceChildren(img);
    img.src = url;
  }
  async function loadAvatars(root) {
    const nodes = [...root.querySelectorAll('.rf-c-avatar[data-uid]')];
    const missing = [...new Set(nodes.map(n => n.dataset.uid))].filter(id => /^t2_[a-z0-9]+$/i.test(id) && !avatarCache.has(id));
    for (let i = 0; i < missing.length; i += 100) {
      const ids = missing.slice(i, i + 100);
      if (!backgroundAllowed()) break; // initials are fine; don't spend the user's budget
      ids.forEach(id => avatarCache.set(id, ''));
      try {
        const r = await redditFetch(`${location.origin}/api/user_data_by_account_ids.json?ids=${ids.join(',')}`, {}, true);
        if (!r.ok) continue;
        const json = await r.json();
        for (const [id, u] of Object.entries(json || {})) {
          const src = String(u?.profile_img || '').replace(/&amp;/g, '&');
          if (src.startsWith('https://')) avatarCache.set(id, src);
        }
      } catch {}
    }
    for (const n of nodes) { const url = avatarCache.get(n.dataset.uid); if (url && !n.querySelector('img')) setAvatar(n, url); }
  }

  function renderCommentMedia(body, meta) {
    if (!meta || typeof meta !== 'object') return;
    for (const [id, item] of Object.entries(meta)) {
      if (item?.status && item.status !== 'valid') continue;
      const raw = String(item?.s?.gif || item?.s?.u || item?.p?.at(-1)?.u || '').replace(/&amp;/g, '&');
      if (!raw) continue;
      let url;
      try {
        url = new URL(raw);
        if (url.protocol !== 'https:' || !COMMENT_MEDIA_HOST.test(url.hostname)) continue;
      } catch { continue; }
      const img = el('img', {
        src: url.href,
        alt: item?.e === 'AnimatedImage' ? 'GIF' : 'Image',
        loading: 'lazy',
        decoding: 'async',
        referrerpolicy: 'no-referrer',
        'data-rf': 'zoom-media',
      });
      const fig = el('figure', {class: 'rf-c-media'}, img);
      const link = [...body.querySelectorAll('a[href]')].find(a => {
        const h = a.getAttribute('href') || '';
        return h.includes(id) || h.replace(/&amp;/g, '&') === raw;
      });
      if (link) link.replaceWith(fig);
      else body.append(fig);
    }
  }

  function makeComposer({placeholder, submitLabel, onSubmit, onCancel, root = false}) {
    const hintText = /Mac|iPhone|iPad|iPod/i.test(globalThis.navigator?.platform || '') ? 'Cmd+Enter to submit' : 'Ctrl+Enter to submit';
    const textarea = el('textarea', {class: 'rf-compose-input', rows: root ? '2' : '3', placeholder, 'aria-label': placeholder});
    const submitBtn = el('button', {type: 'submit', class: 'rf-acc-btn rf-compose-submit', 'data-rf': 'compose-submit'}, submitLabel);
    const cancelBtn = el('button', {type: 'button', class: 'rf-acc-btn rf-compose-cancel', 'data-rf': 'compose-cancel'}, 'Cancel');
    const hint = el('span', {class: 'rf-compose-hint'}, hintText);
    const bar = el('div', {class: 'rf-compose-bar'}, submitBtn, cancelBtn, hint);
    const errEl = el('p', {class: 'rf-compose-err', role: 'alert', hidden: true});
    const form = el('form', {class: `rf-compose ${root ? 'rf-compose-root rf-compose-compact' : 'rf-compose-reply'}`}, textarea, bar, errEl);

    const showErr = msg => {
      if (root) form.classList.remove('rf-compose-compact');
      errEl.textContent = msg;
      errEl.hidden = false;
    };
    const clearErr = () => { errEl.textContent = ''; errEl.hidden = true; };
    const cancel = () => {
      clearErr();
      if (root) {
        textarea.value = '';
        textarea.blur();
        form.classList.add('rf-compose-compact');
      } else {
        onCancel?.();
      }
    };
    const submit = async () => {
      const text = textarea.value.trim();
      if (!text) { showErr('Write a comment first.'); textarea.focus(); return; }
      if (submitBtn.disabled) return;
      clearErr();
      if (root) form.classList.remove('rf-compose-compact');
      textarea.disabled = true;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Posting…';
      try {
        const res = await onSubmit(text);
        if (res?.ok) {
          textarea.value = '';
          if (root) form.classList.add('rf-compose-compact');
        } else {
          showErr(res?.error || 'Could not post comment.');
        }
      } catch (e) {
        showErr(e?.message || 'Could not post comment.');
      } finally {
        textarea.disabled = false;
        submitBtn.disabled = false;
        submitBtn.textContent = submitLabel;
        if (root && textarea.value.trim()) form.classList.remove('rf-compose-compact');
      }
    };

    textarea.addEventListener('focus', () => { if (root) form.classList.remove('rf-compose-compact'); });
    textarea.addEventListener('input', () => {
      clearErr();
      if (root && textarea.value.trim()) form.classList.remove('rf-compose-compact');
    });
    const untrusted = e => /^https?:$/.test(location.protocol) && !e.isTrusted;
    form.addEventListener('keydown', e => {
      if (e.target === textarea && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        if (untrusted(e)) return;
        e.preventDefault(); e.stopPropagation(); submit();
      } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    });
    form.addEventListener('submit', e => {
      e.preventDefault();
      if (untrusted(e)) return;
      submit();
    });
    composeActions.set(form, {submit, cancel, untrusted});
    if (!root) setTimeout(() => textarea.focus(), 0);
    return form;
  }

  // ctx: {data, post}. Replies deeper than 4 levels link to the thread instead.
  function renderComment(c, depth, ctx) {
    const {data} = ctx, permalink = data.permalink;
    if (c.kind === 'more') {
      const n = c.data?.count || 0, ids = c.data?.children || [];
      const parentId = c.data?.parent_id || '';
      if (!ids.length) {
        // An empty "more" means the thread continues on its own page.
        if (!parentId.startsWith('t1_')) return null;
        const href = new URL(`${permalink.replace(/\/?$/, '/')}${parentId.slice(3)}/`, location.origin).href;
        return el('div', {class: 'rf-c rf-c-moreitem'}, el('a', {class: 'rf-c-more', href}, 'Continue thread →'));
      }
      const count = Math.max(n, ids.length);
      const noun = parentId.startsWith('t1_') ? (count === 1 ? 'reply' : 'replies') : (count === 1 ? 'comment' : 'comments');
      const btn = el('button', {type: 'button', class: 'rf-c-more', 'data-rf': 'more'}, `${count} more ${noun}`);
      const item = el('div', {class: 'rf-c rf-c-moreitem'}, btn);
      moreActions.set(btn, () => loadMore(item, btn, c.data, depth, ctx));
      return item;
    }
    if (c.kind !== 't1') return null;
    const d = c.data;
    const author = d.author === '[deleted]'
      ? el('span', {class: 'rf-c-author'}, '[deleted]')
      : el('a', {class: 'rf-c-author', href: `/user/${encodeURIComponent(d.author)}/`}, d.author);
    const createdUtc = d.created_utc != null && d.created_utc !== '' ? Number(d.created_utc) : NaN;
    const hasTime = Number.isFinite(createdUtc) && createdUtc > 0;
    const timeEl = el('time', {datetime: hasTime ? new Date(createdUtc * 1000).toISOString() : null}, hasTime ? ago(createdUtc) : 'now');
    const timeNode = d.permalink ? el('a', {class: 'rf-c-time', href: new URL(d.permalink, location.origin).href, title: 'Permalink to comment'}, timeEl) : timeEl;
    const flair = d.author_flair_text && String(d.author_flair_text).trim();
    const head = el('div', {class: 'rf-c-head', 'data-rf': 'comment-head'},
      avatar(d.author, d.author_fullname),
      author,
      d.author === data.author ? el('span', {class: 'rf-c-op'}, 'OP') : null,
      d.distinguished === 'moderator' ? el('span', {class: 'rf-c-mod'}, 'MOD') : null,
      d.distinguished === 'admin' ? el('span', {class: 'rf-c-admin'}, 'ADMIN') : null,
      flair ? el('span', {class: 'rf-c-flair'}, flair) : null,
      d.stickied ? el('span', {class: 'rf-c-pin'}, 'pinned') : null,
      el('span', {}, '·'),
      el('span', {}, `▲ ${d.score_hidden ? '•' : compact(d.score)}`),
      el('span', {}, '·'),
      timeNode,
      d.edited ? el('span', {class: 'rf-c-edited', title: typeof d.edited === 'number' && Number.isFinite(d.edited) ? `Edited ${new Date(d.edited * 1000).toLocaleString()}` : 'Edited'}, '(edited)') : null,
      el('span', {class: 'rf-c-count', 'data-rf': 'toggle-comment'}));
    const body = el('div', {class: 'rf-c-body rf-md'});
    body.append(sanitize(d.body_html || ''));
    renderCommentMedia(body, d.media_metadata);
    const canReply = data.full && !data.locked && !data.archived && d.author !== '[deleted]' && d.name;
    const foot = canReply ? el('div', {class: 'rf-c-foot'}, el('button', {type: 'button', class: 'rf-c-act', 'data-rf': 'reply', 'aria-expanded': 'false'}, 'Reply')) : null;
    const main = el('div', {class: 'rf-c-main'}, body, foot);
    const kids = el('div', {class: 'rf-c-kids'});
    const replies = d.replies?.data?.children || [];
    if (depth < 4) for (const r of replies) { const n = renderComment(r, depth + 1, ctx); if (n) kids.append(n); }
    else if (replies.length) kids.append(el('div', {class: 'rf-c rf-c-moreitem'}, el('a', {class: 'rf-c-more', href: new URL(d.permalink, location.origin).href}, 'Continue thread →')));
    // data-tone colours the thread lines by depth (cycling) when that option is on.
    const node = el('div', {class: 'rf-c', 'data-depth': depth, 'data-tone': depth % 5, 'data-author': d.author, 'data-rf-own': c._own ? '1' : null},
      el('button', {type: 'button', class: 'rf-c-line', 'data-rf': 'toggle-comment', 'aria-label': 'Collapse thread', title: 'Collapse thread'}),
      head, el('div', {class: 'rf-c-content'}, main, kids.childElementCount ? kids : null));
    commentMeta.set(node, {d, depth, ctx});
    recount(node);
    const filtered = filter.comment({text: body.textContent, author: d.author});
    if (filtered) node.dataset.rfFiltered = filtered;
    if (filtered || (s.collapseAutoMod && d.author === 'AutoModerator')) setCollapsed(node, true);
    return node;
  }

  function recount(c) {
    c.dataset.count = String(1 + c.querySelectorAll('.rf-c:not(.rf-c-moreitem)').length);
    if (c.classList.contains('rf-collapsed')) setCollapsed(c, true); // refresh the "+N hidden" label
  }

  async function loadMore(item, btn, more, depth, ctx) {
    if (btn.disabled) return;
    const st = open.get(ctx.post);
    const ids = more.children.slice(0, MORE_BATCH), rest = more.children.slice(MORE_BATCH);
    btn.disabled = true;
    btn.textContent = 'Loading…';
    try {
      const roots = await fetchMore(ctx.data, st?.sort || s.commentSort, ids);
      if (!item.isConnected) return;
      const nodes = roots.map(c => renderComment(c, depth, ctx)).filter(Boolean);
      if (rest.length) {
        const left = renderComment({kind: 'more', data: {...more, children: rest, count: Math.max(rest.length, (more.count || 0) - ids.length)}}, depth, ctx);
        if (left) nodes.push(left);
      }
      if (!nodes.length) { btn.textContent = 'No more replies to show'; return; } // stays disabled
      const box = item.closest('.rf-acc-comments'), parent = item.parentElement;
      item.replaceWith(...nodes);
      for (let c = parent?.closest('.rf-c'); c; c = c.parentElement?.closest('.rf-c')) recount(c);
      applyCommentFilter(ctx.post);
      if (box) loadAvatars(box);
    } catch (err) {
      if (!item.isConnected) return;
      btn.disabled = false;
      btn.textContent = err instanceof RateLimited ? 'Reddit is limiting requests · try again shortly' : 'Couldn’t load replies · try again';
    }
  }

  // Top-level comments come in pages of TOP_LEVEL. After the last page comes Reddit's own "more".
  // (comments: the top-level t1s; stubs: Reddit's own top-level "more" items.)
  function appendTopLevel(wrap, comments, stubs, from, ctx) {
    const add = n => { if (n) wrap.insertBefore(n, wrap.querySelector(':scope > .rf-acc-all')); };
    for (const c of comments.slice(from, from + TOP_LEVEL)) add(renderComment(c, 0, ctx));
    const left = comments.length - from - TOP_LEVEL;
    if (left <= 0) { for (const c of stubs) add(renderComment(c, 0, ctx)); return; }
    const btn = el('button', {type: 'button', class: 'rf-c-more', 'data-rf': 'more'}, `Show ${Math.min(TOP_LEVEL, left)} more comments`);
    const item = el('div', {class: 'rf-c rf-c-moreitem'}, btn);
    moreActions.set(btn, () => { item.remove(); appendTopLevel(wrap, comments, stubs, from + TOP_LEVEL, ctx); loadAvatars(wrap); });
    add(item);
  }

  function applyCommentFilter(post) {
    const st = open.get(post), data = resolved.get(postIdOf(post));
    const wrap = st?.panel.querySelector('.rf-acc-comments');
    if (!st || !data || !wrap) return;
    wrap.querySelector('.rf-acc-nomatch')?.remove();
    wrap.querySelector('.rf-acc-filter-note')?.remove();
    const nodes = [...wrap.querySelectorAll('.rf-c:not(.rf-c-moreitem)')];
    const moreNodes = [...wrap.querySelectorAll('.rf-c-moreitem')];
    const active = !!(st.opOnly || st.query);
    const clr = st.panel.querySelector('[data-rf="clear-search"]');
    if (clr) clr.hidden = !st.query;
    if (!active) {
      for (const c of nodes) c.classList.remove('rf-c-hidden', 'rf-c-context');
      for (const m of moreNodes) m.classList.remove('rf-c-hidden');
      return;
    }
    const matches = new Set();
    for (const c of nodes) {
      if (c.dataset.rfOwn === '1') { matches.add(c); continue; }
      const authorOk = !st.opOnly || c.dataset.author === data.author;
      const bodyText = c.querySelector(':scope > .rf-c-content .rf-c-body')?.textContent || '';
      const queryOk = !st.query || bodyText.toLowerCase().includes(st.query) || (c.dataset.author || '').toLowerCase().includes(st.query);
      if (authorOk && queryOk) matches.add(c);
    }
    const keep = new Set(matches);
    for (const c of matches) {
      for (let p = c.parentElement?.closest('.rf-c'); p; p = p.parentElement?.closest('.rf-c')) {
        keep.add(p);
        if (p.classList.contains('rf-collapsed')) setCollapsed(p, false);
      }
    }
    for (const c of nodes) {
      const kept = keep.has(c);
      c.classList.toggle('rf-c-hidden', !kept);
      c.classList.toggle('rf-c-context', kept && !matches.has(c));
    }
    for (const m of moreNodes) m.classList.add('rf-c-hidden');
    if (!matches.size) {
      const msg = el('p', {class: 'rf-acc-empty rf-acc-nomatch'}, 'No matching comments in loaded replies.');
      const root = wrap.querySelector(':scope > .rf-compose-root');
      if (root) root.after(msg);
      else wrap.prepend(msg);
    } else if (moreNodes.length) {
      const note = el('p', {class: 'rf-acc-empty rf-acc-filter-note'}, `${matches.size} ${matches.size === 1 ? 'match' : 'matches'} in loaded comments.`);
      const root = wrap.querySelector(':scope > .rf-compose-root');
      if (root) root.after(note);
      else wrap.prepend(note);
    }
  }

  function renderList(wrap, list, post) {
    const st = open.get(post), data = resolved.get(postIdOf(post));
    wrap.replaceChildren();
    let rootComposer = null;
    if (data.locked || data.archived) {
      wrap.append(el('p', {class: 'rf-compose-note'}, data.locked
        ? 'This thread is locked — new comments cannot be posted.'
        : 'This thread is archived — new comments cannot be posted.'));
    } else if (data.full) {
      rootComposer = makeComposer({
        root: true,
        placeholder: 'Add a comment…',
        submitLabel: 'Comment',
        onSubmit: async text => {
          const targetSort = st?.sort || s.commentSort;
          const res = await postComment(data.linkId, text);
          if (!res.ok) return res;
          if (!res.comment.data.permalink && data.permalink && res.comment.data.id && !res.comment.data.id.startsWith('tmp_')) {
            res.comment.data.permalink = `${data.permalink.replace(/\/?$/, '/')}${res.comment.data.id}/`;
          }
          res.comment._own = true;
          if (Array.isArray(data.sorts[targetSort])) data.sorts[targetSort].unshift(res.comment);
          else {
            data.pendingPosted ||= {};
            (data.pendingPosted[targetSort] ||= []).unshift(res.comment);
          }
          data.numComments = (data.numComments || 0) + 1;
          if ((st?.sort || s.commentSort) !== targetSort || !wrap.isConnected || wrap.querySelector('.rf-acc-skel')) return res;
          wrap.querySelector('.rf-acc-empty:not(.rf-acc-nomatch)')?.remove();
          const allLink = wrap.querySelector(':scope > .rf-acc-all');
          if (allLink) allLink.textContent = `Open the full thread (${compact(data.numComments)}) ↗`;
          const rendered = renderComment(res.comment, 0, {data, post});
          if (rendered) {
            if (rootComposer?.isConnected) rootComposer.after(rendered);
            else wrap.prepend(rendered);
            applyCommentFilter(post);
            loadAvatars(wrap);
          }
          return res;
        },
      });
      wrap.append(rootComposer);
    }
    if (!list.some(c => c.kind === 't1')) { wrap.append(el('p', {class: 'rf-acc-empty'}, 'No comments yet.')); return; }
    wrap.append(el('a', {class: 'rf-acc-btn rf-acc-all', href: new URL(data.permalink, location.origin).href}, `Open the full thread (${compact(data.numComments)}) ↗`));
    appendTopLevel(wrap, list.filter(c => c.kind === 't1'), list.filter(c => c.kind !== 't1'), 0, {data, post});
    applyCommentFilter(post);
    loadAvatars(wrap);
  }

  // Fills the comment box for the panel's current sort, fetching that sort if needed.
  function fillComments(post, wrap) {
    const st = open.get(post), data = resolved.get(postIdOf(post));
    if (!st || !data) return;
    const sort = st.sort;
    if (data.sorts[sort]) { renderList(wrap, data.sorts[sort], post); return; }
    wrap.replaceChildren(skeleton());
    const current = () => open.get(post) === st && st.sort === sort && wrap.isConnected;
    loadSort(post, sort).then(
      list => { if (current()) morph(wrap, true, () => renderList(wrap, list, post)); },
      err => {
        if (!current()) return;
        const secs = err instanceof RateLimited ? Math.max(5, Math.ceil((err.retryAt - Date.now()) / 1000)) : 0;
        wrap.replaceChildren(el('p', {class: 'rf-acc-empty'}, secs ? `Reddit is limiting requests right now. Try again in about ${secs}s.` : 'Couldn’t load comments in this order.'));
      });
  }

  function sortSelect(value) {
    const sel = el('select', {class: 'rf-acc-btn rf-acc-sort', 'data-rf': 'sort', 'aria-label': 'Sort comments', title: 'Sort comments'});
    for (const [v, label] of SORTS) sel.append(el('option', {value: v, selected: v === value}, label));
    return sel;
  }

  function showComments(post, animate = true) {
    const st = open.get(post);
    if (!st) return;
    st.comments = true;
    const data = resolved.get(postIdOf(post));
    if (!data || st.panel.querySelector('.rf-acc-comments')) return;
    morph(st.panel, animate, () => {
      const wrap = el('div', {class: 'rf-acc-comments'});
      st.panel.append(wrap, el('div', {class: 'rf-acc-grip', role: 'separator', tabindex: '0', 'aria-orientation': 'horizontal',
        'aria-valuemin': MIN_H, 'aria-valuemax': MAX_H, 'aria-valuenow': s.commentsHeight,
        'aria-label': 'Resize comments', title: 'Drag to resize comments · double-click to reset'}));
      if (data.full) fillComments(post, wrap);
      else wrap.append(el('a', {class: 'rf-c-more', href: new URL(data.permalink, location.origin).href}, 'Open the thread to read comments →'));
      st.panel.querySelector('[data-rf="comments"]')?.replaceWith(
        el('button', {type: 'button', class: 'rf-acc-btn', 'data-rf': 'hide-comments'}, 'Hide comments'),
        data.full ? sortSelect(st.sort) : '',
        data.full ? el('button', {type: 'button', class: `rf-acc-btn rf-acc-op${st.opOnly ? ' rf-on' : ''}`, 'data-rf': 'op-only', 'aria-pressed': String(!!st.opOnly), title: 'Show only OP’s comments'}, 'OP only') : '',
        data.full ? el('span', {class: 'rf-acc-search-wrap'},
          el('input', {type: 'text', class: 'rf-acc-search', 'data-rf': 'comment-search', placeholder: 'Filter comments…', 'aria-label': 'Filter comments', value: st.query || ''}),
          el('button', {type: 'button', class: 'rf-acc-search-clear', 'data-rf': 'clear-search', 'aria-label': 'Clear comment filter', title: 'Clear filter', hidden: !st.query}, '×')) : '');
    });
  }

  function toggleComment(c) {
    if (c.dataset.animating) return;
    const collapsing = !c.classList.contains('rf-collapsed');
    const setState = () => setCollapsed(c, collapsing);
    const h0 = c.getBoundingClientRect().height;
    c.dataset.animating = '1';
    let done;
    if (collapsing) {
      // Shrink to just the header row with replies still visible, then hide them.
      const head = c.querySelector(':scope > .rf-c-head');
      const h1 = head.getBoundingClientRect().bottom - c.getBoundingClientRect().top;
      done = animateHeight(c, h0, h1, true).then(setState);
    } else {
      setState();
      done = animateHeight(c, h0, c.getBoundingClientRect().height, true);
    }
    done.finally(() => delete c.dataset.animating);
    // Keep the collapsed comment's header in view inside the comment box.
    const box = c.closest('.rf-acc-comments');
    if (collapsing && box) {
      const top = c.getBoundingClientRect().top - box.getBoundingClientRect().top;
      if (top < 0) box.scrollBy({top: top - 8, behavior: reduceMotion.matches ? 'auto' : 'smooth'});
    }
  }

  function setCollapsed(c, collapsed) {
    const n = Number(c.dataset.count) || 1;
    c.classList.toggle('rf-collapsed', collapsed);
    const hidden = n > 1 ? `+${n - 1} hidden` : 'hidden';
    c.querySelector(':scope > .rf-c-head .rf-c-count').textContent = !collapsed ? ''
      : c.dataset.rfFiltered ? `filtered${n > 1 ? ` · +${n - 1} hidden` : ''}` : hidden;
    c.querySelector(':scope > .rf-c-head .rf-c-avatar')?.setAttribute('title', collapsed ? 'Expand' : 'Collapse');
  }

  function hideComments(post) {
    const st = open.get(post);
    if (!st) return;
    st.comments = false;
    st.opOnly = false;
    st.query = '';
    const data = resolved.get(postIdOf(post));
    morph(st.panel, true, () => {
      st.panel.querySelector('.rf-acc-comments')?.remove();
      st.panel.querySelector('.rf-acc-grip')?.remove();
      st.panel.querySelector('.rf-acc-sort')?.remove();
      st.panel.querySelector('.rf-acc-op')?.remove();
      st.panel.querySelector('.rf-acc-search-wrap')?.remove();
      st.panel.querySelector('.rf-acc-search')?.remove();
      const hideBtn = st.panel.querySelector('[data-rf="hide-comments"]');
      if (hideBtn) {
        if (data?.numComments || (data?.full && !data?.locked && !data?.archived)) {
          hideBtn.replaceWith(el('button', {type: 'button', class: 'rf-acc-btn', 'data-rf': 'comments'},
            data.numComments ? `💬 ${compact(data.numComments)} comments` : '💬 Comment'));
        } else {
          hideBtn.remove();
        }
      }
    });
  }

  // ---- animation --------------------------------------------------------------------------
  // clipY: clip only vertically, so thread lines drawn outside the box stay visible.
  function animateHeight(node, from, to, clipY) {
    for (const a of node.getAnimations()) a.cancel();
    if (reduceMotion.matches || Math.abs(to - from) < 2) return Promise.resolve();
    if (clipY) node.style.clipPath = 'inset(0 -200px 0 -200px)'; else node.style.overflow = 'hidden';
    const duration = Math.min(460, 180 + Math.abs(to - from) * 0.22);
    const anim = node.animate([{height: `${from}px`}, {height: `${to}px`}], {duration, easing: 'cubic-bezier(.22,.8,.24,1)'});
    // `finished` only settles on a rendered frame, which never comes in a hidden tab; a timer
    // guarantees cleanup (and collapse/removal) still happens.
    const timer = new Promise(resolve => setTimeout(resolve, duration + 60));
    return Promise.race([anim.finished.catch(() => {}), timer])
      .finally(() => { node.style.overflow = ''; node.style.clipPath = ''; });
  }

  function morph(node, animate, change) {
    const h0 = node.getBoundingClientRect().height;
    change();
    if (animate) animateHeight(node, h0, node.getBoundingClientRect().height);
  }

  // ---- open / close -----------------------------------------------------------------------
  function expand(post, withComments) {
    const id = postIdOf(post);
    if (!id || !post.getAttribute('permalink')) return false;
    if (s.singleAccordion) {
      for (const p of [...open.keys()]) if (p !== post) collapse(p);
    }
    const text = isTextPost(post);
    if (!text) withComments = true;
    const snippet = text ? post.querySelector(':scope > [slot="text-body"]:not(.rf-acc)') : null;
    const h0 = snippet ? snippet.getBoundingClientRect().height : 0;
    const panel = el('div', {class: 'rf-acc', slot: 'text-body', role: 'region', 'aria-label': text ? 'Post text' : 'Comments'});
    const anchor = snippet || post.querySelector(':scope > [slot="title"]');
    if (anchor) anchor.after(panel);
    else post.append(panel);
    // Comments for media/link posts go under the whole card (below the image and action bar).
    // Text panels fall back there too if the card's shadow DOM has nowhere to show them.
    if (!text || (post.shadowRoot && !panel.assignedSlot)) {
      panel.removeAttribute('slot');
      panel.classList.add('rf-acc-outside');
      post.after(panel);
    }
    open.set(post, {panel, snippet, h0, comments: !!withComments, sort: s.commentSort, opOnly: false, query: ''});
    post.setAttribute('data-rf-open', '');
    if (snippet) snippet.style.setProperty('display', 'none', 'important');

    const cached = resolved.get(id);
    if (cached) {
      resolved.delete(id); resolved.set(id, cached); // now the most recently opened
      renderBody(panel, cached, post);
    } else panel.append(skeleton());
    animateHeight(panel, h0, panel.getBoundingClientRect().height);

    if (!cached) {
      load(post).then(
        data => { if (open.get(post)?.panel === panel) morph(panel, true, () => renderBody(panel, data, post)); },
        err => { if (open.get(post)?.panel === panel) morph(panel, true, () => renderError(panel, post, err)); });
    }
    return true;
  }

  function collapse(post) {
    const st = open.get(post);
    if (!st) return;
    open.delete(post);
    const {panel, snippet, h0} = st;
    const top = post.getBoundingClientRect().top, hb = RF.headerBottom();
    if (top < hb) scrollBy({top: top - hb - 12, behavior: reduceMotion.matches ? 'auto' : 'smooth'});
    animateHeight(panel, panel.getBoundingClientRect().height, h0).then(() => {
      panel.remove();
      if (!open.has(post)) {
        snippet?.style.removeProperty('display');
        post.removeAttribute('data-rf-open');
      }
    });
  }

  function collapseAll() { for (const post of [...open.keys()]) collapse(post); }

  // ---- events -----------------------------------------------------------------------------
  // Window capture runs before Reddit's own card navigation.
  addEventListener('click', e => {
    if (!s.enabled || !s.accordion || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const path = e.composedPath();

    const panel = path.find(n => isElement(n) && n.classList.contains('rf-acc'));
    if (panel) { onPanelClick(e, path, panel); return; }

    const post = path.find(n => isElement(n) && n.tagName === 'SHREDDIT-POST');
    if (!post || !eligible(post) || !inFeed(post)) return;
    const sel = getSelection();
    if (sel && !sel.isCollapsed && post.contains(sel.anchorNode)) return; // user is selecting text

    let comments = false;
    for (const n of path) {
      if (n === post) break;
      if (!isElement(n)) continue;
      if (n.tagName === 'A') {
        if (!samePost(n.getAttribute('href'), post)) return; // author, subreddit, external links
        const slot = n.getAttribute('slot');
        if (slot !== 'title' && slot !== 'full-post-link' && !n.id?.startsWith('post-title')) comments = true;
        continue;
      }
      if (n.matches('button,input,textarea,select,label,video,img,faceplate-img,[slot="thumbnail"],[role="button"],[role="menu"],[role="menuitem"],faceplate-dropdown-menu,shreddit-post-overflow-menu,award-button,shreddit-post-share-button,shreddit-player,shreddit-player-2,gallery-carousel,[slot="post-media-container"]')) {
        if (n.matches('[name="comments-action-button"],[data-post-click-location="comments-button"]')) { comments = true; continue; }
        return;
      }
    }
    if (!comments && onMedia(post, e.clientX, e.clientY)) return; // image viewer, video controls

    e.preventDefault();
    e.stopImmediatePropagation();
    if (open.has(post)) {
      if (comments && !open.get(post).comments) showComments(post);
      else collapse(post);
    } else {
      expand(post, comments);
    }
  }, true);

  function onPanelClick(e, path, panel) {
    const post = [...open.keys()].find(p => open.get(p).panel === panel);
    const link = path.find(n => isElement(n) && n.tagName === 'A');
    if (link) { e.stopImmediatePropagation(); return; } // let the link navigate normally
    e.stopImmediatePropagation();
    const spoiler = path.find(n => isElement(n) && n.classList.contains('md-spoiler-text'));
    if (spoiler) { spoiler.classList.toggle('rf-revealed'); return; }
    const action = path.find(n => isElement(n) && n.dataset?.rf)?.dataset.rf;
    if (!post || !action) return;
    if (action === 'collapse') collapse(post);
    else if (action === 'quick-mute') {
      const btn = path.find(n => isElement(n) && n.dataset?.rf === 'quick-mute');
      const existing = panel.querySelector('.rf-acc-mute-menu');
      if (existing) {
        existing.remove();
        btn?.classList.remove('rf-on');
        btn?.setAttribute('aria-expanded', 'false');
        return;
      }
      const data = resolved.get(postIdOf(post));
      const sub = data?.subreddit || (post.getAttribute('subreddit-prefixed-name') || '').replace(/^r\//i, '');
      const author = data?.author || post.getAttribute('author') || '';
      const menu = el('span', {class: 'rf-acc-mute-menu'},
        sub ? el('button', {type: 'button', class: 'rf-acc-btn', 'data-rf': 'mute-sub'}, `Mute r/${sub}`) : null,
        author && author !== '[deleted]' ? el('button', {type: 'button', class: 'rf-acc-btn', 'data-rf': 'mute-user'}, `Mute u/${author}`) : null);
      btn?.classList.add('rf-on');
      btn?.setAttribute('aria-expanded', 'true');
      btn?.after(menu);
    } else if (action === 'clear-search') {
      const st = open.get(post);
      const inp = panel.querySelector('.rf-acc-search');
      if (st && inp) { inp.value = ''; st.query = ''; applyCommentFilter(post); inp.focus(); }
    } else if (action === 'mute-sub' || action === 'mute-user') {
      const muteBtn = path.find(n => isElement(n) && n.dataset?.rf === action);
      const data = resolved.get(postIdOf(post));
      const sub = data?.subreddit || (post.getAttribute('subreddit-prefixed-name') || '').replace(/^r\//i, '');
      const author = data?.author || post.getAttribute('author') || '';
      const entry = action === 'mute-sub' ? `r/${sub}` : `u/${author}`;
      if (muteBtn && !muteBtn.dataset.armed) {
        muteBtn.dataset.armed = '1';
        const orig = muteBtn.textContent;
        muteBtn.textContent = `Confirm mute ${entry}?`;
        muteBtn.classList.add('rf-on');
        setTimeout(() => {
          if (!muteBtn.isConnected || !muteBtn.dataset.armed) return;
          delete muteBtn.dataset.armed;
          muteBtn.textContent = orig;
          muteBtn.classList.remove('rf-on');
        }, 3000);
        return;
      }
      const key = action === 'mute-sub' ? 'filterSubs' : 'filterUsers';
      if ((action === 'mute-sub' && sub) || (action === 'mute-user' && author && author !== '[deleted]')) {
        const list = s[key] || [];
        if (!list.some(x => x.toLowerCase() === entry.toLowerCase())) {
          s = {...s, [key]: [...list, entry]};
          RF.save(s);
        }
      }
      collapse(post);
    } else if (action === 'mark-unread') {
      const btn = path.find(n => isElement(n) && n.dataset?.rf === 'mark-unread');
      globalThis.RedditFlexRead?.unmark(post);
      if (btn) { btn.textContent = 'Marked unread'; btn.disabled = true; }
    } else if (action === 'mark-above') {
      const btn = path.find(n => isElement(n) && n.dataset?.rf === 'mark-above');
      globalThis.RedditFlexRead?.markAbove(post);
      if (btn) { btn.textContent = 'Marked above ✓'; btn.disabled = true; }
    }
    else if (action === 'comments') showComments(post);
    else if (action === 'hide-comments') hideComments(post);
    else if (action === 'op-only') {
      const st = open.get(post), btn = path.find(n => isElement(n) && n.dataset?.rf === 'op-only');
      if (!st || !btn) return;
      st.opOnly = !st.opOnly;
      btn.classList.toggle('rf-on', st.opOnly);
      btn.setAttribute('aria-pressed', String(st.opOnly));
      applyCommentFilter(post);
    } else if (action === 'zoom-media') {
      path.find(n => isElement(n) && n.classList.contains('rf-c-media'))?.classList.toggle('rf-c-media-full');
    } else if (action === 'compose-submit') {
      e.preventDefault();
      const form = path.find(n => isElement(n) && n.classList.contains('rf-compose'));
      const act = composeActions.get(form);
      if (act && !act.untrusted(e)) act.submit();
    } else if (action === 'compose-cancel') {
      const form = path.find(n => isElement(n) && n.classList.contains('rf-compose'));
      composeActions.get(form)?.cancel();
    } else if (action === 'reply') {
      const c = path.find(n => isElement(n) && n.classList.contains('rf-c'));
      const meta = c && commentMeta.get(c);
      if (!meta) return;
      const content = c.querySelector(':scope > .rf-c-content');
      const main = content?.querySelector(':scope > .rf-c-main');
      const replyBtn = main?.querySelector('.rf-c-act[data-rf="reply"]');
      const existing = main?.querySelector(':scope > .rf-compose-reply');
      if (existing) {
        existing.remove();
        replyBtn?.classList.remove('rf-on');
        replyBtn?.setAttribute('aria-expanded', 'false');
        replyBtn?.focus({preventScroll: true});
        return;
      }
      const foot = main?.querySelector(':scope > .rf-c-foot');
      if (!foot) return;
      const form = makeComposer({
        placeholder: `Reply to ${meta.d.author}…`,
        submitLabel: 'Reply',
        onCancel: () => {
          form.remove();
          replyBtn?.classList.remove('rf-on');
          replyBtn?.setAttribute('aria-expanded', 'false');
          replyBtn?.focus({preventScroll: true});
        },
        onSubmit: async text => {
          const res = await postComment(meta.d.name, text);
          if (!res.ok) return res;
          if (!res.comment.data.permalink && meta.ctx.data.permalink && res.comment.data.id && !res.comment.data.id.startsWith('tmp_')) {
            res.comment.data.permalink = `${meta.ctx.data.permalink.replace(/\/?$/, '/')}${res.comment.data.id}/`;
          }
          res.comment._own = true;
          if (!meta.d.replies || typeof meta.d.replies !== 'object') meta.d.replies = {data: {children: []}};
          if (!Array.isArray(meta.d.replies.data?.children)) meta.d.replies.data = {children: []};
          meta.d.replies.data.children.unshift(res.comment);
          meta.ctx.data.numComments = (meta.ctx.data.numComments || 0) + 1;
          const wrap = c.closest('.rf-acc-comments');
          const allLink = wrap?.querySelector(':scope > .rf-acc-all');
          if (allLink) allLink.textContent = `Open the full thread (${compact(meta.ctx.data.numComments)}) ↗`;
          let kids = content.querySelector(':scope > .rf-c-kids');
          if (!kids) { kids = el('div', {class: 'rf-c-kids'}); content.append(kids); }
          const rendered = renderComment(res.comment, meta.depth + 1, meta.ctx);
          if (rendered) kids.prepend(rendered);
          for (let p = c; p; p = p.parentElement?.closest('.rf-c')) recount(p);
          form.remove();
          replyBtn?.classList.remove('rf-on');
          replyBtn?.setAttribute('aria-expanded', 'false');
          applyCommentFilter(meta.ctx.post);
          if (wrap) loadAvatars(wrap);
          return res;
        },
      });
      replyBtn?.classList.add('rf-on');
      replyBtn?.setAttribute('aria-expanded', 'true');
      foot.after(form);
    }
    else if (action === 'more') moreActions.get(path.find(n => isElement(n) && n.dataset?.rf === 'more'))?.();
    else if (action === 'toggle-comment' || action === 'comment-head') {
      const sel = getSelection();
      if (sel && !sel.isCollapsed) return;
      const c = path.find(n => isElement(n) && n.classList.contains('rf-c'));
      // A collapsed comment's whole row expands it; on an open one only the avatar/line collapse.
      if (!c || (action === 'comment-head' && !c.classList.contains('rf-collapsed'))) return;
      toggleComment(c);
    }
  }

  // Warm the cache while the pointer rests on a post, so opening is instant. Budgeted:
  // only after a short rest, only for posts on screen, and within the per-minute allowance.
  let hoverTimer = 0, hoverPost = null;
  const onScreen = el => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; };
  document.addEventListener('pointerover', e => {
    if (!s.enabled || !s.accordion || !s.prefetch) return;
    const post = e.composedPath().find(n => isElement(n) && n.tagName === 'SHREDDIT-POST');
    if (post === hoverPost) return;
    hoverPost = post;
    clearTimeout(hoverTimer);
    if (post && eligible(post) && inFeed(post) && !pending.has(postIdOf(post))) {
      hoverTimer = setTimeout(() => {
        if (hoverPost === post && post.isConnected && onScreen(post)) load(post, true).catch(() => {});
      }, 300);
    }
  }, true);

  // Reddit's client-side navigation can recycle cards; drop state for cards that left the page.
  let sweepTimer = 0;
  new MutationObserver(() => {
    if (sweepTimer) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = 0;
      for (const [post, st] of open) if (!post.isConnected) { st.panel.remove(); open.delete(post); }
    }, 400);
  }).observe(document.body, {childList: true, subtree: true});

  // Changing the sort reloads that panel's comments and becomes the default for new ones.
  addEventListener('change', e => {
    const sel = e.composedPath()[0];
    if (!isElement(sel) || !sel.classList.contains('rf-acc-sort')) return;
    const post = [...open.keys()].find(p => open.get(p).panel.contains(sel));
    const wrap = post && open.get(post).panel.querySelector('.rf-acc-comments');
    if (!wrap) return;
    open.get(post).sort = sel.value;
    s = {...s, commentSort: sel.value};
    RF.save(s);
    wrap.scrollTop = 0;
    fillComments(post, wrap);
  }, true);

  addEventListener('input', e => {
    const inp = e.composedPath()[0];
    if (!isElement(inp) || !inp.classList.contains('rf-acc-search')) return;
    const post = [...open.keys()].find(p => open.get(p).panel.contains(inp));
    const st = post && open.get(post);
    if (!st) return;
    clearTimeout(st.searchTimer);
    st.searchTimer = setTimeout(() => {
      st.query = inp.value.trim().toLowerCase();
      applyCommentFilter(post);
    }, 80);
  }, true);

  // Drag the grip under a comment box to set how tall comment boxes are (remembered).
  const html = document.documentElement;
  const setBoxHeight = h => {
    html.style.setProperty('--rf-comments-h', `${h}px`);
    for (const g of document.querySelectorAll('.rf-acc-grip')) g.setAttribute('aria-valuenow', h);
  };
  const saveBoxHeight = h => {
    s = {...s, commentsHeight: Math.round(Math.min(MAX_H, Math.max(MIN_H, h)))};
    setBoxHeight(s.commentsHeight);
    RF.save(s);
  };
  const isGrip = n => isElement(n) && n.classList.contains('rf-acc-grip');
  document.addEventListener('pointerdown', e => {
    const grip = e.composedPath().find(isGrip);
    if (!grip || e.button !== 0 || !grip.previousElementSibling) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    try { grip.setPointerCapture(e.pointerId); } catch {}
    // From the setting, not the box: a thread shorter than its cap shows a shorter box.
    const y0 = e.clientY, h0 = s.commentsHeight;
    let h = h0;
    html.classList.add('rf-dragging', 'rf-resizing-comments');
    const move = m => { h = Math.round(Math.min(MAX_H, Math.max(MIN_H, h0 + m.clientY - y0))); setBoxHeight(h); };
    const end = () => {
      removeEventListener('pointermove', move, true);
      removeEventListener('pointerup', end, true);
      removeEventListener('pointercancel', end, true);
      html.classList.remove('rf-dragging', 'rf-resizing-comments');
      if (h !== s.commentsHeight) saveBoxHeight(h); // a click alone changes nothing
    };
    addEventListener('pointermove', move, true);
    addEventListener('pointerup', end, true);
    addEventListener('pointercancel', end, true);
  }, true);
  document.addEventListener('dblclick', e => {
    if (e.composedPath().some(isGrip)) saveBoxHeight(RF.defaults.commentsHeight);
  }, true);
  // With the grip focused, ↑/↓ change the height (Shift for bigger steps), Home/End go to the limits.
  document.addEventListener('keydown', e => {
    if (!isGrip(e.composedPath()[0]) || e.ctrlKey || e.metaKey || e.altKey) return;
    const step = e.shiftKey ? 100 : 20;
    const h = {ArrowUp: s.commentsHeight - step, ArrowDown: s.commentsHeight + step, Home: MIN_H, End: MAX_H}[e.key];
    if (h == null) return;
    e.preventDefault();
    saveBoxHeight(h);
  }, true);

  // Small API for other modules (keyboard navigation). Mirrors what a click on the card does.
  // `fetch` is redditFetch, so other modules' Reddit requests share the same rate limiting.
  globalThis.RedditFlexAccordion = {
    fetch: redditFetch,
    canExpand: post => s.enabled && s.accordion && eligible(post) && inFeed(post),
    isOpen: post => open.has(post),
    panel: post => open.get(post)?.panel || null,
    toggle(post, {comments = false} = {}) {
      if (!this.canExpand(post)) return false;
      if (open.has(post)) {
        // With `comments`, only the comments toggle (like the panel's own button); otherwise the post does.
        if (!comments) collapse(post);
        else if (open.get(post).comments) hideComments(post);
        else showComments(post);
        return true;
      }
      return expand(post, comments);
    },
    _test: {setCacheMax(n) { const was = cacheMax; cacheMax = n; trimCache(); return was; }},
  };

  // When the filter lists change, open threads follow: newly matching comments collapse, and
  // comments that no longer match are opened again (AutoModerator stays as its option says).
  function refilter() {
    for (const {panel} of open.values()) {
      for (const c of panel.querySelectorAll('.rf-c:not(.rf-c-moreitem)')) {
        const reason = filter.comment({text: c.querySelector(':scope > .rf-c-content .rf-c-body')?.textContent || '', author: c.dataset.author});
        const was = c.dataset.rfFiltered;
        if (reason && !was) { c.dataset.rfFiltered = reason; setCollapsed(c, true); }
        else if (!reason && was) {
          delete c.dataset.rfFiltered;
          setCollapsed(c, s.collapseAutoMod && c.dataset.author === 'AutoModerator');
        }
      }
    }
  }

  function updateAutoMod() {
    for (const {panel} of open.values()) {
      for (const c of panel.querySelectorAll('.rf-c[data-author="AutoModerator"]:not([data-rf-filtered])')) {
        setCollapsed(c, s.collapseAutoMod);
      }
    }
  }

  RF.subscribe(next => {
    s = next;
    const key = RF.filterKey(s);
    if (key !== filterKey) { filterKey = key; filter = RF.makeFilter(s); refilter(); }
    if (s.collapseAutoMod !== lastAutoMod) { lastAutoMod = s.collapseAutoMod; updateAutoMod(); }
    setBoxHeight(s.commentsHeight);
    html.classList.toggle('rf-thread-colors', s.enabled && s.threadColors);
    if (!s.enabled || !s.accordion) collapseAll();
  });
})();
