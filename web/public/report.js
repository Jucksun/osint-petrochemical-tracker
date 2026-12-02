// Builds the printable facility report (print.html) in two styles:
//   "flyer": one page, plain language, big numbers and a "take action" box for handing out.
//   "data":  a full breakdown with every field, provenance, tier totals and full source URLs.
// Pure functions, no DOM, so they run in tests. Every value is escaped; links pass safeUrl.
//
// Optional data slots in when present and hides when absent:
//   reps      [{ name, chamber, party, state, district, phone, url, contact_url }]
//   comments  [{ title, agency, docket_id, opens, closes, status, url, comment_url }]
//   fin       { revenue_usd, fiscal_year, source_url, source_title, window?: { from_fy, to_fy, years, revenue_usd } }
import { esc, safeUrl } from "./render.js";
import { parentsOf, penaltiesByTier } from "./ratio.js";

export const STYLES = ["flyer", "data"];
const TIER_LABEL = { ex21_exact: "exact match", ghgrp_parent: "GHGRP parent", ex21_prefix: "prefix match", token_only: "name token only" };
const TIER_PLAIN = {
  ex21_exact: "Its name exactly matches a subsidiary the company lists in its SEC filing.",
  ghgrp_parent: "The facility itself names the company as its parent in EPA's Greenhouse Gas Reporting Program.",
  ex21_prefix: "Its name starts with a subsidiary the company lists in its SEC filing. Likely, but not confirmed.",
  token_only: "Only a word in its name matches the company. Treat the ownership link as unconfirmed.",
};
const CHAMBER = { senate: "U.S. Senator", house: "U.S. Representative", state_upper: "State Senator", state_lower: "State Representative" };
const YEAR_SECONDS = 365 * 24 * 3600;

export const money = (n) => "$" + Math.round(Number(n) || 0).toLocaleString("en-US");
const num = (n) => (n == null || n === "" ? "n/a" : Number(n).toLocaleString("en-US"));
const isDate = (s) => /^\d{4}-\d{2}-\d{2}/.test(String(s || ""));

/** Pick the extra records for one facility from the optional side files or inline fields.
 *  A joint-venture plant belongs to several companies; each gets its own revenue and tier totals. */
export function gather(f, meta = {}, side = {}) {
  const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
  const reps = list(f.reps).length ? list(f.reps) : list(side.reps?.[f.id]);
  const comments = list(f.comment_periods).length ? list(f.comment_periods) : list(side.comments?.[f.id]);
  const known = Array.isArray(meta.companies) ? meta.companies : [];
  // Old single-company data has no company keys: parentsOf() falls back to "dow" and meta.company is the name.
  const keys = [...new Set([f.company, ...parentsOf(f)].filter(Boolean))];
  const companies = keys.map((key) => {
    const name = known.find((c) => c.key === key)?.name || (keys.length === 1 && !known.length && meta.company) || key;
    const fins = side.fin || {};
    const finSrc = fins[key] || fins[name] || Object.entries(fins).find(([k]) => k.toLowerCase() === String(name).toLowerCase())?.[1]
      || (keys.length === 1 ? meta.financials : null) || null;
    const fin = finSrc && Number(finSrc.revenue_usd) > 0 ? finSrc : null; // window-only data still needs a latest year
    const tiers = Array.isArray(side.facs) ? penaltiesByTier(side.facs, key)
      : known.find((c) => c.key === key)?.tiers || (keys.length === 1 ? meta.tiers : null) || {};
    const own = (f.links || []).find((l) => l.company === key && l.ownership_pct != null)?.ownership_pct;
    return { key, name, fin, tiers, own };
  });
  return { company: companies.map((c) => c.name).join(" and "), companies, reps, comments, fin: companies.find((c) => c.fin)?.fin || null };
}

/** The revenue to compare penalties with. ECHO penalties cover about five years, so a multi-year
 *  revenue window (fin.window) is the matching denominator when present; else the latest year. */
export function denominator(fin) {
  const w = fin?.window, wy = Number(w?.years), wr = Number(w?.revenue_usd);
  if (wr > 0 && wy > 0) return { usd: wr, years: wy, label: w.from_fy && w.to_fy ? `FY ${w.from_fy}-${w.to_fy}` : `${wy} fiscal years` };
  const r = Number(fin?.revenue_usd);
  return r > 0 ? { usd: r, years: 1, label: fin.fiscal_year ? `FY ${fin.fiscal_year}` : "latest fiscal year" } : null;
}

/** Penalties compared with revenue. Returns null when either side is missing. */
export function revenueRatio(penalties, fin) {
  const d = denominator(fin), pen = Number(penalties);
  if (!d || !(pen >= 0)) return null;
  const share = pen / d.usd;
  return { share, perDollar: pen > 0 ? d.usd / pen : null, seconds: share * d.years * YEAR_SECONDS, ...d };
}

