"""AI check of every company link: does this facility really belong to the company it is linked to?

The name rules in merge.py are fast and explainable, but a name is weak evidence: "HESS WINDOWS AND
DOORS" matches the token HESS, and "SABINE RIVER AUTHORITY" starts with a Valero subsidiary's name.
This module scores every (company, facility) link from 0 to 1 and writes a one-line reason, in two
stages:

1. Embeddings (free, runs on the GitHub Actions CPU, no account needed). A small open model
   (BAAI/bge-small-en-v1.5 through fastembed) turns text into vectors. Two signals come from it:
   - industry fit: is the facility's description closer to "refinery, pipeline, well, chemical
     plant" or to "gas station, home, school, unrelated business"?
   - name fit: how close is the facility name to the company's own names (subsidiaries, brands)?
   These and the link evidence (tier, GHGRP ownership share, industry codes) give a first score.

2. LLM judge (Cloudflare Workers AI, free daily allowance). An open model reads batches of
   facilities with the company's background and answers yes / no / unsure, a confidence and a
   short reason. Its answer is blended with the first score.

Results go into the `ai_link_check` table. Each row keeps a hash of what the judge saw, so a re-run
only sends new or changed links to the LLM; when the daily allowance runs out, the rest keep the
embedding score and the next run continues where this one stopped.

    python -m dow.ai_match --db out/tracker.duckdb                 # embeddings + LLM (if configured)
    python -m dow.ai_match --db out/tracker.duckdb --no-llm        # embeddings and rules only
    python -m dow.ai_match --db out/tracker.duckdb --company shell --max-calls 20

LLM settings come from the environment: CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN (Workers AI),
or LLM_API_BASE + LLM_API_KEY for any OpenAI-compatible API.
"""
import argparse
import hashlib
import json
import math
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path

import duckdb
import numpy as np
import pandas as pd

from .companies import COMPANIES
from .merge import is_retail

DEMO = Path(__file__).resolve().parent.parent
LABELS = DEMO / "eval" / "entity_labels.csv"
DEFAULT_MODEL = "@cf/meta/llama-3.1-8b-instruct-fp8-fast"
EMBED_MODEL = "BAAI/bge-small-en-v1.5"
PROMPT_VERSION = "v2"  # bump when the prompt changes, so cached answers are re-judged
# Facilities per LLM call. Bigger batches send the company background fewer times.
BATCH = 20

# Cloudflare neurons per million tokens (input, output), from the Workers AI pricing page.
# The free plan gives 10,000 neurons a day; the run stops before --neuron-budget.
NEURONS = {"@cf/meta/llama-3.1-8b-instruct-fp8-fast": (4119, 34868),
           "@cf/meta/llama-3.3-70b-instruct-fp8-fast": (26668, 204805),
           "@cf/meta/llama-4-scout-17b-16e-instruct": (24545, 77273)}

INDUSTRY_PROTO = ("oil and gas well, production site, compressor station, gas plant, pipeline, "
                  "terminal, refinery, chemical plant, plastics plant, offshore platform")
UNRELATED_PROTO = ("gas station, convenience store, car dealer, house, housing development, "
                   "school, restaurant, person, family, construction contractor, city sewage plant, "
                   "street address, unrelated small business")

# How much each kind of link evidence is worth before any AI, as log-odds (0 = a coin flip).
TIER_LOGIT = {"ex21_exact": 1.6, "ghgrp_parent": 1.8, "ex21_prefix": 1.2, "token_only": 0.3}
# Names that look like a branded station, a numbered store, a person or a street address.
RETAIL_NAME = re.compile(r"(#\s*\d{3,}|\bSTORE\b|\bMART\b|\bFOOD\b|\bSTA(TION)?\s*#|\bGASOLINE\b|"
                         r"\bDIGAS\b|\bCHEVROLET\b|\bESTATES?\b|\bRESIDENCE\b|\bLOT \d+|^\d+ \w+ (DR|ST|CT|AVE|RD)\b)")
