// Civic layer for a facility: who represents it, and which public comment periods are open that
// touch the company or the facility's area. Used by the Worker (/api/civic) and by
// scripts/export_civic.mjs (static JSON for the PDF export). Every source is optional: if one fails
// or has no API key, the others still answer and `notes` says what is missing.
//
// Sources (all public):
//   Census Geocoder (no key)            address or point -> congressional + state legislative districts
//   unitedstates/congress-legislators   current US senators and House members (no key)
//   Open States v3 (OPENSTATES_API_KEY) state senators and representatives
//   Federal Register API (no key)       documents with a comment period that has not closed
//   Regulations.gov v4 (REGULATIONS_GOV_API_KEY, an api.data.gov key) open dockets/documents

export const URLS = {
  census: "https://geocoding.geo.census.gov/geocoder/geographies",
  legislators: "https://unitedstates.github.io/congress-legislators/legislators-current.json",
  openstates: "https://v3.openstates.org/people.geo",
  fedreg: "https://www.federalregister.gov/api/v1/documents.json",
  regsgov: "https://api.regulations.gov/v4/documents",
};

export const STATES = { AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado",
  CT: "Connecticut", DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho",
  IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland",
  MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska",
  NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina",
  ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island",
  SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia",
  WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", PR: "Puerto Rico", GU: "Guam",
  VI: "U.S. Virgin Islands", AS: "American Samoa", MP: "Northern Mariana Islands" };

// Phrases used to find comment periods about the company. Quoted so "Dow" does not match "Dow Jones".
// Companies without an entry fall back to the quoted company name from meta.json.
export const COMPANY_TERMS = {
  Dow: ['"Dow Chemical"', '"Dow Inc"', '"Union Carbide"'],
};

const PARTY = { Democrat: "D", Democratic: "D", Republican: "R", Independent: "I", Libertarian: "L", Green: "G" };
const today = (now = new Date()) => now.toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

