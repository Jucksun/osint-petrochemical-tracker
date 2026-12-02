"""Corporate revenue from SEC EDGAR XBRL "companyfacts", keyed by parent company.

    python -m ingestion.revenue                      # parents found in web/public/data/facilities.json
    python -m ingestion.revenue --parent exxonmobil  # force one parent (repeatable)
    python -m ingestion.revenue --all                # every parent in PARENTS

Writes web/public/data/financials.json:

    { "dow": { "name": "Dow", "revenue_usd": ..., "fiscal_year": 2025, "source_url": ..., "source_title": ...,
               "annual": [ {fiscal_year, period_end, revenue_usd, xbrl_tag, accession, source_url}, ... ],
               "window": {"from_fy", "to_fy", "years", "revenue_usd"}, ... }, ... }

Top-level keys are parent-company keys, the same string as a facility's "company" field
("dow", "exxonmobil", ...; facilities with no company field are "dow"). Penalties are NOT stored here: the website and the
PDF export compute the ratio per link tier from facilities.json, so the two files cannot disagree.

Why one CIK per parent: Dow Inc. and The Dow Chemical Company file one combined 10-K, so adding
both would double-count revenue. Use the ultimate parent's CIK only.

SEC asks automated clients for a descriptive User-Agent. Set SEC_USER_AGENT; the default is a
generic project string with no personal details. Standard library only, so it runs anywhere.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import date, datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "web" / "public" / "data"
# SEC answers 403 to a User-Agent with no contact address, so the default has one (a GitHub
# no-reply address that receives nothing). Set SEC_USER_AGENT to use your own contact instead.
DEFAULT_UA = "osint-petrochemical-tracker Jucksun@users.noreply.github.com"
COMPANYFACTS = "https://data.sec.gov/api/xbrl/companyfacts/CIK{cik:010d}.json"

# Parent key (facility "company" field, same keys as dow/companies.py) -> ultimate parent's SEC registrant.
# "expect" must appear in EDGAR's entityName, so a wrong CIK is caught instead of silently used.
# Add new parents here as the tracker grows. Look CIKs up on EDGAR; do not guess.
PARENTS: dict[str, dict] = {
    "dow": {"name": "Dow", "cik": 1751788, "expect": "DOW"},  # not TDCC 29915: same combined 10-K
    "exxonmobil": {"name": "ExxonMobil", "cik": 34088, "expect": "EXXON"},
    "conocophillips": {"name": "ConocoPhillips", "cik": 1163165, "expect": "CONOCOPHILLIPS"},
    "chevron": {"name": "Chevron", "cik": 93410, "expect": "CHEVRON"},
    "shell": {"name": "Shell", "cik": 1306965, "expect": "SHELL"},  # 20-F filer, IFRS, reports in USD
    "marathon": {"name": "Marathon Petroleum", "cik": 1510295, "expect": "MARATHON PETROLEUM"},
    "phillips66": {"name": "Phillips 66", "cik": 1534701, "expect": "PHILLIPS 66"},
    "valero": {"name": "Valero", "cik": 1035002, "expect": "VALERO"},
    "lyondellbasell": {"name": "LyondellBasell", "cik": 1489393, "expect": "LYONDELLBASELL"},
    "occidental": {"name": "Occidental", "cik": 797468, "expect": "OCCIDENTAL"},
    # "formosa": private, no SEC filings, so no revenue.
}

# Total-revenue concepts, most preferred first. Companies switch tags over the years (ASC 606 moved
# many from SalesRevenueNet to RevenueFromContractWithCustomer...), so each year takes the first tag
# that has a value for it, and the tag used is recorded.
REVENUE_TAGS = [
    ("us-gaap", "Revenues"),
    ("us-gaap", "RevenueFromContractWithCustomerExcludingAssessedTax"),
    ("us-gaap", "RevenueFromContractWithCustomerIncludingAssessedTax"),
    ("us-gaap", "SalesRevenueNet"),
    ("us-gaap", "SalesRevenueGoodsNet"),
    ("ifrs-full", "Revenue"),  # foreign private issuers filing 20-F (Shell)
]
ANNUAL_FORMS = {"10-K", "10-K/A", "10-KT", "20-F", "20-F/A"}
DEFAULT_PARENT = "dow"
WINDOW_YEARS = 5  # matches ECHO's penalty window (formal actions in the last five years)


def _days(start: str, end: str) -> int:
    return (date.fromisoformat(end) - date.fromisoformat(start)).days


def filing_url(cik: int, accession: str) -> str:
    return f"https://www.sec.gov/Archives/edgar/data/{cik}/{accession.replace('-', '')}/{accession}-index.htm"


def annual_revenue(facts: dict) -> list[dict]:
    """Full-fiscal-year revenue per period, newest first, from a companyfacts JSON document.

    Keeps only ~12-month durations reported on annual forms. The fiscal year is the year the period
    ENDS (companyfacts' own "fy" is the fiscal year of the filing, which also carries prior years).
    When a period was reported more than once (restatements, later 10-Ks), the latest filing wins.
    """
    all_facts = facts.get("facts", {})
    cik = int(facts.get("cik", 0))
    by_end: dict[str, dict] = {}
    for taxonomy, tag in REVENUE_TAGS:
        for f in all_facts.get(taxonomy, {}).get(tag, {}).get("units", {}).get("USD", []):
            if f.get("form") not in ANNUAL_FORMS or not f.get("start") or not f.get("end"):
                continue
            if not 350 <= _days(f["start"], f["end"]) <= 380 or f.get("val") is None:
                continue
            end = f["end"]
            cur = by_end.get(end)
            if cur and cur["xbrl_tag"] != tag:
                continue  # a more preferred tag already covers this year
            if cur and cur["filed"] >= f.get("filed", ""):
                continue
            by_end[end] = {
                "fiscal_year": int(end[:4]), "period_start": f["start"], "period_end": end,
                "revenue_usd": int(f["val"]), "xbrl_tag": tag, "form": f["form"],
                "accession": f["accn"], "filed": f.get("filed", ""),
                "source_url": filing_url(cik, f["accn"]),
            }
    rows = sorted(by_end.values(), key=lambda r: r["period_end"], reverse=True)
    seen, out = set(), []
    for r in rows:  # one row per fiscal year (a 52/53-week year can end twice in one calendar year)
        if r["fiscal_year"] not in seen:
            seen.add(r["fiscal_year"])
            out.append(r)
    return out


def summarize(parent: str, facts: dict, years: int = WINDOW_YEARS, name: str | None = None) -> dict | None:
    annual = annual_revenue(facts)
    if not annual:
        return None
    latest, window = annual[0], annual[:years]
    cik = int(facts.get("cik", 0))
    return {
        "parent": parent,
        "name": name or parent,
        "sec_name": facts.get("entityName"),
        "cik": cik,
        "revenue_usd": latest["revenue_usd"],
        "fiscal_year": latest["fiscal_year"],
        "period_end": latest["period_end"],
        "source_url": latest["source_url"],
        "source_title": f"{facts.get('entityName', parent)} {latest['form']} (fiscal year ending {latest['period_end']}), XBRL {latest['xbrl_tag']}",
        "companyfacts_url": COMPANYFACTS.format(cik=cik),
        "window": {
            "from_fy": window[-1]["fiscal_year"], "to_fy": window[0]["fiscal_year"],
            "years": len(window), "revenue_usd": sum(r["revenue_usd"] for r in window),
        },
        "annual": annual[: max(years, 10)],
    }


def fetch_facts(cik: int, ua: str, tries: int = 3) -> dict:
    req = urllib.request.Request(COMPANYFACTS.format(cik=cik), headers={"User-Agent": ua, "Accept": "application/json"})
    for attempt in range(tries):
        time.sleep(0.2 + 2 * attempt)  # SEC fair-access limit is 10 requests/second; back off on retries
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                raise
            if attempt == tries - 1:
                if e.code == 403:
                    raise RuntimeError(f"SEC refused the request (403). User-Agent was {ua!r}; SEC wants "
                                       "'Name contact@domain'. Set SEC_USER_AGENT to that form.") from e
                raise


def parents_in_data(data_dir: Path) -> list[str]:
    """Parent keys present in the facility data: facility.companies / facility.company, else "dow"
    (data exported before multi-company support has no company field and is all Dow)."""
    keys = set()
    fp = data_dir / "facilities.json"
    if fp.exists():
        for f in json.loads(fp.read_text()):
            keys.update(f.get("companies") or [f.get("company") or DEFAULT_PARENT])
    keys.discard(None)
    return sorted(keys)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--parent", action="append", help="parent key from PARENTS (repeatable); default: parents in the data")
    ap.add_argument("--all", action="store_true", help="every parent in PARENTS")
    ap.add_argument("--out", default=str(DATA / "financials.json"))
    a = ap.parse_args(argv)
    ua = os.getenv("SEC_USER_AGENT") or DEFAULT_UA
    wanted = sorted(PARENTS) if a.all else (a.parent or parents_in_data(DATA))
    out_path = Path(a.out)
    result = json.loads(out_path.read_text()) if out_path.exists() else {}
    failed = []
    for name in wanted:
        cfg = PARENTS.get(name)
        if not cfg:
            print(f"SKIP {name}: no CIK in ingestion/revenue.py PARENTS", file=sys.stderr)
            failed.append(name)
            continue
        try:
            facts = fetch_facts(cfg["cik"], ua)
        except Exception as e:  # one company should not sink the run
            print(f"FAIL {name} (CIK {cfg['cik']}): {e}", file=sys.stderr)
            failed.append(name)
            continue
        if cfg["expect"].upper() not in str(facts.get("entityName", "")).upper():
            print(f"FAIL {name}: CIK {cfg['cik']} is {facts.get('entityName')!r}, expected {cfg['expect']!r}", file=sys.stderr)
            failed.append(name)
            continue
        s = summarize(name, facts, name=cfg["name"])
        if not s:
            print(f"FAIL {name}: no annual revenue tags found", file=sys.stderr)
            failed.append(name)
            continue
        s["fetched_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        result[name] = s
        w = s["window"]
        print(f"OK   {name}: FY{s['fiscal_year']} revenue ${s['revenue_usd']:,}; FY{w['from_fy']}-FY{w['to_fy']} total ${w['revenue_usd']:,}")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, indent=1, ensure_ascii=False) + "\n")
    return 1 if failed and len(failed) == len(wanted) else 0


if __name__ == "__main__":
    raise SystemExit(main())
