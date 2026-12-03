// Welcome guide (public/welcome.js): first-visit popup, "Do not show again", Help button.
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

// Loads the real index.html (without app.js) plus welcome.js. `stored` pre-fills localStorage.
async function load(stored = {}) {
  const html = (await readFile(path.join(PUB, "index.html"), "utf8")).replace(/<script[\s\S]*?<\/script>/g, "");
  const dom = new JSDOM(html, { url: "https://petrochemicals.jacksonsobservatory.com/", runScripts: "outside-only" });
  const w = dom.window;
  for (const [k, v] of Object.entries(stored)) w.localStorage.setItem(k, v);
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new w.Event("close")); };
  const submitted = [];
  w.document.querySelector("#form").addEventListener("submit", (e) => { e.preventDefault(); submitted.push(w.document.querySelector("#prompt").value); });
  w.eval(await readFile(path.join(PUB, "welcome.js"), "utf8"));
  return { w, d: w.document, submitted };
}

test("index.html loads the welcome guide", async () => {
  const html = await readFile(path.join(PUB, "index.html"), "utf8");
  assert.match(html, /<script src="\/welcome\.js" defer><\/script>/);
  assert.match(html, /href="\/welcome\.css"/);
});

test("opens on a first visit, with every page and a Help button", { skip }, async () => {
  const { d, w } = await load();
  const dlg = d.querySelector("#welcome");
  assert.ok(dlg && dlg.open, "guide opens on first visit");
  assert.ok(d.querySelector(".menubar #btn-help"), "Help button added to the menu bar");
  const pages = w.PetrochemWelcome.PAGES;
  assert.equal(d.querySelectorAll(".wg-nav [data-page]").length, pages.length);
  assert.match(d.querySelector(".wg-page").textContent, /What is this site\?/);
  assert.equal(d.querySelector('[data-wg="back"]').disabled, true);
  // Next walks through every page; the last button closes the guide.
  for (let i = 1; i < pages.length; i++) d.querySelector('[data-wg="next"]').click();
  assert.match(d.querySelector(".wg-page").textContent, /Try these/);
  assert.equal(d.querySelector('[data-wg="next"]').textContent, "Start exploring");
  d.querySelector('[data-wg="next"]').click();
  assert.equal(dlg.open, false);
});

test("the topic list jumps straight to a page", { skip }, async () => {
  const { d } = await load();
  d.querySelector('.wg-nav [data-page="2"]').click();
  assert.match(d.querySelector(".wg-page").textContent, /What the colours mean/);
  assert.equal(d.querySelector(".wg-count").textContent, "3 of 8");
});

test("'Do not show this again' is remembered, and Help still reopens it", { skip }, async () => {
  const first = await load();
  first.d.querySelector("#wg-hide").click();
  assert.equal(first.w.localStorage.getItem("petrochem.welcome.hide"), "1");

  const again = await load({ "petrochem.welcome.hide": "1" });
  assert.equal(again.d.querySelector("#welcome"), null, "stays closed on the next visit");
  again.d.querySelector("#btn-help").click();
  const dlg = again.d.querySelector("#welcome");
  assert.ok(dlg.open);
  assert.equal(again.d.querySelector("#wg-hide").checked, true, "checkbox shows the saved choice");
  again.d.querySelector("#wg-hide").click(); // untick: show it again next time
  assert.equal(again.w.localStorage.getItem("petrochem.welcome.hide"), null);
});

test("a 'Try these' example closes the guide and sends it to the analyst", { skip }, async () => {
  const { d, submitted } = await load();
  d.querySelector('.wg-nav [data-page="7"]').click();
  d.querySelector(".wg-try button").click();
  assert.equal(d.querySelector("#welcome").open, false);
  assert.deepEqual(submitted, ["Investigate Exxon's Baytown refinery"]);
});

test("the X button and the backdrop close it", { skip }, async () => {
  const { d } = await load();
  const dlg = d.querySelector("#welcome");
  d.querySelector('[data-wg="close"]').click();
  assert.equal(dlg.open, false);
  d.querySelector("#btn-help").click();
  assert.equal(dlg.open, true);
  dlg.click();
  assert.equal(dlg.open, false);
});
