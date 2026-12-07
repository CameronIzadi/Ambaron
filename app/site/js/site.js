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

  // The desktop bar's panel opens in styles alone (the pointer over it, or the focus inside it).
  // Here it is only let go of: on Escape, and on a choice, since a link to a place on this same
  // page would otherwise leave the panel open over the place it has just gone to.
  const letGo = () => {
    const held = document.activeElement;
    if (held instanceof HTMLElement && held.closest(".kt-nav__item")) held.blur();
  };
  nav.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest(".kt-nav__panel a")) letGo();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") letGo();
  });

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

/* Scenes that play: a scene marked data-seq is a short scripted sequence at the pace measured on the
   scenes it is built against (Granola's second step: about 8s, typed at 26 characters a second, a
   0.6s hold between beats, played each time the step becomes the current one and never looped;
   Poke's rows: entrances of 0.5 to 0.6s, holds of 2.2 to 4.5s, a cycle of 9.5 to 20s that loops
   while the scene is in view and stops when it is not).

   In the markup, times are milliseconds from the start of a pass:
     data-at="1200"        the part arrives then (it gets .is-on; scene.css hides it until then)
     data-until="5200"     and leaves again then
     data-cls="is-lit"     with data-at: the part is always there and gets this class instead
     data-type="26"        with data-at: its words are typed from then, at this many characters a second
   and on the scene itself:
     data-seq="mid"        a step: plays when its block (the heading, the lines and the scene)
                           crosses the middle of the window, once for each time it does, and
                           rests on its finished picture when the block has moved on
     data-seq="loop"       plays while at least 55% of it is in view, rests on the finished state
                           for data-hold ms (default 4000), clears for data-rest ms (default 900)
                           and plays again; out of view it stops

   A scene that is below the window when the page loads waits at its start (the phone with an
   empty thread, the card before its lines), as the references' scenes wait at theirs, so it is
   never seen finished and then taken apart. A scene on screen when the page loads is left
   finished, so nothing visible is ever taken away; a loop then starts from its rest. With no
   script, or for a visitor who asked for less motion, every scene is simply there, finished. */
