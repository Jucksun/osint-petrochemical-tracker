// Tools the AI analyst can call. Each returns { text } for the model plus optional UI effects
// (ctx.actions) and citable sources (ctx.sources). All numbers come from the exported data, never
// from the model's memory.
import { search } from "./search.js";
import { allRatios, ECHO_WINDOW_YEARS, fmtHours } from "../public/ratio.js";

export const money = (n) => "$" + Math.round(Number(n) || 0).toLocaleString("en-US");
const lc = (s) => String(s ?? "").toLowerCase();
const TIERS = { exact: "ex21_exact", ex21_exact: "ex21_exact", strong: "ex21_exact", ghgrp: "ghgrp_parent",
  ghgrp_parent: "ghgrp_parent", parent: "ghgrp_parent", prefix: "ex21_prefix",
  ex21_prefix: "ex21_prefix", token: "token_only", token_only: "token_only", weak: "token_only" };
const FILTER_KEYS = ["company", "state", "city", "name", "tier", "status", "min_penalties", "needs_review", "sort_by"];

// Facilities from the single-company Dow export carry no company field.
export const companiesOf = (f) => f.companies || [f.company || "dow"];

// Accept a company key ("exxonmobil") or any part of its display name ("Exxon").
function companyKey(data, q) {
  if (!q) return null;
  const list = (data.meta && data.meta.companies) || [];
  const hit = list.find((c) => lc(c.key) === lc(q)) || list.find((c) => lc(c.name).includes(lc(q)) || lc(q).includes(lc(c.key)));
  return hit ? hit.key : lc(q).replace(/[^a-z0-9]/g, "");
}

export function filterFacilities(data, a = {}) {
  const co = companyKey(data, a.company);
  const tier = a.tier ? TIERS[lc(a.tier)] : null;
  const review = a.needs_review == null || a.needs_review === "" ? null : a.needs_review === true || lc(a.needs_review) === "true";
  const sorters = { penalties: (x, y) => y.pen - x.pen, actions: (x, y) => y.actions - x.actions,
    inspections: (x, y) => y.insp - x.insp, name: (x, y) => lc(x.name).localeCompare(lc(y.name)) };
  const out = data.facilities.filter((f) =>
    (!co || companiesOf(f).includes(co)) &&
    (!a.state || lc(f.state) === lc(a.state)) &&
    (!a.city || lc(f.city).includes(lc(a.city))) &&
    (!a.name || lc(`${f.name} ${f.entity || ""}`).includes(lc(a.name))) &&
    (!tier || f.tier === tier) &&
    (!a.status || lc(f.status).includes(lc(a.status))) &&
    (a.min_penalties == null || a.min_penalties === "" || f.pen >= Number(a.min_penalties)) &&
    (review === null || f.review === review));
  return out.sort(sorters[a.sort_by] || sorters.penalties);
}

function tierLine(list) {
  const t = {};
  for (const f of list) {
    t[f.tier] ||= { n: 0, pen: 0 };
    t[f.tier].n++;
    t[f.tier].pen += f.pen;
  }
  return Object.entries(t).map(([k, v]) => `${k}: ${v.n} facilities, ${money(v.pen)}`).join("; ") || "none";
}

const line = (f) => `${f.id} | ${companiesOf(f).join("+")} | ${f.name} | ${[f.city, f.state].filter(Boolean).join(", ") || "n/a"} | ${f.tier}` +
  ` | penalties ${money(f.pen)} | formal actions ${f.actions} | ${f.status || "status n/a"}`;

export function addSource(ctx, s) {
  let found = ctx.sources.find((x) => x.chunk === s.chunk && x.url === s.url);
  if (!found) {
    found = { n: ctx.sources.length + 1, ...s };
    ctx.sources.push(found);
  }
  return found.n;
}

export function satelliteUrl(f, zoom = "area") {
  const d = zoom === "close" ? 0.006 : 0.05, w = 640, h = 420, dy = (d * h) / w;
  return "https://services.arcgisonline.com/arcgis/rest/services/World_Imagery/MapServer/export?" +
    `bbox=${f.lon - d},${f.lat - dy},${f.lon + d},${f.lat + dy}&bboxSR=4326&imageSR=4326&size=${w},${h}&format=jpg&f=image`;
}

