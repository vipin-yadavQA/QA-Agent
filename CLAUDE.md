# QA Agent

AI manual tester for the Pactap portals. App code: `src/`, `ui/`. Claude Code tester: `.claude/skills/universal-qa-tester`,
with its team in `.claude/agents/qa-*`.

## Testing a portal (cases, runs, reviews, reports)

- Use the `universal-qa-tester` skill only. Do not load superpowers or ponytail skills: this skill has its own plan,
  approval and checking steps, and a second workflow on top only costs tokens.
- The main chat supervises. Cases run in the `qa-*` agents, never in the main chat.
- Extra tools: see "Extra tools" in the skill.

## Changing this repo's code

- New feature or changed behaviour: `superpowers:brainstorming` first. Small fix, wording or settings: just do it.
- A bug whose cause is not clear: `superpowers:systematic-debugging`.
- Do the work in this session. Use subagent-driven development only when the user asks for it.
- Prefer the smallest change that works (ponytail, if installed). Never simplify away the safety guard, host checks,
  retest rules, spending cap, "a finding is never dropped", or tests.
- Check with `npm run typecheck` and `npm run test:unit` (about a minute, no AI cost).

## Always

- Exa and Firecrawl are for public web pages only. Never send them, or any other outside service, Pactap pages, links,
  order, buyer or supplier data.
- Read parts of files and short summaries, not whole logs, page dumps or `results.json`.
- Suggest a new session when the topic changes; a long chat is re-read on every call.
