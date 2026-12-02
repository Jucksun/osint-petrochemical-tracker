// Representatives + comment periods, with every outside service faked (no network).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { areaTerm, civicFor, companyTerms, districtNumber, federalReps, mergePeriods, parseGeographies, resetLegislatorCache, stateReps, status } from "../src/civic.js";
import { actionHtml, repsHtml } from "../public/civic-view.js";
import worker from "../src/worker.js";
import { resetCache } from "../src/data.js";

const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const ASSETS = { async fetch(req) {
  try { return new Response(await readFile(path.join(PUB, new URL(req.url).pathname))); } catch { return new Response("", { status: 404 }); }
} };

const GEOS = {
  "120th Congressional Districts": [{ NAME: "Congressional District 22", BASENAME: "22" }],
  "2026 State Legislative Districts - Upper": [{ NAME: "State Senate District 17", BASENAME: "17" }],
  "2026 State Legislative Districts - Lower": [{ NAME: "State House District 25", BASENAME: "25" }],
  Counties: [{ NAME: "Brazoria County" }],
};
const LEGS = [
  { id: { bioguide: "S1" }, name: { official_full: "Senior Senator" }, terms: [{ type: "sen", state: "TX", party: "Republican", state_rank: "senior", phone: "202-224-0001", url: "https://senior.senate.gov", contact_form: "https://senior.senate.gov/contact" }] },
  { id: { bioguide: "S2" }, name: { official_full: "Junior Senator" }, terms: [{ type: "sen", state: "TX", party: "Republican", state_rank: "junior", url: "https://junior.senate.gov" }] },
  { id: { bioguide: "H1" }, name: { official_full: "District Rep" }, terms: [{ type: "rep", state: "TX", district: 22, party: "Democrat", phone: "202-225-0022", url: "https://rep22.house.gov" }] },
  { id: { bioguide: "H2" }, name: { official_full: "Other Rep" }, terms: [{ type: "rep", state: "TX", district: 9, party: "Democrat" }] },
  { id: { bioguide: "X" }, name: { official_full: "Other State" }, terms: [{ type: "sen", state: "LA", party: "Republican" }] },
];
const FR = (close) => ({ results: [
  { title: "Air Plan Approval; Texas; Brazoria County", type: "Proposed Rule", agencies: [{ name: "Environmental Protection Agency" }], docket_ids: ["EPA-R06-OAR-2026-0001"],
    publication_date: "2026-11-20", comments_close_on: close, html_url: "https://www.federalregister.gov/d/2026-1", regulations_dot_gov_url: "https://www.regulations.gov/commenton/EPA-R06-OAR-2026-0001-0001" },
  { title: "Old closed notice", comments_close_on: "2020-01-01", html_url: "https://www.federalregister.gov/d/old" }] });

function fakeFetch({ addressMatch = true, fail = [] } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url); calls.push({ url: u, init });
    if (fail.some((h) => u.hostname.includes(h))) return new Response("down", { status: 503 });
    const ok = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
    if (u.hostname === "geocoding.geo.census.gov") {
      if (u.pathname.endsWith("/address")) return ok({ result: { addressMatches: addressMatch ? [{ matchedAddress: "2301 N BRAZOSPORT BLVD, FREEPORT, TX", geographies: GEOS }] : [] } });
      return ok({ result: { geographies: GEOS } });
    }
    if (u.hostname === "unitedstates.github.io") return ok(LEGS);
    if (u.hostname === "v3.openstates.org") return ok({ results: [
      { name: "State Sen", party: "Republican", jurisdiction: { classification: "state" }, current_role: { org_classification: "upper", district: "17", title: "Senator" }, offices: [{ voice: "512-463-0117" }], openstates_url: "https://openstates.org/person/a" },
      { name: "State Rep", party: "Democratic", jurisdiction: { classification: "state" }, current_role: { org_classification: "lower", district: "25" }, email: "rep@house.texas.gov", links: [{ url: "https://house.texas.gov/rep25" }] },
      { name: "Federal Dup", jurisdiction: { classification: "country" }, current_role: { org_classification: "lower" } }] });
    if (u.hostname === "www.federalregister.gov") return ok(FR("2026-12-06"));
    if (u.hostname === "api.regulations.gov") return ok({ data: [{ id: "EPA-R06-OAR-2026-0001-0001", attributes: { title: "Air Plan Approval", agencyId: "EPA", docketId: "EPA-R06-OAR-2026-0001", commentEndDate: "2026-12-06T04:59:59Z", commentStartDate: "2026-11-20T05:00:00Z" } }] });
    return new Response("?", { status: 404 });
  };
  return { fn, calls };
}