/** "47 seconds", "3.2 minutes", "5.1 hours", "2.4 days". */
export function duration(sec) {
  if (sec == null || !isFinite(sec)) return "n/a";
  if (sec < 1) return "under 1 second";
  if (sec < 90) return `${Math.round(sec)} seconds`;
  if (sec < 5400) return `${(sec / 60).toFixed(1)} minutes`;
  if (sec < 172800) return `${(sec / 3600).toFixed(1)} hours`;
  return `${(sec / 86400).toFixed(1)} days`;
}

const pct = (x) => (x == null ? "n/a" : x === 0 ? "0%" : x < 0.000001 ? "<0.0001%" : `${(x * 100).toPrecision(2)}%`);

/** Open comment periods first, soonest deadline first. Closed ones only in the data style. */
export function sortComments(list, today) {
  const open = (c) => !(isDate(c.closes) && c.closes.slice(0, 10) < today) && !/closed/i.test(c.status || "");
  return list.map((c) => ({ ...c, open: open(c) }))
    .sort((a, b) => (b.open - a.open) || String(a.closes || "9999").localeCompare(String(b.closes || "9999")));
}

const link = (u, text) => { const h = safeUrl(u); return h ? `<a href="${esc(h)}">${esc(text ?? h)}</a>` : esc(text ?? ""); };
// On paper a link is useless, so print the address too (short form for the flyer).
const shortUrl = (u) => { const h = safeUrl(u); if (!h || h.startsWith("/")) return ""; const x = new URL(h); return (x.hostname + x.pathname + x.search).replace(/\/$/, ""); };
const printed = (u) => { const s = shortUrl(u); return s ? `<span class="url">${esc(s)}</span>` : ""; };

function address(f) { return [f.street, f.city, [f.state, f.zip].filter(Boolean).join(" ")].filter(Boolean).join(", "); }

function repLine(r) {
  const role = CHAMBER[r.chamber] || r.chamber || "Representative";
  const where = [r.state, r.district != null && r.district !== "" ? `District ${r.district}` : ""].filter(Boolean).join("-");
  return `<li><b>${esc(r.name)}</b>${r.party ? ` (${esc(r.party)})` : ""}<br><span class="dim">${esc(role)}${where ? `, ${esc(where)}` : ""}</span>
    ${r.phone ? `<br>Call: <b>${esc(r.phone)}</b>` : ""}${r.contact_url ? `<br>Write: ${link(r.contact_url, shortUrl(r.contact_url))}` : r.url ? `<br>${link(r.url, shortUrl(r.url))}` : ""}</li>`;
}

function commentLine(c) {
  return `<li><b>${link(c.url, c.title || c.docket_id || "Public comment")}</b>
    <br><span class="dim">${esc([c.agency, c.docket_id].filter(Boolean).join(" · "))}</span>
    ${c.closes ? `<br>Comments close <b>${esc(String(c.closes).slice(0, 10))}</b>` : ""}${c.comment_url || c.url ? `<br>Comment at: ${printed(c.comment_url || c.url)}` : ""}</li>`;
}

function sources(f, meta) {
  const s = [["EPA ECHO facility report", f.echo_url]];
  if (f.ex21_url) s.push([`SEC Exhibit 21 subsidiary list${f.as_of ? ` (${f.as_of})` : ""}`, f.ex21_url]);
  if (meta.tenk?.url) s.push([meta.tenk.title || "Latest 10-K", meta.tenk.url]);
  return s.filter(([, u]) => safeUrl(u));
}

const CAVEAT = "Penalties and violations are agency-reported by the U.S. EPA and may be alleged, pending, appealed or settled without admission. " +
  "Facilities are linked to companies by matching names against SEC filings; the link strength is shown above. Map positions are approximate.";

