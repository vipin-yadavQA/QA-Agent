import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fakeClaude, fakePortal, type Answer } from "./fake-claude.js";

/** The real runner and a real (hidden) browser, against a fake portal and a fake Claude API. */
let script: (body: any, n: number) => Answer = () => ({ text: "" });
const claude = await fakeClaude((b, n) => script(b, n));
const portal = await fakePortal();
const data = fs.mkdtempSync(path.join(os.tmpdir(), "qa-agent-test-"));
for (const panel of ["buyer", "supplier"]) fs.writeFileSync(path.join(data, `.env.${panel}`), `BASE_URL=${portal.url}\nALLOWED_HOSTS=127.0.0.1\nLOGIN_PATH=/login\nQA_USER=u\nQA_PASS=p\n`);
for (const k of Object.keys(process.env)) if (/^(AI_|ANTHROPIC_|QA_)/.test(k)) delete process.env[k];
Object.assign(process.env, { QA_DATA_DIR: data, SHOW_BROWSER: "false", AI_PROVIDER: "anthropic", AI_API_KEY: "test", AI_BASE_URL: claude.url });

const { executeSuite } = await import("../../src/execute.js");
const { generateSuite } = await import("../../src/suites.js");
const { readLedger } = await import("../../src/ledger.js");
type Suite = Parameters<typeof executeSuite>[0];

after(async () => {
  await claude.close();
  await portal.close();
  fs.rmSync(data, { recursive: true, force: true });
});
beforeEach(() => {
  claude.seen.length = 0;
  delete process.env.QA_MAX_COST_USD;
  delete process.env.QA_REVIEW;
});

