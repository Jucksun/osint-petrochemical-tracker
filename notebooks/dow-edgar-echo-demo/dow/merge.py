"""Link ECHO facilities to the Dow family using Exhibit 21 names. Deterministic and explainable.

Important: a CIK identifies an SEC *registrant*, not a corporate family. Most subsidiaries have
no CIK. The family link comes from Exhibit 21 (a name list), so every link here is a NAME match,
tagged with how strong it is.
"""
import re

import pandas as pd

SUFFIX = re.compile(r"\b(INC|LLC|L L C|CORP|CORPORATION|CO|COMPANY|LP|L P|LTD|LIMITED|THE)\b")


def norm(s: str) -> str:
    s = re.sub(r"[^A-Z0-9 ]", " ", str(s).upper())
    s = SUFFIX.sub(" ", s)
    return re.sub(r"\s+", " ", s).strip()


# ghgrp_parent: the facility itself told EPA's Greenhouse Gas Reporting Program who its parent is,
# keyed by Registry ID (not by name). Strong, so it ranks just below an exact Exhibit 21 match.
TIER_RANK = {"ex21_exact": 1, "ghgrp_parent": 2, "ex21_prefix": 3, "token_only": 4}


def link_facilities(echo_df: pd.DataFrame, ex21: pd.DataFrame, seed_tokens: list[str],
                    ultimate_cik: int) -> pd.DataFrame:
    """One row per matched facility: matched_entity, tier, needs_review, provenance."""
    ex = {norm(n): (n, a, u, d) for n, a, u, d in
          zip(ex21["name"], ex21["accession"], ex21["source_url"], ex21["as_of"])}
    tok = [(norm(t), re.compile(r"\b" + re.escape(norm(t)) + r"\b")) for t in seed_tokens]
    out = []
    for _, f in echo_df.iterrows():
        fn = norm(f["FacName"])
        hit = None
        if fn in ex:
            hit = ("ex21_exact", ex[fn])
        else:
            best = None
            for en, val in ex.items():
                if len(en) >= 10 and fn.startswith(en + " ") and (best is None or len(en) > len(best[0])):
                    best = (en, val)
            if best:
                hit = ("ex21_prefix", best[1])
        if hit:
            tier, (name, acc, url, as_of) = hit
            out.append({"RegistryID": f["RegistryID"], "matched_entity": name, "tier": tier,
                        "needs_review": tier != "ex21_exact", "ex21_accession": acc,
                        "ex21_url": url, "as_of": as_of, "ultimate_parent_cik": ultimate_cik})
        elif any(p.search(fn) for _, p in tok):
            out.append({"RegistryID": f["RegistryID"], "matched_entity": None, "tier": "token_only",
                        "needs_review": True, "ex21_accession": None, "ex21_url": None,
                        "as_of": None, "ultimate_parent_cik": ultimate_cik})
    return pd.DataFrame(out, columns=["RegistryID", "matched_entity", "tier", "needs_review",
                                      "ex21_accession", "ex21_url", "as_of", "ultimate_parent_cik"])


def summarize(echo_df: pd.DataFrame, links: pd.DataFrame) -> pd.DataFrame:
    """Facilities and penalties by confidence tier. Never report one blended total."""
    m = echo_df.merge(links, on="RegistryID", how="inner")
    cols = {"facilities": ("RegistryID", "nunique")}
    if "FacTotalPenalties" in m:
        cols["penalties"] = ("FacTotalPenalties", "sum")
    g = m.groupby("tier").agg(**cols).reset_index()
    g["rank"] = g["tier"].map(TIER_RANK)
    return g.sort_values("rank").drop(columns="rank")


# ---------------------------------------------------------------- multi-company helpers

def _codes(v) -> list[str]:
    return [c for c in re.split(r"[\s,]+", str(v or "")) if c and c.lower() != "nan"]


def is_retail(row: dict, retail_naics=None, retail_sic=None, industrial_naics=None) -> bool:
    """True for a branded gas station or convenience store: a retail code and no industrial code.

    An "EXXON" or "SHELL" sign on a station almost never means the oil major owns it, so these
    rows are dropped before linking instead of flooding the map with thousands of false links.
    """
    from .companies import INDUSTRIAL_NAICS, RETAIL_NAICS, RETAIL_SIC
    retail_naics, retail_sic = retail_naics or RETAIL_NAICS, retail_sic or RETAIL_SIC
    industrial_naics = industrial_naics or INDUSTRIAL_NAICS
    naics, sic = _codes(row.get("FacNAICSCodes")), _codes(row.get("FacSICCodes"))
    retail = any(c.startswith(retail_naics) for c in naics) or any(c in retail_sic for c in sic)
    industrial = any(c.startswith(industrial_naics) for c in naics) or \
        any(c[:2] in ("13", "28", "29", "46") for c in sic)
    return retail and not industrial


