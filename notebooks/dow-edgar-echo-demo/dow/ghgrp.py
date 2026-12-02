"""EPA Greenhouse Gas Reporting Program (GHGRP): parent companies that facilities report themselves.

Large emitters (refineries, chemical plants, gas processing, pipelines) file with GHGRP every year
and list their parent company, often with an ownership share, for example
"EXXON MOBIL CORP (100%)" or "CHEVRON CORP (50%); PHILLIPS 66 (50%)". Each record carries the
facility's FRS Registry ID, which is the same ID ECHO uses, so this link does not depend on the
facility's name at all. That makes it the strongest independent check on the Exhibit 21 name match
and the only link for private or foreign-owned families.

Data: Envirofacts REST API, table ghg.pub_dim_facility (one row per facility per reporting year).
"""
import re

import pandas as pd
import requests

ENVIROFACTS = "https://data.epa.gov/efservice"
TABLE = "ghg.pub_dim_facility"
COLUMNS = ["facility_id", "frs_id", "facility_name", "parent_company", "year", "city", "state",
           "zip", "latitude", "longitude"]
_SHARE = re.compile(r"\(([\d.]+)\s*%\)")


# Envirofacts has two URL styles. The current one uses camelCase operators and a bare row range
# (.../contains/EXXON/1:5000/JSON); the legacy one uses CONTAINING and rows/0:4999. The legacy form
# answered HTTP 500 on the first live run, so the current form is tried first and the one that
# works is remembered for the rest of the run.
URL_STYLES = [
    "{base}/{table}/parent_company/contains/{value}/{first}:{last}/JSON",
    "{base}/{table}/parent_company/CONTAINING/{value}/rows/{first0}:{last0}/JSON",
    "{base}/{table}/parent_company/contains/{value}/JSON",
]
_style: list[int] = []  # index of the style that worked, once known


def _url(style: str, pattern: str, start: int, page: int) -> str:
    return style.format(base=ENVIROFACTS, table=TABLE, value=requests.utils.quote(pattern),
                        first=start + 1, last=start + page, first0=start, last0=start + page - 1)


def fetch_parent(pattern: str, page: int = 5000) -> pd.DataFrame:
    """All GHGRP facility-years whose parent_company contains `pattern` (server-side)."""
    from .echo import get_json  # same polite pacing and retries as ECHO
    styles = _style or list(range(len(URL_STYLES)))
    last_err = None
    for i in styles:
        rows, start = [], 0
        try:
            while True:
                batch = get_json(_url(URL_STYLES[i], pattern, start, page), retries=3)
                if not isinstance(batch, list):
                    raise RuntimeError(f"unexpected answer: {str(batch)[:200]}")
                rows += batch
                if len(batch) < page or "{first" not in URL_STYLES[i]:
                    break
                start += page
        except Exception as e:
            last_err = e
            print(f"  GHGRP URL style {i + 1} failed for {pattern!r}: {e}")
            continue
        _style[:] = [i]
        df = pd.DataFrame(rows)
        df.columns = [c.lower() for c in df.columns]
        return df
    raise RuntimeError(f"every GHGRP URL style failed; last error: {last_err}")


def parent_share(parent_company: str, pattern: str) -> tuple[str, float | None] | None:
    """The parent entry that matches `pattern` (word boundary) and its ownership share, if any."""
    pat = re.compile(r"\b" + re.escape(pattern.upper()) + r"\b")
    for part in str(parent_company or "").split(";"):
        part = part.strip()
        if pat.search(part.upper()):
            m = _SHARE.search(part)
            return _SHARE.sub("", part).strip(), float(m.group(1)) if m else None
    return None


def latest_by_facility(df: pd.DataFrame, patterns: list[str]) -> pd.DataFrame:
    """One row per GHGRP facility (latest year) whose parent matches a pattern on word boundaries.

    Returns RegistryID (from frs_id), ghgrp_facility_id, ghgrp_name, ghgrp_parent, ownership_pct,
    ghgrp_year, plus location columns.
    """
    cols = ["RegistryID", "ghgrp_facility_id", "ghgrp_name", "ghgrp_parent", "ownership_pct",
            "ghgrp_year", "city", "state", "zip", "latitude", "longitude"]
    if df.empty:
        return pd.DataFrame(columns=cols)
    df = df.copy()
    df["year"] = pd.to_numeric(df["year"], errors="coerce")
    df = df.sort_values("year").drop_duplicates("facility_id", keep="last")
    out = []
    for r in df.to_dict("records"):
        hit = next((h for p in patterns if (h := parent_share(r.get("parent_company"), p))), None)
        frs = str(r.get("frs_id") or "").strip().split(".")[0]
        if not hit or not frs or frs.lower() in ("nan", "none"):
            continue
        out.append({"RegistryID": frs, "ghgrp_facility_id": str(r["facility_id"]),
                    "ghgrp_name": r.get("facility_name"), "ghgrp_parent": hit[0],
                    "ownership_pct": hit[1], "ghgrp_year": int(r["year"]) if pd.notna(r["year"]) else None,
                    **{c: r.get(c) for c in ("city", "state", "zip", "latitude", "longitude")}})
    return pd.DataFrame(out, columns=cols).drop_duplicates("RegistryID")


def collect(patterns: list[str]) -> pd.DataFrame:
    frames = []
    for p in patterns:
        try:
            frames.append(fetch_parent(p))
        except Exception as e:  # GHGRP is a second opinion; do not sink the run
            print(f"GHGRP query {p!r} failed: {e}")
    frames = [f for f in frames if not f.empty]
    raw = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame()
    return latest_by_facility(raw, patterns)
