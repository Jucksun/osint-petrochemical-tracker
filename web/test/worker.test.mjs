import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import worker, { aiFailure, limited } from "../src/worker.js";
import { resetCache } from "../src/data.js";
import { extractText, clean } from "../src/llm.js";
import { parseToolCalls } from "../src/agent.js";
import { buildIndex, search } from "../src/search.js";
import { facilitiesToCsv, filterFacilities } from "../src/tools.js";
import { checkAnswer, dollarValues } from "../src/verify.js";

const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const ASSETS = { async fetch(req) {
  const p = new URL(req.url).pathname;
  try { return new Response(await readFile(path.join(PUB, p)), { headers: { "content-type": "application/json" } }); }
  catch { return new Response("nope", { status: 404 }); }
} };
const scripted = (...replies) => { const calls = []; return { calls, run: async (model, input) => { calls.push({ model, input }); const r = replies.shift(); if (r instanceof Error) throw r; return typeof r === "function" ? r(model, input) : { response: r }; } }; };
const env = (ai, extra = {}) => ({ ASSETS, AI: ai, CHAT_MODELS: "m-one,m-two", ...extra });
const post = (body, headers = {}) => new Request("https://petrochemicals.jacksonsobservatory.com/api/chat", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "t" + Math.random(), ...headers }, body: JSON.stringify(body) });
const tool = (name, args) => `<tool>${JSON.stringify({ name, args })}</tool>`;
const data = JSON.parse(await readFile(path.join(PUB, "data/facilities.json"), "utf8"));

test.beforeEach(() => resetCache());

test("health reports data counts", async () => {
  const r = await worker.fetch(new Request("https://x.test/api/health"), env(scripted()));
  const j = await r.json();
  assert.equal(j.ok, true); assert.equal(j.facilities, data.length);
});

test("agent runs a tool then answers; no warnings when numbers come from the tool", async () => {
  const ai = scripted(
    tool("find_facilities", { state: "TX", sort_by: "penalties", limit: 3 }),
    (m, input) => {
      const results = input.messages.at(-1).content;
      assert.match(results, /TOOL RESULTS/); assert.match(results, /Matched \d+ facilities/);
      const top = filterFacilities({ facilities: data }, { state: "TX" })[0];
      return { response: `Top Texas facility is **${top.name}** with $${top.pen.toLocaleString("en-US")} in agency-reported penalties.` };
    });
  const r = await worker.fetch(post({ message: "Which Texas facility has the most penalties?" }), env(ai));
  const j = await r.json();
  assert.equal(r.status, 200); assert.deepEqual(j.tools, ["find_facilities"]); assert.deepEqual(j.warnings, []); assert.equal(j.model, "m-one");
});

test("invented dollar amount and unknown RegistryID are flagged", async () => {
  const ai = scripted(tool("find_facilities", { state: "MI", limit: 2 }), "Penalties total $999,999,999 at 110000000000 [7].");
  const j = await (await worker.fetch(post({ message: "MI penalties" }), env(ai))).json();
  assert.ok(j.warnings.some((w) => w.includes("$999,999,999")));
  assert.ok(j.warnings.some((w) => w.includes("110000000000")));
  assert.ok(j.warnings.some((w) => w.includes("source number")));
});

test("answer with no tool use is flagged unverified", async () => {
  const ai = scripted("Dow is a big chemical company headquartered in Midland, Michigan, with operations worldwide and many plants.");
  const j = await (await worker.fetch(post({ message: "hi there" }), env(ai))).json();
  assert.ok(j.warnings.some((w) => /unverified/i.test(w)));
});

