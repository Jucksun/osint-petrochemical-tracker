"""SEC EDGAR: filer identity, latest annual report (10-K or 20-F), and its subsidiary exhibit."""
import re
import time
from io import StringIO

import pandas as pd
import requests

from .config import SEC_USER_AGENT


def _get(url: str):
    if not SEC_USER_AGENT:
        raise RuntimeError("Set SEC_USER_AGENT='Your Name you@example.com' (SEC requires it).")
    time.sleep(0.2)  # stay well under SEC's 10 requests/second limit
    r = requests.get(url, headers={"User-Agent": SEC_USER_AGENT}, timeout=60)
    r.raise_for_status()
    return r


def submissions(cik: int) -> dict:
    return _get(f"https://data.sec.gov/submissions/CIK{cik:010d}.json").json()


def latest_annual(sub: dict, form: str = "10-K") -> dict | None:
    """Most recent annual report of the given form ("10-K", or "20-F" for foreign filers)."""
    rec = sub["filings"]["recent"]
    for i, f in enumerate(rec["form"]):
        if f == form:
            return {"accession": rec["accessionNumber"][i], "filing_date": rec["filingDate"][i],
                    "primary_doc": rec["primaryDocument"][i], "form": f}
    return None


def latest_10k(sub: dict) -> dict | None:
    k = latest_annual(sub, "10-K")
    if k:
        k.pop("form")
    return k


def exhibit_pattern(exhibit: str = "21") -> re.Pattern:
    """File-name pattern for an exhibit number: ex21, ex-21, ex_21, exhibit21, xomexhibit21123125."""
    return re.compile(rf"ex(hibit)?[-_ ]?0?{re.escape(exhibit)}", re.I)


def pick_exhibit(names: list[str], exhibit: str = "21") -> str | None:
    """Best file-name guess. A name where the number stands alone (ex21.htm, ex-21_1.htm) beats one
    where digits follow (ex211.htm = 21.1, xomexhibit21123125.htm = 21 + a date)."""
    pat = exhibit_pattern(exhibit)
    exact, loose = [], []
    for n in names:
        if not n.lower().endswith((".htm", ".html")):
            continue
        m = pat.search(n)
        if m:
            (loose if n[m.end():m.end() + 1].isdigit() else exact).append(n)
    return (exact or loose or [None])[0]


def pick_from_index(index_html: str, exhibit: str = "21") -> str | None:
    """File name of the document whose SEC "Type" is EX-21 (or EX-21.1, EX-8.1 ...) in the filing
    index page. This is what the filer declared, so it beats guessing from file names."""
    want = re.compile(rf"^EX-0?{re.escape(exhibit)}(\.\d+)?$", re.I)
    try:
        tables = pd.read_html(StringIO(index_html))
    except Exception:  # no table, or no HTML parser for odd markup
        return None
    for t in tables:
        cols = {str(c).strip().lower(): c for c in t.columns}
        if "type" not in cols or "document" not in cols:
            continue
        for _, r in t.iterrows():
            doc = str(r[cols["document"]]).split()[0] if pd.notna(r[cols["document"]]) else ""
            if want.match(str(r[cols["type"]]).strip()) and doc.lower().endswith((".htm", ".html")):
                return doc
    return None


def find_exhibit_url(cik: int, accession: str, exhibit: str = "21") -> str:
    nodash = accession.replace("-", "")
    base = f"https://www.sec.gov/Archives/edgar/data/{cik}/{nodash}"
    n = None
    try:
        n = pick_from_index(_get(f"{base}/{accession}-index.html").text, exhibit)
    except Exception as e:  # fall back to file names
        print(f"Filing index page unavailable ({e}); guessing the exhibit from file names.")
    names = []
    if not n:
        names = [it["name"] for it in _get(f"{base}/index.json").json()["directory"]["item"]]
        n = pick_exhibit(names, exhibit)
    if n:
        return f"{base}/{n}"
    raise RuntimeError(f"No Exhibit {exhibit} file found in {base}. Files: {names}")


def find_exhibit21_url(cik: int, accession: str) -> str:
    return find_exhibit_url(cik, accession, "21")


def parse_exhibit21(html: str) -> pd.DataFrame:
    """Return columns name, jurisdiction from an Exhibit 21 HTML table."""
    rows = []
    for t in pd.read_html(StringIO(html)):
        for _, r in t.iterrows():
            cells = [str(c).strip() for c in r.tolist()
                     if str(c).strip() and str(c).strip().lower() != "nan"]
            cells = list(dict.fromkeys(cells))  # merged cells repeat
            if len(cells) < 2:
                continue
            if re.search(r"jurisdiction|name of subsidiary|subsidiar", cells[0] + cells[-1], re.I):
                continue
            # Some lists (Shell's 20-F Exhibit 8) end with an ownership % column: use the last
            # cell that is not a number as the jurisdiction.
            words = [c for c in cells[1:] if not re.fullmatch(r"[\d.,%\s]+", c)]
            rows.append({"name": cells[0], "jurisdiction": words[-1] if words else cells[-1]})
    return pd.DataFrame(rows, columns=["name", "jurisdiction"]).drop_duplicates()


def filers_and_filings(ciks: list[int], form: str = "10-K"):
    """(filers, filings) DataFrames: EDGAR identity and latest annual report for each CIK."""
    filers, filings = [], []
    for cik in ciks:
        sub = submissions(cik)
        filers.append({"cik": cik, "edgar_name": sub["name"], "sic": sub.get("sic"),
                       "sic_description": sub.get("sicDescription"),
                       "former_names": "; ".join(f["name"] for f in sub.get("formerNames", []))})
        k = latest_annual(sub, form)
        if k:
            k.pop("form")
            filings.append({"cik": cik, **k})
    return pd.DataFrame(filers), pd.DataFrame(filings, columns=["cik", "accession", "filing_date",
                                                                "primary_doc"])


def exhibit_entities(filings: pd.DataFrame, exhibit: str = "21") -> pd.DataFrame:
    """Subsidiary list from the newest filing's exhibit, with provenance columns."""
    if filings.empty:
        return pd.DataFrame()
    # Combined filings appear under several CIKs with the SAME accession number.
    first = filings.sort_values("filing_date").iloc[-1]
    url = find_exhibit_url(int(first["cik"]), first["accession"], exhibit)
    ex = parse_exhibit21(_get(url).text)
    ex["source_url"], ex["accession"] = url, first["accession"]
    ex["as_of"] = first["filing_date"]
    return ex


def collect(ciks: list[int], form: str = "10-K", exhibit: str = "21"):
    """Return (filers, filings, ex21) DataFrames for the given registrant CIKs."""
    filers, filings = filers_and_filings(ciks, form)
    return filers, filings, exhibit_entities(filings, exhibit)
