import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";

/** A stand-in for the Hindsight server that returns whatever `results` holds. */
let results: unknown[] = [];
let delay = 0;
const calls: { url: string; body: any }[] = [];
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    calls.push({ url: `${req.method} ${req.url}`, body: raw ? JSON.parse(raw) : undefined });
    const out = req.url === "/health" ? { status: "healthy" } : req.url!.endsWith("/recall") ? { results } : { success: true };
    setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out)), delay);
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
process.env.QA_MEMORY_URL = url;
process.env.QA_MEMORY = "on";
const { memoryUp, recallForFindings, recallReviewed, rememberReviewed } = await import("../../src/memory.js");
after(() => (server.closeAllConnections(), server.close()));

const finding = { run: "run-1", id: "3-0", panel: "buyer", module: "AI Chat", title: "Wrong total", confirmed: false, note: "by design", reviewedAt: "2026-12-01T00:00:00Z" };
const hit = (title: string, semantic: number, m: object = {}) => ({ document_id: title, scores: { semantic }, metadata: { title, confirmed: "true", severity: "major", note: "", run: "old", date: "2026-12-01", ...m } });
const where = { panel: "buyer", module: "AI Chat" };

test("stores the decision, and a second review replaces the first", async () => {
  assert.equal(await rememberReviewed([finding]), 1);
  const item = calls.at(-1)!.body.items[0];
  assert.deepEqual([item.document_id, item.update_mode, item.metadata.confirmed, item.metadata.note], ["run-1:3-0", "replace", "false", "by design"]);
  assert.deepEqual(item.tags, ["panel:buyer", "module:ai-chat", "run:run-1", "rejected"]);
});

test("returns only the same problem, once, from its latest review, and never from the run itself", async () => {
  results = [hit("Same", 0.95), hit("same", 0.93, { date: "2026-12-09" }), hit("Related", 0.85), hit("Own", 0.99, { run: "run-1" })];
  const notes = await recallReviewed("x", { ...where, notRun: "run-1" });
  assert.deepEqual(notes.map((n) => [n.title, n.date]), [["same", "2026-12-09"]]);
  assert.equal(calls.at(-1)!.body.tags_match, "all_strict");
});

test("never sends findings to another computer", async () => {
  process.env.QA_MEMORY_URL = "https://api.example.com";
  assert.equal(await rememberReviewed([finding]), undefined);
  assert.deepEqual(await recallReviewed("x", where), []);
  process.env.QA_MEMORY_URL = url;
});

test("switched off, stopped, broken or slow: nothing is returned and nothing fails", async () => {
  process.env.QA_MEMORY = "off";
  const before = calls.length;
  assert.equal(await memoryUp(), false);
  assert.deepEqual(await recallReviewed("x", where), []);
  assert.equal(calls.length, before);
  process.env.QA_MEMORY = "on";
  process.env.QA_MEMORY_URL = "http://127.0.0.1:9";
  assert.deepEqual(await recallForFindings([finding], { ...where, notRun: "r" }), [[]]);
  assert.equal(await rememberReviewed([finding]), undefined);
  process.env.QA_MEMORY_URL = url;
  delay = 2_500;
  const t = Date.now();
  assert.equal(await memoryUp(), false);
  assert.ok(Date.now() - t < 2_400);
  delay = 0;
});