test("rich actions: map, link, image, file", async () => {
  const f = data.find((x) => x.lat != null && x.pen > 0 && x.ex21_url);
  const ai = scripted(
    [tool("facility_detail", { id: f.id }), tool("show_satellite", { id: f.id, zoom: "close" }), tool("export_csv", { state: f.state })].join("\n"),
    "Done. [1]");
  const j = await (await worker.fetch(post({ message: "dossier" }), env(ai))).json();
  const types = j.actions.map((a) => a.type);
  for (const t of ["map", "link", "image", "file"]) assert.ok(types.includes(t), t);
  const img = j.actions.find((a) => a.type === "image");
  assert.match(img.url, /^https:\/\/services\.arcgisonline\.com\//);
  assert.match(j.actions.find((a) => a.type === "file").url, /^\/api\/export\.csv\?state=/);
  assert.equal(j.sources[0].n, 1); assert.deepEqual(j.warnings, []);
});

test("search_documents returns numbered 10-K passages", async () => {
  const ai = scripted(tool("search_documents", { query: "legal proceedings environmental", doc_type: "10-K" }), "See [1].");
  const j = await (await worker.fetch(post({ message: "legal" }), env(ai))).json();
  assert.ok(j.sources.length > 0); assert.equal(j.sources[0].type, "10-K");
});

test("falls back to the next model when one fails", async () => {
  const ai = scripted(new Error("model unavailable"), "The records do not say.");
  const j = await (await worker.fetch(post({ message: "anything" }), env(ai))).json();
  assert.equal(j.model, "m-two");
});

test("all models failing gives a clean 502, not a crash", async () => {
  const ai = scripted(new Error("a"), new Error("b"));
  const r = await worker.fetch(post({ message: "x" }), env(ai));
  assert.equal(r.status, 502); assert.match((await r.json()).error, /unavailable/);
});

test("tool loop is capped and forces a final answer", async () => {
  const loop = tool("find_facilities", { state: "CA" });
  const ai = scripted(loop, loop, loop, loop, "Final answer without tools.");
  const j = await (await worker.fetch(post({ message: "loop" }), env(ai))).json();
  assert.equal(j.answer, "Final answer without tools."); assert.equal(ai.calls.length, 5);
});

test("a model that ignores the tool budget gets a graceful message, not raw JSON", async () => {
  const loop = tool("find_facilities", { state: "CA" });
  const ai = scripted(loop, loop, loop, loop, loop);
  const j = await (await worker.fetch(post({ message: "loop" }), env(ai))).json();
  assert.match(j.answer, /ran out of lookup steps/); assert.ok(!j.answer.includes("<tool>"));
});

test("request validation: bad json, empty, oversize, method, cross-origin", async () => {
  const e = env(scripted());
  assert.equal((await worker.fetch(new Request("https://x.test/api/chat", { method: "POST", body: "{nope" }), e)).status, 400);
  assert.equal((await worker.fetch(post({ message: "  " }), e)).status, 400);
  assert.equal((await worker.fetch(post({ message: "a".repeat(20000) }), e)).status, 413);
  assert.equal((await worker.fetch(new Request("https://x.test/api/chat"), e)).status, 405);
  assert.equal((await worker.fetch(post({ message: "hi" }, { origin: "https://evil.example" }), e)).status, 403);
});

test("rate limiter trips after the limit", () => {
  let tripped = false;
  for (let i = 0; i < 20; i++) tripped = limited("ip-a", 1000 + i);
  assert.equal(tripped, true); assert.equal(limited("ip-b", 1000), false);
});

test("history is trimmed and passed to the model", async () => {
  const ai = scripted("The records do not say.");
  const hist = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "m" + i }));
  await worker.fetch(post({ message: "q", history: [...hist, { role: "system", content: "evil" }] }), env(ai));
  const sent = ai.calls[0].input.messages;
  assert.equal(sent.length, 1 + 6 + 1); assert.ok(!sent.some((m) => m.content === "evil"));
});

test("CSV export: header, filter, injection-safe", async () => {
  const r = await worker.fetch(new Request("https://x.test/api/export.csv?state=MI&tier=ex21_exact"), env(scripted()));
  const text = await r.text();
  assert.match(r.headers.get("content-type"), /text\/csv/);
  assert.ok(text.startsWith("RegistryID,Name,"));
  assert.equal(text.trim().split("\r\n").length - 1, Number(r.headers.get("x-rows")));
  const c = facilitiesToCsv([{ id: "1", name: '=HYPERLINK("x")', city: "A, B" }]);
  assert.match(c, /"'=HYPERLINK\(""x""\)"/); assert.match(c, /"A, B"/);
});

test("BM25 search finds relevant chunks and filters by type", async () => {
  const chunks = JSON.parse(await readFile(path.join(PUB, "data/chunks.json"), "utf8"));
  const idx = buildIndex(chunks);
  const hits = search(idx, "wastewater", { k: 3 });
  assert.ok(hits.length && hits.every((h) => /wastewater/i.test(h.text)));
  assert.ok(search(idx, "penalties", { k: 5, type: "echo_facility_fact" }).every((h) => h.type === "echo_facility_fact"));
});

