import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseFilters, routeIntent } from "../public/intents.js";

const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const facs = JSON.parse(await readFile(path.join(PUB, "data/facilities.json"), "utf8"));
const META = { company: "Dow", companies: [{ key: "dow", name: "Dow" }, { key: "exxonmobil", name: "ExxonMobil" }, { key: "shell", name: "Shell" }] };
const ctx = (sel = null) => ({ facs, meta: META, byId: new Map(facs.map((f) => [f.id, f])), sel });
const one = facs.find((f) => f.lat != null);

test("questions go to the AI, not the router", () => {
  for (const q of ["Which Texas facilities have the most penalties?", "What does the 10-K say about wastewater?", "how many plants are in Louisiana",
    "Export the exact-match facilities as CSV", "compare Dow and Shell fines", "hello"]) assert.equal(routeIntent(q, ctx()), null, q);
});

test("filters: company, state names and capital codes, tiers", () => {
  assert.deepEqual(routeIntent("show only Texas", ctx()).actions, [{ type: "filter", state: "TX", fit: true }]);
  assert.deepEqual(routeIntent("Show Michigan facilities on the map", ctx()).actions[0].state, "MI");
  assert.equal(routeIntent("filter by Exxon", ctx()).actions[0].company, "exxonmobil");
  assert.equal(routeIntent("filter by ExxonMobil", ctx()).actions[0].company, "exxonmobil");
  assert.deepEqual(routeIntent("exact matches in LA", ctx()).actions[0], { type: "filter", state: "LA", tiers: ["ex21_exact"], fit: true });
  assert.equal(parseFilters("open the plant in me", META, "open the plant in me").found.state, undefined, "lowercase 'me' is not Maine");
  assert.deepEqual(routeIntent("clear filters", ctx()).actions, [{ type: "filter", clear: true }]);
});

test("panels and csv", () => {
  assert.equal(routeIntent("revenue vs fines", ctx()).actions[0].panel, "revenue");
  assert.equal(routeIntent("open methodology", ctx()).actions[0].panel, "methodology");
  assert.equal(routeIntent("export csv", ctx()).actions[0].type, "csv_visible");
});

test("facility by id, with tabs, pdf and aerial", () => {
  assert.deepEqual(routeIntent(`open ${one.id}`, ctx()).actions, [{ type: "open", id: one.id, tab: "overview" }]);
  assert.equal(routeIntent(`reps for ${one.id}`, ctx()).actions[0].tab, "reps");
  assert.equal(routeIntent(`show comment periods for ${one.id}`, ctx()).actions[0].tab, "action");
  const pdf = routeIntent(`data breakdown for ${one.id}`, ctx()).actions.find((a) => a.type === "pdf");
  assert.equal(pdf.url, `/print.html?id=${one.id}&style=data`);
  assert.equal(routeIntent(`make a flyer for ${one.id}`, ctx()).actions.find((a) => a.type === "pdf").style, "flyer");
  assert.ok(routeIntent(`aerial view of ${one.id}`, ctx()).actions.some((a) => a.type === "aerial"));
});

test("'this' uses the open facility, and asks for one when none is open", () => {
  assert.equal(routeIntent("switch to reps", ctx(one.id)).actions[0].id, one.id);
  assert.equal(routeIntent("take action", ctx(one.id)).actions[0].tab, "action");
  assert.equal(routeIntent("flyer for this", ctx(one.id)).actions[1].type, "pdf");
  const none = routeIntent("show me the comment periods", ctx());
  assert.equal(none.actions.length, 0); assert.match(none.reply, /Open a facility first/);
});

test("names: unique opens, a few gives choices, many narrows the list", () => {
  const uniq = facs.find((f) => facs.filter((g) => g.name === f.name).length === 1 && f.name.length > 12);
  assert.equal(routeIntent(`open ${uniq.name.toLowerCase()}`, ctx()).actions[0].id, uniq.id);
  const many = routeIntent("open freeport", ctx());
  assert.ok(many.choices.length >= 2);
  for (const c of many.choices) assert.match(c.command, /^open \d+$/);
  const reps = routeIntent("who represents freeport", ctx());
  assert.ok(reps.choices.every((c) => / reps$/.test(c.command)));
  const id = reps.choices[0].command.match(/\d+/)[0];
  assert.equal(routeIntent(reps.choices[0].command, ctx()).actions[0].tab, "reps");
  assert.equal(routeIntent(reps.choices[0].command, ctx()).actions[0].id, id);
});
