"""Multi-company pipeline tests. No network: EDGAR, ECHO and GHGRP calls are replaced with
fictional fixtures ("Examplechem", "Sampleoil"), so no real company data is invented."""
import json
import subprocess
import sys
from argparse import Namespace
from pathlib import Path

import duckdb
import pandas as pd
import pytest

from dow import echo, edgar, ghgrp, multi
from dow.companies import COMPANIES, Company, get
from dow.edgar import latest_annual, pick_exhibit
from dow.merge import is_retail, link_company

REPO = Path(__file__).resolve().parents[3]


def test_registry_has_the_majors_and_valid_keys():
    for k in ("exxonmobil", "conocophillips", "chevron", "shell", "marathon", "phillips66",
              "valero", "lyondellbasell", "formosa", "dow"):
        assert k in COMPANIES
    for c in COMPANIES.values():
        assert c.key.isalnum() and c.key.islower()
        assert not c.ciks or c.expect_name, f"{c.key} needs expect_name to check its CIKs"
        assert c.ghgrp_parent or c.ciks, f"{c.key} has no way to link facilities"
    with pytest.raises(SystemExit):
        get(["nope"])


def test_exhibit_file_names():
    names = ["xom-20251231.htm", "xom10k2025ex211.htm", "xom10k2025ex21.htm", "R9.htm"]
    assert pick_exhibit(names, "21") == "xom10k2025ex21.htm"
    assert pick_exhibit(["ex-21_1.htm"], "21") == "ex-21_1.htm"
    assert pick_exhibit(["shel-ex81.htm", "shel-exhibit8.htm"], "8") == "shel-exhibit8.htm"
    assert pick_exhibit(["d10k.htm"], "21") is None


def test_latest_annual_20f():
    sub = {"filings": {"recent": {"form": ["6-K", "20-F", "10-K"], "accessionNumber": ["a", "b", "c"],
                                  "filingDate": ["2026-04-01", "2026-03-10", "2020-01-01"],
                                  "primaryDocument": ["x", "y", "z"]}}}
    assert latest_annual(sub, "20-F")["accession"] == "b"
    assert latest_annual(sub, "10-K")["accession"] == "c"


def test_retail_stations_are_not_refineries():
    assert is_retail({"FacNAICSCodes": "447110", "FacSICCodes": "5541"})
    assert is_retail({"FacNAICSCodes": "457110"})
    assert not is_retail({"FacNAICSCodes": "324110 447110", "FacSICCodes": "2911"})
    assert not is_retail({"FacNAICSCodes": "325110"})
    assert not is_retail({})


def test_ghgrp_parent_share_word_boundaries():
    assert ghgrp.parent_share("SAMPLEOIL CORP (50%); EXAMPLECHEM INC (50%)", "EXAMPLECHEM") == ("EXAMPLECHEM INC", 50.0)
    assert ghgrp.parent_share("SAMPLEOILFIELD SERVICES (100%)", "SAMPLEOIL") is None
    raw = pd.DataFrame([
        {"facility_id": 1, "frs_id": "110000000001", "facility_name": "A", "parent_company": "SAMPLEOIL CORP (100%)", "year": 2022},
        {"facility_id": 1, "frs_id": "110000000001", "facility_name": "A", "parent_company": "OTHER CO (100%)", "year": 2023},
        {"facility_id": 2, "frs_id": "110000000002", "facility_name": "B", "parent_company": "SAMPLEOIL CORP (60%)", "year": 2023},
        {"facility_id": 3, "frs_id": None, "facility_name": "C", "parent_company": "SAMPLEOIL CORP", "year": 2023},
    ])
    out = ghgrp.latest_by_facility(raw, ["SAMPLEOIL"])
    # Facility 1 was sold (latest year names another parent); facility 3 has no Registry ID.
    assert out["RegistryID"].tolist() == ["110000000002"] and out["ownership_pct"].iloc[0] == 60.0


EX21 = pd.DataFrame({"name": ["Sampleoil Refining LLC"], "jurisdiction": ["Texas"],
                     "accession": ["0000000000-26-000002"], "source_url": ["https://x/ex21.htm"],
                     "as_of": ["2026-02-01"]})


def fac(rid, name, pen=0.0, naics="324110", state="TX"):
    return {"RegistryID": rid, "FacName": name, "FacState": state, "FacCity": "X", "FacZip": "77001",
            "FacNAICSCodes": naics, "FacTotalPenalties": pen, "FacFormalActionCount": 1.0,
            "FacInspectionCount": 2.0}


