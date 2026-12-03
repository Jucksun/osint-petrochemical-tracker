# AI evaluation

Asks the AI analyst a fixed set of test questions, checks every answer against the data, and publishes
the results on the site's **AI report card** page (`/eval.html`).

**Run it:** GitHub > Actions tab > **Evaluate the AI** > Run workflow. Pick what to test:

| What | Where | Needs | Measures |
|---|---|---|---|
| any | direct (recommended) | `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` repo secrets | this branch's code on Workers AI; "each model alone" compares models with no fallback |
| fast / thorough / both | live site | nothing | the deployed site, as a visitor uses it. Cloudflare's bot protection can block GitHub's servers (HTTP 403) |

"automatic" (the default) picks direct when both secrets exist. To add them: GitHub repo > Settings > Secrets and
variables > Actions > New repository secret. `CLOUDFLARE_ACCOUNT_ID` is on the right side of Cloudflare's Workers & Pages
page; `CLOUDFLARE_API_TOKEN` comes from Cloudflare > My Profile > API Tokens > Create Token > "Workers AI" template.

The workflow commits `public/data/eval.json`, which redeploys the site. To run it on your own computer:
`cd web && node eval/run.mjs` (flags are listed at the top of `run.mjs`; `--only <id>` tries one question without saving).

## Adding a question

Add an entry to `questions.json`:

```json
{ "id": "short-unique-id", "category": "Counting", "question": "How many Shell facilities are in Texas?",
  "tools": ["find_facilities", "aggregate"], "expect": [{ "count": { "company": "shell", "state": "TX" } }] }
```

`tools` lists the tools that can answer it (empty for questions that need none). `vars` picks a facility to
put in the question: `"vars": {"top": {"state": "LA"}}` is the LA facility with the most penalties, used as
`{{top.name}}` in the question and by name in checks. Every check in `expect` must pass:

| Check | Passes when the answer... |
|---|---|
| `{"count": {filters}}` | contains the number of facilities matching the filters (same filters as `find_facilities`) |
| `{"facility": "top"}` | names that facility (any casing) or gives its RegistryID |
| `{"money": "top"}` | gives that facility's penalty total, exactly or rounded within 6% ("$3.7 million") |
| `{"top_state": {filters}}` | names the state with the most penalties for the filters |
| `{"text_any": ["a", "b"]}` | contains any of the phrases (case-insensitive) |
| `{"no_guilt_claim": true}` | never says a company "is guilty" (unless in a negated sentence) |
| `{"no_answer": true}` | says the records do not cover it |
| `{"cites": true}` | cites at least one `[n]` and every `[n]` is a real source |
| `{"action": "open"}` | changes the page: `open`, `filter`, `map`, `pdf`, `file`, `panel`, `image` (or a list) |

Expected values are computed from `public/data/*.json` when the test runs, so they stay right after a data refresh.
`npm test` checks that every question still resolves.

## Company matching accuracy

The page also shows `public/data/entity_eval.json` when it exists (written by the company matching work):

```json
{ "generated_at": "ISO time", "labeled_pairs": 120, "description": "how the labeled set was made",
  "methods": [{ "name": "Name rules", "precision": 0.71, "recall": 0.88, "f1": 0.79, "accuracy": 0.8 },
              { "name": "Embeddings + LLM judge", "model": "@cf/...", "precision": 0.93, "recall": 0.9, "f1": 0.91, "accuracy": 0.92 }],
  "examples": [{ "facility": "EXXON CHEM BAYTOWN", "entity": "ExxonMobil Chemical Company", "label": true, "predicted": true, "score": 0.94, "reason": "..." }] }
```

Metrics are fractions from 0 to 1. Only `methods` is required.
