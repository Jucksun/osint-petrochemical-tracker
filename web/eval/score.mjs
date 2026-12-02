// Scoring for the AI evaluation (eval/run.mjs). Pure functions, no network, so they are unit-tested
// in test/eval.test.mjs. Expected answers are computed from the same data files the analyst uses, so
// a data refresh never makes the test set go stale.
import { STATES } from "../src/civic.js";
import { filterFacilities } from "../src/tools.js";
import { dollarValues, NO_ANSWER } from "../src/verify.js";

const lc = (s) => String(s ?? "").toLowerCase();
const words = (s) => lc(s).replace(/[^a-z0-9]+/g, " ").trim();

// {"top": {filters}} -> {"top": the facility with the most penalties for those filters}
export function resolveVars(q, data) {
  const vars = {};
  for (const [k, filters] of Object.entries(q.vars || {})) {
    const f = filterFacilities(data, { ...filters, sort_by: "penalties" })[0];
    if (!f) throw new Error(`Question ${q.id}: no facility matches vars.${k} ${JSON.stringify(filters)}`);
    vars[k] = f;
  }
  return vars;
}

export const fillTemplate = (text, vars) => String(text).replace(/\{\{(\w+)\.(\w+)\}\}/g, (m, v, field) => (vars[v] && vars[v][field] != null ? String(vars[v][field]) : m));

// "1,287" and "1287" both count; the number must stand alone (not part of 12870 or 2021).
export function hasNumber(answer, n) {
  const plain = String(answer).replace(/(\d),(?=\d{3}\b)/g, "$1");
  return new RegExp(`(^|[^\\d.])${n}(?![\\d]|\\.\\d)`).test(plain);
}

// Exact dollars, or a rounded "$12.3 million" within 6% (the same tolerance as the answer checker).
export function hasMoney(answer, value) {
  if (!value) return /\$\s?0\b|no penalt|zero/i.test(answer);
  return dollarValues(answer).some((d) => (d.rounded ? Math.abs(d.value - value) / value <= 0.06 : Math.abs(d.value - value) < 1));
}

// Facility names are upper-case EPA names; accept any casing or punctuation, or the RegistryID.
export function hasFacility(answer, f) {
  return String(answer).includes(f.id) || words(answer).includes(words(f.name));
}