PERSON = re.compile(r"^[A-Z]+ ?(&|AND) ?[A-Z]+ [A-Z]+$|^(MR|MRS|DR)\b")

SYSTEM = """You check corporate ownership links in an environmental watchdog database.
Each item is an EPA-registered facility that a name-matching program linked to a company family.
Decide if the facility is really owned or operated by that company family (any subsidiary, or a
joint venture where the family holds a large share). Answer "no" when only the name is similar:
people and families with that surname, unrelated businesses, towns, streets, schools, housing,
government agencies, independently owned gas stations that only carry the brand, assets the family
sold, or a tiny minority stake. Answer "unsure" when the record does not tell you.
Old records still count when the named company is a current subsidiary.
Reply with compact JSON only, no other text. One entry per item: [id, verdict, confidence 0-100],
verdict "y", "n" or "u". Add a reason of at most 10 words ONLY for "n" and "u". Example:
{"r":[[1,"y",90],[2,"n",85,"window and door shop named Hess"],[3,"u",50,"no industry info"]]}"""
# Output tokens cost ~8x input tokens on Workers AI, so the answer is kept short: a "yes" needs no
# reason (the dossier shows the link evidence instead), and only rejections and doubts explain.


# ------------------------------------------------------------------ data

def load_links(con, companies=None) -> pd.DataFrame:
    q = """SELECT l.company, CAST(l.RegistryID AS VARCHAR) AS RegistryID, l.tier, l.evidence,
                  l.matched_entity, l.ghgrp_parent, l.ownership_pct, l.ghgrp_year,
                  f.FacName, f.FacCity, f.FacState, f.FacNAICSCodes, f.FacSICCodes, f.FacSICDescs
           FROM facility_link l LEFT JOIN echo_facility f USING (RegistryID)"""
    df = con.execute(q).df()
    if companies:
        df = df[df["company"].isin(companies)]
    return df.reset_index(drop=True)


def _s(v) -> str:
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return ""
    return str(v).strip()


def describe(r: dict) -> str:
    """The facility as one line of text, used for embeddings and in the LLM prompt."""
    where = ", ".join(x for x in (_s(r.get("FacCity")).title(), _s(r.get("FacState"))) if x)
    ind = _s(r.get("FacSICDescs")) or (f"NAICS {_s(r.get('FacNAICSCodes'))}" if _s(r.get("FacNAICSCodes")) else "")
    return f"{_s(r.get('FacName'))}" + (f" ({where})" if where else "") + (f". Industry: {ind[:120]}" if ind else "")


def evidence_text(r: dict) -> str:
    parts = []
    ev = _s(r.get("evidence")) or _s(r.get("tier"))
    if "ex21_exact" in ev:
        parts.append(f"name equals subsidiary '{_s(r.get('matched_entity'))}' from the SEC filing")
    elif "ex21_prefix" in ev:
        parts.append(f"name starts with subsidiary '{_s(r.get('matched_entity'))}' from the SEC filing")
    if "token_only" in ev:
        parts.append("name contains a company keyword only")
    if "ghgrp_parent" in ev:
        pct = r.get("ownership_pct")
        pct = f" {float(pct):g}%" if _s(pct) else ""
        yr = f" in {int(float(r['ghgrp_year']))}" if _s(r.get("ghgrp_year")) else ""
        parts.append(f"facility reported parent '{_s(r.get('ghgrp_parent'))}'{pct} to EPA{yr}")
    return "; ".join(parts)


def aliases(company: str, links: pd.DataFrame) -> list[str]:
    """Names the company goes by: display name, keywords, GHGRP parents, most-linked subsidiaries."""
    c = COMPANIES.get(company)
    names = [c.name, *c.seed_tokens, *c.ghgrp_parent] if c else [company]
    ent = links.loc[links["company"] == company, "matched_entity"].dropna()
    names += ent.value_counts().head(25).index.tolist()
    return list(dict.fromkeys(n for n in names if n))