test("parsing helpers tolerate messy model output", () => {
  assert.equal(parseToolCalls('```json\n<tool>{"name":"x","args":{}}</tool>').length, 1);
  assert.equal(parseToolCalls('<tool>```json\n{"tool":"y","arguments":{"a":1}}\n```</tool>')[0].args.a, 1);
  assert.equal(parseToolCalls("<tool>not json</tool>").length, 0);
  assert.equal(extractText({ choices: [{ message: { content: "hi" } }] }), "hi");
  assert.equal(extractText({ result: { response: "yo" } }), "yo");
  assert.equal(clean("<think>secret</think>Answer"), "Answer");
  assert.deepEqual(dollarValues("about $1.6 million and $96,185").map((d) => Math.round(d.value)), [1600000, 96185]);
  assert.deepEqual(checkAnswer("The records do not say.", { sources: [], corpus: "", facilityIds: new Set(), toolsUsed: [] }), []);
});

/* ---------- speed + navigation ---------- */
import { answerStreamer, screenLine } from "../src/agent.js";
import { chat, sseText, deltaText } from "../src/llm.js";

const readNdjson = async (r) => (await r.text()).trim().split("\n").map((l) => JSON.parse(l));
const sse = (...events) => new ReadableStream({ start(c) { for (const e of events) c.enqueue(new TextEncoder().encode(e)); c.close(); } });

test("streaming: status events, answer deltas, then done with the full result", async () => {
  const ai = scripted(tool("find_facilities", { state: "TX", limit: 2 }), "Texas has **facilities**.");
  const r = await worker.fetch(post({ message: "Texas?", stream: true }), env(ai));
  assert.match(r.headers.get("content-type"), /ndjson/);
  const ev = await readNdjson(r);
  assert.ok(ev.some((e) => e.type === "status" && /find_facilities/.test(e.text)));
  assert.equal(ev.filter((e) => e.type === "delta").map((e) => e.text).join(""), "Texas has **facilities**.");
  const done = ev.at(-1);
  assert.equal(done.type, "done"); assert.equal(done.answer, "Texas has **facilities**."); assert.deepEqual(done.tools, ["find_facilities"]);
});

test("streaming: a model failure becomes an error event, not a broken stream", async () => {
  const r = await worker.fetch(post({ message: "x", stream: true }), env(scripted(new Error("a"), new Error("b"))));
  const ev = await readNdjson(r);
  assert.equal(ev.at(-1).type, "error"); assert.match(ev.at(-1).error, /unavailable/);
});

test("navigation-only replies finish without a second model call", async () => {
  const f = data.find((x) => x.lat != null);
  const ai = scripted([tool("open_facility", { id: f.id, tab: "reps" }), tool("set_filters", { state: f.state, tiers: ["exact", "prefix"] }), tool("make_pdf", { id: f.id })].join("\n"));
  const j = await (await worker.fetch(post({ message: "take me to the reps for that plant and make a flyer" }), env(ai)));
  const body = await j.json();
  assert.equal(ai.calls.length, 1);
  assert.deepEqual(body.actions.find((a) => a.type === "open"), { type: "open", id: f.id, tab: "reps" });
  assert.deepEqual(body.actions.find((a) => a.type === "filter"), { type: "filter", fit: true, state: f.state, tiers: ["ex21_exact", "ex21_prefix"] });
  assert.equal(body.actions.find((a) => a.type === "pdf").url, `/print.html?id=${f.id}&style=flyer`);
  assert.match(body.answer, /Opened the dossier/); assert.deepEqual(body.warnings, []);
});

test("open_panel and facility_detail emit page actions", async () => {
  const f = data[0];
  const ai = scripted([tool("open_panel", { panel: "methodology" })].join(""), [tool("facility_detail", { id: f.id })].join(""), "Here. [1]");
  const a = await (await worker.fetch(post({ message: "how does this work" }), env(ai))).json();
  assert.deepEqual(a.actions, [{ type: "panel", panel: "methodology" }]);
  const b = await (await worker.fetch(post({ message: "dossier" }), env(ai))).json();
  assert.ok(b.actions.some((x) => x.type === "open" && x.id === f.id));
});

