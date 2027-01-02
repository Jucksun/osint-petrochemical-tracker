"""Multi-company run: EDGAR + ECHO + GHGRP for every family in companies.py, into one database.

    export SEC_USER_AGENT="Your Name you@example.com"
    python -m dow.multi --list                          # show the registry
    python -m dow.multi --company exxonmobil            # one family (start here for big ones)
    python -m dow.multi --company chevron,phillips66    # several
    python -m dow.multi --all                           # everything, skipping fresh companies
    python -m dow.multi --import-legacy out/dow.duckdb  # reuse an existing Dow run, no network

Incremental by design, so ExxonMobil-sized families stay manageable:
- Each company's rows are replaced on their own; re-running Valero never touches Exxon.
- ECHO answers are cached on disk (out/cache/echo) for --cache-days, so a crashed or repeated
  run only fetches what is missing.
- The subsidiary exhibit is downloaded only when EDGAR shows a newer annual report.
- --all skips companies refreshed within --fresh-days.
- Only linked facilities are stored, and company_summary holds pre-aggregated totals per company
  and link tier, so the dashboard and website never scan raw search results.
"""
import argparse
import json
import uuid
from datetime import datetime, timezone
from pathlib import Path

import duckdb
import pandas as pd

from . import echo, edgar, ghgrp
from .companies import COMPANIES, INDUSTRIAL_NAICS, Company, get
from .config import OUT_DIR
from .merge import LINK_COLS, is_us, link_company, norm, summarize_companies

DEFAULT_DB = OUT_DIR / "tracker.duckdb"
PER_COMPANY = ["filer", "filing", "ex21_entity", "facility_link"]


# ------------------------------------------------------------------ storage

def _table(con, name: str) -> pd.DataFrame:
    tables = {r[0] for r in con.execute("SHOW TABLES").fetchall()}
    return con.execute(f"SELECT * FROM {name}").df() if name in tables else pd.DataFrame()


def _write(con, name: str, df: pd.DataFrame) -> None:
    con.register("t", df)
    con.execute(f"CREATE OR REPLACE TABLE {name} AS SELECT * FROM t")
    con.unregister("t")


def replace_company(con, company: str, tables: dict[str, pd.DataFrame]) -> None:
    """Swap one company's rows in each per-company table, leaving other companies alone."""
    for name, new in tables.items():
        old = _table(con, name)
        if not old.empty and "company" in old:
            old = old[old["company"] != company]
        _write(con, name, pd.concat([old, new.assign(company=company)], ignore_index=True))


def upsert_facilities(con, fac: pd.DataFrame) -> None:
    """echo_facility is shared: one row per Registry ID, whichever company found it last."""
    old = _table(con, "echo_facility")
    if not old.empty:
        old["RegistryID"] = old["RegistryID"].astype(str)
        old = old[~old["RegistryID"].isin(set(fac["RegistryID"]))]
    _write(con, "echo_facility", pd.concat([old, fac], ignore_index=True))


def rebuild_derived(con) -> None:
    """Views and pre-aggregates over everything stored so far."""
    links, fac = _table(con, "facility_link"), _table(con, "echo_facility")
    if links.empty:
        return
    links["RegistryID"] = links["RegistryID"].astype(str)
    fac["RegistryID"] = fac["RegistryID"].astype(str)
    # Drop facilities no company links to any more (a company re-run can shrink its list).
    fac = fac[fac["RegistryID"].isin(set(links["RegistryID"]))]
    _write(con, "echo_facility", fac)
    _write(con, "facility_link", links)
    _write(con, "company_summary", summarize_companies(fac, links))
    con.execute("""CREATE OR REPLACE VIEW family_facilities AS
                   SELECT f.*, l.company, l.matched_entity, l.tier, l.needs_review, l.evidence,
                          l.ex21_accession, l.ex21_url, l.as_of, l.ultimate_parent_cik,
                          l.ghgrp_parent, l.ownership_pct, l.ghgrp_year
                   FROM echo_facility f JOIN facility_link l USING (RegistryID)""")


