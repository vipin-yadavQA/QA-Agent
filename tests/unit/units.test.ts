import assert from "node:assert/strict";
import { test } from "node:test";
import { costUsd, isAuto, markUnavailable, resetAvailability, roleModel, supportsFallback } from "../../src/models.js";
import { Meter } from "../../src/ledger.js";
import { diffLines, renderTree } from "../../src/page-diff.js";
import type { CaseRun } from "../../src/orchestrator.js";

for (const k of Object.keys(process.env)) if (/^(AI_|ANTHROPIC_|QA_)/.test(k)) delete process.env[k];
Object.assign(process.env, { AI_PROVIDER: "anthropic", AI_API_KEY: "test" });
// config.ts reads the project's .env on import; it never overrides what is already set, so pin these.
Object.assign(process.env, { AI_MODEL: "claude-sonnet-5-6", AI_BASE_URL: "http://127.0.0.1:9" });
const { changedRealData, mergeRetest, retestRole, routeCase } = await import("../../src/orchestrator.js");

const u = (input: number, output = 0, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });
const near = (a: number | undefined, b: number) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test("prices each request from the published list", () => {
  near(costUsd("claude-sonnet-5-6", u(1e6, 1e6, 1e6, 1e6)), 2 + 10 + 0.1 + 2.5);
  near(costUsd("claude-fable-5-2", u(0, 0, 1e6)), 0.2);
  near(costUsd("claude-opus-5-6", u(1e6), true), 2);
  assert.equal(costUsd("some-other-model", u(1)), undefined);
});

test("Haiku 5.5 costs five times more once the whole prompt passes 100K tokens", () => {
  near(costUsd("claude-haiku-5-5", u(50_000, 0, 50_000)), 0.005 + 0.0005);
  near(costUsd("claude-haiku-5-5", u(50_000, 0, 50_001)), 0.025 + 0.00250005);
});

test("roles get their own model; overrides, single mode and other providers are respected", () => {
  assert.equal(roleModel("supervisor", "anthropic", "x", {}).model, "claude-fable-5-2");
  assert.equal(roleModel("executor", "anthropic", "chosen", { AI_MODEL: "chosen" }).model, "chosen");
  assert.equal(roleModel("light", "anthropic", "chosen", { AI_MODEL: "chosen" }).model, "claude-haiku-5-5");
  assert.equal(roleModel("light", "anthropic", "x", { AI_ROUTING: "single" }).model, "x");
  assert.equal(roleModel("light", "openai", "qwen", {}).model, "qwen");
  assert.deepEqual(roleModel("light", "openai", "qwen", { AI_MODEL_LIGHT: "tiny", AI_EFFORT_LIGHT: "low" }), { model: "tiny", effort: "low" });
  assert.equal(supportsFallback("claude-haiku-5-5"), false);
});

test("a key alone is enough: every job gets its model, whatever an old setup left behind", () => {
  assert.equal(isAuto({ AI_PROVIDER: "anthropic", AI_MODEL: "auto", ANTHROPIC_MODEL: "claude-sonnet-5-5" }), true);
  assert.equal(isAuto({ AI_PROVIDER: "anthropic", ANTHROPIC_MODEL: "claude-sonnet-5-5" }), true);
  assert.equal(isAuto({ ANTHROPIC_MODEL: "claude-sonnet-5-5" }), false);
  assert.equal(isAuto({ AI_MODEL: "claude-opus-5-6" }), false);
  assert.equal(roleModel("executor", "anthropic", "x", { AI_MODEL: "auto" }).model, "claude-sonnet-5-6");
  assert.equal(markUnavailable("claude-fable-5-2"), "claude-opus-5-6");
  assert.equal(markUnavailable("claude-opus-5-6"), "claude-opus-5-5");
  assert.equal(roleModel("supervisor", "anthropic", "x", { AI_MODEL: "auto" }).model, "claude-opus-5-5");
  assert.equal(markUnavailable("someone-elses-model"), undefined);
  resetAvailability();
});

test("the spending cap trips on known prices and reports unknown ones", () => {
  const m = new Meter("r", 1);
  m.add("executor", "a", u(1), 0.6);
  assert.equal(m.exceeded, false);
  m.add("executor", "a", u(1), 0.6);
  assert.equal(m.exceeded, true);
  m.add("light", "b", u(1), undefined);
  assert.equal(m.unpriced, 1);
  assert.equal(new Meter("r", 0).exceeded, false);
});

const page = Array.from({ length: 200 }, (_, i) => (i % 10 === 0 ? `- list "L${i}":` : `  - listitem: row ${i}`));

test("a small change is shown as a few lines, placed under its parent", () => {
  const next = [...page];
  next[57] = "  - listitem: row 57 edited";
  const d = diffLines(page.join("\n"), next.join("\n"))!;
  assert.match(d, /inside: list "L50"/);
  assert.match(d, /-   - listitem: row 57\n\+   - listitem: row 57 edited/);
  assert.ok(d.length < 300);
});