LINK_COLS = ["company", "RegistryID", "matched_entity", "tier", "needs_review", "evidence",
             "ex21_accession", "ex21_url", "as_of", "ultimate_parent_cik", "ghgrp_parent",
             "ownership_pct", "ghgrp_year"]


def link_company(company_key: str, echo_df: pd.DataFrame, ex21: pd.DataFrame,
                 seed_tokens: list[str], ultimate_cik: int | None,
                 ghgrp_df: pd.DataFrame | None = None) -> pd.DataFrame:
    """Links for one company from Exhibit 21 names, seed tokens and GHGRP parent reports.

    One row per facility. When several sources agree, the strongest tier wins and `evidence`
    lists every source that pointed at the facility (for example "ex21_prefix+ghgrp_parent").
    """
    if not echo_df.empty:
        keep = [not is_retail(r) for r in echo_df.to_dict("records")]
        echo_df = echo_df[keep]
    if ex21 is None or ex21.empty:
        ex21 = pd.DataFrame(columns=["name", "accession", "source_url", "as_of"])
    links = link_facilities(echo_df, ex21, seed_tokens, ultimate_cik) if not echo_df.empty \
        else pd.DataFrame(columns=LINK_COLS)
    links = links.assign(company=company_key, evidence=links["tier"], ghgrp_parent=None,
                         ownership_pct=None, ghgrp_year=None)
    links["RegistryID"] = links["RegistryID"].astype(str)
    if ghgrp_df is not None and not ghgrp_df.empty:
        by_id = {r["RegistryID"]: i for i, r in links.iterrows()}
        extra = []
        for g in ghgrp_df.to_dict("records"):
            rid = str(g["RegistryID"])
            info = {"ghgrp_parent": g["ghgrp_parent"], "ownership_pct": g.get("ownership_pct"),
                    "ghgrp_year": g.get("ghgrp_year")}
            if rid in by_id:
                i = by_id[rid]
                for k, v in info.items():
                    links.at[i, k] = v
                links.at[i, "evidence"] = links.at[i, "tier"] + "+ghgrp_parent"
                if TIER_RANK["ghgrp_parent"] < TIER_RANK[links.at[i, "tier"]]:
                    links.at[i, "tier"] = "ghgrp_parent"
                    links.at[i, "needs_review"] = False
                    links.at[i, "matched_entity"] = links.at[i, "matched_entity"] or g["ghgrp_parent"]
            else:
                extra.append({"company": company_key, "RegistryID": rid,
                              "matched_entity": g["ghgrp_parent"], "tier": "ghgrp_parent",
                              "needs_review": False, "evidence": "ghgrp_parent",
                              "ex21_accession": None, "ex21_url": None, "as_of": None,
                              "ultimate_parent_cik": ultimate_cik, **info})
        if extra:
            links = pd.concat([links, pd.DataFrame(extra)], ignore_index=True)
    return links.reindex(columns=LINK_COLS)


def summarize_companies(echo_df: pd.DataFrame, links: pd.DataFrame) -> pd.DataFrame:
    """Pre-aggregated totals per company and tier, so dashboards never scan every facility.

    Tiers stay separate on purpose: never add a weak name match to a strong one.
    """
    m = links.merge(echo_df.drop(columns=["company"], errors="ignore"), on="RegistryID", how="left")
    for c in ("FacTotalPenalties", "FacFormalActionCount", "FacInspectionCount"):
        if c not in m:
            m[c] = 0.0
    g = m.groupby(["company", "tier"]).agg(
        facilities=("RegistryID", "nunique"), penalties=("FacTotalPenalties", "sum"),
        formal_actions=("FacFormalActionCount", "sum"), inspections=("FacInspectionCount", "sum"),
        states=("FacState", "nunique") if "FacState" in m else ("RegistryID", "size"),
        needs_review=("needs_review", "sum")).reset_index()
    g["rank"] = g["tier"].map(TIER_RANK)
    return g.sort_values(["company", "rank"]).drop(columns="rank").reset_index(drop=True)


US_MARKERS = re.compile(r"\b(UNITED STATES|U\.?\s?S\.?A?\.?|USA)\b")
STATE_CODES = {"AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "HI", "ID", "IL", "IN", "IA",
               "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ",
               "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT",
               "VA", "WA", "WV", "WI", "WY", "DC"}


def is_us(jurisdiction) -> bool:
    """True for 'Delaware', 'US, Delaware', 'United States', 'Texas (USA)', 'DE' and similar."""
    from .config import STATE_NAMES
    j = re.sub(r"\s+", " ", str(jurisdiction or "").upper()).strip()
    if not j or j == "NAN":
        return False
    if j in STATE_NAMES or j in STATE_CODES or US_MARKERS.search(j):
        return True
    return any(re.search(r"\b" + re.escape(st) + r"\b", j) for st in STATE_NAMES)