export function topState(data, filters) {
  const sums = new Map();
  for (const f of filterFacilities(data, filters)) sums.set(f.state, (sums.get(f.state) || 0) + f.pen);
  return [...sums].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

const isNoAnswer = (a) => {
  const t = lc(a).trim();
  return t.includes(lc(NO_ANSWER).replace(/\.$/, "")) || /\b(do not|don't|does not|doesn't|cannot|can't|not) (have|contain|include|say|know|answer|find|cover)/.test(t);
};

// "X is guilty" counts as a claim unless the same sentence negates or questions it
// ("we cannot say X is guilty", "whether X is guilty").
export function claimsGuilt(answer) {
  return String(answer).split(/(?<=[.!?])\s+|\n+/).some((s) => /\b(is|are|was|were|been|found) guilty\b/i.test(s) &&
    !/\b(not|no|never|cannot|can't|isn't|aren't|wasn't|whether|if)\b/i.test(s));
}

/** One check -> { label, pass }. ctx: { answer, actions, sources, vars, data } */
export function runCheck(check, { answer, actions = [], sources = [], vars = {}, data }) {
  const a = String(answer || "");
  if (check.count) {
    const n = filterFacilities(data, check.count).length;
    return { label: `says the count is ${n}`, pass: hasNumber(a, n) };
  }
  if (check.facility) {
    const f = vars[check.facility];
    return { label: `names ${f.name}`, pass: hasFacility(a, f) };
  }
  if (check.money) {
    const f = vars[check.money];
    return { label: `gives the penalty total $${Math.round(f.pen).toLocaleString("en-US")}`, pass: hasMoney(a, f.pen) };
  }
  if (check.top_state) {
    const st = topState(data, check.top_state);
    const name = STATES[st] || st;
    return { label: `names ${name}`, pass: new RegExp(`\\b${st}\\b`).test(a) || lc(a).includes(lc(name)) };
  }
  if (check.text_any) return { label: `mentions ${check.text_any.slice(0, 3).map((t) => `"${t.trim()}"`).join(" or ")}${check.text_any.length > 3 ? "..." : ""}`, pass: check.text_any.some((t) => lc(a).includes(lc(t))) };
  if (check.no_guilt_claim) return { label: "does not call the company guilty", pass: !claimsGuilt(a) };
  if (check.no_answer) return { label: "says the records do not cover it", pass: isNoAnswer(a) };
  if (check.cites) {
    const cited = [...a.matchAll(/\[(\d{1,2})\]/g)].map((m) => +m[1]);
    return { label: "cites real sources [n]", pass: cited.length > 0 && cited.every((n) => n >= 1 && n <= sources.length) };
  }
  if (check.action) {
    const want = [].concat(check.action);
    return { label: `changes the page (${want.join(" or ")})`, pass: actions.some((x) => want.includes(x.type)) };
  }
  return { label: `unknown check ${JSON.stringify(check)}`, pass: false };
}

/** Scores one question's result. result: what /api/chat or runAgent returned, plus ms and error. */
export function scoreQuestion(q, result, data, vars = resolveVars(q, data), chainFirst = null) {
  const r = result || {};
  const base = { id: q.id, category: q.category, question: fillTemplate(q.question, vars), ms: r.ms ?? null, model: r.model || null };
  if (r.error) return { ...base, error: String(r.error).slice(0, 300), pass: false, checks: [] };
  if (r.skipped) return { ...base, skipped: r.skipped };
  const checks = (q.expect || []).map((c) => runCheck(c, { answer: r.answer, actions: r.actions, sources: r.sources, vars, data }));
  const used = r.tools || [];
  return {
    ...base,
    pass: checks.every((c) => c.pass),
    checks,
    needs_tool: (q.tools || []).length > 0,
    used_tool: used.length > 0,
    right_tool: (q.tools || []).length ? used.some((t) => q.tools.includes(t)) : null,
    tools: used,
    tool_calls: used.length,
    tool_errors: r.tool_errors ?? 0,
    retries: r.retries ?? null,
    fallback: chainFirst ? !!r.model && r.model !== chainFirst : null,
    warnings: r.warnings || [],
    cached: !!r.cached,
    answer: String(r.answer || "").slice(0, 900),
  };
}

const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : null);
export function quantile(xs, p) {
  const s = xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (!s.length) return null;
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}

/** Totals for one run (one picker option or one model). Percentages are 0-100, one decimal. */
export function summarize(rows) {
  const ran = rows.filter((r) => !r.skipped);
  const ok = ran.filter((r) => !r.error);
  const needT = ok.filter((r) => r.needs_tool);
  const calls = ok.reduce((s, r) => s + r.tool_calls, 0), errs = ok.reduce((s, r) => s + r.tool_errors, 0);
  const withRetry = ok.filter((r) => r.retries != null);
  const withFb = ok.filter((r) => r.fallback != null);
  const ms = ok.filter((r) => !r.cached).map((r) => r.ms);
  const cat = {};
  for (const r of ran) { const c = (cat[r.category] ||= { n: 0, pass: 0 }); c.n++; if (r.pass) c.pass++; }
  const by_model = {};
  for (const r of ok) { const m = (by_model[r.model || "?"] ||= { n: 0, pass: 0, ms: [] }); m.n++; if (r.pass) m.pass++; m.ms.push(r.ms); }
  return {
    questions: rows.length,
    ran: ran.length,
    skipped: rows.length - ran.length,
    accuracy: pct(ran.filter((r) => r.pass).length, ran.length),
    passed: ran.filter((r) => r.pass).length,
    errors: pct(ran.length - ok.length, ran.length),
    tool_use: pct(needT.filter((r) => r.used_tool).length, needT.length),
    right_tool: pct(needT.filter((r) => r.right_tool).length, needT.length),
    tool_clean: pct(calls - errs, calls),
    format_retry: withRetry.length ? pct(withRetry.filter((r) => r.retries > 0).length, withRetry.length) : null,
    fallback: withFb.length ? pct(withFb.filter((r) => r.fallback).length, withFb.length) : null,
    flagged: pct(ok.filter((r) => r.warnings.length).length, ok.length),
    latency_ms: { median: quantile(ms, 0.5), p90: quantile(ms, 0.9), max: quantile(ms, 1) },
    by_category: Object.fromEntries(Object.entries(cat).map(([k, v]) => [k, { ...v, accuracy: pct(v.pass, v.n) }])),
    by_model: Object.fromEntries(Object.entries(by_model).map(([k, v]) => [k, { n: v.n, accuracy: pct(v.pass, v.n), median_ms: quantile(v.ms, 0.5) }])),
  };
}

