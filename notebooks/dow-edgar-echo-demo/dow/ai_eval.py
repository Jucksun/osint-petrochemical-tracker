"""Accuracy of company matching on the hand-labeled links, before and after the AI check.

    python -m dow.ai_eval --db out/tracker.duckdb            # prints a table, writes the JSON

Positive = "this facility really belongs to the linked company". Each method predicts yes or no
for every labeled link; links labeled "unsure" are left out.

- Accept every link: what the database stores today. Recall is 1 by construction.
- Hide keyword-only links: the website's default view (token-only matches switched off).
- Embeddings + rules: the AI check without the LLM (score >= 0.5).
- Embeddings + LLM judge: the full AI check (score >= 0.5), on links the LLM has judged.

Recall here means "of the true links the name rules found, how many does the method keep". Links
the name rules never found cannot be counted, so this is not recall over every real facility.

Writes web/public/data/entity_eval.json for the website's "How well does the AI work?" page.
"""
import argparse
import json
import os
from datetime import datetime, timezone
from pathlib import Path

import duckdb
import pandas as pd

from .ai_match import LABELS

REPO = Path(__file__).resolve().parents[3]
OUT = REPO / "web" / "public" / "data" / "entity_eval.json"
THRESHOLD = 0.5


def metrics(y: pd.Series, p: pd.Series) -> dict:
    y, p = y.astype(bool), p.astype(bool)
    tp, fp = int((y & p).sum()), int((~y & p).sum())
    fn, tn = int((y & ~p).sum()), int((~y & ~p).sum())
    prec = tp / (tp + fp) if tp + fp else 0.0
    rec = tp / (tp + fn) if tp + fn else 0.0
    f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
    return {"precision": round(prec, 3), "recall": round(rec, 3), "f1": round(f1, 3),
            "accuracy": round((tp + tn) / len(y), 3) if len(y) else 0.0,
            "n": len(y), "tp": tp, "fp": fp, "fn": fn, "tn": tn}


def load(con, labels_path: Path = LABELS) -> pd.DataFrame:
    lab = pd.read_csv(labels_path, dtype=str)
    lab = lab[lab["label"].isin(["yes", "no"])].rename(columns={"registry_id": "RegistryID"})
    links = con.execute("SELECT company, CAST(RegistryID AS VARCHAR) AS RegistryID, tier, matched_entity, "
                        "ghgrp_parent FROM facility_link").df()
    df = lab.merge(links, on=["company", "RegistryID"], how="inner")
    tables = {r[0] for r in con.execute("SHOW TABLES").fetchall()}
    if "ai_link_check" in tables:
        ai = con.execute("SELECT company, CAST(RegistryID AS VARCHAR) AS RegistryID, score, prior, "
                         "industry_margin, llm_verdict, reason, model, embed_model FROM ai_link_check").df()
        df = df.merge(ai, on=["company", "RegistryID"], how="left")
    df["y"] = df["label"] == "yes"
    return df


def evaluate(df: pd.DataFrame) -> list[dict]:
    methods = [
        {"name": "Name rules: accept every link", **metrics(df["y"], pd.Series(True, index=df.index))},
        {"name": "Name rules: hide keyword-only links (site default)",
         **metrics(df["y"], df["tier"] != "token_only")},
    ]
    if "prior" in df and df["prior"].notna().any():
        d = df[df["prior"].notna()]
        has_emb = d["industry_margin"].notna().any()
        emb = d["embed_model"].dropna().mode()
        methods.append({"name": "Embeddings + rules (no LLM)" if has_emb else "Rules only (no AI)",
                        "model": emb.iloc[0] if has_emb and len(emb) else None,
                        **metrics(d["y"], d["prior"] >= THRESHOLD)})
    if "llm_verdict" in df and df["llm_verdict"].notna().any():
        d = df[df["llm_verdict"].notna()]
        model = d["model"].dropna().mode()
        m = {"name": "Embeddings + LLM judge", "model": model.iloc[0] if len(model) else None,
             **metrics(d["y"], d["score"] >= THRESHOLD)}
        if len(d) < len(df):
            m["note"] = f"{len(d)} of {len(df)} labeled links judged so far"
            # Same subset for the baseline, so the comparison is fair while judging is incomplete.
            m["baseline_on_same_links"] = metrics(d["y"], d["tier"] != "token_only")
        methods.append(m)
    return methods


def examples(df: pd.DataFrame, k: int = 10) -> list[dict]:
    if "score" not in df or df["score"].isna().all():
        return []
    d = df[df["score"].notna()].copy()
    d["pred"] = d["score"] >= THRESHOLD
    d["right"] = d["pred"] == d["y"]
    # Mostly caught false links and kept true ones, plus every kind of mistake so the page is honest.
    picks = pd.concat([d[~d["y"] & ~d["pred"]].head(4), d[d["y"] & d["pred"]].sort_values("score").head(2),
                       d[~d["right"]].head(4)]).drop_duplicates(["company", "RegistryID"]).head(k)
    return [{"facility": r["facility"], "company": r["company"],
             "entity": r["matched_entity"] if isinstance(r["matched_entity"], str) else
             (r["ghgrp_parent"] if isinstance(r["ghgrp_parent"], str) else r["company"]),
             "label": bool(r["y"]), "predicted": bool(r["pred"]), "score": round(float(r["score"]), 3),
             "reason": r["reason"], "label_note": r["note"] if isinstance(r["note"], str) else ""}
            for r in picks.to_dict("records")]


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default=str(Path(__file__).resolve().parent.parent / "out" / "tracker.duckdb"))
    ap.add_argument("--labels", default=str(LABELS))
    ap.add_argument("--out", default=str(OUT))
    a = ap.parse_args(argv)
    con = duckdb.connect(a.db, read_only=True)
    df = load(con, Path(a.labels))
    con.close()
    total = pd.read_csv(a.labels, dtype=str)
    methods = evaluate(df)
    report = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "labeled_pairs": len(df), "unsure_excluded": int((total["label"] == "unsure").sum()),
        "threshold": THRESHOLD,
        "description": (f"{len(total)} company links drawn at random from every company and link tier, "
                        "plus extra keyword-only links, were labeled one at a time from the facility name, "
                        "place, industry codes and public ownership history. Links that could not be "
                        "decided are left out. Recall counts only links the name rules found."),
        "methods": methods, "examples": examples(df),
    }
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out).write_text(json.dumps(report, indent=1, default=str))
    lines = ["### Company matching accuracy (hand-labeled links)\n",
             f"{len(df)} labeled links ({report['unsure_excluded']} unsure left out).\n",
             "| Method | Precision | Recall | F1 | Accuracy | Links |", "|---|---:|---:|---:|---:|---:|"]
    for m in methods:
        lines.append(f"| {m['name']} | {m['precision']:.0%} | {m['recall']:.0%} | {m['f1']:.0%} | "
                     f"{m['accuracy']:.0%} | {m['n']} |")
        if m.get("note"):
            lines.append(f"| ↳ {m['note']}; site default on the same links | "
                         f"{m['baseline_on_same_links']['precision']:.0%} | "
                         f"{m['baseline_on_same_links']['recall']:.0%} | "
                         f"{m['baseline_on_same_links']['f1']:.0%} | "
                         f"{m['baseline_on_same_links']['accuracy']:.0%} | {m['n']} |")
    text = "\n".join(lines) + "\n"
    print(text)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write(text)
    print(f"Wrote {a.out}")


if __name__ == "__main__":
    main()
