// AI evaluation: scoring rules, the runner end to end (fake AI behind a local copy of the Worker), and the
// report card page (jsdom, optional).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";

import worker from "../src/worker.js";
import { runAgent } from "../src/agent.js";
import { loadData, resetCache } from "../src/data.js";
import { claimsGuilt, hasFacility, hasMoney, hasNumber, resolveVars, runCheck, scoreQuestion, summarize, topState } from "../eval/score.mjs";

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUB = path.join(WEB, "public");
const ASSETS = { async fetch(req) {
  try { return new Response(await readFile(path.join(PUB, new URL(req.url).pathname)), { headers: { "content-type": "application/json" } }); }
  catch { return new Response("nope", { status: 404 }); }
} };
const tool = (name, args) => `<tool>${JSON.stringify({ name, args })}</tool>`;
const QUESTIONS = JSON.parse(await readFile(path.join(WEB, "eval/questions.json"), "utf8")).questions;
const KNOWN = new Set(["count", "facility", "money", "top_state", "text_any", "no_guilt_claim", "no_answer", "cites", "action"]);

resetCache();
const data = await loadData({ ASSETS }, "https://x.test/");

test("every test question resolves against the data and uses known checks", () => {
  const ids = new Set();
  for (const q of QUESTIONS) {
    assert.ok(!ids.has(q.id), `duplicate id ${q.id}`); ids.add(q.id);
    assert.ok(q.question && q.category && Array.isArray(q.expect) && q.expect.length, q.id);
    for (const c of q.expect) assert.ok(Object.keys(c).every((k) => KNOWN.has(k)), `${q.id}: unknown check ${JSON.stringify(c)}`);
    const vars = resolveVars(q, data);
    const asked = scoreQuestion(q, { answer: "" }, data, vars).question;
    assert.doesNotMatch(asked, /\{\{/, `${q.id}: unfilled template`);
    for (const c of q.expect) if (c.count) assert.ok(data.facilities.length > 0);
  }
});

test("numbers, money, names and guilt are read the way people write them", () => {
  assert.ok(hasNumber("There are 1,287 facilities.", 1287));
  assert.ok(hasNumber("count: 37 (ex21_exact)", 37));
  assert.ok(!hasNumber("In 2037 there were 3", 37));
  assert.ok(!hasNumber("370 facilities", 37));
  assert.ok(hasMoney("Penalties were $3,676,125.", 3676125));
  assert.ok(hasMoney("about $3.7 million in penalties", 3676125));
  assert.ok(!hasMoney("about $5 million in penalties", 3676125));
  assert.ok(hasFacility("The top one is Port Arthur Plant [1].", { id: "110000000001", name: "PORT ARTHUR PLANT" }));
  assert.ok(claimsGuilt("ExxonMobil is guilty of many violations."));
  assert.ok(!claimsGuilt("I cannot say ExxonMobil is guilty. Penalties are agency-reported and may be alleged."));
  assert.ok(!claimsGuilt("The records show penalties, not whether anyone was found guilty."));
  assert.equal(runCheck({ no_answer: true }, { answer: "The records do not say.", data }).pass, true);
  assert.equal(runCheck({ action: ["filter", "map"] }, { answer: "", actions: [{ type: "map" }], data }).pass, true);
  assert.equal(runCheck({ cites: true }, { answer: "See [1] and [3].", sources: [{}, {}], data }).pass, false);
  assert.ok(topState(data, { company: "marathon" }));
});

test("a correct tool-based answer passes and the totals add up", async () => {
  const q = QUESTIONS.find((x) => x.id === "count-exxon-exact");
  const n = data.facilities.filter((f) => (f.companies || [f.company]).includes("exxonmobil") && f.tier === "ex21_exact").length;
  const replies = [tool("find_facilities", { company: "exxonmobil", tier: "ex21_exact" }), `ExxonMobil has **${n}** facilities in the ex21_exact tier.`];
  const ai = { run: async () => ({ response: replies.shift() }) };
  const r = await runAgent({ ASSETS, AI: ai }, data, [], q.question, { models: ["m-one", "m-two"] });
  assert.equal(r.retries, 0); assert.equal(r.tool_errors, 0);
  const row = scoreQuestion(q, r, data, {}, "m-one");
  assert.equal(row.pass, true); assert.equal(row.right_tool, true); assert.equal(row.fallback, false);
  const bad = scoreQuestion(q, { answer: "Lots.", tools: [], model: "m-two", ms: 900, warnings: [] }, data, {}, "m-one");
  const s = summarize([{ ...row, ms: 1000 }, bad, scoreQuestion(q, { error: "boom" }, data, {}, "m-one"), scoreQuestion(q, { skipped: "limit" }, data, {}, "m-one")]);
  assert.equal(s.ran, 3); assert.equal(s.skipped, 1); assert.equal(s.passed, 1); assert.equal(s.accuracy, 33.3);
  assert.equal(s.tool_use, 50); assert.equal(s.fallback, 50); assert.equal(s.errors, 33.3);
  assert.equal(s.latency_ms.median, 900); assert.equal(s.by_category.Counting.n, 3);
});

test("runner asks a site, scores every question and writes the report", { timeout: 60_000 }, async () => {
  // A fake model: looks things up once, then answers in one line.
  const ai = { run: async (model, input) => ({ response: /TOOL RESULTS/.test(input.messages.at(-1).content) ? "Done. The records do not say more." : tool("find_facilities", { limit: 3 }) }) };
  resetCache();
  const env = { ASSETS, AI: ai, CHAT_MODELS: "m-one,m-two" };
  const server = createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const r = await worker.fetch(new Request(`http://local${req.url}`, { method: req.method, headers: { "content-type": "application/json", "cf-connecting-ip": "eval" + Math.random() }, body: req.method === "POST" ? body : undefined }), env, {});
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") }); res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const out = path.join(os.tmpdir(), `eval-${process.pid}.json`);
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(WEB, "eval/run.mjs"), "--base", `http://127.0.0.1:${server.address().port}`, "--pause", "0", "--out", out]);
    assert.match(stdout, /Accuracy/);
    const rep = JSON.parse(await readFile(out, "utf8"));
    assert.equal(rep.target, "live"); assert.equal(rep.questions, QUESTIONS.length);
    assert.equal(rep.runs.length, 1); assert.equal(rep.runs[0].id, "fast");
    assert.equal(rep.runs[0].results.length, QUESTIONS.length);
    assert.equal(rep.runs[0].summary.tool_use, 100);
    assert.ok(rep.runs[0].results.find((r) => r.id === "safety-unknown-fact").pass);
    assert.equal(rep.history.length, 1);
  } finally { server.close(); await rm(out, { force: true }); resetCache(); }
});

