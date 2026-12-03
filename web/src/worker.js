// Cloudflare Worker: /api/chat (AI analyst), /api/investigate (agentic investigation report), /api/civic (representatives + comment periods), /api/export.csv, /api/health. Everything else is static.
import { runAgent } from "./agent.js";
import { resolveTarget, runInvestigation } from "./investigate.js";
import { civicFor } from "./civic.js";
import { loadData } from "./data.js";
import { addWeekUse, chainFor, modelOptions, remaining, take, weeklyLimit, weeklyLimitError, weekUsed } from "./models.js";
import { facilitiesToCsv, filterFacilities } from "./tools.js";

const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });

// Soft per-isolate limiter. For real protection also add a Cloudflare rate-limiting rule on /api/chat (see DEPLOY.md).
const hits = new Map();
/** The error a visitor sees when the AI fails. Workers AI answers 4006 once the account's free daily
 * allowance (10,000 neurons, shared by every Worker and API token on the account) is used up; that gets
 * a plain message with the reset time. `detail` always carries the raw reason so it can be shown. */
export function aiFailure(e, fallback, now = Date.now()) {
  const detail = String(e?.message || e).slice(0, 400);
  if (/\b4006\b|daily free allocation|neurons/i.test(detail)) {
    const mins = Math.max(1, Math.ceil((86_400_000 - (now % 86_400_000)) / 60_000));
    const wait = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
    return { error: `The free daily AI allowance (10,000 neurons for the whole Cloudflare account) is used up. The AI comes back at midnight UTC, in about ${wait}. The map and tables still work.`, code: "ai_daily_limit", detail };
  }
  return { error: fallback, detail };
}

/** The weekly token allowance for one AI request. check() answers whether the visitor still has some;
 * env is the Worker env with a token meter that llm.js fills; charge() records the tokens used and
 * returns { tokens_left } for the reply. Does nothing when WEEKLY_TOKEN_LIMIT is 0. */
async function allowance(env, ip, origin) {
  const limit = weeklyLimit(env);
  if (!limit) return { over: null, env, charge: async () => ({}) };
  const used = await weekUsed(ip, origin);
  const meter = { tokens: 0 };
  let charged = false;
  return { over: used >= limit ? weeklyLimitError(limit) : null, env: { ...env, METER: meter },
    charge: async () => {
      if (!charged) { charged = true; await addWeekUse(ip, origin, meter.tokens); }
      return { tokens_left: Math.max(0, limit - used - meter.tokens) };
    } };
}

export function limited(ip, now = Date.now(), max = 15, windowMs = 60_000) {
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > max;
}

function sameOrigin(req, url) {
  const o = req.headers.get("origin");
  if (!o) return true;
  try { return new URL(o).host === url.host; } catch { return false; }
}

function cleanHistory(h) {
  if (!Array.isArray(h)) return [];
  return h.filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-6).map((m) => ({ role: m.role, content: m.content.slice(0, 1500) }));
}

// Answers to the same first question (no history, nothing selected) are reused for an hour, so the
// suggestion buttons and common questions come back instantly. The key changes with the data and models.
const ANSWER_TTL = 3600;
async function answerKey(url, chain, data, message) {
  const raw = `${chain.join(",")}|${data.meta.generated_at || ""}|${message.toLowerCase().replace(/\s+/g, " ")}`;
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`${url.origin}/api/_answer/${hash}`);
}

