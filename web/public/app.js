import { esc, renderMarkdown, safeImage, safeUrl } from "./render.js";
import { finHtml } from "./ratio.js";
import { actionHtml, extLink, repsHtml } from "./civic-view.js";
import { ALL_TIERS, routeIntent } from "./intents.js";
import { saveInvestigation } from "./investigation.js";

const $ = (s) => document.querySelector(s);
const TIER_COLOR = { ex21_exact: "#33ff66", ghgrp_parent: "#33ccff", ex21_prefix: "#ffb000", token_only: "#ff5555" };
const TIER_LABEL = { ex21_exact: "exact", ghgrp_parent: "GHGRP parent", ex21_prefix: "prefix", token_only: "token only" };
const money = (n) => "$" + Math.round(n || 0).toLocaleString("en-US");
const DEFAULT_TIERS = ["ex21_exact", "ghgrp_parent", "ex21_prefix"];
// AI match check (dow/ai_match.py): 0-1 score that the facility really belongs to the linked company.
const AI_HIDE_BELOW = 0.4;
const AI_LABEL = { likely: "likely a real link", uncertain: "uncertain", unlikely: "probably not this company" };
const pct = (x) => `${Math.round(x * 100)}%`;
function aiHtml(f) {
  const links = (f.links || [{ company: f.company, ai: f.ai }]).filter((l) => l.ai);
  if (!links.length) return "";
  return links.map((l) => `<div class="ai ai-${esc(l.ai.verdict)}" title="${l.ai.llm ? "Embeddings + LLM judge" : "Embeddings and link evidence only (LLM has not judged this link yet)"}">
    <b>AI match check${links.length > 1 ? ` (${esc(coName(l.company))})` : ""}:</b> ${pct(l.ai.score)}, ${esc(AI_LABEL[l.ai.verdict] || l.ai.verdict)}
    <div class="ai-bar"><i style="width:${pct(l.ai.score)}"></i></div><span class="dim">${esc(l.ai.reason)}${l.ai.llm ? "" : " (embeddings only)"}</span>
    <a href="/eval.html" target="_blank" rel="noopener" class="dim">How accurate is this?</a></div>`).join("");
}
const S = { facs: [], byId: new Map(), meta: null, fin: null, map: null, ready: false, tiers: new Set(DEFAULT_TIERS),
  company: "", state: "", q: "", aiHide: false, sel: null, tab: "overview", civic: new Map(), hi: [], history: [], busy: false, cmds: [], ci: -1 };

/* ---------- data + filters ---------- (test deploy : 1) */
const visible = () => {
  const q = S.q.trim().toLowerCase(), hi = new Set(S.hi);
  return S.facs.filter((f) => hi.has(f.id) || (S.tiers.has(f.tier) && (!S.state || f.state === S.state) && (!S.company || coKeys(f).includes(S.company)) &&
    (!S.aiHide || !f.ai || f.ai.score >= AI_HIDE_BELOW) &&
    (!q || `${f.name} ${f.city} ${f.entity || ""} ${f.id}`.toLowerCase().includes(q))))
    .sort((a, b) => b.pen - a.pen);
};
const coKeys = (f) => f.companies || [f.company || "dow"];
const coName = (k) => ((S.meta && S.meta.companies) || []).find((c) => c.key === k)?.name || k;
const geo = (list) => ({ type: "FeatureCollection", features: list.filter((f) => f.lat != null).map((f) => ({
  type: "Feature", properties: { id: f.id, pen: f.pen, tier: f.tier, name: f.name }, geometry: { type: "Point", coordinates: [f.lon, f.lat] } })) });

function refresh() {
  const list = visible();
  if (S.ready) S.map.getSource("fac").setData(geo(list));
  $("#count").textContent = `${list.length} shown (${list.filter((f) => f.lat != null).length} on map)`;
  $("#map-status").textContent = `${list.length} facilities`;
  $("#list").innerHTML = list.slice(0, 120).map((f) =>
    `<li data-id="${esc(f.id)}" class="${f.id === S.sel ? "sel" : ""}"><span class="n">${esc(f.name)}</span><span class="nm">${esc(f.state || "")}</span><span>${money(f.pen)}</span></li>`).join("") || '<li class="dim">No matches</li>';
}

function drawTiers() {
  // GHGRP links only exist in the multi-company data; hide the box when there are none.
  $("#tiers").innerHTML = Object.keys(TIER_COLOR).filter((t) => t !== "ghgrp_parent" || S.meta.tiers[t]).map((t) => {
    const m = S.meta.tiers[t] || { facilities: 0, penalties: 0 };
    return `<label class="tier"><input type="checkbox" data-tier="${t}" ${S.tiers.has(t) ? "checked" : ""}><i style="background:${TIER_COLOR[t]}"></i><span>${TIER_LABEL[t]} (${m.facilities})</span><span>${money(m.penalties)}</span></label>`;
  }).join("") + (S.meta.ai_match ? `<label class="tier" title="Hides facilities whose AI match score is below ${pct(AI_HIDE_BELOW)}"><input type="checkbox" data-ai-hide ${S.aiHide ? "checked" : ""}><i class="ai-dot"></i><span>Hide links the AI rejects (${S.meta.ai_match.verdicts.unlikely || 0})</span><span></span></label>` : "");
}