def test_link_company_combines_sources():
    echo_df = pd.DataFrame([fac("1", "SAMPLEOIL REFINING LLC", 10), fac("2", "SAMPLEOIL TERMINAL", 5),
                            fac("3", "SAMPLEOIL GAS STATION 12", 1, naics="447110")])
    g = pd.DataFrame([{"RegistryID": "2", "ghgrp_parent": "SAMPLEOIL CORP", "ownership_pct": 100.0, "ghgrp_year": 2023},
                      {"RegistryID": "9", "ghgrp_parent": "SAMPLEOIL CORP", "ownership_pct": 50.0, "ghgrp_year": 2023}])
    links = link_company("sampleoil", echo_df, EX21, ["SAMPLEOIL"], 42, g).set_index("RegistryID")
    assert links.loc["1", "tier"] == "ex21_exact"
    assert links.loc["2", "tier"] == "ghgrp_parent" and links.loc["2", "evidence"] == "token_only+ghgrp_parent"
    assert not links.loc["2", "needs_review"]
    assert links.loc["9", "tier"] == "ghgrp_parent" and links.loc["9", "ownership_pct"] == 50.0
    assert "3" not in links.index  # branded retail station dropped
    assert set(links["company"]) == {"sampleoil"}


def test_echo_cache_round_trip(tmp_path):
    c = echo.Cache(tmp_path, max_age_days=1)
    assert c.get("q", True) is None
    c.put(pd.DataFrame([{"RegistryID": "110000000001", "FacName": "A"}]), "q", True)
    got = c.get("q", True)
    assert got["RegistryID"].iloc[0] == "110000000001"  # IDs stay strings
    assert echo.Cache(tmp_path, max_age_days=0).get("q", True) is None  # stale


# ------------------------------------------------------------- end to end, offline

SAMPLEOIL = Company(key="sampleoil", name="Sampleoil", ciks=(42,), expect_name="SAMPLEOIL",
                    seed_tokens=("SAMPLEOIL",), ghgrp_parent=("SAMPLEOIL",))
EXAMPLECHEM = Company(key="examplechem", name="Examplechem", ciks=(), seed_tokens=("EXAMPLECHEM",),
                      ghgrp_parent=("EXAMPLECHEM",))


@pytest.fixture
def offline(monkeypatch):
    calls = {"exhibit": 0, "echo": []}

    def filers(ciks, form):
        return (pd.DataFrame([{"cik": 42, "edgar_name": "SAMPLEOIL CORP", "sic": "2911",
                               "sic_description": "Petroleum Refining", "former_names": ""}]),
                pd.DataFrame([{"cik": 42, "accession": "0000000000-26-000002",
                               "filing_date": "2026-02-01", "primary_doc": "s.htm"}]))

    def exhibit(filings, n):
        calls["exhibit"] += 1
        return EX21.copy()

    def collect(queries, **kw):
        calls["echo"].append(queries)
        rows = [fac("1", "SAMPLEOIL REFINING LLC", 10), fac("5", "EXAMPLECHEM PLANT", 3, "325110", "LA")]
        return pd.DataFrame([r for r in rows if any(q in r["FacName"] for q in queries)])

    def g(patterns):
        rows = {"SAMPLEOIL": [{"RegistryID": "7", "ghgrp_parent": "SAMPLEOIL CORP", "ownership_pct": 50.0, "ghgrp_year": 2023}],
                "EXAMPLECHEM": [{"RegistryID": "7", "ghgrp_parent": "EXAMPLECHEM INC", "ownership_pct": 50.0, "ghgrp_year": 2023}]}
        df = pd.DataFrame(rows[patterns[0]])
        return df.assign(ghgrp_name="JOINT VENTURE PLANT", city="Y", state="TX", zip="77002",
                         latitude=29.7, longitude=-95.3, ghgrp_facility_id="1007")

    monkeypatch.setattr(edgar, "filers_and_filings", filers)
    monkeypatch.setattr(edgar, "exhibit_entities", exhibit)
    monkeypatch.setattr(echo, "collect", collect)
    monkeypatch.setattr(echo, "lookup_ids", lambda ids, cache=None: pd.DataFrame())
    monkeypatch.setattr(ghgrp, "collect", g)
    monkeypatch.setitem(COMPANIES, "sampleoil", SAMPLEOIL)
    monkeypatch.setitem(COMPANIES, "examplechem", EXAMPLECHEM)
    return calls


def args(tmp_path, **kw):
    return Namespace(refetch_exhibits=False, max_queries=40, no_cache=True, cache_dir=str(tmp_path),
                     cache_days=30, include_inactive=False, limit=500, skip_ghgrp=False, **kw)


