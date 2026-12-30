# Test any web application, not only the three Pactap portals

Status: approved 2026-12-30 with one change by the owner: no named applications, one extra choice called "Others".

## Intent
The QA Agent is tied to Admin, Buyer and Supplier. Its owner wants to give it any application or module plus
a document or flow, and get test cases, a run and a report. It has one user: the owner.

## Goals
1. A fourth choice, "Others", beside Admin, Buyer and Supplier: any address, optional login, optional rules.
2. Login is optional, so public sites can be tested.
3. "Others" has its own business rules in plain words. The AI that writes, runs and reviews its cases gets them.
4. Everything after that works as today: documents or a flow, cases, runs, retests, review, report, bugs, cost.
5. The Claude Code tester can use "others" with the same address and rules.

## Not in this step
- Mobile apps, desktop programs and APIs. Each is a later project in this same repo.
- Accounts for other people or companies.
- Changing which buttons the safety guard blocks: the owner chose to leave it (2026-12-30). It does not block
  "Submit" or "Checkout"; the Others settings say so.

## Must not happen
- Pactap testing gets worse: same logins, old runs, bugs, saved cases, and the fixed buyer privacy rule.
- One site's login, rules, saved cases or remembered bugs are used on another site, or the agent leaves the allowed hosts.
- OTP or captcha is bypassed.

## Approaches
| | Trade-off | |
|---|---|---|
| A. Existing project; one fixed extra choice, `.env.others`, holding one site at a time | Smallest change; Pactap files keep working. Switching sites means entering the address again | **Chosen by the owner** |
| B. Existing project; a named list of applications | Remembers every site, but the owner does not want named applications | |
| C. New project | Clean start, but rebuilds what works and splits every later fix | Owner chose the existing project |

One site at a time in "Others" is the builder's call: it follows from having no names.

## Design
**Others.** `PANELS` in `src/config.ts` gets a fourth entry, `others`, with its settings in `.env.others`. The rest of
the app already loops over that list. On screen "Panel" becomes "Application"; stored data keeps `panel`.

**Settings.** The Others tab also has a "This site needs a login" tick box, a Rules box and a start page (kept from
the pasted address). Saving a different site address clears the old login and rules unless new ones are entered.

**Sites do not mix.** Cases and saved tests for Others remember their site. Running them while Others points at
another site is refused, with a message naming both. Bugs and remembered findings are kept apart by site.

**Login.**
- Without a login, the run opens the start page directly. The "login expired" check is skipped, because it
  would mistake a public start page for a login page.
- With a login, it works as today. New: if the login page shows no form, press "Sign in" or "Log in" once and
  use the form that opens. Success then means the form is gone, not only that the address changed.
- If only a username or only a password is filled in, saving is refused.

**Rules.** Saved in `.qa/others-rules.md`, up to 10,000 characters, and added by `businessRules()` for Others only. The
fixed supplier rule stays in code and cannot be edited or switched off in the app.

**Claude Code tester.** `--panel others` reads the same address and rules file. Pactap's rules apply only to
Pactap's portals.

## Checks
- New automated tests: Others without a login runs start to finish; a sign-in button on the home page logs in;
  its rules reach every AI role and never a Pactap portal's; changing the site clears login and rules; cases of
  another site are refused.
- All current tests still pass.
- One look at the real Settings and Test screens, on desktop and phone size.
- One small run on Pactap Direct, only when the owner says so: it is a live site and costs AI credit.

## Left to the builder
Exact wording, layout inside the existing Settings window, and helper names.