/* ---------- map ---------- */
function initMap() {
  if (!window.maplibregl) { $("#map").innerHTML = '<div class="maperr">MAP LIBRARY COULD NOT LOAD (offline or blocked). The list, dossier and analyst still work.</div>'; return; }
  const map = S.map = new maplibregl.Map({ container: "map", center: [-96, 37.5], zoom: 3.3, attributionControl: { compact: true },
    style: { version: 8, sources: { base: { type: "raster", tileSize: 256, attribution: "© OpenStreetMap contributors © CARTO",
            tiles: ["https://basemaps.cartocdn.com/rastertiles/dark_all/{z}/{x}/{y}.png?key=cb1_5ets_1_2da3e94b458f78a14e709fcb"] } },
      layers: [{ id: "base", type: "raster", source: "base" }] } });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  const color = ["match", ["get", "tier"], "ex21_exact", TIER_COLOR.ex21_exact, "ghgrp_parent", TIER_COLOR.ghgrp_parent, "ex21_prefix", TIER_COLOR.ex21_prefix, TIER_COLOR.token_only];
  const r = (a, b, c) => ["interpolate", ["linear"], ["sqrt", ["get", "pen"]], 0, a, 300, b, 1300, c];
  map.on("load", () => {
    map.addSource("fac", { type: "geojson", data: geo(visible()) });
    map.addLayer({ id: "fac-glow", type: "circle", source: "fac", paint: { "circle-radius": r(9, 14, 30), "circle-color": color, "circle-opacity": 0.16, "circle-blur": 0.7 } });
    map.addLayer({ id: "fac-dot", type: "circle", source: "fac", paint: { "circle-radius": r(4, 6, 14), "circle-color": color, "circle-opacity": 0.9, "circle-stroke-width": 1, "circle-stroke-color": "#000" } });
    map.addLayer({ id: "fac-hi", type: "circle", source: "fac", filter: ["match", ["get", "id"], ["__none__"], true, false],
      paint: { "circle-radius": 17, "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 2.5, "circle-stroke-color": "#ffffff" } });
    S.ready = true;
    const pop = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 12 });
    map.on("click", "fac-dot", (e) => select(e.features[0].properties.id, { fly: false }));
    map.on("mouseenter", "fac-dot", (e) => { map.getCanvas().style.cursor = "pointer"; pop.setLngLat(e.features[0].geometry.coordinates).setText(e.features[0].properties.name).addTo(map); });
    map.on("mouseleave", "fac-dot", () => { map.getCanvas().style.cursor = ""; pop.remove(); });
    refresh();
    if (S.hi.length) applyHighlight(S.hi);
  });
}

function setHiFilter(ids) {
  if (S.ready) S.map.setFilter("fac-hi", ["match", ["get", "id"], ids.length ? ids : ["__none__"], true, false]);
}

function applyHighlight(ids, label) {
  const fs = ids.map((i) => S.byId.get(String(i))).filter((f) => f && f.lat != null);
  S.hi = fs.map((f) => f.id);
  $("#btn-clear-hi").classList.toggle("hidden", !S.hi.length);
  refresh(); setHiFilter(S.hi);
  if (!S.ready || !fs.length) return;
  if (fs.length === 1) S.map.flyTo({ center: [fs[0].lon, fs[0].lat], zoom: 9, duration: 900 });
  else {
    const b = new maplibregl.LngLatBounds();
    fs.forEach((f) => b.extend([f.lon, f.lat]));
    S.map.fitBounds(b, { padding: 60, maxZoom: 8, duration: 900 });
  }
  if (label) $("#map-status").textContent = `highlight: ${label} (${fs.length})`;
}

/* ---------- dossier ---------- */
function select(id, { fly = true } = {}) {
  const f = S.byId.get(String(id));
  if (!f) return;
  S.sel = f.id;
  const row = (k, v) => (v == null || v === "" ? "" : `<tr><td>${k}</td><td>${v}</td></tr>`);
  const link = (u, t) => { const h = safeUrl(u); return h ? `<a href="${esc(h)}" target="_blank" rel="noopener noreferrer">${esc(t)}</a>` : ""; };
  const tab = (k, t) => `<button type="button" role="tab" class="tab${S.tab === k ? " on" : ""}" data-tab="${k}" aria-selected="${S.tab === k}">${t}</button>`;
  $("#dossier").innerHTML = `<h3>${esc(f.name)}</h3><span class="badge b-${esc(f.tier)}">${esc(TIER_LABEL[f.tier] || f.tier)}</span>
    <div class="tabs" role="tablist">${tab("overview", "Overview")}${tab("reps", "Representatives")}${tab("action", "Take action")}</div>
    <div class="pane" data-pane="overview" ${S.tab === "overview" ? "" : "hidden"}>
    ${aiHtml(f)}
    ${f.review ? '<div class="alert"><b>Needs review.</b> This link is a name match, not a confirmed ownership record.</div>' : ""}
    <table>${row("Registry ID", esc(f.id))}${row("Company", esc(coKeys(f).map(coName).join(", ")))}${row("Matched entity", esc(f.entity))}${row("Ownership", (f.links || []).filter((l) => l.ownership_pct != null).map((l) => `${esc(coName(l.company))} ${esc(l.ownership_pct)}%`).join(", "))}${row("Address", esc([f.street, f.city, f.state, f.zip].filter(Boolean).join(", ")))}
    ${row("Compliance", esc(f.status))}${row("Penalties", `${money(f.pen)} <span class="dim">(agency-reported)</span>`)}${row("Formal actions", f.actions)}
    ${row("Inspections", f.insp)}${row("Last inspection", esc(f.last_insp))}${row("Last penalty", esc(f.last_pen))}${row("Industry", esc(f.sic))}
    ${row("Position", f.lat == null ? "unmapped (no valid ZIP)" : f.geo === "zip" ? "approximate (ZIP centroid)" : "ECHO coordinates")}</table>
    <div class="actions"><button class="btn" data-investigate="${esc(f.id)}">Investigate</button><button class="btn" data-ask="${esc(f.id)}">Ask the analyst</button>${f.lat != null ? `<button class="btn" data-aerial="${esc(f.id)}">Aerial view</button>` : ""}</div>
    <div class="actions pdf"><span>PDF:</span><a class="btn" href="/print.html?id=${encodeURIComponent(f.id)}&style=flyer" target="_blank" rel="noopener">Flyer / handout</a><a class="btn" href="/print.html?id=${encodeURIComponent(f.id)}&style=data" target="_blank" rel="noopener">Data breakdown</a></div>
    <p>${link(f.echo_url, "EPA ECHO report")} ${f.ex21_url ? " · " + link(f.ex21_url, `SEC Exhibit 21 (${f.as_of})`) : ""}</p><div id="aerial"></div></div>
    <div class="pane" data-pane="reps" ${S.tab === "reps" ? "" : "hidden"}></div>
    <div class="pane" data-pane="action" ${S.tab === "action" ? "" : "hidden"}></div>`;
  if (S.tab !== "overview") loadCivic(f);
  document.querySelectorAll("#list li").forEach((li) => li.classList.toggle("sel", li.dataset.id === f.id));
  if (fly && S.ready && f.lat != null) S.map.flyTo({ center: [f.lon, f.lat], zoom: 9, duration: 800 });
}

const aerial = (f) => { const d = 0.05, dy = d * 420 / 640;
  return `https://services.arcgisonline.com/arcgis/rest/services/World_Imagery/MapServer/export?bbox=${f.lon - d},${f.lat - dy},${f.lon + d},${f.lat + dy}&bboxSR=4326&imageSR=4326&size=640,420&format=jpg&f=image`; };
function showAerial(f) {
  const box = $("#aerial"), u = f && f.lat != null && safeImage(aerial(f));
  if (!box || !u) return;
  box.innerHTML = `<img alt="Aerial view near ${esc(f.name)}" src="${esc(u)}" referrerpolicy="no-referrer" onerror="this.replaceWith(document.createTextNode('[image failed to load]'))"><div class="dim">Around the ZIP centroid; approximate. Imagery: Esri, Maxar, Earthstar Geographics</div>`;
}

function showTab(tab) {
  S.tab = ["overview", "reps", "action"].includes(tab) ? tab : "overview";
  document.querySelectorAll("#dossier [data-tab]").forEach((b) => { const on = b.dataset.tab === S.tab; b.classList.toggle("on", on); b.setAttribute("aria-selected", on); });
  document.querySelectorAll("#dossier [data-pane]").forEach((p) => { p.hidden = p.dataset.pane !== S.tab; });
  if (S.tab !== "overview" && S.sel) loadCivic(S.byId.get(S.sel));
}

/* ---------- representatives + take action ---------- */
const civicFoot = (c) => (c.notes || []).map((n) => `<div class="note">! ${esc(n)}</div>`).join("") +
  `<p class="dim small">Sources: ${(c.sources || []).map((s) => extLink(s.url, s.title)).join(", ")}. Checked ${esc(c.as_of || "")}.</p>`;

async function loadCivic(f) {
  const panes = () => ["reps", "action"].map((k) => document.querySelector(`#dossier [data-pane="${k}"]`));
  const paint = (c) => { if (S.sel !== f.id) return; const [r, a] = panes(); if (!r) return;
    if (c.error) { r.innerHTML = a.innerHTML = `<p class="err">ERR: ${esc(c.error)}</p>`; return; }
    r.innerHTML = repsHtml(c) + civicFoot(c); a.innerHTML = actionHtml(c, f) + civicFoot(c); };
  if (S.civic.has(f.id)) return paint(await S.civic.get(f.id));
  panes().forEach((p) => { if (p) p.innerHTML = '<p class="thinking">LOOKING UP</p>'; });
  const job = fetch(`/api/civic?id=${encodeURIComponent(f.id)}`, { signal: AbortSignal.timeout(45_000) })
    .then(async (r) => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`); return j; })
    .catch((e) => { S.civic.delete(f.id); return { error: e?.name === "TimeoutError" ? "The lookup took too long. Try again." : e.message || "Lookup failed." }; });
  S.civic.set(f.id, job);
  paint(await job);
}

/* ---------- terminal ---------- */
const log = () => $("#log");
const scroll = () => { log().scrollTop = log().scrollHeight; };
function addMsg(cls, who, html) {
  const d = document.createElement("div");
  d.className = `msg ${cls}`;
  d.innerHTML = `<div class="who">${who}</div><div class="t">${html}</div>`;
  log().appendChild(d); scroll();
  return d;
}

function attachments(actions, sources, warnings) {
  const wrap = document.createElement("div");
  const att = document.createElement("div");
  att.className = "att";
  for (const a of actions || []) {
    if (a.type === "map" && Array.isArray(a.ids)) {
      const b = document.createElement("button");
      b.className = "maplink"; b.type = "button"; b.dataset.ids = a.ids.join(","); b.dataset.label = a.label || "";
      b.textContent = `Show on map: ${a.label || a.ids.length + " facilities"}`;
      att.appendChild(b);
    } else if (a.type === "link" && safeUrl(a.url)) {
      att.insertAdjacentHTML("beforeend", `<a class="chip" href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener noreferrer">${esc(a.title || a.url)}</a>`);
    } else if (a.type === "pdf" && safeUrl(a.url)) {
      att.insertAdjacentHTML("beforeend", `<a class="filecard" href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener">Open ${a.style === "data" ? "data breakdown" : "flyer"} (PDF): ${esc(S.byId.get(a.id)?.name || a.id)}</a>`);
    } else if (a.type === "file" && safeUrl(a.url)) {
      att.insertAdjacentHTML("beforeend", `<a class="filecard" href="${esc(safeUrl(a.url))}" download="${esc(a.name || "file.csv")}">${esc(a.name || "file")} (${+a.rows || 0} rows)</a>`);
    } else if (a.type === "image" && safeImage(a.url)) {
      const fig = document.createElement("figure");
      fig.className = "shot";
      const img = new Image();
      img.alt = a.alt || ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer"; img.src = safeImage(a.url);
      img.onerror = () => { fig.innerHTML = '<figcaption class="err">[image failed to load]</figcaption>'; };
      const cap = document.createElement("figcaption");
      cap.textContent = a.caption || "";
      fig.append(img, cap); att.appendChild(fig);
    }
  }
  if (att.childElementCount) wrap.appendChild(att);
  if (sources && sources.length) {
    const s = document.createElement("div");
    s.className = "sources";
    s.innerHTML = "SOURCES:" + sources.map((x) => { const h = safeUrl(x.url);
      return `<div>[${x.n}] ${h ? `<a href="${esc(h)}" target="_blank" rel="noopener noreferrer">${esc(x.title)}</a>` : esc(x.title)}</div>`; }).join("");
    wrap.appendChild(s);
  }
  for (const w of warnings || []) wrap.insertAdjacentHTML("beforeend", `<div class="warn">! ${esc(w)}</div>`);
  return wrap;
}

