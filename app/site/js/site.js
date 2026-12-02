// The site's one script, for its public pages (home, pricing, the calculator, the policies). It is the
// design's motion (prototypes/build-17/source), each block finding its own part of the page and
// doing nothing when that part is absent. Every page works without it: links are links, forms
// post, nothing is hidden waiting for it, and the phone menu is a <details> the browser opens.
//
// It sends nothing anywhere, reads no field of any form and keeps nothing: the page's header
// allows it no connection (connect-src 'none'), and test/site-pages.test.ts holds it to the rest.
// A style it changes is set through element.style, never through a style attribute.

/* Nav: a frosted pill once the page has scrolled; the phone menu closes on a choice, on Escape,
   on a tap outside it and when the window grows past the phone layout */
(() => {
  const nav = document.getElementById("nav");
  if (!nav) return;
  // The bar stays at the top only while this script runs to give it its ground (nav.css).
  nav.classList.add("is-live");
  const stuck = () => nav.classList.toggle("is-stuck", window.scrollY > 24);
  window.addEventListener("scroll", stuck, { passive: true });
  stuck();

  const menu = nav.querySelector(".kt-nav__more");
  if (!menu) return;
  const close = () => {
    menu.open = false;
  };
  menu.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest(".kt-nav__sheet a")) close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && menu.open) {
      close();
      menu.querySelector("summary")?.focus();
    }
  });
  document.addEventListener("pointerdown", (e) => {
    if (menu.open && e.target instanceof Node && !menu.contains(e.target)) close();
  });
  nav.addEventListener("focusout", (e) => {
    if (menu.open && e.relatedTarget instanceof Node && !menu.contains(e.relatedTarget)) close();
  });
  const wide = window.matchMedia("(min-width: 960px)");
  wide.addEventListener?.("change", (e) => {
    if (e.matches) close();
  });
})();

/* Hero: the thread opens on the search and its read-back; the match, and the question about its
   price, arrive live, once, after the phone has come to rest */
(() => {
  const hero = document.getElementById("top");
  const phone = document.getElementById("phone");
  const typing = document.getElementById("typing");
  const thread = document.getElementById("thread");
  const screen = phone?.querySelector(".ip__screen");
  if (!hero || !phone || !typing || !thread || !(screen instanceof HTMLElement)) return;
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const toEnd = () =>
    thread.scrollTo({ top: thread.scrollHeight, behavior: reduce ? "auto" : "smooth" });
  const byOrder = (a, b) => Number(a.dataset.t) - Number(b.dataset.t);
  const scripted = Array.from(hero.querySelectorAll("[data-t]")).sort(byOrder);
  const liveOnly = Array.from(hero.querySelectorAll('[data-live="1"]')).sort(byOrder);
  const PAUSE = { me: 520, ag: 340, sys: 280 };
  let run = 0;
  let opening = 0;

  function settle() {
    run += 1;
    typing.classList.remove("is-on");
    hero.classList.remove("is-playing");
    for (const el of scripted) el.classList.add("is-shown");
    screen.style.height = "";
    toEnd();
  }

  async function playSequence(list) {
    settle();
    if (reduce) return;
    const id = run;
    screen.style.height = `${screen.offsetHeight}px`;
    for (const el of list) el.classList.remove("is-shown", "is-new");
    hero.classList.add("is-playing");
    thread.scrollTo({ top: 0, behavior: "instant" });
    for (const el of list) {
      const kind = el.dataset.kind;
      await wait(PAUSE[kind] || 320);
      if (id !== run) return;
      if (kind === "ag") {
        typing.classList.add("is-on");
        toEnd();
        await wait(600);
        if (id !== run) return;
        typing.classList.remove("is-on");
      }
      el.classList.add("is-shown", "is-new");
      toEnd();
    }
    await wait(200);
    if (id === run) settle();
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      clearTimeout(opening);
      settle();
    }
  });

  // Everything after the read-back is held back from the first frame (by hero.css until this
  // runs), then plays once.
  if (!reduce) {
    for (const el of liveOnly) el.classList.remove("is-shown");
    hero.classList.add("is-playing");
    hero.classList.add("is-ready");
    opening = setTimeout(() => {
      if (!document.hidden) playSequence(liveOnly);
      else settle();
    }, 1700);
  }
})();

