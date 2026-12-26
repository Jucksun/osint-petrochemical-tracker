// The model picker in the terminal. Each option is a chain of models tried in order, with optional
// daily limits so the slower or costlier models cannot eat the free Workers AI allowance (or, later,
// a paid API budget). Override the whole list with the MODEL_OPTIONS var in wrangler.toml (JSON).
import { DEFAULT_MODELS, modelList } from "./llm.js";

export const DEFAULT_OPTIONS = [
  { id: "fast", label: "Fast", note: "Quick answers (Llama 3.3 70B).", models: [], daily_limit: 0 },
  { id: "thorough", label: "Thorough", note: "Thinks before answering (GLM 4.7 Flash): slower, better at multi-step questions.",
    models: ["@cf/zai-org/glm-4.7-flash"], daily_limit: 15, site_daily_limit: 500, max_tokens: 2500, round_seconds: 40 },
];

const clean = (o) => ({ id: String(o.id).slice(0, 30), label: String(o.label || o.id).slice(0, 40), note: String(o.note || "").slice(0, 160),
  models: Array.isArray(o.models) ? o.models.map(String) : modelList(o.models), daily_limit: Math.max(0, Number(o.daily_limit) || 0),
  site_daily_limit: Math.max(0, Number(o.site_daily_limit) || 0),
  // Thinking models write hidden reasoning that counts toward max_tokens, so they need more room and time.
  max_tokens: Math.min(4000, Math.max(200, Number(o.max_tokens) || 800)), round_seconds: Math.min(50, Math.max(10, Number(o.round_seconds) || 25)) });

export function modelOptions(env) {
  if (env.MODEL_OPTIONS) {
    try {
      const list = JSON.parse(env.MODEL_OPTIONS);
      if (Array.isArray(list) && list.length) return list.filter((o) => o && o.id).map(clean);
    } catch { console.error("MODEL_OPTIONS is not valid JSON; using the defaults"); }
  }
  return DEFAULT_OPTIONS.map(clean);
}

// The first option is the default and should have no limit. An option with no models uses CHAT_MODELS.
// Every chain ends with the CHAT_MODELS fallbacks, so a failing premium model still gets an answer.
export function chainFor(option, env) {
  const base = modelList(env.CHAT_MODELS || DEFAULT_MODELS);
  return [...new Set([...(option.models.length ? option.models : base), ...base])];
}

/* ---------- daily limits ---------- */
// Counted per visitor (hashed IP) and per site, reset at midnight UTC. Stored in the Cloudflare cache,
// which is per data centre, so this is a soft limit; it needs no extra setup. In-memory when there is no cache (tests).
const mem = new Map();
const day = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const secondsLeftToday = (now = Date.now()) => Math.max(60, Math.ceil((Date.parse(day(now) + "T00:00:00Z") + 86_400_000 - now) / 1000));

async function sha(s) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function readCount(origin, key) {
  const cache = globalThis.caches?.default;
  if (!cache) return mem.get(key) || 0;
  const hit = await cache.match(new Request(`${origin}/api/_quota/${key}`)).catch(() => null);
  return hit ? Number(await hit.text()) || 0 : 0;
}

async function writeCount(origin, key, n, now, ttl = secondsLeftToday(now)) {
  const cache = globalThis.caches?.default;
  if (!cache) { mem.set(key, n); return; }
  await cache.put(new Request(`${origin}/api/_quota/${key}`), new Response(String(n), { headers: { "cache-control": `public, max-age=${ttl}` } })).catch(() => {});
}

async function keys(option, ip, now) {
  const d = day(now);
  return { user: await sha(`${d}|${option.id}|${ip}`), site: await sha(`${d}|${option.id}|site`) };
}

// How many questions this visitor has left today on this option (null = unlimited).
export async function remaining(option, ip, origin, now = Date.now()) {
  if (!option.daily_limit && !option.site_daily_limit) return null;
  const k = await keys(option, ip, now);
  const [u, s] = await Promise.all([readCount(origin, k.user), readCount(origin, k.site)]);
  const left = [option.daily_limit ? option.daily_limit - u : Infinity, option.site_daily_limit ? option.site_daily_limit - s : Infinity];
  return Math.max(0, Math.min(...left));
}

// Uses one question from the allowance. Returns false when the visitor or the site is over the limit.
export async function take(option, ip, origin, now = Date.now()) {
  if (!option.daily_limit && !option.site_daily_limit) return true;
  const k = await keys(option, ip, now);
  const [u, s] = await Promise.all([readCount(origin, k.user), readCount(origin, k.site)]);
  if ((option.daily_limit && u >= option.daily_limit) || (option.site_daily_limit && s >= option.site_daily_limit)) return false;
  await Promise.all([writeCount(origin, k.user, u + 1, now), writeCount(origin, k.site, s + 1, now)]);
  return true;
}

/* ---------- weekly token allowance ---------- */
// Each visitor (hashed IP) gets WEEKLY_TOKEN_LIMIT tokens of AI work a week (default 10,000; 0 turns it
// off), counting everything the model reads and writes, which is what Workers AI bills. Cached answers
// are free. Resets Monday 00:00 UTC. Same soft, per-data-centre storage as the daily limits above.
export const DEFAULT_WEEKLY_TOKENS = 10_000;
export const weeklyLimit = (env) => {
  const n = Number(env?.WEEKLY_TOKEN_LIMIT);
  return env?.WEEKLY_TOKEN_LIMIT === undefined || env?.WEEKLY_TOKEN_LIMIT === "" || !Number.isFinite(n) ? DEFAULT_WEEKLY_TOKENS : Math.max(0, Math.floor(n));
};
// Start of this week (Monday 00:00 UTC) and the time until the next one.
export function weekStart(now = Date.now()) {
  const d = new Date(Date.parse(day(now) + "T00:00:00Z"));
  return d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000;
}
export const msToNextWeek = (now = Date.now()) => weekStart(now) + 7 * 86_400_000 - now;
const weekKey = (ip, now) => sha(`${new Date(weekStart(now)).toISOString().slice(0, 10)}|tokens|${ip}`);

export async function weekUsed(ip, origin, now = Date.now()) { return readCount(origin, await weekKey(ip, now)); }
export async function addWeekUse(ip, origin, tokens, now = Date.now()) {
  if (!(tokens > 0)) return;
  const k = await weekKey(ip, now);
  const used = await readCount(origin, k);
  await writeCount(origin, k, used + Math.ceil(tokens), now, Math.max(60, Math.ceil(msToNextWeek(now) / 1000)));
}

// "2d 5h", "3h 10m", "12m"
export function waitText(ms) {
  const m = Math.max(1, Math.ceil(ms / 60_000)), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
}
export const weeklyLimitError = (limit, now = Date.now()) => ({ code: "weekly_limit", error:
  `You have used this week's AI allowance (${limit.toLocaleString("en-US")} tokens per visitor). It resets Monday 00:00 UTC, in ${waitText(msToNextWeek(now))}. ` +
  "The map, tables and instant commands (type help) still work." });

export function resetQuotas() { mem.clear(); } // for tests
