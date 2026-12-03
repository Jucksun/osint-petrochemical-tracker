# Dow: SEC EDGAR + EPA ECHO aggregation demo

Collects SEC EDGAR filer data and the Exhibit 21 subsidiary list for the Dow family, searches
EPA ECHO for facilities, and merges them into one DuckDB database with provenance on every link.

## How the CIK mapping really works

A **CIK identifies one SEC registrant**, not a corporate family. Subsidiaries do **not** inherit
their parent's CIK.

- **Dow Inc. (CIK 1751788)** and **The Dow Chemical Company (TDCC)** each have their own CIK and
  file one *combined* 10-K as co-registrants (the same accession number appears under both).
  TDCC is wholly owned by Dow Inc. but is itself an SEC registrant.
- **Most subsidiaries have no CIK at all.** They appear only as names in Exhibit 21 of the 10-K.
- Therefore facility-to-family linking is a **name match against Exhibit 21**, not a CIK lookup.
  This demo labels each link by strength instead of pretending it is exact.

| Tier | Meaning | Needs review |
|---|---|---|
| `ex21_exact` | Normalized facility name equals an Exhibit 21 entity | No |
| `ex21_prefix` | Facility name starts with an Exhibit 21 entity name | Yes |
| `token_only` | Contains a seed token (e.g. "DOW CHEMICAL") but matches no Exhibit 21 entity | Yes |

Reports show penalties **per tier**, never one blended total.

## Run

```bash
pip install -r requirements.txt
export SEC_USER_AGENT="Your Name you@example.com"
python -m dow.run          # collect + merge, writes out/dow.duckdb and CSVs
streamlit run app.py       # explore
pytest                     # logic tests (synthetic fixtures, no network)
```

## More companies: `dow.multi`

**Easiest way: no command line.** On GitHub open the **Actions** tab > **Refresh companies** >
**Run workflow**, pick a company (or `all`) and click the green button. It collects the data, rebuilds
the website files, commits them, and the site redeploys. Run ExxonMobil and Chevron on their own
the first time; they are the biggest. The run's summary page shows facilities per company.

To run it yourself instead:

`dow/companies.py` lists the families the tracker follows: Dow, ExxonMobil, ConocoPhillips,
Chevron, Shell (US), Marathon Petroleum, Phillips 66, Valero, LyondellBasell, Formosa Plastics (US)
and Occidental/OxyChem. Add one by appending a `Company(...)` entry; look its CIK up on EDGAR.

```bash
export SEC_USER_AGENT="Your Name you@example.com"
python -m dow.multi --list
python -m dow.multi --import-legacy out/dow.duckdb   # reuse the Dow run you already have
python -m dow.multi --company exxonmobil             # start big families one at a time
python -m dow.multi --all                            # the rest; skips anything refreshed < 7 days ago
cd ../.. && python -m ingestion.build_db --db notebooks/dow-edgar-echo-demo/out/tracker.duckdb
python web/scripts/export_data.py --db notebooks/dow-edgar-echo-demo/out/tracker.duckdb
```

Everything lands in `out/tracker.duckdb` with a `company` column (the old `dow.duckdb` is untouched).

**A fourth, independent link: EPA GHGRP.** Large emitters report their own parent company (with an
ownership share) to the Greenhouse Gas Reporting Program, keyed by the same FRS Registry ID that ECHO
uses. That becomes tier `ghgrp_parent` (strong, no review needed). It is the only link for private
or foreign-owned families (Formosa, Shell's US arm), and it lets joint ventures such as Chevron
Phillips Chemical link to both owners. When several sources agree, `evidence` lists all of them.

**Keeping ExxonMobil-sized data manageable**

- Each company is replaced on its own, so a failed or repeated run never touches the others.
- ECHO answers are cached in `out/cache/echo/` for 30 days (`--cache-days`), so a crashed run
  resumes from where it stopped.
- The subsidiary exhibit is downloaded again only when EDGAR shows a newer annual report.
- Brand names that are also on gas stations (Exxon, Shell, Valero, ...) are searched only within
  industrial NAICS codes, and retail-only facilities (NAICS 447/457, SIC 5541) are dropped:
  a branded station is almost never owned by the oil major.
- Only linked facilities are stored, and `company_summary` keeps facilities, penalties, formal
  actions and inspections per company and tier, so dashboards never scan raw search results.

## AI company matching (is this facility really theirs?)

The name rules above are fast but noisy: "HESS WINDOWS AND DOORS" matches the Hess keyword and
"SABINE RIVER AUTHORITY" starts with a Valero subsidiary's name. `dow/ai_match.py` gives every
company link a 0-100% score and a one-line reason, in two stages:

1. **Embeddings** (open model `BAAI/bge-small-en-v1.5`, runs free on the GitHub runner): does the
   facility read like a refinery, well or plant, or like a gas station, home or unrelated shop? Is
   its name close to the company's own subsidiary names? Combined with the link evidence (tier,
   GHGRP ownership share and year, industry codes) into a first score.
2. **LLM judge** (Cloudflare Workers AI, free daily allowance): an open model reads 20 facilities at
   a time with the company's background and answers yes / no / unsure, with a short reason for every
   no and unsure (answers are kept compact because output tokens cost the most; the whole job is
   about 3,000 neurons, under a third of the free daily allowance). Final score = 30% first score +
   70% judge.

Run it: GitHub > Actions > **AI company matching** > Run workflow (it also runs nightly and after every
"Refresh companies"). The LLM judge needs two repo secrets, `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`; setup steps are at the top of `.github/workflows/ai-match.yml`. Without
them the run still works with embeddings only. Answers are cached by a hash of what the judge saw,
so only new or changed links are re-judged.

**Accuracy.** `eval/entity_labels.csv` holds 210 labeled links (yes / no / unsure, with a
note for every no). `python -m dow.ai_eval` reports precision, recall and F1 for the name rules
and for the AI check, prints them in the Action summary and writes
`web/public/data/entity_eval.json` for the website. Before the AI (195 decided links):

| Method | Precision | Recall | F1 |
|---|---:|---:|---:|
| Accept every link | 83% | 100% | 91% |
| Hide keyword-only links (site default) | 88% | 50% | 64% |

The AI rows appear after the first Action run. Recall counts only links the name rules found.
The sample over-represents keyword-only links on purpose (that is where the noise is), so these
are not site-wide rates.

The website shows the score and reason in each facility dossier, adds a "Hide links the AI
rejects" filter and an AI column in the CSV export, and the analyst sees the score too.

## Status

- Merge and parsing logic is unit-tested with a fictional parent. **The live EDGAR and ECHO calls
  have not been run yet.** On first run, check that the Exhibit 21 file is found (the script prints
  the file list if not) and that the TDCC CIK in `dow/config.py` resolves to the expected name.
- ECHO returns what it holds under a facility's registered name. Facilities operated through
  joint ventures or renamed entities will be missed or land in `token_only`.
- Next: TRI parent-company fields as a second, independent link; GLEIF parent relationships;
  a review UI to accept or reject `ex21_prefix` and `token_only` links.

## Caveats

ECHO violations and penalties are agency-reported and may be alleged, pending, appealed or
settled without admission. Exhibit 21 is a point-in-time list, so every link carries its filing date.
