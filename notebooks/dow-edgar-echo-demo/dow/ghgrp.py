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
import time

import pandas as pd
import requests

ENVIROFACTS = "https://data.epa.gov/efservice"
TABLE = "ghg.pub_dim_facility"
COLUMNS = ["facility_id", "frs_id", "facility_name", "parent_company", "year", "city", "state",
           "zip", "latitude", "longitude"]
_SHARE = re.compile(r"\(([\d.]+)\s*%\)")


def fetch_parent(pattern: str, page: int = 5000) -> pd.DataFrame:
    """All GHGRP facility-years whose parent_company contains `pattern` (server-side, any case)."""
    rows, start = [], 0
    while True:
        url = f"{ENVIROFACTS}/{TABLE}/parent_company/CONTAINING/{requests.utils.quote(pattern)}" \
              f"/rows/{start}:{start + page - 1}/JSON"
        r = requests.get(url, timeout=120)
        r.raise_for_status()
        batch = r.json()
        rows += batch
        if len(batch) < page:
            break
        start += page
        time.sleep(0.3)
    df = pd.DataFrame(rows)
    df.columns = [c.lower() for c in df.columns]
    return df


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
