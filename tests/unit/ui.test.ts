import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

/** The app's server, with runs of both testers in a separate data folder and an AI that never answers, except to reject a bad key. */
const data = fs.mkdtempSync(path.join(os.tmpdir(), "qa-ui-test-"));
const ai = http.createServer((req, res) => {
  if (req.headers["x-api-key"] !== "bad-key" && req.headers.authorization !== "Bearer bad-key") return;
  res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
});
const PORT = 4987;
const base = `http://127.0.0.1:${PORT}`;
let server: ReturnType<typeof spawn>;
const cookies: Record<string, string> = {};

const bug = (title: string, severity = "major") => ({ title, severity, kind: "bug", step: "1", expected: "a", actual: "b", evidence: null });
const at = "2026-01-02T03:04:05.000Z";
const step = (text: string) => [{ at, kind: "action", text, ok: true }];
function put(source: "reports" | "skill-runs", id: string, results: object[], extra: object = {}) {
  const dir = path.join(data, ".qa", source, id);
  fs.mkdirSync(dir, { recursive: true });
  const report = { feature: id, module: "Cart", panel: "buyer", description: "", baseUrl: "", model: "m", startedAt: at, finishedAt: at, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, results, ...extra };
  fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify(report));
  fs.writeFileSync(path.join(dir, "report.html"), "<p>report</p>");
  return dir;
}
const call = async (who: "admin" | "team" | "", url: string, body?: unknown) => {
  const res = await fetch(base + url, { method: body === undefined ? "GET" : "POST", headers: { cookie: cookies[who] ?? "", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const text = await res.text();
  return { status: res.status, text, json: () => JSON.parse(text) };
};

const app = put("reports", "buyer-task-1", [
  { title: "Add to cart", type: "positive", priority: "high", steps: [], expected: "", status: "fail", actual: "x", discrepancies: [bug("Badge is wrong"), bug("Price is missing", "minor")], log: [], signals: [], screenshots: [], durationMs: 1, timeline: step("own step") },
  { title: "Remove", type: "positive", priority: "high", steps: [], expected: "", status: "fail", actual: "x", discrepancies: [bug("Cart keeps the item")], log: [], signals: [], screenshots: [], durationMs: 1, timeline: step("own step") },
], { costUsd: 0.42 });
const claude = put("skill-runs", "buyer-cart-1", [{ case: 7, title: "TC_007", status: "fail", actual: "x", discrepancies: [bug("Badge is wrong")] }]);

before(async () => {
  await new Promise<void>((r) => ai.listen(0, "127.0.0.1", r));
  fs.writeFileSync(path.join(claude, "run.json"), "{}");
  fs.writeFileSync(path.join(app, "results-all.json.bak"), "");
  const env = { ...process.env, QA_DATA_DIR: data, UI_PORT: String(PORT), UI_BIND: "127.0.0.1", UI_SHARE: "lan", UI_LOCAL_ADMIN: "false", UI_ACCESS_PASSWORD: "team-password", UI_ADMIN_PASSWORD: "admin-password", UI_HOSTS: "", UI_TRUST_PROXY: "", AI_PROVIDER: "openai", AI_BASE_URL: `http://127.0.0.1:${(ai.address() as AddressInfo).port}/v1`, AI_API_KEY: "k", AI_MODEL: "m", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(ai.address() as AddressInfo).port}`, QA_MEMORY: "off" };
  server = spawn(process.execPath, ["--import", "tsx", "src/ui-server.ts"], { env, stdio: "ignore" });
  for (let i = 0; i < 120; i++) {
    if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  for (const who of ["admin", "team"] as const) {
    const res = await fetch(`${base}/api/login`, { method: "POST", body: JSON.stringify({ password: `${who}-password` }) });
    cookies[who] = res.headers.get("set-cookie")!.split(";")[0];
  }
});
after(() => {
  server.kill();
  ai.closeAllConnections();
  ai.close();
  fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

test("runs of the app and of Claude Code are listed together, and a repeated finding once", async () => {
  const runs = (await call("team", "/api/runs")).json();
  assert.deepEqual(runs.map((r: { source: string; review: string }) => `${r.source} ${r.review}`).sort(), ["app needed", "claude needed"]);
  const bugs = (await call("team", "/api/bugs")).json();
  assert.equal(bugs.length, 3);
  assert.equal(bugs.find((b: { title: string }) => b.title === "Badge is wrong").seen, 2);
});

test("only report files are served, and only signed-in people get them", async () => {
  assert.equal((await call("team", "/claude-runs/buyer-cart-1/report.html")).status, 200);
  assert.equal((await call("", "/claude-runs/buyer-cart-1/report.html")).status, 302);
  assert.equal((await call("", "/api/runs")).status, 401);
  for (const bad of ["buyer-cart-1/run.json", "buyer-cart-1/results.json", "buyer-cart-1/screenshots%2F..%2Frun.json", "..%2Freports/report.html", ".browser/report.html", "buyer-cart-1/screenshots/..%5C..%5C..%5C.env.png"]) {
    const res = await call("admin", `/claude-runs/${bad}`);
    assert.ok(res.status === 404 || res.status === 403, `${bad}: ${res.status}`);
  }
  assert.equal((await call("admin", "/api/reports/..%2F..%2F/download?source=claude")).status, 404);
});

test("review, cost and hiding are for the owner", async () => {
  assert.equal((await call("team", "/api/review/app/buyer-task-1")).status, 403);
  assert.equal((await call("team", "/api/review/app/buyer-task-1", {})).status, 403);
  assert.equal((await call("team", "/api/cost")).status, 403);
  assert.equal((await call("team", "/api/runs/hide", { source: "app", id: "buyer-task-1" })).status, 403);
  assert.equal((await call("admin", "/api/cost")).json().calls, 0);
  await call("admin", "/api/runs/hide", { source: "claude", id: "buyer-cart-1" });
  assert.equal((await call("team", "/api/bugs")).json().find((b: { title: string }) => b.title === "Badge is wrong").seen, 1);
  await call("admin", "/api/runs/hide", { source: "claude", id: "buyer-cart-1", hidden: false });
});

test("an API key the provider rejects is reported, not taken for a signed-out user", async () => {
  // The page answers any 401 by going to the sign-in page, which closed the AI provider window.
  for (const action of ["models", "test"]) {
    const res = await call("admin", `/api/settings/ai/${action}`, { provider: "anthropic", apiKey: "bad-key" });
    assert.equal(res.status, 400, action);
    assert.match(res.json().error, /rejected this API key/, action);
  }
  const baseUrl = `http://127.0.0.1:${(ai.address() as AddressInfo).port}/v1`;
  for (const action of ["models", "test"]) {
    assert.equal((await call("admin", `/api/settings/ai/${action}`, { provider: "openai", baseUrl, apiKey: "bad-key", model: "m" })).status, 400, `openai ${action}`);
  }
});

test("a whole address pasted as the login path is cut down to its path", async () => {
  const saved = async (loginPath: string) => (await call("admin", "/api/settings/supplier", { baseUrl: "https://supplier.example.com", loginPath, username: "u", password: "p" })).json().loginPath;
  assert.equal(await saved("https://supplier.example.com/auth/login"), "/auth/login");
  assert.equal(await saved("auth/login"), "/auth/login");
  assert.equal(await saved("https://supplier.example.com"), "/login");
  // Saved by an earlier version, which put a slash in front of the address.
  const file = path.join(data, ".env.supplier");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^LOGIN_PATH=.*$/m, "LOGIN_PATH=/https://supplier.example.com/auth/login"));
  const panels = (await call("admin", "/api/settings")).json();
  assert.equal(panels.find((p: { panel: string }) => p.panel === "supplier").loginPath, "/auth/login");
});

test("Others takes any address, with or without a login, and never carries one site's settings to the next", async () => {
  const save = async (body: object) => { const r = await call("admin", "/api/settings/others", body); return { status: r.status, ...r.json() }; };
  const state = async () => (await call("admin", "/api/panels")).json().panels.find((p: { panel: string }) => p.panel === "others");
  const before = (await call("admin", "/api/settings")).json().filter((p: { panel: string }) => p.panel !== "others");
  assert.equal((await state()).ready, false);
  let s = await save({ baseUrl: "https://one.example.com/app/#/home", needsLogin: false, username: "", rules: "Rule one." });
  assert.deepEqual([s.baseUrl, s.startPath, s.allowedHosts, s.rules], ["https://one.example.com", "/app/#/home", "one.example.com", "Rule one."]);
  assert.equal((await state()).ready, true);
  assert.equal((await save({ baseUrl: "https://one.example.com", needsLogin: true, username: "u", password: "" })).status, 400);
  s = await save({ baseUrl: "https://one.example.com", needsLogin: true, username: "u", password: "p", rules: "Rule one." });
  assert.equal(s.hasPassword, true);
  // The form still holds the first site's user, hosts and rules when only the address is changed.
  const next = { baseUrl: "https://two.example.com", username: "u", password: "", allowedHosts: "one.example.com", rules: "Rule one." };
  assert.equal((await save({ ...next, needsLogin: true })).status, 400);
  s = await save({ ...next, needsLogin: false });
  assert.deepEqual([s.username, s.hasPassword, s.allowedHosts, s.rules], ["", false, "two.example.com", ""]);
  assert.equal((await save({ ...next, needsLogin: false, rules: "x".repeat(10_001) })).status, 400);
  assert.deepEqual((await call("admin", "/api/settings")).json().filter((p: { panel: string }) => p.panel !== "others"), before);
});

test("the same finding on two other sites is listed as two bugs", async () => {
  for (const site of ["one", "two"]) put("reports", `others-${site}`, [{ title: "t", status: "fail", actual: "x", discrepancies: [bug("Total is wrong")] }], { panel: "others", baseUrl: `https://${site}.example.com` });
  const found = (await call("team", "/api/bugs")).json().filter((b: { title: string }) => b.title === "Total is wrong");
  assert.deepEqual(found.map((b: { site: string }) => b.site).sort(), ["one.example.com", "two.example.com"]);
  for (const site of ["one", "two"]) fs.rmSync(path.join(data, ".qa", "reports", `others-${site}`), { recursive: true });
});

test("a review of a run without case numbers removes exactly what was rejected and keeps the original", async () => {
  // A step log of another case must not be taken for this one's by its position.
  fs.mkdirSync(path.join(app, "timeline"));
  fs.writeFileSync(path.join(app, "timeline", "01.jsonl"), JSON.stringify({ at, kind: "action", text: "wrong step", ok: true }));
  const page = (await call("admin", "/api/review/app/buyer-task-1")).json();
  assert.equal(page.items.length, 3);
  const decisions = page.items.map((d: { id: string; title: string; severity: string }) => ({ id: d.id, keep: d.title === "Badge is wrong", severity: "critical", note: "" }));
  const short = await call("admin", "/api/review/app/buyer-task-1", { decisions: decisions.slice(1) });
  assert.equal(short.status, 400);
  assert.equal(fs.existsSync(path.join(app, "review-decisions.json")), false);

  const saved = await call("admin", "/api/review/app/buyer-task-1", { decisions, core: [1] });
  assert.equal(saved.status, 200, saved.text);
  const run = saved.json();
  assert.deepEqual([run.review, run.findings, run.fail, run.notABug, run.costUsd], ["done", 1, 1, 1, 0.42]);
  const results = fs.readFileSync(path.join(app, "results.json"), "utf8");
  assert.match(results, /own step/);
  assert.doesNotMatch(results, /wrong step|Cart keeps the item|Price is missing/);
  assert.doesNotMatch(fs.readFileSync(path.join(app, "report-share.html"), "utf8"), /Cart keeps the item/);
  assert.match(fs.readFileSync(path.join(app, "results-all.json"), "utf8"), /Cart keeps the item/);
  assert.equal((await call("admin", "/reports/buyer-task-1/results-all.json")).status, 404);
  const again = (await call("admin", "/api/review/app/buyer-task-1")).json();
  assert.deepEqual(again.items.map((d: { keep: boolean }) => d.keep).sort(), [false, false, true]);
  assert.equal((await call("team", "/api/bugs")).json().find((b: { title: string }) => b.title === "Badge is wrong").confirmed, true);
});

test("a second job waits in line, can be removed, and starts when the first one stops", async () => {
  const add = async (module: string) => (await call("admin", "/api/suites/generate", { panel: "buyer", module, about: "A cart.", files: [], exploreLive: false })).json();
  const queue = async () => (await call("team", "/api/queue")).json();
  const [one, two, three] = [await add("One"), await add("Two"), await add("Three")];
  assert.deepEqual([one.waiting, two.waiting, three.waiting], [false, true, true]);
  assert.equal(new Set([one.id, two.id, three.id]).size, 3);
  await call("admin", `/api/runs/${two.id}/stop`, {});
  assert.deepEqual((await queue()).waiting.map((j: { id: string }) => j.id), [three.id]);
  await call("admin", `/api/runs/${one.id}/stop`, {});
  for (let i = 0; i < 60 && (await queue()).active?.id !== three.id; i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal((await queue()).active?.id, three.id);
  await call("admin", `/api/runs/${three.id}/stop`, {});
});
