// Agentic investigation: "investigate <facility or company>".
//
//   1. RESOLVE  the target (a facility or a whole corporate family) from the data, no AI.
//   2. PLAN     the model picks which lookups to run and says why, as a JSON list of steps.
//               A missing or unusable plan falls back to a sensible default, so a run never stalls.
//   3. EXECUTE  every step against the existing analyst tools, streaming each step's progress.
//   4. REFLECT  the model reads the findings and may ask for up to 2 follow-up lookups.
//   5. REPORT   the model writes a cited report from the tool results only. Checked by verify.js.
//               If every model fails, a plain report is built from the findings instead.
//
// Every number in the report comes from a tool result. Free models only; each round has a time limit.
import { chat } from "./llm.js";
import { answerStreamer, parseToolCalls } from "./agent.js";
import { companiesOf, money, runTool, TOOLS, satelliteUrl } from "./tools.js";
import { checkAnswer, NO_ANSWER } from "./verify.js";

// Tools the planner may use. Navigation tools are left out: the page actions are added at the end.
export const DATA_TOOLS = ["facility_detail", "find_facilities", "aggregate", "search_documents", "revenue_vs_fines", "representatives", "comment_periods"];
const MAX_STEPS = 7;
const FACILITY_TOOLS = new Set(["facility_detail", "representatives", "comment_periods"]);
const MAX_FOLLOWUPS = 2;
const STEP_MS = 15_000;
// The browser waits 150s for an investigation; finish well before that.
const BUDGET_MS = 110_000;

