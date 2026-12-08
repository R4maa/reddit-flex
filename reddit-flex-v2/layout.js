/* Feed column width: drag rails on both sides of the middle column. Feed position: the column
   can sit on the left or right, with the sidebars wrapped to its other side. */
(() => {
  'use strict';
  if (window.top !== window || window.__rfLayout) return;
  window.__rfLayout = true;

  const RF = RedditFlex;
  const html = document.documentElement;
  const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
  let s = {...RF.defaults}, main = null, nav = null, raf = 0, dragging = false, animTimer = 0, gliding = false, pillTimer = 0;

  const host = document.createElement('div');
  host.id = 'rf-layout-ui';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147482000;';
  const ui = host.attachShadow({mode: 'open'});
  ui.innerHTML = `<style>
    :host { all: initial; }
    .rail { position: fixed; top: 0; width: 16px; margin-left: -8px; pointer-events: auto; cursor: col-resize; touch-action: none; outline: none; }
    .rail::before { content: ''; position: absolute; left: 7px; top: 0; bottom: 0; width: 2px; border-radius: 2px; background: #ff4500; opacity: 0; transition: opacity .18s; }
    .rail::after { content: ''; position: absolute; left: 5px; top: 50%; width: 6px; height: 46px; margin-top: -23px; border-radius: 6px; background: #ff4500; opacity: .22; transition: opacity .18s, transform .18s; }
    .rail:hover::before, .rail.active::before, .rail:focus-visible::before { opacity: .5; }
    .rail:hover::after, .rail.active::after, .rail:focus-visible::after { opacity: 1; transform: scaleY(1.2); }
    #pill { position: fixed; transform: translate(-50%, -50%); padding: 6px 11px; border-radius: 999px; background: rgba(20,20,22,.92); color: #fff; font: 600 12px/1 system-ui, sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,.35); pointer-events: none; opacity: 0; transition: opacity .15s; white-space: nowrap; }
    #pill.show { opacity: 1; }
    /* While media is hovered (html.rf-media-active), content.css sets these on the host: Firefox
       has no :host-context(). */
    .rail:not(.active) { opacity: var(--rf-rail-opacity, 1); pointer-events: var(--rf-rail-events, auto); }
    .rail { transition: opacity .15s; }
    [hidden] { display: none !important; }
  </style>
  <div class="rail" data-side="left" tabindex="0" role="separator" aria-orientation="vertical" aria-label="Resize feed column" title="Drag to resize the feed · double-click to reset" hidden></div>
  <div class="rail" data-side="right" tabindex="0" role="separator" aria-orientation="vertical" aria-label="Resize feed column" title="Drag to resize the feed · double-click to reset" hidden></div>
  <div id="pill"></div>`;
  html.append(host);
  const rails = [...ui.querySelectorAll('.rail')];
  const pill = ui.getElementById('pill');
  const ro = new ResizeObserver(() => place());

  function setWidthVar(w) { html.style.setProperty('--rf-width', `${w}px`); }

  function animateLayout() {
    html.classList.add('rf-animate');
    clearTimeout(animTimer);
    animTimer = setTimeout(() => html.classList.remove('rf-animate'), 450);
    // The nav and the rails follow the glide frame by frame (a resize alone reports a frame late,
    // and a column that only moves doesn't report at all).
    if (gliding) return;
    gliding = true;
    const step = () => {
      placeNow();
      if (html.classList.contains('rf-animate')) requestAnimationFrame(step);
      else gliding = false;
    };
    requestAnimationFrame(step);
  }

  // The page type picks the width when "Width per page type" is on. Reddit changes pages without
  // reloading, so place() (run on clicks, history changes and DOM churn) checks the path again.
  let pathOverride = null; // test harness only
  const currentPath = () => pathOverride ?? location.pathname;
  const pageType = () => RF.pageType(currentPath());
  const sub = () => RF.subredditOf(currentPath());
  let type = pageType(), curSub = sub();
  const width = (t = type, sb = curSub) => ((sb && s.subWidths && Object.hasOwn(s.subWidths, sb))
    ? s.subWidths[sb]
    : (s.widthPerPage ? s.widths[t] : s.width));

  function checkPage() {
    const next = pageType(), nextSub = sub();
    if (next === type && nextSub === curSub) return;
    const before = width();
    type = next;
    curSub = nextSub;
    if (dragging || width() === before) return;
    if (s.enabled && Math.abs(width() - before) > 60) animateLayout();
    setWidthVar(width());
  }

  function apply(next) {
    window.__rfLayoutApplied = true;
    const prev = s, first = !apply.done;
    apply.done = true;
    s = next;
    // A new side snaps into place: gliding between column orders squeezes the feed and slides
    // the nav across the sidebar.
    if (prev.feedPosition !== s.feedPosition) { clearTimeout(animTimer); html.classList.remove('rf-animate'); }
    else if (!first && !dragging && prev.enabled && s.enabled && (Math.abs(RF.widthFor(prev, type, currentPath()) - width()) > 60 || prev.hideRight !== s.hideRight || prev.hideLeft !== s.hideLeft)) animateLayout();
    html.classList.toggle('rf-enabled', s.enabled);
    html.classList.toggle('rf-hide-right', s.hideRight);
    html.classList.toggle('rf-hide-left', s.hideLeft);
    html.classList.toggle('rf-pos-left', s.feedPosition === 'left');
    html.classList.toggle('rf-pos-right', s.feedPosition === 'right');
    html.style.setProperty('--rf-right', s.hideRight ? '0px' : '340px');
    if (!dragging) setWidthVar(width());
    placeNow(); // now, so no frame shows the feed moved without the nav and rails
    place();
  }

  // How much of Reddit's nav shows: collapsed, it keeps its width but slides left, leaving a strip.
  function shownWidth(el) {
    if (!el?.offsetWidth) return 0;
    const shift = new DOMMatrixReadOnly(getComputedStyle(el).transform).m41;
    return Math.max(0, Math.round(el.offsetWidth + Math.min(0, shift)));
  }

  // With the feed on one side, content.css leaves an empty column beside it (left: just after the
  // feed; right: just before the right sidebar) and Reddit's left nav, which is position: fixed,
  // is moved over it. Its width is measured, so a collapsed nav takes a narrower column.
  function placeNav() {
    const n = document.getElementById('flex-left-nav-container');
    if (n !== nav) {
      if (nav) ro.unobserve(nav);
      nav = n;
      if (nav) ro.observe(nav);
    }
    const sideEl = document.getElementById('right-sidebar-container');
    html.classList.toggle('rf-no-side', s.hideRight || !sideEl);
    const w = s.enabled && s.feedPosition !== 'center' && !s.hideLeft && main && innerWidth >= 960 ? shownWidth(nav) : 0;
    html.classList.toggle('rf-nav-moved', !!w);
    if (!w) {
      html.style.removeProperty('--rf-nav-w');
      html.style.removeProperty('--rf-nav-x');
      html.style.removeProperty('--rf-feed-w');
      return;
    }
    html.style.setProperty('--rf-nav-w', `${w}px`);
    // Measured after the column is in place.
    const r = main.getBoundingClientRect(), gap = parseFloat(getComputedStyle(main.parentElement).columnGap) || 0;
    const side = s.hideRight ? null : sideEl?.getBoundingClientRect();
    const x = s.feedPosition === 'left' ? r.right + gap : (side?.width ? side.left : r.left) - gap - w;
    html.style.setProperty('--rf-nav-x', `${Math.round(x)}px`);
    html.style.setProperty('--rf-feed-w', `${Math.round(r.width)}px`);
  }

  function place() {
    checkPage();
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; placeNow(); });
  }

  function placeNow() {
    const m = document.getElementById('main-content');
    if (m !== main) {
      if (main) ro.unobserve(main);
      main = m;
      if (main) ro.observe(main);
    }
    placeNav();
    const r = main?.getBoundingClientRect();
    const ok = s.enabled && r && r.width > 100 && innerWidth >= 960 && !document.fullscreenElement &&
      !document.querySelector('dialog[open]') && !RF.isCovered(main); // e.g. Reddit's image viewer
    // The edge pinned to the side of the page doesn't move, so it has no rail.
    for (const rail of rails) rail.hidden = !ok || rail.dataset.side === s.feedPosition;
    if (!ok) return;
    const top = RF.headerBottom();
    const height = `${innerHeight - top}px`;
    Object.assign(rails[0].style, {left: `${r.left - 8}px`, top: `${top}px`, height});
    Object.assign(rails[1].style, {left: `${r.right + 8}px`, top: `${top}px`, height});
  }

  function showPill(text, x, y) {
    pill.textContent = text;
    pill.style.left = `${clamp(x, 50, innerWidth - 50)}px`;
    pill.style.top = `${y}px`;
    pill.classList.add('show');
    clearTimeout(pillTimer);
  }
  function hidePill(delay = 0) {
    clearTimeout(pillTimer);
    pillTimer = setTimeout(() => pill.classList.remove('show'), delay);
  }

  // Saves a new width for a subreddit override, this page's type, or every page.
  function commit(w, animate) {
    w = clamp(Math.round(w), RF.MIN_W, RF.MAX_W);
    if (curSub && s.subWidths && Object.hasOwn(s.subWidths, curSub)) {
      s = {...s, subWidths: {...s.subWidths, [curSub]: w}};
    } else {
      s = s.widthPerPage ? {...s, widths: {...s.widths, [type]: w}} : {...s, width: w};
    }
    if (animate) animateLayout();
    setWidthVar(w);
    RF.save(s);
    place();
  }

  for (const rail of rails) {
    const side = rail.dataset.side;
    const edge = () => {
      const r = main.getBoundingClientRect();
      return side === 'right' ? r.right : r.left;
    };

    rail.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !main) return;
      e.preventDefault();
      rail.setPointerCapture(e.pointerId);
      dragging = true;
      rail.classList.add('active');
      html.classList.add('rf-dragging');
      html.classList.remove('rf-animate');

      // Measure how far the edge moves per pixel of width, so the edge tracks the cursor
      // whether the column is centered alone, centered with a sidebar, or squeezed.
      const startW = main.getBoundingClientRect().width;
      setWidthVar(startW); const e0 = edge();
      setWidthVar(startW + 40); const e1 = edge();
      setWidthVar(startW);
      let factor = Math.abs(e1 - e0) / 40;
      if (!(factor > 0.15)) factor = 0.5;

      const sign = side === 'right' ? 1 : -1;
      const x0 = e.clientX;
      let w = startW;
      const move = m => {
        w = clamp(Math.round(startW + sign * (m.clientX - x0) / factor), RF.MIN_W, RF.MAX_W);
        setWidthVar(w);
        showPill(`${w}px`, m.clientX, m.clientY - 28);
        place();
      };
      const end = () => {
        rail.removeEventListener('pointermove', move);
        rail.removeEventListener('pointerup', end);
        rail.removeEventListener('pointercancel', end);
        dragging = false;
        rail.classList.remove('active');
        html.classList.remove('rf-dragging');
        hidePill(500);
        // If the window can't fit the requested width, remember what actually fits.
        const actual = Math.round(main?.getBoundingClientRect().width || w);
        commit(actual < w - 4 ? actual : w, false);
      };
      rail.addEventListener('pointermove', move);
      rail.addEventListener('pointerup', end);
      rail.addEventListener('pointercancel', end);
    });

    rail.addEventListener('dblclick', () => {
      commit(RF.defaults.width, true);
      const r = rail.getBoundingClientRect();
      showPill(`${RF.defaults.width}px`, r.left + 8, innerHeight / 2);
      hidePill(900);
    });

    rail.addEventListener('keydown', e => {
      const step = e.shiftKey ? 100 : 20;
      const grow = side === 'right' ? 'ArrowRight' : 'ArrowLeft';
      const shrink = side === 'right' ? 'ArrowLeft' : 'ArrowRight';
      let w = null;
      if (e.key === grow) w = width() + step;
      else if (e.key === shrink) w = width() - step;
      else if (e.key === 'Home') w = RF.MIN_W;
      else if (e.key === 'End') w = RF.MAX_W;
      if (w == null) return;
      e.preventDefault();
      commit(w, true);
      const r = rail.getBoundingClientRect();
      showPill(`${width()}px`, r.left + 8, innerHeight / 2);
      hidePill(700);
    });
  }

  let mutationTimer = 0;
  new MutationObserver(() => {
    if (mutationTimer) return;
    mutationTimer = setTimeout(() => { mutationTimer = 0; place(); }, 200);
  }).observe(document.body, {childList: true, subtree: true});
  addEventListener('resize', place);
  // With the header scrolling away (polish.js), the rails' top follows it.
  addEventListener('scroll', () => { if (html.classList.contains('rf-unstick-header')) place(); }, {passive: true});
  // Overlays like the image viewer open/close on click or Escape; re-check once they've rendered.
  const recheck = () => { place(); setTimeout(place, 120); setTimeout(place, 400); };
  addEventListener('click', recheck, true);
  addEventListener('keyup', e => { if (e.key === 'Escape') recheck(); }, true);
  addEventListener('popstate', recheck);
  RF.onNavigate(() => recheck());
  document.addEventListener('fullscreenchange', place);

  try {
    chrome.runtime?.onMessage?.addListener((msg, _sender, reply) => {
      if (msg?.type === 'rf-page-info') {
        reply({
          ok: true,
          pageType: type,
          subreddit: curSub,
          hiddenCount: document.querySelectorAll('shreddit-post[data-rf-filtered]').length,
        });
      }
    });
  } catch {}

  globalThis.RedditFlexLayout = {
    pageType: () => type,
    subreddit: () => curSub,
    width: () => width(),
    _test: {setPath(p) { pathOverride = p; place(); }},
  };

  RF.subscribe(apply);
})();