const FAC = { id: "110000460893", name: "DOW CHEMICAL CO FREEPORT", street: "2301 N BRAZOSPORT BLVD", city: "FREEPORT", state: "TX", zip: "77541", county: "BRAZORIA", lat: 28.98, lon: -95.36, geo: "zip" };
const META = { company: "Dow" };
const NOW = "2026-12-02";

test.beforeEach(() => resetLegislatorCache());

test("district parsing handles numbered and at-large districts", () => {
  assert.equal(districtNumber({ BASENAME: "22" }), 22);
  assert.equal(districtNumber({ BASENAME: "00" }), 0);
  assert.equal(districtNumber({ NAME: "Congressional District (at Large)" }), 0);
  assert.equal(districtNumber(null), null);
  const g = parseGeographies(GEOS);
  assert.deepEqual([g.congressional_district, g.state_upper, g.state_lower, g.county], [22, "17", "25", "Brazoria County"]);
});

test("federal reps: both senators (senior first) plus only the matching House member", () => {
  const r = federalReps(LEGS, "TX", 22);
  assert.deepEqual(r.map((x) => x.name), ["Senior Senator", "Junior Senator", "District Rep"]);
  assert.equal(r[0].contact_url, "https://senior.senate.gov/contact");
  assert.equal(r[2].party, "D"); assert.equal(r[2].district, "22");
  assert.deepEqual(federalReps(LEGS, "TX", null).map((x) => x.chamber), ["senate", "senate"]);
});

test("state reps come only from state jurisdictions", () => {
  const r = stateReps([{ name: "A", jurisdiction: { classification: "country" }, current_role: { org_classification: "lower" } },
    { name: "B", jurisdiction: { classification: "state" }, current_role: { org_classification: "lower", district: 4 } }], "TX");
  assert.deepEqual(r.map((x) => [x.name, x.chamber, x.district]), [["B", "state_lower", "4"]]);
});

test("search terms: quoted company phrases and county/parish area term", () => {
  assert.ok(companyTerms(META).includes('"Dow Chemical"'));
  assert.deepEqual(companyTerms({ company: "Acme" }), ['"Acme"']);
  assert.deepEqual(companyTerms({ company: "Dow", search_terms: ['"X"'] }), ['"X"']);
  assert.equal(areaTerm(FAC), '"Brazoria County" Texas');
  assert.equal(areaTerm({ county: "CALCASIEU", state: "LA" }), '"Calcasieu Parish" Louisiana');
  assert.equal(areaTerm({ state: "LA" }), null);
});

test("status and merge: closing soon flagged, duplicates collapsed, company match wins", () => {
  assert.equal(status("2026-12-06", NOW), "closing_soon");
  assert.equal(status("2027-01-30", NOW), "open");
  assert.equal(status("2026-11-01", NOW), "closed");
  const m = mergePeriods([
    { docket_id: "D1", url: "a", closes: "2026-12-20", match: "area", source: "federal_register", comment_url: "a" },
    { docket_id: "D1", url: "b", closes: "2026-12-20", match: "company", source: "regulations_gov", comment_url: "https://www.regulations.gov/commenton/x" },
    { docket_id: "D0", url: "c", closes: "2026-12-05", match: "area", source: "federal_register" }]);
  assert.deepEqual(m.map((x) => x.docket_id), ["D0", "D1"]);
  assert.equal(m[1].match, "company"); assert.equal(m[1].comment_url, "https://www.regulations.gov/commenton/x");
});

test("civicFor without keys: federal reps + Federal Register, notes explain what is missing", async () => {
  const { fn, calls } = fakeFetch();
  const c = await civicFor(FAC, META, {}, { fetchFn: fn, now: NOW });
  assert.equal(c.location.precision, "address");
  assert.deepEqual(c.reps.map((r) => r.chamber), ["senate", "senate", "house"]);
  assert.equal(c.comment_periods.length, 1, "closed notices are dropped and duplicates merged");
  const p = c.comment_periods[0];
  assert.deepEqual([p.status, p.closes, p.docket_id], ["closing_soon", "2026-12-06", "EPA-R06-OAR-2026-0001"]);
  assert.ok(c.notes.some((n) => /OPENSTATES_API_KEY/.test(n)));
  assert.ok(c.notes.some((n) => /REGULATIONS_GOV_API_KEY/.test(n)));
  assert.ok(!calls.some((x) => /openstates|regulations\.gov/.test(x.url.hostname)), "no keyed calls without keys");
  const fr = calls.filter((x) => x.url.hostname === "www.federalregister.gov");
  assert.ok(fr.every((x) => x.url.searchParams.get("conditions[comment_date][gte]") === NOW));
  assert.ok(fr.some((x) => x.url.searchParams.get("conditions[agencies][]") === "environmental-protection-agency"));
});

