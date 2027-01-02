// Chat client with a model fallback chain and streaming. Tolerates the different response shapes
// Workers AI models return, so swapping models in wrangler.toml needs no code change.
//
// Providers (pick per entry in CHAT_MODELS):
//   "@cf/..."        Cloudflare Workers AI through the AI binding. Free tier, no key.
//   "ext:<model>"    Any OpenAI-compatible /chat/completions API (a paid model later). Needs the
//                    LLM_API_BASE var (e.g. https://api.openai.com/v1) and the LLM_API_KEY secret.
// To upgrade later, put "ext:<model>" first in CHAT_MODELS and keep a free @cf model after it as fallback.

// Fast, non-reasoning models first. Reasoning ("thinking") models such as GLM-4.7-flash spend most of
// their time writing hidden thoughts before the first visible word, so they are only a fallback.
// Llama 4 Scout was first until it turned out to write broken tool calls on the live site; Llama 3.3 70B
// "fast" follows the text tool format more reliably and is still a non-reasoning model.
export const DEFAULT_MODELS = "@cf/meta/llama-3.3-70b-instruct-fp8-fast,@cf/meta/llama-4-scout-17b-16e-instruct,@cf/zai-org/glm-4.7-flash";
export const modelList = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);

export function extractText(res) {
  if (res == null) return "";
  if (typeof res === "string") return res;
  const cands = [res.response, res.result?.response, res.output_text, res.choices?.[0]?.message?.content,
    res.choices?.[0]?.text];
  for (const c of cands) {
    if (typeof c === "string" && c.trim()) return c;
    if (Array.isArray(c)) {
      const t = c.map((p) => (typeof p === "string" ? p : p?.text || "")).join("");
      if (t.trim()) return t;
    }
  }
  return "";
}

// Text in one streamed chunk. Workers AI native models send {response}, OpenAI-style ones send
// {choices:[{delta:{content}}]}. Hidden reasoning (reasoning_content) is ignored on purpose.
export function deltaText(j) {
  if (!j || typeof j !== "object") return "";
  if (typeof j.response === "string") return j.response;
  const d = j.choices?.[0]?.delta ?? j.choices?.[0];
  if (typeof d?.content === "string") return d.content;
  if (typeof d?.text === "string") return d.text;
  return "";
}

export function clean(text) {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<think>[\s\S]*$/i, "").trim();
}

// Yields text pieces from a server-sent-events byte stream.
export async function* sseText(stream) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        // Yield "" for chunks with no visible text (e.g. hidden reasoning) so a thinking model counts as alive.
        let j; try { j = JSON.parse(data); } catch { continue; /* partial or non-JSON line */ }
        yield deltaText(j);
      }
    }
  } finally { reader.releaseLock?.(); }
}

function timeout(ms, what) {
  let t;
  const p = new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`${what} after ${Math.round(ms / 1000)}s`)), ms); });
  return { p, clear: () => clearTimeout(t) };
}

// Rough token count (about 4 characters a token), used for the weekly allowance when the provider
// reports no usage. env.METER, when set by the Worker, collects the tokens of one request.
export const estimateTokens = (text) => Math.ceil(String(text || "").length / 4);
const meter = (env, n) => { if (env?.METER && n > 0) env.METER.tokens += n; };

async function callProvider(env, model, messages, { maxTokens, stream }) {
  if (model.startsWith("ext:")) {
    if (!env.LLM_API_BASE || !env.LLM_API_KEY) throw new Error("LLM_API_BASE or LLM_API_KEY is not set");
    const res = await fetch(`${String(env.LLM_API_BASE).replace(/\/$/, "")}/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.LLM_API_KEY}` },
      body: JSON.stringify({ model: model.slice(4), messages, max_tokens: maxTokens, temperature: 0.1, stream }) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return stream ? res.body : res.json();
  }
  const opts = env.AI_GATEWAY ? { gateway: { id: env.AI_GATEWAY } } : undefined;
  return env.AI.run(model, { messages, max_tokens: maxTokens, temperature: 0.1, ...(stream ? { stream: true } : {}) }, opts);
}

/**
 * One model turn. Tries each model in CHAT_MODELS until one starts answering.
 * onText(piece) is called as text streams in (raw, may include <think> or <tool> tags).
 * firstTokenMs: give up on a model that has sent nothing by then and try the next one.
 */
export async function chat(env, messages, { maxTokens = 800, timeoutMs = 25_000, firstTokenMs = 12_000, onText, models: chain, exclude } = {}) {
  const all = chain && chain.length ? chain : modelList(env.CHAT_MODELS || DEFAULT_MODELS);
  // exclude: models that already gave an unusable reply for this question. Never exclude every model.
  const models = exclude && exclude.size && all.some((m) => !exclude.has(m)) ? all.filter((m) => !exclude.has(m)) : all;
  const errors = [];
  const started = Date.now();
  for (const model of models) {
    const left = timeoutMs - (Date.now() - started);
    if (left < 1500) { errors.push(`${model}: skipped, out of time`); continue; }
    let got = "", usage = null;
    const total = timeout(left, "timed out");
    try {
      const first = timeout(Math.min(firstTokenMs, left), "no reply");
      let res;
      try { res = await Promise.race([callProvider(env, model, messages, { maxTokens, stream: !!onText }), first.p, total.p]); }
      finally { first.clear(); }
      if (res && typeof res.getReader === "function") {
        const it = sseText(res);
        const firstPiece = timeout(Math.min(firstTokenMs, timeoutMs - (Date.now() - started)), "no reply");
        let step = Promise.race([it.next(), firstPiece.p, total.p]);
        try {
          for (;;) {
            const r = await step;
            firstPiece.clear();
            if (r.done) break;
            if (r.value) { got += r.value; onText?.(r.value); }
            step = Promise.race([it.next(), total.p]);
          }
        } finally { firstPiece.clear(); }
      } else {
        got = extractText(res);
        usage = Number(res?.usage?.total_tokens) || null;
        if (got) onText?.(got);
      }
      total.clear();
      meter(env, usage || estimateTokens(messages.map((m) => m.content).join("\n")) + estimateTokens(got));
      const text = clean(got);
      if (text) return { text, model };
      errors.push(`${model}: empty response`);
    } catch (e) {
      total.clear();
      // A model that failed after starting still read the prompt; count it with whatever it wrote.
      if (got) meter(env, estimateTokens(messages.map((m) => m.content).join("\n")) + estimateTokens(got));
      // Once text has reached the visitor, switching models would mix two answers.
      if (got) { const text = clean(got); if (text) return { text, model, partial: true }; }
      errors.push(`${model}: ${e?.message || e}`);
    }
  }
  const err = new Error("All models failed. " + errors.join(" | "));
  err.details = errors;
  throw err;
}
