// In-page button (on by default since 1.1; switched off in the popup's Settings panel).
// Adds a "Compare" launcher on supported deck pages so a comparison can be started
// without opening the popup. Where we know the site's own action bar it is inserted
// there (see ANCHORS); otherwise it falls back to a floating pill. Everything lives
// inside a Shadow DOM so the host site's CSS can't reach it (and ours can't leak out).
// Reuses the popup pipeline: DomParsers for the current page, background FETCH_DECK
// for the target.
//
// Loaded after shared.js + dom-parsers.js + content.js, so Shared and DomParsers
// are available.
(function () {
  const STORAGE_KEY = Shared.INJECT_KEY;
  const HOST_ID = 'deckcompare-launcher';

  // Anchor table lives in dom-parsers.js (site-DOM knowledge, and unit-testable against
  // the fixtures). A miss just means the floating pill instead of an inline button.
  // Skip anchors that aren't actually rendered (Archidekt ships a hidden mobile copy of
  // its Playtester link) — attaching to one would leave the button invisible.
  const isRendered = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const anchorFor = (doc) => {
    try { return DomParsers.findActionBarAnchor(doc, location.href, isRendered); } catch (_) { return null; }
  };
  // Guarded: after an extension reload this script's chrome.* is gone ("Extension context
  // invalidated"); a label must never throw for that.
  const M = (k, s) => { try { return chrome.i18n.getMessage(k, s) || k; } catch (_) { return k; } };
  // NOTE: the in-page button looks the same in dev and in production on purpose — it is
  // what users see, so it should not carry build state. The dev marker lives on the
  // toolbar icon instead (recoloured + DEV badge in background.js).

  let host = null;        // the shadow host element, null when not injected
  // Its shadow root, closed: the panel lists the user's saved decks and their other deck tabs,
  // and the site's own scripts must not read them (host.shadowRoot is null for them, and for us).
  let shadow = null;
  let enabled = false;    // mirrors the storage toggle, re-checked before any mount
  let cancelWait = null;  // cancels a pending mountWhenReady observer/timer
  let unwire = null;      // removes wire()'s window/document listeners
  let cancelReanchor = null;  // stops the post-fallback watch for a late toolbar
  let cancelKeep = null;      // stops keepAttached's watch for a host the page removed

  const INLINE_CSS = 'all:initial;display:inline-flex;vertical-align:middle;';
  const FLOATING_CSS = 'all:initial;position:fixed;z-index:2147483647;bottom:20px;right:20px;';

  // --- lifecycle: mount/unmount so the popup toggle applies without a page reload ---

  chrome.storage.local.get([STORAGE_KEY]).then(({ [STORAGE_KEY]: on }) => {
    enabled = Shared.injectEnabled(on);
    if (enabled) mountWhenReady();
  });

  // Single-page sites (Endstep) change the address without loading a page, and this script
  // runs once per load: the button follows the address, on a deck page or off one. A content
  // script cannot hook the page's history calls, so it checks the address twice a second.
  let lastHref = location.href;
  setInterval(() => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    unmount();
    if (enabled) mountWhenReady();
  }, 500);

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[STORAGE_KEY]) return;
    enabled = Shared.injectEnabled(changes[STORAGE_KEY].newValue);
    enabled ? mountWhenReady() : unmount();
  });

  // Also cancels a pending anchor wait: toggling OFF during the wait window used
  // to leave the observer armed, which mounted the button after the setting was off.
  function unmount() {
    if (cancelWait) cancelWait();
    if (cancelReanchor) cancelReanchor();
    if (cancelKeep) cancelKeep();
    if (unwire) { unwire(); unwire = null; }
    if (host) { host.remove(); host = null; shadow = null; }
  }

  // Some matches are broad (mtgdecks.net/*), so the button would otherwise show on
  // listing/home pages where a comparison can only fail. Mount only where this page
  // actually yields a deck — or defers to the API, which implies it is a deck page.
  function looksLikeDeckPage() {
    let d;
    try { d = DomParsers.parseDeckFromCurrentSite(document, location.href); } catch (_) { return false; }
    if (!d) return false;
    return !!d._needsApiFetch || !boardsEmpty(d);
  }

  function mount() {
    if (!enabled) return;   // the toggle may have flipped during the anchor wait
    if (host || document.getElementById(HOST_ID)) return;
    if (!looksLikeDeckPage()) return;

    const anchor = anchorFor(document);
    host = document.createElement('div');
    host.id = HOST_ID;
    host.classList.toggle('inline', !!anchor);     // :host(.inline) drops the pill shape

    // `all:initial` stops the page styling our host; everything else is set explicitly.
    host.style.cssText = anchor ? INLINE_CSS : FLOATING_CSS;

    const root = shadow = host.attachShadow({ mode: 'closed' });
    root.innerHTML = TEMPLATE;
    wire(root);

    if (anchor && anchor.parentElement) {
      anchor.insertAdjacentElement('afterend', host);
      matchAnchorBox(host, anchor, root);
    } else {
      (document.body || document.documentElement).appendChild(host);
    }
    keepAttached();
  }

  // A React page can still drop the host when it re-renders the part we sit in. Put the same
  // host back (panel and listeners intact): next to the anchor when it is there, floating
  // otherwise, with the usual watch for a late toolbar. Bounded, in case a page fights back.
  function keepAttached() {
    if (cancelKeep) cancelKeep();
    let left = 20;
    const obs = new MutationObserver(() => {
      if (!host) { stop(); return; }
      if (host.isConnected) return;
      if (left-- <= 0) { stop(); return; }
      const anchor = hasAnchorEntry() ? anchorFor(document) : null;
      if (anchor && anchor.parentElement) {
        host.classList.add('inline');
        host.style.cssText = INLINE_CSS;
        anchor.insertAdjacentElement('afterend', host);
        matchAnchorBox(host, anchor, shadow);
      } else {
        host.classList.remove('inline');
        host.style.cssText = FLOATING_CSS;
        (document.body || document.documentElement).appendChild(host);
        watchForAnchor();
      }
    });
    const stop = () => { obs.disconnect(); if (cancelKeep === stop) cancelKeep = null; };
    cancelKeep = stop;
    obs.observe(document.documentElement, { childList: true, subtree: true });
  }

  // Sit like a peer of the button we were inserted next to, instead of imposing one
  // geometry on every site: each action bar aligns its children differently, and a
  // hardcoded value looks wrong somewhere (flex-start suited melee's tall bar but left
  // the button riding high on getpaird, and short next to Archidekt's 39px control).
  function matchAnchorBox(hostEl, anchor, root) {
    let cs, parentCs;
    try {
      cs = getComputedStyle(anchor);
      parentCs = anchor.parentElement ? getComputedStyle(anchor.parentElement) : null;
    } catch (_) { return; }

    // Vertical placement is settled by measurement further down, not by copying the
    // row's alignment rules — those reason about the anchor's box, and a stretched
    // wrapper's centre is not where its link sits. Aligning to the top here is what
    // makes that correction exact: under align-self:center flexbox centres the margin
    // box, so a margin-top only moves us by half of it (that is why Moxfield stayed
    // visibly low even after a correction was applied).
    hostEl.style.alignSelf = 'flex-start';

    // Size to the neighbour. Two shapes, because action bars come in two kinds:
    //  - real buttons (20-52px): match their height exactly;
    //  - plain text links (Magic-Ville's menu is a row of ~15px links): a 30px button
    //    there inflates the line and reads as misaligned, so shrink to a compact chip
    //    that sits on the text line instead of towering over it.
    // Measure the control, not the wrapper we were inserted next to. Several anchors
    // step up to a wrapper to get the insertion point right, and a bare wrapper in a
    // flex row stretches to the row's height — on Moxfield that made the button 44px
    // beside 24px links. The wrapper still decides WHERE we go; its inner control
    // decides how big we are.
    const control = anchor.matches('a, button') ? anchor : (anchor.querySelector('a, button') || anchor);

    // Sites with no usable action bar are anchored to a heading instead, and matching a
    // heading's height makes the button oversized — there it keeps its own default.
    const isHeading = /^H[1-6]$/.test(control.tagName) || !!anchor.querySelector('h1, h2, h3');
    const h = isHeading ? 0 : control.getBoundingClientRect().height;
    if (h >= 20 && h <= 52) {
      hostEl.style.setProperty('--dc-anchor-height', `${Math.round(h)}px`);
    } else if (h > 0 && h < 20) {
      hostEl.classList.add('compact');
      hostEl.style.setProperty('--dc-anchor-height', `${Math.max(18, Math.round(h) + 4)}px`);
    }

    // Horizontal breathing room. When the row is a flex/grid with a gap, that already
    // spaces us and adding margin would double it; otherwise (mtgtop8's export line is
    // plain inline flow) we'd sit flush against the neighbours, so mirror their own
    // horizontal margin, with a small floor so we are never glued to them.
    const gap = parentCs ? parseFloat(parentCs.columnGap) : NaN;
    if (!(gap > 0)) {
      // Prefer the anchor's own margin, but fall back to the item before it: a row often
      // spaces every child except its last (Moxfield's toolbar uses Bootstrap me-5
      // throughout, then nothing on the "More" wrapper we attach to), and reading only
      // the anchor there would drop us to the floor value and break the row's rhythm.
      let neighbourMargin = Math.max(parseFloat(cs.marginRight) || 0, parseFloat(cs.marginLeft) || 0);
      const prev = anchor.previousElementSibling;
      if (!neighbourMargin && prev) {
        try { neighbourMargin = parseFloat(getComputedStyle(prev).marginRight) || 0; } catch (_) {}
      }
      const m = Math.min(Math.max(6, Math.round(neighbourMargin)), 14);
      hostEl.style.marginLeft = `${m}px`;
      hostEl.style.marginRight = `${m}px`;
    }

    // Line our centre up with the control's, from the rendered positions. This replaces
    // the per-site alignment guesswork: it works whatever the row does, including
    // melee's mb-auto-pinned bar, and needs no special case per site.
    // Only beside it: in a column (Pauper Duel Commander's sidebar) we sit below the control,
    // and centring on it pulled us up behind it, out of sight.
    const cRect = control.getBoundingClientRect();
    const hRect = hostEl.getBoundingClientRect();
    const sameRow = hRect.top < cRect.bottom && hRect.bottom > cRect.top;
    // Stacked under it, the button joins the column at its full width, as the site's own do.
    if (!sameRow && parentCs && /column/.test(parentCs.flexDirection)) { hostEl.classList.add('fill'); hostEl.style.alignSelf = 'stretch'; hostEl.style.width = '100%'; }
    if (sameRow && cRect.height && hRect.height) {
      const delta = (cRect.top + cRect.height / 2) - (hRect.top + hRect.height / 2);
      if (Math.abs(delta) > 0.5) hostEl.style.marginTop = `${Math.round(delta)}px`;
    }
  }

  const hasAnchorEntry = () => {
    try { return DomParsers.ANCHORS.some(a => location.href.includes(a.host)); }
    catch (_) { return false; }
  };

  // Moxfield and Archidekt render their toolbar from JS, so at document_idle the anchor
  // does not exist yet. Mounting straight away would take the floating fallback and stay
  // there for good — the button never moved into Moxfield's toolbar for exactly this
  // reason. So when the site HAS an anchor but it is not in the DOM yet, wait for it
  // before mounting; that also avoids flashing a floating pill that then jumps.
  // The timeout is the giving-up point: mount floating rather than nothing.
  // Astro pages hydrate their islands after this script may already have run (ManaBox's
  // deck header is one). Writing into server-rendered markup still waiting for hydration
  // makes React throw it away and render again, taking the button along and costing the
  // site its hydration: wait until no island carries `ssr` any more (10 s at most).
  const hydrating = () => !!document.querySelector('astro-island[ssr]');

  // A loading page mutates hundreds of times, and looking for the anchor queries the DOM and
  // reads layout: one look per burst of mutations (50 ms) is plenty. A timer, not a frame:
  // frames stop in a background tab, where the wait must still end.
  const perBurst = (fn) => {
    let t = null;
    return () => { if (!t) t = setTimeout(() => { t = null; fn(); }, 50); };
  };

  function mountWhenReady() {
    if (cancelWait) cancelWait();   // at most one pending wait
    if (hydrating()) {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true; obs.disconnect(); clearTimeout(timer); cancelWait = null;
        mountWhenReady();
      };
      const obs = new MutationObserver(() => { if (!hydrating()) done(); });
      obs.observe(document.documentElement, { attributes: true, attributeFilter: ['ssr'], childList: true, subtree: true });
      const timer = setTimeout(done, 10000);
      cancelWait = () => { settled = true; obs.disconnect(); clearTimeout(timer); cancelWait = null; };
      return;
    }
    if (!hasAnchorEntry() || anchorFor(document)) { mount(); return; }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      obs.disconnect();
      clearTimeout(timer);
      cancelWait = null;
      mount();
      // Gave up floating? The toolbar may still be coming (Moxfield's "Loading…" screen
      // can outlast the wait): keep looking and move into place when it shows up.
      if (host && !host.classList.contains('inline')) watchForAnchor();
    };
    const obs = new MutationObserver(perBurst(() => { if (!settled && anchorFor(document)) finish(); }));
    obs.observe(document.documentElement, { childList: true, subtree: true });
    const timer = setTimeout(finish, 8000);
    cancelWait = () => {
      settled = true;
      obs.disconnect();
      clearTimeout(timer);
      cancelWait = null;
    };
  }

  // After the floating fallback, watch a while longer for the site's action bar and
  // re-anchor the same host (its panel and listeners intact) the moment it appears. Skips
  // while the panel is open — moving it mid-use would yank it from under the pointer —
  // and stops on its own after 90 s, on unmount, or once anchored.
  function watchForAnchor() {
    if (!hasAnchorEntry()) return;
    if (cancelReanchor) cancelReanchor();
    let stopped = false;
    const obs = new MutationObserver(perBurst(() => {
      if (stopped) return;
      if (!host || host.classList.contains('inline')) { stop(); return; }
      const anchor = anchorFor(document);
      if (!anchor || !anchor.parentElement) return;
      const panel = shadow && shadow.querySelector('.panel');
      if (panel && !panel.hidden) return;
      host.classList.add('inline');
      host.style.cssText = INLINE_CSS;
      anchor.insertAdjacentElement('afterend', host);
      matchAnchorBox(host, anchor, shadow);
      stop();
    }));
    const timer = setTimeout(() => stop(), 90000);
    const stop = () => { stopped = true; obs.disconnect(); clearTimeout(timer); if (cancelReanchor === stop) cancelReanchor = null; };
    cancelReanchor = stop;
    obs.observe(document.documentElement, { childList: true, subtree: true });
  }

  // --- markup (inside the shadow root, so these class names are private) ---

  // The extension's two-overlapping-cards mark, redrawn as inline SVG so it stays sharp
  // at any size and needs no web_accessible_resources. Two-tone wherever it appears — the
  // icon's orange and teal cards, filled through the .c-back/.c-front classes — with rule
  // lines in a translucent black that reads over either fill (an earlier version stroked
  // them in the button colour, which made them vanish anywhere else). Used on the button
  // and, so the panel is identifiably ours, in the panel header.
  const MARK = `
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect class="c-back" x="3.2" y="5" width="9.6" height="14" rx="2.2"
            transform="rotate(-9 8 12)"/>
      <rect class="c-front" x="11.2" y="5" width="9.6" height="14" rx="2.2"
            transform="rotate(7 16 12)"/>
      <path d="M13.6 9.8h5M13.6 12.4h5M13.6 15h3" stroke="rgba(0,0,0,.3)" stroke-width="1.5"
            stroke-linecap="round" transform="rotate(7 16 12)"/>
    </svg>`;

  const TEMPLATE = `
    <style>
      /* Two surfaces, two treatments. The button sits on someone else's page: black with a
         light hairline and the two-tone icon, so it reads as "added by the extension" on
         any site (AGENTS.md). The panel it opens is ours — a sheet of "The Memo", the world
         of theme.css and the popup: cream paper, warm ink, teal for the one action, red for
         the alarm only — set in the host's system font, because a content script cannot load
         web fonts (no web_accessible_resources, and @font-face is per document, not per shadow
         root); only the palette and shapes travel. Those tokens are copied here because the
         host page never sees theme.css's custom properties; keep the two in step. */
      :host {
        --dc-btn: #141414; --dc-btn-hi: #1e1e1e; --dc-btn-line: rgba(255,255,255,.18);  /* on-site button */
        --dc-card-a: #e3a24f;     /* the icon's orange card (the icon keeps its own amber) */
        --dc-card-b: #56b6c9;     /* the icon's teal card   */
        /* the memo — mirrored from theme.css :root */
        --dc-bg: #f8f5f2; --dc-bg-deep: #efe9e3; --dc-elev: #ffffff;
        --dc-ink: #241c18; --dc-ink-2: #5e524b; --dc-ink-3: #7a6d64;
        --dc-line: #e8dfd8; --dc-line-strong: #d6c9bf;
        --dc-a: #a8540f; --dc-b: #137083; --dc-b-hi: #0f5d6d; --dc-brand: #8a1f16;
        --dc-lift: 0 6px 12px rgba(36,28,24,.06), 0 24px 56px rgba(36,28,24,.14);
        --dc-brand-lift: 0 2px 10px rgba(19,112,131,.30);
        --dc-font: system-ui, -apple-system, "Segoe UI", Helvetica, sans-serif;
        --dc-font-mark: var(--dc-font);
      }
      :host, * { box-sizing: border-box; }
      .fab {
        display: flex; align-items: center; gap: 8px;
        font: 600 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif;
        color: #fff; background: var(--dc-btn); border: 1px solid var(--dc-btn-line); border-radius: 999px;
        padding: 11px 16px; cursor: pointer; box-shadow: 0 2px 4px rgba(0,0,0,.5), 0 8px 20px rgba(0,0,0,.42);
      }
      .fab:hover { background: var(--dc-btn-hi); }
      .fab svg { width: 15px; height: 15px; flex: none; }
      /* The brand mark is two-tone on both surfaces — the colour lives in the icon. */
      .c-back { fill: var(--dc-card-a); }
      .c-front { fill: var(--dc-card-b); }
      /* Inline mode: sit in the site's own action bar. Deliberately keeps our brand
         colour instead of mimicking the site's buttons — the button must read as
         "added by the extension", not as a native feature of the page. */
      /* --dc-anchor-height is set from the neighbouring button so we match its size;
         it falls back to our own padding when the anchor isn't button-sized. */
      :host(.inline) .fab {
        border-radius: 4px; padding: 0 12px; font-size: 12.5px;
        box-shadow: none; white-space: nowrap;
        min-height: var(--dc-anchor-height, 30px);
      }
      /* Neighbours are text links, not buttons — sit on their line, don't tower over it. */
      :host(.compact) .fab {
        border-radius: 3px; padding: 0 7px; font-size: 11px; gap: 5px;
      }
      :host(.compact) .fab svg { width: 12px; height: 12px; }
      :host(.fill) .fab { width: 100%; justify-content: center; }

      /* --- the panel: a sheet of the memo laid over the host page ------------------- */
      .panel {
        position: fixed; z-index: 2147483647; width: 300px;
        background: var(--dc-bg); color: var(--dc-ink-2);
        border: 1px solid var(--dc-line-strong); border-radius: 14px;
        padding: 14px 16px 16px; box-shadow: var(--dc-lift);
        font: 400 13px/1.5 var(--dc-font); -webkit-font-smoothing: antialiased;
        text-align: left; color-scheme: light;   /* the native select stays light on dark sites */
      }
      .panel[hidden] { display: none; }
      .row {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding-bottom: 10px; margin-bottom: 12px; border-bottom: 1px solid var(--dc-line);
      }
      /* The panel has to say whose it is — on a host site it is otherwise an unexplained
         popup. The locked wordmark, as in the popup: the icon, "Deck" warm, bold "Compare" cool. */
      .brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
      .brand svg { width: 18px; height: 18px; flex: none; }
      .brand-name { font: 700 15px/1 var(--dc-font-mark); letter-spacing: -0.01em; color: var(--dc-a); }
      .brand-name b { color: var(--dc-b); font-weight: 800; }
      .x {
        flex: none; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 999px;
        background: none; color: var(--dc-ink-3); cursor: pointer;
        display: inline-flex; align-items: center; justify-content: center;
      }
      .x svg { width: 14px; height: 14px; }
      .x:hover { color: var(--dc-ink); background: var(--dc-bg-deep); }
      /* The printed name over the field: the popup's "Deck 2 · compare with" mark, teal
         pip and all — the deck you type here is side B. */
      .title {
        display: flex; align-items: center; gap: 7px; margin-bottom: 10px;
        font-size: 11px; font-weight: 600; letter-spacing: .14em; text-transform: uppercase;
        color: var(--dc-b);
      }
      .title .pip { width: 6px; height: 6px; border-radius: 50%; background: var(--dc-b); flex: none; }
      /* Fields are white sheets with a hairline; focus is the teal ring, as in theme.css. */
      select, input {
        display: block; width: 100%; margin: 0 0 8px; padding: 10px 14px;
        font: 400 13px/1.3 var(--dc-font); color: var(--dc-ink); background: var(--dc-elev);
        border: 1px solid var(--dc-line-strong); border-radius: 10px; outline: none;
        transition: border-color .12s, box-shadow .12s;
      }
      input::placeholder { color: var(--dc-ink-3); }
      select:focus, input:focus { border-color: var(--dc-b); box-shadow: inset 0 0 0 1px var(--dc-b); }
      select {
        appearance: none; -webkit-appearance: none; padding-right: 36px; cursor: pointer;
        background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%237a6d64' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M6 9l6 6 6-6'/></svg>");
        background-repeat: no-repeat; background-position: right 12px center; background-size: 14px;
      }
      select[hidden] { display: none; }
      /* Saved-deck search (Shared.savedDeckPicker), theme.css's rules in the panel's own tokens. */
      .deck-pick { position: relative; }
      .deck-pick[hidden], .deck-pick-list[hidden] { display: none; }
      .deck-pick-list { position: absolute; top: calc(100% - 4px); left: 0; right: 0; z-index: 2; max-height: 220px; overflow-y: auto;
        padding: 4px; background: var(--dc-elev); border: 1px solid var(--dc-line-strong); border-radius: 10px;
        box-shadow: 0 12px 28px -12px rgba(0,0,0,.35); scrollbar-width: thin; }
      .deck-pick-opt { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px;
        border-radius: 7px; font: 400 13px/1.3 var(--dc-font); color: var(--dc-ink-2); cursor: pointer; }
      .deck-pick-opt:hover, .deck-pick-opt.active { background: var(--dc-bg-deep); color: var(--dc-ink); }
      .deck-pick-opt .nm { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .deck-pick-opt .fmt { flex: none; font: 600 11px/1.2 var(--dc-font); color: var(--dc-ink-3); }
      .deck-pick-empty { padding: 7px 10px; font: 400 13px/1.3 var(--dc-font); color: var(--dc-ink-3); }
      /* The user's other deck tabs, the popup's list: one click compares with that deck. */
      .tabs[hidden] { display: none; }
      .tabs-label { margin: 0 0 6px; font: 600 11px/1.2 var(--dc-font); letter-spacing: .12em; text-transform: uppercase; color: var(--dc-ink-3); }
      .tabs-list { display: flex; flex-direction: column; gap: 6px; max-height: 150px; overflow-y: auto; margin: 0 0 12px; scrollbar-width: thin; }
      .tab {
        display: flex; align-items: center; gap: 8px; width: 100%; flex: none; text-align: left; cursor: pointer;
        padding: 8px 10px; font: 400 12px/1.3 var(--dc-font); color: var(--dc-ink);
        background: var(--dc-elev); border: 1px solid var(--dc-line); border-radius: 10px;
        transition: border-color .12s, box-shadow .12s;
      }
      .tab:hover:not(:disabled) { border-color: var(--dc-b); box-shadow: 0 1px 2px rgba(36,28,24,.06), 0 2px 6px rgba(36,28,24,.04); }
      .tab:disabled { opacity: .45; cursor: default; }
      .tab:focus-visible { outline: 2px solid var(--dc-b); outline-offset: -2px; }   /* inside: the scrolling list clips it */
      .tab-src { flex: none; font: 600 11px/1 var(--dc-font); letter-spacing: .06em; padding: 3px 8px; border-radius: 999px; background: var(--dc-bg-deep); color: var(--dc-ink-2); }
      .tab-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      /* The one action: the popup's teal pill, the only coloured shadow on the sheet. */
      .go {
        display: flex; align-items: center; justify-content: center; gap: 7px; width: 100%;
        font: 600 13px/1 var(--dc-font); color: #fff; background: var(--dc-b);
        border: 1px solid var(--dc-b); border-radius: 999px; padding: 11px 18px; cursor: pointer;
        box-shadow: var(--dc-brand-lift);
        transition: transform .16s cubic-bezier(.22,1,.36,1), box-shadow .16s, background .16s;
      }
      .go svg { width: 14px; height: 14px; flex: none; }
      .go:hover:not(:disabled) { background: var(--dc-b-hi); border-color: var(--dc-b-hi); transform: translateY(-1px); box-shadow: 0 4px 14px rgba(19,112,131,.36); }
      .go:active:not(:disabled) { transform: none; box-shadow: var(--dc-brand-lift); }
      .go:disabled { opacity: .45; cursor: default; box-shadow: none; }
      .x:focus-visible, .go:focus-visible { outline: 2px solid var(--dc-b); outline-offset: 2px; }
      /* Collapses entirely when there is nothing to say. It used to reserve a line to
         avoid a jump when a status appears, but that left dead space under the button
         for the whole time the panel is idle — which is most of it. */
      .msg { margin-top: 10px; font-size: 12px; color: var(--dc-ink-3); }
      .msg:empty { display: none; }
      .msg.err { color: var(--dc-brand); }   /* red is the alarm only, as everywhere in the memo */
      @media (prefers-reduced-motion: reduce) { .go, select, input { transition: none; } }
    </style>
    <button class="fab" part="fab" aria-expanded="false" aria-haspopup="dialog">
      ${MARK}
      <span class="fab-label"></span>
    </button>
    <div class="panel" hidden role="dialog" aria-label="Deck Compare">
      <div class="row">
        <span class="brand">${MARK}<span class="brand-name">Deck<b>Compare</b></span></span>
        <button class="x" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      </div>
      <div class="title"><span class="pip"></span><span class="title-text"></span></div>
      <div class="tabs" hidden><div class="tabs-label"></div><div class="tabs-list"></div></div>
      <div class="deck-pick" hidden></div>
      <input type="text" />
      <button class="go"><span class="go-label"></span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg></button>
      <div class="msg"></div>
    </div>`;

  // --- behaviour ---

  function wire(root) {
    const $ = (sel) => root.querySelector(sel);
    const fab = $('.fab'), panel = $('.panel'), input = $('input');
    const select = $('.deck-pick'), go = $('.go'), msg = $('.msg');

    $('.fab-label').textContent = M('compare');
    // The fields pick the second deck: the popup's own label, in side B's ink (this page is deck 1).
    $('.title-text').textContent = `Deck 2 · ${M('compareAgainst')}`;
    input.placeholder = M('pasteADeckUrl');
    input.setAttribute('aria-label', M('pasteADeckUrl'));
    $('.go-label').textContent = M('compare');
    $('.tabs-label').textContent = M('openTabsLabel');

    const setMsg = (text, isErr) => { msg.textContent = text; msg.className = isErr ? 'msg err' : 'msg'; };

    // The panel is position:fixed and placed from the button's own rect, so no overflow
    // or stacking context on the host page can clip it. Clamped to stay on screen.
    function placePanel() {
      const b = fab.getBoundingClientRect();
      const w = panel.offsetWidth || 300, margin = 8;
      const left = Math.min(Math.max(margin, b.right - w), innerWidth - w - margin);
      const below = b.bottom + margin;
      const fitsBelow = below + panel.offsetHeight <= innerHeight - margin;
      panel.style.left = `${Math.round(left)}px`;
      panel.style.top = fitsBelow
        ? `${Math.round(below)}px`
        : `${Math.round(Math.max(margin, b.top - panel.offsetHeight - margin))}px`;
    }

    // returnFocus is off for outside clicks: the user already clicked somewhere on the
    // host page, and pulling focus back to our button would steal it from them.
    const setOpen = (open, returnFocus = true, byKeyboard = false) => {
      panel.hidden = !open;
      fab.setAttribute('aria-expanded', String(open));
      // The saved-deck picker resolves later and may un-hide the <select>: place the panel
      // now so it appears at once, then again when the sheet has its final height.
      if (open) {
        placePanel();
        input.focus();
        fillSavedDecks(select).then(() => { if (!panel.hidden) placePanel(); });
        fillOpenTabs($('.tabs'), $('.tabs-list')).then(() => {
          if (panel.hidden) return;
          placePanel();
          // An open deck tab is the likeliest second deck: a keyboard user starts on it (unless
          // already typing). A mouse open keeps the caret in the field: open, paste, Enter must
          // compare the pasted deck, not the first tab.
          const first = root.querySelector('.tab');
          if (byKeyboard && first && root.activeElement === input && !input.value) first.focus();
        });
      }
      else if (returnFocus) fab.focus();
    };

    fab.addEventListener('click', (e) => setOpen(panel.hidden, true, e.detail === 0));   // detail 0: Enter or Space
    // Window/document listeners share one AbortController so unmount() removes
    // them all: each popup toggle cycle used to stack another permanent set, each
    // retaining its detached shadow tree. Shadow-internal listeners need none —
    // they die with the host element.
    const ac = new AbortController();
    unwire = () => ac.abort();
    addEventListener('resize', () => { if (!panel.hidden) placePanel(); }, { passive: true, signal: ac.signal });
    // Passive: this only reads the button's rect and writes the panel's own position,
    // so it must never be allowed to block the host page's scrolling.
    addEventListener('scroll', () => { if (!panel.hidden) placePanel(); }, { capture: true, passive: true, signal: ac.signal });
    $('.x').addEventListener('click', () => setOpen(false));

    // Escape and a click outside close it, like every other panel on the page; so does the
    // keyboard leaving it for the page (Tab past Compare used to leave it open behind).
    root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) setOpen(false); });
    panel.addEventListener('focusout', (e) => {
      if (!panel.hidden && e.relatedTarget && !root.contains(e.relatedTarget)) setOpen(false, false);
    });
    document.addEventListener('click', (e) => {
      if (!panel.hidden && !e.composedPath().includes(host)) setOpen(false, false);
    }, { signal: ac.signal });

    // An open deck tab compares at once, as in the popup: it is the most common second deck.
    $('.tabs-list').addEventListener('click', (e) => {
      const tab = e.target.closest('.tab');
      if (!tab || go.disabled) return;
      input.value = tab.dataset.url;
      root.querySelectorAll('.tab').forEach((b) => { b.disabled = true; });
      go.click();
    });

    // Picking a saved deck fills the input, so there's a single source of truth.
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });

    go.addEventListener('click', async () => {
      const target = input.value.trim();
      if (!target) { setMsg(M('pasteOrSelect'), true); return; }
      go.disabled = true;
      let opened = false;
      try {
        opened = await runComparison(target, setMsg);
      } catch (err) {
        setMsg(`${M('error')} ${err.message}`, true);
      }
      go.disabled = false;
      if (opened) setOpen(false, false);   // the results are in their tab: nothing left to do here
      root.querySelectorAll('.tab').forEach((b) => { b.disabled = false; });
    });
  }

  // Offer the decks the user already loaded in the popup (Moxfield/Archidekt/Magic-Ville).
  // Stays hidden unless at least one real deck was added: an empty picker showing only
  // "select a deck" is noise, and looks broken. Rebuilt on every open (no fill-once
  // latch), so decks loaded in the popup after this page loaded still show up.
  async function fillSavedDecks(select) {
    try {
      const decks = await Shared.getSavedDecks();
      Shared.savedDeckPicker(select, decks, { placeholder: M('searchSavedDecks', [String(decks.length)]), empty: M('noDeckMatches'),
        onPick: (d) => { root.querySelector('input:not([type=search])').value = d.url; } });
    } catch (_) { /* nothing saved — the URL field still works */ }
  }

  // The user's other deck tabs, every window, this one first (the background lists them:
  // content scripts cannot).
  // Rebuilt on every open; hidden when there are none.
  async function fillOpenTabs(box, list) {
    let tabs = [];
    try { tabs = ((await send({ type: 'LIST_DECK_TABS' })) || {}).tabs || []; } catch (_) { /* none */ }
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const oneSite = new Set(tabs.map((t) => t.label)).size === 1;   // then the chip tells nothing apart
    box.querySelector('.tabs-label').textContent = `${M('openTabsLabel')} (${tabs.length})`;
    list.innerHTML = tabs.map((t) =>
      `<button type="button" class="tab" data-url="${esc(t.url)}" title="${esc(t.title)}">` +
      (oneSite ? '' : `<span class="tab-src">${esc(t.label)}</span>`) + `<span class="tab-name">${esc(t.title)}</span></button>`
    ).join('');
    box.hidden = !tabs.length;
  }

  const send = (msg) => new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      const err = chrome.runtime.lastError;
      err ? reject(new Error(err.message)) : resolve(resp);
    });
  });

  const boardsEmpty = (d) => !d
    || (!Object.keys(d.mainboard || {}).length && !Object.keys(d.commanders || {}).length);

  // Same sequence as popup.js runComparison, minus the popup-only UI bits.
  async function runComparison(targetUrl, setMsg) {
    // Deck B never depends on deck A, so start it now instead of after A resolves —
    // popup.js fetches in parallel for the same reason; paying the only real wait
    // twice in series was the cost of the serial version. The guard keeps an early
    // return from surfacing as an unhandled rejection.
    const targetPromise = send({ type: 'FETCH_DECK', url: targetUrl });
    targetPromise.catch(() => {});

    const site = Shared.SUPPORTED_SITES.find((s) => location.href.includes(s.pattern));
    setMsg(`${M('readingDeck')} ${site ? site.label : location.hostname}…`);
    let deckA = Shared.normalizeDeck(DomParsers.parseDeckFromCurrentSite(document, location.href));

    if (!deckA || deckA._needsApiFetch || boardsEmpty(deckA)) {
      setMsg(M('fetchingApi'));
      const resp = await send({ type: 'FETCH_DECK', url: location.href });
      if (resp.error) { setMsg(`${M('error')} ${resp.error}`, true); return; }
      deckA = resp.deck;
    }
    if (boardsEmpty(deckA)) { setMsg(M('unableToRead'), true); return; }

    setMsg(M('fetchingSecond'));
    const targetResp = await targetPromise;
    if (targetResp.error) { setMsg(`${M('error')} ${targetResp.error}`, true); return; }

    setMsg(M('openingResults'));
    deckA.url = location.href;
    targetResp.deck.url = targetUrl;
    await chrome.storage.local.set({ compareData: { deckA, deckB: targetResp.deck } });
    await send({ type: 'OPEN_COMPARE' });   // content scripts can't call chrome.tabs
    setMsg('');
    return true;
  }
})();
