import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOLS, toolDocs } from "../src/tools.js";

const data = {
  meta: { companies: [{ key: "exxonmobil", name: "ExxonMobil" }, { key: "chevron", name: "Chevron" }] },
  facilities: [
    { id: "1", name: "A", state: "TX", tier: "ex21_exact", companies: ["exxonmobil"], pen: 5, actions: 0 },
    { id: "2", name: "B", state: "TX", tier: "token_only", companies: ["exxonmobil"], pen: 0, actions: 0 },
    { id: "3", name: "C", state: "LA", tier: "ex21_exact", companies: ["exxonmobil", "chevron"], pen: 0, actions: 0 },
    { id: "4", name: "D", state: "LA", tier: "ghgrp_parent", companies: ["chevron"], pen: 0, actions: 0 },
  ],
};
const count = (a) => TOOLS.count_facilities.run(a, data, {}).text;

test("count_facilities returns the exact filtered count", () => {
  assert.match(count({ company: "exxonmobil", tier: "ex21_exact" }), /exactly 2 facilities/);
  assert.match(count({ company: "Exxon", state: "tx" }), /exactly 2 facilities/);
  assert.match(count({ company: "chevron" }), /exactly 2 facilities/);
  assert.match(count({ state: "CA" }), /exactly 0 facilities/);
  assert.match(count({}), /exactly 4 facilities/);
});

test("count_facilities shows the tier split only when no tier is given", () => {
  assert.match(count({ company: "exxonmobil" }), /By link tier/);
  assert.doesNotMatch(count({ company: "exxonmobil", tier: "exact" }), /By link tier/);
});

test("count_facilities is listed for the model", () => {
  assert.match(toolDocs(), /count_facilities/);
});