def save_registry(con) -> None:
    rows = [{"company": c.key, "name": c.name, "ciks": ",".join(map(str, c.ciks)),
             "annual_form": c.annual_form, "tags": ",".join(c.tags), "notes": c.notes}
            for c in COMPANIES.values()]
    old = _table(con, "company")
    keep = old[["company", "refreshed_at"]] if "refreshed_at" in old else None
    df = pd.DataFrame(rows)
    df = df.merge(keep, on="company", how="left") if keep is not None else df.assign(refreshed_at=None)
    df["refreshed_at"] = pd.to_datetime(df["refreshed_at"])
    _write(con, "company", df)


def mark_refreshed(con, key: str, params: dict) -> None:
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    con.execute("UPDATE company SET refreshed_at = ? WHERE company = ?", [now, key])
    con.execute("""CREATE TABLE IF NOT EXISTS source_run (run_id VARCHAR PRIMARY KEY,
                   source VARCHAR NOT NULL, started_at TIMESTAMP DEFAULT current_timestamp,
                   params VARCHAR)""")
    con.execute("INSERT INTO source_run VALUES (?, ?, ?, ?)",
                [uuid.uuid4().hex, f"multi:{key}", now, json.dumps(params, default=str)])


def is_fresh(con, key: str, days: float) -> bool:
    df = _table(con, "company")
    if df.empty or "refreshed_at" not in df:
        return False
    v = df.loc[df["company"] == key, "refreshed_at"]
    if v.empty or pd.isna(v.iloc[0]):
        return False
    links = _table(con, "facility_link")
    if links.empty or not (links.get("company") == key).any():
        return False  # a refresh that linked nothing does not count as fresh
    return (datetime.now(timezone.utc).replace(tzinfo=None) - pd.Timestamp(v.iloc[0]).to_pydatetime()).days < days


# ------------------------------------------------------------------ collection

def edgar_part(con, c: Company, refetch: bool):
    """(filers, filings, ex21). Reuses the stored exhibit when the latest filing is unchanged."""
    empty = pd.DataFrame()
    if not c.ciks:
        return empty, empty, empty
    filers, filings = edgar.filers_and_filings(list(c.ciks), c.annual_form)
    print(filers[["cik", "edgar_name"]].to_string(index=False))
    bad = filers[~filers["edgar_name"].str.upper().str.contains(c.expect_name, regex=True)]
    if not bad.empty:
        raise RuntimeError(f"CIK(s) {bad['cik'].tolist()} do not look like {c.name}: "
                           f"{bad['edgar_name'].tolist()}. Fix companies.py.")
    if filings.empty:
        print(f"No {c.annual_form} found; continuing with GHGRP and name tokens only.")
        return filers, filings, empty
    latest = filings.sort_values("filing_date").iloc[-1]["accession"]
    old = _table(con, "ex21_entity")
    if not refetch and not old.empty and "company" in old:
        old = old[(old["company"] == c.key) & (old["accession"] == latest)]
        numeric = old["jurisdiction"].astype(str).str.fullmatch(r"[\d.,%\s]+").mean() if not old.empty else 0
        if not old.empty and numeric < 0.5:  # older parser stored ownership % as the jurisdiction
            print(f"Exhibit {c.exhibit} unchanged ({latest}); reusing {len(old)} stored entities.")
            return filers, filings, old.drop(columns="company")
    try:
        ex = edgar.exhibit_entities(filings, c.exhibit)
        print(f"{len(ex)} Exhibit {c.exhibit} entities from accession {latest}")
    except Exception as e:  # Shell's 20-F exhibit naming varies; GHGRP still links facilities
        print(f"WARNING: no subsidiary list for {c.name}: {e}")
        ex = empty
    return filers, filings, ex