const lc = (s) => String(s ?? "").toLowerCase();
const words = (s) => lc(s).replace(/'s\b/g, "").split(/[^a-z0-9]+/).filter((w) => w.length > 1);
// Words that say nothing about which facility is meant.
const GENERIC = new Set(["the", "of", "and", "in", "at", "for", "on", "investigate", "investigation", "into", "about", "report", "company", "companies",
  "corp", "corporation", "inc", "llc", "lp", "co", "usa", "us", "chemical", "chemicals", "plant", "plants", "refinery", "refining", "facility",
  "facilities", "site", "complex", "works", "oil", "petroleum", "petrochemical", "operations", "its", "their", "all"]);

function companyFor(meta, tokens) {
  const list = meta.companies || [];
  for (const c of list) {
    const key = lc(c.key), name = lc(c.name).replace(/[^a-z0-9]/g, "");
    const hit = tokens.filter((t) => t.length >= 3 && (key.startsWith(t) || name.startsWith(t) || (t.length >= 4 && (key.includes(t) || name.includes(t)))));
    if (hit.length) return { company: c, tokens: hit };
  }
  return null;
}

/**
 * What the visitor wants investigated. Returns
 *   { kind: "facility", facility, company?, others: [facility] }   or
 *   { kind: "company", company }                                  or
 *   { kind: "none", suggestions: [facility] }.
 * selectedId: the facility on screen, for "investigate this".
 */
export function resolveTarget(data, raw, selectedId) {
  const q = String(raw || "").trim();
  if (/^(this|it|this (facility|plant|site|one)|here)?$/i.test(q) && selectedId && data.byId.has(String(selectedId))) {
    return { kind: "facility", facility: data.byId.get(String(selectedId)), others: [] };
  }
  const id = q.match(/\b\d{12}\b/)?.[0];
  if (id && data.byId.has(id)) return { kind: "facility", facility: data.byId.get(id), others: [] };
  const tokens = words(q);
  const co = companyFor(data.meta, tokens);
  const rest = tokens.filter((t) => !co?.tokens.includes(t));
  const distinctive = rest.filter((t) => !GENERIC.has(t));
  const pool = co ? data.facilities.filter((f) => companiesOf(f).includes(co.company.key)) : data.facilities;
  if (distinctive.length) {
    const scored = pool.map((f) => {
      const hay = words(`${f.name} ${f.city || ""} ${f.entity || ""}`);
      const hit = (t) => hay.some((h) => h === t || (t.length >= 4 && h.startsWith(t)));
      const d = distinctive.filter(hit).length;
      return { f, d, s: d * 10 + rest.filter(hit).length };
    }).filter((x) => x.d > 0).sort((a, b) => b.s - a.s || b.f.pen - a.f.pen);
    // Every distinctive word must match, otherwise "Exxon Baytown" could land on any Exxon plant.
    const full = scored.filter((x) => x.d === distinctive.length);
    if (full.length) return { kind: "facility", facility: full[0].f, company: co?.company, others: full.slice(1, 5).map((x) => x.f) };
    if (!co) return { kind: "none", suggestions: scored.slice(0, 5).map((x) => x.f) };
  }
  if (co) return { kind: "company", company: co.company };
  return { kind: "none", suggestions: [] };
}

export const targetName = (t) => (t.kind === "facility" ? t.facility.name : t.kind === "company" ? t.company.name : "");

/** The plan used when the model's plan is missing or unusable. Also the floor every plan must cover. */
export function defaultPlan(t, data) {
  if (t.kind === "facility") {
    const f = t.facility, co = t.company?.key || companiesOf(f)[0];
    const coName = (data.meta.companies || []).find((c) => c.key === co)?.name || co;
    return [
      { tool: "facility_detail", args: { id: f.id }, why: "Pull the EPA compliance record and the corporate link evidence." },
      { tool: "find_facilities", args: { company: co, state: f.state, sort_by: "penalties", limit: 5 }, why: `Compare it with other ${coName} sites in ${f.state || "the same state"}.` },
      { tool: "revenue_vs_fines", args: { company: co }, why: "Put the penalties next to the parent company's revenue." },
      { tool: "search_documents", args: { query: `${coName} ${f.city || ""} environmental proceedings`.replace(/\s+/g, " ").trim() }, why: "Check 10-K filings and EPA records for related proceedings." },
      { tool: "representatives", args: { id: f.id }, why: "Find the elected officials who represent this site." },
      { tool: "comment_periods", args: { id: f.id }, why: "Look for open public comment periods the public can join." },
    ];
  }
  const co = t.company.key, top = data.facilities.filter((f) => companiesOf(f).includes(co)).sort((a, b) => b.pen - a.pen)[0];
  return [
    { tool: "aggregate", args: { group_by: "tier", company: co }, why: "Size the corporate family by link confidence." },
    { tool: "find_facilities", args: { company: co, sort_by: "penalties", limit: 8 }, why: "Find the facilities with the most agency-reported penalties." },
    { tool: "aggregate", args: { group_by: "state", company: co, limit: 8 }, why: "See where the penalties are concentrated." },
    { tool: "revenue_vs_fines", args: { company: co }, why: "Compare penalties with the parent company's revenue." },
    { tool: "search_documents", args: { query: `${t.company.name} environmental legal proceedings`, doc_type: "10-K" }, why: "Read what the company's 10-K says about environmental proceedings." },
    ...(top ? [{ tool: "representatives", args: { id: top.id }, why: `Find who represents the site with the most penalties (${top.name}).` }] : []),
  ];
}

const keyOf = (s) => `${s.tool}:${JSON.stringify(Object.entries(s.args || {}).sort())}`;

// A JSON list of steps in the model's reply: [{"tool":..,"args":{..},"why":".."}]. Falls back to <tool> lines.
export function parsePlan(text) {
  const t = String(text || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/```(?:json)?/g, "");
  const out = [];
  const a = t.indexOf("["), b = t.lastIndexOf("]");
  if (a >= 0 && b > a) {
    try {
      const list = JSON.parse(t.slice(a, b + 1));
      if (Array.isArray(list)) for (const s of list) {
        if (!s || typeof s !== "object") continue;
        const tool = String(s.tool || s.name || "");
        let args = s.args ?? s.arguments ?? {};
        if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = {}; } }
        out.push({ tool, args: args && typeof args === "object" && !Array.isArray(args) ? args : {}, why: String(s.why || s.reason || "").slice(0, 160) });
      }
    } catch { /* not JSON: try tool lines below */ }
  }
  if (!out.length) for (const c of parseToolCalls(t, Object.keys(TOOLS), MAX_STEPS)) out.push({ tool: c.name, args: c.args, why: "" });
  return out;
}

/** Keeps the model's steps that use real data tools, drops duplicates, and adds any essential step it forgot. */
export function finalPlan(steps, t, data) {
  const base = defaultPlan(t, data);
  // Lookups about "the facility" always use the resolved RegistryID: models often pass a partial name,
  // which can match several plants.
  const pin = (s) => (t.kind === "facility" && FACILITY_TOOLS.has(s.tool) && !data.byId.has(String(s.args?.id ?? "")) ? { ...s, args: { ...s.args, id: t.facility.id } } : s);
  const ok = (steps || []).filter((s) => DATA_TOOLS.includes(s.tool)).map(pin);
  const seen = new Set(), out = [];
  const add = (s) => { const k = keyOf(s); if (!seen.has(k) && out.length < MAX_STEPS) { seen.add(k); out.push({ ...s, why: s.why || base.find((b) => b.tool === s.tool)?.why || "" }); } };
  // The essentials come first so a long plan cannot crowd them out.
  const must = t.kind === "facility" ? ["facility_detail", "revenue_vs_fines", "representatives"] : ["aggregate", "find_facilities", "revenue_vs_fines"];
  for (const name of must) add(ok.find((s) => s.tool === name) || base.find((s) => s.tool === name));
  for (const s of ok) add(s);
  // No usable plan: run the whole default plan. A thin plan is topped up to at least 5 lookups.
  for (const s of base) if (!ok.length || out.length < 5) add(s);
  return { steps: out, planned: ok.length > 0 };
}

const targetLine = (t, data) => {
  if (t.kind === "facility") {
    const f = t.facility;
    return `FACILITY ${f.name}, RegistryID ${f.id}, ${[f.city, f.state].filter(Boolean).join(", ")}, company key ${companiesOf(f).join("+")}, link tier ${f.tier}.`;
  }
  return `COMPANY ${t.company.name} (company key "${t.company.key}", ${t.company.facilities ?? data.facilities.filter((f) => companiesOf(f).includes(t.company.key)).length} facilities).`;
};

const RULES = `Rules: never state numbers, names or facts from memory; use only the tool results. Penalties and violations are agency-reported and may be alleged, pending, appealed or settled: never say a company is guilty. Never add penalties across link tiers. Cite tool results with their [n] numbers.`;

function planPrompt(t, data) {
  return `You are the lead investigator for an open-source-intelligence tracker of EPA-regulated petrochemical facilities and their parent companies.
TARGET: ${targetLine(t, data)}
Plan an investigation of the target with 4 to ${MAX_STEPS} lookups. Available tools:
${DATA_TOOLS.map((n) => "- " + TOOLS[n].doc).join("\n")}
Reply with ONLY a JSON list, no other text, like:
[{"tool":"facility_detail","args":{"id":"110000000000"},"why":"pull the compliance record"},{"tool":"revenue_vs_fines","args":{"company":"dow"},"why":"compare fines with revenue"}]
Each "why" is one short sentence a member of the public would understand.`;
}

function reflectPrompt(t, data, findings) {
  return `${targetLine(t, data)}
FINDINGS SO FAR:
${findings}
Is one important question about the target still unanswered that ONE OR TWO more lookups could answer (for example a 10-K passage about a specific violation, or another facility that stands out)? If yes, reply with ONLY tool lines:
<tool>{"name":"search_documents","args":{"query":"..."}}</tool>
Valid tools: ${DATA_TOOLS.join(", ")}. If the findings are enough, reply exactly: DONE`;
}

function reportPrompt(t, data, findings) {
  const name = targetName(t);
  return `You are writing an investigation report for the public about ${name}. ${targetLine(t, data)}
${RULES}
Write the report in Markdown with these sections, in this order, each starting with "## ":
## Summary (3-4 sentences with the most important findings)
## Compliance record
## How sure is the corporate link? (explain the link tier in plain words)
## Fines compared with revenue
## Who is accountable (elected officials, if found)
## How to take action (open comment periods with links, if found; otherwise say none were found)
## Open questions (what the records cannot tell us)
Use "- " bullet points where it helps. Use only URLs that appear in the findings. Keep it under 450 words.
FINDINGS:
${findings}`;
}

const firstLine = (text) => String(text || "").split("\n").find((l) => l.trim())?.replace(/^\[\d+\]\s*/, "").slice(0, 160) || "";

function withTimeout(p, ms, what) {
  let timer;
  return Promise.race([Promise.resolve(p), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} took longer than ${Math.round(ms / 1000)}s`)), ms); })])
    .finally(() => clearTimeout(timer));
}