/* ---------- page actions (shared by instant navigation and the AI) ---------- */
function fitVisible() {
  const fs = visible().filter((f) => f.lat != null);
  if (!S.ready || !fs.length || !window.maplibregl) return;
  const b = new maplibregl.LngLatBounds();
  fs.forEach((f) => b.extend([f.lon, f.lat]));
  S.map.fitBounds(b, { padding: 50, maxZoom: 8, duration: 800 });
}

function applyFilter(a) {
  if (a.clear) { S.company = ""; S.state = ""; S.q = ""; S.tiers = new Set(DEFAULT_TIERS); }
  if (a.company != null) S.company = String(a.company);
  if (a.state != null) S.state = String(a.state).toUpperCase();
  if (Array.isArray(a.tiers) && a.tiers.length) S.tiers = new Set(a.tiers.filter((t) => ALL_TIERS.includes(t)));
  if (a.q != null) S.q = String(a.q);
  S.hi = []; setHiFilter([]); $("#btn-clear-hi").classList.add("hidden");
  $("#company").value = S.company; $("#state").value = S.state; $("#q").value = S.q;
  drawTiers(); refresh();
  if (a.fit) fitVisible();
}

// Runs what the AI or the instant router asked for. userGesture: popups (the PDF tab) are allowed.
function runActions(actions, { userGesture = false } = {}) {
  let mapDone = false;
  for (const a of actions || []) {
    if (a.type === "filter") applyFilter(a);
    else if (a.type === "open" && S.byId.has(String(a.id))) { S.tab = ["reps", "action"].includes(a.tab) ? a.tab : "overview"; select(a.id); }
    else if (a.type === "aerial" && S.byId.has(String(a.id))) { if (S.sel !== String(a.id) || S.tab !== "overview") { S.tab = "overview"; select(a.id); } showAerial(S.byId.get(String(a.id))); }
    else if (a.type === "panel") { if (a.panel === "methodology") $("#method").showModal(); else openFin(); }
    else if (a.type === "pdf" && userGesture && safeUrl(a.url)) { try { window.open(safeUrl(a.url), "_blank", "noopener"); } catch { /* popup blocked: the button is still there */ } }
    else if (a.type === "csv_visible") csvOfVisible();
    else if (a.type === "map" && Array.isArray(a.ids) && !mapDone) { applyHighlight(a.ids, a.label); mapDone = true; }
  }
}