(() => {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (!("IntersectionObserver" in window)) return;

  const num = (el, name, fallback) => {
    const n = Number(el.getAttribute(name));
    return el.hasAttribute(name) && Number.isFinite(n) ? n : fallback;
  };

  const make = (scene) => {
    const loop = scene.dataset.seq === "loop";
    const hold = num(scene, "data-hold", 4000);
    const rest = num(scene, "data-rest", 900);
    const parts = Array.from(scene.querySelectorAll("[data-at]")).map((el) => {
      const typed = el.hasAttribute("data-type");
      return {
        el,
        at: num(el, "data-at", 0),
        until: num(el, "data-until", null),
        cls: el.dataset.cls || "is-on",
        rate: typed ? num(el, "data-type", 26) : 0,
        text: typed ? el.textContent : "",
      };
    });
    let end = 0;
    for (const p of parts) {
      const last = p.rate > 0 ? p.at + (p.text.length / p.rate) * 1000 : p.at + 600;
      end = Math.max(end, last, p.until === null ? 0 : p.until);
    }
    let timers = [];
    const later = (fn, ms) => timers.push(setTimeout(fn, ms));
    const stop = () => {
      for (const t of timers) clearTimeout(t);
      timers = [];
    };
    // The finished picture: everything that stays is there, everything that leaves is gone.
    const finish = () => {
      stop();
      scene.classList.remove("is-out");
      for (const p of parts) {
        p.el.classList.toggle(p.cls, p.until === null);
        p.el.classList.remove("is-typing");
        if (p.rate > 0) p.el.textContent = p.text;
      }
    };
    const clear = () => {
      for (const p of parts) {
        p.el.classList.remove(p.cls, "is-typing");
        if (p.rate > 0) p.el.textContent = "";
      }
    };
    const type = (p) => {
      const step = 1000 / p.rate;
      p.el.classList.add("is-typing");
      for (let i = 1; i <= p.text.length; i++) {
        later(() => {
          p.el.textContent = p.text.slice(0, i);
          if (i === p.text.length) p.el.classList.remove("is-typing");
        }, i * step);
      }
    };
    const pass = () => {
      stop();
      scene.classList.remove("is-out");
      clear();
      for (const p of parts) {
        later(() => {
          p.el.classList.add(p.cls);
          if (p.rate > 0) type(p);
        }, p.at + 60);
        if (p.until !== null) later(() => p.el.classList.remove(p.cls), p.until + 60);
      }
      later(() => {
        if (loop) again();
      }, end + 60);
    };
    // A loop's rest: hold the finished picture, let it go, wait, play again.
    const again = () => {
      later(() => {
        scene.classList.add("is-out");
        later(pass, 600 + rest);
      }, hold);
    };
    scene.classList.add("is-seq");
    // What the observers watch: a step's whole block, a row's own scene.
    const watched = loop ? scene : scene.closest("[data-step]") || scene;
    // Back to the start, to wait there for the next pass.
    const wait = () => {
      stop();
      scene.classList.remove("is-out");
      clear();
    };
    return { scene, watched, loop, pass, finish, again, wait };
  };

  const onScreen = (el) => {
    const box = el.getBoundingClientRect();
    return box.top < window.innerHeight && box.bottom > 0;
  };
  const scenes = Array.from(document.querySelectorAll("[data-seq]")).map(make);
  const of = (el) => scenes.find((s) => s.watched === el);

  // A step plays when its block crosses the middle of the window, as the step it is built against
  // does (Granola's observer has the same root margin on the same kind of block).
  const mid = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const s = of(e.target);
        if (e.isIntersecting) {
          if (s.keep) s.keep = false;
          else {
            s.played = true;
            s.pass();
          }
        } else {
          s.keep = false;
          if (s.played) s.finish();
        }
      }
    },
    { rootMargin: "-50% 0px -50% 0px", threshold: 0 },
  );
  // A loop plays while most of it is in view; when none of it is, it goes back to wait at its start.
  const inView = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const s = of(e.target);
        if (e.intersectionRatio >= 0.55) {
          if (s.on) continue;
          s.on = true;
          if (s.keep) s.again();
          else s.pass();
          s.keep = false;
        } else if (e.intersectionRatio === 0) {
          s.on = false;
          s.keep = false;
          s.wait();
        }
      }
    },
    { threshold: [0, 0.55] },
  );
  for (const s of scenes) {
    // On screen at load: left finished (a loop then starts from its rest). Below it: at its start.
    s.keep = onScreen(s.scene);
    s.played = s.keep;
    if (s.keep) s.finish();
    else s.wait();
    (s.loop ? inView : mid).observe(s.watched);
  }
  // A hidden tab stops every scene on its finished picture; back in view, each is asked again
  // where it stands, so a loop that is on screen picks up from its rest.
  document.addEventListener("visibilitychange", () => {
    for (const s of scenes) {
      const io = s.loop ? inView : mid;
      io.unobserve(s.watched);
      s.on = false;
      s.keep = onScreen(s.scene);
      if (s.keep || s.played) s.finish();
      if (!document.hidden) io.observe(s.watched);
    }
  });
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

/* The Buying Pass panel, after Decagon's dark platform card (its own inline scripts, read
   2026-12-02). The line between the steps fills with the scroll, from when its top enters the
   bottom of the window until its bottom leaves the top, and a step's mark lights when the fill
   reaches the mark's middle. From 960px each scene's glow and cards drift apart as the page
   scrolls: the cards 27px and the glow -10px for each half window the scene sits above the
   window's middle, eased by 0.12 a frame, and only while the scene is within 200px of the
   window. The scenes' parts and the deal sheet's lines play through "Scenes" above. */
