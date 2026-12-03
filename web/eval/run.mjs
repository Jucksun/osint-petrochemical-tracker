#!/usr/bin/env node
// AI evaluation: asks the analyst every question in eval/questions.json, scores the answers and writes
// public/data/eval.json, which the "How well does the AI work?" page (public/eval.html) shows.
//
//   node eval/run.mjs                         # ask the live site, Fast option (no keys needed)
//   node eval/run.mjs --runs fast,thorough    # both picker options
//   node eval/run.mjs --target direct --runs all
//       # runs this folder's code against Workers AI directly, and also tests each model in CHAT_MODELS
//       # on its own. Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers AI permission).
//
// Other flags: --base <site url>  --only <question id,...>  --out <file>  --summary <markdown file>
//              --pause <seconds between questions>
// Usually run from GitHub: Actions tab > "Evaluate the AI" > Run workflow.
import { readFile, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent } from "../src/agent.js";
import { civicFor } from "../src/civic.js";
import { loadData } from "../src/data.js";
import { modelList } from "../src/llm.js";
import { chainFor, modelOptions } from "../src/models.js";
import { resolveVars, scoreQuestion, summarize } from "./score.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(HERE, "..");
const PUB = path.join(WEB, "public");
const HISTORY_KEEP = 30;

function args(argv) {
  const o = { target: "live", base: "https://petrochemicals.jacksonsobservatory.com", runs: "fast", out: path.join(PUB, "data/eval.json"), pause: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, "");
    if (k in o || ["only", "summary"].includes(k)) o[k] = argv[++i];
  }
  o.pause = o.pause != null ? Number(o.pause) : o.target === "live" ? 5 : 1;
  return o;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ASSETS = { async fetch(req) {
  try { return new Response(await readFile(path.join(PUB, new URL(req.url).pathname)), { headers: { "content-type": "application/json" } }); }
  catch { return new Response("not found", { status: 404 }); }
} };

