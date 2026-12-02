// Multi-company data: company filter, joint ventures, GHGRP tier, prompt. Synthetic rows only.
import test from "node:test";
import assert from "node:assert/strict";

import { companiesOf, facilitiesToCsv, filterFacilities, runTool } from "../src/tools.js";
import { systemPrompt } from "../src/agent.js";

const meta = { company: "3 companies", ex21_as_of: "2026-02-01", counts: { facilities: 4 },
  tiers: { ex21_exact: { facilities: 1 }, ghgrp_parent: { facilities: 2 }, token_only: { facilities: 1 } },
  companies: [{ key: "chevron", name: "Chevron", facilities: 2 }, { key: "phillips66", name: "Phillips 66", facilities: 2 },
    { key: "formosa", name: "Formosa Plastics (US)", facilities: 1 }] };
const f = (id, company, companies, tier, pen, extra = {}) => ({ id, name: `PLANT ${id}`, state: "TX", company, companies, tier, pen, actions: 0, insp: 0, review: tier === "token_only", ...extra });
const facilities = [
  f("1", "chevron", ["chevron"], "ex21_exact", 100),
  f("2", "chevron", ["chevron", "phillips66"], "ghgrp_parent", 50, { entity: "CHEVRON PHILLIPS CHEMICAL CO LP",
    links: [{ company: "chevron", tier: "ghgrp_parent", ownership_pct: 50 }, { company: "phillips66", tier: "ghgrp_parent", ownership_pct: 50 }] }),
  f("3", "phillips66", ["phillips66"], "token_only", 7),
  f("4", "formosa", ["formosa"], "ghgrp_parent", 900),
];
const data = { facilities, meta, byId: new Map(facilities.map((x) => [x.id, x])) };

test("company filter takes a key or part of the display name, and JV plants count for each owner", () => {
  assert.deepEqual(filterFacilities(data, { company: "chevron" }).map((x) => x.id).sort(), ["1", "2"]);
  assert.deepEqual(filterFacilities(data, { company: "Phillips 66" }).map((x) => x.id).sort(), ["2", "3"]);
  assert.deepEqual(filterFacilities(data, { company: "Formosa" }).map((x) => x.id), ["4"]);
  assert.deepEqual(filterFacilities(data, { tier: "ghgrp" }).map((x) => x.id).sort(), ["2", "4"]);
});

test("old single-company rows default to dow", () => {
  assert.deepEqual(companiesOf({ id: "9" }), ["dow"]);
});

test("aggregate by company and dossier show ownership", () => {
  const ctx = { actions: [], sources: [] };
  const agg = runTool("aggregate", { group_by: "company" }, data, ctx).text;
  assert.match(agg, /formosa: 1 facilities, \$900/);
  const d = runTool("facility_detail", { id: "2" }, data, ctx).text;
  assert.match(d, /chevron 50%, phillips66 50%/); assert.match(d, /reports parent "CHEVRON PHILLIPS CHEMICAL CO LP" to EPA GHGRP/);
});

test("CSV carries the company column", () => {
  const csv = facilitiesToCsv(filterFacilities(data, { company: "formosa" }));
  assert.ok(csv.startsWith("RegistryID,Name,Company,")); assert.match(csv, /,formosa,/);
});

test("prompt lists every family and its key", () => {
  const p = systemPrompt(meta);
  assert.match(p, /3 corporate families/); assert.match(p, /Phillips 66 \(company key "phillips66"/); assert.match(p, /ghgrp_parent/);
  assert.match(systemPrompt({ ...meta, companies: undefined, company: "Dow" }), /the Dow corporate family/);
});
