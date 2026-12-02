// Revenue-to-fines ratio, shared by the page (app.js) and the AI analyst (src/tools.js).
// Revenue: SEC XBRL, summed over the latest fiscal years (data/financials.json, keyed by parent).
// Fines: EPA ECHO "total penalties" per facility, which ECHO counts over the last five years.
// Never blends link tiers: one row per tier, like everywhere else on the site.
import { esc, safeUrl } from "./render.js";

export const TIER_ORDER = ["ex21_exact", "ex21_prefix", "token_only"];
export const ECHO_WINDOW_YEARS = 5;
export const ECHO_PENALTY_HELP = "https://echo.epa.gov/help/facility-search/facility-search-results-help";

// Parent keys a facility belongs to. Joint-venture plants list several (facility.companies) and count
// toward each partner. Data exported before multi-company support has no company field and is all Dow.
export const DEFAULT_PARENT = "dow";
export const parentsOf = (f) => (Array.isArray(f.companies) && f.companies.length ? f.companies : [f.company || DEFAULT_PARENT]);

export function penaltiesByTier(facilities, parent) {
  const out = Object.fromEntries(TIER_ORDER.map((t) => [t, { facilities: 0, penalties: 0 }]));
  for (const f of facilities) {
    if (!parentsOf(f).includes(parent)) continue;
    const t = (out[f.tier] ||= { facilities: 0, penalties: 0 });
    t.facilities++;
    t.penalties += Number(f.pen) || 0;
  }
  return out;
}

// For one parent: per-tier penalties against window revenue.
//   per_million    = dollars of fines per $1M of revenue
//   revenue_per_1  = dollars of revenue per $1 of fines (null when fines are 0)
//   hours          = how many hours of average revenue would pay the fines
export function revenueVsFines(fin, facilities) {
  if (!fin || !fin.window || !(fin.window.revenue_usd > 0)) return null;
  const rev = fin.window.revenue_usd, perHour = rev / (fin.window.years * 365.25 * 24);
  const tiers = penaltiesByTier(facilities, fin.parent);
  const rows = Object.entries(tiers).map(([tier, t]) => ({
    tier, facilities: t.facilities, penalties: t.penalties,
    per_million: (t.penalties / rev) * 1e6,
    revenue_per_1: t.penalties > 0 ? rev / t.penalties : null,
    hours: t.penalties / perHour,
  }));
  return { parent: fin.parent, name: fin.name || fin.parent, sec_name: fin.sec_name, from_fy: fin.window.from_fy, to_fy: fin.window.to_fy,
    years: fin.window.years, revenue: rev, rows, source_url: fin.source_url, companyfacts_url: fin.companyfacts_url,
    annual: fin.annual || [] };
}

// Only parents that have facilities in the data, biggest window revenue first.
export function allRatios(financials, facilities) {
  return Object.entries(financials || {})
    .map(([key, fin]) => revenueVsFines({ parent: key, ...fin }, facilities))
    .filter((r) => r && r.rows.some((x) => x.facilities > 0))
    .sort((a, b) => b.revenue - a.revenue);
}

export const fmtUsd = (n) => "$" + Math.round(Number(n) || 0).toLocaleString("en-US");
export const fmtBig = (n) => {
  const a = Math.abs(n);
  if (a >= 1e9) return "$" + (n / 1e9).toFixed(1) + "B";
  if (a >= 1e6) return "$" + (n / 1e6).toFixed(1) + "M";
  return fmtUsd(n);
};
export function fmtHours(h) {
  if (!(h > 0)) return "0";
  if (h < 1 / 60) return "under 1 minute";
  if (h < 1) return `${Math.round(h * 60)} minutes`;
  if (h < 48) return `${h.toFixed(1)} hours`;
  return `${(h / 24).toFixed(1)} days`;
}

export function finHtml(fin, facs, meta) {
  const ratios = allRatios(fin, facs);
  if (!ratios.length) return '<p>Revenue has not been collected yet. Run <code>python -m ingestion.revenue</code> (or the "Refresh revenue" GitHub Action) to create <code>data/financials.json</code>.</p>';
  const pull = meta.generated_at ? meta.generated_at.slice(0, 10) : "the data build date";
  return ratios.map((r) => `<h3>${esc(r.name)}${r.sec_name ? ` <span class="dim">(${esc(r.sec_name)})</span>` : ""}</h3>
<p class="fin-big">Revenue FY${r.from_fy}-FY${r.to_fy} (${r.years} fiscal years): <b>${fmtBig(r.revenue)}</b></p>
<table class="fin-table"><thead><tr><th>Link tier</th><th>Facilities</th><th>ECHO penalties (5 yr)</th><th>Fines per $1M revenue</th><th>Revenue per $1 of fines</th><th>Revenue time to pay</th></tr></thead><tbody>
${r.rows.map((x) => `<tr><td><b class="${{ ex21_exact: "g", ex21_prefix: "a", token_only: "r" }[x.tier] || ""}">${esc(x.tier)}</b></td><td>${x.facilities}</td><td>${fmtUsd(x.penalties)}</td><td>${x.penalties ? "$" + x.per_million.toFixed(2) : "$0"}</td><td>${x.revenue_per_1 ? fmtUsd(x.revenue_per_1) : "n/a (no fines)"}</td><td>${fmtHours(x.hours)}</td></tr>`).join("")}
</tbody></table>
<details><summary>Revenue by fiscal year</summary><table class="fin-table"><thead><tr><th>Fiscal year</th><th>Period end</th><th>Revenue</th><th>XBRL tag</th><th>Filing</th></tr></thead><tbody>
${r.annual.slice(0, r.years).map((a) => `<tr><td>FY${a.fiscal_year}</td><td>${esc(a.period_end)}</td><td>${fmtUsd(a.revenue_usd)}</td><td>${esc(a.xbrl_tag)}</td><td><a href="${esc(safeUrl(a.source_url))}" target="_blank" rel="noopener">${esc(a.accession)}</a></td></tr>`).join("")}
</tbody></table></details>`).join("") + `
<p><strong>Years covered.</strong> Revenue is the sum of the fiscal years shown, from SEC EDGAR XBRL company facts (10-K filings, ultimate parent only, so co-registrant filings are not double counted). Penalties are EPA ECHO's per-facility total for formal enforcement actions in the <a href="${ECHO_PENALTY_HELP}" target="_blank" rel="noopener">last ${ECHO_WINDOW_YEARS} years</a>, as of the ECHO pull (${esc(pull)}). The two windows line up to within about a year, not exactly.</p>
<p><strong>Read with care.</strong> Penalties are agency-reported and may be alleged, pending, appealed or settled. Only facilities linked to the company by name are counted, and only active ones, so these are lower bounds on fines. A joint-venture plant counts toward each partner. Tiers are never added together; "exact" is the strongest link.</p>`;
}