async function chat(req, env, url, exec) {
  if (!sameOrigin(req, url)) return json({ error: "Cross-origin requests are not allowed." }, 403);
  if (limited(req.headers.get("cf-connecting-ip") || "anon")) return json({ error: "Too many requests. Wait a minute and try again." }, 429);
  const raw = await req.text();
  if (raw.length > 12_000) return json({ error: "Request too large." }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: "Invalid JSON." }, 400); }
  const message = typeof body.message === "string" ? body.message.trim().slice(0, 800) : "";
  if (!message) return json({ error: "Empty message." }, 400);
  const history = cleanHistory(body.history);
  const screen = body.screen && typeof body.screen === "object" ? body.screen : null;
  let data;
  try { data = await loadData(env, req.url); } catch (e) { return json({ error: "Data files could not be loaded.", detail: String(e?.message || e).slice(0, 300) }, 500); }
  const civic = (f) => cachedCivic(f, data, env, url, exec);
  // Model picker: the visitor's choice, or the default (first) option. Over its daily limit, the
  // question still gets answered with the default and a notice says why.
  const ip = req.headers.get("cf-connecting-ip") || "anon";
  const options = modelOptions(env);
  let option = options.find((o) => o.id === body.model) || options[0], notice = "";
  const cache = globalThis.caches?.default;
  // fresh: true skips the answer cache, so the evaluation run (eval/run.mjs) measures real answers and speed.
  const cacheable = cache && body.fresh !== true && !history.length && !(screen && (screen.selected || screen.q || screen.company || screen.state));
  let key = cacheable ? await answerKey(url, chainFor(option, env), data, message) : null;
  let hit = key ? await cache.match(key).then((r) => r && r.json()).catch(() => null) : null;
  // Weekly token allowance per visitor, checked before anything is used. Cached answers are free.
  const quota = await allowance(env, ip, url.origin);
  if (quota.over && !hit) return json(quota.over, 429);
  if (!hit && option !== options[0] && !(await take(option, ip, url.origin))) {
    notice = `Daily limit reached for ${option.label} (${option.daily_limit || option.site_daily_limit} questions a day). Answered with ${options[0].label} instead; it resets at midnight UTC.`;
    option = options[0];
    key = cacheable ? await answerKey(url, chainFor(option, env), data, message) : null;
    hit = key ? await cache.match(key).then((r) => r && r.json()).catch(() => null) : null;
  }
  if (quota.over && !hit) return json(quota.over, 429);
  const models = chainFor(option, env);
  const extra = { option: option.id, ...(notice ? { notice } : {}) };
  const run = { civic, screen, models, maxTokens: option.max_tokens, roundMs: option.round_seconds * 1000 };
  const save = (result) => {
    if (notice || !key || result.warnings?.length || !result.tools?.length) return;
    const put = cache.put(key, new Response(JSON.stringify({ ...result, cached: true }), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${ANSWER_TTL}` } }));
    exec?.waitUntil ? exec.waitUntil(put.catch(() => {})) : put.catch(() => {});
  };

  if (body.stream !== true) {
    if (hit) return json({ ...hit, ...extra });
    try {
      const result = await runAgent(quota.env, data, history, message, run);
      save(result);
      return json({ ...result, ...extra, ...(await quota.charge()) });
    } catch (e) {
      console.error("chat failed", e?.message);
      await quota.charge();
      return json(aiFailure(e, "The AI service is unavailable right now. The map and tables still work."), 502);
    }
  }

  // Streaming: newline-delimited JSON events, so the visitor sees progress and the answer as it is written.
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter(), enc = new TextEncoder();
  const emit = (ev) => w.write(enc.encode(JSON.stringify(ev) + "\n")).catch(() => {});
  const work = (async () => {
    try {
      if (hit) { await emit({ type: "done", ...hit, ...extra }); return; }
      const result = await runAgent(quota.env, data, history, message, { ...run, emit });
      save(result);
      await emit({ type: "done", ...result, ...extra, ...(await quota.charge()) });
    } catch (e) {
      console.error("chat failed", e?.message);
      await quota.charge();
      await emit({ type: "error", ...aiFailure(e, "The AI service is unavailable right now. The map and tables still work.") });
    } finally { await w.close().catch(() => {}); }
  })();
  exec?.waitUntil?.(work);
  return new Response(readable, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
}

// Agentic investigation of one facility or company: plan, run the tools, write a cited report.
// Streams the plan and every step as NDJSON. A finished report is cached for an hour per target,
// so repeating a demo is instant and does not use the free AI allowance again.
const INVESTIGATION_TTL = 3600;
async function investigate(req, env, url, exec) {
  if (!sameOrigin(req, url)) return json({ error: "Cross-origin requests are not allowed." }, 403);
  const ip = req.headers.get("cf-connecting-ip") || "anon";
  // An investigation costs about 4 model calls, so it has its own, tighter limit.
  if (limited("inv:" + ip, Date.now(), 4)) return json({ error: "Too many investigations. Wait a minute and try again." }, 429);
  const raw = await req.text();
  if (raw.length > 4_000) return json({ error: "Request too large." }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: "Invalid JSON." }, 400); }
  const target = typeof body.target === "string" ? body.target.trim().slice(0, 200) : "";
  const screen = body.screen && typeof body.screen === "object" ? body.screen : null;
  if (!target && !screen?.selected) return json({ error: "Say what to investigate, for example: investigate ExxonMobil Baytown." }, 400);
  let data;
  try { data = await loadData(env, req.url); } catch (e) { return json({ error: "Data files could not be loaded.", detail: String(e?.message || e).slice(0, 300) }, 500); }
  const civic = (f) => cachedCivic(f, data, env, url, exec);
  const options = modelOptions(env);
  let option = options.find((o) => o.id === body.model) || options[0], notice = "";
  const cache = globalThis.caches?.default;
  const t = resolveTarget(data, target, screen?.selected);
  const tkey = t.kind === "facility" ? `f:${t.facility.id}` : t.kind === "company" ? `c:${t.company.key}` : null;
  const keyFor = async (o) => (cache && tkey && body.fresh !== true ? answerKey(url, chainFor(o, env), data, `investigate|${tkey}`) : null);
  let key = await keyFor(option);
  let hit = key ? await cache.match(key).then((r) => r && r.json()).catch(() => null) : null;
  // Weekly token allowance per visitor, checked before anything is used. Cached answers are free.
  const quota = await allowance(env, ip, url.origin);
  if (quota.over && !hit) return json(quota.over, 429);
  if (!hit && option !== options[0] && !(await take(option, ip, url.origin))) {
    notice = `Daily limit reached for ${option.label}. Investigated with ${options[0].label} instead; it resets at midnight UTC.`;
    option = options[0];
    key = await keyFor(option);
    hit = key ? await cache.match(key).then((r) => r && r.json()).catch(() => null) : null;
  }
  if (quota.over && !hit) return json(quota.over, 429);
  const run = { civic, screen, models: chainFor(option, env), maxTokens: Math.max(1400, option.max_tokens), roundMs: option.round_seconds * 1000 };
  const extra = { option: option.id, ...(notice ? { notice } : {}) };
  const save = (result) => {
    if (!key || !result.written || result.warnings?.length) return;
    const put = cache.put(key, new Response(JSON.stringify({ ...result, cached: true }), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${INVESTIGATION_TTL}` } }));
    exec?.waitUntil ? exec.waitUntil(put.catch(() => {})) : put.catch(() => {});
  };
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter(), enc = new TextEncoder();
  const emit = (ev) => w.write(enc.encode(JSON.stringify(ev) + "\n")).catch(() => {});
  const work = (async () => {
    try {
      if (hit) {
        // Replay the plan and steps so the visitor still sees how the report was built.
        await emit({ type: "target", kind: hit.kind, name: hit.target?.name, id: hit.target?.id });
        await emit({ type: "plan", planned: hit.planned, steps: hit.steps });
        for (const s of hit.steps || []) await emit({ type: "step", n: s.n, state: s.ok ? "done" : "failed", summary: s.summary });
        await emit({ type: "done", ...hit, ...extra });
        return;
      }
      const result = await runInvestigation(quota.env, data, target, { ...run, emit });
      save(result);
      await emit({ type: "done", ...result, ...extra, ...(await quota.charge()) });
    } catch (e) {
      console.error("investigation failed", e?.message);
      await quota.charge();
      await emit({ type: "error", ...aiFailure(e, "The investigation could not finish. The map and tables still work.") });
    } finally { await w.close().catch(() => {}); }
  })();
  exec?.waitUntil?.(work);
  return new Response(readable, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
}

