// Loads the static JSON that ships in /public/data and builds the search index once per isolate.
import { buildIndex } from "./search.js";

let cache = null;

export async function loadData(env, baseUrl) {
  if (cache) return cache;
  const get = async (name) => {
    const res = await env.ASSETS.fetch(new Request(new URL(`/data/${name}.json`, baseUrl)));
    if (!res.ok) throw new Error(`Could not load data/${name}.json (${res.status}). Run scripts/export_data.py.`);
    return res.json();
  };
  // financials.json is optional: it only exists after the revenue collector has run.
  const optional = (name) => get(name).catch(() => ({}));
  const [facilities, chunks, meta, financials] = await Promise.all([get("facilities"), get("chunks"), get("meta"), optional("financials")]);
  cache = { facilities, chunks, meta, financials, index: buildIndex(chunks), byId: new Map(facilities.map((f) => [f.id, f])) };
  return cache;
}

export function resetCache() { cache = null; } // for tests
