// Tools menu (public/tools-menu.js): dropdown of every terminal command.
// The DOM tests are skipped automatically if jsdom is not installed (npm i --no-save jsdom).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { routeIntent } from "../public/intents.js";

let JSDOM = null;
try { ({ JSDOM } = await import("jsdom")); } catch { /* optional */ }
const skip = !JSDOM && "jsdom not installed";
const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

async function load({ facility = false } = {}) {
  const html = (await readFile(path.join(PUB, "index.html"), "utf8")).replace(/<script[\s\S]*?<\/script>/g, "");
  const dom = new JSDOM(html, { url: "https://petrochemicals.jacksonsobservatory.com/", runScripts: "outside-only" });
  const w = dom.window, d = w.document;
  if (facility) d.querySelector("#dossier").innerHTML = "<h3>BAYTOWN REFINERY</h3>";
  const submitted = [], opened = [];
  d.querySelector("#form").addEventListener("submit", (e) => { e.preventDefault(); submitted.push(d.querySelector("#prompt").value); });
  w.open = (u) => opened.push(u);
  w.eval(await readFile(path.join(PUB, "tools-menu.js"), "utf8"));
  const item = (label) => [...d.querySelectorAll("#tools-menu .tm-item")].find((b) => b.querySelector(".tm-label").textContent === label);
  return { w, d, submitted, opened, item };
}

// Every "run" command must be one the terminal handles instantly (or a built-in like help/clear),
// so picking it never waits on the AI.
test("every run command is understood by the instant router", async () => {
  const { GROUPS } = await (async () => {
    const src = await readFile(path.join(PUB, "tools-menu.js"), "utf8");
    const ctx = { window: {}, document: { readyState: "complete", querySelector: () => null } };
    new Function("window", "document", src)(ctx.window, ctx.document);
    return ctx.window.PetrochemTools;
  })();
  const facs = JSON.parse(await readFile(path.join(PUB, "data/facilities.json"), "utf8"));
  const meta = JSON.parse(await readFile(path.join(PUB, "data/meta.json"), "utf8"));
  const f = facs.find((x) => x.lat != null);
  const ctx = { facs, byId: new Map(facs.map((x) => [x.id, x])), meta, sel: f.id };
  for (const it of GROUPS.flatMap((g) => g.items).filter((x) => x.run)) {
    if (["help", "clear"].includes(it.run) || it.run.startsWith("investigate")) continue;
    assert.ok(routeIntent(it.run, ctx), `"${it.run}" should be an instant command`);
  }
});

test("adds a Tools button to the menu bar and to the terminal", { skip }, async () => {
  const { d } = await load();
  const bar = d.querySelector(".menubar #btn-tools");
  assert.ok(bar);
  assert.equal(bar.previousElementSibling.tagName, "STRONG", "right after the JACKSONOS title");
  assert.ok(d.querySelector("#form #btn-term-tools"));
  assert.equal(d.querySelector("#btn-term-tools").nextElementSibling.id, "send");
});

test("opens and closes the menu, listing every tool with its command", { skip }, async () => {
  const { d, w } = await load();
  d.querySelector("#btn-tools").click();
  const menu = d.querySelector("#tools-menu");
  assert.equal(menu.classList.contains("hidden"), false);
  assert.equal(d.querySelector("#btn-tools").getAttribute("aria-expanded"), "true");
  const n = w.PetrochemTools.GROUPS.flatMap((g) => g.items).length;
  assert.equal(menu.querySelectorAll(".tm-item").length, n);
  assert.match(menu.textContent, /open one first/);
  menu.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(menu.classList.contains("hidden"), true);
});

test("a run tool sends its command through the terminal", { skip }, async () => {
  const { d, submitted, item } = await load();
  d.querySelector("#btn-tools").click();
  item("Revenue vs fines table").click();
  assert.deepEqual(submitted, ["revenue vs fines"]);
  assert.equal(d.querySelector("#tools-menu").classList.contains("hidden"), true);
});

test("a fill tool puts a template in the terminal and selects the part to replace", { skip }, async () => {
  const { d, submitted, item } = await load();
  d.querySelector("#btn-term-tools").click();
  item("Show only one state...").click();
  const p = d.querySelector("#prompt");
  assert.equal(p.value, "show only <state, e.g. Texas>");
  assert.equal(p.value.slice(p.selectionStart, p.selectionEnd), "<state, e.g. Texas>");
  assert.deepEqual(submitted, []);
});

test("facility tools run on the open dossier, or ask for a name when none is open", { skip }, async () => {
  const none = await load();
  none.d.querySelector("#btn-tools").click();
  none.item("Representatives (who to contact)").click();
  assert.equal(none.d.querySelector("#prompt").value, "reps for <facility name>");
  assert.deepEqual(none.submitted, []);

  const open = await load({ facility: true });
  open.d.querySelector("#btn-tools").click();
  assert.match(open.d.querySelector("#tools-menu").textContent, /BAYTOWN REFINERY/);
  open.item("Representatives (who to contact)").click();
  assert.deepEqual(open.submitted, ["reps for this"]);
});

test("the AI report card opens in a new tab", { skip }, async () => {
  const { d, opened, item } = await load();
  d.querySelector("#btn-tools").click();
  item("AI report card").click();
  assert.deepEqual(opened, ["/eval.html"]);
});