(() => {
  const sec = document.getElementById("sheet");
  if (!sec) return;
  const steps = sec.querySelector(".kt-sheet__steps");
  const fill = sec.querySelector(".kt-sheet__fill");
  if (!steps || !fill) return;
  const marks = Array.from(sec.querySelectorAll(".kt-sheet__mark"));
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");
  const wide = window.matchMedia("(min-width: 960px)");
  sec.classList.add("js");

  const layers = [];
  for (const scene of sec.querySelectorAll(".kt-sheet__scene")) {
    const glow = scene.querySelector(".kt-sheet__glow");
    const stage = scene.querySelector(".kt-sheet__stage");
    const near = { on: false };
    if (glow) layers.push({ el: glow, per: -10, scene, near, now: 0 });
    if (stage) layers.push({ el: stage, per: 27, scene, near, now: 0 });
  }

  function drawLine() {
    const box = steps.getBoundingClientRect();
    const h = window.innerHeight;
    const share = still.matches ? 1 : Math.max(0, Math.min(1, (h - box.top) / (h + box.height)));
    fill.style.transform = `scaleY(${share})`;
    const reach = share * box.height;
    for (const mark of marks) {
      const at = mark.getBoundingClientRect();
      mark.classList.toggle("is-lit", reach >= at.top - box.top + at.height / 2);
    }
  }

  let frame = 0;
  function draw() {
    frame = 0;
    drawLine();
    const moving = wide.matches && !still.matches;
    let again = false;
    for (const layer of layers) {
      let aim = 0;
      if (moving && layer.near.on) {
        const box = layer.scene.getBoundingClientRect();
        const half = window.innerHeight / 2;
        const by = (half - (box.top + box.height / 2)) / half;
        aim = Math.max(-150, Math.min(150, by * layer.per));
      }
      layer.now += (aim - layer.now) * 0.12;
      if (Math.abs(aim - layer.now) < 0.05) layer.now = aim;
      layer.el.style.transform =
        layer.now === 0 ? "" : `translate3d(0, ${layer.now.toFixed(2)}px, 0)`;
      if (layer.now !== aim) again = true;
    }
    if (again) frame = requestAnimationFrame(draw);
  }
  function ask() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const layer = layers.find((l) => l.scene === e.target);
          if (layer) layer.near.on = e.isIntersecting;
        }
        ask();
      },
      { rootMargin: "200px 0px" },
    );
    for (const scene of sec.querySelectorAll(".kt-sheet__scene")) io.observe(scene);
  }
  window.addEventListener("scroll", ask, { passive: true });
  window.addEventListener("resize", ask);
  wide.addEventListener?.("change", ask);
  still.addEventListener?.("change", ask);
  ask();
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

/* The channel words choose on hover, as Decagon's do (study 7), and on a click, a tap or the arrow
   keys. Each word becomes a button that opens its own line and photograph; one is open at a time, the
   last chosen stays when the pointer leaves, and nothing advances by itself. */