def company_context(company: str, links: pd.DataFrame) -> str:
    c = COMPANIES.get(company)
    name = c.name if c else company
    al = aliases(company, links)
    note = f" Note: {c.notes}" if c and c.notes else ""
    return f"Company family: {name}. Known names and subsidiaries: {', '.join(al[:30])}.{note}"


def input_hash(r: dict, model: str) -> str:
    s = "|".join([PROMPT_VERSION, model, r["company"], describe(r), evidence_text(r)])
    return hashlib.sha1(s.encode()).hexdigest()[:16]


# ------------------------------------------------------------------ embeddings

class Embedder:
    """fastembed wrapper. Downloads the ~70 MB model once (cached by the GitHub Action)."""

    def __init__(self, model: str = EMBED_MODEL):
        from fastembed import TextEmbedding
        self.model = TextEmbedding(model)
        self.name = model

    def __call__(self, texts: list[str]) -> np.ndarray:
        v = np.array(list(self.model.embed(texts, batch_size=64)), dtype=np.float32)
        return v / np.linalg.norm(v, axis=1, keepdims=True).clip(1e-9)


def embed_features(df: pd.DataFrame, emb) -> pd.DataFrame:
    """industry_margin: closer to industrial (+) or unrelated (-) descriptions.
    name_sim: best cosine similarity between the facility name and the company's own names."""
    rows = df.to_dict("records")
    fac = emb([describe(r) for r in rows])
    proto = emb([INDUSTRY_PROTO, UNRELATED_PROTO])
    margin = fac @ proto[0] - fac @ proto[1]
    names = emb([_s(r.get("FacName")) for r in rows])
    sim = np.zeros(len(rows), dtype=np.float32)
    for company in df["company"].unique():
        idx = np.where(df["company"].values == company)[0]
        al = emb(aliases(company, df))
        sim[idx] = (names[idx] @ al.T).max(axis=1)
    return pd.DataFrame({"industry_margin": margin.round(4), "name_sim": sim.round(4)}, index=df.index)


# ------------------------------------------------------------------ first score (no LLM)

def sigmoid(x: float) -> float:
    return 1 / (1 + math.exp(-x))


def prior(r: dict) -> tuple[float, list[str]]:
    """Score from link evidence + embeddings, with the reasons that moved it."""
    ev = _s(r.get("evidence")) or _s(r.get("tier"))
    x, why = TIER_LOGIT.get(_s(r.get("tier")), 0.0), []
    sources = sum(t in ev for t in ("ex21", "ghgrp_parent", "token_only"))
    if sources >= 2:
        x += 0.8
        why.append("two independent sources agree")
    pct = pd.to_numeric(r.get("ownership_pct"), errors="coerce")
    if "ghgrp_parent" in ev and not pd.isna(pct) and pct < 20:
        x -= 2.0
        why.append(f"only a {pct:g}% ownership share")
    yr = pd.to_numeric(r.get("ghgrp_year"), errors="coerce")
    if "ghgrp_parent" in ev and not pd.isna(yr) and yr < 2016:
        x -= 0.6
        why.append(f"ownership report is from {int(yr)}")
    name = _s(r.get("FacName")).upper()
    if is_retail(r) or RETAIL_NAME.search(name) or PERSON.search(name):
        x -= 1.4
        why.append("looks like a station, store, address or person")
    codes = _s(r.get("FacNAICSCodes")) + _s(r.get("FacSICCodes"))
    if not codes:
        x -= 0.3
    m = r.get("industry_margin")
    if m is not None and not pd.isna(m):
        x += 12 * float(m)
        if m > 0.03:
            why.append("description reads like an industrial site")
        elif m < -0.03:
            why.append("description reads like an unrelated business")
    s = r.get("name_sim")
    if s is not None and not pd.isna(s):
        x += 4 * (float(s) - 0.8)
    return sigmoid(x), why


