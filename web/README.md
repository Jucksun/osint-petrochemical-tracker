# petrochemicals.jacksonsobservatory.com

Win95-style OSINT desktop for the Dow corporate-family tracker: interactive map, facility dossiers,
filters with link-confidence tiers, and an AI analyst (Cloudflare Workers AI) that can cite sources,
highlight the map, show aerial images, link records and create CSV files.

```
public/            static site + data (served by Cloudflare, no server)
  index.html app.js style.css render.js
  print.html print.js print.css report.js   per-facility PDF export (flyer or data breakdown)
  data/*.json      exported from DuckDB by scripts/export_data.py
src/               the Worker (only /api/* runs it)
  worker.js        routes, validation, rate limit, same-origin check
  agent.js         tool-calling loop + system prompt
  tools.js         find_facilities, aggregate, facility_detail, search_documents,
                   show_on_map, show_satellite, export_csv
  llm.js           Workers AI client with model fallback
  search.js        BM25 keyword search      verify.js  answer checks
  civic.js         /api/civic: representatives + open comment periods per facility
test/              npm test
```

## PDF export (flyer / data breakdown)

Every facility dossier has **PDF: Flyer / handout** and **Data breakdown** buttons. They open
`/print.html?id=<RegistryID>&style=flyer|data` (add `&auto=1` to open the print dialog at once); the
visitor picks **Save as PDF** in the print dialog. No PDF library or server work: `report.js` builds
the page and `print.css` lays it out for US Letter.

- **Flyer**: one page, plain language, big numbers, link-confidence caveat, aerial photo, a
  "Take action" box (elected officials and open comment periods) and short source addresses.
- **Data breakdown**: every field, corporate link provenance, family totals per tier (never summed),
  revenue-to-fines table, officials and all comment periods (closed ones greyed), full source URLs.

Optional data appears when present and its section hides when absent:

| File (in `public/data/`) | Shape | Also accepted |
|---|---|---|
| `representatives.json` | `{ "<RegistryID>": [{ name, chamber: senate\|house\|state_upper\|state_lower, party, state, district, phone, url, contact_url }] }` | `reps` on the facility; live `/api/civic?id=` |
| `comment_periods.json` | `{ "<RegistryID>": [{ title, agency, docket_id, opens, closes: YYYY-MM-DD, status, url, comment_url }] }` | `comment_periods` on the facility; live `/api/civic?id=` |
| `financials.json` | `{ "<company, e.g. Dow>": { revenue_usd, fiscal_year, source_url, source_title, window: { from_fy, to_fy, years, revenue_usd } } }` | `meta.financials` |

The company is `facility.company` when set, otherwise `meta.company`. Ratios use `window.revenue_usd`
(the multi-year total that matches the ~5-year span of ECHO penalties) when present, else the latest year.

## Deploy (no command line needed)

1. Put this repo on GitHub (the `web/` folder must be in it) and push.
2. Cloudflare dashboard > **Workers & Pages** > **Create** > **Import a repository** > pick the repo.
3. Set **Root directory** to `web`. Leave Build command empty. Deploy command: `npx wrangler deploy`.
   Non-production branch deploy command: `npx wrangler preview` (gives each PR its own preview link).
   If Cloudflare runs that from the repo root instead, the root `wrangler.toml` handles it; it exists
   only for previews and mirrors this folder's config (keep `CHAT_MODELS` in sync).
4. Deploy. `wrangler.toml` already declares the Workers AI binding and the custom domain
   `petrochemicals.jacksonsobservatory.com`, so there is nothing else to configure.
5. Open the site, then open `/api/health`. It should say `"ok":true` and `"facilities":292`.