(() => {
  const sec = document.getElementById("reach");
  if (!sec) return;
  const parts = Array.from(sec.querySelectorAll(".kt-reach__item"), (item) => ({
    item,
    word: item.querySelector(".kt-reach__word"),
    panel: item.querySelector(".kt-reach__panel"),
  }));
  if (parts.length < 2 || parts.some((p) => !p.word || !p.panel?.id)) return;

  const buttons = parts.map((p) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = p.word.textContent.trim();
    b.setAttribute("aria-controls", p.panel.id);
    p.word.textContent = "";
    p.word.appendChild(b);
    return b;
  });

  let cur = Math.max(
    0,
    parts.findIndex((p) => p.item.classList.contains("is-on")),
  );
  function choose(n) {
    cur = n;
    parts.forEach((p, i) => {
      const on = i === n;
      p.item.classList.toggle("is-on", on);
      buttons[i].setAttribute("aria-expanded", on ? "true" : "false");
      p.panel.inert = !on;
    });
  }
  choose(cur);

  // A mouse over a word chooses it at once, where the words stand beside the photograph. Only real
  // movement counts: a word the page scrolls under a pointer that has not moved is not chosen (the
  // reference chooses then).
  const wide = window.matchMedia("(min-width: 960px)");
  let lastX = null;
  let lastY = null;
  let real = false;
  window.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType !== "mouse") return;
      real = lastX === null || e.screenX !== lastX || e.screenY !== lastY;
      lastX = e.screenX;
      lastY = e.screenY;
    },
    true,
  );
  parts.forEach((p, i) => {
    p.word.addEventListener("pointermove", (e) => {
      if (e.pointerType === "mouse" && real && wide.matches && i !== cur) choose(i);
    });
    buttons[i].addEventListener("click", () => {
      if (i !== cur) choose(i);
    });
    buttons[i].addEventListener("keydown", (e) => {
      const count = buttons.length;
      let n = null;
      if (e.key === "ArrowDown" || e.key === "ArrowRight") n = (i + 1) % count;
      else if (e.key === "ArrowUp" || e.key === "ArrowLeft") n = (i + count - 1) % count;
      else if (e.key === "Home") n = 0;
      else if (e.key === "End") n = count - 1;
      if (n === null) return;
      e.preventDefault();
      choose(n);
      buttons[n].focus();
    });
  });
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

/* The pricing page's Personal | Business tabs, the WAI-ARIA tabs pattern (pricing.css; the study of
   five companies' toggles is output/research/step-1-pricing-tabs-reference.md). The tabs and both
   panels are in the page's markup, the open panel marked .is-open, so the page draws the same thing
   before this runs; with no script the tabs are not drawn and both panels show one after the other,
   each under its own heading (pricing.css, scripting: none). A press, or Left, Right, Home or End on
   a tab, opens its panel, and the open tab is the one in the tab order. The open panel is in the
   address as #business (no hash for Personal), written without a new history entry, so
   /pricing#business opens Business and a link into any part of a panel opens that panel. The cards
   of a panel opened by a press rise as Claude's do (pricing.css). */
(() => {
  const list = document.querySelector(".kt-pricing__tabs");
  if (!list) return;
  const tabs = Array.from(list.querySelectorAll('[role="tab"]'));
  const panels = tabs.map((tab) =>
    document.getElementById(tab.getAttribute("aria-controls") ?? ""),
  );
  if (tabs.length < 2 || panels.includes(null)) return;
  let open = Math.max(
    0,
    panels.findIndex((panel) => panel.classList.contains("is-open")),
  );

  function select(n, how) {
    const changed = n !== open;
    open = n;
    tabs.forEach((tab, i) => {
      const on = i === n;
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      panels[i].classList.toggle("is-open", on);
      panels[i].hidden = !on;
      // Drawn again from nothing, so the rise starts afresh each time a panel opens.
      panels[i].classList.toggle("is-rising", on && changed && how.rise);
    });
    if (how.address) {
      const hash = n === 0 ? "" : `#${panels[n].id}`;
      if (window.location.hash !== hash) {
        const { pathname, search } = window.location;
        history.replaceState(history.state, "", `${pathname}${search}${hash}`);
      }
    }
    if (how.focus) tabs[n].focus();
  }

  // The panel the address points into: the panel's own id, or the id of anything inside it.
  function fromAddress() {
    let id = "";
    try {
      id = decodeURIComponent(window.location.hash.slice(1));
    } catch {
      return null;
    }
    const target = id ? document.getElementById(id) : null;
    if (!target) return null;
    const n = panels.findIndex((panel) => panel === target || panel.contains(target));
    return n < 0 ? null : n;
  }

  const first = fromAddress();
  select(first ?? open, { address: false, rise: false, focus: false });
  if (first !== null && first !== 0 && panels[first].id === window.location.hash.slice(1)) {
    // The browser looked for the panel while it was not drawn: show its tabs, at the top.
    list.scrollIntoView({ block: "start" });
  }

  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => select(i, { address: true, rise: true, focus: false }));
    tab.addEventListener("keydown", (e) => {
      const last = tabs.length - 1;
      let n = null;
      if (e.key === "ArrowRight") n = i === last ? 0 : i + 1;
      else if (e.key === "ArrowLeft") n = i === 0 ? last : i - 1;
      else if (e.key === "Home") n = 0;
      else if (e.key === "End") n = last;
      if (n === null) return;
      e.preventDefault();
      select(n, { address: true, rise: true, focus: true });
    });
  });
  window.addEventListener("hashchange", () => {
    const n = fromAddress();
    if (n !== null && n !== open) select(n, { address: false, rise: false, focus: false });
  });
})();

