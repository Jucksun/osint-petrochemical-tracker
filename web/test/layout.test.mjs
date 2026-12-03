// Window layout + Settings (public/layout.js): minimise buttons, presets, saved layouts, text size.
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

async function load(stored = {}) {
  const html = (await readFile(path.join(PUB, "index.html"), "utf8")).replace(/<script[\s\S]*?<\/script>/g, "");
  const dom = new JSDOM(html, { url: "https://petrochemicals.jacksonsobservatory.com/", runScripts: "outside-only" });
  const w = dom.window;
  for (const [k, v] of Object.entries(stored)) w.localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v));
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  w.eval(await readFile(path.join(PUB, "layout.js"), "utf8"));
  const d = w.document;
  const change = (el) => el.dispatchEvent(new w.Event("change", { bubbles: true }));
  const saved = () => JSON.parse(w.localStorage.getItem("petrochem.layout") || "null");
  return { w, d, change, saved };
}

test("index.html loads the layout script", async () => {
  const html = await readFile(path.join(PUB, "index.html"), "utf8");
  assert.match(html, /<script src="\/layout\.js" defer><\/script>/);
  assert.match(html, /href="\/layout\.css"/);
});

test("every window gets a minimise button that collapses it and is remembered", { skip }, async () => {
  const { d, saved } = await load();
  assert.equal(d.querySelectorAll(".win .title .wbtn").length, 4);
  const map = d.querySelector('[data-win="map"]');
  map.querySelector(".wbtn").click();
  assert.ok(map.classList.contains("collapsed"));
  assert.equal(map.querySelector(".wbtn").getAttribute("aria-expanded"), "false");
  assert.match(d.querySelector(".desktop").style.gridTemplateRows, /^auto /);
  assert.deepEqual(saved().collapsed, ["map"]);
  map.querySelector(".wbtn").click();
  assert.equal(map.classList.contains("collapsed"), false);
});

test("double-clicking a title bar toggles the window, but not when clicking its buttons", { skip }, async () => {
  const { d, w } = await load();
  const f = d.querySelector('[data-win="filters"]');
  f.querySelector(".title span").dispatchEvent(new w.MouseEvent("dblclick", { bubbles: true }));
  assert.ok(f.classList.contains("collapsed"));
  f.querySelector("#btn-csv").dispatchEvent(new w.MouseEvent("dblclick", { bubbles: true }));
  assert.ok(f.classList.contains("collapsed"), "Export CSV double-click is ignored");
  // one lower window minimised: the other fills the lower area
  assert.match(d.querySelector(".lower").style.gridTemplateColumns, /^minmax\(0(px)?, ?1fr\)$/);
});

test("a minimised terminal becomes a bar along the bottom", { skip }, async () => {
  const { d } = await load();
  d.querySelector('[data-win="term"] .wbtn').click();
  const desk = d.querySelector(".desktop").style;
  assert.equal(desk.gridTemplateAreas, '"map" "lower" "term"');
});

test("Settings: presets, window ticks, text size and legend apply and persist", { skip }, async () => {
  const { d, change, saved } = await load();
  const btn = d.querySelector(".menubar #btn-settings");
  assert.ok(btn);
  assert.ok(btn.nextElementSibling.classList.contains("grow"));
  btn.click();
  assert.ok(d.querySelector("#settings").open);
  const left = d.querySelector('input[name="st-preset"][value="left"]'); left.checked = true; change(left);
  assert.equal(d.querySelector(".desktop").style.gridTemplateAreas, '"term map" "term lower"');
  const pres = d.querySelector('input[name="st-preset"][value="present"]'); pres.checked = true; change(pres);
  assert.deepEqual(saved().collapsed, ["term", "filters"]);
  assert.equal(d.querySelector('#settings [data-win="term"]').checked, false, "window ticks follow the preset");
  const dos = d.querySelector('#settings [data-win="dossier"]'); dos.checked = false; change(dos);
  assert.ok(d.querySelector('.desktop [data-win="dossier"]').classList.contains("collapsed"));
  const xl = d.querySelector('input[name="st-text"][value="xl"]'); xl.checked = true; change(xl);
  assert.ok(d.body.classList.contains("txt-xl"));
  const leg = d.querySelector('[data-opt="legend"]'); leg.checked = false; change(leg);
  assert.ok(d.body.classList.contains("no-legend"));
  assert.deepEqual(saved(), { preset: "present", collapsed: ["term", "filters", "dossier"], text: "xl", legend: false });
  d.querySelector('[data-st="reset"]').click();
  assert.deepEqual(saved(), { preset: "classic", collapsed: [], text: "normal", legend: true });
  assert.equal(d.body.classList.contains("txt-xl"), false);
});

test("saved settings are restored on the next visit", { skip }, async () => {
  const { d } = await load({ "petrochem.layout": { preset: "analyst", collapsed: ["map"], text: "large", legend: true } });
  assert.ok(d.querySelector('[data-win="map"]').classList.contains("collapsed"));
  assert.ok(d.body.classList.contains("txt-large"));
});

test("custom layouts can be saved, used and deleted", { skip }, async () => {
  const { d, w } = await load();
  d.querySelector('[data-win="filters"] .wbtn').click();
  d.querySelector("#btn-settings").click();
  d.querySelector("#st-name").value = "Research";
  d.querySelector('[data-st="save"]').click();
  assert.deepEqual(JSON.parse(w.localStorage.getItem("petrochem.layouts")), [{ name: "Research", preset: "classic", collapsed: ["filters"] }]);
  d.querySelector('[data-st="expand"]').click();
  assert.equal(d.querySelector('[data-win="filters"]').classList.contains("collapsed"), false);
  d.querySelector('[data-apply="0"]').click();
  assert.ok(d.querySelector('[data-win="filters"]').classList.contains("collapsed"));
  d.querySelector('[data-del="0"]').click();
  assert.deepEqual(JSON.parse(w.localStorage.getItem("petrochem.layouts")), []);
});

test("the welcome-guide option uses the guide's own setting", { skip }, async () => {
  const { d, w, change } = await load({ "petrochem.welcome.hide": "1" });
  d.querySelector("#btn-settings").click();
  const cb = d.querySelector('[data-opt="welcome"]');
  assert.equal(cb.checked, false);
  cb.checked = true; change(cb);
  assert.equal(w.localStorage.getItem("petrochem.welcome.hide"), null);
});

test("bad saved data falls back to the defaults", { skip }, async () => {
  const { w } = await load({ "petrochem.layout": "{not json" });
  assert.deepEqual(JSON.parse(JSON.stringify(w.PetrochemLayout.state())), { preset: "classic", collapsed: [], text: "normal", legend: true });
});