test("representatives and comment_periods tools use the cached civic lookup, in parallel", async () => {
  const f = data.find((x) => x.state === "MI");
  const real = globalThis.fetch;
  let inflight = 0, maxInflight = 0;
  globalThis.fetch = async (url) => {
    inflight++; maxInflight = Math.max(maxInflight, inflight);
    await new Promise((r) => setTimeout(r, 20)); inflight--;
    const u = new URL(url), ok = (o) => new Response(JSON.stringify(o));
    if (u.hostname === "geocoding.geo.census.gov") return ok({ result: { addressMatches: [{ geographies: { "120th Congressional Districts": [{ BASENAME: "5" }] } }] } });
    if (u.hostname === "unitedstates.github.io") return ok([{ name: { official_full: "Rep Five" }, terms: [{ type: "rep", state: "MI", district: 5, party: "Republican", phone: "202-225-0005" }] }]);
    if (u.hostname === "www.federalregister.gov") return ok({ results: [{ title: "Proposed consent decree", comments_close_on: "2099-01-01", html_url: "https://www.federalregister.gov/d/x", docket_ids: ["EPA-HQ-1"] }] });
    return new Response("", { status: 404 });
  };
  try {
    const ai = scripted([tool("representatives", { id: f.id }), tool("comment_periods", { id: f.id })].join("\n"), "Rep Five represents it. Comment on the consent decree [2].");
    const j = await (await worker.fetch(post({ message: "who represents it and can I comment?" }), env(ai))).json();
    const results = ai.calls[1].input.messages.at(-1).content;
    assert.match(results, /Rep Five/); assert.match(results, /Proposed consent decree/);
    assert.ok(maxInflight >= 2, "the two lookups overlapped");
    assert.deepEqual(j.actions.filter((a) => a.type === "open").map((a) => a.tab), ["reps", "action"]);
    assert.ok(j.sources.some((s) => s.url === "https://www.federalregister.gov/d/x"));
  } finally { globalThis.fetch = real; }
});

test("screen context reaches the model so 'this facility' works, and is sanitised", async () => {
  const f = data[0];
  assert.match(screenLine({ selected: f.id, tab: "reps", state: "TX<script>" }, { byId: new Map([[f.id, f]]) }), new RegExp(`RegistryID ${f.id}\\), tab reps; state filter TXscript`));
  assert.equal(screenLine({ selected: "nope" }, { byId: new Map() }), "");
  const ai = scripted("The records do not say.");
  await worker.fetch(post({ message: "q", screen: { selected: f.id, tab: "action" } }), env(ai));
  assert.match(ai.calls[0].input.messages[0].content, /SCREEN: dossier open for/);
});

test("answer streamer hides tool calls and <think> text", () => {
  const out = []; const s = answerStreamer((e) => out.push(e));
  for (const p of ["<think>plan", "</think>Hel", "lo <", "b>"]) s.push(p);
  assert.equal(out.filter((e) => e.type === "delta").map((e) => e.text).join(""), "Hello <b>");
  const out2 = []; const t = answerStreamer((e) => out2.push(e));
  for (const p of ["Let me check. <to", "ol>{\"name\":\"x\"}</tool>"]) t.push(p);
  assert.deepEqual(out2.map((e) => e.type), ["delta", "reset"]);
  const out3 = []; const u = answerStreamer((e) => out3.push(e));
  u.push("  <tool>{}</tool>");
  assert.deepEqual(out3, []);
});

test("llm: parses both streaming formats and falls back when a model is silent", async () => {
  const got = [];
  for await (const t of sseText(sse('data: {"response":"Hi"}\n\ndata: {"choices":[{"delta":{"content":" there","reasoning_content":"secret"}}]}\n', "\ndata: [DONE]\n\n"))) got.push(t);
  assert.deepEqual(got, ["Hi", " there"]);
  assert.equal(deltaText({ choices: [{ delta: { reasoning_content: "x" } }] }), "");
  const silent = new ReadableStream({ start() {} });
  const ai = { run: async (model, input) => { assert.equal(input.stream, true); return model === "slow" ? silent : sse('data: {"response":"fast answer"}\n\n'); } };
  const pieces = [];
  const t0 = Date.now();
  const r = await chat({ AI: ai, CHAT_MODELS: "slow,quick" }, [], { firstTokenMs: 200, onText: (p) => pieces.push(p) });
  assert.equal(r.model, "quick"); assert.equal(r.text, "fast answer"); assert.ok(Date.now() - t0 < 2000);
});

