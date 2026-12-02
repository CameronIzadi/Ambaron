// take_apart.js: runs inside the page for take_apart.py. It is added before the page's own scripts, so
// that it can note which script starts a motion, and it only reads: nothing here types, submits or clicks.
//
// Part 1 (instruments) wraps a few browser functions and writes down who called them:
//   Element.animate, IntersectionObserver, addEventListener for scroll and pointer events,
//   requestAnimationFrame, and writes to an element's inline style.
// It also listens for every transition and animation that starts, and for class changes.
// Part 2 (extract) reads the finished page: outline, layout, type, declared motion, media, forms.
(() => {
  if (window.top !== window || window.__ta) return;
  const TA = (window.__ta = {
    phase: 'load', animate: [], io: [], listeners: {}, writes: new Map(), raf: {}, rafN: 0,
    trans: new Map(), anims: new Map(), mut: new Map(), mutOn: false,
  });
  const R = (n) => Math.round(n * 10) / 10;

  // A short readable address for an element: up to four steps of tag, id, first classes and position.
  const one = (e) => {
    let s = e.tagName.toLowerCase();
    if (e.id && /^[a-zA-Z][\w-]{0,40}$/.test(e.id)) s += '#' + e.id;
    const c = ((e.getAttribute && e.getAttribute('class')) || '').trim().split(/\s+/).filter((x) => x && x.length < 36).slice(0, 3);
    if (c.length) s += '.' + c.join('.');
    return s;
  };
  const P = (TA.P = (el) => {
    if (!el || el.nodeType !== 1) return el === document ? 'document' : el === window ? 'window' : '';
    const parts = [];
    let e = el;
    for (let i = 0; i < 4 && e && e !== document.documentElement; i++, e = e.parentElement) {
      let s = one(e);
      const p = e.parentElement;
      if (p) {
        const sib = [...p.children].filter((x) => x.tagName === e.tagName);
        if (sib.length > 1) s += ':nth-of-type(' + (sib.indexOf(e) + 1) + ')';
      }
      parts.unshift(s);
    }
    return parts.join(' > ');
  });
  // The first script address on the call stack that is the page's own (ours has no address).
  const where = () => {
    const lines = (new Error().stack || '').split('\n');
    for (const l of lines) {
      const m = l.match(/((?:https?|file):\/\/[^\s)]+?):(\d+):(\d+)\)?$/);
      if (m) return m[1] + ':' + m[2] + ':' + m[3];
    }
    return 'inline';
  };
  const safe = (v) => {
    try { const s = JSON.stringify(v); return s && s.length > 900 ? s.slice(0, 900) + '...' : s === undefined ? null : JSON.parse(s); } catch (e) { return String(v).slice(0, 200); }
  };

  // ---- Part 1: instruments -------------------------------------------------------------------------
  const PLAIN = !!window.__taPlain;
  if (!PLAIN) try {
    const orig = Element.prototype.animate;
    Element.prototype.animate = function (kf, opt) {
      try { if (TA.animate.length < 400) TA.animate.push({ el: P(this), keyframes: safe(kf), options: safe(opt), from: where(), phase: TA.phase, y: Math.round(scrollY) }); } catch (e) {}
      return orig.apply(this, arguments);
    };
  } catch (e) {}

  if (!PLAIN) try {
    const IO = window.IntersectionObserver;
    if (IO) {
      window.IntersectionObserver = class extends IO {
        constructor(cb, opt) {
          super(cb, opt);
          const rec = { from: where(), rootMargin: this.rootMargin, thresholds: [...this.thresholds].slice(0, 12), root: opt && opt.root ? P(opt.root) : null, targets: 0, samples: [] };
          this.__rec = rec;
          if (TA.io.length < 300) TA.io.push(rec);
        }
        observe(t) {
          try { const r = this.__rec; r.targets++; if (r.samples.length < 4) r.samples.push(P(t)); } catch (e) {}
          return super.observe(t);
        }
      };
    }
  } catch (e) {}

  if (!PLAIN) try {
    const add = EventTarget.prototype.addEventListener;
    const WATCH = /^(scroll|wheel|touchmove|mousemove|pointermove|mouseenter|mouseover|pointerenter)$/;
    EventTarget.prototype.addEventListener = function (type, fn, opt) {
      try {
        if (WATCH.test(type)) {
          const tgt = this === window ? 'window' : this === document ? 'document' : this === document.body ? 'body' : this && this.nodeType === 1 ? 'element' : 'other';
          const passive = opt && typeof opt === 'object' ? opt.passive : undefined;
          const k = type + '|' + tgt + '|' + passive + '|' + where();
          const r = TA.listeners[k] || (Object.keys(TA.listeners).length < 400 ? (TA.listeners[k] = { n: 0, sample: tgt === 'element' ? P(this) : tgt }) : null);
          if (r) r.n++;
        }
      } catch (e) {}
      return add.apply(this, arguments);
    };
  } catch (e) {}

  if (!PLAIN) try {
    const raf = window.requestAnimationFrame;
    window.requestAnimationFrame = function (cb) {
      try { TA.rafN++; if (TA.rafN < 400 || TA.rafN % 97 === 0) { const w = where(); TA.raf[w] = (TA.raf[w] || 0) + 1; } } catch (e) {}
      return raf.call(window, cb);
    };
  } catch (e) {}

  if (!PLAIN) try {
    const owner = new WeakMap();
    const note = (el, prop, val) => {
      if (!el) return;
      let m = TA.writes.get(el);
      if (!m) { if (TA.writes.size >= 700) return; m = {}; TA.writes.set(el, m); }
      let r = m[prop];
      if (!r) { if (Object.keys(m).length >= 14) return; r = m[prop] = { n: 0, first: String(val).slice(0, 140), from: where(), y0: Math.round(scrollY), phases: {} }; }
      r.n++; r.last = String(val).slice(0, 140); r.y1 = Math.round(scrollY); r.phases[TA.phase] = (r.phases[TA.phase] || 0) + 1;
    };
    for (const proto of [HTMLElement.prototype, SVGElement.prototype]) {
      const d = Object.getOwnPropertyDescriptor(proto, 'style');
      if (d && d.get) {
        Object.defineProperty(proto, 'style', {
          configurable: true, enumerable: d.enumerable,
          get() { const s = d.get.call(this); try { owner.set(s, this); } catch (e) {} return s; },
          set(v) { try { note(this, 'cssText', v); } catch (e) {} return d.set ? d.set.call(this, v) : undefined; },
        });
      }
    }
    const SP = CSSStyleDeclaration.prototype;
    const sp = SP.setProperty;
    SP.setProperty = function (p, v) { try { note(owner.get(this), String(p), v); } catch (e) {} return sp.apply(this, arguments); };
    const PROPS = ['transform', 'opacity', 'translate', 'scale', 'rotate', 'filter', 'clipPath', 'height', 'width', 'maxHeight', 'top', 'left', 'strokeDashoffset', 'backgroundPosition', 'visibility', 'display', 'cssText'];
    for (const p of PROPS) {
      const d = Object.getOwnPropertyDescriptor(SP, p);
      if (d && d.set) Object.defineProperty(SP, p, { configurable: true, enumerable: d.enumerable, get: d.get, set(v) { try { note(owner.get(this), p, v); } catch (e) {} return d.set.call(this, v); } });
    }
  } catch (e) {}

  // Which of an element's transitions applies to one property, with its timing.
  const tOf = (el, prop) => {
    const s = getComputedStyle(el);
    const props = s.transitionProperty.split(',').map((x) => x.trim());
    const pick = (list, i) => { const a = list.split(/,(?![^(]*\))/).map((x) => x.trim()); return a[i % a.length]; };
    // the last entry that names the property (or all, or its shorthand) is the one CSS uses
    let i = -1;
    props.forEach((x, n) => { if (x === prop || x === 'all' || prop.startsWith(x + '-')) i = n; });
    if (i < 0) i = 0;
    return { dur: pick(s.transitionDuration, i), delay: pick(s.transitionDelay, i), ease: pick(s.transitionTimingFunction, i) };
  };
  const inView = (el) => { const r = el.getBoundingClientRect(); return R(r.top / innerHeight); };
  document.addEventListener('transitionrun', (e) => {
    try {
      const el = e.target; if (!el || el.nodeType !== 1) return;
      const k = P(el) + '|' + e.propertyName + '|' + TA.phase.split(':')[0];
      let r = TA.trans.get(k);
      if (!r) { if (TA.trans.size >= 2500) return; r = { el: P(el), prop: e.propertyName, ...tOf(el, e.propertyName), phase: TA.phase, y: Math.round(scrollY), top: inView(el), t: Math.round(performance.now()), n: 0 }; TA.trans.set(k, r); }
      r.n++;
    } catch (err) {}
  }, true);
  document.addEventListener('transitionstart', (e) => {
    try {
      const el = e.target; if (!el || el.nodeType !== 1) return;
      const r = TA.trans.get(P(el) + '|' + e.propertyName + '|' + TA.phase.split(':')[0]);
      if (r && r.n === 1 && !r.moved) { r.moved = true; r.y = Math.round(scrollY); r.top = inView(el); r.t = Math.round(performance.now()); }
    } catch (err) {}
  }, true);
  document.addEventListener('animationstart', (e) => {
    try {
      const el = e.target; if (!el || el.nodeType !== 1) return;
      const k = P(el) + '|' + e.animationName + '|' + TA.phase.split(':')[0];
      let r = TA.anims.get(k);
      if (!r) {
        if (TA.anims.size >= 1500) return;
        const s = getComputedStyle(el, e.pseudoElement || null);
        r = { el: P(el) + (e.pseudoElement || ''), name: e.animationName, dur: s.animationDuration, delay: s.animationDelay, ease: s.animationTimingFunction, iter: s.animationIterationCount, fill: s.animationFillMode, dir: s.animationDirection, phase: TA.phase, y: Math.round(scrollY), top: inView(el), t: Math.round(performance.now()), n: 0 };
        TA.anims.set(k, r);
      }
      r.n++;
    } catch (err) {}
  }, true);
  try {
    new MutationObserver((list) => {
      if (!TA.mutOn) return;
      for (const m of list) {
        const el = m.target; if (!el || el.nodeType !== 1) continue;
        const was = new Set((m.oldValue || '').split(/\s+/).filter(Boolean));
        const now = new Set(((el.getAttribute('class')) || '').split(/\s+/).filter(Boolean));
        const add = [...now].filter((x) => !was.has(x)), rem = [...was].filter((x) => !now.has(x));
        if (!add.length && !rem.length) continue;
        let r = TA.mut.get(el);
        if (!r) { if (TA.mut.size >= 900) continue; r = []; TA.mut.set(el, r); }
        if (r.length < 6) r.push({ add: add.slice(0, 6), rem: rem.slice(0, 6), y: Math.round(scrollY), top: inView(el), phase: TA.phase });
      }
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  } catch (e) {}

  // Animations alive right now, the page's own script-made ones included.
  TA.running = () => {
    const out = [];
    let list = [];
    try { list = document.getAnimations(); } catch (e) {}
    for (const a of list.slice(0, 600)) {
      try {
        const ef = a.effect, t = ef && ef.getTiming ? ef.getTiming() : {};
        const tl = a.timeline;
        const kind = a.constructor.name;
        const kf = ef && ef.getKeyframes ? ef.getKeyframes().slice(0, 8).map((k) => { const o = {}; for (const p in k) if (!/^(composite|computedOffset)$/.test(p) && k[p] !== null && k[p] !== 'auto') o[p] = String(k[p]).slice(0, 120); return o; }) : [];
        out.push({
          kind, name: a.animationName || a.transitionProperty || a.id || '', el: ef && ef.target ? P(ef.target) + (ef.pseudoElement || '') : '',
          dur: t.duration, delay: t.delay, ease: t.easing, iter: t.iterations === Infinity ? 'infinite' : t.iterations, fill: t.fill, dir: t.direction, state: a.playState,
          timeline: tl ? tl.constructor.name : 'none', axis: tl && tl.axis ? tl.axis : undefined, subject: tl && tl.subject ? P(tl.subject) : undefined, source: tl && tl.source ? P(tl.source) : undefined,
          rangeStart: a.rangeStart ? safe(a.rangeStart) : undefined, rangeEnd: a.rangeEnd ? safe(a.rangeEnd) : undefined,
          y: Math.round(scrollY), phase: TA.phase, keyframes: kf,
        });
      } catch (e) {}
    }
    return out;
  };

  TA.dump = () => ({
    animate: TA.animate, io: TA.io, raf: TA.raf, rafCalls: TA.rafN,
    listeners: Object.entries(TA.listeners).map(([k, v]) => { const [type, target, passive, from] = k.split('|'); return { type, target, passive, from, n: v.n, sample: v.sample }; }),
    writes: [...TA.writes.entries()].filter(([el]) => el.isConnected).map(([el, m]) => ({ el: P(el), props: m })),
    transitions: [...TA.trans.values()], animations: [...TA.anims.values()],
    classChanges: [...TA.mut.entries()].filter(([el]) => el.isConnected).map(([el, r]) => ({ el: P(el), changes: r })),
  });

  // The header's look, read at the top and again after scrolling, to see what changes.
  TA.header = () => {
    const cand = [...document.querySelectorAll('header, nav, [role=banner]')].concat([...document.body.querySelectorAll('body > *, body > * > *')]);
    for (const e of cand) {
      const s = getComputedStyle(e), r = e.getBoundingClientRect();
      if ((s.position === 'fixed' || s.position === 'sticky') && r.top < 60 && r.top > -200 && r.width > innerWidth * 0.5 && r.height > 30 && r.height < 220) {
        return { el: P(e), position: s.position, top: R(r.top), h: R(r.height), w: R(r.width), bg: s.backgroundColor, backdrop: s.backdropFilter, shadow: s.boxShadow, border: s.borderBottomWidth + ' ' + s.borderBottomColor, transform: s.transform, opacity: s.opacity, radius: s.borderRadius, y: Math.round(scrollY) };
      }
    }
    const h = document.querySelector('header, nav');
    if (h) { const s = getComputedStyle(h), r = h.getBoundingClientRect(); return { el: P(h), position: s.position, top: R(r.top), h: R(r.height), w: R(r.width), bg: s.backgroundColor, y: Math.round(scrollY) }; }
    return null;
  };

  // ---- hover: what a control looks like before and after the pointer is on it ------------------------
  const HOVER_PROPS = ['color', 'backgroundColor', 'backgroundImage', 'borderTopColor', 'boxShadow', 'transform', 'translate', 'scale', 'opacity', 'filter', 'textDecorationLine', 'clipPath', 'width', 'height'];
  const snap = (root) => [root, ...[...root.querySelectorAll('*')].slice(0, 40)].map((e) => { const s = getComputedStyle(e); const o = {}; for (const p of HOVER_PROPS) o[p] = s[p]; if (s.borderTopWidth === '0px') o.borderTopColor = ''; return o; });
  TA.hoverTargets = () => {
    const seen = new Set(), out = [];
    TA._hover = [];
    const vis = (e) => { const s = getComputedStyle(e), r = e.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 20 && r.height > 14; };
    const push = (e, kind) => {
      const r = e.getBoundingClientRect();
      const sig = kind + '|' + e.tagName + '|' + (e.getAttribute('class') || '').split(/\s+/).slice(0, 4).join('.') + '|' + Math.round(r.height / 8);
      if (seen.has(sig) || !vis(e)) return;
      seen.add(sig);
      TA._hover.push(e);
      out.push({ i: TA._hover.length - 1, kind, el: P(e), text: (e.innerText || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60), w: R(r.width), h: R(r.height) });
    };
    const head = document.querySelector('header, nav');
    if (head) [...head.querySelectorAll('a, button')].slice(0, 30).forEach((e) => out.filter((o) => o.kind === 'nav').length < 4 && push(e, 'nav'));
    for (const e of document.querySelectorAll('a, button, [role=button], [role=tab], summary')) {
      if (out.length >= 22) break;
      if (head && head.contains(e)) continue;
      const r = e.getBoundingClientRect();
      push(e, r.width >= 180 && r.height >= 100 ? 'card' : e.tagName === 'A' && getComputedStyle(e).backgroundColor === 'rgba(0, 0, 0, 0)' ? 'link' : 'button');
    }
    for (const e of document.querySelectorAll('div, li, article')) {
      if (out.length >= 28) break;
      const s = getComputedStyle(e), r = e.getBoundingClientRect();
      if (s.cursor === 'pointer' && r.width >= 180 && r.height >= 100 && r.width < innerWidth * 0.9) push(e, 'card');
    }
    return out;
  };
  TA.hoverPoint = (i) => { const e = TA._hover[i]; e.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = e.getBoundingClientRect(); TA._snap = snap(e); return { x: r.left + Math.min(r.width / 2, 400), y: r.top + r.height / 2 }; };
  TA.hoverDiff = (i) => {
    const e = TA._hover[i], after = snap(e), els = [e, ...[...e.querySelectorAll('*')].slice(0, 40)], out = [];
    after.forEach((a, n) => { const b = TA._snap[n]; if (!b) return; for (const p of HOVER_PROPS) if (a[p] !== b[p]) out.push({ el: n === 0 ? '(itself)' : one(els[n]), prop: p, from: String(b[p]).slice(0, 110), to: String(a[p]).slice(0, 110) }); });
    return out.slice(0, 24);
  };

  // ---- Part 2: extract -----------------------------------------------------------------------------
  TA.unreadableSheets = () => { const out = []; for (const s of document.styleSheets) { try { void s.cssRules; } catch (e) { if (s.href) out.push(s.href); } } return out; };

  TA.extract = (args) => {
    args = args || {};
    const sx = scrollX, sy = scrollY, VW = innerWidth, VH = innerHeight;
    const pageH = document.documentElement.scrollHeight;
    const cs = (e) => getComputedStyle(e);
    const box = (e) => { const r = e.getBoundingClientRect(); return { x: R(r.left + sx), y: R(r.top + sy), w: R(r.width), h: R(r.height) }; };
    const vis = (e, s) => { s = s || cs(e); if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false; const r = e.getBoundingClientRect(); return r.width > 0.5 && r.height > 0.5; };
    const txt = (e, n) => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, n || 80);
    const clear = (c) => !c || c === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(c);
    const bgOf = (e) => { for (let x = e; x && x.nodeType === 1; x = x.parentElement) { const s = cs(x); if (!clear(s.backgroundColor)) return s.backgroundColor; if (s.backgroundImage && s.backgroundImage !== 'none') return s.backgroundImage.slice(0, 140); } return 'rgb(255, 255, 255)'; };
    const SKIP = /^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE|BR|WBR)$/;
    const kids = (e) => { const out = []; for (const c of e.children) { if (SKIP.test(c.tagName)) continue; const q = cs(c); if (q.display === 'contents') out.push(...kids(c)); else if (vis(c, q)) out.push(c); } return out; };
    const own = (s) => { const o = {}; if (!clear(s.backgroundColor)) o.bg = s.backgroundColor; else if (s.backgroundImage !== 'none') o.bg = s.backgroundImage.slice(0, 100); if (parseFloat(s.borderTopWidth) > 0 && !clear(s.borderTopColor)) o.border = s.borderTopWidth + ' ' + s.borderTopStyle + ' ' + s.borderTopColor; if (s.boxShadow !== 'none') o.shadow = s.boxShadow.slice(0, 160); if (s.borderRadius !== '0px') o.radius = s.borderRadius; if (s.padding !== '0px') o.pad = s.padding; if (s.backdropFilter && s.backdropFilter !== 'none') o.backdrop = s.backdropFilter; if (s.overflow !== 'visible') o.overflow = s.overflow; return o; };

    // -- outline: the page's sections in order
    const flow = (e) => kids(e).filter((c) => { const s = cs(c), r = c.getBoundingClientRect(); if (s.position === 'absolute') return false; return r.height >= 24 && (r.width >= VW * 0.5 || s.position === 'fixed' || s.position === 'sticky'); });
    let secs = flow(document.body);
    if (!secs.length) secs = kids(document.body).filter((c) => { const r = c.getBoundingClientRect(); return r.height >= 24 && r.width >= VW * 0.5; });
    for (let pass = 0; pass < 7; pass++) {
      const out = []; let changed = false;
      for (const s of secs) {
        const r = s.getBoundingClientRect(), k = flow(s);
        const big = r.height > Math.max(VH * 1.7, pageH * 0.45) || s.tagName === 'MAIN';
        const named = /^(SECTION|HEADER|FOOTER|NAV)$/.test(s.tagName);
        if (big && k.length >= 2 && (!named || r.height > pageH * 0.6)) { out.push(...k); changed = true; }
        else if (big && k.length === 1 && !named) { out.push(k[0]); changed = true; }
        else out.push(s);
      }
      secs = out; if (!changed) break;
    }
    const sectionOf = (e) => secs.findIndex((s) => s === e || s.contains(e));
    const outline = secs.slice(0, 80).map((s, i) => {
      const st = cs(s), b = box(s);
      let content = null;
      const walk = (e, d) => { if (d > 5) return; for (const c of kids(e)) { const r = c.getBoundingClientRect(); if (r.width < VW - 8 && r.width >= Math.min(280, VW * 0.6) && r.height >= b.h * 0.4) { if (!content || r.width > content.w) { const q = cs(c); content = { el: P(c), x: R(r.left + sx), w: R(r.width), maxWidth: q.maxWidth, padL: q.paddingLeft, padR: q.paddingRight, marginL: q.marginLeft }; } } else if (r.width >= VW - 8) walk(c, d + 1); } };
      walk(s, 0);
      return {
        i, el: P(s), tag: s.tagName.toLowerCase(), id: s.id || undefined, ...b, position: st.position, bg: bgOf(s), color: st.color, padTop: st.paddingTop, padBottom: st.paddingBottom,
        content, headings: [...s.querySelectorAll('h1, h2, h3')].filter((h) => vis(h)).slice(0, 8).map((h) => ({ tag: h.tagName.toLowerCase(), text: txt(h, 110), size: cs(h).fontSize })),
        counts: { links: s.querySelectorAll('a').length, buttons: s.querySelectorAll('button').length, images: s.querySelectorAll('img, picture').length, videos: s.querySelectorAll('video').length, canvases: s.querySelectorAll('canvas').length, svgs: s.querySelectorAll('svg').length, iframes: s.querySelectorAll('iframe').length },
        text: txt(s, 200),
      };
    });

    // -- declared styles: every rule sheet the page uses, the ones on other hosts read from their text
    const keyframes = {}, transRules = [], animRules = [], hoverRules = [], layoutRules = [], fontFaces = [], tokens = {}, media = {}, scrollRules = [], properties = [];
    let nRules = 0, reduced = 0;
    const LAYOUT = ['grid-template-columns', 'grid-template-rows', 'grid-template-areas', 'grid-auto-flow', 'grid-auto-columns', 'grid-auto-rows', 'grid-column', 'grid-row', 'grid-area', 'flex', 'flex-basis', 'flex-grow', 'flex-direction', 'flex-wrap', 'gap', 'column-gap', 'row-gap', 'max-width', 'min-width', 'width', 'min-height', 'height', 'aspect-ratio', 'columns', 'column-count', 'padding', 'padding-inline', 'padding-block', 'padding-left', 'padding-top', 'margin-inline', 'position', 'top', 'justify-content', 'align-items', 'place-items', 'container-type'];
    const SCROLLY = ['scroll-snap-type', 'scroll-snap-align', 'scroll-behavior', 'animation-timeline', 'animation-range', 'view-timeline', 'view-timeline-name', 'scroll-timeline', 'scroll-timeline-name', 'overscroll-behavior', 'will-change', 'view-transition-name', 'transition-behavior', 'offset-path'];
    const base = (sel) => sel.replace(/:not\(\s*:(hover|focus-visible|focus-within|focus|active)\s*\)/g, '').replace(/::?(before|after|placeholder|selection|marker|backdrop|first-line|first-letter|file-selector-button|-webkit-[\w-]+|-moz-[\w-]+)/g, '').replace(/:(hover|focus-visible|focus-within|focus|active|visited|checked|disabled|target)/g, '');
    const count = (sel) => { try { return document.querySelectorAll(base(sel) || '*').length; } catch (e) { return -1; } };
    const sample = (sel) => { try { const e = document.querySelector(base(sel) || '*'); return e ? P(e) : ''; } catch (e) { return ''; } };
    const walkRules = (rules, ctx, depth) => {
      if (!rules || depth > 8) return;
      for (const rule of rules) {
        nRules++;
        const kind = rule.constructor.name;
        if (kind === 'CSSKeyframesRule') { if (Object.keys(keyframes).length < 300) keyframes[rule.name] = { frames: [...rule.cssRules].slice(0, 24).map((k) => ({ at: k.keyText, style: k.style.cssText.slice(0, 400) })), media: ctx || undefined }; continue; }
        if (kind === 'CSSFontFaceRule') { if (fontFaces.length < 120) fontFaces.push({ family: rule.style.getPropertyValue('font-family'), weight: rule.style.getPropertyValue('font-weight'), style: rule.style.getPropertyValue('font-style'), display: rule.style.getPropertyValue('font-display'), src: (rule.style.getPropertyValue('src') || '').slice(0, 260), range: (rule.style.getPropertyValue('unicode-range') || '').slice(0, 40) }); continue; }
        if (kind === 'CSSPropertyRule') { if (properties.length < 80) properties.push({ name: rule.name, syntax: rule.syntax, initial: rule.initialValue }); continue; }
        if (kind === 'CSSImportRule') { try { walkRules(rule.styleSheet && rule.styleSheet.cssRules, ctx, depth + 1); } catch (e) {} continue; }
        if (kind === 'CSSMediaRule') { const c = rule.conditionText || (rule.media && rule.media.mediaText) || ''; media[c] = (media[c] || 0) + rule.cssRules.length; if (/prefers-reduced-motion/.test(c)) reduced += rule.cssRules.length; walkRules(rule.cssRules, (ctx ? ctx + ' and ' : '') + c, depth + 1); continue; }
        if (kind === 'CSSStyleRule') {
          const st = rule.style, sel = rule.selectorText || '';
          const T = st.getPropertyValue('transition') || [st.getPropertyValue('transition-property'), st.getPropertyValue('transition-duration'), st.getPropertyValue('transition-timing-function'), st.getPropertyValue('transition-delay')].filter(Boolean).join(' ');
          const A = st.getPropertyValue('animation') || [st.getPropertyValue('animation-name'), st.getPropertyValue('animation-duration'), st.getPropertyValue('animation-timing-function'), st.getPropertyValue('animation-delay'), st.getPropertyValue('animation-iteration-count'), st.getPropertyValue('animation-fill-mode')].filter(Boolean).join(' ');
          if (T && T !== 'none') { const n = count(sel); if (n > 0 && transRules.length < 700) transRules.push({ sel: sel.slice(0, 200), transition: T.slice(0, 260), media: ctx || undefined, matches: n, sample: sample(sel) }); }
          if (A && A !== 'none') { const n = count(sel); if (n > 0 && animRules.length < 400) animRules.push({ sel: sel.slice(0, 200), animation: A.slice(0, 260), timeline: st.getPropertyValue('animation-timeline') || undefined, range: st.getPropertyValue('animation-range') || undefined, media: ctx || undefined, matches: n, sample: sample(sel) }); }
          if (/:hover/.test(sel)) { const n = count(sel); if (n > 0 && hoverRules.length < 500) hoverRules.push({ sel: sel.slice(0, 200), style: st.cssText.slice(0, 320), media: ctx || undefined, matches: n }); }
          const sc = {}; for (const p of SCROLLY) { const v = st.getPropertyValue(p); if (v && !/^(normal|auto|none)(,\s*(normal|auto|none))*$/.test(v)) sc[p] = v.slice(0, 120); }
          if (st.getPropertyValue('position') === 'sticky') sc.position = 'sticky';
          if (Object.keys(sc).length) { const n = count(sel); if (n > 0 && scrollRules.length < 300) scrollRules.push({ sel: sel.slice(0, 200), ...sc, media: ctx || undefined, matches: n }); }
          const lay = {}; let any = false; for (const p of LAYOUT) { const v = st.getPropertyValue(p); if (v) { lay[p] = v.slice(0, 160); any = true; } }
          if (any && !sel.includes('&')) layoutRules.push({ sel, lay, media: ctx || undefined });
          if (/^(:root|html|body|:host|\*|:where\(:root\))/.test(sel) || /:root/.test(sel)) { for (let i = 0; i < st.length; i++) { const p = st[i]; if (p.startsWith('--') && Object.keys(tokens).length < 500) { const v = st.getPropertyValue(p).trim(); if (/ease|duration|delay|motion|transition|anim|radius|round|space|spacing|gap|gutter|container|max-w|width|font|size|leading|tracking|shadow/i.test(p) || /cubic-bezier|linear\(|^[\d.]+m?s$/.test(v)) tokens[p] = v.slice(0, 160); } } }
          if (rule.cssRules && rule.cssRules.length) walkRules(rule.cssRules, ctx, depth + 1);
          continue;
        }
        if (rule.cssRules) { const label = kind === 'CSSSupportsRule' ? '@supports ' + rule.conditionText : kind === 'CSSContainerRule' ? '@container ' + (rule.conditionText || rule.containerQuery || '') : kind === 'CSSStartingStyleRule' ? '@starting-style' : ''; walkRules(rule.cssRules, label ? (ctx ? ctx + ' and ' : '') + label : ctx, depth + 1); }
      }
    };
    const sheetNotes = [];
    for (const s of [...document.styleSheets, ...(document.adoptedStyleSheets || [])]) { try { walkRules(s.cssRules, '', 0); sheetNotes.push({ href: s.href || 'inline', rules: s.cssRules.length }); } catch (e) { sheetNotes.push({ href: s.href || 'inline', unreadable: true }); } }
    for (const x of args.extraCss || []) { try { const s = new CSSStyleSheet(); s.replaceSync(x.text); walkRules(s.cssRules, '', 0); sheetNotes.push({ href: x.url, rules: s.cssRules.length, fromText: true }); } catch (e) { sheetNotes.push({ href: x.url, failed: String(e).slice(0, 80) }); } }
    const authored = (e) => { const out = []; for (const r of layoutRules) { try { if (e.matches(r.sel)) out.push({ sel: r.sel.slice(0, 120), ...r.lay, media: r.media }); } catch (err) {} if (out.length >= 14) break; } return out; };

    // -- layout: every grid and flex container with what the browser computed for it and its items
    const containers = [];
    const everything = [...document.body.querySelectorAll('*')].filter((e) => !SKIP.test(e.tagName));
    const mediaIn = (e) => { const m = e.matches('img, video, canvas, picture, svg, iframe') ? e : e.querySelector('img, video, canvas, iframe'); if (!m) return undefined; const r = m.getBoundingClientRect(); if (r.width < 40 || r.height < 40) return undefined; return { kind: m.tagName.toLowerCase(), w: R(r.width), h: R(r.height), ratio: R(r.width / r.height) }; };
    for (const e of everything) {
      if (containers.length >= 500) break;
      const s = cs(e);
      if (!/grid|flex/.test(s.display) || !vis(e, s)) continue;
      const r = e.getBoundingClientRect();
      if (r.width < 120 || r.height < 20) continue;
      const k = kids(e).filter((c) => { const p = cs(c).position; return p !== 'absolute' && p !== 'fixed'; });
      if (k.length < 2) continue;
      const isGrid = /grid/.test(s.display);
      const items = k.slice(0, 16).map((c) => {
        const q = cs(c), cr = c.getBoundingClientRect(), h = c.matches('h1,h2,h3,h4,h5') ? c : c.querySelector('h1,h2,h3,h4,h5');
        const o = { el: one(c), x: R(cr.left - r.left), y: R(cr.top - r.top), w: R(cr.width), h: R(cr.height), ...own(q) };
        if (isGrid) { if (q.gridColumnStart !== 'auto' || q.gridColumnEnd !== 'auto') o.gridColumn = q.gridColumnStart + ' / ' + q.gridColumnEnd; if (q.gridRowStart !== 'auto' || q.gridRowEnd !== 'auto') o.gridRow = q.gridRowStart + ' / ' + q.gridRowEnd; }
        else if (q.flexGrow !== '0' || q.flexShrink !== '1' || q.flexBasis !== 'auto') o.flex = q.flexGrow + ' ' + q.flexShrink + ' ' + q.flexBasis;
        if (q.order !== '0') o.order = q.order;
        if (q.alignSelf !== 'auto') o.alignSelf = q.alignSelf;
        const m = mediaIn(c); if (m) o.media = m;
        if (h) o.heading = { text: txt(h, 60), size: cs(h).fontSize };
        o.text = txt(c, 60);
        return o;
      });
      // Rows are worked out from every item's box (not only the sixteen listed), read top to bottom and
      // left to right. Items share a row when they overlap by more than half their height and sit side
      // by side. A row's bottom is the median of its items' bottoms, so one item that spans two rows
      // does not stretch it.
      const boxes = k.slice(0, 240).map((c) => { const cr = c.getBoundingClientRect(); return { x: R(cr.left - r.left), y: R(cr.top - r.top), w: R(cr.width), h: R(cr.height) }; }).sort((a, b) => a.y - b.y || a.x - b.x);
      const rows = []; for (const it of boxes) { const row = rows.find((x) => Math.min(x.y1, it.y + it.h) - Math.max(x.y, it.y) > 0.5 * Math.min(x.y1 - x.y, it.h) && x.items.every((o) => it.x >= o.x + o.w - 1 || o.x >= it.x + it.w - 1)); if (row) row.items.push(it); else rows.push({ y: it.y, y1: it.y + it.h, items: [it] }); }
      const mid = (a) => { const b = a.slice().sort((p, q) => p - q); return b[Math.floor((b.length - 1) / 2)]; };
      for (const row of rows) { row.y = Math.min(...row.items.map((x) => x.y)); row.y1 = mid(row.items.map((x) => x.y + x.h)); }
      rows.sort((a, b) => a.y - b.y);
      const first = rows[0].items.slice().sort((a, b) => a.x - b.x);
      const gapsX = first.slice(1).map((it, i) => R(it.x - (first[i].x + first[i].w)));
      const gapsY = rows.slice(1).map((row, i) => R(row.y - rows[i].y1));
      containers.push({
        _e: e, _f: k[0], el: P(e), section: sectionOf(e), ...box(e), display: s.display, ...(isGrid ? { columns: s.gridTemplateColumns.slice(0, 300), rows: s.gridTemplateRows.slice(0, 200), autoFlow: s.gridAutoFlow, areas: s.gridTemplateAreas !== 'none' ? s.gridTemplateAreas.slice(0, 200) : undefined } : { direction: s.flexDirection, wrap: s.flexWrap }),
        gap: s.rowGap + ' ' + s.columnGap, justify: s.justifyContent, align: s.alignItems, ...own(s), maxWidth: s.maxWidth !== 'none' ? s.maxWidth : undefined, position: s.position !== 'static' ? s.position : undefined,
        children: k.length, placed: { rows: rows.length, perRow: first.length, widths: first.map((x) => x.w), gapsX, gapsY, heights: rows.map((row) => R(row.y1 - row.y)) },
        major: r.width >= VW * 0.45 && items.some((x) => x.h >= 60) && items.some((x) => x.w >= 80),
        items,
      });
    }
    for (const c of containers.filter((x) => x.major).slice(0, 90)) { try { c.authored = authored(c._e); if (c._f) c.itemAuthored = authored(c._f).slice(0, 8); } catch (err) {} }

    // -- type: each kind of text on the page
    const kinds = new Map();
    const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      const t = n.nodeValue.replace(/\s+/g, ' ').trim(); if (!t) continue;
      const e = n.parentElement; if (!e || SKIP.test(e.tagName)) continue;
      const s = cs(e); if (!vis(e, s) || s.opacity === '0') continue;
      const key = [s.fontFamily.split(',')[0].replace(/["']/g, '').trim(), s.fontSize, s.fontWeight, s.lineHeight, s.letterSpacing, s.textTransform, s.fontStyle].join('|');
      let k = kinds.get(key);
      if (!k) { k = { family: s.fontFamily.split(',')[0].replace(/["']/g, '').trim(), stack: s.fontFamily.slice(0, 140), size: s.fontSize, weight: s.fontWeight, lineHeight: s.lineHeight, letterSpacing: s.letterSpacing, transform: s.textTransform !== 'none' ? s.textTransform : undefined, style: s.fontStyle !== 'normal' ? s.fontStyle : undefined, features: s.fontFeatureSettings !== 'normal' ? s.fontFeatureSettings : undefined, variation: s.fontVariationSettings !== 'normal' ? s.fontVariationSettings : undefined, wrap: s.textWrap && !/^wrap$/.test(s.textWrap) ? s.textWrap : undefined, chars: 0, nodes: 0, tags: {}, colors: {}, samples: [], widths: [] }; kinds.set(key, k); }
      const hd = e.closest('h1, h2, h3, h4'), tg = (hd || e).tagName.toLowerCase();  // words inside a heading's spans count as the heading's
      k.chars += t.length; k.nodes++; k.tags[tg] = (k.tags[tg] || 0) + 1; k.colors[s.color] = (k.colors[s.color] || 0) + 1;
      if (k.samples.length < 3 && t.length > 2) k.samples.push(t.slice(0, 70));
      if (k.widths.length < 6 && t.length > 60) { const bl = e.closest('p, li, h1, h2, h3, h4, blockquote, div'); if (bl) k.widths.push(R(bl.getBoundingClientRect().width)); }
    }
    const type = [...kinds.values()].sort((a, b) => parseFloat(b.size) - parseFloat(a.size) || b.chars - a.chars).slice(0, 80);
    let loaded = []; try { loaded = [...document.fonts].map((f) => ({ family: f.family.replace(/["']/g, ''), weight: f.weight, style: f.style, status: f.status })).filter((f) => f.status === 'loaded').slice(0, 60); } catch (e) {}

    // -- computed motion: what is set on the elements that exist
    const tGroups = new Map(), animated = [], sticky = [];
    for (const e of everything) {
      const s = cs(e);
      if (s.transitionDuration && !/^(0s)(,\s*0s)*$/.test(s.transitionDuration)) { const key = [s.transitionProperty, s.transitionDuration, s.transitionDelay, s.transitionTimingFunction].join(' | '); let g = tGroups.get(key); if (!g) { g = { property: s.transitionProperty.slice(0, 200), duration: s.transitionDuration, delay: s.transitionDelay, easing: s.transitionTimingFunction.slice(0, 200), count: 0, samples: [] }; tGroups.set(key, g); } g.count++; if (g.samples.length < 3) g.samples.push(P(e)); }
      if (s.animationName && s.animationName !== 'none' && animated.length < 300) animated.push({ el: P(e), name: s.animationName, duration: s.animationDuration, delay: s.animationDelay, easing: s.animationTimingFunction.slice(0, 120), iterations: s.animationIterationCount, fill: s.animationFillMode, direction: s.animationDirection, state: s.animationPlayState, timeline: s.animationTimeline && s.animationTimeline !== 'auto' ? s.animationTimeline : undefined, section: sectionOf(e), visible: vis(e, s) });
      if ((s.position === 'sticky' || s.position === 'fixed') && vis(e, s) && sticky.length < 80) { const b = box(e); if (b.w > 40 && b.h > 20) sticky.push({ el: P(e), position: s.position, top: s.top, bottom: s.bottom, z: s.zIndex, ...b, section: sectionOf(e) }); }
    }
    const html = cs(document.documentElement), body = cs(document.body);

    // -- media
    const mediaList = { videos: [], images: [], canvases: [], iframes: [], lottie: [], backgrounds: [] };
    for (const v of document.querySelectorAll('video')) { if (mediaList.videos.length < 40) mediaList.videos.push({ el: P(v), ...box(v), src: (v.currentSrc || v.src || (v.querySelector('source') || {}).src || '').slice(0, 200), autoplay: v.autoplay, loop: v.loop, muted: v.muted, playsinline: v.playsInline, controls: v.controls, poster: !!v.poster, preload: v.preload, videoW: v.videoWidth, videoH: v.videoHeight, duration: isFinite(v.duration) ? R(v.duration) : null, fit: cs(v).objectFit, radius: cs(v).borderRadius, section: sectionOf(v), visible: vis(v) }); }
    for (const im of document.querySelectorAll('img')) { const r = im.getBoundingClientRect(); if (r.width >= 160 && r.height >= 90 && mediaList.images.length < 120) mediaList.images.push({ el: P(im), ...box(im), naturalW: im.naturalWidth, naturalH: im.naturalHeight, ratio: R(r.width / r.height), loading: im.loading, srcset: !!im.srcset, sizes: im.sizes || undefined, format: ((im.currentSrc || '').match(/\.(avif|webp|png|jpe?g|svg|gif)(\?|$)/i) || [])[1], fit: cs(im).objectFit, radius: cs(im).borderRadius, alt: (im.alt || '').slice(0, 60), section: sectionOf(im) }); }
    for (const c of document.querySelectorAll('canvas')) { const b = box(c); if (b.w > 40 && mediaList.canvases.length < 20) mediaList.canvases.push({ el: P(c), ...b, section: sectionOf(c) }); }
    for (const f of document.querySelectorAll('iframe')) { const b = box(f); if (b.w > 40 && mediaList.iframes.length < 20) { let host = ''; try { host = new URL(f.src).host; } catch (e) {} mediaList.iframes.push({ el: P(f), ...b, host, section: sectionOf(f) }); } }
    for (const l of document.querySelectorAll('lottie-player, dotlottie-player, dotlottie-wc, [data-animation-type=lottie], [data-lottie]')) { if (mediaList.lottie.length < 20) mediaList.lottie.push({ el: P(l), ...box(l) }); }
    const svgCount = document.querySelectorAll('svg').length, imgCount = document.querySelectorAll('img').length;

    // -- navigation and footer
    const linkOf = (a) => { const r = a.getBoundingClientRect(), s = cs(a); return { text: txt(a, 50) || a.getAttribute('aria-label') || '', href: a.getAttribute('href') || undefined, tag: a.tagName.toLowerCase(), x: R(r.left), y: R(r.top + sy), w: R(r.width), h: R(r.height), size: s.fontSize, weight: s.fontWeight, color: s.color, ...own(s), popup: a.getAttribute('aria-haspopup') || (a.hasAttribute('aria-expanded') ? 'expands' : undefined) }; };
    const head = document.querySelector('header') || document.querySelector('nav');
    const nav = head ? { el: P(head), ...box(head), ...own(cs(head)), position: cs(head).position, items: [...head.querySelectorAll('a, button')].filter((a) => vis(a)).slice(0, 40).map(linkOf) } : null;
    const footEl = [...document.querySelectorAll('footer')].pop();
    const foot = footEl ? { el: P(footEl), ...box(footEl), bg: bgOf(footEl), color: cs(footEl).color, pad: cs(footEl).padding, links: footEl.querySelectorAll('a').length, headings: [...footEl.querySelectorAll('h1,h2,h3,h4,h5,h6,[class*=title],[class*=heading]')].filter((h) => vis(h)).slice(0, 14).map((h) => txt(h, 40)), columns: containers.filter((c) => footEl.contains(c._e) && c.placed.perRow >= 3).slice(0, 3).map((c) => ({ el: c.el, perRow: c.placed.perRow, widths: c.placed.widths, gap: c.gap })), text: txt(footEl, 500) } : null;

    // -- forms and controls: what a visitor is asked for, in the order shown (never filled in)
    const fields = [...document.querySelectorAll('input, select, textarea')].filter((e) => e.type !== 'hidden' && vis(e)).slice(0, 40).map((e) => { const s = cs(e), lab = e.labels && e.labels[0] ? txt(e.labels[0], 60) : e.getAttribute('aria-label') || ''; return { tag: e.tagName.toLowerCase(), type: e.type, name: e.name || undefined, placeholder: e.placeholder || undefined, autocomplete: e.autocomplete || undefined, inputmode: e.inputMode || undefined, label: lab, required: e.required || undefined, ...box(e), size: s.fontSize, color: s.color, ...own(s), inForm: !!e.form, el: P(e) }; });
    const buttons = [...document.querySelectorAll('button, a[role=button], input[type=submit], [role=button], main a, form a')].filter((e) => vis(e)).slice(0, 80).map((e) => { const s = cs(e); return { text: txt(e, 70) || e.value || e.getAttribute('aria-label') || '', tag: e.tagName.toLowerCase(), type: e.type || undefined, href: e.getAttribute('href') || undefined, ...box(e), size: s.fontSize, weight: s.fontWeight, color: s.color, ...own(s), disabled: e.disabled || undefined, icon: !!e.querySelector('svg, img') || undefined, el: P(e) }; }).filter((b) => b.text || b.icon);
    const forms = [...document.querySelectorAll('form')].filter((f) => vis(f)).slice(0, 10).map((f) => ({ el: P(f), ...box(f), method: f.method, fields: f.querySelectorAll('input:not([type=hidden]), select, textarea').length, text: txt(f, 300) }));

    for (const c of containers) { delete c._e; delete c._f; }
    return {
      url: location.href, title: document.title, generator: (document.querySelector('meta[name=generator]') || {}).content, lang: document.documentElement.lang, viewport: { w: VW, h: VH }, page: { w: document.documentElement.scrollWidth, h: pageH }, elements: everything.length,
      outline, containers, type, fonts: { loaded, faces: fontFaces },
      motion: {
        declared: { rules: nRules, sheets: sheetNotes, keyframes, transitions: transRules, animations: animRules, hover: hoverRules, scroll: scrollRules, tokens, properties, media, reducedMotionRules: reduced },
        computed: { transitions: [...tGroups.values()].sort((a, b) => b.count - a.count).slice(0, 120), animations: animated, sticky, page: { scrollBehavior: html.scrollBehavior, snap: html.scrollSnapType, htmlOverflow: html.overflow, bodyOverflow: body.overflow, htmlClass: (document.documentElement.getAttribute('class') || '').slice(0, 200), bodyClass: (document.body.getAttribute('class') || '').slice(0, 200) } },
      },
      media: { ...mediaList, svgCount, imgCount }, nav, footer: foot, controls: { forms, fields, buttons },
      scripts: [...document.scripts].map((s) => ({ src: s.src || 'inline', type: s.type || undefined, async: s.async || undefined, defer: s.defer || undefined, bytes: s.src ? undefined : (s.textContent || '').length })).slice(0, 200),
      marks: {
        next: !!(window.__NEXT_DATA__ || window.__next_f || document.querySelector('#__next, script[src*="/_next/"]')), nuxt: !!(window.__NUXT__ || document.querySelector('#__nuxt')), astro: !!document.querySelector('astro-island, [data-astro-cid], script[src*="/_astro/"], link[href*="/_astro/"]'), remix: !!window.__remixContext, svelte: !!document.querySelector('[class*="svelte-"], [data-sveltekit-preload-data]'), gatsby: !!document.querySelector('#___gatsby'),
        webflow: !!(document.documentElement.getAttribute('data-wf-site') || window.Webflow), framerSite: !!document.querySelector('[data-framer-hydrate-v2], #__framer-badge-container, [data-framer-name], script[src*="framerusercontent"], [data-framer-component-type]'), wordpress: !!document.querySelector('link[href*="wp-content"], script[src*="wp-content"]'),
        gsap: !!(window.gsap || window.TweenMax), scrollTrigger: !!window.ScrollTrigger, lenis: !!(window.lenis || window.Lenis || document.querySelector('html.lenis, .lenis')), locomotive: !!document.querySelector('[data-scroll-container], .has-scroll-smooth'), motion: !!document.querySelector('[data-projection-id], [data-framer-appear-id], [style*="--motion"], [data-motion]'), lottie: !!(window.lottie || window.bodymovin || mediaList.lottie.length), rive: !!(window.rive || document.querySelector('canvas[data-rive], [class*=rive]')), three: !!(window.THREE || window.__THREE__), swiper: !!document.querySelector('.swiper, .swiper-wrapper'), embla: !!document.querySelector('[class*=embla]'), splide: !!document.querySelector('.splide'), aos: !!document.querySelector('[data-aos]'), tailwind: !!document.querySelector('[class*="md:"], [class*="lg:"], [class*="sm:"]'), radix: !!document.querySelector('[data-radix-collection-item], [data-radix-popper-content-wrapper], [id^="radix-"]'), viewTransitions: !!document.querySelector('meta[name="view-transition"]'),
      },
      text: (document.body.innerText || '').slice(0, 12000),
    };
  };
})();
