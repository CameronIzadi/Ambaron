/* Parked: not served or read by the app. See ../README.md. */
/* After you buy: the tabs of "Works wherever you start", and the cards' one-time draw on scroll */
(() => {
  const root = document.getElementById("after");
  if (!root) return;

  const tabs = Array.from(root.querySelectorAll(".kt-after__tab"));
  function activateTab(tab, moveFocus) {
    for (const t of tabs) {
      const selected = t === tab;
      t.setAttribute("aria-selected", selected ? "true" : "false");
      t.setAttribute("tabindex", selected ? "0" : "-1");
      const panelId = t.getAttribute("aria-controls");
      const panel = panelId ? document.getElementById(panelId) : null;
      if (panel) panel.hidden = !selected;
    }
    if (moveFocus) tab.focus();
  }
  tabs.forEach((tab, idx) => {
    tab.addEventListener("click", () => activateTab(tab, false));
    tab.addEventListener("keydown", (e) => {
      let next = -1;
      if (e.key === "ArrowRight") next = (idx + 1) % tabs.length;
      else if (e.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = tabs.length - 1;
      if (next !== -1) {
        e.preventDefault();
        activateTab(tabs[next], true);
      }
    });
  });
  const current = root.querySelector('.kt-after__tab[aria-selected="true"]') || tabs[0];
  if (current) activateTab(current, false);

  // The cards' visuals are finished at rest; they draw once as they scroll in.
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (!("IntersectionObserver" in window)) return;
  root.classList.add("js");
  const AT = 0.25;
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const c = e.target;
        const seen = e.isIntersecting && e.intersectionRatio >= AT;
        if (!c.getAttribute("data-kt-draw")) {
          if (seen || document.hidden) {
            c.setAttribute("data-kt-draw", "done");
            io.unobserve(c);
            continue;
          }
          c.setAttribute("data-kt-draw", "armed");
          continue;
        }
        if (!seen) continue;
        c.setAttribute("data-kt-draw", "done");
        io.unobserve(c);
        if (document.hidden) continue;
        c.classList.add("is-wait");
        void c.offsetWidth;
        c.classList.remove("is-wait");
        c.classList.add("is-draw");
      }
    },
    { threshold: AT },
  );
  for (const card of root.querySelectorAll(".kt-after__card")) io.observe(card);
})();
