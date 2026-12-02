import test from "node:test";
import assert from "node:assert/strict";

import { allRatios, finHtml, fmtHours, penaltiesByTier, revenueVsFines } from "../public/ratio.js";
import { runTool } from "../src/tools.js";

// Fictional numbers.
const FIN = { examplechem: { name: "Examplechem", sec_name: "EXAMPLECHEM INC.", cik: 1, revenue_usd: 2e9, fiscal_year: 2025,
  source_url: "https://www.sec.gov/Archives/edgar/data/1/x-index.htm", companyfacts_url: "https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json",
  window: { from_fy: 2021, to_fy: 2025, years: 5, revenue_usd: 10e9 },
  annual: [{ fiscal_year: 2025, period_end: "2025-12-31", revenue_usd: 2e9, xbrl_tag: "Revenues", accession: "0000000001-26-000001", source_url: "https://www.sec.gov/a" }] } };
const FACS = [
  { id: "1", tier: "ex21_exact", pen: 100000, company: "examplechem" },
  { id: "2", tier: "ex21_exact", pen: 50000, company: "otherco", companies: ["otherco", "examplechem"] }, // joint venture
  { id: "3", tier: "token_only", pen: 1000000, company: "examplechem" },
  { id: "4", tier: "ex21_prefix", pen: 0, company: "examplechem" },
  { id: "5", tier: "ex21_exact", pen: 999999, company: "otherco" },
  { id: "6", tier: "ex21_exact", pen: 7, company: "dow" },
];

test("penalties are grouped per tier and per parent, never blended", () => {
  const t = penaltiesByTier(FACS, "examplechem");
  assert.deepEqual(t.ex21_exact, { facilities: 2, penalties: 150000 });
  assert.deepEqual(t.token_only, { facilities: 1, penalties: 1000000 });
  assert.deepEqual(t.ex21_prefix, { facilities: 1, penalties: 0 });
});

test("ratio math: per $1M, revenue per $1, hours of revenue", () => {
  const r = revenueVsFines({ parent: "examplechem", ...FIN.examplechem }, FACS);
  assert.equal(r.from_fy, 2021); assert.equal(r.to_fy, 2025);
  const exact = r.rows.find((x) => x.tier === "ex21_exact");
  assert.equal(exact.per_million, 15); // $150k / $10B * $1M
  assert.equal(exact.revenue_per_1, 10e9 / 150000);
  const perHour = 10e9 / (5 * 365.25 * 24);
  assert.ok(Math.abs(exact.hours - 150000 / perHour) < 1e-9);
  const prefix = r.rows.find((x) => x.tier === "ex21_prefix");
  assert.equal(prefix.revenue_per_1, null);
});

test("missing or empty financials yield nothing; parents without facilities are hidden", () => {
  assert.deepEqual(allRatios({}, FACS), []);
  assert.equal(revenueVsFines({ parent: "x" }, FACS), null);
  assert.deepEqual(allRatios({ nobody: FIN.examplechem }, FACS), []);
});

test("facilities with no company field count as dow (pre multi-company data)", () => {
  assert.equal(penaltiesByTier([{ tier: "ex21_exact", pen: 5 }], "dow").ex21_exact.penalties, 5);
  assert.equal(allRatios({ dow: FIN.examplechem }, [{ tier: "ex21_exact", pen: 5 }]).length, 1);
});

test("fmtHours picks readable units", () => {
  assert.equal(fmtHours(0), "0");
  assert.equal(fmtHours(0.001), "under 1 minute");
  assert.equal(fmtHours(0.5), "30 minutes");
  assert.equal(fmtHours(3.25), "3.3 hours");
  assert.equal(fmtHours(72), "3.0 days");
});

test("dialog html states the years and escapes names", () => {
  const html = finHtml({ ...FIN, otherco: { ...FIN.examplechem, name: "<img src=x>", sec_name: null } }, FACS, { company: "Dow", generated_at: "2026-11-23T00:00:00Z" });
  assert.match(html, /FY2021-FY2025 \(5 fiscal years\)/);
  assert.match(html, /last 5 years/);
  assert.match(html, /2026-11-23/);
  assert.ok(!html.includes("<img src=x>"));
  assert.match(finHtml({}, FACS, { company: "X" }), /not been collected/);
});

test("revenue_vs_fines tool reports per tier with a source", () => {
  const ctx = { sources: [], actions: [] };
  const out = runTool("revenue_vs_fines", {}, { financials: FIN, facilities: FACS, meta: { company: "Dow" } }, ctx);
  assert.match(out.text, /FY2021-FY2025/);
  assert.match(out.text, /ex21_exact: 2 facilities, penalties \$150,000, \$15\.00 of fines per \$1M revenue/);
  assert.match(out.text, /must not be added together/);
  assert.equal(ctx.sources.length, 1);
  const none = runTool("revenue_vs_fines", {}, { financials: {}, facilities: FACS, meta: { company: "X" } }, { sources: [], actions: [] });
  assert.match(none.text, /not been collected/);
});