test("civicFor with keys adds state legislators and Regulations.gov (key in header, not URL)", async () => {
  const { fn, calls } = fakeFetch();
  const c = await civicFor(FAC, META, { OPENSTATES_API_KEY: "os", REGULATIONS_GOV_API_KEY: "rg" }, { fetchFn: fn, now: NOW });
  assert.deepEqual(c.reps.map((r) => r.chamber), ["senate", "senate", "house", "state_upper", "state_lower"]);
  const rg = calls.find((x) => x.url.hostname === "api.regulations.gov");
  assert.equal(rg.init.headers["X-Api-Key"], "rg"); assert.ok(!rg.url.search.includes("rg&") && !rg.url.searchParams.has("api_key"));
  assert.equal(c.comment_periods.length, 1);
  assert.match(c.comment_periods[0].comment_url, /regulations\.gov\/commenton/);
  assert.ok(!c.notes.some((n) => /API_KEY/.test(n)));
});

test("falls back to the ZIP point when the address does not geocode, and survives outages", async () => {
  const a = await civicFor(FAC, META, {}, { fetchFn: fakeFetch({ addressMatch: false }).fn, now: NOW });
  assert.equal(a.location.precision, "zip_centroid"); assert.ok(a.notes.some((n) => /ZIP/.test(n)));
  const b = await civicFor(FAC, META, {}, { fetchFn: fakeFetch({ fail: ["census", "federalregister"] }).fn, now: NOW });
  assert.equal(b.location.precision, "state_only");
  assert.deepEqual(b.reps.map((r) => r.chamber), ["senate", "senate"], "senators still listed from the state");
  assert.equal(b.comment_periods.length, 0);
  assert.ok(b.notes.some((n) => /Census/.test(n)) && b.notes.some((n) => /Federal Register/.test(n)));
});

test("views escape outside text and drop unsafe links", () => {
  const c = { location: { congressional_district: 22, precision: "address" },
    reps: [{ name: "<img src=x onerror=alert(1)>", chamber: "house", party: "D", district: "22", phone: "202-225-0022", contact_url: "javascript:alert(1)", url: "https://ok.house.gov" }],
    comment_periods: [{ title: "<b>T</b>", status: "closing_soon", closes: "2026-12-06", match: "company", url: "https://www.federalregister.gov/d/1", comment_url: "https://www.regulations.gov/commenton/1", docket_id: "D1" }],
    links: [{ title: "x", url: "https://echo.epa.gov" }], search_terms: [{ term: '"Dow Chemical"' }] };
  const r = repsHtml(c), a = actionHtml(c);
  assert.ok(!/<img|javascript:/.test(r)); assert.match(r, /Congressional district 22/); assert.match(r, /tel:202-225-0022|tel:2022250022/);
  assert.ok(!/<b>T/.test(a)); assert.match(a, /CLOSING SOON/); assert.match(a, /Submit a comment/);
  assert.match(actionHtml({ ...c, comment_periods: [] }), /No open federal comment periods/);
});

test("/api/civic validates the id and returns the facility's civic data", async () => {
  resetCache();
  const facs = JSON.parse(await readFile(path.join(PUB, "data/facilities.json"), "utf8"));
  const real = globalThis.fetch;
  globalThis.fetch = fakeFetch().fn;
  try {
    const env = { ASSETS };
    assert.equal((await worker.fetch(new Request("https://x.test/api/civic?id=abc"), env)).status, 400);
    assert.equal((await worker.fetch(new Request("https://x.test/api/civic?id=999999999999"), env)).status, 404);
    const f = facs.find((x) => x.state === "TX" && x.lat != null);
    const r = await worker.fetch(new Request(`https://x.test/api/civic?id=${f.id}`, { headers: { "cf-connecting-ip": "civic-test" } }), env);
    const j = await r.json();
    assert.equal(r.status, 200); assert.equal(j.id, f.id);
    assert.ok(j.reps.some((x) => x.chamber === "senate"));
    assert.match(r.headers.get("cache-control"), /max-age/);
  } finally { globalThis.fetch = real; }
});
