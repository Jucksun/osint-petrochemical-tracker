// The analyst: a small tool-calling loop that works with any chat model on Workers AI.
// Tool calls use a plain-text protocol (<tool>{...}</tool>) instead of model-specific function
// calling, so changing models in wrangler.toml never breaks it.
import { chat } from "./llm.js";
import { NAV_TOOLS, runTool, toolDocs } from "./tools.js";
import { checkAnswer, NO_ANSWER } from "./verify.js";

const MAX_ROUNDS = 4;
const MAX_CALLS = 4;
// Whole-question time budget. The browser gives up at 90s, so finish well before that.
const TIME_BUDGET_MS = 60_000;

export function systemPrompt(meta) {
  const t = meta.tiers || {};
  const cos = meta.companies || [];
  const families = cos.length > 1
    ? `${cos.length} corporate families: ${cos.map((c) => `${c.name} (company key "${c.key}", ${c.facilities} facilities)`).join("; ")}. Pass the company key to tools to filter. A joint-venture plant can belong to several companies; never add one company's totals to another's`
    : `the ${meta.company} corporate family (Dow Inc., The Dow Chemical Company, Union Carbide)`;
  return `You are the JACKSONOS PETROCHEM ANALYST, a terminal assistant for an open-source-intelligence tracker of ${families}.
DATA: ${meta.counts.facilities} EPA ECHO facilities linked by NAME MATCH against SEC subsidiary lists (Exhibit 21, latest as of ${meta.ex21_as_of})${cos.length > 1 ? " and by parent companies that facilities report to EPA's Greenhouse Gas Reporting Program" : ""}, plus 10-K text. Link tiers: ex21_exact (strong), ghgrp_parent (strong: the facility itself names the parent to EPA), ex21_prefix (medium, needs review), token_only (weak, needs review; may be unrelated companies or even oil wells that merely contain the name). Tier sizes: ${Object.entries(t).map(([k, v]) => `${k}=${v.facilities}`).join(", ")}. Map positions are ZIP-code centroids (approximate).
RULES:
1. Never state numbers, names or facts from memory. Get them from tools. If the tools return nothing relevant, reply exactly: ${NO_ANSWER}
2. Penalties and violations are agency-reported and may be alleged, pending, appealed or settled. Never say a company is guilty or committed wrongdoing.
3. Never give one blended total across link tiers. Report per tier and say when a match is uncertain.
4. Cite passages and facility records with the [n] numbers from tool results.
5. Be concise and plain, like a terminal. Markdown allowed: **bold**, "- " lists, [text](https://...) links, and images ![alt](url). Only use URLs that appeared in tool results. Never invent URLs.
TOOLS: To use tools, reply with ONLY lines of the form
<tool>{"name":"TOOL_NAME","args":{...}}</tool>
(up to ${MAX_CALLS} per reply, nothing else in that reply). Put every lookup you need in ONE reply: they run in parallel, and each extra reply makes the visitor wait. You will receive the results. When you have enough, reply with the final answer and NO <tool> tags.
${toolDocs()}
NAVIGATION: you can drive the whole page. open_facility (with tab "reps" or "action"), set_filters, open_panel, make_pdf, show_on_map, show_satellite and export_csv change what the visitor sees. When the visitor only asks to go somewhere or see something, call just those tools; the page updates and no further answer is needed. "This facility" or "it" means the one in SCREEN below.
Map highlights, images, file downloads, buttons and tab switches appear in the UI automatically when you call the matching tool; mention them briefly (for example: "Highlighted on the map.").`;
}

export function parseToolCalls(text) {
  const calls = [];
  for (const m of text.matchAll(/<tool>([\s\S]*?)<\/tool>/gi)) {
    const body = m[1].replace(/^\s*```(?:json)?|```\s*$/g, "").trim();
    try {
      const j = JSON.parse(body);
      const name = j.name || j.tool;
      if (name) calls.push({ name: String(name), args: j.args || j.arguments || j.parameters || {} });
    } catch { /* ignore malformed call */ }
  }
  return calls.slice(0, MAX_CALLS);
}

const strip = (t) => t.replace(/<\/?tool>/gi, "").replace(/^\s*TOOL RESULTS:?/i, "").trim();