const suite = (...cases: Partial<Suite["cases"][number]>[]): Suite => ({
  id: "s", panel: "buyer", module: "Home", about: "The home page lists orders.", createdAt: "", model: "", files: [], summary: "", gaps: [],
  cases: cases.map((c, i) => ({ id: `TC_00${i + 1}`, section: "s", title: `case ${i + 1}`, type: "positive", priority: "low", preconditions: "", steps: ["Click Save"], testData: "", expected: "Saved is shown", source: "document", ...c })),
});
const ids = (s: Suite) => s.cases.map((c) => c.id);
const isReview = (b: any) => Boolean(b.output_config?.format);
const lastResults = (b: any) => (b.messages.at(-1).content as any[]).filter((c) => c.type === "tool_result");
const record = (status: string, discrepancies: unknown[] = []): Answer => ({ tools: [{ name: "record_result", input: { status, actual: `it was ${status}`, discrepancies } }] });
const clickSave: Answer = { tools: [{ name: "click", input: { target: { by: "role", role: "button", name: "Save" } } }] };
/** Click Save, then record `status`. */
const tester = (b: any, status = "pass", found: unknown[] = []) => (lastResults(b).length ? record(status, found) : clickSave);
const verdicts = (b: any, verdict: string): Answer => ({
  text: JSON.stringify({ cases: [...JSON.stringify(b.messages).matchAll(/case ref=\\+"(case-\d+)/g)].map((m) => ({ ref: m[1], verdict, reason: "because" })) }),
});

test("routes by difficulty, shares the cache across cases, sends only page changes, and audits light passes", async () => {
  script = (b) => (isReview(b) ? verdicts(b, "supported") : tester(b));
  const s = suite({}, { priority: "high" }, {});
  const { results, report } = await executeSuite(s, ids(s));
  assert.deepEqual(results.map((r) => [r.status, r.tester]), [["pass", "light"], ["pass", "executor"], ["pass", "light"]]);
  assert.equal(results[0].review?.by, "auditor");
  assert.equal(results[1].review, undefined);

  const runs = claude.seen.filter((x) => !isReview(x.body));
  assert.deepEqual([...new Set(runs.map((x) => x.model))].sort(), ["claude-haiku-5-5", "claude-sonnet-5-6"]);
  for (const { body, model } of runs) {
    assert.equal(body.fallbacks, model.includes("haiku") ? undefined : "default");
    assert.equal((JSON.stringify(body).match(/cache_control/g) ?? []).length <= 4, true);
  }
  // Everything up to the last explicit marker is identical for two cases on the same model: a cache hit.
  const firsts = runs.filter((x) => x.model.includes("haiku") && x.body.messages.length === 1).map((x) => x.body);
  assert.equal(firsts.length, 2);
  const prefix = (b: any) => JSON.stringify([b.tools, b.system, b.messages[0].content.slice(0, -1)]);
  assert.equal(prefix(firsts[0]), prefix(firsts[1]));
  assert.ok(firsts[0].messages[0].content.at(-2).cache_control);
  assert.notDeepEqual(firsts[0].messages[0].content.at(-1), firsts[1].messages[0].content.at(-1));
  // After the click only the change is sent, not the 60 orders again.
  const after = JSON.stringify(lastResults(runs.find((x) => x.body.messages.length === 3)!.body));
  assert.match(after, /only these lines changed/);
  assert.match(after, /Saved/);
  assert.doesNotMatch(after, /Order 5\b/);

  const saved = JSON.parse(fs.readFileSync(path.join(path.dirname(report), "results.json"), "utf8"));
  assert.ok(saved.costUsd > 0);
  assert.equal(saved.usageByModel.length, 3);
  assert.ok(readLedger().length >= claude.seen.length);
});

test("every AI that writes, runs or reviews supplier cases is told that buyer details are never shown", async () => {
  const told = (x: { body: any }) => /only the Buyer ID/i.test(JSON.stringify(x.body.system));
  for (const panel of ["supplier", "buyer"] as const) {
    claude.seen.length = 0;
    script = (b) => (isReview(b) ? verdicts(b, "supported") : tester(b, JSON.stringify(b.messages).includes("must fail") ? "fail" : "pass"));
    const s = { ...suite({}, { title: "must fail" }), panel };
    await executeSuite(s, ids(s));
    // The tester, the auditor (passes) and the supervisor (failures).
    assert.equal(new Set(claude.seen.map((x) => JSON.stringify(x.body.system))).size, 3, panel);
    script = () => ({ status: 400, error: "enough seen" });
    await assert.rejects(generateSuite({ panel, module: "AI chatbot", about: "A chatbot.", uploads: [], exploreLive: false }, () => {}));
    assert.deepEqual([...new Set(claude.seen.map(told))], [panel === "supplier"], panel);
  }
});

const others = (lines: string) => fs.writeFileSync(path.join(data, ".env.others"), `BASE_URL=${portal.url}\nALLOWED_HOSTS=127.0.0.1\n${lines}\n`);

test("Others: a public site runs without a login, from its own start page, with its own rules", async () => {
  others("START_PATH=/open/");
  fs.mkdirSync(path.join(data, ".qa"), { recursive: true });
  fs.writeFileSync(path.join(data, ".qa", "others-rules.md"), "Totals are always shown in euro.");
  script = (b) => (isReview(b) ? verdicts(b, "supported") : tester(b));
  const s = { ...suite({}), panel: "others" as const, site: portal.url };
  const { results } = await executeSuite(s, ids(s));
  assert.equal(results[0].status, "pass", results[0].actual);
  assert.match(JSON.stringify(claude.seen[0].body.messages), /\/open\//);
  assert.doesNotMatch(JSON.stringify(claude.seen[0].body.messages), /already logged in/);
  assert.ok(claude.seen.every((x) => /always shown in euro/.test(JSON.stringify(x.body.system))));

  claude.seen.length = 0;
  const b = suite({});
  await executeSuite(b, ids(b));
  assert.ok(claude.seen.every((x) => !/always shown in euro/.test(JSON.stringify(x.body.system))));
  await assert.rejects(executeSuite({ ...s, site: "https://other.example.com" }, ids(s)), /other\.example\.com/);
});

test("Others: a Sign in button on the home page logs in, and a wrong password is reported", async () => {
  script = (b) => (isReview(b) ? verdicts(b, "supported") : tester(b));
  const s = { ...suite({}, {}), panel: "others" as const, site: portal.url };
  others("START_PATH=/pop/\nQA_USER=u\nQA_PASS=right");
  const seen: string[] = [];
  const { results } = await executeSuite(s, ids(s), { onEvent: (e: any) => seen.push(e.text ?? "") });
  assert.deepEqual(results.map((r) => r.status), ["pass", "pass"]);
  assert.ok(!seen.some((t) => /login expired/.test(t)));
  others("START_PATH=/pop/\nQA_USER=u\nQA_PASS=wrong");
  const failed = await executeSuite(s, ids(s));
  assert.equal(failed.results.length, 0);
  assert.match(JSON.parse(fs.readFileSync(path.join(path.dirname(failed.report), "results.json"), "utf8")).error, /Login failed/);
});

test("a failure the supervisor doubts is run again by a stronger tester, and the finding is kept", async () => {
  const bug = { title: "No message", severity: "major", kind: "bug", step: "Click Save", expected: "Saved", actual: "nothing", evidence: null };
  script = (b) => (isReview(b) ? verdicts(b, "retest") : b.model.includes("haiku") ? tester(b, "fail", [bug]) : tester(b));
  const s = suite({});
  const { results } = await executeSuite(s, ids(s));
  assert.equal(results[0].status, "fail");
  assert.equal(results[0].review?.by, "supervisor");
  assert.equal(results[0].review?.retestedBy, "executor");
  assert.match(results[0].discrepancies[0].title, /Not reproduced on retest/);
  assert.equal(claude.seen.find((x) => isReview(x.body))!.model, "claude-fable-5-2");
});

test("the spending cap stops the run and the report says so", async () => {
  process.env.QA_MAX_COST_USD = "0.00001";
  script = (b) => tester(b);
  const s = suite({}, {}, {});
  const { results, report } = await executeSuite(s, ids(s));
  assert.equal(results.length, 1);
  assert.match(JSON.parse(fs.readFileSync(path.join(path.dirname(report), "results.json"), "utf8")).error, /spending cap/);
});

test("a rejected API key stops the run at the first case", async () => {
  script = () => ({ status: 401, error: "invalid x-api-key" });
  const s = suite({}, {}, {});
  const { results } = await executeSuite(s, ids(s));
  assert.equal(results.length, 1);
  assert.equal(results[0].status, "blocked");
  assert.equal(claude.seen.length, 1);
});

test("a failing review leaves the test results intact", async () => {
  script = (b) => (isReview(b) ? { text: "not json" } : tester(b));
  const s = suite({});
  const { results } = await executeSuite(s, ids(s));
  assert.equal(results[0].status, "pass");
  assert.equal(results[0].review, undefined);
});