const screen = () => ({ selected: S.sel, tab: S.tab, company: S.company, state: S.state, q: S.q });

// Reads the Worker's newline-delimited JSON stream: status, delta (answer text as it is written), reset, done, error.
// An error from the Worker keeps its raw reason (detail), shown under the message so failures can be diagnosed.
function aiError(j, fallback = "The analyst failed.") { const e = new Error(j.error || fallback); e.detail = j.code ? "" : j.detail || ""; return e; }
const errHtml = (e) => `<span class="err">ERR: ${esc(e.message)}</span>${e.detail ? `<div class="dim small">Reason: ${esc(e.detail)}</div>` : ""}`;

// The visitor's remaining weekly AI allowance, sent by the Worker with each fresh answer.
const tokensLeft = (j) => (typeof j.tokens_left === "number" ? `, ${j.tokens_left.toLocaleString("en-US")} AI tokens left this week` : "");

async function readStream(r, onEvent) {
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = "", done = null;
  for (;;) {
    const { value, done: end } = await reader.read();
    if (end) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === "done") done = ev; else if (ev.type === "error") throw aiError(ev);
      else onEvent(ev);
    }
  }
  if (!done) throw new Error("The analyst stopped before finishing. Try again.");
  return done;
}

/* ---------- agentic investigation ---------- */
// "investigate <facility or company>": the AI plans its lookups, runs them (shown live as a checklist),
// may add follow-ups, then writes a cited report that can be saved as a PDF.
const INVESTIGATE_RE = /^\s*(?:please\s+)?(?:investigate|run an? investigation (?:on|into|of)|investigation (?:on|into|of)|deep dive (?:on|into))\s*(.*)$/i;
const STEP_ICON = { pending: "[ ]", running: "[~]", done: "[x]", failed: "[!]" };