/** The report written without a model, from the findings, so the visitor always gets something. */
export function plainReport(t, steps) {
  const done = steps.filter((s) => s.ok);
  return `## Summary\nThe AI writer was unavailable, so this report lists the findings exactly as the lookups returned them. ` +
    `${done.length} of ${steps.length} lookups succeeded for ${targetName(t)}.\n\n` +
    done.map((s) => `## ${s.title}\n${s.text.split("\n").slice(0, 12).map((l) => (l.trim() ? (l.startsWith("[") ? l : `- ${l}`) : "")).join("\n")}`).join("\n\n") +
    `\n\n## Open questions\n- Penalties are agency-reported and may be alleged, pending, appealed or settled.\n- Corporate links are name matches unless the tier says otherwise; check the link tier before drawing conclusions.`;
}

const TITLES = { facility_detail: "Facility record", find_facilities: "Related facilities", aggregate: "Totals", search_documents: "Filings and records",
  revenue_vs_fines: "Fines compared with revenue", representatives: "Elected officials", comment_periods: "Open comment periods" };

/** Facts shown in a box at the top of the report. Straight from the data, never from the model. */
export function factBox(t, data) {
  if (t.kind === "facility") {
    const f = t.facility;
    return [["Registry ID", f.id], ["Location", [f.city, f.state].filter(Boolean).join(", ") || "n/a"], ["Company", companiesOf(f).map((k) => (data.meta.companies || []).find((c) => c.key === k)?.name || k).join(", ")],
      ["Link tier", f.tier + (f.review ? " (needs review)" : "")], ["Penalties (agency-reported)", money(f.pen)], ["Formal actions", String(f.actions ?? 0)],
      ["Inspections", String(f.insp ?? 0)], ["Compliance status", f.status || "n/a"]];
  }
  const list = data.facilities.filter((f) => companiesOf(f).includes(t.company.key));
  const tiers = {};
  for (const f of list) { tiers[f.tier] ||= { n: 0, pen: 0 }; tiers[f.tier].n++; tiers[f.tier].pen += f.pen; }
  return [["Facilities", String(list.length)], ...Object.entries(tiers).sort((a, b) => b[1].pen - a[1].pen).map(([k, v]) => [`Penalties, ${k} (${v.n} sites)`, money(v.pen)])];
}

