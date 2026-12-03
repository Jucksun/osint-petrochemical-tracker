// End-to-end smoke test: real index.html + app.js in jsdom, real data, real Worker, fake AI and map.
// Skipped automatically if jsdom is not installed (npm i --no-save jsdom).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

let JSDOM = null;
try { ({ JSDOM } = await import("jsdom")); } catch { /* optional */ }
const skip = !JSDOM && "jsdom not installed";

const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const { default: worker } = await import("../src/worker.js");
const { resetCache } = await import("../src/data.js");

const ASSETS = { async fetch(req) {
  try { return new Response(await readFile(path.join(PUB, new URL(req.url).pathname))); } catch { return new Response("", { status: 404 }); }
} };
const tool = (name, args) => `<tool>${JSON.stringify({ name, args })}</tool>`;

async function makePage(replies) {
  resetCache();
  const calls = { filter: [], fly: 0, bounds: 0, data: 0 };
  const sent = [];
  const ai = { run: async () => { const r = replies.shift(); if (r instanceof Error) throw r; return { response: r }; } };
  const env = { ASSETS, AI: ai, CHAT_MODELS: "@cf/test/model-a" };
  const html = (await readFile(path.join(PUB, "index.html"), "utf8")).replace(/<script[\s\S]*?<\/script>/g, "");
  const dom = new JSDOM(html, { url: "https://petrochemicals.jacksonsobservatory.com/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  w.matchMedia = () => ({ matches: true });
  w.HTMLElement.prototype.scrollTo = () => {};
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  class Fake { constructor() { this.h = {}; } on(ev, a, b) { if (ev === "load") setTimeout(a, 0); } addControl() {} addSource() {} addLayer() {}
    getSource() { return { setData: () => calls.data++ }; } setFilter(id, f) { calls.filter.push(f); } flyTo() { calls.fly++; } fitBounds() { calls.bounds++; }
    getCanvas() { return { style: {} }; } }
  w.maplibregl = { Map: Fake, NavigationControl: class {}, Popup: class { setLngLat() { return this; } setText() { return this; } addTo() { return this; } remove() {} },
    LngLatBounds: class { extend() {} } };
  w.fetch = async (url, opts) => {
    const u = new URL(url, "https://petrochemicals.jacksonsobservatory.com/");
    if (u.pathname === "/api/chat") sent.push(opts.body);
    if (u.pathname.startsWith("/api/")) return worker.fetch(new Request(u, { ...opts, headers: { ...(opts?.headers || {}), "cf-connecting-ip": "p" + Math.random() } }), env);
    return new Response(await readFile(path.join(PUB, u.pathname)));
  };
  const render = (await readFile(path.join(PUB, "render.js"), "utf8")).replace(/^export /gm, "");
  const ratio = (await readFile(path.join(PUB, "ratio.js"), "utf8")).replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const civicView = (await readFile(path.join(PUB, "civic-view.js"), "utf8")).replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const intents = (await readFile(path.join(PUB, "intents.js"), "utf8")).replace(/^export /gm, "");
  const investigation = (await readFile(path.join(PUB, "investigation.js"), "utf8")).replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const app = (await readFile(path.join(PUB, "app.js"), "utf8")).replace(/^import .*$/gm, "");
  if (!w.TextDecoder) w.TextDecoder = TextDecoder;
  w.open = (u) => { calls.opened = (calls.opened || []).concat(u); };
  w.eval(render + "\n" + ratio + "\n" + civicView + "\n" + intents + "\n" + investigation + "\n" + app);
  const until = async (fn, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error("timeout waiting for UI"); };
  const ask = (text) => { w.document.querySelector("#prompt").value = text; w.document.querySelector("#form").dispatchEvent(new w.Event("submit", { cancelable: true, bubbles: true })); };
  await until(() => w.document.querySelector(".suggest button"));
  return { w, d: w.document, calls, until, ask, sent };
}

test("page boots: filters, list, tiers, suggestions", { skip }, async () => {
  const { d } = await makePage([]);
  // Counts come from the data so a data refresh does not break the test.
  const meta = JSON.parse(await readFile(path.join(PUB, "data/meta.json"), "utf8"));
  const notToken = Object.entries(meta.tiers).filter(([k]) => k !== "token_only").reduce((n, [, v]) => n + v.facilities, 0);
  assert.match(d.querySelector("#count").textContent, new RegExp(`^${notToken} shown`));
  assert.equal(d.querySelectorAll("#tiers input[data-tier]").length, meta.tiers.ghgrp_parent ? 4 : 3);
  assert.equal(d.querySelectorAll("#tiers input[data-ai-hide]").length, meta.ai_match ? 1 : 0);
  assert.ok(d.querySelectorAll("#list li").length > 50);
  assert.ok(d.querySelector("#state").options.length > 5);
  assert.match(d.querySelector("#asof").textContent, /Exhibit 21 as of/);
});

test("model picker lists the options with what is left today and sends the choice", { skip }, async () => {
  const { d, w, until, ask, sent } = await makePage(["The records do not say."]);
  await until(() => d.querySelectorAll("#model-pick option").length === 2);
  assert.equal(d.querySelector("#model-pick").classList.contains("hidden"), false);
  assert.match(d.querySelector("#model-pick").textContent, /Thorough \(15 left today\)/);
  const pick = d.querySelector("#model-pick"); pick.value = "thorough"; pick.dispatchEvent(new w.Event("change"));
  await until(() => /Model: Thorough/.test(d.querySelector("#log").textContent));
  ask("Which plants are worst?");
  await until(() => sent.length);
  assert.equal(JSON.parse(sent[0]).model, "thorough");
});

test("tier toggle, state filter and search update the list; selecting shows the dossier", { skip }, async () => {
  const { d, w } = await makePage([]);
  const tok = d.querySelector('input[data-tier="token_only"]');
  tok.checked = true; tok.dispatchEvent(new w.Event("change", { bubbles: true }));
  const total = JSON.parse(await readFile(path.join(PUB, "data/meta.json"), "utf8")).counts.facilities;
  assert.match(d.querySelector("#count").textContent, new RegExp(`^${total} shown`));
  const st = d.querySelector("#state"); st.value = "MI"; st.dispatchEvent(new w.Event("change"));
  assert.match(d.querySelector("#count").textContent, /^\d+ shown/);
  d.querySelector("#list li").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  assert.ok(d.querySelector("#dossier h3")); assert.match(d.querySelector("#dossier").textContent, /Registry ID/);
});

test("AI answer renders with citations, map action highlights the map, file + link + image attach", { skip }, async () => {
  const { d, calls, until, ask } = await makePage([
    [tool("find_facilities", { state: "MI" }), tool("show_on_map", { state: "MI" }), tool("export_csv", { state: "MI" })].join("\n"),
    "Michigan facilities are highlighted on the map. **Done.**"]);
  ask("Which Michigan facilities have penalties? Map them and give me a CSV");
  await until(() => d.querySelector(".maplink"));
  await until(() => /Done\./.test(d.querySelector("#log").textContent));
  assert.ok(d.querySelector(".filecard").getAttribute("href").startsWith("/api/export.csv?state=MI"));
  assert.ok(calls.filter.some((f) => Array.isArray(f) && f[2] && f[2][0] !== "__none__"), "map highlight filter applied");
  assert.ok(calls.bounds + calls.fly > 0, "map moved");
  assert.ok(!d.querySelector("#btn-clear-hi").classList.contains("hidden"));
  assert.match(d.querySelector("#model").textContent, /MODEL-A/);
  assert.equal(d.querySelector("#send").disabled, false);
});

test("malicious model output cannot inject script, tracking images or javascript: links", { skip }, async () => {
  const evil = 'Click [here](javascript:alert(1)) <script>window.pwned=1</script> ![t](https://evil.example/p.gif) <img src=x onerror="window.pwned=2">';
  const { d, w, until, ask } = await makePage([tool("find_facilities", { state: "TX" }), evil]);
  ask("anything");
  await until(() => /Click/.test(d.querySelector("#log").textContent));
  await new Promise((r) => setTimeout(r, 50));
  const log = d.querySelector("#log");
  assert.equal(w.pwned, undefined); assert.equal(log.querySelectorAll("script").length, 0);
  assert.ok(![...log.querySelectorAll("img")].some((i) => /evil|^x$/.test(i.getAttribute("src") || "")));
  assert.ok(![...log.querySelectorAll("a")].some((a) => /^javascript:/i.test(a.getAttribute("href") || "")));
});

test("AI outage shows a readable error and re-enables input", { skip }, async () => {
  const { d, until, ask } = await makePage([new Error("boom")]);
  ask("hello");
  await until(() => d.querySelector(".err"));
  assert.match(d.querySelector("#log").textContent, /ERR: .*unavailable/);
  assert.equal(d.querySelector("#send").disabled, false);
});

test("help and clear commands work without calling the AI", { skip }, async () => {
  const { d, until, ask } = await makePage([]);
  ask("help"); await until(() => /Commands:/.test(d.querySelector("#log").textContent));
  ask("clear"); await until(() => d.querySelector("#log").children.length === 0);
});

test("revenue vs fines dialog opens and explains missing data", { skip }, async () => {
  const { d, w, until } = await makePage([]);
  d.querySelector("#btn-fin").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  assert.equal(d.querySelector("#fin").open, true);
  await until(() => !/Loading/.test(d.querySelector("#fin-body").textContent));
  assert.match(d.querySelector("#fin-body").textContent, /not been collected|FY\d{4}-FY\d{4}/);
});

test("Representatives and Take action tabs load civic data once and show it", { skip }, async () => {
  const real = globalThis.fetch;
  let upstream = 0;
  globalThis.fetch = async (url) => {
    upstream++;
    const u = new URL(url), ok = (o) => new Response(JSON.stringify(o));
    if (u.hostname === "geocoding.geo.census.gov") return ok({ result: { addressMatches: [{ geographies: { "120th Congressional Districts": [{ BASENAME: "5" }], Counties: [{ NAME: "Midland County" }] } }] } });
    if (u.hostname === "unitedstates.github.io") return ok([{ name: { official_full: "Sen A" }, terms: [{ type: "sen", state: "MI", party: "Democrat", url: "https://a.senate.gov" }] },
      { name: { official_full: "Rep Five" }, terms: [{ type: "rep", state: "MI", district: 5, party: "Republican", phone: "202-225-0005" }] }]);
    if (u.hostname === "www.federalregister.gov") return ok({ results: [{ title: "Proposed consent decree", comments_close_on: "2099-01-01", html_url: "https://www.federalregister.gov/d/x", docket_ids: ["EPA-HQ-1"] }] });
    return new Response("", { status: 404 });
  };
  try {
    const { d, w, until } = await makePage([]);
    const st = d.querySelector("#state"); st.value = "MI"; st.dispatchEvent(new w.Event("change"));
    d.querySelector("#list li").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    assert.equal(d.querySelectorAll("#dossier [data-tab]").length, 3);
    d.querySelector('#dossier [data-tab="reps"]').dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    assert.equal(d.querySelector('#dossier [data-pane="overview"]').hidden, true);
    await until(() => /Rep Five/.test(d.querySelector('#dossier [data-pane="reps"]').textContent));
    assert.match(d.querySelector('#dossier [data-pane="reps"]').textContent, /US Senate[\s\S]*Sen A[\s\S]*US House/);
    const before = upstream;
    d.querySelector('#dossier [data-tab="action"]').dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    await until(() => /Proposed consent decree/.test(d.querySelector('#dossier [data-pane="action"]').textContent));
    assert.equal(upstream, before, "second tab reuses the first lookup");
    assert.match(d.querySelector('#dossier [data-pane="action"]').textContent, /OPENSTATES_API_KEY/);
  } finally { globalThis.fetch = real; }
});

test("instant navigation: filters, opens a facility on a tab and makes a flyer with no AI call", { skip }, async () => {
  const { d, calls, until, ask } = await makePage([new Error("the AI must not be called")]);
  ask("show only Michigan");
  await until(() => /Filtered to state MI/.test(d.querySelector("#log").textContent));
  assert.equal(d.querySelector("#state").value, "MI");
  assert.ok([...d.querySelectorAll("#list li[data-id]")].length > 0);
  const name = d.querySelector("#list li[data-id] .n").textContent;
  const id = d.querySelector("#list li[data-id]").dataset.id;
  ask(`reps for ${id}`);
  await until(() => d.querySelector("#dossier h3"));
  assert.equal(d.querySelector("#dossier h3").textContent, name);
  assert.equal(d.querySelector('#dossier [data-pane="reps"]').hidden, false);
  ask("make a flyer for this");
  await until(() => (calls.opened || []).length);
  assert.match(calls.opened[0], new RegExp(`/print\\.html\\?id=${id}&style=flyer`));
  assert.ok(d.querySelector(".filecard[href*='print.html']"));
  ask("clear filters");
  await until(() => d.querySelector("#state").value === "");
  assert.doesNotMatch(d.querySelector("#log").textContent, /ERR/);
});

test("ambiguous facility names offer choices that open the right one", { skip }, async () => {
  const { d, w, until, ask } = await makePage([]);
  ask("open freeport");
  await until(() => d.querySelectorAll(".suggest button[data-cmd]").length);
  const b = d.querySelectorAll(".suggest button[data-cmd]")[0];
  const id = b.dataset.cmd.match(/\d+/)[0];
  b.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  await until(() => d.querySelector("#dossier h3"));
  assert.match(d.querySelector("#dossier").textContent, new RegExp(id));
});

test("AI navigation tools switch tabs and filters, streaming the answer", { skip }, async () => {
  const f = JSON.parse(await readFile(path.join(PUB, "data/facilities.json"), "utf8")).find((x) => x.state === "TX");
  const { d: d2, until: u2, ask: ask2 } = await makePage([
    [tool("open_facility", { id: f.id, tab: "action" }), tool("set_filters", { state: "TX" })].join("\n")]);
  ask2("Which comment periods can I use for the facility I care about in Texas, the big one");
  await u2(() => d2.querySelector("#dossier h3"));
  assert.equal(d2.querySelector('#dossier [data-pane="action"]').hidden, false);
  assert.equal(d2.querySelector("#state").value, "TX");
  await u2(() => /Opened the dossier/.test(d2.querySelector("#log").textContent));
});

test("AI match check: dossier shows the score and the toggle hides rejected links", { skip }, async () => {
  const facs = JSON.parse(await readFile(path.join(PUB, "data/facilities.json"), "utf8"));
  const meta = JSON.parse(await readFile(path.join(PUB, "data/meta.json"), "utf8"));
  if (!meta.ai_match) return; // data exported before the first AI run
  const { d, w } = await makePage([]);
  const box = d.querySelector("#tiers input[data-ai-hide]");
  const before = parseInt(d.querySelector("#count").textContent, 10);
  box.checked = true;
  box.dispatchEvent(new w.Event("change", { bubbles: true }));
  const after = parseInt(d.querySelector("#count").textContent, 10);
  const shown = facs.filter((f) => f.tier !== "token_only");
  assert.equal(before - after, shown.filter((f) => f.ai && f.ai.score < 0.4).length);
  d.querySelector("#list li").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  const sel = facs.find((x) => x.id === d.querySelector("#list li").dataset.id);
  if (sel.ai) assert.match(d.querySelector("#dossier .ai").textContent, new RegExp(`AI match check[^:]*: ${Math.round(sel.ai.score * 100)}%`));
});

test("investigate: the plan and steps show live, then the report, facts and a PDF link", { skip }, async () => {
  const { d, until, ask } = await makePage([
    JSON.stringify([{ tool: "facility_detail", args: { id: "BAYTOWN REFINERY" }, why: "get the record" }]),
    "DONE",
    "## Summary\nAgency-reported penalties are on record [1].",
  ]);
  // Civic lookups would go to public APIs: answer them locally.
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ results: [] }));
  try {
  ask("investigate Exxon Baytown refinery");
  const pdf = await until(() => d.querySelector('.inv-report a.filecard[href^="/print.html?inv="]'), 8000);
  const steps = [...d.querySelectorAll(".inv-steps li")];
  assert.ok(steps.length >= 4, "the plan is shown as a checklist");
  assert.ok(steps.some((li) => li.className === "st-done" && /facility_detail/.test(li.textContent)));
  assert.match(d.querySelector(".inv-report").textContent, /Agency-reported penalties/);
  assert.match(d.querySelector(".inv-facts").textContent, /Link tier/);
  assert.ok(d.querySelector(".inv-report a.cite"), "citations link to sources");
  assert.match(d.querySelector("#dossier h3").textContent, /BAYTOWN/);
  const key = new URL(pdf.href).searchParams.get("inv");
  assert.ok(JSON.parse(d.defaultView.localStorage.getItem("petrochem.inv." + key)).report);
  } finally { globalThis.fetch = real; }
});
