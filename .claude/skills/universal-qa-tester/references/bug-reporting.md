# Results, discrepancy reports and bug write-ups

The QA Agent's report is the deliverable. It is meant to be **shared with teammates**, so it must come
as a self-contained PDF and a single-file HTML with screenshots embedded, not only local pages. This skill
builds the report with the project's own writer (`src/report.ts`) and adds three things on top:

- **every test step with its screenshot:** the step-by-step log `browser.ts` writes automatically
- a **Discrepancy details** section with one full card per discrepancy
- **Download** buttons for the HTML report (and the PDF in the local copy)

## Discrepancies: write them in full detail

Each discrepancy is a mini bug report a developer can act on without asking you anything. The base fields
come from the QA Agent schema (src/execute.ts). The detail fields are added by this skill and are
**required for every `bug`, `ux` and `data` discrepancy**.

| Field | Required | Content |
|---|---|---|
| `title` | yes | What is wrong, specific: "Pending Orders heading shows 10 but the list has 14 pending orders", not "Count wrong" |
| `severity` | yes | `critical`: blocks a core flow, data loss or corruption, security or permission leak, wrong money or totals. `major`: a feature or business rule doesn't work as specified, with no easy workaround. `minor`: works but wrong in a secondary way (message text, small UI mismatch, workaround exists). `trivial`: cosmetic (spelling, alignment, colour) |
| `kind` | yes | `bug`: the app is wrong against the documents. `assumption`: the expected result was `ASSUMPTION:` and the app differs, so a human decides. `ux`: confusing but not against the spec. `data`: wrong or suspicious data |
| `step` | yes | The step where it was observed |
| `expected` | yes | Exact expected text, values or state, **with the source**: document and section, Jira AC number, or design screen |
| `actual` | yes | Exactly what happened: quoted text on screen, values, counts, which items, error messages |
| `evidence` | yes | The label of the screenshot that shows it (`browser.ts screenshot --label ...`) |
| `details` | yes | 1–3 sentences: what goes wrong and under which conditions, with anything you ruled out (e.g. "list was scrolled to the end; count re-checked after refresh") |
| `stepsToReproduce` | recommended | Numbered steps from login to the problem, with the exact data. If you leave it out, it is built from the logged actions up to the evidence screenshot |
| `impact` | yes | Who is affected and how (e.g. "Buyers see fewer pending orders than they have; approvals may be missed") |
| `reproducibility` | yes | "Always (3/3)", "Intermittent (1/3)" or "Seen once". Retry when it's cheap to |
| `suggestion` | optional | Likely cause or fix, when it's evident. Keep it short |
| `url` | optional | The page, if not the page of the evidence screenshot |
| `extraEvidence` | optional | More screenshot labels (before/after, the other screen being compared) |

Before you record a discrepancy, check that: the list was scrolled before counting; the expectation is
documented and not just your preference; and wording differences aren't covered by a module rule. In
particular, follow [pactap-business-rules.md](pactap-business-rules.md): any "...Pending" status is a pending
order, a different pending label is not a discrepancy, and "Mass Approval Pending" may be waiting on the
supplier, so don't assume the buyer must approve it.

## results.json: `<runDir>/results.json`

Testers write one file per case, `<runDir>/results/NN.json`, holding one entry of the `results` list below.
The supervisor writes the run details (every field except `results`, plus `"planned": <number of cases>`) once to
`<runDir>/run.json`, and `scripts/merge-results.ts <runDir>` builds `results.json` from both. **Steps, step screenshots, evidence screenshots and console/network
errors are taken from the browser log automatically**, so you only write what you judged.

```json
{
  "feature": "Add Product: 12 test case(s)",
  "module": "Add Product",
  "panel": "buyer",
  "description": "What the module is, plus the user's rules",
  "baseUrl": "https://stage.buyer.pactap.com",
  "model": "Claude Code (subscription)",
  "inputs": { "about": "...", "testData": "...", "allowedActions": ["Approve"] },
  "documents": [{ "name": "PRD.pdf", "file": "documents/PRD.pdf" }],
  "results": [
    {
      "case": 4,
      "title": "TC_004: Save with empty Name shows required message",
      "type": "validation",
      "priority": "high",
      "steps": ["Open Add Product", "Leave Name empty", "Click Save"],
      "expected": "\"Name is required\" under the Name field",
      "status": "fail",
      "actual": "No message appeared. The form stayed open, Save did nothing, and the API answered HTTP 422.",
      "dataUsed": [{ "field": "Price", "value": "100" }],
      "discrepancies": [
        {
          "title": "No required-field message when Name is empty",
          "severity": "major",
          "kind": "bug",
          "step": "Click Save",
          "expected": "\"Name is required\" shown under the Name field (PRD.pdf section 3.2)",
          "actual": "No message anywhere on the page; the Save button does nothing; POST /api/products returned HTTP 422",
          "evidence": "name-required-missing",
          "details": "Saving with an empty Name silently fails. Other required fields (Price) do show their message, so validation display works elsewhere.",
          "stepsToReproduce": ["Log in to the buyer portal", "Products > Add Product", "Enter Price 100, leave Name empty", "Click Save"],
          "impact": "Users cannot tell why the product is not saved and may abandon the form.",
          "reproducibility": "Always (3/3)",
          "suggestion": "The 422 response carries the field error but it is not rendered under Name."
        }
      ]
    }
  ]
}
```

