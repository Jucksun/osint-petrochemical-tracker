# petrochemicals.jacksonsobservatory.com

Win95-style OSINT desktop for the Dow corporate-family tracker: interactive map, facility dossiers,
filters with link-confidence tiers, and an AI analyst (Cloudflare Workers AI) that can cite sources,
highlight the map, show aerial images, link records and create CSV files.

```
public/            static site + data (served by Cloudflare, no server)
  index.html app.js style.css render.js
  intents.js       instant navigation: simple "go there" requests answered in the browser, no AI call
  print.html print.js print.css report.js   per-facility PDF export (flyer or data breakdown)
  investigation.js printable AI investigation report (print.html?inv=...)
  data/*.json      exported from DuckDB by scripts/export_data.py
src/               the Worker (only /api/* runs it)
  worker.js        routes, validation, rate limit, same-origin check
  agent.js         tool-calling loop + system prompt, streaming, parallel tools
  investigate.js   agentic investigations: plan -> run tools -> follow-ups -> cited report
  tools.js         find_facilities, aggregate, facility_detail, search_documents, revenue_vs_fines,
                   representatives, comment_periods (data) and open_facility, set_filters,
                   open_panel, make_pdf, show_on_map, show_satellite, export_csv (navigation)
  llm.js           Workers AI (or any OpenAI-compatible API) client with streaming + model fallback
  search.js        BM25 keyword search      verify.js  answer checks
  civic.js         /api/civic: representatives + open comment periods per facility
eval/              AI evaluation: questions.json, run.mjs (runner), score.mjs (checks) -> public/data/eval.json
test/              npm test
```

## AI investigations

Type `investigate <facility or company>` in the terminal (for example `investigate Exxon's Baytown refinery`,
`investigate Dow`, or `investigate this` with a dossier open), or press **Investigate** in a dossier.
The analyst then works like a small research agent, and every step shows live in the terminal:

1. **Find the target.** The facility or corporate family is matched from the data, without AI.
2. **Plan.** The AI picks 4 to 7 lookups from the analyst's tools and says why for each one. If its plan is
   missing or unusable, a standard plan is used, and essential lookups (the facility record, revenue vs
   fines, elected officials) are always included.
3. **Run.** The lookups run in parallel. Each one has a 15 second limit, so a slow public API cannot stall the run.
4. **Follow up.** The AI reads the findings and may ask for up to 2 more lookups (marked "AI follow-up").
5. **Write.** The AI writes a report with fixed sections (summary, compliance record, link confidence,
   fines vs revenue, who is accountable, how to take action, open questions) using only the lookup
   results, with [n] citations. The usual automatic checks flag dollar amounts or IDs that are not in the records.

The finished report has a **fact box** built straight from the data (not by the AI), map highlights, an aerial
image and an **Investigation report (PDF)** link. That opens `print.html?inv=...` with the report, the
"How this report was made" log and full sources; pick **Save as PDF**. The report is kept in the browser
(the last 5), so nothing is stored on the server.

It stays free and degrades gracefully: it uses the same free models and model picker as the analyst (the
Thorough option counts one question against its daily limit). If every model fails, the report is built
from the findings without AI and says so. A finished report is cached for an hour per target, so running
the same demo again is instant and replays the steps. `/api/investigate` allows 4 investigations a
minute per visitor; add it to the Cloudflare rate-limiting rule as well (see below).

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
`http.host eq "petrochemicals.jacksonsobservatory.com" and http.request.uri.path in {"/api/chat" "/api/investigate"}`,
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

## How the AI analyst stays fast (and free)

1. **Instant navigation, no AI.** `public/intents.js` answers simple requests in the browser in a few
   milliseconds: `open <facility or ID>`, `reps for <facility>`, `comment periods for this`,
   `flyer for <facility>`, `data breakdown for this`, `aerial view of <facility>`, `show only Texas`,
   `filter by ExxonMobil`, `exact matches in LA`, `clear filters`, `revenue vs fines`, `methodology`,
   `export csv`. Real questions ("which", "how many", "compare"...) go to the AI. Type `help` on the site.
2. **Fast model first.** `CHAT_MODELS` starts with non-reasoning models (Llama 3.3 70B "fast"). Reasoning models (GLM-4.7-flash,
   Qwen3) write hidden "thinking" before every reply, which made each answer take 20-60s. They are now a
   fallback only, and a model that has not started answering within 12s is skipped (it used to wait 25s).
3. **Streaming.** The answer appears word by word as the model writes it, with a status line
   ("USING FIND_FACILITIES") while tools run.
4. **Fewer round trips.** The model is told to request every lookup in one reply (up to 4); they run in
   parallel. When it only asks to navigate (open a tab, filter, make a PDF), the page changes and no second
   model call is made.
5. **Caching.** A first question (no history, no filters or open facility) is answered from the edge cache
   for an hour after the first time, so the suggestion buttons come back instantly. Civic lookups
   (representatives, comment periods) are cached for 6 hours and shared with the dossier tabs.