async function getJson(fetchFn, url, init = {}, timeoutMs = 12_000) {
  const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered HTTP ${res.status}`);
  return res.json();
}

/* ---------- districts ---------- */

// "Congressional District 22" -> 22, at-large ("Congressional District (at Large)", "00", "98") -> 0.
export function districtNumber(layer) {
  if (!layer) return null;
  const raw = String(layer.BASENAME ?? layer.NAME ?? "");
  const n = parseInt(raw.replace(/\D/g, ""), 10);
  if (/at large/i.test(raw) || !Number.isFinite(n) || n === 0 || n === 98) return 0;
  return n;
}

export function parseGeographies(geos) {
  const pick = (re) => { const k = Object.keys(geos || {}).find((x) => re.test(x)); return k ? geos[k]?.[0] : null; };
  const cd = pick(/Congressional Districts/i), up = pick(/Legislative Districts - Upper/i), lo = pick(/Legislative Districts - Lower/i);
  const county = pick(/^Counties$/i);
  return {
    congressional_district: districtNumber(cd),
    congress_session: cd ? (Object.keys(geos).find((x) => /Congressional Districts/i.test(x)).match(/\d+/) || [null])[0] : null,
    state_upper: up ? String(up.BASENAME ?? up.NAME) : null,
    state_lower: lo ? String(lo.BASENAME ?? lo.NAME) : null,
    county: county ? county.NAME || county.BASENAME || null : null,
  };
}

// Try the street address first (exact district), then fall back to the map point (ZIP centroid, approximate).
export async function locate(f, fetchFn = fetch) {
  const common = "benchmark=Public_AR_Current&vintage=Current_Current&format=json";
  if (f.street && f.state) {
    const q = new URLSearchParams({ street: f.street, city: f.city || "", state: f.state, zip: String(f.zip || "").slice(0, 5) });
    try {
      const j = await getJson(fetchFn, `${URLS.census}/address?${q}&${common}`);
      const m = j?.result?.addressMatches?.[0];
      if (m?.geographies) return { ...parseGeographies(m.geographies), precision: "address", matched_address: m.matchedAddress || null };
    } catch { /* fall through to the point */ }
  }
  if (f.lat != null && f.lon != null) {
    const j = await getJson(fetchFn, `${URLS.census}/coordinates?x=${f.lon}&y=${f.lat}&${common}`);
    if (j?.result?.geographies) return { ...parseGeographies(j.result.geographies), precision: f.geo === "zip" ? "zip_centroid" : "point" };
  }
  return { precision: "state_only", congressional_district: null, state_upper: null, state_lower: null, county: null };
}

/* ---------- federal legislators ---------- */

let legCache = null;
export function resetLegislatorCache() { legCache = null; }

async function legislators(fetchFn) {
  if (legCache && Date.now() - legCache.at < 12 * 3600_000) return legCache.list;
  const list = await getJson(fetchFn, URLS.legislators, { cf: { cacheTtl: 43_200, cacheEverything: true } }, 20_000);
  legCache = { at: Date.now(), list };
  return list;
}

export function federalReps(list, state, district) {
  const out = [];
  for (const p of list || []) {
    const t = p.terms?.[p.terms.length - 1];
    if (!t || t.state !== state) continue;
    const isSen = t.type === "sen";
    if (!isSen && (district == null || Number(t.district) !== Number(district))) continue;
    out.push({
      name: p.name?.official_full || [p.name?.first, p.name?.last].filter(Boolean).join(" "),
      chamber: isSen ? "senate" : "house", party: PARTY[t.party] || t.party || null, state,
      district: isSen ? null : Number(t.district) === 0 ? "At-large" : String(t.district),
      phone: t.phone || null, url: t.url || null, contact_url: t.contact_form || t.url || null,
      office: t.address || null, rank: t.state_rank || null, bioguide: p.id?.bioguide || null,
      source: "congress-legislators",
    });
  }
  const order = (r) => (r.chamber === "senate" ? (r.rank === "senior" ? 0 : 1) : 2);
  return out.sort((a, b) => order(a) - order(b));
}

/* ---------- state legislators (Open States) ---------- */

export function stateReps(results, state) {
  return (results || [])
    .filter((p) => p.jurisdiction?.classification === "state" && ["upper", "lower"].includes(p.current_role?.org_classification))
    .map((p) => {
      const office = (p.offices || []).find((o) => o.voice) || (p.offices || [])[0] || {};
      const link = (p.links || [])[0]?.url || null;
      return {
        name: p.name, chamber: p.current_role.org_classification === "upper" ? "state_upper" : "state_lower",
        title: p.current_role.title || null, party: PARTY[p.party] || p.party || null, state,
        district: p.current_role.district != null ? String(p.current_role.district) : null,
        phone: office.voice || null, email: p.email || null, url: link || p.openstates_url || null,
        contact_url: link || p.openstates_url || null, source: "openstates",
      };
    })
    .sort((a, b) => a.chamber.localeCompare(b.chamber) * -1);
}

async function openStates(f, key, fetchFn) {
  const q = new URLSearchParams({ lat: f.lat, lng: f.lon, apikey: key });
  q.append("include", "offices"); q.append("include", "links");
  const j = await getJson(fetchFn, `${URLS.openstates}?${q}`);
  return stateReps(j.results, f.state);
}

/* ---------- comment periods ---------- */

export function companyTerms(meta) {
  if (Array.isArray(meta?.search_terms) && meta.search_terms.length) return meta.search_terms;
  const c = meta?.company;
  return COMPANY_TERMS[c] || (c ? [`"${c}"`] : []);
}

export function areaTerm(f) {
  if (!f.county || !f.state) return null;
  const unit = f.state === "LA" ? "Parish" : f.state === "AK" ? "Borough" : "County";
  const county = String(f.county).replace(/\b(county|parish|borough)\b/i, "").trim()
    .toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  return `"${county} ${unit}" ${STATES[f.state] || f.state}`;
}

export function status(closes, now = today()) {
  if (!closes) return "open";
  const d = daysBetween(now, closes);
  return d < 0 ? "closed" : d <= 7 ? "closing_soon" : "open";
}

export function fedRegItems(results, match, now = today()) {
  return (results || []).filter((d) => d.comments_close_on && d.comments_close_on >= now).map((d) => ({
    title: d.title, agency: (d.agencies || []).map((a) => a.name || a.raw_name).filter(Boolean).join("; ") || null,
    docket_id: (d.docket_ids || [])[0] || null, opens: d.publication_date || null, closes: d.comments_close_on,
    status: status(d.comments_close_on, now), url: d.html_url,
    comment_url: d.regulations_dot_gov_url || d.html_url, type: d.type || null, match, source: "federal_register",
  }));
}

async function fedReg(term, { agency, match }, fetchFn, now) {
  const q = new URLSearchParams({ "conditions[term]": term, "conditions[comment_date][gte]": now, per_page: "10", order: "newest" });
  if (agency) q.append("conditions[agencies][]", agency);
  for (const k of ["title", "type", "agencies", "docket_ids", "publication_date", "comments_close_on", "html_url", "regulations_dot_gov_url"]) q.append("fields[]", k);
  const j = await getJson(fetchFn, `${URLS.fedreg}?${q}`);
  return fedRegItems(j.results, match, now);
}

export function regsGovItems(data, match, now = today()) {
  return (data || []).map((d) => {
    const a = d.attributes || {}, closes = a.commentEndDate ? a.commentEndDate.slice(0, 10) : null;
    return {
      title: a.title, agency: a.agencyId || null, docket_id: a.docketId || null,
      opens: a.commentStartDate ? a.commentStartDate.slice(0, 10) : a.postedDate?.slice(0, 10) || null, closes,
      status: status(closes, now), url: `https://www.regulations.gov/document/${encodeURIComponent(d.id)}`,
      comment_url: `https://www.regulations.gov/commenton/${encodeURIComponent(d.id)}`, type: a.documentType || null,
      match, source: "regulations_gov",
    };
  }).filter((x) => x.closes && x.closes >= now);
}