test("a diff applied to the old page gives the new page", () => {
  // Random edits; every added/removed line must match a plain multiset comparison.
  for (let seed = 1; seed <= 200; seed++) {
    let x = seed;
    const rnd = (n: number) => (x = (x * 48271) % 2147483647) % n;
    const next = [...page];
    for (let k = 0; k < 6; k++) {
      const at = rnd(next.length);
      const kind = rnd(3);
      if (kind === 0) next.splice(at, 1);
      else if (kind === 1) next.splice(at, 0, `  - listitem: new ${rnd(1000)}`);
      else next[at] = `  - listitem: changed ${rnd(1000)}`;
    }
    const d = diffLines(page.join("\n"), next.join("\n"))!;
    const bag = [...page];
    for (const l of d.split("\n")) if (l.startsWith("- ")) bag.splice(bag.indexOf(l.slice(2)), 1);
    for (const l of d.split("\n")) if (l.startsWith("+ ")) bag.push(l.slice(2));
    assert.deepEqual(bag.sort(), [...next].sort());
  }
});

test("the full page is sent on a new URL, on request, after a big change and every few steps", () => {
  const max = { maxChars: 40_000 };
  const text = page.join("\n");
  const first = renderTree(undefined, "/a", text, max);
  assert.match(first.text, /row 199/);
  assert.match(renderTree(first.view, "/a", text, max).text, /unchanged/);
  assert.match(renderTree(first.view, "/b", text, max).text, /row 199/);
  assert.match(renderTree(first.view, "/a", text, { ...max, full: true }).text, /row 199/);
  assert.match(renderTree(first.view, "/a", text.replace(/row/g, "item"), max).text, /item 199/);
  let v = first.view;
  const kinds = Array.from({ length: 8 }, () => {
    const r = renderTree(v, "/a", text, max);
    v = r.view;
    return /unchanged/.test(r.text);
  });
  assert.deepEqual(kinds, [true, true, true, true, true, true, false, true]);
});

const caseRun = (over: Partial<CaseRun["result"]> = {}, role: CaseRun["role"] = "light"): CaseRun => ({
  role,
  lastPage: "",
  result: { title: "t", type: "positive", priority: "low", steps: ["a"], expected: "e", status: "pass", actual: "ok", discrepancies: [], log: [], signals: [], screenshots: [], durationMs: 1, timeline: [], ...over },
});
const bug = { title: "Wrong total", severity: "major" as const, kind: "bug" as const, step: "s", expected: "1", actual: "2", evidence: null };
const why = { by: "supervisor" as const, verdict: "retest" as const, reason: "unclear" };

test("only short, lower-priority functional cases go to the light tester", () => {
  assert.equal(routeCase({ type: "validation", priority: "low", steps: ["a"] }), "light");
  assert.equal(routeCase({ type: "validation", priority: "high", steps: ["a"] }), "executor");
  assert.equal(routeCase({ type: "ui", priority: "low", steps: ["a"] }), "executor");
  assert.equal(routeCase({ type: "positive", priority: "low", steps: Array(9).fill("a") }), "executor");
});

test("a case that approved something, or was refused by the guard, is never run again", () => {
  const click = (name: string, extra = {}) => [{ tool: "click", input: { target: { name } }, ok: true, ...extra }];
  assert.equal(retestRole(caseRun()), "executor");
  assert.equal(retestRole(caseRun({}, "specialist")), undefined);
  assert.equal(retestRole(caseRun({ log: click("Approve") }), ["Approve"]), undefined);
  assert.equal(retestRole(caseRun({ log: click("Conf") }), ["Confirm order"]), undefined);
  assert.equal(retestRole(caseRun({ status: "blocked", log: click("Delete", { ok: false, refused: true }) })), undefined);
  assert.equal(changedRealData(caseRun({ log: [{ tool: "press", input: { key: "Enter" }, ok: true }] }).result, ["Approve"]), true);
  assert.equal(changedRealData(caseRun({ log: click("Orders") }).result, ["Approve"]), false);
});

test("a retest never loses a finding", () => {
  const failed = caseRun({ status: "fail", discrepancies: [bug] });
  const gone = mergeRetest(failed, caseRun({}, "executor"), why);
  assert.equal(gone.status, "fail");
  assert.match(gone.discrepancies[0].title, /Not reproduced on retest.*Wrong total/);
  const stuck = mergeRetest(failed, caseRun({ status: "blocked", actual: "browser died" }, "executor"), why);
  assert.equal(stuck.status, "fail");
  assert.equal(stuck.discrepancies.length, 1);
  const unfinished = mergeRetest(caseRun({ status: "blocked", discrepancies: [bug] }), caseRun({}, "executor"), why);
  assert.equal(unfinished.discrepancies.length, 1);
  const both = mergeRetest(failed, caseRun({ status: "fail", discrepancies: [{ ...bug, title: "Other" }] }, "executor"), why);
  assert.match(both.actual, /first run also reported: Wrong total/);
});
