"""Export the DuckDB project database to the static JSON files the website serves.

    pip install duckdb zipcodes
    python web/scripts/export_data.py --db notebooks/dow-edgar-echo-demo/out/dow.duckdb

Writes web/public/data/{facilities,chunks,ex21,meta}.json. Re-run whenever the pipeline refreshes.

Works with both databases: the single-company Dow demo (out/dow.duckdb) and the multi-company
tracker (out/tracker.duckdb from `python -m dow.multi`). In the tracker a facility can be linked to
several companies (joint ventures such as Chevron Phillips Chemical); it is exported once, with every
link in `links` and the strongest one copied to the top-level tier/entity/company fields.

Coordinates: the ECHO export has no FacLat/FacLong columns, so each facility is placed at its ZIP
code centroid (geo = "zip", approximate). If FacLat/FacLong ever appear, they are used (geo = "echo").
"""
import argparse
import hashlib
import json
import math
from datetime import datetime, timezone
from pathlib import Path

import duckdb

OUT = Path(__file__).resolve().parent.parent / "public" / "data"


def nn(v):
    """None for NaN/empty so JSON stays clean."""
    if v is None:
        return None
    if isinstance(v, float) and math.isnan(v):
        return None
    if isinstance(v, str) and not v.strip():
        return None
    return v


def zip_point(z):
    try:
        import zipcodes
    except ImportError:
        return None
    z = str(z or "")[:5]
    if len(z) != 5 or z in ("00000", "99999"):
        return None
    m = zipcodes.matching(z)
    if m and m[0].get("lat"):
        return float(m[0]["lat"]), float(m[0]["long"])
    return None


def spread(rid, lat, lon):
    """Tiny deterministic offset (<= ~1.5 km) so facilities sharing a ZIP do not stack exactly."""
    h = hashlib.sha1(str(rid).encode()).digest()
    return lat + (h[0] / 255 - 0.5) * 0.026, lon + (h[1] / 255 - 0.5) * 0.026


def num(v):
    v = nn(v)
    try:
        return int(v) if v is not None else None
    except (TypeError, ValueError):
        return None


TIER_RANK = {"ex21_exact": 1, "ghgrp_parent": 2, "ex21_prefix": 3, "token_only": 4}


def tables(con):
    return {r[0] for r in con.execute("SHOW TABLES").fetchall()}


def company_names(con):
    if "company" in tables(con):
        return dict(con.execute("SELECT company, name FROM company").fetchall())
    return {"dow": "Dow"}