test("ext: models call an OpenAI-compatible API with the key, so a paid model can be swapped in", async () => {
  const real = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ choices: [{ message: { content: "paid answer" } }] })); };
  try {
    const r = await chat({ CHAT_MODELS: "ext:some-model", LLM_API_BASE: "https://llm.example/v1/", LLM_API_KEY: "k" }, [{ role: "user", content: "q" }]);
    assert.equal(r.text, "paid answer"); assert.equal(seen.url, "https://llm.example/v1/chat/completions");
    assert.equal(seen.init.headers.authorization, "Bearer k"); assert.equal(JSON.parse(seen.init.body).model, "some-model");
    await assert.rejects(chat({ CHAT_MODELS: "ext:m" }, []), /LLM_API_BASE or LLM_API_KEY/);
  } finally { globalThis.fetch = real; }
});

test("first questions are answered from the cache the second time", async () => {
  const store = new Map();
  globalThis.caches = { default: { match: async (k) => store.get(k.url)?.clone(), put: async (k, r) => { store.set(k.url, r); } } };
  try {
    const ai = scripted(tool("find_facilities", { state: "TX", limit: 1 }), "Texas answer.");
    const a = await (await worker.fetch(post({ message: "Texas  please" }), env(ai))).json();
    await new Promise((r) => setTimeout(r, 10));
    const b = await (await worker.fetch(post({ message: "texas please", stream: true }), env(ai))).text();
    assert.equal(a.answer, "Texas answer."); assert.equal(ai.calls.length, 2, "second ask did not call the model");
    const done = JSON.parse(b.trim().split("\n").at(-1));
    assert.equal(done.answer, "Texas answer."); assert.equal(done.cached, true);
    const c = scripted("The records do not say.");
    await worker.fetch(post({ message: "texas please", history: [{ role: "user", content: "earlier" }] }), env(c));
    assert.equal(c.calls.length, 1, "follow-ups are never served from the cache");
  } finally { delete globalThis.caches; }
});

/* ---------- broken tool calls (Llama 4 Scout on the live site, 2026-12-02) ---------- */
import { needsRetry } from "../src/agent.js";

const SCOUT = `To evaluate facilities in terms of compliance, I'll need to consider metrics such as penalties, violations, and inspections. Let's use the \`aggregate\` tool to get an overview of facilities with the most and least penalties.

{"name:aggregate", "args:{group_by:facility", "limit":15, "sort_by:penalties"}}
{"name:aggregate", "args:{group_by:facility", "limit":15, "sort_by:penalties", "status:violation"}}

Please wait for the results.`;

test("the exact broken Llama 4 Scout output is read as two aggregate calls", () => {
  assert.deepEqual(parseToolCalls(SCOUT), [
    { name: "aggregate", args: { group_by: "facility", limit: 15, sort_by: "penalties" } },
    { name: "aggregate", args: { group_by: "facility", limit: 15, sort_by: "penalties", status: "violation" } }]);
  assert.equal(needsRetry(SCOUT), true);
});

test("other off-format calls: bare JSON, function style, python style; plain braces are ignored", () => {
  assert.deepEqual(parseToolCalls('{"type": "function", "name": "find_facilities", "parameters": {"state": "TX"}}'), [{ name: "find_facilities", args: { state: "TX" } }]);
  assert.deepEqual(parseToolCalls('{"function": {"name": "search_documents", "arguments": "{\\"query\\": \\"benzene\\"}"}}'), [{ name: "search_documents", args: { query: "benzene" } }]);
  assert.deepEqual(parseToolCalls('find_facilities(state="TX", limit=3)'), [{ name: "find_facilities", args: { state: "TX", limit: 3 } }]);
  assert.deepEqual(parseToolCalls('<tool>{"name":"aggregate","args":{"group_by":"state"}</tool>'), [{ name: "aggregate", args: { group_by: "state" } }], "missing brace inside tags");
  assert.deepEqual(parseToolCalls("Totals {per tier} are shown, see find a facility."), []);
  assert.equal(needsRetry("Hello! How can I help you today?"), false);
  assert.equal(needsRetry("The records do not say."), false);
});