// The [vars] values from wrangler.toml, so a direct run uses the same models as the site.
async function wranglerVars() {
  const toml = await readFile(path.join(WEB, "wrangler.toml"), "utf8");
  const vars = toml.split(/^\[vars\]\s*$/m)[1]?.split(/^\[/m)[0] || "";
  const out = {};
  for (const m of vars.matchAll(/^([A-Z_]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gm)) out[m[1]] = m[2] ?? m[3];
  return out;
}

// Workers AI over its REST API, shaped like the Worker's AI binding (env.AI.run).
function restAI(account, token) {
  return { async run(model, input) {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(input) });
    if (!res.ok) throw new Error(`Workers AI HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return input.stream ? res.body : (await res.json()).result;
  } };
}

// The Worker itself never answers /api/models with 403, so a 403 there comes from Cloudflare's bot
// protection in front of the site, which blocks GitHub's servers. Direct mode does not go through it.
const BLOCKED = (base) => `Cloudflare blocked the request to ${base} (HTTP 403). The site's bot protection stops GitHub's servers from asking it questions. ` +
  "Use direct mode instead: add the CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN repo secrets (steps at the top of .github/workflows/evaluate-ai.yml) and run the workflow again.";

/* ---------- the two ways to ask a question ---------- */

async function askLive(base, option, message) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const t0 = Date.now();
    let res;
    try {
      res = await fetch(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json", "user-agent": "petrochem-eval" },
        body: JSON.stringify({ message, model: option, fresh: true }), signal: AbortSignal.timeout(100_000) });
    } catch (e) { return { error: `request failed: ${e.message}` }; }
    const ms = Date.now() - t0;
    if (res.status === 429) { await sleep(30_000); continue; }
    if (res.status === 403 && !/json/.test(res.headers.get("content-type") || "")) return { error: "blocked by Cloudflare bot protection (HTTP 403)" };
    const j = await res.json().catch(() => ({ error: `HTTP ${res.status}, not JSON` }));
    if (!res.ok || j.error) return { error: j.error || `HTTP ${res.status}`, ms };
    if (j.notice && /limit/i.test(j.notice)) return { skipped: "daily limit for this option reached" };
    return { ...j, ms };
  }
  return { error: "rate limited (HTTP 429) three times" };
}

async function askDirect(env, data, run, message) {
  const t0 = Date.now();
  try {
    const r = await runAgent(env, data, [], message, { civic: (f) => civicFor(f, data.meta, env), models: run.chain, maxTokens: run.max_tokens, roundMs: run.round_seconds * 1000 });
    return { ...r, ms: Date.now() - t0 };
  } catch (e) { return { error: e.message, ms: Date.now() - t0 }; }
}

/* ---------- which runs ---------- */

async function plan(o, env) {
  const want = String(o.runs).split(",").map((s) => s.trim()).filter(Boolean);
  const all = want.includes("all");
  const runs = [];
  if (o.target === "live") {
    const res = await fetch(`${o.base}/api/models`, { headers: { "user-agent": "petrochem-eval" } }).catch((e) => ({ ok: false, statusText: e.message }));
    if (res.status === 403 || res.headers?.get?.("cf-mitigated")) throw new Error(BLOCKED(o.base));
    if (!res.ok) throw new Error(`Could not reach ${o.base}/api/models (${res.status || res.statusText}). Is the site up?`);
    for (const opt of (await res.json()).options) {
      if (all || want.includes(opt.id)) runs.push({ id: opt.id, kind: "option", label: opt.label, note: opt.note, chain: opt.models || [] });
    }
  } else {
    for (const opt of modelOptions(env)) {
      if (all || want.includes(opt.id)) runs.push({ id: opt.id, kind: "option", label: opt.label, note: opt.note, chain: chainFor(opt, env), max_tokens: opt.max_tokens, round_seconds: opt.round_seconds });
    }
    // Each model on its own, no fallback: the fairest model-vs-model comparison.
    for (const m of modelList(env.CHAT_MODELS)) {
      if (all || want.includes("models") || want.includes(m)) {
        const thinking = /glm|qwen|qwq|gpt-oss|deepseek-r1/i.test(m);
        runs.push({ id: m, kind: "model", label: m.split("/").pop(), note: "This model alone, no fallback.", chain: [m], max_tokens: thinking ? 2500 : 800, round_seconds: thinking ? 40 : 25 });
      }
    }
  }
  if (!runs.length) throw new Error(`No runs match --runs ${o.runs}.`);
  return runs;
}

/* ---------- report ---------- */

const fmt = (v, unit = "%") => (v == null ? "n/a" : `${v}${unit}`);
const sec = (ms) => (ms == null ? "n/a" : `${(ms / 1000).toFixed(1)}s`);

export function markdown(report) {
  const lines = [`### AI evaluation (${report.target}, ${report.questions} questions)`, "",
    "| Run | Accuracy | Used a tool | Right tool | Clean tool calls | Fallback | Format retries | Median | p90 |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|"];
  for (const r of report.runs) {
    const s = r.summary;
    lines.push(`| ${r.label} | **${fmt(s.accuracy)}** (${s.passed}/${s.ran}) | ${fmt(s.tool_use)} | ${fmt(s.right_tool)} | ${fmt(s.tool_clean)} | ${fmt(s.fallback)} | ${fmt(s.format_retry)} | ${sec(s.latency_ms.median)} | ${sec(s.latency_ms.p90)} |`);
  }
  for (const r of report.runs) {
    const misses = r.results.filter((q) => !q.skipped && !q.pass);
    if (!misses.length) continue;
    lines.push("", `**${r.label}: missed**`);
    for (const q of misses) lines.push(`- \`${q.id}\`: ${q.error ? `error: ${q.error}` : q.checks.filter((c) => !c.pass).map((c) => c.label).join("; ")}`);
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const o = args(process.argv.slice(2));
  const fileVars = await wranglerVars();
  const env = { ASSETS, ...fileVars, ...Object.fromEntries(["CHAT_MODELS", "MODEL_OPTIONS"].filter((k) => process.env[k]).map((k) => [k, process.env[k]])) };
  if (o.target === "direct") {
    if (!process.env.CLOUDFLARE_ACCOUNT_ID || !process.env.CLOUDFLARE_API_TOKEN) throw new Error("--target direct needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.");
    env.AI = restAI(process.env.CLOUDFLARE_ACCOUNT_ID, process.env.CLOUDFLARE_API_TOKEN);
    env.AI_GATEWAY = "";
    for (const k of ["OPENSTATES_API_KEY", "REGULATIONS_GOV_API_KEY"]) if (process.env[k]) env[k] = process.env[k];
  }
  const data = await loadData(env, "https://eval.local/");
  let questions = JSON.parse(await readFile(path.join(HERE, "questions.json"), "utf8")).questions;
  if (o.only) { const ids = o.only.split(","); questions = questions.filter((q) => ids.includes(q.id)); }
  const runs = await plan(o, env);
  console.log(`Evaluating ${runs.map((r) => r.label).join(", ")} on ${questions.length} questions (${o.target}${o.target === "live" ? ` ${o.base}` : ""}).`);

  for (const run of runs) {
    run.results = [];
    for (const q of questions) {
      const vars = resolveVars(q, data);
      const message = scoreQuestion(q, { skipped: "x" }, data, vars).question;
      const raw = o.target === "live" ? await askLive(o.base, run.id, message) : await askDirect(env, data, run, message);
      const row = scoreQuestion(q, raw, data, vars, run.chain[0] || null);
      run.results.push(row);
      console.log(`${run.label.padEnd(12)} ${row.skipped ? "SKIP" : row.pass ? "PASS" : "FAIL"} ${q.id.padEnd(24)} ${sec(row.ms).padStart(6)} ${row.model || ""}${row.error ? "  " + row.error : ""}`);
      await sleep(o.pause * 1000);
    }
    run.summary = summarize(run.results);
  }

  const prev = await readFile(o.out, "utf8").then(JSON.parse).catch(() => null);
  const report = {
    generated_at: new Date().toISOString(),
    target: o.target,
    site: o.target === "live" ? o.base : null,
    commit: process.env.GITHUB_SHA || null,
    run_url: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    data_generated_at: data.meta.generated_at || null,
    questions: questions.length,
    runs: runs.map(({ max_tokens, round_seconds, ...r }) => r),
  };
  // Runs not repeated this time are kept from the last report, so a Fast-only run does not erase Thorough.
  if (prev && !o.only) {
    for (const old of prev.runs || []) if (!report.runs.some((r) => r.id === old.id)) report.runs.push({ ...old, from_earlier: old.from_earlier || prev.generated_at });
  }
  report.history = [...(prev?.history || []), { at: report.generated_at, target: o.target,
    runs: Object.fromEntries(runs.map((r) => [r.id, { accuracy: r.summary.accuracy, median_ms: r.summary.latency_ms.median }])) }].slice(-HISTORY_KEEP);
  if (!o.only) await writeFile(o.out, JSON.stringify(report, null, 1) + "\n");
  const md = markdown({ ...report, runs: report.runs.filter((r) => !r.from_earlier) });
  console.log("\n" + md);
  if (o.summary) await appendFile(o.summary, md);
  if (o.only) console.log("(--only: results not saved)");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error("Evaluation failed:", e.message); process.exit(1); });
}