async function investigate(target) {
  S.busy = true; $("#send").disabled = true;
  const t0 = Date.now();
  const m = addMsg("bot", 'ANALYST <span class="dim">(investigation)</span>', '<div class="inv-head"><span class="thinking">RESOLVING TARGET</span></div><ol class="inv-steps"></ol><div class="inv-report"></div>');
  const head = m.querySelector(".inv-head"), list = m.querySelector(".inv-steps"), out = m.querySelector(".inv-report");
  const steps = new Map();
  let text = "";
  const drawStep = (s) => {
    let li = list.querySelector(`[data-n="${s.n}"]`);
    if (!li) { li = document.createElement("li"); li.dataset.n = s.n; list.appendChild(li); }
    li.className = `st-${s.state}`;
    li.innerHTML = `<span class="ic">${STEP_ICON[s.state] || "[ ]"}</span> <b>${esc(s.tool)}</b>${s.followup ? ' <span class="dim">(AI follow-up)</span>' : ""} <span class="dim">${esc(s.why || "")}</span>` +
      (s.summary ? `<div class="sum">&rarr; ${esc(s.summary)}</div>` : "");
  };
  try {
    const r = await fetch("/api/investigate", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ target, screen: screen(), model: $("#model-pick").value || undefined }), signal: AbortSignal.timeout(150_000) })
      .catch((e) => { throw new Error(e?.name === "TimeoutError" ? "The investigation took too long. Try again, or investigate a single facility." : "Could not reach the analyst. Check your connection."); });
    let j;
    if (!r.ok || !/ndjson/.test(r.headers.get("content-type") || "")) { j = await r.json().catch(() => ({})); throw aiError(j, `HTTP ${r.status}`); }
    j = await readStream(r, (ev) => {
      if (ev.type === "target") head.innerHTML = `<b>INVESTIGATING: ${esc(ev.name)}</b>${ev.id ? ` <span class="dim">(${esc(ev.id)})</span>` : ""} <span class="thinking">PLANNING</span>` +
        (ev.others?.length ? `<div class="dim small">Also matched: ${ev.others.map((o) => `<button type="button" class="linkish" data-cmd="investigate ${esc(o.id)}">${esc(o.name)}</button>`).join(", ")}</div>` : "");
      else if (ev.type === "plan") {
        for (const s of ev.steps || []) { const x = { ...s, state: "pending", followup: !!ev.followup }; steps.set(s.n, x); drawStep(x); }
        const w = head.querySelector(".thinking"); if (w) w.textContent = ev.followup ? "RUNNING FOLLOW-UPS" : `RUNNING ${steps.size} STEPS${ev.planned === false ? " (standard plan)" : ""}`;
      } else if (ev.type === "step") { const x = steps.get(ev.n); if (x) { Object.assign(x, { state: ev.state, summary: ev.summary || x.summary }); drawStep(x); } }
      else if (ev.type === "status") { const w = head.querySelector(".thinking"); if (w) w.textContent = String(ev.text || "").toUpperCase(); }
      else if (ev.type === "delta") { text += ev.text; out.innerHTML = renderMarkdown(text, { sources: [] }); scroll(); }
      else if (ev.type === "reset") { text = ""; out.innerHTML = ""; }
      scroll();
    });
    const w = head.querySelector(".thinking"); if (w) w.remove();
    if (j.model) $("#model").textContent = "MODEL: " + j.model.split("/").pop().toUpperCase();
    m.querySelector(".who").innerHTML = `ANALYST <span class="dim">(investigation, ${((Date.now() - t0) / 1000).toFixed(1)}s${j.cached ? ", cached" : ""}${j.steps?.length ? `, ${j.steps.length} lookups` : ""}${tokensLeft(j)})</span>`;
    for (const s of j.steps || []) { steps.set(s.n, { ...s, state: s.ok ? "done" : "failed" }); drawStep(steps.get(s.n)); }
    if (j.kind === "none") { list.remove(); head.innerHTML = ""; }
    const facts = (j.facts || []).map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join("");
    out.innerHTML = (facts ? `<div class="inv-facts">${facts}</div>` : "") + renderMarkdown(j.report || "", { sources: j.sources || [] });
    if (j.target) {
      const key = saveInvestigation(j);
      if (key) out.insertAdjacentHTML("beforeend", `<div class="att"><a class="filecard" href="/print.html?inv=${encodeURIComponent(key)}" target="_blank" rel="noopener">Investigation report (PDF): ${esc(j.target.name)}</a></div>`);
    }
    out.appendChild(attachments(j.actions, j.sources, [...(j.notice ? [j.notice] : []), ...(j.warnings || [])]));
    runActions(j.actions);
    if (j.target) S.history.push({ role: "user", content: `investigate ${target}` }, { role: "assistant", content: (j.report || "").slice(0, 1200) });
    if ((S.models || []).some((o) => o.id === j.option && o.daily_limit)) loadModels();
    scroll();
  } catch (e) {
    const w = head.querySelector(".thinking"); if (w) w.remove();
    out.innerHTML = errHtml(e);
  } finally {
    S.busy = false; $("#send").disabled = false; $("#prompt").focus();
  }
}

