"""Registry of the corporate families the tracker follows.

Each company is linked to EPA facilities through up to three independent sources:

1. SEC EDGAR: the subsidiary list in the latest annual report (Exhibit 21 of a 10-K, or Exhibit 8
   of a 20-F for foreign filers such as Shell plc). Matched by facility NAME.
2. EPA GHGRP: large emitters report their own parent company to EPA every year. Matched by the
   facility's FRS Registry ID, so it is the strongest evidence for private companies (Formosa)
   and foreign parents (Shell) whose US subsidiaries never appear in a 10-K.
3. Seed tokens: distinctive name fragments. Weakest; always needs review.

CIKs: a CIK identifies one SEC registrant, not a family. The run checks every CIK's EDGAR name
against `expect_name` and stops if it does not match, so a wrong CIK can never silently pull in
another company's subsidiaries. Verify any CIK you add on https://www.sec.gov/edgar/search/.
"""
from dataclasses import dataclass, field

# NAICS / SIC prefixes for the industries this tracker cares about. Used (a) as an ECHO query
# filter for brand names that are also on thousands of independently owned gas stations, and
# (b) to drop retail stations that only carry the brand.
INDUSTRIAL_NAICS = ("211", "213", "2211", "324", "325", "326", "4247", "486", "493", "562")
RETAIL_NAICS = ("447", "457", "4451", "4471", "4571")
RETAIL_SIC = ("5411", "5541")


@dataclass(frozen=True)
class Company:
    key: str                       # short id used in the database and on the website
    name: str                      # display name
    ciks: tuple[int, ...] = ()     # SEC registrants (empty for private companies)
    expect_name: str = ""          # regex the EDGAR names must match (sanity check)
    annual_form: str = "10-K"      # "20-F" for foreign private issuers
    exhibit: str = "21"            # subsidiary exhibit number: "21" for 10-K, "8" for 20-F
    seed_tokens: tuple[str, ...] = ()
    ghgrp_parent: tuple[str, ...] = ()   # substrings of the GHGRP parent_company field
    # Brand names that also appear on thousands of independently owned gas stations. These extra
    # ECHO searches are restricted to industrial NAICS codes. (Retail-only facilities are dropped
    # from every company's links regardless.)
    brand_tokens: tuple[str, ...] = ()
    notes: str = ""
    tags: tuple[str, ...] = field(default=())