def ai_checks(con):
    """AI match scores from dow.ai_match, keyed by (company, RegistryID). Empty if never run."""
    if "ai_link_check" not in tables(con):
        return {}
    out = {}
    for c, rid, score, verdict, reason, llm in con.execute(
            "SELECT company, CAST(RegistryID AS VARCHAR), score, verdict, reason, llm_verdict IS NOT NULL "
            "FROM ai_link_check").fetchall():
        if nn(score) is None:
            continue
        reason = nn(reason) or ""
        out[(c, rid)] = {"score": round(float(score), 2), "verdict": verdict, "llm": bool(llm),
                         "reason": reason[:160] + ("…" if len(reason) > 160 else "")}
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="notebooks/dow-edgar-echo-demo/out/dow.duckdb")
    ap.add_argument("--out", default=str(OUT), help="output folder (default web/public/data)")
    a = ap.parse_args()
    out = Path(a.out)
    con = duckdb.connect(a.db, read_only=True)
    out.mkdir(parents=True, exist_ok=True)

    df = con.execute("SELECT * FROM family_facilities").df()
    cols = set(df.columns)
    if "company" not in cols:  # single-company Dow demo database
        df["company"] = "dow"
    names = company_names(con)
    ai = ai_checks(con)
    facs, by_id = [], {}
    for r in df.to_dict("records"):
        rid = str(r["RegistryID"])
        link = {"company": r["company"], "tier": r["tier"], "entity": nn(r.get("matched_entity")),
                "review": bool(r["needs_review"]), "evidence": nn(r.get("evidence")) or r["tier"],
                "ex21_url": nn(r.get("ex21_url")), "as_of": nn(r.get("as_of")),
                "ghgrp_parent": nn(r.get("ghgrp_parent")), "ownership_pct": nn(r.get("ownership_pct")),
                "ai": ai.get((r["company"], rid))}
        if rid in by_id:
            by_id[rid]["links"].append(link)
            continue
        lat = lon = geo = None
        if "FacLat" in cols and nn(r.get("FacLat")) is not None and nn(r.get("FacLong")) is not None:
            lat, lon, geo = float(r["FacLat"]), float(r["FacLong"]), "echo"
        else:
            p = zip_point(r.get("FacZip"))
            if p:
                (lat, lon), geo = spread(rid, *p), "zip"
        f = {
            "id": rid, "name": nn(r.get("FacName")), "street": nn(r.get("FacStreet")),
            "city": nn(r.get("FacCity")), "state": nn(r.get("FacState")),
            "zip": nn(r.get("FacZip")), "county": nn(r.get("FacCounty")),
            "lat": round(lat, 5) if lat is not None else None,
            "lon": round(lon, 5) if lon is not None else None, "geo": geo,
            "pen": num(r.get("FacTotalPenalties")) or 0, "actions": num(r.get("FacFormalActionCount")) or 0,
            "insp": num(r.get("FacInspectionCount")) or 0, "nc_qtrs": num(r.get("FacQtrsWithNC")),
            "status": nn(r.get("FacComplianceStatus")), "last_insp": nn(r.get("FacDateLastInspection")),
            "last_pen": nn(r.get("FacDateLastPenalty")), "sic": nn(r.get("FacSICDescs")),
            "links": [link],
            "echo_url": f"https://echo.epa.gov/detailed-facility-report?fid={rid}",
        }
        by_id[rid] = f
        facs.append(f)
    for f in facs:
        f["links"].sort(key=lambda x: TIER_RANK.get(x["tier"], 9))
        best = f["links"][0]
        f.update(company=best["company"], companies=sorted({x["company"] for x in f["links"]}),
                 tier=best["tier"], entity=best["entity"], review=best["review"],
                 ex21_url=best["ex21_url"], as_of=best["as_of"], ai=best["ai"])
        if f["ai"] is None:
            del f["ai"]
        if len(f["links"]) == 1:  # keep the file small for the common case
            del f["links"]

    chunks = [] if not {"chunk", "document"} <= tables(con) else [{"id": c, "type": t, "title": ti, "url": u, "entity": e, "text": x}
              for c, t, ti, u, e, x in con.execute(
                  "SELECT c.chunk_id, d.doc_type, d.title, d.source_url, d.entity_ref, c.text "
                  "FROM chunk c JOIN document d USING (doc_id) ORDER BY c.chunk_id").fetchall()]
    has_co = "company" in {c[0] for c in con.execute("DESCRIBE ex21_entity").fetchall()}
    ex21 = [{"name": n, "jurisdiction": j, "company": co} for n, j, co in con.execute(
        f"SELECT name, jurisdiction, {'company' if has_co else chr(39) + 'dow' + chr(39)} FROM ex21_entity").fetchall()]
    tiers = {}
    for f in facs:
        t = tiers.setdefault(f["tier"], {"facilities": 0, "penalties": 0})
        t["facilities"] += 1
        t["penalties"] += f["pen"]
    per_co = {}
    for f in facs:
        for ln in f.get("links") or [{"company": f["company"], "tier": f["tier"]}]:
            c = per_co.setdefault(ln["company"], {"key": ln["company"], "name": names.get(ln["company"], ln["company"]),
                                                  "facilities": 0, "tiers": {}})
            c["facilities"] += 1
            t = c["tiers"].setdefault(ln["tier"], {"facilities": 0, "penalties": 0})
            t["facilities"] += 1
            t["penalties"] += f["pen"]
    companies = sorted(per_co.values(), key=lambda c: -c["facilities"])
    filer_cols = {c[0] for c in con.execute("DESCRIBE filer").fetchall()}
    filers = [dict(zip(("cik", "name", "company"), x)) for x in con.execute(
        f"SELECT cik, edgar_name, {'company' if 'company' in filer_cols else chr(39) + 'dow' + chr(39)} FROM filer").fetchall()]
    tenk = con.execute("SELECT DISTINCT source_url, title FROM document WHERE doc_type='10-K' LIMIT 1").fetchone() \
        if "document" in tables(con) else None
    meta = {
        "company": companies[0]["name"] if len(companies) == 1 else f"{len(companies)} companies",
        "companies": companies, "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "ex21_as_of": max((str(f["as_of"]) for f in facs if f["as_of"]), default=None), "filers": filers,
        "tenk": {"url": tenk[0], "title": tenk[1]} if tenk else None,
        "counts": {"facilities": len(facs), "mapped": sum(1 for f in facs if f["lat"] is not None),
                   "chunks": len(chunks), "ex21_entities": len(ex21)},
        "tiers": tiers,
    }
    if ai:
        v = {}
        for f in facs:
            if f.get("ai"):
                v[f["ai"]["verdict"]] = v.get(f["ai"]["verdict"], 0) + 1
        meta["ai_match"] = {"verdicts": v, "judged_by_llm": sum(1 for x in ai.values() if x["llm"]),
                            "links": len(ai)}
    for name, obj in (("facilities", facs), ("chunks", chunks), ("ex21", ex21), ("meta", meta)):
        (out / f"{name}.json").write_text(json.dumps(obj, separators=(",", ":"), ensure_ascii=False))
    print(json.dumps(meta["counts"]), json.dumps(tiers))


if __name__ == "__main__":
    main()
