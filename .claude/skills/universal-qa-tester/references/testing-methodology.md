# Testing methodology

This is how the QA Agent approaches manual testing, distilled from `src/suites.ts`, `src/execute.ts`,
`README.md` and the owner's notes. Apply it on every run.

## Purpose

The goal is **manual testing first**. An AI tester designs cases from the module's documents and designs,
a human approves them, the tester runs them in a real browser like a manual tester would, and it hands
over a **discrepancy report for a human to analyse**. Findings are surfaced for a decision. They are not
bugs auto-filed as facts. Report quality and evidence matter more than speed.

## Sources of truth

1. Requirement documents, Jira ticket text and acceptance criteria are the specification.
2. Design screenshots define labels, layout, required markers, states and messages.
3. The live app is used only for control names and as the thing under test, never as the spec.
4. Anything not stated is an **assumption**. Write it as `ASSUMPTION: ...` with source `assumption`, so
   a human decides whether the app or the guess is right.
5. Rules the user gives you for the module (for example "any status containing *Pending* counts as a
   pending order") override your own reading.

## Coverage, in order of importance

| Type | What it covers |
|---|---|
| positive | every main workflow and business rule works as documented |
| negative | invalid input, missing required fields, wrong formats, unauthorized or out-of-order actions |
| boundary | limits, min/max lengths and values, counts ("max 5"), zero, very large values |
| edge | unusual but valid situations: duplicates, special characters, slow loading, refresh mid-flow, back button |
| validation | the exact inline validation messages, error toasts and success notifications |
| ui | screens compared with the design screenshots: labels, required markers, layout, states, messages |
| permission | what this portal's user must and must not be able to do |
| exploratory | short charters ("explore X looking for Y") for areas the documents leave open |

## Principles

- **One test checks one thing.** Each case is independent and starts from the portal's home page after
  login.
- **Concrete and observable.** Steps name real screens and controls, one action per step. Expected
  results give exact text, values and states, never "works correctly".
- **Fewer precise cases beat many vague ones.** Write 15 to 60 cases depending on the module's size.
- **Surface gaps.** Every ambiguity, contradiction or missing rule goes into the gaps list.
- **Evidence for every finding.** Take a screenshot when you see a discrepancy and reference its label.
- **Lists are not always fully loaded.** Scroll a list to the bottom before counting, comparing or calling
  an item missing. A count in a heading is a claim to check against the items listed. (A past run reported
  "16 pending vs dashboard 10" as a major bug when the list simply had not been scrolled.)
- **Wording is not automatically a bug.** Different status names in different places can be by design.
  Check the module rules before flagging them.
- **Adapt like a human.** If the UI differs slightly from the steps (a renamed button, an extra
  confirmation dialog), adapt and record the difference as a discrepancy.
- **Never force a guarded action.** A refused action makes the case `blocked`, with the reason.

## What counts as a discrepancy

Any difference between expected and actual behaviour: missing or wrong validation, wrong values or
totals, broken navigation, error messages, HTTP 4xx/5xx responses, console errors, confusing or
misspelled text, and controls that are hidden or unusable.

## Status

- **pass**: every expected result was observed **by you, in this run** (an action you never saw the result
  of proves nothing). Only `minor` or `trivial` discrepancies, or `ux` notes, may be listed on a passing
  case. A `critical` or `major` bug against the case's own expected result makes it `fail`.
- **Assumption mismatch**: when the expected result starts with `ASSUMPTION:` and the app does something
  else, the status is `fail`, with a discrepancy of kind `assumption`, so a human decides which is right.
- **fail**: an expected result was not met.
- **blocked**: the case could not be executed because of missing data, an element not found after
  reasonable attempts, an environment error, or a guarded action. Say which.
- For a free-form task, `pass` means the task was completed and every verification it asked for succeeded.

## Test data

Use the values the user or the case gives. When a value is missing, use realistic data that is clearly
marked as QA data (names starting with "QA"), and list every value you typed or selected (field label to
value) in the result's `dataUsed`.