/* Scenes: a scene's parts arrive in turn the first time it comes into view. A scene that is on
   screen when this runs is left as it is, so nothing visible is ever taken away. */
(() => {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (!("IntersectionObserver" in window)) return;
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.remove("is-wait");
        e.target.classList.add("is-in");
        io.unobserve(e.target);
      }
    },
    { threshold: 0.3 },
  );
  for (const el of document.querySelectorAll("[data-play]")) {
    const box = el.getBoundingClientRect();
    if (box.top < window.innerHeight && box.bottom > 0) continue;
    el.classList.add("is-wait");
    io.observe(el);
  }
})();

/* How it works: the steps become tabs beside one panel, advancing once through them while
   the stage is in view, from 960px up */
(() => {
  const sec = document.getElementById("how");
  if (!sec) return;
  const stage = sec.querySelector(".kt-how__stage");
  const list = sec.querySelector(".kt-how__list");
  const items = Array.from(sec.querySelectorAll(".kt-how__item"));
  const heads = items.map((it) => it.querySelector(".kt-how__tab"));
  const panels = items.map((it) => it.querySelector(".kt-how__panel"));
  if (!stage || !list || !items.length || heads.includes(null) || panels.includes(null)) return;
  for (const head of heads) {
    if (!head.querySelector(".kt-how__ttl") || !head.querySelector(".kt-how__desc")) return;
  }

  // The static step text (heading and paragraph) becomes a real tab button: the title names the
  // tab and the description describes it once.
  const tabs = heads.map((head, i) => {
    const h = head.querySelector(".kt-how__ttl");
    const p = head.querySelector(".kt-how__desc");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "kt-how__tab";
    btn.id = `kt-how-tab-${i}`;
    const prog = document.createElement("span");
    prog.className = "kt-how__prog";
    prog.setAttribute("aria-hidden", "true");
    const ttl = document.createElement("span");
    ttl.className = "kt-how__ttl";
    ttl.id = `kt-how-ttl-${i}`;
    ttl.textContent = h.textContent;
    const desc = document.createElement("span");
    desc.className = "kt-how__desc";
    desc.id = `kt-how-desc-${i}`;
    while (p.firstChild) desc.appendChild(p.firstChild);
    btn.append(prog, ttl, desc);
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-labelledby", ttl.id);
    btn.setAttribute("aria-describedby", desc.id);
    btn.setAttribute("aria-controls", `kt-how-panel-${i}`);
    head.replaceWith(btn);
    return btn;
  });

  // The panels move out of the list into one panel column beside it.
  const column = document.createElement("div");
  column.className = "kt-how__panels";
  for (const p of panels) column.appendChild(p);
  stage.appendChild(column);

  sec.classList.add("js");
  list.setAttribute("role", "tablist");
  list.setAttribute("aria-label", "How Ambaron works");
  list.setAttribute("aria-orientation", "vertical");
  items.forEach((item, i) => {
    item.setAttribute("role", "none");
    panels[i].id = `kt-how-panel-${i}`;
    panels[i].setAttribute("role", "tabpanel");
    panels[i].setAttribute("aria-labelledby", `kt-how-ttl-${i}`);
    panels[i].tabIndex = 0;
  });

  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let active = 0;

  function show(idx, animate, focus) {
    active = (idx + tabs.length) % tabs.length;
    tabs.forEach((tab, i) => {
      const on = i === active;
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      panels[i].hidden = !on;
      panels[i].classList.remove("is-anim");
      if (on && animate && !reduce) {
        void panels[i].offsetWidth;
        panels[i].classList.add("is-anim");
      }
    });
    if (focus) tabs[active].focus();
  }

  // One pass through the steps, ending back on the first, only while at least VISIBLE of the
  // stage is in view. It has no timers of its own: the progress line is a CSS animation, and its
  // animationend opens the next step.
  const VISIBLE = 0.35;
  let auto = false;
  let advanced = 0;
  let hover = false;
  let focusIn = false;
  let onScreen = false;
  let io = null;
  const hold = () => sec.classList.toggle("is-held", hover || focusIn || !onScreen);
  function onIO(entries) {
    const en = entries[entries.length - 1];
    onScreen = en.isIntersecting && en.intersectionRatio >= VISIBLE;
    hold();
  }
  function onEnd(e) {
    if (e.animationName !== "kt-how-prog") return;
    advanced += 1;
    show(active + 1, true, false);
    if (advanced >= tabs.length) stopAuto();
  }
  const onEnter = () => {
    hover = true;
    hold();
  };
  const onLeave = () => {
    hover = false;
    hold();
  };
  const onFocusIn = () => {
    focusIn = true;
    hold();
  };
  const onFocusOut = (e) => {
    if (!stage.contains(e.relatedTarget)) {
      focusIn = false;
      hold();
    }
  };
  function stopAuto() {
    if (!auto) return;
    auto = false;
    if (io) {
      io.disconnect();
      io = null;
    }
    list.removeEventListener("animationend", onEnd);
    stage.removeEventListener("mouseenter", onEnter);
    stage.removeEventListener("mouseleave", onLeave);
    stage.removeEventListener("focusin", onFocusIn);
    stage.removeEventListener("focusout", onFocusOut);
    sec.classList.remove("is-auto", "is-held");
  }

  // Only where the steps sit beside a stage of fixed height (960px and up). Below that the panels
  // are stacked and each is a different height, so advancing by itself would move the page.
  const beside = window.matchMedia("(min-width: 960px)");
  beside.addEventListener?.("change", (e) => {
    if (!e.matches) stopAuto();
  });
  if (!reduce && beside.matches && "IntersectionObserver" in window) {
    auto = true;
    sec.classList.add("is-auto");
    hold();
    // Thresholds below and above the cutoff, so a stage leaving view is always reported.
    io = new IntersectionObserver(onIO, { threshold: [0, 0.1, 0.2, VISIBLE, 0.5, 0.75, 1] });
    io.observe(stage);
    list.addEventListener("animationend", onEnd);
    stage.addEventListener("mouseenter", onEnter);
    stage.addEventListener("mouseleave", onLeave);
    stage.addEventListener("focusin", onFocusIn);
    stage.addEventListener("focusout", onFocusOut);
  }

  list.addEventListener("click", (e) => {
    const btn = e.target instanceof Element ? e.target.closest(".kt-how__tab") : null;
    const idx = tabs.indexOf(btn);
    if (idx < 0) return;
    stopAuto();
    if (idx !== active) show(idx, true, false);
  });

  list.addEventListener("keydown", (e) => {
    let from = tabs.indexOf(document.activeElement);
    if (from < 0) from = active;
    const map = { ArrowDown: from + 1, ArrowUp: from - 1, Home: 0, End: tabs.length - 1 };
    if (!(e.key in map)) return;
    e.preventDefault();
    stopAuto();
    show(map[e.key], true, true);
  });

  // The quote sheets scroll sideways only below 960px; their extra tab stop goes where they do not.
  const sheets = sec.querySelector(".kt-how__sheetsc");
  const syncScroller = () => {
    if (sheets) sheets.tabIndex = beside.matches ? -1 : 0;
  };
  syncScroller();
  beside.addEventListener?.("change", syncScroller);

  show(0, false, false);
})();

