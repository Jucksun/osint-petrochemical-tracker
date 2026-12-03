"""AI company-matching tests. No network and no model download: the embedder and the LLM are
replaced with small fakes, and the facilities are fictional ("Sampleoil")."""
import json

import duckdb
import numpy as np
import pandas as pd

from dow import ai_eval, ai_match


class FakeEmbedder:
    """Bag of words: texts sharing words are 'close'. Enough to exercise the code paths."""
    name = "fake"

    def __call__(self, texts):
        vocab = {}
        out = np.zeros((len(texts), 512), dtype=np.float32)
        for i, t in enumerate(texts):
            for w in str(t).upper().replace(",", " ").split():
                out[i, vocab.setdefault(w, hash(w) % 512)] += 1
        return out / np.linalg.norm(out, axis=1, keepdims=True).clip(1e-9)


class FakeLLM:
    """Says no to anything with 'WINDOWS' or 'HIGH SCHOOL' in it, yes otherwise."""
    model = "fake-model"

    def __init__(self):
        self.calls, self.prompts = 0, []

    def neurons(self):
        return self.calls * 10

    def chat(self, system, user, max_tokens=1200):
        self.calls += 1
        self.prompts.append(user)
        items = [l for l in user.splitlines() if l[:1].isdigit() and ". " in l]
        res = []
        for line in items:
            i = int(line.split(".")[0])
            bad = "WINDOWS" in line or "HIGH SCHOOL" in line
            res.append({"id": i, "verdict": "no" if bad else "yes", "confidence": 90,
                        "reason": "Unrelated business" if bad else "Operated by a subsidiary"})
        return "Here you go:\n```json\n" + json.dumps({"results": res}) + "\n```"


def make_db(path):
    con = duckdb.connect(str(path))
    fac = pd.DataFrame([
        {"RegistryID": "1", "FacName": "SAMPLEOIL REFINING - BAYTOWN REFINERY", "FacCity": "BAYTOWN",
         "FacState": "TX", "FacNAICSCodes": "324110", "FacSICCodes": "2911", "FacSICDescs": "2911: Petroleum Refining"},
        {"RegistryID": "2", "FacName": "SAMPLEOIL WINDOWS AND DOORS", "FacCity": "ALLENTOWN",
         "FacState": "PA", "FacNAICSCodes": None, "FacSICCodes": None, "FacSICDescs": None},
        {"RegistryID": "3", "FacName": "SAMPLEOIL HIGH SCHOOL", "FacCity": "AUSTIN",
         "FacState": "TX", "FacNAICSCodes": "61111", "FacSICCodes": None, "FacSICDescs": None},
        {"RegistryID": "4", "FacName": "BIG GAS PLANT", "FacCity": "MIDLAND", "FacState": "TX",
         "FacNAICSCodes": "211130", "FacSICCodes": None, "FacSICDescs": None},
    ])
    links = pd.DataFrame([
        {"company": "valero", "RegistryID": "1", "tier": "ex21_prefix", "evidence": "ex21_prefix",
         "matched_entity": "Sampleoil Refining LLC", "ghgrp_parent": None, "ownership_pct": None, "ghgrp_year": None},
        {"company": "valero", "RegistryID": "2", "tier": "token_only", "evidence": "token_only",
         "matched_entity": None, "ghgrp_parent": None, "ownership_pct": None, "ghgrp_year": None},
        {"company": "valero", "RegistryID": "3", "tier": "token_only", "evidence": "token_only",
         "matched_entity": None, "ghgrp_parent": None, "ownership_pct": None, "ghgrp_year": None},
        {"company": "valero", "RegistryID": "4", "tier": "ghgrp_parent", "evidence": "ghgrp_parent",
         "matched_entity": "VALERO ENERGY CORP", "ghgrp_parent": "VALERO ENERGY CORP",
         "ownership_pct": 1.5, "ghgrp_year": 2012},
    ])
    for n, df in (("echo_facility", fac), ("facility_link", links)):
        con.register("t", df)
        con.execute(f"CREATE TABLE {n} AS SELECT * FROM t")
        con.unregister("t")
    return con


def test_parse_results_tolerates_chatter_and_bad_items():
    got = ai_match.parse_results('Sure!\n{"results":[{"id":1,"verdict":"YES","confidence":"80","reason":"ok"},'
                                 '{"id":2,"verdict":"maybe"},{"verdict":"no"}]} thanks')
    assert got == {1: {"verdict": "yes", "confidence": 80.0, "reason": "ok"}}
    assert ai_match.parse_results("no json here") == {}
    assert ai_match.parse_results("{broken") == {}


def test_parse_compact_format():
    got = ai_match.parse_results('{"r":[[1,"y",92],[2,"n",80,"window shop named Hess"],[3,"u"],[4,"x",9]]}')
    assert got[1] == {"verdict": "yes", "confidence": 92.0, "reason": ""}
    assert got[2]["verdict"] == "no" and got[2]["reason"] == "window shop named Hess"
    assert got[3]["verdict"] == "unsure" and got[3]["confidence"] == 50.0 and 4 not in got