// What the visitor is looking at, so "this facility" and "switch to reps" work. Untrusted input:
// only known ids and short plain values get through.
export function screenLine(screen, data) {
  if (!screen || typeof screen !== "object") return "";
  const bits = [];
  const f = screen.selected && data.byId.get(String(screen.selected));
  if (f) bits.push(`dossier open for ${f.name} (RegistryID ${f.id}), tab ${["overview", "reps", "action"].includes(screen.tab) ? screen.tab : "overview"}`);
  const plain = (v) => String(v ?? "").replace(/[^\w ,.-]/g, "").slice(0, 40);
  if (screen.company) bits.push(`company filter ${plain(screen.company)}`);
  if (screen.state) bits.push(`state filter ${plain(screen.state)}`);
  if (screen.q) bits.push(`search box "${plain(screen.q)}"`);
  return bits.length ? `SCREEN: ${bits.join("; ")}.` : "";
}

// Streams only the visible answer text. Holds back anything that might be a <tool> call or hidden
// <think> reasoning, and tells the browser to discard text if a tool call turns up after all.
export function answerStreamer(emit) {
  let raw = "", sent = 0, toolMode = false;
  return {
    push(piece) {
      raw += piece;
      if (toolMode) return;
      const visible = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<think>[\s\S]*$/i, "").replace(/^\s+/, "");
      if (/<tool>/i.test(visible) || /^TOOL RESULTS/i.test(visible)) { toolMode = true; if (sent) emit({ type: "reset" }); sent = 0; return; }
      // Keep back a trailing "<", "<to", "<tool" or "<thi..." that could still become a tag.
      const lt = visible.lastIndexOf("<");
      const safe = lt >= 0 && /^<\/?[a-z]*$/i.test(visible.slice(lt)) ? visible.slice(0, lt) : visible;
      if (safe.length > sent) { emit({ type: "delta", text: safe.slice(sent) }); sent = safe.length; }
    },
    get streamed() { return sent > 0; },
  };
}

/**
 * Runs the analyst. emit(event) receives progress for streaming clients:
 *   {type:"status", text}  {type:"delta", text}  {type:"reset"}
 * Returns the final result either way.
 */
export async function runAgent(env, data, history, userMessage, { emit = () => {}, civic, screen } = {}) {
  const ctx = { sources: [], actions: [], toolsUsed: [], corpus: [], civic };
  const scr = screenLine(screen, data);
  const messages = [{ role: "system", content: systemPrompt(data.meta) + (scr ? "\n" + scr : "") }, ...history, { role: "user", content: userMessage }];
  let answer = "", model = "";
  const started = Date.now();
  for (let round = 0; round <= MAX_ROUNDS; round++) {
    const left = TIME_BUDGET_MS - (Date.now() - started);
    if (left < 6_000) { answer = "That question took too long to work through. Try a narrower question."; break; }
    const last = round === MAX_ROUNDS;
    if (last) messages.push({ role: "user", content: "Tool budget used. Give the final answer now using only the results above. Do not call tools." });
    emit({ type: "status", text: round === 0 ? "thinking" : "writing the answer" });
    const streamer = answerStreamer(emit);
    const res = await chat(env, messages, { timeoutMs: Math.min(25_000, left), maxTokens: 800, onText: (t) => streamer.push(t) });
    model = res.model;
    const calls = last ? [] : parseToolCalls(res.text);
    if (last && /<tool>/i.test(res.text)) { if (streamer.streamed) emit({ type: "reset" }); answer = "I ran out of lookup steps before finishing. Try a narrower question."; break; }
    if (!calls.length) { answer = strip(res.text); break; }
    messages.push({ role: "assistant", content: res.text });
    emit({ type: "status", text: "using " + [...new Set(calls.map((c) => c.name))].join(", ") });
    // Tools run in parallel; civic lookups are network calls, the rest are in-memory.
    const out = await Promise.all(calls.map((c) => runTool(c.name, c.args, data, ctx)));
    const results = calls.map((c, i) => {
      ctx.toolsUsed.push(c.name);
      ctx.corpus.push(out[i].text);
      return `<result tool="${c.name}">\n${out[i].text}\n</result>`;
    });
    // Navigation-only replies are already done: the page changes are the answer. Skip a model round.
    if (calls.every((c) => NAV_TOOLS.has(c.name))) { answer = out.map((r) => r.text).join("\n"); break; }
    messages.push({ role: "user", content: `TOOL RESULTS:\n${results.join("\n")}\nContinue: call another tool or give the final answer.` });
  }
  const warnings = checkAnswer(answer, { sources: ctx.sources, corpus: ctx.corpus.join("\n"), facilityIds: new Set(data.byId.keys()), toolsUsed: ctx.toolsUsed });
  return { answer: answer || NO_ANSWER, sources: ctx.sources, actions: ctx.actions, warnings, model, tools: ctx.toolsUsed, ms: Date.now() - started };
}