def test_incremental_multi_company_run(tmp_path, offline):
    db = tmp_path / "tracker.duckdb"
    con = duckdb.connect(str(db))
    multi.save_registry(con)
    multi.run_company(con, SAMPLEOIL, args(tmp_path))
    multi.run_company(con, EXAMPLECHEM, args(tmp_path))
    multi.rebuild_derived(con)

    links = con.execute("SELECT company, RegistryID, tier FROM facility_link ORDER BY 1, 2").fetchall()
    assert links == [("examplechem", "5", "token_only"), ("examplechem", "7", "ghgrp_parent"),
                     ("sampleoil", "1", "ex21_exact"), ("sampleoil", "7", "ghgrp_parent")]
    # The joint-venture plant has no ECHO record here, so it comes from GHGRP with coordinates.
    lat = con.execute("SELECT FacLat FROM echo_facility WHERE RegistryID = '7'").fetchone()[0]
    assert lat == pytest.approx(29.7)
    s = con.execute("SELECT company, tier, facilities, penalties FROM company_summary "
                    "WHERE company = 'sampleoil' ORDER BY tier").fetchall()
    assert s[0][:3] == ("sampleoil", "ex21_exact", 1) and s[0][3] == 10

    # Re-running one company replaces only its rows and reuses the unchanged exhibit.
    multi.run_company(con, SAMPLEOIL, args(tmp_path))
    multi.rebuild_derived(con)
    assert offline["exhibit"] == 1
    assert con.execute("SELECT count(*) FROM facility_link").fetchone()[0] == 4
    assert con.execute("SELECT count(*) FROM ex21_entity").fetchone()[0] == 1
    assert multi.is_fresh(con, "sampleoil", 7) and not multi.is_fresh(con, "dow", 7)
    con.close()

    out = tmp_path / "web"
    subprocess.run([sys.executable, str(REPO / "web" / "scripts" / "export_data.py"),
                    "--db", str(db), "--out", str(out)], check=True, capture_output=True)
    facs = {f["id"]: f for f in json.loads((out / "facilities.json").read_text())}
    meta = json.loads((out / "meta.json").read_text())
    assert facs["7"]["companies"] == ["examplechem", "sampleoil"]
    assert [ln["ownership_pct"] for ln in facs["7"]["links"]] == [50.0, 50.0]
    assert facs["1"]["company"] == "sampleoil" and "links" not in facs["1"]
    assert {c["key"]: c["facilities"] for c in meta["companies"]} == {"sampleoil": 2, "examplechem": 2}
    assert meta["tiers"]["ghgrp_parent"]["facilities"] == 1  # counted once, not per owner


def test_wrong_cik_stops_that_company(tmp_path, offline):
    bad = Company(key="sampleoil", name="Sampleoil", ciks=(42,), expect_name="SOMETHING ELSE")
    con = duckdb.connect(str(tmp_path / "t.duckdb"))
    multi.save_registry(con)
    with pytest.raises(RuntimeError, match="do not look like"):
        multi.run_company(con, bad, args(tmp_path))


def test_workflow_menu_matches_registry():
    """The "Refresh companies" Run-workflow menu must list exactly the companies in companies.py."""
    yaml = pytest.importorskip("yaml")
    wf = yaml.safe_load((REPO / ".github" / "workflows" / "refresh-companies.yml").read_text())
    on = wf.get("on") or wf.get(True)  # YAML 1.1 reads the key `on` as True
    options = on["workflow_dispatch"]["inputs"]["company"]["options"]
    assert options == ["all", *COMPANIES], "Update the options list in refresh-companies.yml"


# ------------------------------------------------------------- fixes from the first live run

def test_exxon_exhibit_names_from_the_live_run():
    names = ["ex-311123125.htm", "exhibit10iiif4123125.htm", "xom-20251231.htm",
             "xomexhibit10iiia3123125.htm", "xomexhibit14123125.htm", "xomexhibit21123125.htm",
             "xomexhibit23123125.htm"]
    assert pick_exhibit(names, "21") == "xomexhibit21123125.htm"


def test_exhibit_from_filing_index_type_column():
    html = """<table><tr><th>Seq</th><th>Description</th><th>Document</th><th>Type</th><th>Size</th></tr>
    <tr><td>1</td><td>10-K</td><td>xom-20251231.htm iXBRL</td><td>10-K</td><td>1</td></tr>
    <tr><td>9</td><td>SUBSIDIARIES</td><td>oddname.htm</td><td>EX-21</td><td>1</td></tr></table>"""
    assert edgar.pick_from_index(html, "21") == "oddname.htm"
    assert edgar.pick_from_index(html.replace("EX-21", "EX-8.1"), "8") == "oddname.htm"
    assert edgar.pick_from_index("<p>no table</p>", "21") is None


