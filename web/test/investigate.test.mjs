import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import worker from "../src/worker.js";
import { loadData, resetCache } from "../src/data.js";
import { defaultPlan, finalPlan, parsePlan, plainReport, resolveTarget } from "../src/investigate.js";
import { buildInvestigation, investigationFileName } from "../public/investigation.js";

const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const ASSETS = { async fetch(req) {
  try { return new Response(await readFile(path.join(PUB, new URL(req.url).pathname)), { headers: { "content-type": "application/json" } }); }
  catch { return new Response("nope", { status: 404 }); }
} };
const scripted = (...replies) => { const calls = []; return { calls, run: async (model, input) => { calls.push({ model, input }); const r = replies.shift(); if (r instanceof Error) throw r; return typeof r === "function" ? r(model, input) : { response: r ?? "DONE" }; } }; };
const env = (ai) => ({ ASSETS, AI: ai, CHAT_MODELS: "m-one,m-two" });
const post = (body) => new Request("https://petrochemicals.jacksonsobservatory.com/api/investigate", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "i" + Math.random() }, body: JSON.stringify(body) });
const events = async (r) => (await r.text()).trim().split("\n").map((l) => JSON.parse(l));
const data = await loadData({ ASSETS }, "https://x.test/");

// Civic lookups go to public APIs; answer them locally.
const realFetch = globalThis.fetch;
test.before(() => {
  globalThis.fetch = async (url) => {
    const u = new URL(url), ok = (o) => new Response(JSON.stringify(o));
    if (u.hostname === "geocoding.geo.census.gov") return ok({ result: { addressMatches: [{ geographies: { "120th Congressional Districts": [{ BASENAME: "36" }] } }] } });
    if (u.hostname === "unitedstates.github.io") return ok([{ name: { official_full: "Rep Test" }, terms: [{ type: "rep", state: "TX", district: 36, party: "Republican" }] }]);
    if (u.hostname === "www.federalregister.gov") return ok({ results: [] });
    return new Response("", { status: 404 });
  };
});
test.after(() => { globalThis.fetch = realFetch; });
test.beforeEach(() => resetCache());

test("targets: facility by company + place, company alone, RegistryID, 'this', and no match", () => {
  const t = resolveTarget(data, "Exxon's Baytown refinery");
  assert.equal(t.kind, "facility"); assert.match(t.facility.name, /BAYTOWN REFINERY/); assert.ok(t.facility.companies.includes("exxonmobil"));
  assert.equal(resolveTarget(data, "ExxonMobil").kind, "company");
  assert.equal(resolveTarget(data, "Dow Chemical").company.key, "dow", "generic words do not turn a company into a facility");
  const f = data.facilities[5];
  assert.equal(resolveTarget(data, f.id).facility.id, f.id);
  assert.equal(resolveTarget(data, "this", f.id).facility.id, f.id);
  assert.equal(resolveTarget(data, "zzqx nowhere").kind, "none");
});

test("plans: JSON steps are read, non-data tools dropped, essentials added, duplicates removed", () => {
  const t = resolveTarget(data, "Exxon Baytown refinery");
  const steps = parsePlan('Sure! ```json\n[{"tool":"search_documents","args":{"query":"Baytown flaring"},"why":"look for flaring"},{"tool":"make_pdf","args":{}},{"tool":"search_documents","args":{"query":"Baytown flaring"}}]\n```');
  assert.equal(steps.length, 3);
  const { steps: plan, planned } = finalPlan(steps, t, data);
  assert.ok(planned);
  assert.deepEqual(plan.slice(0, 3).map((s) => s.tool), ["facility_detail", "revenue_vs_fines", "representatives"]);
  assert.equal(plan.filter((s) => s.tool === "search_documents").length, 1);
  assert.ok(!plan.some((s) => s.tool === "make_pdf"));
  // A partial facility name from the model is pinned to the resolved RegistryID, so it cannot match several plants.
  const pinned = finalPlan([{ tool: "facility_detail", args: { id: "BAYTOWN" } }], t, data).steps.filter((s) => s.tool === "facility_detail");
  assert.deepEqual(pinned.map((s) => s.args.id), [t.facility.id]);
  assert.ok(plan.every((s) => s.why));
  // Tool-line plans work too, and garbage gives the default plan.
  assert.equal(parsePlan('<tool>{"name":"aggregate","args":{"group_by":"state"}}</tool>')[0].tool, "aggregate");
  const fallback = finalPlan(parsePlan("no idea"), t, data);
  assert.equal(fallback.planned, false);
  assert.deepEqual(fallback.steps.map((s) => s.tool).sort(), [...new Set(defaultPlan(t, data).map((s) => s.tool))].sort());
});