async function send(text) {
  text = text.trim();
  if (!text || S.busy) return;
  S.cmds.push(text); S.ci = S.cmds.length;
  addMsg("user", "YOU", esc(text));
  const low = text.toLowerCase();
  if (low === "clear") { log().innerHTML = ""; return; }
  if (low === "help") {
    addMsg("bot", "ANALYST", renderMarkdown("Ask anything about the facilities or the 10-K, or just tell me where to go. Instant commands (no AI wait):\n- `open <facility name or ID>` or `reps for <facility>` or `comment periods for <facility>`\n- `flyer for <facility>`, `data breakdown for this`, `aerial view of <facility>`\n- `show only Texas`, `filter by <company>`, `exact matches in Louisiana`, `clear filters`\n- `revenue vs fines`, `methodology`, `export csv`\n\nAI investigation (the analyst plans its own lookups, runs them live, and writes a cited report you can save as a PDF):\n- `investigate <facility or company>`, for example `investigate Exxon Baytown refinery`, `investigate Dow`, or `investigate this`\n\nQuestions go to the AI analyst, which can also do all of the above:\n- Which Texas facilities have the most penalties?\n- What does the 10-K say about wastewater?\n- Who represents the plant with the most penalties, and can I comment on anything?\n\nCommands: `help`, `clear`.\n\nNew here? Press **Help** in the menu bar for a 2-minute guide to the whole site."));
    return;
  }
  const inv = INVESTIGATE_RE.exec(text);
  if (inv) { await investigate(inv[1].trim() || "this"); return; }
  if (S.facs.length) {
    const hit = routeIntent(text, { facs: S.facs, byId: S.byId, meta: S.meta, sel: S.sel });
    if (hit) {
      const m = addMsg("bot", 'ANALYST <span class="dim">(instant)</span>', renderMarkdown(hit.reply));
      if (hit.choices?.length) m.querySelector(".t").insertAdjacentHTML("beforeend", '<div class="suggest">' + hit.choices.map((c) => `<button type="button" data-cmd="${esc(c.command)}">${esc(c.label)}</button>`).join("") + "</div>");
      m.querySelector(".t").appendChild(attachments(hit.actions.filter((a) => a.type === "pdf"), [], []));
      runActions(hit.actions, { userGesture: true });
      scroll();
      return;
    }
  }
  S.busy = true; $("#send").disabled = true;
  const t0 = Date.now();
  const wait = addMsg("bot", "ANALYST", '<span class="thinking">PROCESSING</span>');
  let live = null, liveText = "";
  try {
    const r = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: text, history: S.history.slice(-6), screen: screen(), stream: true, model: $("#model-pick").value || undefined }), signal: AbortSignal.timeout(90_000) })
      .catch((e) => { throw new Error(e?.name === "TimeoutError" ? "The analyst took too long to answer. Try again or ask a narrower question." : "Could not reach the analyst. Check your connection."); });
    let j;
    if (!r.ok || !/ndjson/.test(r.headers.get("content-type") || "")) {
      j = await r.json().catch(() => ({}));
      if (!r.ok) throw aiError(j, `HTTP ${r.status}`);
    } else {
      j = await readStream(r, (ev) => {
        if (ev.type === "status") { const w = wait.querySelector(".thinking"); if (w) w.textContent = `PROCESSING: ${String(ev.text || "").toUpperCase()}`; }
        else if (ev.type === "delta") {
          if (!live) { wait.querySelector(".t").innerHTML = ""; live = wait.querySelector(".t"); }
          liveText += ev.text; live.innerHTML = renderMarkdown(liveText, { sources: [] }); scroll();
        } else if (ev.type === "reset") { liveText = ""; if (live) live.innerHTML = '<span class="thinking">PROCESSING</span>'; live = null; }
      });
    }
    wait.remove();
    if (j.model) $("#model").textContent = "MODEL: " + j.model.split("/").pop().toUpperCase();
    const m = addMsg("bot", `ANALYST <span class="dim">(${((Date.now() - t0) / 1000).toFixed(1)}s${j.cached ? ", cached" : ""}${j.tools?.length ? ", tools: " + esc([...new Set(j.tools)].join(", ")) : ""}${tokensLeft(j)})</span>`, "");
    const body = m.querySelector(".t");
    body.innerHTML = renderMarkdown(j.answer || "", { sources: j.sources || [] });
    body.appendChild(attachments(j.actions, j.sources, [...(j.notice ? [j.notice] : []), ...(j.warnings || [])]));
    runActions(j.actions);
    if ((S.models || []).some((o) => o.id === j.option && o.daily_limit)) loadModels(); // refresh "left today" counts
    S.history.push({ role: "user", content: text }, { role: "assistant", content: (j.answer || "").slice(0, 1200) });
    scroll();
  } catch (e) {
    wait.remove();
    addMsg("bot", "ANALYST", errHtml(e));
  } finally {
    S.busy = false; $("#send").disabled = false; $("#prompt").focus();
  }
}

