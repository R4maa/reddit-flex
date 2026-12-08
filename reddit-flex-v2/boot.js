/* Early bootstrap at document_start: applies cached width and clutter classes before first paint. */
(() => {
  'use strict';
  if (window.top !== window || window.__rfBoot) return;
  window.__rfBoot = true;

  function pageType(path) {
    const p = String(path || '/').toLowerCase();
    if (/^\/(?:(?:r|u|user)\/[^/]+\/)?comments\//.test(p)) return 'post';
    if (/^\/(?:(?:best|hot|new|top|rising)\/?)?$/.test(p) || /^\/r\/(?:popular|all)(?:\/|$)/.test(p)) return 'home';
    if (/^\/r\/[^/]+/.test(p)) return 'subreddit';
    return 'other';
  }

  try {
    chrome.storage?.local?.get('redditFlex').then(r => {
      if (window.__rfLayoutApplied) return;
      const s = r?.redditFlex;
      if (!s || typeof s !== 'object') return;
      const html = document.documentElement;
      const enabled = s.enabled !== false;
      html.classList.toggle('rf-enabled', enabled);
      html.classList.toggle('rf-hide-right', !!s.hideRight);
      html.classList.toggle('rf-hide-left', !!s.hideLeft);
      html.classList.toggle('rf-pos-left', s.feedPosition === 'left');
      html.classList.toggle('rf-pos-right', s.feedPosition === 'right');
      html.style.setProperty('--rf-right', s.hideRight ? '0px' : '340px');
      const pt = pageType(location.pathname);
      const subMatch = String(location.pathname || '').toLowerCase().match(/^\/r\/([^/]+)/);
      const sub = subMatch && subMatch[1] !== 'popular' && subMatch[1] !== 'all' ? subMatch[1] : '';
      const rawW = (sub && s.subWidths && Object.hasOwn(s.subWidths, sub)) ? s.subWidths[sub]
        : (s.widthPerPage ? s.widths?.[pt] : s.width);
      const w = Number.isFinite(Number(rawW)) ? Math.round(Math.min(2400, Math.max(420, Number(rawW)))) : 900;
      html.style.setProperty('--rf-width', `${w}px`);
      html.classList.toggle('rf-hide-promoted', !!s.hidePromoted);
      html.classList.toggle('rf-hide-upsells', !!s.hideUpsells);
      html.classList.toggle('rf-hide-recommended', !!s.hideRecommended);
      html.classList.toggle('rf-hide-trending', !!s.hideTrending);
      html.classList.toggle('rf-hide-awards', !!s.hideAwards);
      html.classList.toggle('rf-unstick-header', enabled && !!s.unstickHeader);
      html.classList.toggle('rf-dim-read', enabled && s.markRead !== false && s.dimRead !== false);
      html.classList.toggle('rf-hide-read', enabled && s.markRead !== false && !!s.hideRead);
      html.classList.toggle('rf-thread-colors', enabled && s.threadColors !== false);
    }, () => {});
  } catch {}
})();