function resolveFacility(data, ref) {
  const r = String(ref ?? "").trim();
  if (data.byId.has(r)) return { f: data.byId.get(r) };
  const hits = data.facilities.filter((f) => lc(f.name).includes(lc(r))).sort((a, b) => b.pen - a.pen);
  if (hits.length === 1) return { f: hits[0] };
  if (hits.length > 1) return { many: hits.slice(0, 6) };
  return {};
}

export const TOOLS = {
  find_facilities: {
    doc: 'find_facilities {company?:"exxonmobil", state?:"TX", city?, name?, tier?:ex21_exact|ghgrp_parent|ex21_prefix|token_only, status?:"violation", min_penalties?:number, needs_review?:bool, sort_by?:penalties|actions|inspections|name, limit?:<=15} -> matching facilities, with totals per tier',
    run(a, data) {
      const list = filterFacilities(data, a), lim = Math.min(Math.max(Number(a.limit) || 8, 1), 15);
      if (!list.length) return { text: "No facilities matched." };
      return { text: `Matched ${list.length} facilities. By tier: ${tierLine(list)}.\nTop ${Math.min(lim, list.length)} sorted by ${a.sort_by || "penalties"}:\n` +
        list.slice(0, lim).map(line).join("\n") };
    },
  },
  aggregate: {
    doc: 'aggregate {group_by:company|state|tier|entity|status|city, company?, state?, tier?, name?, status?, limit?:<=15} -> facility counts, penalties and formal actions per group',
    run(a, data, ctx) {
      // Models often ask to "group by facility": that is a ranked facility list.
      if (/^(facility|facilities|name|id|registry|site|plant)/i.test(String(a.group_by || ""))) return TOOLS.find_facilities.run(a, data, ctx);
      const key = { company: "company", state: "state", tier: "tier", entity: "entity", status: "status", city: "city" }[a.group_by] || "state";
      const groups = new Map();
      for (const f of filterFacilities(data, { ...a, sort_by: "name" })) {
        const k = key === "company" ? (f.company || "dow") : f[key] || "(none)";
        const g = groups.get(k) || { n: 0, pen: 0, act: 0, mix: {} };
        g.n++; g.pen += f.pen; g.act += f.actions; g.mix[f.tier] = (g.mix[f.tier] || 0) + 1;
        groups.set(k, g);
      }
      const rows = [...groups].sort((x, y) => y[1].pen - x[1].pen).slice(0, Math.min(Number(a.limit) || 10, 15));
      if (!rows.length) return { text: "No facilities matched." };
      return { text: `Grouped by ${key}, sorted by penalties (agency-reported). Groups mix link tiers unless filtered; the tier mix is shown.\n` +
        rows.map(([k, g]) => `${k}: ${g.n} facilities, ${money(g.pen)}, ${g.act} formal actions (tiers ${Object.entries(g.mix).map(([t, c]) => `${t}=${c}`).join(" ")})`).join("\n") };
    },
  },
  count_facilities: {
    doc: 'count_facilities {company?, state?:"TX", tier?:ex21_exact|ghgrp_parent|ex21_prefix|token_only, city?, name?, status?, min_penalties?:number, needs_review?:bool} -> the EXACT number of matching facilities, counted by code. Use it for every "how many" question and repeat its number as-is',
    run(a, data) {
      const list = filterFacilities(data, a);
      const filters = ["company", "state", "tier", "city", "name", "status", "min_penalties", "needs_review"]
        .filter((k) => a[k] != null && a[k] !== "").map((k) => `${k}=${a[k]}`).join(", ") || "none (all facilities)";
      return { text: `COUNT: exactly ${list.length} facilities match (filters: ${filters}). This number is final; do not add, subtract or recount.` +
        (list.length && !a.tier ? `\nBy link tier: ${tierLine(list)}.` : "") };
    },
  },
  facility_detail: {
    doc: "facility_detail {id: RegistryID or facility name} -> full record; also highlights it on the map and adds source links",
    run(a, data, ctx) {
      const { f, many } = resolveFacility(data, a.id ?? a.name);
      if (many) return { text: "Several facilities match. Ask which one, or call again with a RegistryID:\n" + many.map(line).join("\n") };
      if (!f) return { text: "No facility found for that id or name." };
      const n = addSource(ctx, { title: `EPA ECHO: ${f.name}`, url: f.echo_url, type: "facility", chunk: f.id });
      if (f.lat != null) ctx.actions.push({ type: "map", ids: [f.id], label: f.name });
      ctx.actions.push({ type: "open", id: f.id, tab: "overview" });
      ctx.actions.push({ type: "link", title: "EPA ECHO detailed facility report", url: f.echo_url });
      if (f.ex21_url) ctx.actions.push({ type: "link", title: `SEC Exhibit 21 (as of ${f.as_of})`, url: f.ex21_url });
      return { text: `[${n}] ${f.name} (RegistryID ${f.id})\nAddress: ${[f.street, f.city, f.state, f.zip].filter(Boolean).join(", ") || "n/a"}${f.county ? ` (${f.county} County)` : ""}\n` +
        `Company: ${companiesOf(f).join(", ")}${(f.links || []).some((l) => l.ownership_pct != null) ? ` (ownership: ${f.links.filter((l) => l.ownership_pct != null).map((l) => `${l.company} ${l.ownership_pct}%`).join(", ")})` : ""}\n` +
        `Link tier: ${f.tier}${f.tier === "ghgrp_parent" ? ` (facility reports parent "${f.entity}" to EPA GHGRP)` : f.entity ? ` via Exhibit 21 entity "${f.entity}"` : " (name token only)"}${f.review ? " - NEEDS REVIEW" : ""}\n` +
        ((f.links || [f]).filter((l) => l.ai).map((l) => `AI match check${f.links ? ` (${l.company})` : ""}: ${Math.round(l.ai.score * 100)}% (${l.ai.verdict}) - ${l.ai.reason}${l.ai.llm ? "" : " [embeddings only]"}\n`).join("")) +
        `Compliance status: ${f.status || "n/a"}; quarters with non-compliance: ${f.nc_qtrs ?? "n/a"}\n` +
        `Penalties recorded: ${money(f.pen)} (agency-reported; may be alleged, pending, appealed or settled); formal actions: ${f.actions}; inspections: ${f.insp}; last inspection: ${f.last_insp || "n/a"}; last penalty: ${f.last_pen || "n/a"}\n` +
        `Industry: ${f.sic || "n/a"}\nLocation: ${f.lat != null ? `approximate (${f.geo === "zip" ? "ZIP centroid" : "ECHO coordinates"})` : "unmapped (no ZIP)"}` };
    },
  },
  search_documents: {
    doc: 'search_documents {query, doc_type?:"10-K"|"facility"} -> relevant passages from 10-K filings and EPA facility records, numbered for citation',
    run(a, data, ctx) {
      const type = { "10-k": "10-K", "10k": "10-K", facility: "echo_facility_fact", epa: "echo_facility_fact" }[lc(a.doc_type)] || null;
      const hits = search(data.index, a.query || "", { k: 5, type });
      if (!hits.length) return { text: "No passages matched." };
      return { text: hits.map((c) => {
        const n = addSource(ctx, { title: c.title, url: c.url, type: c.type === "10-K" ? "10-K" : "facility", chunk: c.id, excerpt: c.text.slice(0, 160) });
        return `[${n}] (${c.title})\n${c.text.slice(0, 700)}`;
      }).join("\n\n") };
    },
  },
  show_on_map: {
    doc: "show_on_map {ids?:[RegistryID], company?, state?, tier?, name?, city?} -> highlights facilities on the map",
    run(a, data, ctx) {
      const list = Array.isArray(a.ids) && a.ids.length ? a.ids.map((i) => data.byId.get(String(i))).filter(Boolean) : filterFacilities(data, a);
      const mapped = list.filter((f) => f.lat != null);
      if (!mapped.length) return { text: "Nothing to show: no matching facilities have map coordinates." };
      ctx.actions.push({ type: "map", ids: mapped.map((f) => f.id), label: a.state ? `${a.state} facilities` : `${mapped.length} facilities` });
      return { text: `Highlighted ${mapped.length} facilities on the map${list.length > mapped.length ? ` (${list.length - mapped.length} have no coordinates)` : ""}.` };
    },
  },
  show_satellite: {
    doc: 'show_satellite {id, zoom?:"area"|"close"} -> shows an aerial image (location is approximate, from the ZIP code)',
    run(a, data, ctx) {
      const { f, many } = resolveFacility(data, a.id ?? a.name);
      if (many) return { text: "Several facilities match; use a RegistryID:\n" + many.map(line).join("\n") };
      if (!f || f.lat == null) return { text: "No coordinates available for that facility." };
      const zip = f.geo === "zip";
      ctx.actions.push({ type: "image", url: satelliteUrl(f, a.zoom), alt: `Aerial view near ${f.name}`,
        caption: zip ? `Aerial view around ZIP ${f.zip} centroid. Approximate; may not show the facility itself. Imagery: Esri, Maxar, Earthstar Geographics` : `Aerial view of ${f.name}. Imagery: Esri, Maxar, Earthstar Geographics` });
      return { text: `Aerial image shown for ${f.name}. ${zip ? "Position is the ZIP code centroid, so it is approximate." : ""}` };
    },
  },
  revenue_vs_fines: {
    doc: "revenue_vs_fines {company?} -> parent-company revenue (SEC XBRL, latest 5 fiscal years) compared with EPA ECHO penalties (last 5 years), one row per link tier",
    run(a, data, ctx) {
      const all = allRatios(data.financials, data.facilities);
      const list = a.company ? all.filter((r) => lc(`${r.parent} ${r.name} ${r.sec_name}`).includes(lc(a.company))) : all;
      if (!list.length) return { text: all.length ? `No revenue data for that company. Available: ${all.map((r) => r.name).join(", ")}.` : "Revenue data has not been collected yet." };
      return { text: list.map((r) => {
        const n = addSource(ctx, { title: `SEC XBRL revenue: ${r.sec_name || r.name}`, url: r.source_url, type: "10-K", chunk: `fin-${r.parent}` });
        return `[${n}] ${r.name}: revenue FY${r.from_fy}-FY${r.to_fy} (${r.years} fiscal years) ${money(r.revenue)}. ECHO penalties cover formal actions in the last ${ECHO_WINDOW_YEARS} years, so the windows match to within about a year.\n` +
          r.rows.map((x) => `${x.tier}: ${x.facilities} facilities, penalties ${money(x.penalties)}, ${x.penalties ? `$${x.per_million.toFixed(2)} of fines per $1M revenue, ${money(x.revenue_per_1)} of revenue per $1 of fines, about ${fmtHours(x.hours)} of revenue` : "no penalties recorded"}`).join("\n");
      }).join("\n\n") + "\nTiers must not be added together. Penalties are agency-reported and only cover name-linked active facilities." };
    },
  },
  open_facility: {
    doc: 'open_facility {id: RegistryID or name, tab?:"overview"|"reps"|"action"} -> opens the facility dossier on the page (reps = Representatives tab, action = Take action tab with open comment periods)',
    run(a, data, ctx) {
      const { f, many } = resolveFacility(data, a.id ?? a.name);
      if (many) return { text: "Several facilities match. Ask which one, or call again with a RegistryID:\n" + many.map(line).join("\n") };
      if (!f) return { text: "No facility found for that id or name." };
      const tab = ["overview", "reps", "action"].includes(a.tab) ? a.tab : "overview";
      ctx.actions.push({ type: "open", id: f.id, tab });
      if (f.lat != null) ctx.actions.push({ type: "map", ids: [f.id], label: f.name });
      return { text: `Opened the dossier for ${f.name} (RegistryID ${f.id}) on the ${{ overview: "Overview", reps: "Representatives", action: "Take action" }[tab]} tab.` };
    },
  },
  set_filters: {
    doc: 'set_filters {company?, state?:"TX", tiers?:["ex21_exact","ghgrp_parent","ex21_prefix","token_only"], search?:"text", clear?:bool} -> changes the filter panel and facility list the visitor sees (clear resets everything first)',
    run(a, data, ctx) {
      const act = { type: "filter", fit: true };
      if (a.clear === true || lc(a.clear) === "true") act.clear = true;
      if (a.company) act.company = companyKey(data, a.company);
      if (a.state) act.state = String(a.state).toUpperCase().slice(0, 2);
      const tiers = (Array.isArray(a.tiers) ? a.tiers : a.tiers ? String(a.tiers).split(",") : a.tier ? [a.tier] : []).map((t) => TIERS[lc(String(t).trim())]).filter(Boolean);
      if (tiers.length) act.tiers = [...new Set(tiers)];
      if (a.search != null) act.q = String(a.search).slice(0, 80);
      ctx.actions.push(act);
      const list = filterFacilities(data, { company: act.company, state: act.state });
      const shown = tiers.length ? list.filter((f) => tiers.includes(f.tier)) : list;
      return { text: `Filters set${act.clear ? " (cleared first)" : ""}: ${[act.company && `company ${act.company}`, act.state && `state ${act.state}`, tiers.length && `tiers ${tiers.join(",")}`, act.q && `search "${act.q}"`].filter(Boolean).join(", ") || "none"}. About ${shown.length} facilities match before the search text.` };
    },
  },
  open_panel: {
    doc: 'open_panel {panel:"revenue"|"methodology"} -> opens the Revenue vs fines table or the Methodology window',
    run(a, data, ctx) {
      const panel = /method/i.test(a.panel) ? "methodology" : "revenue";
      ctx.actions.push({ type: "panel", panel });
      return { text: `Opened the ${panel === "revenue" ? "Revenue vs fines" : "Methodology"} window.` };
    },
  },
  make_pdf: {
    doc: 'make_pdf {id: RegistryID or name, style?:"flyer"|"data"} -> a printable flyer/handout (plain language, reps, take-action box) or a full data breakdown; the visitor saves it as PDF',
    run(a, data, ctx) {
      const { f, many } = resolveFacility(data, a.id ?? a.name);
      if (many) return { text: "Several facilities match; use a RegistryID:\n" + many.map(line).join("\n") };
      if (!f) return { text: "No facility found for that id or name." };
      const style = lc(a.style).startsWith("data") ? "data" : "flyer";
      const url = `/print.html?id=${encodeURIComponent(f.id)}&style=${style}`;
      ctx.actions.push({ type: "pdf", id: f.id, style, url });
      return { text: `${style === "data" ? "Data breakdown" : "Flyer"} for ${f.name} is ready (a button opens it; the visitor picks Save as PDF).` };
    },
  },
  representatives: {
    doc: "representatives {id: RegistryID or name} -> the facility's US senators, House member (and state legislators when configured), with contact links; also opens the Representatives tab",
    async run(a, data, ctx) {
      const { f, many } = resolveFacility(data, a.id ?? a.name);
      if (many) return { text: "Several facilities match; use a RegistryID:\n" + many.map(line).join("\n") };
      if (!f) return { text: "No facility found for that id or name." };
      ctx.actions.push({ type: "open", id: f.id, tab: "reps" });
      if (!ctx.civic) return { text: "Representative lookup is not available here. The Representatives tab is open." };
      const c = await ctx.civic(f);
      const n = addSource(ctx, { title: "unitedstates/congress-legislators", url: "https://github.com/unitedstates/congress-legislators", type: "civic", chunk: "civic-reps" });
      if (!c.reps?.length) return { text: `No representatives found for ${f.name}. ${(c.notes || []).join(" ")}` };
      return { text: `[${n}] Representatives for ${f.name} (${f.state}${c.location?.congressional_district != null ? `, congressional district ${c.location.congressional_district || "at-large"}` : ""}):\n` +
        c.reps.map((r) => `${r.chamber}: ${r.name} (${r.party || "?"})${r.phone ? ` phone ${r.phone}` : ""}${r.contact_url || r.url ? ` ${r.contact_url || r.url}` : ""}`).join("\n") +
        ((c.notes || []).length ? `\nNotes: ${c.notes.join(" ")}` : "") };
    },
  },
  comment_periods: {
    doc: "comment_periods {id: RegistryID or name} -> open federal public comment periods that mention the company or the facility's county, with links to comment; also opens the Take action tab",
    async run(a, data, ctx) {
      const { f, many } = resolveFacility(data, a.id ?? a.name);
      if (many) return { text: "Several facilities match; use a RegistryID:\n" + many.map(line).join("\n") };
      if (!f) return { text: "No facility found for that id or name." };
      ctx.actions.push({ type: "open", id: f.id, tab: "action" });
      if (!ctx.civic) return { text: "Comment period lookup is not available here. The Take action tab is open." };
      const c = await ctx.civic(f);
      const open = (c.comment_periods || []).filter((p) => p.status !== "closed");
      if (!open.length) return { text: `No open federal comment periods found for ${f.name} right now (searched: ${(c.search_terms || []).map((t) => t.term).join(", ")}).` };
      return { text: `Open comment periods for ${f.name}:\n` + open.slice(0, 8).map((p) => {
        const n = addSource(ctx, { title: p.title, url: p.url, type: "civic", chunk: p.docket_id || p.url });
        return `[${n}] ${p.title} (${p.agency || "agency n/a"}${p.docket_id ? `, docket ${p.docket_id}` : ""}) closes ${p.closes || "n/a"}${p.comment_url ? `; comment at ${p.comment_url}` : ""}`;
      }).join("\n") };
    },
  },
  export_csv: {
    doc: "export_csv {company?, state?, tier?, name?, city?, status?, min_penalties?, needs_review?, sort_by?} -> creates a downloadable CSV of matching facilities",
    run(a, data, ctx) {
      const list = filterFacilities(data, a);
      if (!list.length) return { text: "No facilities matched, so no file was created." };
      const qs = new URLSearchParams();
      for (const k of FILTER_KEYS) if (a[k] != null && a[k] !== "") qs.set(k, String(a[k]));
      const tag = [a.company && companyKey(data, a.company), a.state, a.tier && TIERS[lc(a.tier)]].filter(Boolean).join("-").toLowerCase();
      ctx.actions.push({ type: "file", name: `facilities${tag ? "-" + tag : ""}.csv`, url: `/api/export.csv?${qs}`, rows: list.length });
      return { text: `CSV file created with ${list.length} rows (tiers: ${tierLine(list)}).` };
    },
  },
};

