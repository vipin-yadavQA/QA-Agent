# "Others": test any web application - Implementation Plan

> Built task by task in the owner's session (superpowers:executing-plans), as the project's CLAUDE.md asks.

**Goal:** a fourth choice, "Others", that tests any website from documents or a flow, with optional login and its own rules.

**Architecture:** `others` joins the fixed `PANELS` list, so existing loops pick it up. Its settings live in `.env.others`
(one site at a time) and its rules in `.qa/others-rules.md`. The site address separates its cases, bugs and memory.

**Tech stack:** TypeScript, Playwright, plain HTML/JS, node:test. No new packages.

**Spec:** `docs/superpowers/specs/2026-12-30-any-web-application-design.md`

## Global constraints
- Admin, buyer and supplier behave as before. The supplier privacy rule stays in code.
- Stored data keeps the field name `panel`; on screen it is "Application".
- The safety guard's button list does not change.
- Rules: at most 10,000 characters.

## Review focus
1. Address changed, old username and hosts still in the form: refuse or reset them, never reuse them.
2. Wrong password on a pop-up login: reported as a failed login, not as success.
3. Public start page equal to the login path: not mistaken for an expired login.
4. Address with a path, query or hash (`/us/`, `/#/home`): opens exactly there.
5. Two sites with the same module and bug title: listed as two bugs.

### Task 1: Settings (`src/config.ts`, `src/business-rules.ts`, `src/ui-server.ts`; test `tests/unit/ui.test.ts`)
Produces: `config.startPath: string`; `loginNeeded(): boolean`; `siteOf(panel): string | undefined`;
`assertSameSite(panel, site?): void`; `describePanel()` gains `ready`; `readPanelSettings()` gains `startPath`, `rules`.
- [ ] Failing test: save Others without login (ready, start path kept); half a login refused; a new address drops the
      old login, hosts and rules; other panels' settings do not change.
- [ ] Implement, run, pass.

### Task 2: Runs (`src/explore.ts`, `src/execute.ts`, `src/suites.ts`, `src/tasks.ts`; test `tests/unit/run.test.ts`)
Consumes Task 1. `Suite` and `SavedTask` gain `site?: string`.
- [ ] Failing tests: Others runs without login from its start page; pop-up login works; a wrong password fails;
      cases of another site are refused; the rules reach every AI role for Others and no other panel.
- [ ] Implement, run, pass.

### Task 3: Keeping sites apart (`src/memory.ts`, `src/runs.ts`; test `tests/unit/ui.test.ts`)
Produces: `siteKey(panel, baseUrl?): string`. `RunSummary` and `Bug` gain `site: string`.
- [ ] Failing test: the same bug title on two sites is two bugs. Implement, run, pass.

### Task 4: Screens (`ui/index.html`, `ui/runs.js`)
- [ ] Others in the picker, filters and Settings; login tick box; rules box; "Application" wording.
- [ ] Look at Settings and Test on desktop and phone size.

### Task 5: Claude Code tester and docs (`browser.ts`, skill references, `README.md`, `.env.panel.example`)
- [ ] `start --panel others` works without a login; Pactap's rules are limited to Pactap's portals.
- [ ] Type check and all unit tests.