/* The deal sheet: its changed lines sweep in and the glow behind it lights once it is in view */
(() => {
  const sec = document.getElementById("sheet");
  if (!sec) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const panel = sec.querySelector(".kt-sheet__panel");
  const win = sec.querySelector(".kt-sheet__win");
  const glow = sec.querySelector(".kt-sheet__glow");
  if (!panel || !win) return;
  sec.classList.add("js");

  let played = false;
  let mo = null;
  let io = null;
  function play() {
    if (played) return;
    played = true;
    win.classList.add("kt-play");
    glow?.classList.add("kt-lit");
    // Whichever trigger fired, both stop watching.
    mo?.disconnect();
    io?.disconnect();
  }

  if (!("IntersectionObserver" in window)) {
    play();
    return;
  }
  if (panel.classList.contains("rv-in")) {
    play();
    return;
  }
  if ("MutationObserver" in window) {
    mo = new MutationObserver(() => {
      if (panel.classList.contains("rv-in")) play();
    });
    mo.observe(panel, { attributes: true, attributeFilter: ["class"] });
  }
  io = new IntersectionObserver(
    (entries) => {
      if (entries[0]?.isIntersecting) play();
    },
    { threshold: 0.25 },
  );
  io.observe(win);
})();

/* The statement fills with ink as it scrolls, and the figures' top rules draw in */
(() => {
  const sec = document.getElementById("why");
  if (!sec) return;
  sec.classList.add("js");
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  // The grey words turn to ink one after another as the statement travels up the window. Read
  // from the scroll position only; the page's scrolling is never touched. The scroll listener is
  // attached only while the statement is near the window.
  const text = sec.querySelector(".kt-proof__text");
  const words = Array.from(sec.querySelectorAll(".kt-proof__w"));
  const START = 0.85;
  const END = 0.4;
  let lit = -1;
  let queued = false;
  let listening = false;

  function paint() {
    queued = false;
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const top = text.getBoundingClientRect().top;
    const p = Math.min(1, Math.max(0, (START * vh - top) / ((START - END) * vh)));
    const n = Math.round(p * words.length);
    if (n === lit) return;
    words.forEach((word, i) => {
      word.classList.toggle("is-on", i < n);
    });
    lit = n;
  }
  function queue() {
    if (!queued) {
      queued = true;
      window.requestAnimationFrame(paint);
    }
  }
  function listen(on) {
    if (on === listening) return;
    listening = on;
    if (on) window.addEventListener("scroll", queue, { passive: true });
    else window.removeEventListener("scroll", queue);
  }
  if (text && words.length) {
    sec.classList.add("kt-proof--fill");
    paint();
    window.addEventListener("resize", queue, { passive: true });
    document.fonts?.ready.then(queue);
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(
        (entries) => {
          listen(entries[entries.length - 1].isIntersecting);
          // The final state is settled on the way in and out, so a fast jump never leaves it half filled.
          queue();
        },
        { rootMargin: "50% 0px 50% 0px" },
      ).observe(text);
    } else {
      listen(true);
    }
  }

  if (!("IntersectionObserver" in window)) return;
  const vh0 = window.innerHeight || document.documentElement.clientHeight;
  let pending = Array.from(sec.querySelectorAll(".kt-proof__stat")).filter(
    (stat) => stat.getBoundingClientRect().top > vh0,
  );
  if (!pending.length) return;
  for (const stat of pending) stat.classList.add("is-pending");
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        io.unobserve(entry.target);
        entry.target.classList.remove("is-pending");
      }
    },
    { threshold: 0.25 },
  );
  for (const stat of pending) io.observe(stat);

  // A rule skipped by an anchor jump or a restored scroll position is settled too.
  let ticking = false;
  function sweep() {
    ticking = false;
    pending = pending.filter((stat) => {
      if (!stat.classList.contains("is-pending")) return false;
      if (stat.getBoundingClientRect().bottom < 0) {
        io.unobserve(stat);
        stat.classList.remove("is-pending");
        return false;
      }
      return true;
    });
    if (!pending.length) window.removeEventListener("scroll", onScroll);
  }
  function onScroll() {
    if (!ticking) {
      ticking = true;
      window.requestAnimationFrame(sweep);
    }
  }
  window.addEventListener("scroll", onScroll, { passive: true });
})();

