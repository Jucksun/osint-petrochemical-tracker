"""EPA ECHO facility name search, with an on-disk cache so large families can be re-run cheaply."""
import hashlib
import json
import time
from pathlib import Path

import pandas as pd
import requests

BASE = "https://echodata.epa.gov/echo/echo_rest_services"
NUMERIC = ["FacLat", "FacLong", "FacTotalPenalties", "FacInspectionCount",
           "FacFormalActionCount", "FacQtrsWithNC"]


PAUSE = 2.0          # seconds between ECHO calls; ECHO answers 429 when called quickly
RETRIES = 6          # waits 15, 30, 60, 120, 240 s (or what Retry-After asks) before giving up
TIMEOUT = 180


def get_json(url: str, params: dict | None = None, retries: int = RETRIES, sleep=time.sleep) -> dict:
    """GET with polite pacing and exponential backoff on 429, 5xx and timeouts."""
    wait = 15.0
    for attempt in range(retries):
        sleep(PAUSE)
        try:
            r = requests.get(url, params=params, timeout=TIMEOUT)
        except (requests.Timeout, requests.ConnectionError) as e:
            err = e
        else:
            if r.status_code < 400:
                return r.json()
            err = requests.HTTPError(f"{r.status_code} {r.reason} for {r.url}", response=r)
            if r.status_code != 429 and r.status_code < 500:
                raise err
            ra = r.headers.get("Retry-After", "")
            if ra.isdigit():
                wait = max(wait, float(ra))
        if attempt == retries - 1:
            raise err
        print(f"  {err}; retrying in {wait:.0f}s")
        sleep(wait)
        wait *= 2
    raise RuntimeError("unreachable")


def _rows(params: dict, limit: int) -> list[dict]:
    res = get_json(f"{BASE}.get_facilities", params)["Results"]
    if "Error" in res:
        raise RuntimeError(res["Error"].get("ErrorMessage", "ECHO error"))
    qid, total = res["QueryID"], int(res.get("QueryRows", 0))
    rows, page = [], 1
    while len(rows) < min(total, limit):
        facs = get_json(f"{BASE}.get_qid",
                        {"qid": qid, "pageno": page, "output": "JSON"})["Results"].get("Facilities", [])
        if not facs:
            break
        rows += facs
        page += 1
    return rows[:limit]


def search_name(name: str, active_only=True, limit=500, naics: str | None = None) -> pd.DataFrame:
    """Facilities whose name contains `name`. `naics` (e.g. "324,325") limits industries."""
    params = {"output": "JSON", "p_fn": name, "responseset": 100}
    if active_only:
        params["p_act"] = "Y"
    if naics:
        params["p_ncs"] = naics
    df = pd.DataFrame(_rows(params, limit))
    df["source_query"] = name
    return df


def clean(df: pd.DataFrame) -> pd.DataFrame:
    for c in NUMERIC:
        if c in df.columns:
            df[c] = pd.to_numeric(df[c].astype(str).str.replace(r"[$,]", "", regex=True),
                                  errors="coerce")
    return df


class Cache:
    """One JSON file per (query, filters). Files older than `max_age_days` are refetched."""

    def __init__(self, folder: Path | None, max_age_days: float = 30):
        self.folder, self.max_age = folder, max_age_days * 86400
        if folder:
            folder.mkdir(parents=True, exist_ok=True)

    def _path(self, *key) -> Path:
        return self.folder / (hashlib.sha1(json.dumps(key).encode()).hexdigest()[:20] + ".json")

    def get(self, *key) -> pd.DataFrame | None:
        if not self.folder:
            return None
        p = self._path(*key)
        if not p.exists() or time.time() - p.stat().st_mtime > self.max_age:
            return None
        return pd.DataFrame(json.loads(p.read_text())["rows"], dtype=object)

    def put(self, df: pd.DataFrame, *key) -> None:
        if self.folder:
            rows = json.loads(df.to_json(orient="records"))
            self._path(*key).write_text(json.dumps({"key": key, "rows": rows}))


def collect(queries: list[str], active_only=True, naics_queries: list[str] = (),
            naics: str | None = None, cache: Cache | None = None, limit: int = 500) -> pd.DataFrame:
    """Run name searches; `naics_queries` are run with the industry filter `naics`.

    Cached queries do not hit the API, so an interrupted or repeated run only fetches what is
    missing or stale.
    """
    jobs = [(q, None) for q in queries] + [(q, naics) for q in naics_queries if q not in queries]
    frames, fetched, failed = [], 0, 0
    for q, ncs in jobs:
        key = (q, active_only, ncs, limit)
        df = cache.get(*key) if cache else None
        if df is None:
            try:
                df = search_name(q, active_only, limit, ncs)
            except Exception as e:  # one bad query should not sink the run
                print(f"ECHO query {q!r} failed: {e}")
                failed += 1
                continue
            fetched += 1
            if cache:
                cache.put(df, *key)
        frames.append(df)
    print(f"ECHO: {len(jobs)} searches: {fetched} fetched, {len(jobs) - fetched - failed} from cache, "
          f"{failed} failed.")
    if jobs and failed == len(jobs):
        raise RuntimeError("every ECHO search failed (EPA may be rate-limiting or down); nothing saved")
    frames = [f for f in frames if not f.empty]
    if not frames:
        return pd.DataFrame()
    df = pd.concat(frames, ignore_index=True)
    df["RegistryID"] = df["RegistryID"].astype(str)
    df = df.drop_duplicates(subset="RegistryID")  # first query wins
    return clean(df)


def lookup_ids(registry_ids: list[str], cache: Cache | None = None, active_only=False,
               batch: int = 50) -> pd.DataFrame:
    """ECHO rows for known FRS Registry IDs (for GHGRP-linked facilities a name search missed).

    Uses the p_frs filter. If ECHO ever ignores it and returns far more rows than were asked
    for, stop instead of downloading the whole country.
    """
    frames = []
    for i in range(0, len(registry_ids), batch):
        ids = registry_ids[i:i + batch]
        key = ("frs", ",".join(ids), active_only)
        df = cache.get(*key) if cache else None
        if df is None:
            params = {"output": "JSON", "p_frs": ",".join(ids), "responseset": 100}
            if active_only:
                params["p_act"] = "Y"
            try:
                df = pd.DataFrame(_rows(params, limit=len(ids) * 3 + 1))
            except Exception as e:
                print(f"ECHO Registry ID lookup failed: {e}")
                break
            if len(df) > len(ids) * 3:
                print("ECHO ignored the Registry ID filter; skipping ID lookups.")
                break
            if cache:
                cache.put(df, *key)
        frames.append(df)
    frames = [f for f in frames if not f.empty]
    if not frames:
        return pd.DataFrame()
    df = pd.concat(frames, ignore_index=True)
    df["RegistryID"] = df["RegistryID"].astype(str)
    df = df[df["RegistryID"].isin(set(registry_ids))].drop_duplicates("RegistryID")
    df["source_query"] = "frs_id"
    return clean(df)