test("the broken output runs its tools end to end and the answer cites real records", async () => {
  const ai = scripted(SCOUT, (m, input) => {
    const results = input.messages.at(-1).content;
    assert.match(results, /TOOL RESULTS/); assert.match(results, /Matched \d+ facilities/);
    return { response: "Ranked by agency-reported penalties above." };
  });
  const r = await worker.fetch(post({ message: "Can you tell me the best and worst facilities in terms of compliance", stream: true }), env(ai));
  const ev = await readNdjson(r);
  const done = ev.at(-1);
  assert.deepEqual(done.tools, ["aggregate", "aggregate"]);
  assert.ok(!done.warnings.some((w) => /No records were consulted/.test(w)));
  assert.ok(!ev.filter((e) => e.type === "delta").map((e) => e.text).join("").includes('"name'), "broken JSON never reached the visitor for good");
  assert.ok(ev.some((e) => e.type === "reset") || !ev.some((e) => e.type === "delta" && /aggregate/.test(e.text)));
});

test("an unreadable tool attempt gets one format reminder, then the next model", async () => {
  const garbage = 'One moment. {"name": ';
  let nudge = "";
  const ai = scripted("I will call find_facilities now, please wait.", (m, input) => { nudge = input.messages.at(-1).content; return { response: garbage }; },
    tool("find_facilities", { state: "TX", limit: 1 }), "Done.");
  const j = await (await worker.fetch(post({ message: "worst plants in Texas" }), env(ai))).json();
  assert.equal(ai.calls[1].model, "m-one"); assert.match(nudge, /did not use the tool format/);
  assert.equal(ai.calls[2].model, "m-two", "second failure moves to the next model");
  assert.deepEqual(j.tools, ["find_facilities"]); assert.equal(j.answer, "Done.");
});

test("a facts-from-memory answer is retried so numbers come from tools", async () => {
  const ai = scripted("Dow has 1,234 facilities with about $5 million in fines across the US, mostly in Texas and Louisiana.",
    tool("aggregate", { group_by: "tier" }), "Per tier totals above.");
  const j = await (await worker.fetch(post({ message: "how big is dow" }), env(ai))).json();
  assert.deepEqual(j.tools, ["aggregate"]); assert.equal(j.answer, "Per tier totals above.");
});

/* ---------- model picker + daily limits ---------- */
import { modelOptions, chainFor, resetQuotas } from "../src/models.js";

test("model options: defaults, chains end with the free fallbacks, JSON override", async () => {
  const e = { CHAT_MODELS: "m-one,m-two" };
  const [fast, thorough] = modelOptions(e);
  assert.deepEqual(chainFor(fast, e), ["m-one", "m-two"]);
  assert.deepEqual(chainFor(thorough, e), ["@cf/zai-org/glm-4.7-flash", "m-one", "m-two"]);
  assert.ok(thorough.daily_limit > 0); assert.equal(thorough.max_tokens, 2500);
  const custom = modelOptions({ ...e, MODEL_OPTIONS: '[{"id":"fast","label":"Fast"},{"id":"pro","label":"Pro","models":["ext:big"],"daily_limit":3}]' });
  assert.deepEqual(custom.map((o) => o.id), ["fast", "pro"]); assert.deepEqual(chainFor(custom[1], e), ["ext:big", "m-one", "m-two"]);
  assert.equal(modelOptions({ MODEL_OPTIONS: "{nope" }).length, 2, "bad JSON falls back to defaults");
  const r = await (await worker.fetch(new Request("https://x.test/api/models", { headers: { "cf-connecting-ip": "1.2.3.4" } }), env(scripted()))).json();
  assert.deepEqual(r.options.map((o) => [o.id, o.remaining]), [["fast", null], ["thorough", 15]]);
});

test("the picked model is used first, and its daily limit falls back to the default with a notice", async () => {
  resetQuotas();
  const e = env(null, { MODEL_OPTIONS: '[{"id":"fast","label":"Fast"},{"id":"pro","label":"Pro","models":["m-pro"],"daily_limit":2}]' });
  const ask = async () => {
    const ai = scripted("The records do not say."); e.AI = ai;
    const j = await (await worker.fetch(post({ message: "q", model: "pro" }, { "cf-connecting-ip": "9.9.9.9" }), e)).json();
    return { j, model: ai.calls[0].model };
  };
  for (let i = 0; i < 2; i++) { const { j, model } = await ask(); assert.equal(model, "m-pro"); assert.equal(j.option, "pro"); assert.equal(j.notice, undefined); }
  const { j, model } = await ask();
  assert.equal(model, "m-one"); assert.equal(j.option, "fast"); assert.match(j.notice, /Daily limit reached for Pro \(2 questions a day\)/);
  const other = scripted("The records do not say."); e.AI = other;
  await worker.fetch(post({ message: "q", model: "pro" }, { "cf-connecting-ip": "8.8.8.8" }), e);
  assert.equal(other.calls[0].model, "m-pro", "limits are per visitor");
  const unknown = scripted("The records do not say."); e.AI = unknown;
  await worker.fetch(post({ message: "q", model: "made-up" }), e);
  assert.equal(unknown.calls[0].model, "m-one", "unknown choice uses the default");
});