def rule_reason(r: dict, why: list[str]) -> str:
    ev = evidence_text(r)
    return (ev[:1].upper() + ev[1:] if ev else "Name match") + (f"; {', '.join(why)}." if why else ".")


# ------------------------------------------------------------------ LLM judge

class LLM:
    """Minimal OpenAI-compatible chat client (Cloudflare Workers AI by default)."""

    def __init__(self, model: str):
        acct, tok = os.environ.get("CLOUDFLARE_ACCOUNT_ID"), os.environ.get("CLOUDFLARE_API_TOKEN")
        base, key = os.environ.get("LLM_API_BASE"), os.environ.get("LLM_API_KEY")
        if base and key:
            self.base, self.key = base.rstrip("/"), key
        elif acct and tok:
            self.base, self.key = f"https://api.cloudflare.com/client/v4/accounts/{acct}/ai/v1", tok
        else:
            raise RuntimeError("No LLM configured: set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN")
        self.model, self.tokens_in, self.tokens_out, self.calls = model, 0, 0, 0

    def neurons(self) -> float:
        a, b = NEURONS.get(self.model, (30000, 200000))  # unknown model: assume an expensive one
        return (self.tokens_in * a + self.tokens_out * b) / 1e6

    def chat(self, system: str, user: str, max_tokens: int = 1200) -> str:
        import requests
        body = {"model": self.model, "temperature": 0, "max_tokens": max_tokens,
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
        for attempt in range(4):
            r = requests.post(f"{self.base}/chat/completions", json=body, timeout=120,
                              headers={"Authorization": f"Bearer {self.key}"})
            if r.status_code in (429, 500, 502, 503, 504) and attempt < 3:
                time.sleep(5 * 2 ** attempt)
                continue
            if r.status_code in (401, 403):
                raise RuntimeError(f"LLM HTTP {r.status_code}: the token was refused. For Cloudflare, "
                                   "create it from the 'Workers AI' template and check the account ID.")
            if r.status_code >= 400:
                raise RuntimeError(f"LLM HTTP {r.status_code}: {r.text[:300]}")
            j = r.json()
            self.calls += 1
            u = j.get("usage") or {}
            self.tokens_in += u.get("prompt_tokens") or (len(system) + len(user)) // 4
            self.tokens_out += u.get("completion_tokens") or max_tokens // 2
            return j["choices"][0]["message"]["content"] or ""
        raise RuntimeError("LLM kept failing")


VERDICTS = {"y": "yes", "yes": "yes", "n": "no", "no": "no", "u": "unsure", "unsure": "unsure"}


def parse_results(text: str) -> dict[int, dict]:
    """Pull the judge's answers out of a reply, tolerating code fences and chatter around it.
    Accepts the compact {"r":[[id,"y",90,"reason"],...]} and the long {"results":[{...}]} form."""
    m = re.search(r"\{.*\}", text, re.S)
    if not m:
        return {}
    try:
        data = json.loads(m.group(0))
    except json.JSONDecodeError:
        return {}
    out = {}
    items = (data.get("r") or data.get("results") or []) if isinstance(data, dict) else []
    for it in items:
        try:
            if isinstance(it, dict):
                i, v, c, why = it["id"], it.get("verdict"), it.get("confidence", 50), it.get("reason", "")
            else:
                it = list(it)
                i, v, c, why = (it + [None, None, 50, ""][len(it):])[:4]
            v = VERDICTS.get(str(v).lower().strip())
            if v is None:
                continue
            conf = max(0.0, min(100.0, float(c)))
            out[int(i)] = {"verdict": v, "confidence": conf,
                           "reason": re.sub(r"\s+", " ", str(why or "")).strip()[:200]}
        except (TypeError, ValueError, KeyError, IndexError):
            continue
    return out


def judge_batch(llm: LLM, context: str, rows: list[dict]) -> dict[int, dict]:
    items = "\n".join(f"{i + 1}. {describe(r)} | Evidence: {evidence_text(r)}" for i, r in enumerate(rows))
    user = f"{context}\n\nFacilities:\n{items}\n\nJudge all {len(rows)} items. JSON only."
    got = parse_results(llm.chat(SYSTEM, user, max_tokens=40 + 25 * len(rows)))
    return {i: got[i + 1] for i in range(len(rows)) if i + 1 in got}


def llm_prob(j: dict) -> float:
    c = j["confidence"] / 100
    return 0.5 + 0.5 * c if j["verdict"] == "yes" else 0.5 - 0.5 * c if j["verdict"] == "no" else 0.5


def blend(p: float, j: dict | None) -> float:
    """Final score: mostly the judge, anchored by the evidence score."""
    return p if j is None else 0.3 * p + 0.7 * llm_prob(j)


# ------------------------------------------------------------------ run

COLS = ["company", "RegistryID", "input_hash", "score", "verdict", "reason", "prior",
        "industry_margin", "name_sim", "llm_verdict", "llm_confidence", "llm_reason", "model",
        "embed_model", "checked_at"]


def verdict(score: float) -> str:
    return "likely" if score >= 0.7 else "uncertain" if score >= 0.4 else "unlikely"


def labeled_keys(path: Path = LABELS) -> set[tuple[str, str]]:
    if not path.exists():
        return set()
    lab = pd.read_csv(path, dtype=str)
    return set(zip(lab["company"], lab["registry_id"]))


def run(con, emb, llm: LLM | None, companies=None, max_calls: int = 400,
        neuron_budget: float = 5000, model: str = DEFAULT_MODEL, log=print) -> pd.DataFrame:
    df = load_links(con, companies)
    if df.empty:
        raise SystemExit("No links in facility_link. Run 'Refresh companies' first.")
    log(f"{len(df)} links to check")
    df = df.join(embed_features(df, emb)) if emb is not None else df.assign(industry_margin=np.nan, name_sim=np.nan)
    tables = {r[0] for r in con.execute("SHOW TABLES").fetchall()}
    old = con.execute("SELECT * FROM ai_link_check").df() if "ai_link_check" in tables else pd.DataFrame(columns=COLS)
    old_j = {(r["company"], str(r["RegistryID"]), r["input_hash"]): r for r in old.to_dict("records")
             if _s(r.get("llm_verdict"))}

    rows = df.to_dict("records")
    judged: dict[int, dict] = {}
    todo = []
    for i, r in enumerate(rows):
        r["input_hash"] = input_hash(r, model)
        o = old_j.get((r["company"], r["RegistryID"], r["input_hash"]))
        if o is not None:
            judged[i] = {"verdict": o["llm_verdict"], "confidence": float(o["llm_confidence"]),
                         "reason": _s(o["llm_reason"]), "model": o["model"]}
        else:
            todo.append(i)
    log(f"{len(judged)} links already judged with the same input; {len(todo)} need the LLM")

    if llm is not None and todo:
        # Hand-labeled links first, so the accuracy report is always complete; then the weakest tiers.
        lab = labeled_keys()
        order = {"token_only": 0, "ex21_prefix": 1, "ex21_exact": 2, "ghgrp_parent": 3}
        todo.sort(key=lambda i: ((rows[i]["company"], rows[i]["RegistryID"]) not in lab,
                                 order.get(rows[i]["tier"], 4), rows[i]["company"]))
        batches, cur = [], []
        for i in todo:  # one company per batch, so the company background is sent once per call
            if cur and (len(cur) == BATCH or rows[cur[0]]["company"] != rows[i]["company"]):
                batches.append(cur)
                cur = []
            cur.append(i)
        if cur:
            batches.append(cur)
        contexts = {c: company_context(c, df) for c in df["company"].unique()}
        for b in batches:
            per_call = llm.neurons() / llm.calls if llm.calls else 0
            if llm.calls >= max_calls or llm.neurons() + per_call >= neuron_budget:
                log(f"Stopping the LLM: {llm.calls} calls, ~{llm.neurons():,.0f} neurons used. "
                    "Run again tomorrow to continue.")
                break
            try:
                got = judge_batch(llm, contexts[rows[b[0]]["company"]], [rows[i] for i in b])
            except RuntimeError as e:
                log(f"LLM error, keeping embedding scores for this batch: {e}")
                if "HTTP 4" in str(e) and "429" not in str(e):
                    break  # bad token or model name: no point trying the other batches
                continue
            for k, j in got.items():
                judged[b[k]] = {**j, "model": model}
            log(f"  {rows[b[0]]['company']}: judged {len(got)}/{len(b)} "
                f"(calls {llm.calls}, ~{llm.neurons():,.0f} neurons)")

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    out = []
    for i, r in enumerate(rows):
        p, why = prior(r)
        j = judged.get(i)
        score = blend(p, j)
        out.append({"company": r["company"], "RegistryID": r["RegistryID"], "input_hash": r["input_hash"],
                    "score": round(score, 3), "verdict": verdict(score),
                    "reason": (j["reason"] if j and j.get("reason") else
                               rule_reason(r, why) + (" AI judge agrees." if j and j["verdict"] == "yes" else "")),
                    "prior": round(p, 3), "industry_margin": r.get("industry_margin"),
                    "name_sim": r.get("name_sim"),
                    "llm_verdict": j["verdict"] if j else None,
                    "llm_confidence": j["confidence"] if j else None,
                    "llm_reason": j["reason"] if j else None, "model": j["model"] if j else None,
                    "embed_model": getattr(emb, "name", None), "checked_at": now})
    res = pd.DataFrame(out, columns=COLS)
    if companies and not old.empty:  # keep other companies' rows
        old = old[~old["company"].isin(companies)]
        res = pd.concat([old.reindex(columns=COLS), res], ignore_index=True)
    con.register("t", res)
    con.execute("CREATE OR REPLACE TABLE ai_link_check AS SELECT * FROM t")
    con.unregister("t")
    n_llm = res["llm_verdict"].notna().sum()
    log(f"Saved {len(res)} AI checks ({n_llm} with an LLM verdict, {len(res) - n_llm} still waiting). "
        f"Verdicts: {res['verdict'].value_counts().to_dict()}")
    if llm is not None:
        log(f"Workers AI use this run: ~{llm.neurons():,.0f} neurons in {llm.calls} calls "
            f"(budget {neuron_budget:,.0f}).")
    return res


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default=str(DEMO / "out" / "tracker.duckdb"))
    ap.add_argument("--company", help="comma-separated company keys (default: all)")
    ap.add_argument("--model", default=os.environ.get("AI_MATCH_MODEL") or DEFAULT_MODEL)
    ap.add_argument("--max-calls", type=int, default=400, help="LLM calls per run")
    ap.add_argument("--neuron-budget", type=float, default=5000,
                    help="stop before this many Workers AI neurons (free plan: 10,000 a day, "
                         "shared with the website and the eval workflow)")
    ap.add_argument("--no-llm", action="store_true", help="embeddings and rules only")
    ap.add_argument("--no-embed", action="store_true", help="skip embeddings (offline tests)")
    a = ap.parse_args(argv)
    emb = None if a.no_embed else Embedder()
    llm = None
    if not a.no_llm:
        try:
            llm = LLM(a.model)
        except RuntimeError as e:
            print(f"{e}. Continuing with embeddings and rules only.")
    con = duckdb.connect(a.db)
    run(con, emb, llm, a.company.split(",") if a.company else None, a.max_calls, a.neuron_budget, a.model)
    con.close()


if __name__ == "__main__":
    main()
