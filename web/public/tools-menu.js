// Tools menu: every command the analyst terminal understands, in a dropdown, so nobody has to know them.
// Two ways in: "Tools" in the menu bar and the "TOOLS" button next to SEND in the terminal.
// A tool either runs at once (it is sent through the terminal's own form, exactly as if typed) or, when it
// needs a name or a state, fills the terminal with a template and selects the <part to replace>.
// Self-contained (no imports), so it works next to app.js without touching it. Tested in test/tools-menu.test.mjs.
(() => {
  // run: sent at once. fill: put in the terminal for the user to finish. this: needs an open dossier
  // (without one, the "fill" template asks for a facility name instead).
  const GROUPS = [
    { title: "This facility (open one first)", needsFacility: true, items: [
      { label: "Overview", run: "open this", fill: "open <facility name>", this: true },
      { label: "Representatives (who to contact)", run: "reps for this", fill: "reps for <facility name>", this: true },
      { label: "Take action (open comment periods)", run: "comment periods for this", fill: "comment periods for <facility name>", this: true },
      { label: "Aerial view", run: "aerial view of this", fill: "aerial view of <facility name>", this: true },
      { label: "PDF: flyer / handout", run: "flyer for this", fill: "flyer for <facility name>", this: true },
      { label: "PDF: data breakdown", run: "data breakdown for this", fill: "data breakdown for <facility name>", this: true },
      { label: "Investigate it (AI report)", run: "investigate this", fill: "investigate <facility name>", this: true },
    ] },
    { title: "Find and filter", items: [
      { label: "Open a facility...", fill: "open <facility name or ID>" },
      { label: "Show only one state...", fill: "show only <state, e.g. Texas>" },
      { label: "Filter by company...", fill: "filter by <company, e.g. Dow>" },
      { label: "Clear filters", run: "clear filters" },
      { label: "Export the list as CSV", run: "export csv" },
    ] },
    { title: "AI analyst", items: [
      { label: "Investigate a facility or company...", fill: "investigate <facility or company>" },
      { label: "Biggest penalties in a state...", fill: "Which facilities in <state> have the most penalties?" },
      { label: "Compare a company's fines to revenue...", fill: "How do <company>'s fines compare to its revenue?" },
      { label: "Who represents a facility...", fill: "Who represents <facility name>?" },
      { label: "Search the 10-K filings...", fill: "What does the 10-K say about <topic, e.g. wastewater>?" },
      { label: "Show matching facilities on the map...", fill: "Show <state or company> facilities on the map" },
    ] },
    { title: "Panels", items: [
      { label: "Revenue vs fines table", run: "revenue vs fines" },
      { label: "Methodology (how the data works)", run: "methodology" },
      { label: "AI report card", href: "/eval.html" },
    ] },
    { title: "Terminal", items: [
      { label: "List all commands", run: "help" },
      { label: "Clear the terminal", run: "clear" },
    ] },
  ];

  const ENT = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ENT[c]);
  const $ = (s) => document.querySelector(s);
  const hasFacility = () => !!document.querySelector("#dossier h3");

  let menu = null, anchor = null;

  function build() {
    menu = document.createElement("div");
    menu.id = "tools-menu";
    menu.className = "tm hidden";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Tools");
    document.body.appendChild(menu);
    menu.addEventListener("click", (e) => { const b = e.target.closest("[data-i]"); if (b) choose(b); });
    menu.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", (e) => { if (isOpen() && !menu.contains(e.target) && !e.target.closest("[data-tools-open]")) close(); });
    window.addEventListener("resize", () => isOpen() && place());
  }

  function render() {
    const sel = hasFacility(), name = sel ? ($("#dossier h3").textContent || "").trim() : "";
    let i = 0;
    menu.innerHTML = GROUPS.map((g, gi) => `<div class="tm-group" role="group" aria-label="${esc(g.title)}">
      <div class="tm-head">${g.needsFacility ? (sel ? `This facility: <span class="tm-name">${esc(name)}</span>` : "This facility <span class=\"tm-hint\">(open one first, or type a name)</span>") : esc(g.title)}</div>
      ${g.items.map((it) => {
        const cmd = it.href ? it.href : it.this && sel ? it.run : it.run || it.fill;
        return `<button type="button" role="menuitem" class="tm-item" tabindex="-1" data-i="${i++}" data-g="${gi}">
          <span class="tm-label">${esc(it.label)}</span><code class="tm-cmd">${esc(cmd)}</code></button>`;
      }).join("")}</div>`).join("");
  }

  const items = () => [...menu.querySelectorAll(".tm-item")];
  const itemOf = (b) => GROUPS[+b.dataset.g].items[items().filter((x) => x.dataset.g === b.dataset.g).indexOf(b)];

  function choose(b) {
    const it = itemOf(b);
    close();
    if (it.href) { window.open(it.href, "_blank", "noopener"); return; }
    if (it.this) return hasFacility() ? run(it.run) : fill(it.fill);
    if (it.run) return run(it.run);
    fill(it.fill);
  }

  // Sends a command through the terminal's own form, exactly as if it had been typed.
  function run(text) {
    const p = $("#prompt"), f = $("#form");
    if (!p || !f) return;
    p.value = text;
    if (typeof f.requestSubmit === "function") f.requestSubmit(); else f.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
  }

  // Puts a template in the terminal and selects its <placeholder>, so typing replaces it.
  function fill(template) {
    const p = $("#prompt");
    if (!p) return;
    const a = template.indexOf("<"), z = template.indexOf(">", a);
    p.value = template;
    p.focus();
    if (a >= 0 && z > a) p.setSelectionRange(a, z + 1); else p.setSelectionRange(template.length, template.length);
  }

  const isOpen = () => menu && !menu.classList.contains("hidden");

  function place() {
    const r = anchor.getBoundingClientRect(), vw = window.innerWidth, vh = window.innerHeight;
    menu.style.maxHeight = "";
    const mh = menu.offsetHeight, mw = menu.offsetWidth;
    const below = r.bottom + 2, above = r.top - 2 - mh;
    // Opens downwards from the menu bar, upwards from the terminal (it sits at the bottom of the screen).
    let top = anchor.dataset.toolsOpen === "terminal" && above >= 4 ? above : below;
    if (top + mh > vh - 4) { top = Math.max(4, vh - 4 - mh); menu.style.maxHeight = `${vh - 8}px`; }
    menu.style.top = `${Math.max(4, top)}px`;
    menu.style.left = `${Math.max(4, Math.min(r.left, vw - mw - 4))}px`;
  }

  function open(from) {
    if (!menu) build();
    anchor = from;
    render();
    menu.classList.remove("hidden");
    document.querySelectorAll("[data-tools-open]").forEach((b) => b.setAttribute("aria-expanded", b === from));
    place();
    items()[0]?.focus();
  }

  function close({ focus = false } = {}) {
    if (!isOpen()) return;
    menu.classList.add("hidden");
    document.querySelectorAll("[data-tools-open]").forEach((b) => b.setAttribute("aria-expanded", "false"));
    if (focus && anchor) anchor.focus();
  }

  function onKey(e) {
    const list = items(), at = list.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { list[(at + 1) % list.length].focus(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { list[(at - 1 + list.length) % list.length].focus(); e.preventDefault(); }
    else if (e.key === "Home") { list[0].focus(); e.preventDefault(); }
    else if (e.key === "End") { list[list.length - 1].focus(); e.preventDefault(); }
    else if (e.key === "Escape" || e.key === "Tab") { close({ focus: e.key === "Escape" }); if (e.key === "Escape") e.preventDefault(); }
  }

  function button(where, text, cls) {
    const b = document.createElement("button");
    b.type = "button"; b.className = cls; b.textContent = text; b.dataset.toolsOpen = where;
    b.title = "Every tool and command, in one list";
    b.setAttribute("aria-haspopup", "menu"); b.setAttribute("aria-expanded", "false");
    b.addEventListener("click", () => (isOpen() && anchor === b ? close() : open(b)));
    return b;
  }

  function init() {
    const bar = $(".menubar"), send = $("#send");
    if (bar && !$("#btn-tools")) {
      const b = button("menubar", "Tools ▾", "");
      b.id = "btn-tools";
      const brand = bar.querySelector("strong");
      bar.insertBefore(b, brand ? brand.nextSibling : bar.firstChild);
    }
    if (send && !$("#btn-term-tools")) {
      const b = button("terminal", "TOOLS ▴", "term-tools");
      b.id = "btn-term-tools";
      send.parentNode.insertBefore(b, send);
    }
  }

  window.PetrochemTools = { open, close, GROUPS };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