def test_prior_penalises_weak_evidence():
    strong, _ = ai_match.prior({"tier": "ex21_exact", "evidence": "ex21_exact+ghgrp_parent",
                                "FacName": "SAMPLEOIL REFINERY", "FacNAICSCodes": "324110"})
    weak, why = ai_match.prior({"tier": "token_only", "evidence": "token_only",
                                "FacName": "SAMPLEOIL STORE #12345", "FacNAICSCodes": ""})
    tiny, why2 = ai_match.prior({"tier": "ghgrp_parent", "evidence": "ghgrp_parent", "ownership_pct": 1.2,
                                 "ghgrp_year": 2023, "FacName": "FLOW STATION", "FacNAICSCodes": "211111"})
    assert strong > 0.85 and weak < 0.3 and tiny < 0.5
    assert any("station" in w for w in why) and any("1.2%" in w for w in why2)


def test_blend_and_verdict():
    assert ai_match.blend(0.8, None) == 0.8
    assert ai_match.blend(0.8, {"verdict": "no", "confidence": 100}) < 0.3
    assert ai_match.blend(0.4, {"verdict": "yes", "confidence": 90}) > 0.7
    assert ai_match.verdict(0.9) == "likely" and ai_match.verdict(0.5) == "uncertain"


def test_run_judges_scores_and_caches(tmp_path):
    con = make_db(tmp_path / "t.duckdb")
    llm = FakeLLM()
    res = ai_match.run(con, FakeEmbedder(), llm, log=lambda *a: None).set_index("RegistryID")
    assert llm.calls == 1  # one company, one batch
    assert "Sampleoil Refining LLC" in llm.prompts[0] and "Company family: Valero" in llm.prompts[0]
    assert res.loc["1", "score"] > 0.7 and res.loc["2", "score"] < 0.3 and res.loc["3", "score"] < 0.3
    assert res.loc["2", "reason"] == "Unrelated business"
    assert res.loc["4", "prior"] < 0.5  # 1.5% share reported in 2012
    # Second run: nothing changed, so the LLM is not called again and verdicts are kept.
    llm2 = FakeLLM()
    res2 = ai_match.run(con, FakeEmbedder(), llm2, log=lambda *a: None).set_index("RegistryID")
    assert llm2.calls == 0 and res2.loc["2", "llm_verdict"] == "no"
    # A renamed facility is judged again.
    con.execute("UPDATE echo_facility SET FacName = 'SAMPLEOIL TERMINAL' WHERE RegistryID = '3'")
    llm3 = FakeLLM()
    ai_match.run(con, FakeEmbedder(), llm3, log=lambda *a: None)
    assert llm3.calls == 1 and llm3.prompts[0].count("Evidence:") == 1


def test_budget_stops_llm_and_keeps_embedding_scores(tmp_path):
    con = make_db(tmp_path / "t.duckdb")
    llm = FakeLLM()
    res = ai_match.run(con, FakeEmbedder(), llm, max_calls=0, log=lambda *a: None)
    assert llm.calls == 0 and res["llm_verdict"].isna().all() and res["score"].between(0, 1).all()
    assert all(r for r in res["reason"])


def test_eval_metrics_and_report(tmp_path):
    m = ai_eval.metrics(pd.Series([True, True, False, False]), pd.Series([True, False, True, False]))
    assert (m["precision"], m["recall"], m["accuracy"], m["tp"], m["fp"]) == (0.5, 0.5, 0.5, 1, 1)
    con = make_db(tmp_path / "t.duckdb")
    ai_match.run(con, FakeEmbedder(), FakeLLM(), log=lambda *a: None)
    con.close()
    labels = tmp_path / "labels.csv"
    pd.DataFrame([
        {"company": "valero", "registry_id": "1", "facility": "SAMPLEOIL REFINING", "label": "yes", "note": ""},
        {"company": "valero", "registry_id": "2", "facility": "SAMPLEOIL WINDOWS", "label": "no", "note": "shop"},
        {"company": "valero", "registry_id": "3", "facility": "SAMPLEOIL HIGH SCHOOL", "label": "no", "note": ""},
        {"company": "valero", "registry_id": "4", "facility": "BIG GAS PLANT", "label": "unsure", "note": ""},
    ]).to_csv(labels, index=False)
    out = tmp_path / "eval.json"
    ai_eval.main(["--db", str(tmp_path / "t.duckdb"), "--labels", str(labels), "--out", str(out)])
    rep = json.loads(out.read_text())
    assert rep["labeled_pairs"] == 3 and rep["unsure_excluded"] == 1
    names = [m["name"] for m in rep["methods"]]
    assert names[0].startswith("Name rules") and names[-1] == "Embeddings + LLM judge"
    assert rep["methods"][0]["precision"] == 0.333 and rep["methods"][-1]["precision"] == 1.0
    assert rep["examples"] and all({"facility", "label", "predicted", "score", "reason"} <= set(e) for e in rep["examples"])


def test_labels_file_is_well_formed():
    lab = pd.read_csv(ai_match.LABELS, dtype=str)
    assert {"company", "registry_id", "facility", "label"} <= set(lab.columns)
    assert set(lab["label"]) <= {"yes", "no", "unsure"}
    assert not lab.duplicated(["company", "registry_id"]).any()
    assert (lab["label"] == "no").sum() >= 20 and (lab["label"] == "yes").sum() >= 50
