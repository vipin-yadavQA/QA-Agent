# QA Agent

**An AI tester for web apps.** Give it a module's requirement documents and design screenshots, and it
writes the manual test cases. Approve the cases, and it runs them itself in a real browser, the way a
manual tester would, then hands you a discrepancy report with a screenshot of every step.

It is a plain Node.js web app with a browser UI. It works with Claude or with any OpenAI-compatible
provider, including free ones (Gemini, Groq, OpenRouter) and fully local models (Ollama, LM Studio).

---

## What it does

| | |
|---|---|
| **Generate test cases** | Upload requirement documents (PDF, Word) and design screenshots for a module. QA Agent can also look at the live app. It writes a structured suite: positive, negative, boundary, edge, validation, UI and permission cases, each with steps, test data, an expected result and its source (document, design, live app or an assumption it flags). |
| **Export to Excel** | Download the suite as a formatted workbook: a summary sheet plus one sheet per screen, with Actual Result and Pass / Fail / Blocked columns ready for manual execution. |
| **Run tests in a real browser** | An AI tester opens Chromium, signs in to the right panel and works through the approved cases step by step. You can watch it live in the **Live run** panel. |
| **Discrepancy reports** | Each run produces a report of what passed, what failed and why. Every step comes with a screenshot and its URL. Reports are shareable as PDF and as a single self-contained HTML file, with CSV and JSON for raw data. |
| **Email reports** | Enter addresses in "Email report to" and the report is emailed when the run finishes: a summary of results and discrepancies in the message, with the PDF, single-file HTML and discrepancy CSV attached (very large runs send the CSV and evidence screenshots instead). Any past run can be emailed from Run history. Set up the SMTP server with the **Email** button. |
| **Runs** | Every finished run in one list: tests run in this app and runs made with Claude Code (`.qa/skill-runs`), with report, PDF and email. Tests started while another one runs wait in line. |
| **Review** | The owner keeps or rejects each finding, corrects its severity and marks core failures. Saving builds the final report without the rejected findings. |
| **Bugs** | Findings of all runs, the same one listed once. Confirmed ones first, unreviewed ones marked. |
| **Cost** | What this app's AI calls cost per month, job and run (owner only). |
| **Saved tasks** | Every workflow that passes is remembered, with its data as editable fields. Rerun it later with new data in one click. |
| **Any web application** | Separate URLs and logins for the admin, buyer and supplier portals, plus **Others**: any other website, with an optional login and its own business rules. |
| **Team access** | Share it on the office network or deploy it to a server. Teammates sign in with a team password; settings and AI keys need the admin password. |

### Built-in safety

- **Host allow-list.** The tester may only open host names listed in `ALLOWED_HOSTS`. Anything else is refused.
- **Destructive-action guard.** Buttons named with the whole words *delete, remove, pay, purchase, send, cancel,
  logout, approve, reject, accept, decline, deactivate, archive, place order* or *confirm order* are blocked
  unless a feature or run explicitly allows them by exact name ("Cancelled", "Payments" or "Approved Orders" tabs
  are not affected). The name the tester asks for and the element it resolves to are both checked, Enter and
  Space count as presses, and browser pop-ups are dismissed, never accepted. The run stops as *blocked* rather
  than working around the guard.
- **Secrets stay local.** API keys and panel logins live in `.env` files that are git-ignored.

---

## Quick start

Requires **Node.js 20+**.

```bash
git clone https://github.com/vipin-yadavQA/QA-Agent.git
cd QA-Agent
npm install
npx playwright install chromium

cp .env.example .env               # shared settings
cp .env.panel.example .env.admin   # URL + login for a panel (repeat for .env.buyer, .env.supplier)

npm run ui                         # open http://localhost:4800
```

On Windows you can double-click **`QA Agent.cmd`** instead; it starts the server and opens the app window.

Then, in the app:

1. **Settings > AI provider**: pick a provider, paste the key, *Load models*, choose one, *Test connection*, *Save*.
2. **Settings > Applications and logins**: set each application's address and test login. Use **Others** for any other website.
3. **Test > Write test cases first**: upload the module's documents (PDF, Word, Excel .xlsx/.xlsm, CSV, TXT) and screenshots, review the cases, export to Excel or run them. An Excel or CSV test-case sheet uploaded with a task is run case by case.

---

## AI providers