async function regsGov(term, { agency, match }, key, fetchFn, now) {
  const q = new URLSearchParams({ "filter[searchTerm]": term, "filter[commentEndDate][ge]": now, "page[size]": "10", sort: "commentEndDate" });
  if (agency) q.set("filter[agencyId]", agency);
  const j = await getJson(fetchFn, `${URLS.regsgov}?${q}`, { headers: { "X-Api-Key": key } });
  return regsGovItems(j.data, match, now);
}

export function mergePeriods(items) {
  const seen = new Map();
  for (const it of items) {
    const k = it.docket_id || it.url;
    const prev = seen.get(k);
    // Prefer the Regulations.gov record (direct comment form); keep "company" over "area" as the match reason.
    if (!prev) seen.set(k, it);
    else seen.set(k, { ...prev, ...(it.source === "regulations_gov" ? { comment_url: it.comment_url } : {}),
      match: prev.match === "company" || it.match === "company" ? "company" : "area" });
  }
  return [...seen.values()].sort((a, b) => (a.closes || "9999").localeCompare(b.closes || "9999")).slice(0, 25);
}

/* ---------- everything for one facility ---------- */

export async function civicFor(f, meta, env = {}, { fetchFn = fetch, now = today() } = {}) {
  const notes = [], sources = [];
  const fail = (what) => (e) => { notes.push(`${what} unavailable: ${String(e?.message || e).slice(0, 120)}`); return null; };

  const loc = (await locate(f, fetchFn).catch(fail("Census district lookup"))) ||
    { precision: "state_only", congressional_district: null, state_upper: null, state_lower: null, county: null };
  if (!f.county && loc.county) f = { ...f, county: loc.county.replace(/\s+(County|Parish|Borough)$/i, "") };
  if (loc.precision === "zip_centroid") notes.push("District found from the ZIP code centre because the street address did not geocode. The House and state districts may be off near a boundary.");
  if (loc.precision === "state_only") notes.push("Only the state is known, so only senators are listed.");
  sources.push({ title: "US Census Geocoder", url: "https://geocoding.geo.census.gov/geocoder/" });

  const reps = [];
  const fed = await legislators(fetchFn).catch(fail("Congress member list"));
  if (fed) {
    reps.push(...federalReps(fed, f.state, loc.congressional_district));
    sources.push({ title: "unitedstates/congress-legislators", url: "https://github.com/unitedstates/congress-legislators" });
  }
  if (env.OPENSTATES_API_KEY && f.lat != null) {
    const st = await openStates(f, env.OPENSTATES_API_KEY, fetchFn).catch(fail("State legislators (Open States)"));
    if (st) { reps.push(...st); sources.push({ title: "Open States", url: "https://openstates.org/" }); }
  } else notes.push("State legislators need an Open States API key (OPENSTATES_API_KEY). Find them by address at openstates.org/find_your_legislator.");

  const jobs = [];
  for (const t of companyTerms(meta)) jobs.push(["company", t, null]);
  const area = areaTerm(f);
  if (area) jobs.push(["area", area, "environmental-protection-agency"]);
  const found = [];
  const fr = await Promise.all(jobs.map(([match, term, agency]) => fedReg(term, { agency, match }, fetchFn, now).catch(fail(`Federal Register search ${term}`))));
  fr.forEach((r) => r && found.push(...r));
  sources.push({ title: "Federal Register API", url: "https://www.federalregister.gov/developers/documentation/api/v1" });
  if (env.REGULATIONS_GOV_API_KEY) {
    const rg = await Promise.all(jobs.map(([match, term, agency]) =>
      regsGov(term.replace(/"/g, ""), { agency: agency ? "EPA" : null, match }, env.REGULATIONS_GOV_API_KEY, fetchFn, now).catch(fail(`Regulations.gov search ${term}`))));
    rg.forEach((r) => r && found.push(...r));
    sources.push({ title: "Regulations.gov API", url: "https://open.gsa.gov/api/regulationsgov/" });
  } else notes.push("Regulations.gov dockets need an api.data.gov key (REGULATIONS_GOV_API_KEY). Federal Register results are still shown.");

  const links = [
    { title: "Find your state legislators (Open States)", url: "https://openstates.org/find_your_legislator/" },
    { title: "Open EPA comment periods", url: "https://www.regulations.gov/search/document?agencyIds=EPA&filter=&openForComment=true" },
    { title: "EPA ECHO facility report", url: f.echo_url || `https://echo.epa.gov/detailed-facility-report?fid=${encodeURIComponent(f.id)}` },
    { title: "Report an environmental violation to EPA", url: "https://echo.epa.gov/report-environmental-violations" },
  ];
  return { id: f.id, as_of: now, location: { state: f.state, ...loc }, reps, comment_periods: mergePeriods(found),
    search_terms: jobs.map(([match, term]) => ({ match, term })), links, notes, sources };
}
