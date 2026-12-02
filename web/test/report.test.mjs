import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildReport, gather, revenueRatio, duration, sortComments, fileName } from "../public/report.js";

const facs = JSON.parse(await readFile(new URL("../public/data/facilities.json", import.meta.url), "utf8"));
const meta = JSON.parse(await readFile(new URL("../public/data/meta.json", import.meta.url), "utf8"));
// The multi-company export has 11 families; these tests use the top Dow facility (revenue fixtures are Dow's).
const isDow = (f) => (f.companies || [f.company || "dow"]).includes("dow");
const top = [...facs].filter(isDow).sort((a, b) => b.pen - a.pen)[0];
const dowTiers = ((meta.companies || []).find((c) => c.key === "dow") || meta).tiers;
const TODAY = "2026-12-02";
const R = (f, side = {}, style = "flyer") => buildReport(f, meta, side, { style, today: TODAY });

test("both styles render every real facility with today's data only", () => {
  for (const f of facs) for (const style of ["flyer", "data"]) {
    const h = R(f, {}, style);
    assert.ok(h.includes(f.id), `${f.id} ${style}`);
    assert.ok(!/undefined|NaN|\[object Object\]/.test(h), `${f.id} ${style} has a bad value`);
    assert.ok(!/Take action|Elected officials|comment periods|Revenue compared|Put in perspective/.test(h), "optional sections hidden without data");
  }
});

test("flyer leads with plain-language numbers and the link caveat", () => {
  const h = R(top);
  assert.match(h, /PUBLIC RECORD FACT SHEET/);
  assert.ok(h.includes("$" + Math.round(top.pen).toLocaleString("en-US")));
  assert.match(h, /agency-reported/); assert.match(h, /echo\.epa\.gov\/detailed-facility-report/);
});

test("data breakdown shows tier totals per tier and highlights the facility's tier", () => {
  const h = R(top, {}, "data");
  for (const t of Object.values(dowTiers)) assert.ok(h.includes("$" + t.penalties.toLocaleString("en-US")));
  assert.match(h, /never summed across tiers/); assert.match(h, /<tr class="hl">/);
});

const reps = [{ name: "Jane Senator", chamber: "senate", party: "D", state: "TX", phone: "202-555-0100", contact_url: "https://www.senate.gov/contact" },
  { name: "Joe Rep", chamber: "house", party: "R", state: "TX", district: 14, url: "https://house.gov/joe" }];
const comments = [
  { title: "Old permit", agency: "TCEQ", closes: "2025-01-01", url: "https://www.regulations.gov/old" },
  { title: "Air permit renewal", agency: "EPA", docket_id: "EPA-HQ-OAR-2026-1", closes: "2026-12-20", comment_url: "https://www.regulations.gov/commenton/x" },
  { title: "Flaring rule", agency: "EPA", closes: "2026-12-10", url: "https://www.federalregister.gov/d/1" }];
const fin = { Dow: { revenue_usd: 43_000_000_000, fiscal_year: 2025, source_url: "https://www.sec.gov/10k", source_title: "Dow 10-K" } };

test("representatives, comment periods and revenue slot in from side files", () => {
  const side = { reps: { [top.id]: reps }, comments: { [top.id]: comments }, fin };
  const fl = R(top, side);
  assert.match(fl, /Take action/); assert.match(fl, /Jane Senator/); assert.match(fl, /202-555-0100/); assert.match(fl, /District 14/);
  assert.ok(fl.indexOf("Flaring rule") < fl.indexOf("Air permit renewal"), "soonest deadline first");
  assert.ok(!fl.includes("Old permit"), "closed periods left off the flyer");
  assert.match(fl, /regulations\.gov\/commenton\/x/); assert.match(fl, /Put in perspective/);
  const d = R(top, side, "data");
  assert.match(d, /Dow: revenue compared with fines/); assert.match(d, /Elected officials/); assert.match(d, /Old permit/); assert.match(d, /Closed/);
  assert.match(d, /Revenue per \$1/);
});

test("inline facility fields and meta.financials work too", () => {
  const f = { ...top, reps: [reps[0]], comment_periods: [comments[1]] };
  const h = buildReport(f, { ...meta, financials: fin.Dow }, {}, { today: TODAY });
  assert.match(h, /Jane Senator/); assert.match(h, /Air permit renewal/); assert.match(h, /Put in perspective/);
  assert.deepEqual(gather(top, meta, { fin: { Dow: { revenue_usd: 0 } } }).fin, null, "zero revenue is ignored");
});