COMPANIES: dict[str, Company] = {c.key: c for c in [
    Company(
        key="dow", name="Dow", ciks=(1751788, 29915), expect_name=r"DOW|UNION CARBIDE",
        seed_tokens=("DOW CHEMICAL", "DOW INC", "UNION CARBIDE", "DOW SILICONES", "ROHM AND HAAS"),
        ghgrp_parent=("DOW CHEMICAL", "DOW INC", "UNION CARBIDE"),
        tags=("chemicals",)),
    Company(
        key="exxonmobil", name="ExxonMobil", ciks=(34088,), expect_name=r"EXXON",
        seed_tokens=("EXXONMOBIL", "EXXON MOBIL", "XTO ENERGY", "PIONEER NATURAL"),
        ghgrp_parent=("EXXON", "XTO ENERGY", "PIONEER NATURAL"),
        brand_tokens=("EXXON", "MOBIL"),
        notes="Very large footprint (XTO and Pioneer upstream wells). Run it on its own first.",
        tags=("oil", "chemicals")),
    Company(
        key="conocophillips", name="ConocoPhillips", ciks=(1163165,), expect_name=r"CONOCOPHILLIPS",
        seed_tokens=("CONOCOPHILLIPS", "BURLINGTON RESOURCES", "MARATHON OIL"),
        ghgrp_parent=("CONOCOPHILLIPS", "BURLINGTON RESOURCES", "MARATHON OIL"),
        brand_tokens=("CONOCO",),
        tags=("oil",)),
    Company(
        key="chevron", name="Chevron", ciks=(93410,), expect_name=r"CHEVRON",
        seed_tokens=("CHEVRON USA", "CHEVRON U S A", "CHEVRON PHILLIPS", "NOBLE ENERGY", "HESS CORP"),
        ghgrp_parent=("CHEVRON", "NOBLE ENERGY", "HESS CORP"),
        brand_tokens=("CHEVRON", "TEXACO"),
        notes="Chevron Phillips Chemical is a 50/50 joint venture with Phillips 66, so its plants "
              "link to both families.",
        tags=("oil", "chemicals")),
    Company(
        key="shell", name="Shell (US operations)", ciks=(1306965,), expect_name=r"SHELL",
        annual_form="20-F", exhibit="8",
        seed_tokens=("SHELL OIL", "SHELL CHEMICAL", "SHELL USA", "SHELL POLYMERS", "EQUILON"),
        ghgrp_parent=("SHELL",),
        brand_tokens=("SHELL",),
        notes="Shell plc files a 20-F; Exhibit 8 lists only principal subsidiaries, so GHGRP "
              "parent-company links carry most of the weight.",
        tags=("oil", "chemicals")),
    Company(
        key="marathon", name="Marathon Petroleum", ciks=(1510295,), expect_name=r"MARATHON PETROLEUM",
        seed_tokens=("MARATHON PETROLEUM", "MPLX", "TESORO", "ANDEAVOR"),
        ghgrp_parent=("MARATHON PETROLEUM", "MPLX"),
        brand_tokens=("MARATHON", "SPEEDWAY", "ARCO"),
        tags=("oil",)),
    Company(
        key="phillips66", name="Phillips 66", ciks=(1534701,), expect_name=r"PHILLIPS 66",
        seed_tokens=("PHILLIPS 66", "CHEVRON PHILLIPS"),
        ghgrp_parent=("PHILLIPS 66", "CHEVRON PHILLIPS"),
        brand_tokens=("PHILLIPS 66",),
        tags=("oil", "chemicals")),
    Company(
        key="valero", name="Valero", ciks=(1035002,), expect_name=r"VALERO",
        seed_tokens=("VALERO REFINING", "VALERO ENERGY", "VALERO MARKETING", "DIAMOND GREEN DIESEL"),
        ghgrp_parent=("VALERO",),
        brand_tokens=("VALERO",),
        tags=("oil",)),
    Company(
        key="lyondellbasell", name="LyondellBasell", ciks=(1489393,), expect_name=r"LYONDELL",
        seed_tokens=("LYONDELL", "EQUISTAR", "BASELL", "HOUSTON REFINING"),
        ghgrp_parent=("LYONDELLBASELL", "LYONDELL", "EQUISTAR"),
        tags=("chemicals",)),
    Company(
        key="formosa", name="Formosa Plastics (US)", ciks=(),
        seed_tokens=("FORMOSA PLASTICS", "FG LA", "NAN YA PLASTICS"),
        ghgrp_parent=("FORMOSA PLASTICS", "NAN YA"),
        notes="Private US subsidiary of a Taiwanese group: no SEC filings, so links come from "
              "GHGRP parent-company reports and name tokens only.",
        tags=("chemicals",)),
    Company(
        key="occidental", name="Occidental / OxyChem", ciks=(797468,), expect_name=r"OCCIDENTAL",
        seed_tokens=("OCCIDENTAL", "OXYCHEM", "OXY USA", "ANADARKO"),
        ghgrp_parent=("OCCIDENTAL", "OXY USA", "ANADARKO"),
        tags=("oil", "chemicals")),
]}


def get(keys: list[str] | None) -> list[Company]:
    """Companies for the given keys (all when None). Unknown keys raise with the valid list."""
    if not keys:
        return list(COMPANIES.values())
    bad = [k for k in keys if k not in COMPANIES]
    if bad:
        raise SystemExit(f"Unknown company {bad}. Choose from: {', '.join(COMPANIES)}")
    return [COMPANIES[k] for k in keys]
