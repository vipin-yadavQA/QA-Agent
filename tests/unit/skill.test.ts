import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fakePortal } from "./fake-claude.js";

/** The Claude Code skill's scripts, run as the agents run them, against the fake portal. */
const portal = await fakePortal();
const data = fs.mkdtempSync(path.join(os.tmpdir(), "qa-skill-test-"));
const run = path.join(data, "run");
fs.writeFileSync(path.join(data, ".env.buyer"), `BASE_URL=${portal.url}\nALLOWED_HOSTS=127.0.0.1\nLOGIN_PATH=/login\nQA_USER=u\nQA_PASS=p\n`);
const env = { ...process.env, QA_DATA_DIR: data };
const scripts = ".claude/skills/universal-qa-tester/scripts";
const node = (script: string, ...args: string[]) => [["--import", "tsx", `${scripts}/${script}`, ...args], { env, cwd: process.cwd() }] as const;
const sh = (script: string, ...args: string[]) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    execFile(process.execPath, ...node(script, ...args), (e, stdout) => resolve({ code: e ? Number(e.code) || 1 : 0, out: String(stdout) }));
  });
const [startArgs, startOpts] = node("browser.ts", "start", "--panel", "buyer", "--run", run, "--headless", "--port", "9477");
const browser = spawn(process.execPath, startArgs, startOpts);

after(async () => {
  await sh("browser.ts", "stop");
  browser.kill();
  await portal.close();
  fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

test("a tester's commands print only changes, and every new case starts with the full page", async () => {
  let log = "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`browser did not start: ${log}`)), 30_000);
    const read = (c: Buffer) => {
      log += c;
      if (/Accessibility tree/.test(log)) (clearTimeout(timer), resolve());
    };
    browser.stdout.on("data", read);
    browser.stderr.on("data", read);
  });
  await sh("browser.ts", "case", "--n", "1", "--title", "TC_001: save");
  const home = await sh("browser.ts", "navigate", "--path", "/", "--why", "start");
  assert.match(home.out, /Order 59/);
  const save = ["click", "--by", "role", "--role", "button", "--name", "Save", "--why", "save it"];
  const click = await sh("browser.ts", ...save);
  assert.match(click.out, /only these lines changed[\s\S]*Saved/);
  assert.doesNotMatch(click.out, /Order 5\b/);
  assert.match((await sh("browser.ts", "snapshot")).out, /Order 59/);
  await sh("browser.ts", "case", "--n", "2", "--title", "TC_002: again");
  assert.match((await sh("browser.ts", ...save)).out, /Order 59/);
});

test("results files are merged and checked, and a reviewed run is never overwritten", async () => {
  const put = (n: number, r: object) => fs.writeFileSync(path.join(run, "results", `0${n}.json`), JSON.stringify(r));
  fs.mkdirSync(path.join(run, "results"), { recursive: true });
  fs.writeFileSync(path.join(run, "run.json"), JSON.stringify({ feature: "Home", panel: "buyer", planned: 3 }));
  const ok = { title: "t", status: "pass", actual: "ok", discrepancies: [] };
  put(1, { case: 1, ...ok, unsure: "toast vanished quickly" });
  put(2, { case: 2, ...ok, status: "fail" });
  const bad = await sh("merge-results.ts", run);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /UNSURE 1: toast/);
  assert.match(bad.out, /02\.json: a failed case needs/);
  assert.match(bad.out, /case\(s\) 2, 3/);
  put(2, { case: 2, ...ok });
  put(3, { case: 3, ...ok });
  assert.equal((await sh("merge-results.ts", run)).code, 0);
  const merged = JSON.parse(fs.readFileSync(path.join(run, "results.json"), "utf8"));
  assert.deepEqual([merged.feature, merged.results.map((r: any) => r.case)], ["Home", [1, 2, 3]]);
  fs.writeFileSync(path.join(run, "results-all.json"), "{}");
  assert.equal((await sh("merge-results.ts", run)).code, 1);
});
