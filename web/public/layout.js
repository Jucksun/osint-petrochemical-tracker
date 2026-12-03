// Window layout + Settings. Every window gets a minimise button (or double-click its title bar), and
// SETTINGS.INI (menu bar > Settings) has layout presets, saved custom layouts, text size and a few toggles.
// Everything is kept in this browser's localStorage. Self-contained (no imports), so it works next to
// app.js without touching it. Tested in test/layout.test.mjs.
(() => {
  const KEY = "petrochem.layout", SAVED_KEY = "petrochem.layouts", WELCOME_KEY = "petrochem.welcome.hide";
  const WINS = { map: "FACILITY MAP", term: "ANALYST", filters: "FILTERS", dossier: "DOSSIER" };
  // cols/rows/areas are the .desktop grid. collapsed: windows minimised by the preset.
  const CLASSIC_COLS = "minmax(0,1.4fr) minmax(340px,1fr)", CLASSIC_ROWS = "minmax(0,1fr) minmax(0,.62fr)";
  const PRESETS = {
    classic: { label: "Classic", note: "Map top left, analyst on the right, filters and dossier below the map.",
      cols: CLASSIC_COLS, rows: CLASSIC_ROWS, termLeft: false, collapsed: [] },
    map: { label: "Map focus", note: "A bigger map; the lower windows get less room.",
      cols: "minmax(0,2.4fr) minmax(320px,1fr)", rows: "minmax(0,1fr) minmax(0,.42fr)", termLeft: false, collapsed: [] },
    analyst: { label: "Analyst focus", note: "A wider AI terminal for long answers and investigations.",
      cols: "minmax(0,1fr) minmax(360px,1.35fr)", rows: CLASSIC_ROWS, termLeft: false, collapsed: [] },
    research: { label: "List and dossier", note: "More room for the facility list and the dossier.",
      cols: CLASSIC_COLS, rows: "minmax(0,.7fr) minmax(0,1fr)", termLeft: false, collapsed: [] },
    left: { label: "Terminal on the left", note: "The classic layout, mirrored.",
      cols: "minmax(340px,1fr) minmax(0,1.4fr)", rows: CLASSIC_ROWS, termLeft: true, collapsed: [] },
    present: { label: "Presenting", note: "Map and dossier only: the terminal and filters are minimised.",
      cols: CLASSIC_COLS, rows: "minmax(0,1fr) minmax(0,.7fr)", termLeft: false, collapsed: ["term", "filters"] },
  };
  const TEXT = { normal: "Normal", large: "Large", xl: "Extra large" };
  const DEFAULTS = { preset: "classic", collapsed: [], text: "normal", legend: true };

  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
  const store = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };
  const ENT = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ENT[c]);
  const $ = (s) => document.querySelector(s);

  let S = { ...DEFAULTS, ...load(KEY, {}) };
  if (!PRESETS[S.preset]) S.preset = "classic";
  if (!TEXT[S.text]) S.text = "normal";
  S.collapsed = (Array.isArray(S.collapsed) ? S.collapsed : []).filter((k) => WINS[k]);
  const save = () => store(KEY, S);
  const win = (k) => document.querySelector(`[data-win="${k}"]`);

  /* ---------- applying a layout ---------- */
  function apply() {
    const desk = $(".desktop"), lower = $(".lower");
    if (!desk) return;
    const p = PRESETS[S.preset], c = new Set(S.collapsed);
    for (const k of Object.keys(WINS)) {
      const w = win(k); if (!w) continue;
      w.classList.toggle("collapsed", c.has(k));
      const b = w.querySelector(".wbtn");
      if (b) { b.textContent = c.has(k) ? "□" : "_"; b.setAttribute("aria-expanded", !c.has(k));
        b.title = `${c.has(k) ? "Restore" : "Minimise"} ${WINS[k]}`; b.setAttribute("aria-label", b.title); }
    }
    const [r1, r2] = p.rows.split(/ (?=minmax)/);
    const lowerGone = c.has("filters") && c.has("dossier");
    // A minimised row shrinks to its title bar; the other row then takes all the room left (a lone
    // ".62fr" would only take 62% of it).
    const rows = c.has("map") ? ["auto", lowerGone ? "auto" : "minmax(0,1fr)"] : [lowerGone ? "minmax(0,1fr)" : r1, lowerGone ? "auto" : r2];
    if (c.has("term")) { // terminal becomes a bar along the bottom
      desk.style.gridTemplateColumns = "minmax(0,1fr)";
      desk.style.gridTemplateRows = [...rows, "auto"].join(" ");
      desk.style.gridTemplateAreas = '"map" "lower" "term"';
    } else {
      desk.style.gridTemplateColumns = p.cols;
      desk.style.gridTemplateRows = rows.join(" ");
      desk.style.gridTemplateAreas = p.termLeft ? '"term map" "term lower"' : '"map term" "lower term"';
    }
    if (lower) {
      const one = c.has("filters") !== c.has("dossier");
      lower.style.gridTemplateColumns = one ? "minmax(0,1fr)" : "";
      lower.style.gridTemplateRows = one ? "auto minmax(0,1fr)" : "";
      for (const k of ["filters", "dossier"]) { const w = win(k); if (w) w.style.order = one && c.has(k) ? "-1" : ""; }
    }
    document.body.classList.remove("txt-large", "txt-xl");
    if (S.text !== "normal") document.body.classList.add(`txt-${S.text}`);
    document.body.classList.toggle("no-legend", !S.legend);
    // MapLibre redraws on window resize; tell it the map box changed size.
    setTimeout(() => window.dispatchEvent(new Event("resize")), 0);
  }

  function toggle(k, open) {
    const c = new Set(S.collapsed);
    if (open ?? c.has(k)) c.delete(k); else c.add(k);
    S.collapsed = Object.keys(WINS).filter((x) => c.has(x));
    save(); apply(); if (dlg && dlg.open) paint();
  }

  function usePreset(key) {
    if (!PRESETS[key]) return;
    S.preset = key; S.collapsed = [...PRESETS[key].collapsed];
    save(); apply();
  }

  /* ---------- minimise buttons ---------- */
  function addButtons() {
    const lowerWins = document.querySelectorAll(".lower > .win");
    const found = { map: $(".area-map"), term: $(".area-term"), filters: lowerWins[0], dossier: lowerWins[1] };
    for (const [k, w] of Object.entries(found)) {
      if (!w) continue;
      w.dataset.win = k;
      const t = w.querySelector(".title");
      if (!t || t.querySelector(".wbtn")) continue;
      const b = document.createElement("button");
      b.type = "button"; b.className = "mini wbtn";
      b.addEventListener("click", () => toggle(k));
      t.appendChild(b);
      t.addEventListener("dblclick", (e) => { if (!e.target.closest("button, a, input, select")) toggle(k); });
    }
  }

  /* ---------- settings dialog ---------- */
  let dlg = null;
  const welcomeOn = () => { try { return localStorage.getItem(WELCOME_KEY) !== "1"; } catch { return true; } };

  function build() {
    dlg = document.createElement("dialog");
    dlg.id = "settings";
    dlg.className = "st-dlg";
    dlg.setAttribute("aria-labelledby", "st-title");
    dlg.innerHTML = `<div class="win"><div class="title"><span id="st-title">SETTINGS.INI</span><button type="button" class="mini" data-st="close" aria-label="Close settings">X</button></div>
      <div class="body st-body"></div>
      <div class="st-foot"><button type="button" class="btn" data-st="reset">Reset to defaults</button><span class="grow"></span><button type="button" class="btn" data-st="close">OK</button></div></div>`;
    document.body.appendChild(dlg);
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) return close();
      const b = e.target.closest("button"); if (!b) return;
      const d = b.dataset;
      if (d.st === "close") close();
      else if (d.st === "reset") { S = { ...DEFAULTS, collapsed: [] }; save(); apply(); paint(); }
      else if (d.st === "save") saveCurrent();
      else if (d.st === "expand") { S.collapsed = []; save(); apply(); paint(); }
      else if (d.apply != null) { const l = load(SAVED_KEY, [])[+d.apply]; if (l) { S.preset = PRESETS[l.preset] ? l.preset : "classic"; S.collapsed = (l.collapsed || []).filter((k) => WINS[k]); save(); apply(); paint(); } }
      else if (d.del != null) { const all = load(SAVED_KEY, []); all.splice(+d.del, 1); store(SAVED_KEY, all); paint(); }
    });
    dlg.addEventListener("change", (e) => {
      const t = e.target, d = t.dataset;
      if (t.name === "st-preset") { usePreset(t.value); paint(); }
      else if (t.name === "st-text") { S.text = t.value; save(); apply(); }
      else if (d.win) toggle(d.win, t.checked);
      else if (d.opt === "legend") { S.legend = t.checked; save(); apply(); }
      else if (d.opt === "welcome") { try { t.checked ? localStorage.removeItem(WELCOME_KEY) : localStorage.setItem(WELCOME_KEY, "1"); } catch { /* private mode */ } }
    });
    dlg.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.id === "st-name") { e.preventDefault(); saveCurrent(); } });
  }

  function saveCurrent() {
    const input = dlg.querySelector("#st-name"), name = input.value.trim().slice(0, 40);
    if (!name) { input.focus(); return; }
    const all = load(SAVED_KEY, []).filter((l) => l.name !== name);
    all.push({ name, preset: S.preset, collapsed: [...S.collapsed] });
    store(SAVED_KEY, all.slice(-8));
    paint();
  }

  function paint() {
    const saved = load(SAVED_KEY, []);
    const radio = (name, value, label, on, note = "") => `<label class="st-opt"><input type="radio" name="${name}" value="${esc(value)}" ${on ? "checked" : ""}> <span><b>${esc(label)}</b>${note ? `<span class="dim"> ${esc(note)}</span>` : ""}</span></label>`;
    dlg.querySelector(".st-body").innerHTML = `
      <fieldset><legend>Layout</legend>
        ${Object.entries(PRESETS).map(([k, p]) => radio("st-preset", k, p.label, S.preset === k, p.note)).join("")}
      </fieldset>
      <fieldset><legend>Windows</legend>
        <p class="dim small">Untick to minimise a window to its title bar. You can also use the <b>_</b> button on any window, or double-click its title.</p>
        <div class="st-wins">${Object.entries(WINS).map(([k, n]) => `<label><input type="checkbox" data-win="${k}" ${S.collapsed.includes(k) ? "" : "checked"}> ${esc(n)}</label>`).join("")}</div>
        <button type="button" class="btn" data-st="expand">Open all windows</button>
      </fieldset>
      <fieldset><legend>My saved layouts</legend>
        ${saved.length ? `<ul class="st-saved">${saved.map((l, i) => `<li><span>${esc(l.name)} <span class="dim">(${esc(PRESETS[l.preset]?.label || "Classic")}${l.collapsed?.length ? ", " + l.collapsed.length + " minimised" : ""})</span></span>
          <button type="button" class="btn" data-apply="${i}">Use</button><button type="button" class="btn" data-del="${i}" aria-label="Delete ${esc(l.name)}">Delete</button></li>`).join("")}</ul>` : '<p class="dim small">None yet. Arrange the windows the way you like, then save it here.</p>'}
        <div class="st-row"><input id="st-name" type="text" maxlength="40" placeholder="Name, e.g. My research setup" aria-label="Name for this layout"><button type="button" class="btn" data-st="save">Save current layout</button></div>
      </fieldset>
      <fieldset><legend>Text size</legend>
        <div class="st-wins">${Object.entries(TEXT).map(([k, n]) => radio("st-text", k, n, S.text === k)).join("")}</div>
      </fieldset>
      <fieldset><legend>Other</legend>
        <label class="st-opt"><input type="checkbox" data-opt="welcome" ${welcomeOn() ? "checked" : ""}> <span>Show the welcome guide when the site opens</span></label>
        <label class="st-opt"><input type="checkbox" data-opt="legend" ${S.legend ? "checked" : ""}> <span>Show the colour legend on the map</span></label>
      </fieldset>`;
  }

  function open() {
    if (!dlg) build();
    paint();
    if (!dlg.open) { if (typeof dlg.showModal === "function") dlg.showModal(); else dlg.setAttribute("open", ""); }
  }
  function close() { if (dlg && dlg.open) { if (typeof dlg.close === "function") dlg.close(); else dlg.removeAttribute("open"); } }

  function init() {
    addButtons();
    const bar = $(".menubar");
    if (bar && !$("#btn-settings")) {
      const b = document.createElement("button");
      b.type = "button"; b.id = "btn-settings"; b.textContent = "Settings"; b.title = "Layouts, window sizes and text size";
      b.addEventListener("click", open);
      bar.insertBefore(b, bar.querySelector(".grow"));
    }
    apply();
  }

  window.PetrochemLayout = { open, close, toggle, usePreset, PRESETS, state: () => ({ ...S }) };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
