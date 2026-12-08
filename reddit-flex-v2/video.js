/* Videos: autoplay control, downloading, picture-in-picture. media.js puts the buttons on its bar. */
(() => {
  'use strict';
  if (window.top !== window || window.__rfVideo) return;
  window.__rfVideo = true;

  const RF = RedditFlex;
  const PLAYER = 'shreddit-player, shreddit-player-2';
  const SPEEDS = [1, 1.5, 2, 0.5];
  const IMAGE_EXT = /\.(jpe?g|png|gif|webp)$/i;
  const VOL_KEY = 'redditFlexVol';
  let s = {...RF.defaults, enabled: false};
  let savedVol = null, applyingVol = false, volTimer = 0;
  const volBound = new WeakSet();

  // The <video> sits in the player's shadow root (sometimes a few roots down).
  function videoIn(root) {
    if (!root) return null;
    if (root instanceof HTMLVideoElement) return root;
    const sr = root.shadowRoot;
    const direct = root.querySelector?.('video') || sr?.querySelector('video');
    if (direct) return direct;
    for (const el of [...(root.querySelectorAll?.('*') || []), ...(sr ? sr.querySelectorAll('*') : [])]) {
      const v = el.shadowRoot && videoIn(el);
      if (v) return v;
    }
    return null;
  }
  const playerIn = el => (el?.matches?.(PLAYER) ? el : el?.querySelector?.(PLAYER)) || null;

  // ---- autoplay ---------------------------------------------------------------------------
  // Reddit's player starts itself when it has an `autoplay` attribute and scrolls into view.
  // With autoplay off we take the attribute away (and remember that we did), so the player waits
  // for a click on play; turning autoplay back on gives it back.
  const autoplayOff = () => s.enabled && !s.autoplay;
  function holdPlayer(p, fresh) {
    if (!p.hasAttribute('autoplay')) return;
    p.removeAttribute('autoplay');
    p.setAttribute('data-rf-autoplay', '');
    // A player that started before we got to it (it was already in view) is paused, but only when
    // we first meet it: nobody can have pressed play yet. Switching the option later leaves a video
    // the user is watching alone.
    if (fresh) { const v = videoIn(p); if (v && !v.paused) v.pause(); }
  }
  function releasePlayers() {
    for (const p of document.querySelectorAll('[data-rf-autoplay]')) {
      p.removeAttribute('data-rf-autoplay');
      p.setAttribute('autoplay', '');
    }
  }
  function holdAll(fresh) { for (const p of document.querySelectorAll(PLAYER)) { holdPlayer(p, fresh); bindVol(p); } }

  function validVol(v) {
    return v && typeof v.volume === 'number' && Number.isFinite(v.volume)
      ? {volume: Math.min(1, Math.max(0, v.volume)), muted: !!v.muted}
      : null;
  }
  try {
    chrome.storage?.local?.get(VOL_KEY).then(r => { savedVol = validVol(r?.[VOL_KEY]); }, () => {});
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes[VOL_KEY]) savedVol = validVol(changes[VOL_KEY].newValue);
    });
  } catch {}
  function applyVol(v) {
    if (!s.enabled || !s.rememberVolume || !savedVol || !v) return;
    applyingVol = true;
    try { v.volume = savedVol.volume; v.muted = savedVol.muted; } catch {}
    setTimeout(() => { applyingVol = false; }, 0);
  }
  const srWatched = new WeakSet();
  function bindVol(p) {
    const v = videoIn(p);
    if (!v) {
      const sr = p?.shadowRoot;
      if (sr && !srWatched.has(sr)) {
        srWatched.add(sr);
        sr.addEventListener('play', () => bindVol(p), true);
        new MutationObserver(() => { if (videoIn(p)) bindVol(p); }).observe(sr, {childList: true, subtree: true});
      }
      return;
    }
    if (volBound.has(v)) return;
    volBound.add(v);
    applyVol(v);
    v.addEventListener('play', () => applyVol(v));
    v.addEventListener('volumechange', () => {
      if (applyingVol || !s.enabled || !s.rememberVolume) return;
      savedVol = {volume: Number(v.volume.toFixed(2)), muted: !!v.muted};
      clearTimeout(volTimer);
      volTimer = setTimeout(() => {
        try { chrome.storage?.local?.set({[VOL_KEY]: savedVol}).catch?.(() => {}); } catch {}
      }, 200);
    });
  }
  document.addEventListener('play', e => {
    const p = e.composedPath().find(n => n instanceof Element && n.matches?.(PLAYER));
    if (p) bindVol(p);
  }, true);

  new MutationObserver(records => {
    for (const r of records) {
      if (r.type === 'attributes') { if (autoplayOff() && r.target.matches(PLAYER)) holdPlayer(r.target, false); continue; }
      for (const n of r.addedNodes) {
        if (!(n instanceof Element)) continue;
        if (n.matches(PLAYER)) { if (autoplayOff()) holdPlayer(n, true); bindVol(n); }
        for (const p of n.querySelectorAll(PLAYER)) { if (autoplayOff()) holdPlayer(p, true); bindVol(p); }
      }
    }
  }).observe(document.documentElement, {childList: true, subtree: true, attributes: true, attributeFilter: ['autoplay']});

  // ---- download ---------------------------------------------------------------------------
  // Reddit lists ready-made mp4s (video and sound in one file) on the player as packaged-media-json.
  // H.264 plays everywhere, so the largest H.264 one is preferred. Some videos have none; then the
  // post's fallback_url is used, which is the picture only when the video has sound.
  function packagedMp4(player) {
    let list;
    try { list = JSON.parse(player.getAttribute('packaged-media-json') || 'null')?.playbackMp4s?.permutations; }
    catch { return null; }
    if (!Array.isArray(list)) return null;
    const ok = list.map(p => p?.source).filter(src => typeof src?.url === 'string' && /^https:\/\//.test(src.url));
    const area = src => (src.dimensions?.width || 0) * (src.dimensions?.height || 0);
    const pick = arr => arr.sort((a, b) => area(b) - area(a))[0];
    const best = pick(ok.filter(src => src.videoCodec === 'H264')) || pick(ok);
    return best ? {url: best.url, complete: true} : null;
  }

  async function fallbackMp4(postId) {
    // Only through redditFetch, so the request shares its rate limiting.
    const fetcher = globalThis.RedditFlexAccordion?.fetch;
    if (!fetcher) throw new Error('Could not reach Reddit');
    const r = await fetcher(`${location.origin}/comments/${postId}.json?limit=1&raw_json=1`, {headers: {accept: 'application/json'}});
    if (!r.ok) throw new Error(`Reddit answered ${r.status}`);
    const d = (await r.json())?.[0]?.data?.children?.[0]?.data;
    const rv = d?.crosspost_parent_list?.[0]?.secure_media?.reddit_video || d?.secure_media?.reddit_video;
    if (typeof rv?.fallback_url !== 'string') return null;
    // Complete only when Reddit says the video has no sound at all; unknown counts as missing sound.
    return {url: rv.fallback_url, complete: rv.has_audio === false};
  }

  async function source(el) {
    const player = playerIn(el);
    if (!player) return null;
    const packaged = packagedMp4(player);
    if (packaged) return packaged;
    const id = (player.getAttribute('post-id') || player.closest('shreddit-post')?.id || '').replace(/^t3_/, '');
    return /^[a-z0-9]+$/i.test(id) ? fallbackMp4(id) : null;
  }

  // "r-pics 1abc23 A title.mp4": readable, unique per post, and safe on every file system.
  function fileName(el) {
    const player = playerIn(el), post = el.closest?.('shreddit-post');
    const id = (player?.getAttribute('post-id') || post?.id || '').replace(/^t3_/, '');
    const sub = (player?.getAttribute('subreddit-name') || post?.getAttribute('subreddit-prefixed-name') || '').replace(/^r\//i, '');
    const title = player?.getAttribute('post-title') || post?.getAttribute('post-title') || (player ? 'video' : 'media');
    return `${sub ? `r-${sub} ` : ''}${id ? `${id} ` : ''}${title}`;
  }

  function resolveImageUrl(raw) {
    if (!raw || typeof raw !== 'string') return null;
    let u;
    try { u = new URL(raw, location.origin); } catch { return null; }
    if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
    const host = u.hostname.toLowerCase();
    const extFrom = path => (path.match(IMAGE_EXT)?.[1]?.toLowerCase() || 'jpg');
    if (host === 'i.redd.it') return {url: u.href, ext: extFrom(u.pathname)};
    if (host === 'preview.redd.it') {
      const m = u.pathname.match(/^\/([a-z0-9_-]+\.(jpe?g|png|gif|webp))$/i);
      if (m) return {url: `https://i.redd.it/${m[1]}`, ext: m[2].toLowerCase()};
      return {url: u.href, ext: extFrom(u.pathname)};
    }
    if (host === 'external-preview.redd.it') return {url: u.href, ext: extFrom(u.pathname)};
    return null;
  }

  function imageIn(el) {
    if (!el) return null;
    const carousel = el.matches?.('gallery-carousel') ? el : el.querySelector?.('gallery-carousel');
    if (carousel) {
      const imgs = [...el.querySelectorAll('img:not([role="presentation"])')].filter(img => {
        const src = img.currentSrc || img.src || img.getAttribute('data-lazy-src') || '';
        return !!resolveImageUrl(src);
      });
      if (!imgs.length) return null;
      const cr = carousel.getBoundingClientRect();
      const cx = cr.left + cr.width / 2;
      let best = imgs[0], bestDist = Infinity;
      for (const img of imgs) {
        const r = img.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        const d = Math.abs(r.left + r.width / 2 - cx);
        if (d < bestDist) { bestDist = d; best = img; }
      }
      return resolveImageUrl(best.currentSrc || best.src || best.getAttribute('data-lazy-src'));
    }
    for (const img of el.querySelectorAll?.('img:not([role="presentation"])') || []) {
      const res = resolveImageUrl(img.currentSrc || img.src || img.getAttribute('data-lazy-src'));
      if (res) return res;
    }
    return null;
  }

  // Resolves to {ok, complete, error}; complete is false when the file has no sound but the video does.
  // The background worker does the actual download.
  async function download(el) {
    if (playerIn(el)) {
      let src;
      try { src = await source(el); }
      catch (e) { return {ok: false, error: e?.retryAt ? 'Reddit is limiting requests · try again shortly' : e?.message || 'Could not reach Reddit'}; }
      if (!src) return {ok: false, error: 'No downloadable file for this video'};
      try {
        const res = await chrome.runtime.sendMessage({type: 'rf-download', url: src.url, filename: fileName(el)});
        return res?.ok ? {ok: true, complete: src.complete, kind: 'video'} : {ok: false, error: res?.error || 'Download failed'};
      } catch {
        return {ok: false, error: 'Reload the page to download (the extension was updated)'};
      }
    }
    const img = imageIn(el);
    if (!img) return {ok: false, error: 'No downloadable file for this image'};
    try {
      const res = await chrome.runtime.sendMessage({type: 'rf-download', url: img.url, filename: fileName(el), ext: img.ext});
      return res?.ok ? {ok: true, complete: true, kind: 'image'} : {ok: false, error: res?.error || 'Download failed'};
    } catch {
      return {ok: false, error: 'Reload the page to download (the extension was updated)'};
    }
  }

  function getSpeed(el) {
    const v = videoIn(playerIn(el) || el);
    return v?.playbackRate || 1;
  }
  function cycleSpeed(el) {
    const v = videoIn(playerIn(el) || el);
    if (!v) return 1;
    const cur = v.playbackRate || 1;
    const idx = SPEEDS.findIndex(r => Math.abs(r - cur) < 0.05);
    const next = idx >= 0 ? SPEEDS[(idx + 1) % SPEEDS.length] : 1.5;
    v.playbackRate = next;
    return next;
  }
  function togglePlay(el) {
    const v = videoIn(playerIn(el) || el);
    if (!v) return false;
    if (v.paused) v.play?.().catch?.(() => {});
    else v.pause?.();
    return true;
  }
  function toggleMute(el) {
    const v = videoIn(playerIn(el) || el);
    if (!v) return false;
    v.muted = !v.muted;
    return true;
  }

  // ---- picture-in-picture -----------------------------------------------------------------
  async function togglePip(el) {
    const player = playerIn(el), v = videoIn(player || el);
    if (!v) return false;
    // document.pictureInPictureElement is retargeted to the player host; the video's own root has the video.
    const inPip = v.getRootNode().pictureInPictureElement === v || (!!player && document.pictureInPictureElement === player);
    if (inPip) await document.exitPictureInPicture();
    else await v.requestPictureInPicture();
    return true;
  }

  globalThis.RedditFlexVideo = {
    has: el => !!playerIn(el),
    canDownload: el => !!playerIn(el) || !!imageIn(el),
    canPip: () => !!document.pictureInPictureEnabled,
    togglePip, download, getSpeed, cycleSpeed, togglePlay, toggleMute, imageIn, resolveImageUrl,
    _test: {packagedMp4, fileName, videoIn, resolveImageUrl, imageIn},
  };

  // On page load every player is fresh, so one that already started is paused. On any later switch
  // (autoplay turned off, or Reddit Flex turned back on) none is: a playing video may be being watched.
  let first = true;
  RF.subscribe(next => {
    s = next;
    if (autoplayOff()) holdAll(first);
    else releasePlayers();
    if (s.enabled && s.rememberVolume) for (const p of document.querySelectorAll(PLAYER)) bindVol(p);
    first = false;
  });
})();