- `case` is the N used with `browser.ts case --n N`. It links the result to its step log
  (`timeline/NN.jsonl`), step screenshots (`live/`) and evidence (`screenshots/NN/`).
- `model` should say it was Claude Code. Leave out `usage`, because no API tokens were billed.
- Optional run-level `events` (`[{ "at": ISO time, "text": "..." }]`) appear as a run log.
- Don't write `timeline`, `screenshots` or `signals` yourself unless you didn't use `browser.ts`. If
  you do, they replace the automatic ones. Paths are relative to the run folder.

## Generate the report

```
npx tsx .claude/skills/universal-qa-tester/scripts/write-report.ts <runDir>
```

Fix any `WARNING` it prints, such as a missing step log or an evidence label without a screenshot, and
run it again. It writes:

| File | What it is |
|---|---|
| **`report-share.html`** | One self-contained file with every screenshot embedded and a **⬇ Download HTML report** button that saves a copy (it works offline and from email or a shared drive). Click any screenshot to enlarge it. **Give this to the user first.** |
| **`report.pdf`** | A4 PDF of the same report, with all steps, screenshots and discrepancy cards |
| `report.html` | Local copy that links to the image files, with **⬇ Download HTML report** and **⬇ Download PDF** buttons |
| `discrepancies.csv` | Severity, Kind, Title, Test case, Step, Expected, Actual, Evidence |
| `results.json`, `activity.log` | Raw data and the plain-text run log |

Report layout: overall verdict and counts → discrepancy table → **Discrepancy details** (one card each:
test case, type, portal and page, step, description, steps to reproduce, test data, expected, actual,
impact, reproducibility, suggestion, console/network errors, large evidence screenshot) → each test
case with its **step-by-step log** (time, reasoning, action, outcome, page, screenshot of every step) and
its evidence screenshots.

Suggested file names when sharing are printed in the team's format:
`QA Report - <Module> - <portal> - <YYYY-MM-DD HHMM>.pdf` / `.html`.

To make a run appear in the QA Agent UI's Run history (where it can be emailed with the app's Email
feature), the user can copy the run folder into `.qa/reports/`. Only do this if they ask, because it
adds to the app's data.

## Chat summary after a run

1. Counts: N cases, pass / fail / blocked, and the number of steps logged.
2. Discrepancies, most severe first: `D-01 [severity/kind] title (TC id)`, one line each.
3. Blocked cases and why, including any guarded actions that were refused.
4. The full path to `report-share.html` (open it in a browser and use the Download button) and to
   `report.pdf`, labelled as a **draft** until the review is done.
5. "Findings are from an AI tester; confirm each before filing."
6. Then the review gate below. It is not optional.

## Review gate before the final report (every run)

Many findings an AI tester reports are correct under Pactap business rules, so the QA engineer
cross-verifies each one before the report is final (SKILL.md step 6a):

1. `npx tsx .claude/skills/universal-qa-tester/scripts/review-bugs.ts <runDir>` writes `review.html`:
   a tick box per finding (keep as a real bug), severity drop-down, reviewer note, evidence screenshot;
   plus a switch to show or hide blocked cases, a keep box per blocked case and its editable reason.
2. The user unticks what is not a bug and clicks **Save decisions** (`review-decisions-<run>.json` in
   Downloads). Wait for them.
3. `npx tsx .claude/skills/universal-qa-tester/scripts/apply-review.ts <runDir>` writes the final report:
   rejected findings removed; a case whose findings were all rejected gets status `not-a-bug` ("Not a bug
   (reviewed)", its own count, neither pass nor fail); `review-summary.md` lists what was kept, rejected
   and changed. The unreviewed findings stay in `results-all.json` for a later re-review.
   Anything excluded is removed entirely from the report (no mention, count or note); hidden blocked
   cases leave it too. Kept blocked cases appear in a "Blocked test cases" table with their reason.
4. The report's **Overall result**: pass percentage against the 90% benchmark, and FAILED if the user ticked
   any failed case as core functionality on the review page (the report names those cases).

Bug write-ups and Jira tickets are drafted only for findings the user kept.

## Bug write-up (one per real `bug`, for Jira or the team)

```
Title: [<Portal>] <Module> - <what is wrong>
Severity: <critical|major|minor|trivial>   Suggested priority: <High|Medium|Low>
Environment: <BASE_URL> (staging), <portal> user, Chrome, <date>
Test case: <TC id + title>   Source: <document/section or Jira AC>

Description: <details>

Steps to reproduce:
1. Log in to the <portal> portal
2. ...

Expected result: <with the document or AC reference>
Actual result: <exact text, values>
Impact: <impact>
Reproducibility: <reproducibility>
Evidence: <screenshot file name(s) from <runDir>/screenshots/NN/; attach them>
Console/network: <errors, if any>
Notes / suggested fix: <suggestion>
```

Don't write bugs for `assumption` items. List them as questions for the product owner. Only file bugs in
Jira when the user asks (see jira-testing.md).
