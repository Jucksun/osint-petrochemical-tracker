// Loads one facility plus any optional civic/financial data, then renders report.js into print.html.
// URL: /print.html?id=<RegistryID>&style=flyer|data[&auto=1 to open the print dialog right away]
//      /print.html?inv=<key>  an AI investigation report saved in this browser by the terminal
import { esc, safeImage } from "./render.js";
import { buildReport, fileName, STYLES } from "./report.js";
import { buildInvestigation, investigationFileName, loadInvestigation } from "./investigation.js";

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const id = params.get("id") || "";
let style = STYLES.includes(params.get("style")) ? params.get("style") : "flyer";

// Optional files: missing (404) or broken JSON just means that section is hidden.
const opt = (u) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null);
const aerial = (f) => { const d = 0.03, dy = d * 420 / 640;
  return `https://services.arcgisonline.com/arcgis/rest/services/World_Imagery/MapServer/export?bbox=${f.lon - d},${f.lat - dy},${f.lon + d},${f.lat + dy}&bboxSR=4326&imageSR=4326&size=640,420&format=jpg&f=image`; };

async function civicFor(f, side) {
  if (side.reps?.[f.id] || side.comments?.[f.id] || f.reps || f.comment_periods) return;
  const live = await opt(`/api/civic?id=${encodeURIComponent(f.id)}`);
  if (!live) return;
  if (Array.isArray(live.reps)) side.reps = { ...(side.reps || {}), [f.id]: live.reps };
  if (Array.isArray(live.comment_periods)) side.comments = { ...(side.comments || {}), [f.id]: live.comment_periods };
}

function printWhenImagesLoad() {
  const img = $("#report img");
  let done = false;
  const go = () => { if (!done) { done = true; setTimeout(() => window.print(), 150); } };
  img && !img.complete ? (img.addEventListener("load", go, { once: true }), img.addEventListener("error", go, { once: true }), setTimeout(go, 4000)) : go();
}

// Investigation reports were built by the terminal and saved in this browser (localStorage).
function investigationPage(key) {
  const inv = loadInvestigation(key);
  $("#style").closest("label").hidden = true;
  $("#report").innerHTML = buildInvestigation(inv);
  if (inv) document.title = investigationFileName(inv);
  $("#btn-print").addEventListener("click", () => window.print());
  if (inv && params.get("auto") === "1") printWhenImagesLoad();
}

async function main() {
  if (params.get("inv")) return investigationPage(params.get("inv"));
  let facs, meta;
  try {
    [facs, meta] = await Promise.all([fetch("/data/facilities.json").then((r) => r.json()), fetch("/data/meta.json").then((r) => r.json())]);
  } catch {
    $("#report").innerHTML = '<p class="err">Could not load the data files.</p>'; return;
  }
  const f = facs.find((x) => x.id === id);
  if (!f) { $("#report").innerHTML = `<p class="err">No facility with Registry ID "${esc(id)}". <a href="/">Back to the map</a>.</p>`; return; }
  const [reps, comments, fin] = await Promise.all([opt("/data/representatives.json"), opt("/data/comment_periods.json"), opt("/data/financials.json")]);
  const side = { reps, comments, fin, facs }; // facs: per-company tier totals, never blended
  await civicFor(f, side);
  const image = f.lat != null ? safeImage(aerial(f)) : null;

  const render = () => {
    $("#report").innerHTML = buildReport(f, meta, side, { style, image });
    document.title = fileName(f, style); // browsers use the title as the default PDF file name
    document.body.dataset.style = style;
    $("#style").value = style;
  };
  render();
  $("#style").addEventListener("change", (e) => {
    style = e.target.value; params.set("style", style);
    history.replaceState(null, "", `?${params}`); render();
  });
  $("#btn-print").addEventListener("click", () => window.print());
  if (params.get("auto") === "1") printWhenImagesLoad();
}
main();
