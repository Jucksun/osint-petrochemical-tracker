// "How well does the AI work?" page. Reads data/eval.json (written by web/eval/run.mjs) and, when it
// exists, data/entity_eval.json (company matching accuracy). All text from the files goes in through
// textContent, never innerHTML, because answers are written by an AI.

const KPIS = [
  ["accuracy", "Accuracy", "questions fully right"],
  ["tool_use", "Used a tool", "looked up data when needed"],
  ["right_tool", "Right tool", "picked a tool that can answer"],
  ["tool_clean", "Clean tool calls", "ran without an error"],
  ["fallback", "Fallback", "answered by a backup model", true],
  ["format_retry", "Format retries", "had to be asked again", true],
  ["flagged", "Flagged", "answers the checker warned about", true],
];

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

const pct = (v) => (v == null ? "n/a" : `${Math.round(v)}%`);
export const secs = (ms) => (ms == null ? "n/a" : ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`);
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");
const meter = (v) => h("div", { class: "meter", "aria-hidden": "true" }, h("i", { style: `width:${Math.max(0, Math.min(100, v || 0))}%` }));
const status = (r) => (r.skipped ? h("span", { class: "skip" }, "- SKIP") : r.pass ? h("span", { class: "ok" }, "✓ PASS") : h("span", { class: "bad" }, "✗ FAIL"));

function kpis(run) {
  const s = run.summary;
  const tiles = [h("div", { class: "kpi hero" }, h("div", { class: "k" }, `Accuracy: ${run.label}`), h("div", { class: "v" }, pct(s.accuracy)),
    h("div", { class: "s" }, `${s.passed} of ${s.ran} questions fully right${s.skipped ? `, ${s.skipped} skipped` : ""}`), meter(s.accuracy))];
  for (const [key, label, sub, lowerIsBetter] of KPIS.slice(1)) {
    tiles.push(h("div", { class: "kpi" }, h("div", { class: "k" }, label), h("div", { class: "v" }, pct(s[key])), h("div", { class: "s" }, sub + (lowerIsBetter ? " (lower is better)" : "")),
      lowerIsBetter ? null : meter(s[key])));
  }
  tiles.push(h("div", { class: "kpi" }, h("div", { class: "k" }, "Typical wait"), h("div", { class: "v" }, secs(s.latency_ms.median)),
    h("div", { class: "s" }, `median; 9 in 10 under ${secs(s.latency_ms.p90)}`)));
  return tiles;
}

function compare(runs, selected, pick) {
  const head = ["Option or model", "Accuracy", "Used tool", "Right tool", "Clean calls", "Fallback", "Retries", "Median", "p90"];
  return h("div", { class: "wrap" }, h("table", { class: "tbl" },
    h("thead", {}, h("tr", {}, head.map((t, i) => h("th", { class: i ? null : "l", scope: "col" }, t)))),
    h("tbody", {}, runs.map((r) => {
      const s = r.summary;
      return h("tr", { class: r.id === selected ? "sel" : null },
        h("td", { class: "l" }, h("a", { href: "#", onclick: (e) => { e.preventDefault(); pick(r.id); } }, r.label),
          r.kind === "model" ? h("span", { class: "dim" }, " (alone)") : null, r.from_earlier ? h("div", { class: "dim" }, `from ${when(r.from_earlier)}`) : null),
        h("td", {}, h("b", {}, pct(s.accuracy))), h("td", {}, pct(s.tool_use)), h("td", {}, pct(s.right_tool)), h("td", {}, pct(s.tool_clean)),
        h("td", {}, pct(s.fallback)), h("td", {}, pct(s.format_retry)), h("td", {}, secs(s.latency_ms.median)), h("td", {}, secs(s.latency_ms.p90)));
    }))),
  h("p", { class: "dim" }, "\"Alone\" rows test one model with no backup, which is the fairest model-to-model comparison."));
}

function categories(run) {
  const rows = Object.entries(run.summary.by_category || {});
  if (!rows.length) return [h("p", { class: "dim" }, "No results.")];
  const models = Object.entries(run.summary.by_model || {});
  return [h("div", { class: "bars", role: "table", "aria-label": `Accuracy by kind of question, ${run.label}` },
    rows.flatMap(([name, c]) => [h("span", { role: "rowheader" }, name),
      h("div", { class: "track", title: `${name}: ${c.pass} of ${c.n} right`, "aria-hidden": "true" }, h("i", { style: `width:${c.accuracy || 0}%` })),
      h("span", { role: "cell" }, `${pct(c.accuracy)} (${c.pass}/${c.n})`)])),
  models.length ? h("p", { class: "dim" }, "Answered by: ", models.map(([m, v]) => `${m.split("/").pop()} ${v.n}x (${pct(v.accuracy)} right, median ${secs(v.median_ms)})`).join("; ")) : null];
}

function questions(run) {
  const body = h("tbody");
  for (const r of run.results || []) {
    const detail = h("tr", { class: "answer", hidden: true }, h("td", { colspan: 5 },
      r.error ? `Error: ${r.error}` : r.skipped ? `Skipped: ${r.skipped}` : r.answer || "(empty answer)",
      r.checks?.length ? h("div", { class: "chk" }, r.checks.map((c) => `${c.pass ? "✓" : "✗"} ${c.label}`).join("   ")) : null,
      r.warnings?.length ? h("div", { class: "chk" }, `Checker warnings: ${r.warnings.join(" ")}`) : null));
    const toggle = () => { detail.hidden = !detail.hidden; row.setAttribute("aria-expanded", String(!detail.hidden)); };
    const row = h("tr", { class: "q-row", tabindex: "0", "aria-expanded": "false", onclick: toggle, onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } } },
      h("td", { class: "l" }, status(r)),
      h("td", { class: "l" }, h("div", {}, r.question), h("div", { class: "dim" }, r.category)),
      h("td", { class: "l" }, (r.tools || []).join(", ") || h("span", { class: "dim" }, "none")),
      h("td", { class: "l" }, (r.model || "").split("/").pop(), r.fallback ? h("div", { class: "dim" }, "fallback") : null),
      h("td", {}, secs(r.ms)));
    body.append(row, detail);
  }
  return h("div", { class: "wrap" }, h("table", { class: "tbl" },
    h("thead", {}, h("tr", {}, ["Result", "Question", "Tools used", "Model", "Time"].map((t, i) => h("th", { class: i < 4 ? "l" : null, scope: "col" }, t)))), body));
}

// One line per run id: accuracy over time. Single series per chart, so no legend; the heading names it.
function history(report, runId) {
  const pts = (report.history || []).map((x) => ({ at: x.at, v: x.runs?.[runId]?.accuracy })).filter((p) => p.v != null);
  if (pts.length < 2) return [h("p", { class: "dim" }, "The trend appears after the second run.")];
  const W = 640, H = 120, pad = 24, step = (W - 2 * pad) / (pts.length - 1);
  const y = (v) => H - pad - ((H - 2 * pad) * v) / 100;
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.setAttribute("class", "spark"); svg.setAttribute("width", "100%"); svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `Accuracy over the last ${pts.length} runs, from ${pct(pts[0].v)} to ${pct(pts.at(-1).v)}`);
  const add = (tag, a, text) => { const e = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(a)) e.setAttribute(k, v); if (text) e.textContent = text; svg.append(e); return e; };
  for (const g of [0, 50, 100]) { add("line", { x1: pad, x2: W - pad, y1: y(g), y2: y(g), stroke: "#808080", "stroke-width": 0.5 }); add("text", { x: 2, y: y(g) + 4, "font-size": 10 }, `${g}%`); }
  add("polyline", { points: pts.map((p, i) => `${pad + i * step},${y(p.v)}`).join(" "), fill: "none", stroke: "#000080", "stroke-width": 2 });
  pts.forEach((p, i) => { const c = add("circle", { cx: pad + i * step, cy: y(p.v), r: 4, fill: "#000080", stroke: "#c0c0c0", "stroke-width": 2 }); const t = document.createElementNS(ns, "title"); t.textContent = `${when(p.at)}: ${pct(p.v)}`; c.append(t); });
  add("text", { x: W - pad, y: y(pts.at(-1).v) - 8, "font-size": 11, "text-anchor": "end" }, pct(pts.at(-1).v));
  return [svg, h("details", {}, h("summary", {}, "Table view"), h("table", { class: "tbl" }, h("tbody", {}, pts.map((p) => h("tr", {}, h("td", { class: "l" }, when(p.at)), h("td", {}, pct(p.v))))))) ];
}

// Company matching accuracy, written by the AI company matching work as data/entity_eval.json.
export function entity(e) {
  if (!e || !Array.isArray(e.methods) || !e.methods.length) {
    return [h("p", { class: "empty" }, "Not measured yet. This section will compare how well the name-matching rules and the AI matcher decide whether a facility really belongs to a company, scored against hand-checked examples.")];
  }
  const f = (v) => (v == null ? "n/a" : `${Math.round(v * 100)}%`);
  const out = [h("p", {}, e.description || "", e.labeled_pairs ? ` Scored on ${e.labeled_pairs} hand-checked facility and company pairs` : "",
    e.labeled_pairs && e.unsure_excluded ? ` (${e.unsure_excluded} too unclear to label were left out).` : e.labeled_pairs ? "." : "",
    e.generated_at ? h("span", { class: "dim" }, ` Updated ${when(e.generated_at)}.`) : "")];
  out.push(h("div", { class: "wrap" }, h("table", { class: "tbl" },
    h("thead", {}, h("tr", {}, ["Method", "Accuracy", "Precision", "Recall", "F1", "Right links kept", "Wrong links kept", "Right links dropped", "Wrong links dropped"]
      .map((t, i) => h("th", { class: i ? null : "l", scope: "col" }, t)))),
    h("tbody", {}, e.methods.map((m) => h("tr", {}, h("td", { class: "l" }, m.name, m.model ? h("div", { class: "dim" }, m.model) : null,
      m.note ? h("div", { class: "dim" }, m.note) : null, m.baseline_on_same_links ? h("div", { class: "dim" }, `Name rules on the same links: precision ${f(m.baseline_on_same_links.precision)}, recall ${f(m.baseline_on_same_links.recall)}`) : null),
      h("td", {}, f(m.accuracy)), h("td", {}, f(m.precision)), h("td", {}, f(m.recall)), h("td", {}, h("b", {}, f(m.f1))),
      ...["tp", "fp", "fn", "tn"].map((k) => h("td", {}, m[k] == null ? "" : String(m[k])))))))),
  h("p", { class: "dim" }, "Precision: of the facilities a method linked, how many really belong to the company. Recall: of the facilities that really belong, how many it kept. F1 balances the two."));
  if (Array.isArray(e.examples) && e.examples.length) {
    out.push(h("details", {}, h("summary", {}, `Examples (${e.examples.length})`), h("div", { class: "wrap" }, h("table", { class: "tbl" },
      h("thead", {}, h("tr", {}, ["Facility", "Company entity", "Truth", "AI said", "Score", "Why"].map((t) => h("th", { class: "l", scope: "col" }, t)))),
      h("tbody", {}, e.examples.slice(0, 20).map((x) => h("tr", {},
        h("td", { class: "l" }, x.facility || ""), h("td", { class: "l" }, x.entity || "", x.company ? h("div", { class: "dim" }, x.company) : null),
        h("td", { class: "l" }, x.label ? "same company" : "different", x.label_note ? h("div", { class: "dim" }, x.label_note) : null),
        h("td", { class: "l" }, x.predicted === x.label ? h("span", { class: "ok" }, `✓ ${x.predicted ? "same" : "different"}`) : h("span", { class: "bad" }, `✗ ${x.predicted ? "same" : "different"}`)),
        h("td", {}, x.score == null ? "" : Number(x.score).toFixed(2)), h("td", { class: "l" }, x.reason || ""))))))));
  }
  return out;
}

export function render(doc, report, ent, state = {}) {
  const $ = (id) => doc.getElementById(id);
  $("entity").replaceChildren(...entity(ent));
  if (!report || !Array.isArray(report.runs) || !report.runs.length) {
    $("kpis").replaceChildren(h("p", { class: "empty" }, "No evaluation has run yet. To run one: GitHub > Actions tab > \"Evaluate the AI\" > Run workflow. Results appear here a few minutes later."));
    for (const id of ["compare", "cats", "questions", "history"]) $(id).replaceChildren(h("p", { class: "dim" }, "Waiting for the first run."));
    return;
  }
  const runs = report.runs;
  const selected = runs.find((r) => r.id === state.selected) ? state.selected : runs[0].id;
  const run = runs.find((r) => r.id === selected);
  const pick = (id) => render(doc, report, ent, { selected: id });
  $("q-count").textContent = String(report.questions);
  $("asof").textContent = `Last run ${when(report.generated_at)}`;
  $("run-meta").textContent = `${report.target === "live" ? "tested on the live site" : "tested directly on Workers AI"}${report.commit ? `, commit ${report.commit.slice(0, 7)}` : ""}`;
  $("tabs").replaceChildren(...runs.map((r) => h("button", { type: "button", role: "tab", "aria-selected": String(r.id === selected), onclick: () => pick(r.id) },
    r.label, r.kind === "model" ? " (alone)" : "")));
  $("kpis").replaceChildren(...kpis(run), report.run_url ? h("p", { class: "dim" }, h("a", { href: report.run_url }, "Full run log on GitHub")) : "");
  $("compare").replaceChildren(compare(runs, selected, pick));
  $("cats").replaceChildren(...categories(run).filter(Boolean));
  $("questions").replaceChildren(questions(run));
  $("history").replaceChildren(...history(report, selected));
}

if (typeof document !== "undefined" && document.getElementById("kpis")) {
  const get = (name) => fetch(`/data/${name}.json`, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  Promise.all([get("eval"), get("entity_eval")]).then(([report, ent]) => render(document, report, ent));
}