test("end to end: plan, live steps, a follow-up chosen by the AI, then a cited report", async () => {
  const ai = scripted(
    JSON.stringify([{ tool: "facility_detail", args: { id: "BAYTOWN REFINERY" }, why: "get the record" }, { tool: "search_documents", args: { query: "Baytown" }, why: "filings" }]),
    '<tool>{"name":"search_documents","args":{"query":"flaring benzene"}}</tool>',
    (m, input) => { assert.match(input.messages.at(-1).content, /FINDINGS/); return { response: "## Summary\nThe Baytown refinery has agency-reported penalties [1].\n## Open questions\n- None." }; });
  const r = await worker.fetch(post({ target: "Exxon Baytown refinery", stream: true }), env(ai));
  assert.match(r.headers.get("content-type"), /ndjson/);
  const ev = await events(r);
  const types = ev.map((e) => e.type);
  assert.equal(types[0], "target");
  assert.ok(types.includes("plan") && types.includes("step") && types.includes("delta"));
  const done = ev.at(-1);
  assert.equal(done.type, "done"); assert.equal(done.kind, "facility"); assert.ok(done.written);
  assert.ok(done.steps.some((s) => s.followup && s.args.query === "flaring benzene"), "the AI's follow-up ran");
  assert.ok(done.steps.length >= 4);
  assert.ok(done.steps.filter((s) => s.tool !== "comment_periods").every((s) => s.ok), JSON.stringify(done.steps));
  assert.ok(done.sources.length >= 1); assert.deepEqual(done.warnings, []);
  assert.ok(done.actions.some((a) => a.type === "map")); assert.ok(done.facts.some(([k]) => k === "Link tier"));
  // Every step was reported running and then finished.
  for (const s of done.steps) assert.ok(ev.some((e) => e.type === "step" && e.n === s.n && e.state !== "running"));
});

test("every model failing still gives a report built from the findings", async () => {
  const ai = scripted(new Error("down"), new Error("down"), new Error("down"), new Error("down"), new Error("down"), new Error("down"));
  const ev = await events(await worker.fetch(post({ target: "ExxonMobil" }), env(ai)));
  const done = ev.at(-1);
  assert.equal(done.type, "done"); assert.equal(done.kind, "company"); assert.equal(done.written, false); assert.equal(done.planned, false);
  assert.match(done.report, /AI writer was unavailable/); assert.match(done.report, /## Totals/);
  assert.ok(done.steps.length >= 3);
});

test("unknown target answers with suggestions and no AI call; validation errors", async () => {
  const ai = scripted();
  const done = (await events(await worker.fetch(post({ target: "zzqx nowhere" }), env(ai)))).at(-1);
  assert.equal(done.kind, "none"); assert.match(done.report, /could not find/); assert.equal(ai.calls.length, 0);
  assert.equal((await worker.fetch(post({ target: "" }), env(ai))).status, 400);
  assert.equal((await worker.fetch(new Request("https://x.test/api/investigate"), env(ai))).status, 405);
});

test("plain report keeps only successful steps", () => {
  const t = resolveTarget(data, "ExxonMobil");
  const md = plainReport(t, [{ ok: true, title: "Totals", text: "a: 1\nb: 2" }, { ok: false, title: "Broken", text: "x" }]);
  assert.match(md, /1 of 2 lookups/); assert.match(md, /## Totals/); assert.doesNotMatch(md, /Broken/);
});

test("printable investigation: escaped, cited, facts, steps and sources", () => {
  const inv = { target: { kind: "facility", name: "BAYTOWN <script>", id: "110000461029" }, report: "## Summary\nPenalties were recorded [1]. <b>x</b>",
    facts: [["Link tier", "ex21_exact"]], steps: [{ n: 1, tool: "facility_detail", why: "record", ok: true, summary: "BAYTOWN" }],
    sources: [{ n: 1, title: "EPA ECHO", url: "https://echo.epa.gov/x" }], warnings: ["check me"], model: "@cf/meta/llama", generated_at: "2026-12-02T00:00:00Z",
    image: "https://services.arcgisonline.com/arcgis/rest/services/World_Imagery/MapServer/export?x", written: true };
  const html = buildInvestigation(inv);
  assert.doesNotMatch(html, /<script>|<b>x<\/b>/);
  assert.match(html, /class="cite"[^>]*>\[1\]/); assert.match(html, /Link tier/); assert.match(html, /facility_detail/);
  assert.match(html, /https:\/\/echo\.epa\.gov\/x/); assert.match(html, /check me/); assert.match(html, /<img/);
  assert.match(investigationFileName(inv), /^investigation-baytown/);
  assert.match(buildInvestigation(null), /No investigation/);
});