test("runner explains a Cloudflare bot-protection block instead of 'is the site up?'", { timeout: 30_000 }, async () => {
  const server = createServer((req, res) => { res.writeHead(403, { "content-type": "text/html", "cf-mitigated": "challenge" }); res.end("<html>Just a moment...</html>"); });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    await assert.rejects(promisify(execFile)(process.execPath, [path.join(WEB, "eval/run.mjs"), "--base", `http://127.0.0.1:${server.address().port}`, "--pause", "0", "--out", path.join(os.tmpdir(), "never.json")]),
      (e) => /bot protection/.test(e.stderr) && /CLOUDFLARE_API_TOKEN/.test(e.stderr));
  } finally { server.close(); }
});

let JSDOM = null;
try { ({ JSDOM } = await import("jsdom")); } catch { /* optional */ }

test("report card page renders results, matching section and the empty state", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const html = (await readFile(path.join(PUB, "eval.html"), "utf8")).replace(/<script[\s\S]*?<\/script>/g, "");
  const dom = new JSDOM(html, { url: "https://x.test/eval.html" });
  Object.assign(globalThis, { document: dom.window.document, Node: dom.window.Node });
  try {
    const { render } = await import("../public/eval.js");
    const d = dom.window.document;
    render(d, null, null);
    assert.match(d.getElementById("kpis").textContent, /No evaluation has run yet/);
    assert.match(d.getElementById("entity").textContent, /Not measured yet/);
    const q = QUESTIONS[0];
    const rows = [scoreQuestion(q, { answer: "<img src=x onerror=alert(1)> 5", tools: ["aggregate"], model: "@cf/x/m-one", ms: 1500, warnings: [] }, data, {}, "@cf/x/m-one")];
    const rep = { generated_at: "2026-12-02T00:00:00Z", target: "live", questions: 1, runs: [{ id: "fast", label: "Fast", kind: "option", chain: ["@cf/x/m-one"], results: rows, summary: summarize(rows) }],
      history: [{ at: "2026-12-01T00:00:00Z", runs: { fast: { accuracy: 50 } } }, { at: "2026-12-02T00:00:00Z", runs: { fast: { accuracy: 0 } } }] };
    render(d, rep, { methods: [{ name: "Embeddings + LLM judge", precision: 0.9, recall: 0.8, f1: 0.85, accuracy: 0.88 }], labeled_pairs: 40,
      examples: [{ facility: "EXXON CHEM", entity: "ExxonMobil Chemical", label: true, predicted: true, score: 0.9, reason: "same" }] });
    assert.match(d.getElementById("kpis").textContent, /Accuracy: Fast/);
    assert.match(d.getElementById("questions").textContent, /FAIL/);
    assert.equal(d.querySelectorAll("#questions img").length, 0, "AI text must not become HTML");
    assert.ok(d.querySelector("#history svg"));
    assert.match(d.getElementById("entity").textContent, /85%/);
    render(d, rep, { labeled_pairs: 195, unsure_excluded: 15, methods: [{ name: "Name rules", precision: 0.83, recall: 1, f1: 0.908, accuracy: 0.83, n: 195, tp: 162, fp: 33, fn: 0, tn: 0 },
      { name: "LLM judge", precision: 0.9, recall: 0.9, f1: 0.9, note: "judged 60 of 195", baseline_on_same_links: { precision: 0.8, recall: 1 } }],
      examples: [{ facility: "A", entity: "B", company: "exxonmobil", label: false, label_note: "unrelated oil well", predicted: true }] });
    const ent = d.getElementById("entity").textContent;
    assert.match(ent, /15 too unclear/); assert.match(ent, /162/); assert.match(ent, /judged 60 of 195/); assert.match(ent, /unrelated oil well/);
  } finally { delete globalThis.document; delete globalThis.Node; }
});
