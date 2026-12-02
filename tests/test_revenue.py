"""Revenue parsing from SEC companyfacts. Fictional numbers only (no network)."""
import json

from ingestion import revenue


def fact(start, end, val, accn, filed, form="10-K", fy=None):
    return {"start": start, "end": end, "val": val, "accn": accn, "filed": filed, "form": form,
            "fy": fy or int(filed[:4]), "fp": "FY"}


FACTS = {
    "cik": 1234567,
    "entityName": "EXAMPLECHEM INC.",
    "facts": {"us-gaap": {
        # Older years use SalesRevenueNet, newer ones the ASC 606 tag.
        "SalesRevenueNet": {"units": {"USD": [
            fact("2017-01-01", "2017-12-31", 40_000, "0001234567-18-000001", "2018-02-10"),
            # The same year under a lower-priority tag must not override a preferred one.
            fact("2021-01-01", "2021-12-31", 1, "0001234567-22-000001", "2022-02-10"),
        ]}},
        "RevenueFromContractWithCustomerExcludingAssessedTax": {"units": {"USD": [
            fact("2021-01-01", "2021-12-31", 50_000, "0001234567-22-000001", "2022-02-10"),
            # Restated in the next 10-K: the later filing wins.
            fact("2021-01-01", "2021-12-31", 51_000, "0001234567-23-000001", "2023-02-10"),
            fact("2022-01-01", "2022-12-31", 60_000, "0001234567-23-000001", "2023-02-10"),
            fact("2023-01-01", "2023-12-31", 55_000, "0001234567-24-000001", "2024-02-10"),
            fact("2024-01-01", "2024-12-31", 52_000, "0001234567-25-000001", "2025-02-10"),
            fact("2025-01-01", "2025-12-31", 58_000, "0001234567-26-000001", "2026-02-10"),
            # Quarter and 10-Q values are ignored.
            fact("2025-10-01", "2025-12-31", 15_000, "0001234567-26-000001", "2026-02-10"),
            fact("2025-01-01", "2025-12-31", 99_999, "0001234567-25-000009", "2025-11-01", form="10-Q"),
        ]}},
    }},
}


def test_annual_revenue_picks_full_years_preferred_tags_and_latest_filing():
    rows = revenue.annual_revenue(FACTS)
    years = {r["fiscal_year"]: r for r in rows}
    assert [r["fiscal_year"] for r in rows] == [2025, 2024, 2023, 2022, 2021, 2017]
    assert years[2025]["revenue_usd"] == 58_000
    assert years[2021]["revenue_usd"] == 51_000  # restated value from the later 10-K
    assert years[2021]["xbrl_tag"] == "RevenueFromContractWithCustomerExcludingAssessedTax"
    assert years[2017]["xbrl_tag"] == "SalesRevenueNet"
    assert years[2025]["source_url"].startswith("https://www.sec.gov/Archives/edgar/data/1234567/000123456726000001/")


def test_fiscal_year_comes_from_period_end_not_filing_fy():
    # companyfacts "fy" is the filing's year; a prior-year comparative inside a 2026 filing is still FY2024.
    rows = revenue.annual_revenue({"cik": 1, "facts": {"us-gaap": {"Revenues": {"units": {"USD": [
        fact("2024-01-01", "2024-12-31", 10, "0000000001-26-000001", "2026-02-01", fy=2025)]}}}}})
    assert rows[0]["fiscal_year"] == 2024


def test_summarize_window_is_latest_five_fiscal_years():
    s = revenue.summarize("examplechem", FACTS, name="Examplechem")
    assert s["fiscal_year"] == 2025 and s["revenue_usd"] == 58_000
    assert s["window"] == {"from_fy": 2021, "to_fy": 2025, "years": 5,
                           "revenue_usd": 51_000 + 60_000 + 55_000 + 52_000 + 58_000}
    assert s["parent"] == "examplechem" and s["name"] == "Examplechem" and s["source_url"] and s["source_title"]
    json.dumps(s)  # serializable


def test_summarize_returns_none_without_revenue():
    assert revenue.summarize("Nobody", {"cik": 1, "facts": {"us-gaap": {}}}) is None


def test_parents_in_data_uses_company_keys_and_defaults_to_dow(tmp_path):
    (tmp_path / "facilities.json").write_text(json.dumps([
        {"id": "1"}, {"id": "2", "company": "exxonmobil"},
        {"id": "3", "company": "chevron", "companies": ["chevron", "phillips66"]}]))
    assert revenue.parents_in_data(tmp_path) == ["chevron", "dow", "exxonmobil", "phillips66"]


def test_ifrs_20f_revenue_is_used_for_foreign_filers():
    rows = revenue.annual_revenue({"cik": 1306965, "facts": {"ifrs-full": {"Revenue": {"units": {"USD": [
        fact("2025-01-01", "2025-12-31", 300, "0001306965-26-000001", "2026-03-10", form="20-F")]}}}}})
    assert rows[0]["revenue_usd"] == 300 and rows[0]["xbrl_tag"] == "Revenue"


def test_every_configured_parent_has_cik_and_name_check():
    for key, cfg in revenue.PARENTS.items():
        assert key == key.lower() and " " not in key, key
        assert isinstance(cfg["cik"], int) and cfg["cik"] > 0, key
        assert cfg["expect"] and cfg["name"], key


def test_default_user_agent_has_a_contact_address():
    # SEC answers 403 when the User-Agent has no contact address.
    assert "@" in revenue.DEFAULT_UA


def test_fetch_facts_retries_then_explains_a_403(monkeypatch):
    import urllib.error
    calls = []

    def refuse(req, timeout):
        calls.append(req.get_header("User-agent"))
        raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {}, None)

    monkeypatch.setattr(revenue.urllib.request, "urlopen", refuse)
    monkeypatch.setattr(revenue.time, "sleep", lambda s: None)
    try:
        revenue.fetch_facts(1, "ua test@example.org")
    except RuntimeError as e:
        assert "SEC_USER_AGENT" in str(e)
    else:
        raise AssertionError("expected RuntimeError")
    assert calls == ["ua test@example.org"] * 3