test("a thinking model's hidden reasoning chunks keep it alive past the first-token timeout", async () => {
  const chunks = (n) => new ReadableStream({ async start(c) {
    for (let i = 0; i < n; i++) { await new Promise((r) => setTimeout(r, 60)); c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"reasoning_content":"hmm"}}]}\n\n')); }
    c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Answer"}}]}\n\n')); c.close(); } });
  const r = await chat({ AI: { run: async () => chunks(6) }, CHAT_MODELS: "thinker" }, [], { firstTokenMs: 150, onText: () => {} });
  assert.equal(r.text, "Answer");
});

test("aiFailure explains the Workers AI daily limit and keeps the raw reason otherwise", () => {
  const now = Date.parse("2026-12-03T21:10:00Z");
  const q = aiFailure(new Error("All models failed. @cf/meta/llama-3.3-70b-instruct-fp8-fast: 4006: you have used up your daily free allocation of 10,000 neurons"), "fallback", now);
  assert.equal(q.code, "ai_daily_limit");
  assert.match(q.error, /midnight UTC, in about 2h 50m/);
  assert.match(q.detail, /4006/);
  const other = aiFailure(new Error("All models failed. x: timed out"), "fallback", now);
  assert.equal(other.error, "fallback");
  assert.equal(other.code, undefined);
  assert.match(other.detail, /timed out/);
});

import { weekStart, msToNextWeek, weeklyLimit } from "../src/models.js";

test("weekly token allowance: counts model tokens per visitor, then blocks with a clear message", async () => {
  resetQuotas();
  const e = env(null, { WEEKLY_TOKEN_LIMIT: "3000" });
  const ask = async (ip) => {
    const ai = scripted(() => ({ response: "The records do not say.", usage: { total_tokens: 1200 } })); e.AI = ai;
    const r = await worker.fetch(post({ message: "q" }, { "cf-connecting-ip": ip }), e);
    return { r, j: await r.json(), calls: ai.calls.length };
  };
  let a = await ask("5.5.5.5");
  assert.equal(a.r.status, 200); assert.equal(a.j.tokens_left, 1800);
  a = await ask("5.5.5.5");
  assert.equal(a.j.tokens_left, 600);
  a = await ask("5.5.5.5"); // still under the cap when asked, so it runs and goes over
  assert.equal(a.r.status, 200); assert.equal(a.j.tokens_left, 0);
  a = await ask("5.5.5.5");
  assert.equal(a.r.status, 429); assert.equal(a.calls, 0, "no model call once over");
  assert.equal(a.j.code, "weekly_limit");
  assert.match(a.j.error, /this week's AI allowance \(3,000 tokens per visitor\)\. It resets Monday 00:00 UTC, in \d/);
  assert.equal((await ask("6.6.6.6")).r.status, 200, "per visitor");
});

test("weekly token allowance: estimates tokens when the model reports none, and 0 turns it off", async () => {
  resetQuotas();
  const e = env(scripted("The records do not say."));
  const j = await (await worker.fetch(post({ message: "q" }, { "cf-connecting-ip": "7.7.7.7" }), e)).json();
  assert.ok(j.tokens_left < 10_000 && j.tokens_left > 5_000, String(j.tokens_left));
  const off = await (await worker.fetch(post({ message: "q" }, { "cf-connecting-ip": "7.7.7.8" }), env(scripted("The records do not say."), { WEEKLY_TOKEN_LIMIT: "0" }))).json();
  assert.equal(off.tokens_left, undefined);
  assert.equal(weeklyLimit({}), 10_000); assert.equal(weeklyLimit({ WEEKLY_TOKEN_LIMIT: "0" }), 0);
  const thu = Date.parse("2026-12-03T21:00:00Z");
  assert.equal(new Date(weekStart(thu)).toISOString(), "2026-11-30T00:00:00.000Z");
  assert.equal(msToNextWeek(thu), Date.parse("2026-12-07T00:00:00Z") - thu);
});