Command-line alternative: `cd web && npm install && npx wrangler login && npx wrangler deploy`.
The repo also has `.github/workflows/deploy-web.yml` (optional): add repo secrets
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` and every push to `main` that touches `web/` deploys.

## Protect the AI endpoint (do this once, 2 minutes)

Workers AI bills per use, and `/api/chat` is public. The Worker already limits message size,
history, tool steps, cross-origin calls and does a soft per-instance rate limit. For a hard limit:
Cloudflare > the zone > **Security > WAF > Rate limiting rules** > new rule:
`http.host eq "petrochemicals.jacksonsobservatory.com" and http.request.uri.path eq "/api/chat"`,
20 requests per minute per IP, action Block. Check Workers AI usage in the dashboard after launch.

## Refresh the data

```
pip install duckdb zipcodes
python web/scripts/export_data.py --db notebooks/dow-edgar-echo-demo/out/dow.duckdb
git add web/public/data && git commit -m "Refresh data" && git push
```

The **Refresh companies** workflow (Actions tab > Run workflow) does all of this for the multi-company
tracker and commits the result. For the multi-company tracker by hand, pass `--db notebooks/dow-edgar-echo-demo/out/tracker.duckdb` instead
(see the demo README for `dow.multi`). The site then shows a company picker and the GHGRP tier; with
the old Dow-only file it looks exactly as before.

## Revenue vs fines

`data/financials.json` holds each parent company's revenue from SEC EDGAR XBRL company facts (latest
5 fiscal years, ultimate parent only), keyed by the facility `company` key (`dow`, `exxonmobil`, ...).
The "Revenue vs fines" menu item and the analyst's `revenue_vs_fines` tool compare it with ECHO
penalties (formal actions in the last 5 years), one row per link tier. To refresh it:

- GitHub: Actions tab > **Refresh revenue** > Run workflow (also runs monthly), or
- locally: `SEC_USER_AGENT="Project name contact@example.com" python -m ingestion.revenue`

Add a parent's SEC CIK to `PARENTS` in `ingestion/revenue.py` when a new company is tracked.

## Representatives and Take action tabs

Each facility dossier has three tabs. **Representatives** lists the facility's two US senators and its
House member (district from the US Census Geocoder, members from `unitedstates/congress-legislators`),
plus state senators and representatives when an Open States key is set. **Take action** lists federal
public comment periods that are still open and either mention the company or name the facility's
county (Federal Register, plus Regulations.gov when its key is set), with links to submit a comment.

Both tabs call `GET /api/civic?id=<RegistryID>`, which the Worker answers live and caches for 6 hours.
It works with no keys. Two optional keys add more:

| Secret | Adds | Get one |
|---|---|---|
| `OPENSTATES_API_KEY` | State legislators | https://open.pluralpolicy.com/accounts/profile/ |
| `REGULATIONS_GOV_API_KEY` | Regulations.gov dockets and direct "comment" links | https://api.data.gov/signup/ |

Add them as **secrets**, never in `wrangler.toml` or the repo: Cloudflare dashboard > Workers & Pages >
petrochemicals > Settings > **Variables and Secrets** > Add > type *Secret*. Or on the command line:
`npx wrangler secret put OPENSTATES_API_KEY`. For `npm run dev`, put them in `web/.dev.vars` (git-ignored).
`/api/health` shows `"keys":{"openstates":true,"regulations_gov":true}` once they are picked up.

The PDF/handout export can also read static copies:
`node web/scripts/export_civic.mjs` writes `public/data/representatives.json` and
`public/data/comment_periods.json` (same keys from the environment, all optional).

## Change the AI model

Edit `CHAT_MODELS` in `wrangler.toml` (comma-separated; first that answers wins; the rest are fallbacks).
Browse models at https://developers.cloudflare.com/workers-ai/models/. The tool protocol is plain text,
so any chat model works, but stronger models follow it better. The active model shows in the terminal title bar.

## Local testing

`npm test` runs everything with a fake AI (no network). `npm run dev` runs the Worker against the real
Workers AI (needs `wrangler login`). Optional: `npm i --no-save jsdom` enables the in-browser page tests.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Deploy fails: hostname already has DNS records | Delete the existing `petrochemicals` DNS record in the zone, redeploy. |
| Deploy fails on the domain | `jacksonsobservatory.com` must be a zone on the same Cloudflare account. |
| Terminal says "AI service is unavailable" | Open `/api/chat` errors in Workers > Logs. The message lists which models failed. Try another model in `CHAT_MODELS`. |
| Answers show raw `<tool>` text or "unverified" warnings often | The model is not following the tool protocol. Put a stronger model first in `CHAT_MODELS`. |
| Map is blank but list works | Basemap tiles or the MapLibre CDN are blocked by the visitor's network or an extension. |
| Aerial image says "failed to load" | The Esri imagery service is rate-limited or down; it is a convenience, not required. |