/**
 * Runs an investigation. emit(event) streams progress:
 *   {type:"target", kind, name, id?}  {type:"plan", steps:[{n, tool, args, why}], planned}
 *   {type:"step", n, state:"running"|"done"|"failed", summary?}  {type:"status", text}  {type:"delta", text}  {type:"reset"}
 */
export async function runInvestigation(env, data, query, { emit = () => {}, civic, screen, models, maxTokens = 1400, roundMs = 35_000 } = {}) {
  const started = Date.now();
  const left = () => BUDGET_MS - (Date.now() - started);
  const t = resolveTarget(data, query, screen?.selected);
  if (t.kind === "none") {
    const sug = t.suggestions.map((f) => `- \`investigate ${f.id}\` ${f.name} (${[f.city, f.state].filter(Boolean).join(", ")})`).join("\n");
    return { kind: "none", report: `I could not find a facility or company matching "${String(query).slice(0, 80)}". Try a company name (for example \`investigate ExxonMobil\`) or a facility name or RegistryID.${sug ? `\n\nClosest facilities:\n${sug}` : ""}`,
      sources: [], actions: [], warnings: [], steps: [], model: "", ms: Date.now() - started };
  }
  const name = targetName(t);
  emit({ type: "target", kind: t.kind, name, id: t.facility?.id, others: (t.others || []).map((f) => ({ id: f.id, name: f.name })) });
  const ctx = { sources: [], actions: [], toolsUsed: [], corpus: [], civic };
  let model = "";

  // 2. PLAN
  emit({ type: "status", text: "planning the investigation" });
  let proposed = [];
  try {
    const res = await chat(env, [{ role: "system", content: planPrompt(t, data) }, { role: "user", content: `Plan the investigation of ${name}.` }],
      { timeoutMs: Math.min(roundMs, 25_000), maxTokens: Math.max(600, Math.min(maxTokens, 2500)), models });
    model = res.model;
    proposed = parsePlan(res.text);
  } catch (e) { console.error("investigation plan failed", e?.message); }
  const { steps: planSteps, planned } = finalPlan(proposed, t, data);
  const steps = planSteps.map((s, i) => ({ n: i + 1, ...s, title: TITLES[s.tool] || s.tool }));
  emit({ type: "plan", planned, steps: steps.map(({ n, tool, args, why }) => ({ n, tool, args, why })) });

  // 3. EXECUTE (in parallel; each step reports when it finishes)
  const exec = async (s) => {
    emit({ type: "step", n: s.n, state: "running" });
    try {
      const r = await withTimeout(runTool(s.tool, s.args, data, ctx), STEP_MS, s.tool);
      s.text = r.text; s.ok = !/^(Tool \w+ failed|Unknown tool|No facility found)/.test(r.text);
    } catch (e) { s.text = String(e?.message || e); s.ok = false; }
    ctx.toolsUsed.push(s.tool); ctx.corpus.push(s.text);
    s.summary = firstLine(s.text);
    emit({ type: "step", n: s.n, state: s.ok ? "done" : "failed", summary: s.summary });
  };
  await Promise.all(steps.map(exec));
  const findings = () => steps.map((s) => `<result step="${s.n}" tool="${s.tool}">\n${s.text}\n</result>`).join("\n");

  // 4. REFLECT: the model may ask for a couple of follow-up lookups.
  if (left() > 50_000) {
    emit({ type: "status", text: "reviewing the findings" });
    try {
      const res = await chat(env, [{ role: "system", content: `You review an investigation in progress. ${RULES}` }, { role: "user", content: reflectPrompt(t, data, findings().slice(0, 9000)) }],
        { timeoutMs: Math.min(roundMs, 20_000), maxTokens: Math.max(400, Math.min(maxTokens, 2000)), models });
      model = res.model;
      const seen = new Set(steps.map(keyOf));
      const more = /^\s*DONE\b/i.test(res.text) ? [] : parseToolCalls(res.text, DATA_TOOLS).map((c) => ({ tool: c.name, args: c.args }))
        .filter((s) => DATA_TOOLS.includes(s.tool)).filter((s) => { const k = keyOf(s); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, MAX_FOLLOWUPS);
      if (more.length) {
        const extra = more.map((s, i) => ({ n: steps.length + i + 1, ...s, why: "Follow-up chosen by the AI after reading the first findings.", title: TITLES[s.tool] || s.tool, followup: true }));
        steps.push(...extra);
        emit({ type: "plan", planned, followup: true, steps: extra.map(({ n, tool, args, why }) => ({ n, tool, args, why })) });
        await Promise.all(extra.map(exec));
      }
    } catch (e) { console.error("investigation review failed", e?.message); }
  }

  // 5. REPORT
  emit({ type: "status", text: "writing the report" });
  let report = "", written = false, streamer = null;
  if (left() > 12_000) {
    streamer = answerStreamer(emit);
    try {
      const res = await chat(env, [{ role: "system", content: `You write careful, plain-language investigation reports. ${RULES}` }, { role: "user", content: reportPrompt(t, data, findings().slice(0, 14000)) }],
        { timeoutMs: Math.min(60_000, left() - 4_000), maxTokens: Math.max(1000, maxTokens), models, onText: (p) => streamer.push(p) });
      model = res.model;
      report = res.text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<\/?tool>/gi, "").trim();
      if (res.partial) report += "\n\n(The AI ran out of time, so this report may be cut short.)";
      written = report.length > 20 && report.replace(/\.$/, "") !== NO_ANSWER.replace(/\.$/, "");
    } catch (e) { console.error("investigation report failed", e?.message); }
  }
  if (!written) { if (streamer?.streamed) emit({ type: "reset" }); report = plainReport(t, steps); }

  const warnings = written ? checkAnswer(report, { sources: ctx.sources, corpus: ctx.corpus.join("\n"), facilityIds: new Set(data.byId.keys()), toolsUsed: ctx.toolsUsed }) : [];
  // Page actions: highlight the target on the map and open it, instead of every tab the tools opened.
  const actions = ctx.actions.filter((a) => a.type === "link");
  if (t.kind === "facility") {
    const f = t.facility;
    if (f.lat != null) {
      actions.unshift({ type: "map", ids: [f.id], label: f.name });
      actions.push({ type: "image", url: satelliteUrl(f), alt: `Aerial view near ${f.name}`, caption: `Aerial view${f.geo === "zip" ? ` around the ZIP ${f.zip} centroid (approximate)` : ""}. Imagery: Esri, Maxar, Earthstar Geographics` });
    }
    actions.push({ type: "open", id: f.id, tab: "overview" });
  } else {
    const top = data.facilities.filter((f) => companiesOf(f).includes(t.company.key) && f.lat != null).sort((a, b) => b.pen - a.pen).slice(0, 25);
    if (top.length) actions.unshift({ type: "map", ids: top.map((f) => f.id), label: `${t.company.name}: top ${top.length} by penalties` });
  }
  const image = t.kind === "facility" && t.facility.lat != null ? satelliteUrl(t.facility) : null;
  return {
    kind: t.kind, target: { kind: t.kind, name, id: t.facility?.id || null, company: t.company?.key || (t.facility ? companiesOf(t.facility)[0] : null) },
    others: (t.others || []).map((f) => ({ id: f.id, name: f.name })),
    report, written, planned, facts: factBox(t, data), image,
    steps: steps.map(({ n, tool, args, why, ok, summary, followup }) => ({ n, tool, args, why, ok: !!ok, summary, ...(followup ? { followup } : {}) })),
    sources: ctx.sources, actions, warnings, model, ms: Date.now() - started, generated_at: new Date().toISOString(),
  };
}
