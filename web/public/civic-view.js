// HTML for the dossier's Representatives and Take action tabs. Pure functions (tested in test/civic.test.mjs).
// Everything from /api/civic comes from outside services, so it is escaped and links go through safeUrl.
import { esc, safeUrl } from "./render.js";

export const CHAMBER = { senate: "US Senate", house: "US House", state_upper: "State Senate", state_lower: "State House" };
const PSTATUS = { closing_soon: "CLOSING SOON", open: "OPEN", closed: "CLOSED" };
export const extLink = (u, t, cls = "") => { const h = safeUrl(u); return h ? `<a class="${cls}" href="${esc(h)}" target="_blank" rel="noopener noreferrer">${esc(t)}</a>` : ""; };

export function repsHtml(c) {
  if (!c.reps.length) return '<p class="dim">No representatives found for this location.</p>';
  const loc = c.location || {};
  const where = [loc.congressional_district != null ? `Congressional district ${loc.congressional_district === 0 ? "at-large" : loc.congressional_district}` : null,
    loc.state_upper ? `state senate ${loc.state_upper}` : null, loc.state_lower ? `state house ${loc.state_lower}` : null].filter(Boolean).join(" · ");
  const groups = Object.keys(CHAMBER).map((k) => [k, c.reps.filter((r) => r.chamber === k)]).filter(([, l]) => l.length);
  return `${where ? `<p class="dim">${esc(where)}${loc.precision === "address" ? " (from street address)" : loc.precision === "zip_centroid" ? " (approximate, from ZIP)" : ""}</p>` : ""}` +
    groups.map(([k, list]) => `<div class="grp">${CHAMBER[k]}</div><ul class="reps">` + list.map((r) =>
      `<li><b>${esc(r.name)}</b> <span class="dim">${esc([r.party, r.district ? (k === "senate" ? "" : "District " + r.district) : ""].filter(Boolean).join(" · "))}</span>
       <div class="rl">${r.phone ? `<a href="tel:${esc(r.phone.replace(/[^\d+]/g, ""))}">${esc(r.phone)}</a>` : ""}${extLink(r.contact_url, "Contact")}${r.url && r.url !== r.contact_url ? extLink(r.url, "Website") : ""}${r.email ? `<a href="mailto:${esc(r.email)}">Email</a>` : ""}</div></li>`).join("") + "</ul>").join("");
}

export function actionHtml(c, f) {
  const p = c.comment_periods || [];
  const list = p.length ? '<ul class="periods">' + p.map((x) =>
    `<li><span class="st st-${esc(x.status)}">${PSTATUS[x.status] || esc(x.status)}</span> closes ${esc(x.closes || "n/a")} <span class="dim">· ${x.match === "company" ? "mentions the company" : "this county"}</span>
     <div>${extLink(x.url, x.title)}</div><div class="dim">${esc([x.agency, x.docket_id && "Docket " + x.docket_id].filter(Boolean).join(" · "))}</div>
     ${x.comment_url && x.comment_url !== x.url ? `<div>${extLink(x.comment_url, "Submit a comment", "btn")}</div>` : ""}</li>`).join("") + "</ul>"
    : '<p class="dim">No open federal comment periods found that mention the company or this county right now.</p>';
  const terms = (c.search_terms || []).map((t) => esc(t.term)).join(", ");
  return `<div class="grp">Open public comment periods</div>${list}${terms ? `<p class="dim small">Searched: ${terms}</p>` : ""}
    <div class="grp">Other ways to act</div><ul class="plain">${(c.links || []).map((l) => `<li>${extLink(l.url, l.title)}</li>`).join("")}</ul>`;
}