test("ratio and duration math", () => {
  const r = revenueRatio(1_000_000, { revenue_usd: 1_000_000_000 });
  assert.equal(r.share, 0.001); assert.equal(r.perDollar, 1000); assert.equal(duration(r.seconds), "8.8 hours");
  assert.equal(revenueRatio(0, { revenue_usd: 5 }).perDollar, null);
  assert.equal(revenueRatio(5, null), null);
  assert.equal(duration(30), "30 seconds"); assert.equal(duration(600), "10.0 minutes"); assert.equal(duration(864000), "10.0 days");
  assert.deepEqual(sortComments([{ closes: "2026-01-01" }, { closes: "2027-01-01" }], TODAY).map((c) => c.open), [true, false]);
});

test("hostile values in optional data are escaped and bad links dropped", () => {
  const evil = [{ name: '<script>x</script>', chamber: "senate", contact_url: "javascript:alert(1)", phone: '"><img src=x onerror=1>' }];
  const h = R(top, { reps: { [top.id]: evil }, comments: { [top.id]: [{ title: "<b>t</b>", url: "javascript:1", closes: "2027-01-01" }] } });
  assert.ok(!/<script|<img src=x|<b>t|javascript:/i.test(h));
});

test("file name is a safe slug", () => {
  assert.equal(fileName({ name: "DOW CHEMICAL CO / Freeport #1", id: "1" }, "data"), "dow-chemical-co-freeport-1-data-breakdown");
});

test("multi-year revenue window is the ratio denominator when present", () => {
  const win = { revenue_usd: 40e9, fiscal_year: 2025, window: { from_fy: 2021, to_fy: 2025, years: 5, revenue_usd: 200e9 } };
  const r = revenueRatio(2e6, win);
  assert.equal(r.share, 1e-5); assert.equal(r.perDollar, 100000); assert.equal(r.label, "FY 2021-2025");
  assert.equal(duration(r.seconds), "26.3 minutes");
  const d = buildReport(top, meta, { fin: { Dow: win } }, { style: "data", today: TODAY });
  assert.match(d, /Revenue used for ratios/); assert.match(d, /FY 2021-2025/);
  assert.match(buildReport(top, meta, { fin: { Dow: win } }, { today: TODAY }), /\$200,000,000,000 in revenue \(FY 2021-2025\)/);
});

test("joint venture: each partner gets its own tier totals and revenue, keyed by company key", () => {
  const jv = { ...top, id: "JV1", company: "cpchem_a", companies: ["cpchem_a", "cpchem_b"], tier: "ghgrp_parent",
    links: [{ company: "cpchem_a", ownership_pct: 50 }, { company: "cpchem_b", ownership_pct: 50 }] };
  const m = { ...meta, companies: [{ key: "cpchem_a", name: "Alpha Corp" }, { key: "cpchem_b", name: "Beta Inc" }] };
  const side = { facs: [jv, { ...jv, id: "X", companies: ["cpchem_b"], company: "cpchem_b", pen: 10 }],
    fin: { cpchem_a: { revenue_usd: 1e9, fiscal_year: 2025 }, cpchem_b: { revenue_usd: 2e9, fiscal_year: 2025 } } };
  const d = buildReport(jv, m, side, { style: "data", today: TODAY });
  assert.match(d, /Alpha Corp and Beta Inc/); assert.match(d, /Alpha Corp 50%, Beta Inc 50%/);
  assert.match(d, /Alpha Corp totals by link tier/); assert.match(d, /Beta Inc totals by link tier/); assert.match(d, /never summed across tiers or companies/);
  assert.match(d, /Alpha Corp: revenue compared with fines/); assert.match(d, /Beta Inc: revenue compared with fines/);
  assert.match(d, /GHGRP parent/);
  const fl = buildReport(jv, m, side, { today: TODAY });
  assert.match(fl, /corporate families \(joint venture\)/); assert.equal((fl.match(/Put in perspective/g) || []).length, 2);
});

test("legacy single-company data finds revenue keyed by company key or name", () => {
  for (const key of ["dow", "Dow"]) assert.match(R(top, { fin: { [key]: fin.Dow } }), /Put in perspective/);
});