def ghgrp_only_rows(g: pd.DataFrame) -> pd.DataFrame:
    """Minimal facility rows from GHGRP when ECHO has no record for that Registry ID."""
    return pd.DataFrame({
        "RegistryID": g["RegistryID"].astype(str), "FacName": g["ghgrp_name"],
        "FacCity": g["city"], "FacState": g["state"], "FacZip": g["zip"],
        "FacLat": pd.to_numeric(g["latitude"], errors="coerce"),
        "FacLong": pd.to_numeric(g["longitude"], errors="coerce"),
        "source_query": "ghgrp_only"})


def run_company(con, c: Company, a) -> dict:
    print(f"\n=== {c.name} ({c.key}) ===")
    filers, filings, ex21 = edgar_part(con, c, a.refetch_exhibits)
    us = ex21[ex21["jurisdiction"].map(is_us)] if not ex21.empty else ex21
    names = [norm(n) for n in us["name"]] if not us.empty else []
    queries = list(dict.fromkeys(list(c.seed_tokens) + names))[:len(c.seed_tokens) + a.max_queries]
    cache = None if a.no_cache else echo.Cache(Path(a.cache_dir), a.cache_days)
    fac = echo.collect(queries, active_only=not a.include_inactive,
                       naics_queries=list(c.brand_tokens), naics=",".join(INDUSTRIAL_NAICS),
                       cache=cache, limit=a.limit)

    g = pd.DataFrame()
    if c.ghgrp_parent and not a.skip_ghgrp:
        g = ghgrp.collect(list(c.ghgrp_parent))
        print(f"GHGRP: {len(g)} facilities report a matching parent company.")
        known = set(fac["RegistryID"]) if not fac.empty else set()
        missing = [r for r in g["RegistryID"] if r not in known] if not g.empty else []
        if missing:
            extra = echo.lookup_ids(missing, cache)
            fallback = ghgrp_only_rows(g[g["RegistryID"].isin(set(missing) - set(
                extra["RegistryID"] if not extra.empty else []))])
            fac = pd.concat([fac, extra, fallback], ignore_index=True)

    cik = c.ciks[0] if c.ciks else None
    links = link_company(c.key, fac, ex21, list(c.seed_tokens), cik, g)
    if links.empty:
        # Never replace a company's existing data with nothing: a 0-link run is almost always an
        # outage or a blocked API, and it must show up as a failure, not a green run.
        raise RuntimeError(f"0 facilities linked for {c.name}; kept its previous data. Check the "
                           "ECHO and GHGRP lines above for errors.")
    fac = fac[fac["RegistryID"].isin(set(links["RegistryID"]))] if not fac.empty else fac
    replace_company(con, c.key, {"filer": filers, "filing": filings, "ex21_entity": ex21,
                                 "facility_link": links.drop(columns="company")})
    if not fac.empty:
        upsert_facilities(con, fac.drop(columns=["company"], errors="ignore"))
    mark_refreshed(con, c.key, {"queries": len(queries), "ghgrp": len(g), "links": len(links)})
    tiers = links["tier"].value_counts().to_dict()
    print(f"Linked {len(links)} facilities: {tiers}")
    return {"company": c.key, "facilities": len(links), **tiers}