export function toolDocs() { return Object.values(TOOLS).map((t) => "- " + t.doc).join("\n"); }

// Tools that only change what the visitor sees. When a reply calls nothing else, the agent can finish
// without a second model round, because the model does not need their results to answer.
export const NAV_TOOLS = new Set(["open_facility", "set_filters", "open_panel", "make_pdf", "show_on_map", "show_satellite", "export_csv"]);

// Returns { text } directly for in-memory tools, or a promise for the network ones (representatives,
// comment_periods). The agent awaits all of them together.
export function runTool(name, args, data, ctx) {
  const t = TOOLS[name];
  if (!t) return { text: `Unknown tool "${name}". Available: ${Object.keys(TOOLS).join(", ")}.` };
  const failed = (e) => ({ text: `Tool ${name} failed: ${e?.message || e}` });
  try {
    const r = t.run(args && typeof args === "object" ? args : {}, data, ctx);
    return r && typeof r.then === "function" ? r.catch(failed) : r;
  } catch (e) {
    return failed(e);
  }
}

const COLS = [["RegistryID", "id"], ["Name", "name"], ["Company", "company"], ["Street", "street"], ["City", "city"], ["State", "state"], ["ZIP", "zip"],
  ["County", "county"], ["LinkTier", "tier"], ["MatchedExhibit21Entity", "entity"], ["NeedsReview", "review"],
  ["ComplianceStatus", "status"], ["PenaltiesUSD", "pen"], ["FormalActions", "actions"], ["Inspections", "insp"],
  ["LastInspection", "last_insp"], ["LastPenalty", "last_pen"], ["LocationPrecision", "geo"], ["Lat", "lat"], ["Lon", "lon"],
  ["EchoUrl", "echo_url"], ["Exhibit21Url", "ex21_url"]];

export function facilitiesToCsv(list) {
  const cell = (v) => {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [COLS.map((c) => c[0]).join(","), ...list.map((f) => COLS.map(([, k]) => cell(f[k])).join(","))].join("\r\n") + "\r\n";
}