class FakeResp:
    def __init__(self, code, body=None, headers=None):
        self.status_code, self._body, self.headers = code, body, headers or {}
        self.reason, self.url = "x", "https://x"

    def json(self):
        return self._body


def test_echo_backs_off_on_429_then_succeeds(monkeypatch):
    answers = [FakeResp(429, headers={"Retry-After": "40"}), FakeResp(503), FakeResp(200, {"ok": 1})]
    monkeypatch.setattr(echo.requests, "get", lambda *a, **k: answers.pop(0))
    waits = []
    assert echo.get_json("https://x", sleep=waits.append) == {"ok": 1}
    backoff = [w for w in waits if w != echo.PAUSE]
    assert backoff == [40, 80]  # honours Retry-After, then doubles


def test_echo_gives_up_and_does_not_retry_client_errors(monkeypatch):
    monkeypatch.setattr(echo.requests, "get", lambda *a, **k: FakeResp(404))
    with pytest.raises(echo.requests.HTTPError):
        echo.get_json("https://x", sleep=lambda s: None)


def test_all_echo_searches_failing_is_an_error(monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("429")
    monkeypatch.setattr(echo, "search_name", boom)
    with pytest.raises(RuntimeError, match="every ECHO search failed"):
        echo.collect(["A", "B"])


def test_ghgrp_falls_back_to_a_url_style_that_works(monkeypatch):
    seen = []

    def fake(url, params=None, retries=3, sleep=None):
        seen.append(url)
        if "/contains/" in url and ":" in url.split("/contains/")[1]:
            raise echo.requests.HTTPError("500")
        return [{"FACILITY_ID": 1, "PARENT_COMPANY": "SAMPLEOIL CORP (100%)"}]
    monkeypatch.setattr(echo, "get_json", fake)
    monkeypatch.setattr(ghgrp, "_style", [])
    df = ghgrp.fetch_parent("SAMPLEOIL")
    assert "/CONTAINING/SAMPLEOIL/rows/0:4999/JSON" in seen[1] and list(df.columns) == ["facility_id", "parent_company"]
    ghgrp.fetch_parent("OTHER")
    assert "/CONTAINING/OTHER/" in seen[-1]  # remembered the working style


def test_zero_links_fails_and_keeps_previous_data(tmp_path, offline, monkeypatch):
    con = duckdb.connect(str(tmp_path / "t.duckdb"))
    multi.save_registry(con)
    multi.run_company(con, SAMPLEOIL, args(tmp_path))
    before = con.execute("SELECT count(*) FROM facility_link").fetchone()[0]
    monkeypatch.setattr(echo, "collect", lambda queries, **kw: pd.DataFrame())
    monkeypatch.setattr(ghgrp, "collect", lambda p: pd.DataFrame())
    with pytest.raises(RuntimeError, match="0 facilities linked"):
        multi.run_company(con, SAMPLEOIL, args(tmp_path))
    assert con.execute("SELECT count(*) FROM facility_link").fetchone()[0] == before


def test_refresh_with_no_links_is_not_fresh(tmp_path):
    con = duckdb.connect(str(tmp_path / "t.duckdb"))
    multi.save_registry(con)
    multi.mark_refreshed(con, "exxonmobil", {})
    assert not multi.is_fresh(con, "exxonmobil", 7)


def test_us_jurisdictions_in_the_formats_seen_live():
    from dow.merge import is_us
    for j in ["Delaware", "US, Delaware", "United States", "U.S.", "Texas (USA)", "DE", "us, michigan"]:
        assert is_us(j), j
    for j in ["Netherlands", "England", "Germany", "", None, "100.0", "Indiana Jones Ltd UK"[:0]]:
        assert not is_us(j), j


def test_ownership_column_is_not_the_jurisdiction():
    html = """<table><tr><td>Shell Oil Company</td><td>United States</td><td>100.0</td></tr>
    <tr><td>Shell Nederland BV</td><td>Netherlands</td><td>50%</td></tr></table>"""
    df = edgar.parse_exhibit21(html)
    assert df["jurisdiction"].tolist() == ["United States", "Netherlands"]


def test_lyondellbasell_ghgrp_pattern_matches_its_own_name():
    assert ghgrp.parent_share("LYONDELLBASELL INDUSTRIES NV (100%)", "LYONDELLBASELL")
    assert "LYONDELLBASELL" in COMPANIES["lyondellbasell"].ghgrp_parent
