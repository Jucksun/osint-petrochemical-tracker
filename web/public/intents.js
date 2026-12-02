// Instant navigation. Understands simple "take me there" requests in the browser so they need no AI
// call at all (answers in a few milliseconds instead of seconds): open a facility, switch dossier tabs,
// filter by company/state/tier, open panels, make a flyer, show an aerial view.
// Anything that is a real question ("which", "how many", "compare"...) returns null and goes to the AI.
// Pure functions, tested in test/intents.test.mjs. The AI's navigate tools emit the same action shapes.

export const STATE_CODES = { alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO",
  connecticut: "CT", delaware: "DE", "district of columbia": "DC", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID",
  illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE",
  nevada: "NV", "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC",
  "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI",
  "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA",
  washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY", "puerto rico": "PR" };

export const TIER_WORDS = { exact: "ex21_exact", ex21_exact: "ex21_exact", strong: "ex21_exact", ghgrp: "ghgrp_parent",
  ghgrp_parent: "ghgrp_parent", parent: "ghgrp_parent", prefix: "ex21_prefix", ex21_prefix: "ex21_prefix",
  token: "token_only", token_only: "token_only", weak: "token_only" };
export const ALL_TIERS = ["ex21_exact", "ghgrp_parent", "ex21_prefix", "token_only"];

const QUESTION = /\?|^(which|what|how|why|when|where|is|are|does|do|did|can|could|should|compare|list|rank|top|most|summari[sz]e|explain|tell|why|who(?! represents))\b/;
const NAV_VERB = /^(?:please\s+)?(?:open|show(?:\s+me)?|go\s+to|goto|pull\s+up|view|bring\s+up|take\s+me\s+to|jump\s+to|display|zoom\s+(?:in\s+)?(?:to|on)|fly\s+to|find|look\s+up|select|switch\s+to|make(?:\s+me)?|generate|create|print|get(?:\s+me)?|give\s+me)\b/;
const TAB_RE = {
  reps: /\b(?:reps?|representatives?|senators?|congress(?:wo)?m[ae]n|congress\s*people|lawmakers|legislators|elected\s+officials|officials|politicians|who\s+represents)\b/g,
  action: /\b(?:take\s+action|comment\s+periods?|public\s+comments?|open\s+comments?|dockets?|how\s+(?:can|do)\s+i\s+comment|comment)\b/g,
  overview: /\b(?:overview|details?|dossier|summary|record)\b/g,
};
const PDF_RE = /\b(?:flyers?|handouts?|leaflets?|pdfs?|printable|print\s*out|data\s+breakdown|breakdown|data\s+sheet)\b/g;
const AERIAL_RE = /\b(?:aerial(?:\s+view)?|satellite(?:\s+view)?|from\s+above|overhead)\b/g;
const FILLER = new Set(("a an the of for at near in on to me my please this that facility facilities plant plants site sites " +
  "page tab view image photo picture map list only just show open and with its it's tabs info information about pull up go " +
  "display bring take jump select switch find look zoom fly make generate create print get give dossier's").split(" "));
const FILTER_FILLER = new Set(("show me only just filter filtered by to for the facilities facility plants plants' sites in from " +
  "owned linked company companies state states tier tiers match matches matched matching all on map list and , set " +
  "restrict limit narrow see view display please everything everything's results").split(" "));
const SELF = /^(?:this|it|that|here|current|selected|this one|that one|the selected one|the current one)$/;

const norm = (s) => String(s || "").toLowerCase().replace(/[“”"']/g, "").replace(/[.!]+$/g, "").replace(/\s+/g, " ").trim();
const words = (s) => s.split(/[\s,]+/).filter(Boolean);

function companies(meta) { return (meta && meta.companies) || (meta && meta.company ? [{ key: String(meta.company).toLowerCase(), name: meta.company }] : []); }

// Pulls company/state/tier words out of a phrase. Returns what it found and the leftover words.
export function parseFilters(text, meta, original = text) {
  let rest = ` ${text} `;
  const found = {};
  for (const c of [...companies(meta)].sort((a, b) => b.name.length - a.name.length)) {
    for (const term of [c.name, c.key].map(norm).filter(Boolean)) {
      const re = new RegExp(`\\b${term.replace(/[^a-z0-9 ]/g, (ch) => "\\" + ch)}\\b`);
      if (re.test(rest)) { found.company = c.key; rest = rest.replace(re, " "); break; }
    }
  }
  if (!found.company) {
    // "Exxon" for ExxonMobil, "Chevron" for "Chevron Phillips": a word of 4+ letters that starts a company key or name.
    const cos = companies(meta);
    for (const w of words(rest)) {
      if (w.length < 4) continue;
      const c = cos.find((x) => norm(x.key).startsWith(w) || norm(x.name).startsWith(w));
      if (c) { found.company = c.key; rest = rest.replace(new RegExp(`\\b${w}\\b`), " "); break; }
    }
  }
  for (const [name, code] of Object.entries(STATE_CODES).sort((a, b) => b[0].length - a[0].length)) {
    const re = new RegExp(`\\b${name}\\b`);
    if (re.test(rest)) { found.state = code; rest = rest.replace(re, " "); break; }
  }
  if (!found.state) {
    // Two-letter codes are ambiguous ("in", "or", "me"), so only accept them in capitals in the original text.
    const m = String(original).match(/\b([A-Z]{2})\b/g) || [];
    const code = m.find((c) => Object.values(STATE_CODES).includes(c));
    if (code) { found.state = code; rest = rest.replace(new RegExp(`\\b${code.toLowerCase()}\\b`), " "); }
  }
  if (/\ball\s+tiers\b|\bevery\s+tier\b/.test(rest)) { found.tiers = [...ALL_TIERS]; rest = rest.replace(/\ball\s+tiers\b|\bevery\s+tier\b/, " "); }
  else {
    const tiers = new Set();
    rest = rest.replace(/\b(ex21_exact|ex21_prefix|token_only|ghgrp_parent|exact|prefix|token|ghgrp|strong|weak)(?:[\s-]+(?:only|match(?:es)?|tier))?\b/g, (_, w) => { tiers.add(TIER_WORDS[w]); return " "; });
    if (tiers.size) found.tiers = [...tiers];
  }
  return { found, rest: words(rest) };
}

function matchFacilities(phrase, facs) {
  const p = norm(phrase);
  if (!p) return [];
  const hay = (f) => norm(`${f.name} ${f.city || ""} ${f.state || ""} ${f.entity || ""}`);
  const exact = facs.filter((f) => norm(f.name) === p);
  if (exact.length) return exact;
  const sub = facs.filter((f) => hay(f).includes(p));
  if (sub.length) return sub;
  const ws = words(p).filter((w) => !FILLER.has(w));
  if (!ws.length) return [];
  return facs.filter((f) => { const h = ` ${hay(f).replace(/[^a-z0-9]+/g, " ")} `; return ws.every((w) => h.includes(` ${w}`)); });
}

const label = (f) => `${f.name}${f.city || f.state ? `, ${[f.city, f.state].filter(Boolean).join(" ")}` : ""}`;
export const pdfUrl = (id, style) => `/print.html?id=${encodeURIComponent(id)}&style=${style === "data" ? "data" : "flyer"}`;

/**
 * @param {string} raw what the user typed
 * @param {{facs: object[], byId: Map, meta: object, sel?: string}} ctx current page state
 * @returns {null | {reply: string, actions: object[], choices?: {label: string, command: string}[]}}
 */
export function routeIntent(raw, ctx) {
  const original = String(raw || "").trim();
  let t = norm(original);
  if (!t || t.length > 120) return null;

  // Whole-site panels and commands.
  if (/^(?:(?:open|show(?: me)?|view|go to)\s+)?(?:the\s+)?(?:revenue\s*(?:vs\.?|versus|and|to)\s*fines|fines\s*(?:vs\.?|versus|and|to)\s*revenue)(?:\s+(?:panel|table|chart|window|page))?$/.test(t))
    return { reply: "Opened **Revenue vs fines**.", actions: [{ type: "panel", panel: "revenue" }] };
  if (/^(?:(?:open|show(?: me)?|view|read)\s+)?(?:the\s+)?(?:methodology|method|how (?:does this|this) work(?:s)?|about (?:the )?data)$/.test(t))
    return { reply: "Opened **Methodology**.", actions: [{ type: "panel", panel: "methodology" }] };
  if (/^(?:clear|reset|remove)(?: all| the)? (?:filters?|highlights?|map|everything|search)$|^show (?:all|everything)(?: facilities)?$/.test(t))
    return { reply: "Filters and highlights cleared.", actions: [{ type: "filter", clear: true }] };
  if (/^(?:export|download|save)(?: the| this)?(?: current| filtered| visible)?(?: list| view| facilities| table)?(?: as| to)? (?:a )?(?:csv|spreadsheet)(?: file)?$/.test(t))
    return { reply: "Downloading the facilities in the current list as CSV.", actions: [{ type: "csv_visible" }] };

  if (QUESTION.test(t) && !/^who represents\b/.test(t)) return null;

  // "show only Texas", "filter by Exxon", "exact matches in Louisiana": every word must be a filter word.
  const { found, rest } = parseFilters(t, ctx.meta, original);
  if (Object.keys(found).length && rest.every((w) => FILTER_FILLER.has(w))) {
    const bits = [found.company && `company ${companies(ctx.meta).find((c) => c.key === found.company)?.name || found.company}`,
      found.state && `state ${found.state}`, found.tiers && `tiers ${found.tiers.join(", ")}`].filter(Boolean);
    return { reply: `Filtered to ${bits.join(", ")}.`, actions: [{ type: "filter", ...found, fit: true }] };
  }

  // Facility navigation: open a dossier, switch its tab, make its PDF, show it from above.
  let tab = null, pdf = null, aerial = false, s = ` ${t} `;
  for (const [k, re] of Object.entries(TAB_RE)) if (s.search(re) >= 0) { tab ||= k; s = s.replace(re, " "); }
  if (s.search(PDF_RE) >= 0) { pdf = /breakdown|data\s+sheet/.test(s) ? "data" : "flyer"; s = s.replace(PDF_RE, " "); }
  if (s.search(AERIAL_RE) >= 0) { aerial = true; s = s.replace(AERIAL_RE, " "); }
  const verb = NAV_VERB.test(t);
  if (!verb && !tab && !pdf && !aerial) return null;
  s = s.replace(NAV_VERB, " ").replace(/\b(?:data|style)\b/g, " ");
  const phrase = words(s).filter((w) => !FILLER.has(w)).join(" ");
  if (words(phrase).length > 8) return null;

  let list;
  const id = (phrase.match(/\b\d{9,15}\b/) || [])[0];
  if (id) list = ctx.byId.has(id) ? [ctx.byId.get(id)] : [];
  else if (!phrase || SELF.test(phrase)) {
    if (!ctx.sel) return (tab || pdf || aerial) ? { reply: "Open a facility first (click a dot or a row), or name one, for example: `reps for Freeport`.", actions: [] } : null;
    list = [ctx.byId.get(ctx.sel)];
  } else list = matchFacilities(phrase, ctx.facs);
  if (!list.length) return null; // let the AI try (maybe it is a question after all)

  const suffix = [tab === "reps" ? "reps" : tab === "action" ? "comment periods" : "", pdf === "data" ? "data breakdown" : pdf ? "flyer" : "", aerial ? "aerial" : ""].filter(Boolean).join(" ");
  if (list.length > 1) {
    const top = [...list].sort((a, b) => (b.pen || 0) - (a.pen || 0));
    if (top.length > 8) return { reply: `${top.length} facilities match "${phrase}". I narrowed the list to them; pick one below or add a city.`,
      actions: [{ type: "filter", q: phrase }], choices: top.slice(0, 8).map((f) => ({ label: label(f), command: `open ${f.id}${suffix ? " " + suffix : ""}` })) };
    return { reply: `${top.length} facilities match "${phrase}". Which one?`, actions: [],
      choices: top.map((f) => ({ label: label(f), command: `open ${f.id}${suffix ? " " + suffix : ""}` })) };
  }
  const f = list[0];
  const actions = [{ type: "open", id: f.id, tab: tab || "overview" }];
  const done = [`Opened **${f.name}**${tab === "reps" ? " on the Representatives tab" : tab === "action" ? " on the Take action tab (open comment periods)" : ""}.`];
  if (aerial && f.lat != null) { actions.push({ type: "aerial", id: f.id }); done.push("Aerial view is in the dossier (approximate position)."); }
  if (pdf) { actions.push({ type: "pdf", id: f.id, style: pdf, url: pdfUrl(f.id, pdf) }); done.push(`${pdf === "data" ? "Data breakdown" : "Flyer"} PDF opened in a new tab; choose **Save as PDF** in the print dialog.`); }
  return { reply: done.join(" "), actions };
}