The AI can drive the whole page with these tools: `open_facility` (Overview, Representatives or Take
action tab), `set_filters` (company, state, tiers, search), `open_panel` (Revenue vs fines, Methodology),
`make_pdf` (flyer or data breakdown), `show_on_map`, `show_satellite`, `export_csv`, plus the data tools
`representatives` and `comment_periods`. It also knows which facility and filters are on screen, so
"make a flyer for this" works.

### Sloppy tool calls

Free models do not always follow the `<tool>{...}</tool>` format. Llama 4 Scout, for example, wrote
`{"name:aggregate", "args:{group_by:facility", "limit":15}}` as plain text, so nothing ran. The agent now
also reads bare JSON, broken JSON that names a real tool, and `tool_name(key=value)` calls. If a reply
still has no usable call (or states facts without looking anything up), it asks the model once more in
the exact format, then hands the question to the next model in `CHAT_MODELS`.

## AI report card (evaluation)

`/eval.html` shows how well the analyst does on 16 fixed test questions: answer accuracy, how often it uses
the right tool, clean tool calls, fallback rate and speed, per model option. To refresh it: GitHub > Actions tab >
**Evaluate the AI** > Run workflow (add the two Cloudflare secrets in `eval/README.md` first; the site's bot protection blocks the no-key mode). Questions, checks and options are in `eval/README.md`.

## Model picker and daily limits

The terminal has a model menu next to SEND. By default:

| Option | Models | Limit |
|---|---|---|
| Fast (default) | `CHAT_MODELS` | none |
| Thorough | GLM 4.7 Flash (thinks first: slower, better on multi-step questions), then `CHAT_MODELS` | 15 questions a day per visitor, 500 a day for the whole site |

Over the limit, the question is still answered with Fast and a note says so; limits reset at midnight UTC.
Counts live in Cloudflare's cache, so they are soft limits (per data centre) that need no setup.
To change the options, set `MODEL_OPTIONS` in `wrangler.toml` (there is a commented example, including a
paid `ext:` model with a small limit). Each option: `id`, `label`, `note`, `models` (tried in order, then
`CHAT_MODELS` as fallback), `daily_limit` (per visitor), `site_daily_limit`, and for thinking models
`max_tokens` and `round_seconds`.

### Weekly token allowance

On top of that, each visitor (by IP) gets `WEEKLY_TOKEN_LIMIT` AI tokens a week, set in `wrangler.toml`
(default 10,000; `"0"` turns it off). It counts everything the model reads and writes (the system prompt,
tool results and the answer), which is what Workers AI bills, using the model's reported usage or about
4 characters a token. A typical question uses about 2,000 to 6,000 tokens and an investigation more, so
10,000 is roughly 2 to 4 questions a week. Cached answers are free. Each answer shows the tokens left this
week; once they are gone, the terminal says so and when it resets (Monday 00:00 UTC), and instant commands
still work. Like the daily limits, it is a soft limit kept in Cloudflare's cache. The evaluation's
"live site" mode goes through this limit too, so use direct mode for it.

## Change the AI model

Edit `CHAT_MODELS` in `wrangler.toml` (comma-separated; first that answers wins; the rest are fallbacks).
Browse models at https://developers.cloudflare.com/workers-ai/models/. The tool protocol is plain text,
so any chat model works, but stronger models follow it better. The active model shows in the terminal title bar.

**Upgrading to a paid model later** (any OpenAI-compatible chat API):

1. In `wrangler.toml`, set `LLM_API_BASE` to the provider's base URL (for example `https://api.openai.com/v1`).
2. Add the key as a secret: Cloudflare dashboard > Workers & Pages > petrochemicals > Settings >
   Variables and Secrets > Add > type *Secret*, name `LLM_API_KEY`. Or `npx wrangler secret put LLM_API_KEY`.
3. Put `ext:<model-name>` first in `CHAT_MODELS` and keep a free `@cf/...` model after it, so the site
   still answers if the paid API fails or runs out of credit.

## Local testing

`npm test` runs everything with a fake AI (no network). `npm run dev` runs the Worker against the real
Workers AI (needs `wrangler login`). Optional: `npm i --no-save jsdom` enables the in-browser page tests.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Deploy fails: hostname already has DNS records | Delete the existing `petrochemicals` DNS record in the zone, redeploy. |
| Deploy fails on the domain | `jacksonsobservatory.com` must be a zone on the same Cloudflare account. |
| Terminal says "AI service is unavailable" | Open `/api/chat` errors in Workers > Logs. The message lists which models failed. Try another model in `CHAT_MODELS`. |
| Answers show raw `<tool>` text or "unverified" warnings often | The model is not following the tool protocol. Put a stronger model first in `CHAT_MODELS` (for example `@cf/meta/llama-3.3-70b-instruct-fp8-fast`). |
| Answers are slow again | Check the model name in the terminal title bar. If it is a reasoning model (GLM, Qwen3, gpt-oss, QwQ), the fast model ahead of it failed: see Workers > Logs, or put another fast model first. |
| Map is blank but list works | Basemap tiles or the MapLibre CDN are blocked by the visitor's network or an extension. |
| Aerial image says "failed to load" | The Esri imagery service is rate-limited or down; it is a convenience, not required. |
