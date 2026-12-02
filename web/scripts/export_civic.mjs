// Writes public/data/representatives.json and public/data/comment_periods.json, keyed by RegistryID,
// for the PDF/handout export and anything else that wants the civic data without calling /api/civic.
//
//   node web/scripts/export_civic.mjs                 # all facilities
//   node web/scripts/export_civic.mjs --limit 20      # quick test run
//   OPENSTATES_API_KEY=... REGULATIONS_GOV_API_KEY=... node web/scripts/export_civic.mjs
//
// Keys are optional. Without them you still get US senators, House members and Federal Register
// comment periods. The live site does not need this file: the dossier tabs call /api/civic.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { civicFor } from "../src/civic.js";

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "data");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const limit = Number(arg("--limit", 0)) || Infinity;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

const facs = JSON.parse(await readFile(path.join(DATA, "facilities.json"), "utf8")).slice(0, limit);
const meta = JSON.parse(await readFile(path.join(DATA, "meta.json"), "utf8"));
const reps = {}, periods = {}, notes = new Map();
let n = 0;
for (const f of facs) {
  const c = await civicFor(f, meta, process.env);
  reps[f.id] = c.reps;
  periods[f.id] = c.comment_periods;
  for (const x of c.notes) notes.set(x.replace(/\d+/g, "#"), x);
  if (++n % 10 === 0) console.log(`${n}/${facs.length}`);
  await pause(250); // be polite to the free public APIs
}
await writeFile(path.join(DATA, "representatives.json"), JSON.stringify(reps));
await writeFile(path.join(DATA, "comment_periods.json"), JSON.stringify(periods));
console.log(`wrote ${n} facilities; ${Object.values(periods).filter((p) => p.length).length} have open comment periods`);
for (const x of notes.values()) console.log("note:", x);