| Provider | Cost | Notes |
|---|---|---|
| Anthropic Claude | paid | Best results for browser testing; reads PDFs natively. |
| Google Gemini | free tier | Good free choice; supports tools and images. |
| Groq | free tier | Very fast. Pick a model with tool use. |
| OpenRouter | free models | `:free` models cost nothing (rate-limited). |
| Ollama / LM Studio | free, local | Data never leaves your machine; needs a capable PC. |
| OpenAI, Mistral, DeepSeek, … | paid | Any OpenAI-compatible API. |

Browser runs need a model with **tool calling**; screenshots need **vision**. *Test connection* checks both.
Small free models handle test-case generation well but can get lost on long browser workflows.

---

## Cost control

With Claude, each job runs on the cheapest model that is good enough for it, and a stronger one checks the result:

| Role | Default model | Job |
|---|---|---|
| Supervisor | Fable 5.2 | Judges failed and blocked cases, asks for a retest when in doubt |
| Designer | Opus 5.6 | Writes test suites and plans |
| Standard tester | Sonnet 5.6 (`AI_MODEL`) | High-priority, UI, permission and long cases |
| Light tester | Haiku 5.5 | Short, lower-priority functional cases |
| Auditor | Sonnet 5.6 | Checks every pass of the light tester |
| Specialist | Opus 5.6 | Retests what the standard tester could not settle |

- A doubtful case is run once more by the next stronger tester, unless it changed real data. A finding is never dropped by a retest; it is marked "Not reproduced on retest".
- Shared text is cached, and after an action only the changed part of the page is sent to the model.
- `QA_MAX_COST_USD` stops a run at a spending limit. `npm run cost` shows what was spent, `npm run team` the current line-up.
- `generate --batch` writes the plans of all features at half price.

All settings are in `.env.example`. Prices are estimates from Anthropic's price list (`src/models.ts`).

### Memory of reviewed findings (optional)

`npm run memory:up` starts [Hindsight](https://github.com/hindsightai/hindsight) in Docker on this computer. After each review the
confirmed and rejected findings are stored there. The next review page then shows what you decided about the same finding
before, and the case writer gets past bugs to cover again. Testers never see it, it uses no AI model, and everything
works the same when it is not running.

---

## Command line

The same pipeline is also available without the UI:

```bash
npm run qa -- explore  -f features/example.yaml   # crawl the app, save page snapshots
npm run qa -- generate -f features/example.yaml   # LLM writes a test plan
npm run qa -- execute  -f features/example.yaml   # AI tester runs approved tests, writes a report
npm run qa -- codegen  -f features/example.yaml   # turn approved tests into a Playwright spec
npm run qa -- generate --batch                    # plans for all features, half price
npm run cost                                      # AI cost of this month by role, model and run
npm run test:unit                                 # tests of QA Agent itself (no AI cost)
npm test                                          # run generated Playwright specs
```

A feature file describes what to test:

```yaml
name: homepage
description: The public landing page.
startPath: /
panel: admin          # which .env.<panel> to use
maxPages: 3
focus:
  - Main heading and hero content are visible
  - Primary navigation links go to the right pages
```

See `features/purchase-orders.yaml.example` for every option (test data, multiple start paths, allowed actions).

---

## Deploy on a server

QA Agent ships with a `Dockerfile` and `docker-compose.yml`. On any Linux VM with Docker and 2 GB+ RAM:

```bash
mkdir data && cp deploy/server.env.example data/.env   # set passwords and UI_HOSTS
docker compose up -d --build
```

Full instructions, including HTTPS and using a local Ollama, are in **[DEPLOY.md](DEPLOY.md)**.

---

## Project layout

```
src/
  ui-server.ts    web server and API for the browser UI
  suites.ts       test-case generation from documents and designs
  suite-excel.ts  Excel export
  spreadsheet.ts  reads uploaded Excel / CSV / TSV files
  execute.ts      AI tester that drives the browser
  report.ts       discrepancy reports (HTML, PDF, CSV, JSON)
  mailer.ts       emails reports over SMTP
  tasks.ts        saved, rerunnable workflows
  ai.ts           provider-agnostic LLM layer (Anthropic + OpenAI-compatible)
  explore.ts      crawler and page snapshots
  generate.ts     test plans from exploration (CLI)
  codegen.ts      Playwright spec generation (CLI)
  config.ts       settings and panels
ui/               browser UI
features/         feature descriptions for the CLI
deploy/           server settings template
```

Run data (reports, suites, saved tasks) is written to `.qa/` and is not committed.

## Tech stack

TypeScript · Node.js · Playwright · Anthropic SDK / OpenAI-compatible APIs · ExcelJS · Docker