function flyer(f, meta, x, ctx) {
  const open = sortComments(x.comments, ctx.today).filter((c) => c.open);
  const stats = [[money(f.pen), "in EPA penalties"], [num(f.actions), "formal enforcement actions"],
    [num(f.nc_qtrs), "quarters out of compliance (last 3 yrs)"], [num(f.insp), "inspections"]];
  const action = x.reps.length || open.length;
  return `<article class="sheet flyer">
  <header><div class="kicker">PUBLIC RECORD FACT SHEET</div><h1>${esc(f.name)}</h1>
    <p class="addr">${esc(address(f))}${f.county ? ` · ${esc(f.county)} County` : ""}</p></header>
  <section class="owner"><b>Who runs it?</b> Linked to the <b>${esc(x.company)}</b> corporate ${x.companies.length > 1 ? "families (joint venture)" : "family"}${f.entity ? ` through <b>${esc(f.entity)}</b>` : ""}.
    <span class="tier t-${esc(f.tier)}">${esc(TIER_LABEL[f.tier] || f.tier)}</span> ${esc(TIER_PLAIN[f.tier] || "")}</section>
  <section class="stats">${stats.map(([v, l]) => `<div><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join("")}</section>
  <p class="status">EPA compliance status: <b>${esc(f.status || "unknown")}</b>${f.last_insp ? ` · last inspected ${esc(f.last_insp)}` : ""}${f.last_pen ? ` · last penalty ${esc(f.last_pen)}` : ""}</p>
  ${x.companies.filter((c) => c.fin).map((c) => { const ratio = revenueRatio(f.pen, c.fin);
    return `<section class="ratio"><b>Put in perspective:</b> ${esc(c.name)} reported ${money(ratio.usd)} in revenue (${esc(ratio.label)}).
    ${f.pen > 0 ? `At that rate, the company earns this facility's penalties back in about <b>${esc(duration(ratio.seconds))}</b> (${esc(pct(ratio.share))} of that revenue).` : "This facility has no recorded EPA penalties."}</section>`; }).join("")}
  ${ctx.image ? `<figure class="aerial"><img src="${esc(ctx.image)}" alt="Aerial view near ${esc(f.name)}" referrerpolicy="no-referrer" onerror="this.parentNode.remove()"><figcaption>Aerial view around the facility's ZIP code (approximate). Imagery: Esri, Maxar, Earthstar Geographics</figcaption></figure>` : ""}
  ${action ? `<section class="act"><h2>Take action</h2><div class="cols">
    ${x.reps.length ? `<div><h3>Your elected officials</h3><ul>${x.reps.map(repLine).join("")}</ul></div>` : ""}
    ${open.length ? `<div><h3>Open public comment periods</h3><ul>${open.slice(0, 4).map(commentLine).join("")}</ul></div>` : ""}
  </div></section>` : ""}
  <section class="more"><b>Check it yourself:</b><ul>${sources(f, meta).map(([t, u]) => `<li>${esc(t)}: ${printed(u)}</li>`).join("")}</ul></section>
  <footer><p>${esc(CAVEAT)}</p><p>Generated ${esc(ctx.today)} from petrochemicals.jacksonsobservatory.com · EPA Registry ID ${esc(f.id)}</p></footer>
</article>`;
}

function dataSheet(f, meta, x, ctx) {
  const row = (k, v) => (v == null || v === "" ? "" : `<tr><th>${esc(k)}</th><td>${v}</td></tr>`);
  const comments = sortComments(x.comments, ctx.today);
  const fins = x.companies.filter((c) => c.fin);
  let n = 3;
  const pos = f.lat == null ? "unmapped (no valid ZIP)" : `${f.lat.toFixed(4)}, ${f.lon.toFixed(4)} (${f.geo === "zip" ? "ZIP centroid, approximate" : "ECHO coordinates"})`;
  return `<article class="sheet data">
  <header><div class="kicker">FACILITY DATA BREAKDOWN</div><h1>${esc(f.name)}</h1>
    <p class="addr">${esc(address(f))} · EPA Registry ID ${esc(f.id)}</p></header>
  <h2>1. Facility</h2><table>
    ${row("Address", esc(address(f)))}${row("County", esc(f.county))}${row("Position", esc(pos))}${row("Industry (SIC)", esc(f.sic))}</table>
  <h2>2. Compliance and enforcement (EPA ECHO)</h2><table>
    ${row("Compliance status", esc(f.status))}${row("Total penalties", money(f.pen))}${row("Formal enforcement actions", num(f.actions))}
    ${row("Quarters in noncompliance", num(f.nc_qtrs))}${row("Inspections", num(f.insp))}${row("Last inspection", esc(f.last_insp))}${row("Last penalty", esc(f.last_pen))}</table>
  <h2>3. Corporate link</h2><table>
    ${row(x.companies.length > 1 ? "Corporate families" : "Corporate family", esc(x.company))}${row("Ownership", esc(x.companies.filter((c) => c.own != null).map((c) => `${c.name} ${c.own}%`).join(", ")))}${row("Matched SEC entity", esc(f.entity || "none (token match only)"))}
    ${row("Link tier", `${esc(TIER_LABEL[f.tier] || f.tier)} <span class="dim">(${esc(f.tier)})</span>`)}${row("What that means", esc(TIER_PLAIN[f.tier]))}
    ${row("Needs human review", f.review ? "Yes" : "No")}${row("Exhibit 21 as of", esc(f.as_of))}
    ${row("SEC registrants", esc((meta.filers || []).map((r) => `${r.name} (CIK ${r.cik})`).join("; ")))}</table>
  ${x.companies.map((c) => { const d = c.fin ? denominator(c.fin) : null;
    return `<h3>${esc(c.name)} totals by link tier <span class="dim">(never summed across tiers${x.companies.length > 1 ? " or companies" : ""})</span></h3>
  <table class="grid"><tr><th>Tier</th><th>Facilities</th><th>Penalties</th>${d ? `<th>Share of revenue${d.years > 1 ? ` (${esc(d.label)})` : ""}</th><th>Revenue per $1 of penalties</th>` : ""}</tr>
    ${Object.keys(TIER_LABEL).filter((t) => c.tiers[t] && (c.tiers[t].facilities || t === f.tier)).map((t) => { const r = revenueRatio(c.tiers[t].penalties, c.fin);
      return `<tr class="${t === f.tier ? "hl" : ""}"><td>${esc(TIER_LABEL[t])}</td><td>${num(c.tiers[t].facilities)}</td><td>${money(c.tiers[t].penalties)}</td>${d ? `<td>${esc(pct(r?.share))}</td><td>${r?.perDollar ? money(r.perDollar) : "n/a"}</td>` : ""}</tr>`; }).join("")}</table>`; }).join("")}
  ${fins.map((c) => { const ratio = revenueRatio(f.pen, c.fin);
    return `<h2>${++n}. ${esc(c.name)}: revenue compared with fines</h2><table>
    ${row("Latest annual revenue", `${money(c.fin.revenue_usd)}${c.fin.fiscal_year ? ` (FY ${esc(c.fin.fiscal_year)})` : ""}`)}
    ${ratio.years > 1 ? row("Revenue used for ratios", `${money(ratio.usd)} (${esc(ratio.label)}) <span class="dim">matches the multi-year period ECHO penalties cover</span>`) : ""}
    ${row("This facility's penalties as share of revenue", esc(pct(ratio.share)))}
    ${row("Revenue per $1 of this facility's penalties", ratio.perDollar ? money(ratio.perDollar) : "n/a (no penalties)")}
    ${row("Time to earn back these penalties", f.pen > 0 ? esc(duration(ratio.seconds)) : "n/a")}
    ${row("Source", link(c.fin.source_url, c.fin.source_title || c.fin.source_url))}</table>`; }).join("")}
  ${x.reps.length ? `<h2>${++n}. Elected officials for this area</h2><table class="grid"><tr><th>Name</th><th>Office</th><th>Party</th><th>Phone</th><th>Contact</th></tr>
    ${x.reps.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(CHAMBER[r.chamber] || r.chamber || "")}${r.district != null && r.district !== "" ? ` ${esc(r.state || "")}-${esc(r.district)}` : r.state ? ` (${esc(r.state)})` : ""}</td><td>${esc(r.party)}</td><td>${esc(r.phone)}</td><td>${link(r.contact_url || r.url, shortUrl(r.contact_url || r.url))}</td></tr>`).join("")}</table>` : ""}
  ${comments.length ? `<h2>${++n}. Public comment periods and inquiries</h2><table class="grid"><tr><th>Title</th><th>Agency / docket</th><th>Opens</th><th>Closes</th><th>Status</th></tr>
    ${comments.map((c) => `<tr class="${c.open ? "" : "closed"}"><td>${link(c.comment_url || c.url, c.title || c.docket_id)}</td><td>${esc([c.agency, c.docket_id].filter(Boolean).join(" · "))}</td><td>${esc(String(c.opens || "").slice(0, 10))}</td><td>${esc(String(c.closes || "").slice(0, 10))}</td><td>${c.open ? "Open" : "Closed"}</td></tr>`).join("")}</table>` : ""}
  <h2>Sources</h2><ol class="src">${[...sources(f, meta), ...fins.filter((c) => c.fin.source_url).map((c) => [c.fin.source_title || `${c.name} revenue (SEC)`, c.fin.source_url])]
    .map(([t, u]) => `<li>${esc(t)}<br><span class="url">${esc(safeUrl(u))}</span></li>`).join("")}</ol>
  <footer><p>${esc(CAVEAT)}</p><p>Generated ${esc(ctx.today)} from petrochemicals.jacksonsobservatory.com · data built ${esc(String(meta.generated_at || "").slice(0, 10))}</p></footer>
</article>`;
}

/** Full report HTML for one facility. style: "flyer" | "data". */
export function buildReport(f, meta = {}, side = {}, { style = "flyer", today = new Date().toISOString().slice(0, 10), image = null } = {}) {
  const x = gather(f, meta, side);
  const ctx = { today, image };
  return style === "data" ? dataSheet(f, meta, x, ctx) : flyer(f, meta, x, ctx);
}

export function fileName(f, style) {
  const slug = String(f.name || f.id).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  return `${slug}-${style === "data" ? "data-breakdown" : "flyer"}`;
}
