// The printable investigation report (print.html?inv=<key>). Pure functions, no DOM, so they run in tests.
// The report text was written by an AI and is untrusted: renderMarkdown escapes it and only allows
// safe links, approved image hosts and [n] citation chips.
import { esc, renderMarkdown, safeImage, safeUrl } from "./render.js";

const STORE = "petrochem.inv.";
const KEEP = 5;

/** Saves a finished investigation in the browser so the print page can open it. Returns its key. */
export function saveInvestigation(inv, storage = globalThis.localStorage) {
  const key = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  try {
    const old = Object.keys(storage).filter((k) => k.startsWith(STORE)).sort();
    for (const k of old.slice(0, Math.max(0, old.length - KEEP + 1))) storage.removeItem(k);
    storage.setItem(STORE + key, JSON.stringify(inv));
  } catch { return null; } // private mode or full: the PDF button is hidden
  return key;
}

export function loadInvestigation(key, storage = globalThis.localStorage) {
  try { return JSON.parse(storage.getItem(STORE + String(key).replace(/[^a-z0-9]/gi, "")) || "null"); } catch { return null; }
}

export function investigationFileName(inv) {
  const slug = String(inv?.target?.name || "report").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
  return `investigation-${slug}-${String(inv?.generated_at || "").slice(0, 10)}`;
}

const TOOL_LABEL = { facility_detail: "Facility record", find_facilities: "Related facilities", aggregate: "Totals", search_documents: "Filings and records",
  revenue_vs_fines: "Fines vs revenue", representatives: "Elected officials", comment_periods: "Comment periods" };

export function buildInvestigation(inv) {
  if (!inv || !inv.target) return '<div class="sheet"><p>No investigation found. Run one from the map: type <b>investigate &lt;facility or company&gt;</b>.</p></div>';
  const t = inv.target, sources = Array.isArray(inv.sources) ? inv.sources : [];
  const body = renderMarkdown(inv.report || "", { sources }).replace(/<p class="h">([\s\S]*?)<\/p>/g, "<h2>$1</h2>");
  const img = inv.image && safeImage(inv.image);
  const facts = (inv.facts || []).map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join("");
  const steps = (inv.steps || []).map((s) => `<li class="${s.ok ? "ok" : "fail"}"><b>${esc(TOOL_LABEL[s.tool] || s.tool)}</b> <code>${esc(s.tool)}</code>${s.followup ? ' <i>(AI follow-up)</i>' : ""}<br>` +
    `<span class="dim">${esc(s.why || "")}</span>${s.summary ? `<br>&rarr; ${esc(s.summary)}` : ""}${s.ok ? "" : " <b>(failed)</b>"}</li>`).join("");
  const srcs = sources.map((s) => { const h = safeUrl(s.url); return `<li>[${esc(s.n)}] ${esc(s.title)}${h ? `<br><span class="url">${esc(h)}</span>` : ""}</li>`; }).join("");
  const when = String(inv.generated_at || "").slice(0, 16).replace("T", " ");
  return `<article class="sheet inv">
<header><div class="kicker">AI INVESTIGATION REPORT${t.kind === "company" ? " · CORPORATE FAMILY" : " · FACILITY"}</div>
<h1>${esc(t.name)}</h1>
<p class="addr dim">${t.id ? `EPA Registry ID ${esc(t.id)} · ` : ""}Generated ${esc(when)} UTC${inv.model ? ` · model ${esc(String(inv.model).split("/").pop())}` : ""}${inv.written === false ? " · AI writer unavailable, findings listed as found" : ""}</p></header>
${facts ? `<section class="facts">${facts}</section>` : ""}
${img ? `<figure class="aerial"><img src="${esc(img)}" alt="Aerial view near ${esc(t.name)}" referrerpolicy="no-referrer"><figcaption>Aerial view, approximate position. Imagery: Esri, Maxar, Earthstar Geographics</figcaption></figure>` : ""}
<section class="report">${body}</section>
${(inv.warnings || []).length ? `<section class="checks"><h2>Automatic checks</h2><ul>${inv.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></section>` : ""}
<section class="log"><h2>How this report was made</h2><p class="dim">The AI ${inv.planned === false ? "used the standard plan" : "planned these lookups itself"}, ran them against public records, then wrote the report using only their results.</p><ol>${steps}</ol></section>
${srcs ? `<section class="srcs"><h2>Sources</h2><ul>${srcs}</ul></section>` : ""}
<footer><p>Penalties and violations are agency-reported (EPA ECHO) and may be alleged, pending, appealed or settled. Corporate links are matched by name unless the link tier says otherwise.
This report was written by an AI from public records and checked automatically for unsupported numbers; verify anything important at the cited sources.</p></footer>
</article>`;
}