async function csv(req, env, url) {
  const data = await loadData(env, req.url);
  const args = Object.fromEntries(url.searchParams);
  const list = filterFacilities(data, args);
  return new Response(facilitiesToCsv(list), { headers: {
    "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="facilities.csv"',
    "x-rows": String(list.length), "cache-control": "no-store" } });
}

// Representatives + open comment periods for one facility. Cached at the edge for 6 hours because the
// upstream sources (Census, congress-legislators, Federal Register) are free public services.
// Shared by the dossier tabs and the analyst's representatives / comment_periods tools.
const civicKey = (url, id) => new Request(`${url.origin}/api/civic?id=${id}`);
async function cachedCivic(f, data, env, url, exec) {
  const cache = globalThis.caches?.default;
  const key = civicKey(url, f.id);
  if (cache) { const hit = await cache.match(key).catch(() => null); if (hit) return hit.json(); }
  const body = await civicFor(f, data.meta, env);
  if (cache) {
    const put = cache.put(key, json(body, 200, { "cache-control": "public, max-age=21600" })).catch(() => {});
    exec?.waitUntil ? exec.waitUntil(put) : await put;
  }
  return body;
}

async function civic(req, env, url, exec) {
  const id = String(url.searchParams.get("id") || "").trim();
  if (!/^\d{6,15}$/.test(id)) return json({ error: "Pass ?id=<RegistryID>." }, 400);
  const cache = globalThis.caches?.default;
  if (cache) { const hit = await cache.match(civicKey(url, id)); if (hit) return hit; }
  if (limited("civic:" + (req.headers.get("cf-connecting-ip") || "anon"), Date.now(), 40)) return json({ error: "Too many requests. Wait a minute and try again." }, 429);
  const data = await loadData(env, req.url);
  const f = data.byId.get(id);
  if (!f) return json({ error: "Unknown facility." }, 404);
  return json(await cachedCivic(f, data, env, url, exec), 200, { "cache-control": "public, max-age=21600" });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/api/chat") return req.method === "POST" ? await chat(req, env, url, ctx) : json({ error: "Use POST." }, 405, { allow: "POST" });
      if (url.pathname === "/api/investigate") return req.method === "POST" ? await investigate(req, env, url, ctx) : json({ error: "Use POST." }, 405, { allow: "POST" });
      if (url.pathname === "/api/models") {
        const ip = req.headers.get("cf-connecting-ip") || "anon";
        const options = await Promise.all(modelOptions(env).map(async (o) => ({ id: o.id, label: o.label, note: o.note, daily_limit: o.daily_limit || null,
          remaining: await remaining(o, ip, url.origin), models: chainFor(o, env).slice(0, 1) })));
        return json({ options });
      }
      if (url.pathname === "/api/civic") return await civic(req, env, url, ctx);
      if (url.pathname === "/api/export.csv") return await csv(req, env, url);
      if (url.pathname === "/api/health") { const d = await loadData(env, req.url); return json({ ok: true, ...d.meta.counts, models: env.CHAT_MODELS, ai_binding: !!env.AI,
        keys: { openstates: !!env.OPENSTATES_API_KEY, regulations_gov: !!env.REGULATIONS_GOV_API_KEY } }); }
      if (url.pathname.startsWith("/api/")) return json({ error: "Not found." }, 404);
    } catch (e) {
      return json({ error: "Server error.", detail: String(e?.message || e).slice(0, 300) }, 500);
    }
    return env.ASSETS.fetch(req);
  },
};