/* ---------- model picker ---------- */
const MODEL_KEY = "petrochem.model";
const savedModel = () => { try { return localStorage.getItem(MODEL_KEY) || ""; } catch { return ""; } };
function showModelName(o) { const m = o && o.models && o.models[0]; if (m) $("#model").textContent = "MODEL: " + m.split("/").pop().toUpperCase(); }
function loadModels() {
  fetch("/api/models").then((r) => r.json()).then(({ options }) => {
    if (!Array.isArray(options) || !options.length) return;
    S.models = options;
    const pick = $("#model-pick");
    pick.innerHTML = options.map((o) => `<option value="${esc(o.id)}" title="${esc(o.note)}">${esc(o.label)}${o.remaining != null ? ` (${o.remaining} left today)` : ""}</option>`).join("");
    if (options.some((o) => o.id === savedModel())) pick.value = savedModel();
    pick.classList.toggle("hidden", options.length < 2);
    if ($("#model").textContent === "MODEL: --") showModelName(options.find((o) => o.id === pick.value));
  }).catch(() => {});
}

/* ---------- csv ---------- */
function csvOfVisible() {
  const cols = [["RegistryID", "id"], ["Name", "name"], ["Company", "company"], ["City", "city"], ["State", "state"], ["LinkTier", "tier"], ["MatchedEntity", "entity"], ["NeedsReview", "review"], ["AIMatchScore", "ai_score"], ["AIMatchReason", "ai_reason"], ["Status", "status"], ["PenaltiesUSD", "pen"], ["FormalActions", "actions"], ["Inspections", "insp"], ["EchoUrl", "echo_url"]];
  const cell = (v) => { let s = v == null ? "" : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const text = [cols.map((c) => c[0]).join(","), ...visible().map((f) => ({ ...f, ai_score: f.ai?.score, ai_reason: f.ai?.reason })).map((f) => cols.map(([, k]) => cell(f[k])).join(","))].join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" })); a.download = "facilities-filtered.csv"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ---------- revenue vs fines ---------- */
async function openFin() {
  $("#fin").showModal();
  if (S.fin === null) S.fin = await fetch("/data/financials.json").then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  $("#fin-body").innerHTML = finHtml(S.fin, S.facs, S.meta);
}

/* ---------- wiring ---------- */
async function boot() {
  try {
    const [facs, meta] = await Promise.all([fetch("/data/facilities.json").then((r) => r.json()), fetch("/data/meta.json").then((r) => r.json())]);
    S.facs = facs; S.meta = meta; S.byId = new Map(facs.map((f) => [f.id, f]));
  } catch {
    addMsg("bot", "SYSTEM", '<span class="err">ERR: could not load the data files.</span>'); return;
  }
  $("#asof").textContent = `Exhibit 21 as of ${S.meta.ex21_as_of || "n/a"} · data built ${S.meta.generated_at.slice(0, 10)}`;
  const cos = S.meta.companies || [];
  if (cos.length > 1) {
    $("#company").innerHTML += cos.map((c) => `<option value="${esc(c.key)}">${esc(c.name)} (${c.facilities})</option>`).join("");
    $("#company").classList.remove("hidden");
  }
  $("#state").innerHTML += [...new Set(S.facs.map((f) => f.state).filter(Boolean))].sort().map((s) => `<option>${esc(s)}</option>`).join("");
  drawTiers(); refresh(); initMap();
  loadModels();

  $("#model-pick").addEventListener("change", (e) => { try { localStorage.setItem(MODEL_KEY, e.target.value); } catch { /* private mode */ }
    const o = (S.models || []).find((x) => x.id === e.target.value); showModelName(o);
    if (o) addMsg("bot", "SYSTEM", renderMarkdown(`Model: **${o.label}**. ${o.note}${o.daily_limit ? ` Limit: ${o.daily_limit} questions a day per visitor.` : ""}`)); });
  $("#tiers").addEventListener("change", (e) => { if ("aiHide" in e.target.dataset) { S.aiHide = e.target.checked; refresh(); return; } const t = e.target.dataset.tier; if (!t) return; e.target.checked ? S.tiers.add(t) : S.tiers.delete(t); refresh(); });
  $("#state").addEventListener("change", (e) => { S.state = e.target.value; refresh(); });
  $("#company").addEventListener("change", (e) => { S.company = e.target.value; refresh(); });
  $("#q").addEventListener("input", (e) => { S.q = e.target.value; refresh(); });
  $("#list").addEventListener("click", (e) => { const li = e.target.closest("li[data-id]"); if (li) select(li.dataset.id); });
  $("#btn-csv").addEventListener("click", csvOfVisible);
  $("#btn-clear-hi").addEventListener("click", () => { S.hi = []; $("#btn-clear-hi").classList.add("hidden"); setHiFilter([]); refresh(); });
  $("#btn-method").addEventListener("click", () => $("#method").showModal());
  $("#method-close").addEventListener("click", () => $("#method").close());
  $("#btn-fin").addEventListener("click", openFin);
  $("#fin-close").addEventListener("click", () => $("#fin").close());
  $("#dossier").addEventListener("click", (e) => {
    const ask = e.target.closest("[data-ask]"), ae = e.target.closest("[data-aerial]"), tb = e.target.closest("[data-tab]");
    if (tb) showTab(tb.dataset.tab);
    if (ask) { const f = S.byId.get(ask.dataset.ask); send(`Give me a dossier on ${f.name} (RegistryID ${f.id}) and what we know about the link confidence.`); }
    if (ae) showAerial(S.byId.get(ae.dataset.aerial));
    const iv = e.target.closest("[data-investigate]");
    if (iv) send(`investigate ${iv.dataset.investigate}`);
  });
  log().addEventListener("click", (e) => {
    const b = e.target.closest(".maplink");
    if (b) applyHighlight(b.dataset.ids.split(","), b.dataset.label);
    const s = e.target.closest(".suggest button, button.linkish[data-cmd]");
    if (s) send(s.dataset.cmd || s.textContent);
  });
  $("#form").addEventListener("submit", (e) => { e.preventDefault(); const v = $("#prompt").value; $("#prompt").value = ""; send(v); });
  $("#prompt").addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp" && S.cmds.length) { S.ci = Math.max(0, S.ci - 1); e.target.value = S.cmds[S.ci] || ""; e.preventDefault(); }
    if (e.key === "ArrowDown" && S.cmds.length) { S.ci = Math.min(S.cmds.length, S.ci + 1); e.target.value = S.cmds[S.ci] || ""; e.preventDefault(); }
  });

  const c = S.meta.counts;
  const m = addMsg("bot", "SYSTEM", renderMarkdown(`**JACKSONOS V2.1 - PETROCHEM ANALYST**\nTracking ${c.facilities} EPA facilities linked to ${(S.meta.companies || []).length > 1 ? `${S.meta.companies.length} corporate families (${S.meta.companies.map((x) => x.name).join(", ")})` : `the ${S.meta.company} family`} through SEC filings and EPA parent-company reports (${c.mapped} on the map). Penalties are agency-reported and links are name matches, so confidence is shown everywhere. Type a question or pick one:`));
  const demo = S.facs.some((f) => /BAYTOWN REFINERY/.test(f.name) && coKeys(f).includes("exxonmobil")) ? "Investigate Exxon's Baytown refinery"
    : `Investigate ${(S.meta.companies || [])[0]?.name || S.meta.company}`;
  m.querySelector(".t").insertAdjacentHTML("beforeend", '<div class="suggest">' + [
    demo,
    "Which facilities have the highest penalties, broken down by link tier?",
    "Show Michigan facilities on the map",
    "Who represents the facility with the most penalties?",
    "What does the 10-K say about environmental proceedings?",
    `Which token_only matches look unrelated to ${(S.meta.companies || [])[0]?.name || S.meta.company}?`,
    `How do ${(S.meta.companies || [])[0]?.name || S.meta.company}'s fines compare to its revenue?`,
    "Export the exact-match facilities as CSV"].map((q) => `<button type="button">${esc(q)}</button>`).join("") + "</div>");
}
boot();
