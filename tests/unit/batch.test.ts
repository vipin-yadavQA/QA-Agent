import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { z } from "zod";
import { fakeClaude, type Answer } from "./fake-claude.js";

let script: (body: any, n: number) => Answer = () => ({ text: "" });
const claude = await fakeClaude((b, n) => script(b, n));
const data = fs.mkdtempSync(path.join(os.tmpdir(), "qa-agent-test-"));
for (const k of Object.keys(process.env)) if (/^(AI_|ANTHROPIC_|QA_)/.test(k)) delete process.env[k];
Object.assign(process.env, { QA_DATA_DIR: data, AI_PROVIDER: "anthropic", AI_API_KEY: "test", AI_BASE_URL: claude.url });
const { generateStructured, generateStructuredBatch, testTeam } = await import("../../src/ai.js");
const { aiSettings } = await import("../../src/ai-settings.js");
const { resetAvailability } = await import("../../src/models.js");
const { readLedger } = await import("../../src/ledger.js");

after(async () => {
  await claude.close();
  fs.rmSync(data, { recursive: true, force: true });
});
beforeEach(() => {
  claude.seen.length = 0;
});

const Echo = z.object({ value: z.string() });
const ask = (items: string[], extra = {}) =>
  generateStructuredBatch({ role: "auditor", schema: Echo, system: "echo", maxTokens: 100, pollMs: 5, items: items.map((id) => ({ id, content: id })), ...extra });
const echo = (b: any): Answer => ({ text: JSON.stringify({ value: typeof b.messages[0].content === "string" ? b.messages[0].content : b.messages[0].content[0].text }) });

test("batch answers are matched by id, at half price", async () => {
  script = echo;
  const before = readLedger().length;
  const r = await ask(["a", "b", "c"]);
  assert.deepEqual(["a", "b", "c"].map((k) => (r.get(k) as any).data.value), ["a", "b", "c"]);
  assert.ok(claude.seen.every((x) => x.body.batch && !x.body.fallbacks));
  assert.ok(readLedger().slice(before).every((e) => e.batch));
});

test("a batch interrupted half-way is picked up again, not paid for twice", async () => {
  script = echo;
  claude.control.batchPolls = 1000;
  const created = claude.control.created;
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  await assert.rejects(ask(["x", "y"], { signal: stop.signal }));
  claude.control.batchPolls = 1;
  const r = await ask(["x", "y"]);
  assert.equal(r.get("y")?.ok, true);
  assert.equal(claude.control.created, created + 1);
});

test("a batch that takes too long is cancelled and answered live", async () => {
  script = echo;
  claude.control.batchPolls = 1000;
  const r = await ask(["slow"], { maxWaitMs: 20 });
  claude.control.batchPolls = 1;
  assert.equal(r.get("slow")?.ok, true);
  assert.ok(claude.seen.every((x) => !x.body.batch));
});

test("a model the key cannot use is replaced by the next best one; a wrong key is not", async () => {
  script = (b) => (/fable/.test(b.model) ? { status: 404, error: "model: claude-fable-5-2" } : b.model === "claude-opus-5-6" ? { status: 400, error: "requires 30-day data retention" } : b.tools ? { tools: [{ name: "ping", input: { value: "ok" } }] } : echo(b));
  const one = () => generateStructured({ role: "supervisor", schema: Echo, system: "s", content: "hi", maxTokens: 100 });
  assert.deepEqual(await one(), { value: "hi" });
  assert.deepEqual(claude.seen.map((x) => x.model), ["claude-fable-5-2", "claude-opus-5-6", "claude-opus-5-5"]);
  await one();
  assert.equal(claude.seen.length, 4);
  assert.match((await testTeam(aiSettings())).message, /cannot use claude-fable-5-2, claude-opus-5-6/);
  resetAvailability();
  claude.seen.length = 0;
  script = () => ({ status: 401, error: "invalid x-api-key" });
  await assert.rejects(one());
  assert.equal(claude.seen.length, 1);
});