/* The Personal panel's billing switch, Every 3 months | Yearly, the WAI-ARIA radio group pattern
   (pricing.css; the study of the field's switches is output/research/billing-switch.md). Each paid
   card carries both billed figures; a choice marks the panel data-period="year", or takes the mark
   off, and the stylesheet hides the other figure, at once. A press, or an arrow key, Home or End on
   the group, chooses, and the chosen one is the one in the tab order. It reads nothing but its own
   aria-checked, is not written to the address and is not remembered. With no script the switch is
   not drawn and both figures show. */
(() => {
  const group = document.querySelector(".kt-pricing__period");
  const panel = document.getElementById("personal");
  if (!group || !panel) return;
  const options = Array.from(group.querySelectorAll('[role="radio"]'));
  if (options.length < 2) return;

  function choose(n, focus) {
    options.forEach((option, i) => {
      const on = i === n;
      option.setAttribute("aria-checked", on ? "true" : "false");
      option.tabIndex = on ? 0 : -1;
    });
    if (options[n].dataset.period === "year") panel.dataset.period = "year";
    else delete panel.dataset.period;
    if (focus) options[n].focus();
  }

  options.forEach((option, i) => {
    option.addEventListener("click", () => choose(i, false));
    option.addEventListener("keydown", (e) => {
      const last = options.length - 1;
      let n = null;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") n = i === last ? 0 : i + 1;
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") n = i === 0 ? last : i - 1;
      else if (e.key === "Home") n = 0;
      else if (e.key === "End") n = last;
      if (n === null) return;
      e.preventDefault();
      choose(n, true);
    });
  });
})();

/* The free check's form (/check): the canvas's own file field takes a file dropped on the canvas
   with no script. Here, while a file is dragged over the window, the whole window becomes that
   field (Photoroom's drop layer), by a class alone: the field is laid over the window by check.css,
   so the drop lands in the field itself and nothing here touches the files. Once the form is sent,
   the canvas shows that the document is being read. Nothing is read from a field and nothing is
   sent: the form posts as it does without this. */
(() => {
  const form = document.querySelector(".kt-up__form");
  const canvas = form?.querySelector(".kt-drop");
  const field = canvas?.querySelector(".kt-drop__input");
  if (!form || !canvas || !field) return;
  const root = document.documentElement;
  // The field's own words ("No file chosen") show only once a file has been chosen.
  canvas.classList.add("is-live");
  const carriesFiles = (e) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  const stop = () => root.classList.remove("kt-dragging");
  window.addEventListener("dragenter", (e) => {
    if (carriesFiles(e)) root.classList.add("kt-dragging");
  });
  // Leaving the window: the field lies over all of it, so nothing is under the pointer.
  field.addEventListener("dragleave", (e) => {
    if (e.relatedTarget === null) stop();
  });
  window.addEventListener("drop", () => setTimeout(stop, 0));
  window.addEventListener("dragend", stop);
  field.addEventListener("change", () => {
    stop();
    canvas.classList.add("is-chosen");
  });
  form.addEventListener("submit", () => form.classList.add("is-reading"));
  // A page brought back from the browser's history is not being read.
  window.addEventListener("pageshow", () => form.classList.remove("is-reading"));
})();