/* The channel words: they become tabs that change on hover, with one photograph at a time */
(() => {
  const sec = document.getElementById("reach");
  if (!sec) return;
  sec.classList.add("js");
  const chan = sec.querySelector(".kt-reach__chan");
  const items = Array.from(sec.querySelectorAll(".kt-reach__item"));
  const imgs = Array.from(sec.querySelectorAll(".kt-reach__img"));
  const whole = items.every(
    (it) => it.querySelector(".kt-reach__word") && it.querySelector(".kt-reach__desc"),
  );
  const count = items.length;
  if (!chan || count < 2 || imgs.length !== count || !whole) return;

  // The static word and description pairs become a vertical tab list and one panel slot.
  const list = document.createElement("div");
  list.className = "kt-reach__words";
  list.setAttribute("role", "tablist");
  list.setAttribute("aria-orientation", "vertical");
  list.setAttribute("aria-label", "Channels");
  const panels = document.createElement("div");
  panels.className = "kt-reach__panels";
  const tabs = [];
  const descs = [];
  items.forEach((it, i) => {
    const word = it.querySelector(".kt-reach__word");
    const desc = it.querySelector(".kt-reach__desc");
    const b = document.createElement("button");
    b.type = "button";
    b.className = "kt-reach__word";
    b.id = `reach-tab-${i}`;
    b.textContent = word.textContent;
    b.setAttribute("role", "tab");
    b.setAttribute("aria-controls", desc.id);
    desc.setAttribute("role", "tabpanel");
    desc.setAttribute("aria-labelledby", b.id);
    desc.tabIndex = 0;
    list.appendChild(b);
    panels.appendChild(desc);
    tabs.push(b);
    descs.push(desc);
  });
  chan.textContent = "";
  chan.append(list, panels);

  let cur = 0;
  function show(i) {
    cur = i;
    for (let j = 0; j < count; j++) {
      const on = j === i;
      tabs[j].setAttribute("aria-selected", on ? "true" : "false");
      tabs[j].tabIndex = on ? 0 : -1;
      descs[j].classList.toggle("is-on", on);
      imgs[j].classList.toggle("is-on", on);
      descs[j].inert = !on;
      if (on) imgs[j].removeAttribute("aria-hidden");
      else imgs[j].setAttribute("aria-hidden", "true");
    }
  }
  show(0);

  // One pass through the words and back to the first, only while 40% visible, paused on hover and
  // focus, stopped for good by the first choice or any touch in the section, never under reduced
  // motion.
  let stopped = false;
  let timer = null;
  let steps = 0;
  let visible = false;
  let hover = false;
  let focus = false;
  let io = null;
  function stop() {
    stopped = true;
    clearTimeout(timer);
    timer = null;
    io?.disconnect();
    io = null;
  }
  function schedule() {
    clearTimeout(timer);
    timer = null;
    if (stopped || !visible || hover || focus) return;
    timer = setTimeout(() => {
      timer = null;
      steps += 1;
      show((cur + 1) % count);
      if (steps >= count) {
        stop();
        return;
      }
      schedule();
    }, 5000);
  }

  // Mouse hover selects, as on Decagon's channel words: real movement over a word arms a 70ms
  // intent delay (cancelled if the pointer leaves first) and the word stays lit when the pointer
  // leaves. Hover does nothing while keyboard focus is inside the section, so the focused word and
  // the selected word cannot disagree.
  let intent = null;
  let intentFor = -1;
  let lastX = null;
  let lastY = null;
  function cancelIntent() {
    clearTimeout(intent);
    intent = null;
    intentFor = -1;
  }
  function keyboardFocusInside() {
    const a = document.activeElement;
    if (!a || !sec.contains(a)) return false;
    try {
      return a.matches(":focus-visible");
    } catch {
      return false;
    }
  }
  // Only movement of the pointer itself counts: a word scrolling under a parked pointer does not.
  function moved(e) {
    const m = lastX === null || e.screenX !== lastX || e.screenY !== lastY;
    lastX = e.screenX;
    lastY = e.screenY;
    return m;
  }
  window.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType === "mouse" && tabs.indexOf(e.target) < 0) moved(e);
    },
    true,
  );
  window.addEventListener("blur", cancelIntent);
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (e.pointerType !== "mouse") cancelIntent();
    },
    true,
  );
  sec.addEventListener("focusin", () => {
    if (keyboardFocusInside()) cancelIntent();
  });
  tabs.forEach((b, i) => {
    b.addEventListener("click", () => {
      cancelIntent();
      stop();
      show(i);
    });
    b.addEventListener("pointermove", (e) => {
      if (e.pointerType !== "mouse") return;
      if (!moved(e)) return;
      if (i === cur || keyboardFocusInside()) {
        cancelIntent();
        return;
      }
      if (intentFor === i) return;
      cancelIntent();
      intentFor = i;
      intent = setTimeout(() => {
        intent = null;
        intentFor = -1;
        if (keyboardFocusInside()) return;
        stop();
        show(i);
      }, 70);
    });
    b.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "mouse" && intentFor === i) cancelIntent();
    });
  });
  list.addEventListener("keydown", (e) => {
    let n = null;
    let from = tabs.indexOf(e.target);
    if (from < 0) from = cur;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") n = (from + 1) % count;
    else if (e.key === "ArrowUp" || e.key === "ArrowLeft") n = (from + count - 1) % count;
    else if (e.key === "Home") n = 0;
    else if (e.key === "End") n = count - 1;
    if (n === null) return;
    e.preventDefault();
    cancelIntent();
    stop();
    show(n);
    tabs[n].focus();
  });

  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce || !("IntersectionObserver" in window)) {
    stopped = true;
    return;
  }
  const grid = sec.querySelector(".kt-reach__grid");
  grid.addEventListener("mouseenter", () => {
    hover = true;
    schedule();
  });
  grid.addEventListener("mouseleave", () => {
    hover = false;
    schedule();
  });
  sec.addEventListener("focusin", () => {
    focus = true;
    schedule();
  });
  sec.addEventListener("focusout", (e) => {
    if (e.relatedTarget && sec.contains(e.relatedTarget)) return;
    focus = false;
    schedule();
  });
  sec.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "mouse") stop();
  });
  io = new IntersectionObserver(
    (entries) => {
      for (const en of entries) visible = en.isIntersecting && en.intersectionRatio >= 0.4;
      if (stopped) return;
      schedule();
    },
    { threshold: [0, 0.2, 0.4, 0.6] },
  );
  io.observe(grid);
})();