def import_legacy(con, path: str) -> None:
    """Load an existing single-company Dow database (from python -m dow.run) as company 'dow'."""
    old = duckdb.connect(path, read_only=True)
    t = {n: old.execute(f"SELECT * FROM {n}").df() for n in
         ("filer", "filing", "ex21_entity", "echo_facility", "facility_link")}
    # RAG text (10-K chunks, facility facts) is keyed by source URL, not company: copy it as is.
    # Facility facts are skipped: ingestion.build_db regenerates them with the company name.
    rag = {n: _table(old, n) for n in ("document", "chunk")}
    old.close()
    if not rag["document"].empty:
        rag["document"] = rag["document"][rag["document"]["doc_type"] != "echo_facility_fact"]
        if not rag["chunk"].empty:
            rag["chunk"] = rag["chunk"][rag["chunk"]["doc_id"].isin(set(rag["document"]["doc_id"]))]
    for n, df in rag.items():
        mine = _table(con, n)
        if df.empty:
            continue
        key = "doc_id" if n == "document" else "chunk_id"
        if not mine.empty:
            df = df[~df[key].isin(set(mine[key]))]
        _write(con, n, pd.concat([mine, df], ignore_index=True))
    links = t["facility_link"].assign(evidence=lambda d: d["tier"], ghgrp_parent=None,
                                      ownership_pct=None, ghgrp_year=None)
    links["RegistryID"] = links["RegistryID"].astype(str)
    links = links.reindex(columns=[c for c in LINK_COLS if c != "company"])
    fac = t["echo_facility"]
    fac["RegistryID"] = fac["RegistryID"].astype(str)
    fac = fac[fac["RegistryID"].isin(set(links["RegistryID"]))]
    replace_company(con, "dow", {"filer": t["filer"], "filing": t["filing"],
                                 "ex21_entity": t["ex21_entity"], "facility_link": links})
    upsert_facilities(con, fac)
    mark_refreshed(con, "dow", {"imported_from": path})
    print(f"Imported {len(links)} Dow links from {path}")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--company", help="comma-separated keys from companies.py")
    ap.add_argument("--all", action="store_true", help="every company not refreshed recently")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--import-legacy", metavar="DUCKDB", help="import a dow.run database as 'dow'")
    ap.add_argument("--max-queries", type=int, default=40,
                    help="cap on per-subsidiary ECHO searches per company")
    ap.add_argument("--limit", type=int, default=500, help="max ECHO rows per search")
    ap.add_argument("--include-inactive", action="store_true")
    ap.add_argument("--skip-ghgrp", action="store_true")
    ap.add_argument("--refetch-exhibits", action="store_true")
    ap.add_argument("--cache-dir", default=str(OUT_DIR / "cache" / "echo"))
    ap.add_argument("--cache-days", type=float, default=30)
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--fresh-days", type=float, default=7, help="--all skips companies newer than this")
    a = ap.parse_args(argv)

    if a.list:
        for c in COMPANIES.values():
            print(f"{c.key:16} {c.name:26} CIKs {','.join(map(str, c.ciks)) or '-':18} {c.notes}")
        return
    con = duckdb.connect(a.db)
    save_registry(con)
    if a.import_legacy:
        import_legacy(con, a.import_legacy)
    targets = get(a.company.split(",")) if a.company else (get(None) if a.all else [])
    if a.all and not a.company:
        skip = [c.key for c in targets if is_fresh(con, c.key, a.fresh_days)]
        if skip:
            print(f"Fresh, skipping: {', '.join(skip)} (use --company to force)")
        targets = [c for c in targets if c.key not in skip]
    if not targets and not a.import_legacy:
        raise SystemExit("Nothing to do. Pass --company KEY, --all, --import-legacy or --list.")

    results, failed = [], []
    for c in targets:
        try:
            results.append(run_company(con, c, a))
        except Exception as e:  # keep going: one company's problem should not sink the rest
            print(f"FAILED {c.key}: {e}")
            failed.append(c.key)
    rebuild_derived(con)
    summary = _table(con, "company_summary")
    for name in ("company", "company_summary", *PER_COMPANY, "echo_facility"):
        df = _table(con, name)
        if not df.empty:
            df.to_csv(Path(a.db).parent / f"tracker_{name}.csv", index=False)
    con.close()
    if not summary.empty:
        print("\nFacilities and penalties by company and link confidence:")
        print(summary.to_string(index=False))
    print(f"\nWrote {a.db}")
    if failed:
        raise SystemExit(f"Failed: {', '.join(failed)}")


if __name__ == "__main__":
    main()