/* The closing: the sunrise rises into view */
(() => {
  const sec = document.getElementById("close");
  if (!sec) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (!("IntersectionObserver" in window)) return;
  sec.classList.add("js");
  const io = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        requestAnimationFrame(() => requestAnimationFrame(() => sec.classList.add("is-up")));
      }
    },
    { threshold: 0.25 },
  );
  io.observe(sec);
})();

/* Every page: content is visible at rest and plays its entrance as it scrolls into view */
(() => {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (!("IntersectionObserver" in window)) return;
  for (const el of document.querySelectorAll(".rv")) {
    if (el.getBoundingClientRect().top <= window.innerHeight) continue;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          el.classList.add("rv-in");
        }
      },
      { rootMargin: "0px 0px 40px 0px" },
    );
    io.observe(el);
  }
})();

/* Steps: the label of the block that crosses the middle of the window is the current one, as on
   Granola's steps (one IntersectionObserver whose root margin is the window's middle line). The
   lines under the labels fill by CSS alone where the browser has scroll timelines (steps.css). A tap
   on a label is an ordinary link to its block; the observer is ignored for 900ms after it, as
   Granola's is, so the labels it passes on the way do not flicker. */
(() => {
  const sec = document.getElementById("what");
  if (!sec || !("IntersectionObserver" in window)) return;
  const blocks = Array.from(sec.querySelectorAll(".kt-steps__block"));
  const links = Array.from(sec.querySelectorAll(".kt-steps__link"));
  if (!blocks.length || links.length !== blocks.length) return;
  let mutedUntil = 0;
  const choose = (n) => {
    links.forEach((link, i) => {
      if (i === n) link.setAttribute("aria-current", "step");
      else link.removeAttribute("aria-current");
    });
  };
  choose(0);
  sec.classList.add("js");
  const io = new IntersectionObserver(
    (entries) => {
      if (performance.now() < mutedUntil) return;
      for (const e of entries) {
        if (e.isIntersecting) choose(blocks.indexOf(e.target));
      }
    },
    { rootMargin: "-50% 0px -50% 0px", threshold: 0 },
  );
  for (const block of blocks) io.observe(block);
  links.forEach((link, i) => {
    link.addEventListener("click", () => {
      choose(i);
      mutedUntil = performance.now() + 900;
    });
  });
})();
