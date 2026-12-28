/**
 * Applies the QA engineer's review (review.html -> review-decisions-<run>.json) and writes the FINAL report
 * from the confirmed findings only. No AI calls.
 *
 * Run from the project root:
 *   npx tsx .claude/skills/universal-qa-tester/scripts/apply-review.ts <runDir> [decisions.json]
 *
 * Decisions file: the path given, else <runDir>/review-decisions.json, else the newest
 * review-decisions-<run folder>*.json in the user's Downloads folder. It is copied to
 * <runDir>/review-decisions.json.
 *
 * What it does:
 *  - keeps the unreviewed findings in <runDir>/results-all.json (made once, never overwritten), so the review
 *    can be redone from scratch at any time
 *  - drops the unticked findings, applies severity changes and adds the reviewer's note to each kept finding
 *  - re-derives each case's status: a case whose findings were ALL rejected gets the status "not-a-bug"
 *    (neither pass nor fail, shown as "Not a bug (reviewed)" with its own count); otherwise the QA Agent's
 *    rule applies: a kept critical or major finding means fail, only minor/trivial ones means pass;
 *    blocked cases stay blocked
 *  - blocked cases: the decisions file's "blocked" part ({show, cases:[{case, keep, reason}]}) decides them.
 *    show false removes every blocked case from the report; keep false removes that case; the reason
 *    (possibly reworded by the reviewer) becomes the case's actual result "Blocked: <reason>"
 *  - core functionality: the decisions file's "core" (failed case numbers the QA engineer ticked) sets
 *    "core": true on those cases and removes it from all others; a failed core case makes the run FAILED
 *    even when it meets the 90% benchmark. Without a "core" list no case is core.
 *  - anything excluded is removed entirely: rejected findings, their reviewer notes and removed blocked cases
 *    are not mentioned, counted or listed in the report (only review-summary.md, which stays local, lists them)
 *  - writes results.json and runs write-report.ts, so report-share.html, report.pdf, report.html and
 *    discrepancies.csv contain the reviewed findings only
 *  - writes review-summary.md: what was kept, rejected and changed
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { rememberReviewed } from "../../../../src/memory.js";
import { reviewedFindings } from "./reviewed.js";

interface Disc { title?: string; severity?: string; details?: string; [k: string]: unknown }
interface Res { core?: boolean; case?: number; title?: string; status?: string; actual?: string; discrepancies?: Disc[]; [k: string]: unknown }
interface Decision { id: string; keep: boolean; severity: string; note?: string }
interface BlockedChoice { show: boolean; cases: { case: number; keep: boolean; reason?: string }[] }

function findDecisions(dir: string, run: string, given?: string): string {
  if (given) return given;
  const local = path.join(dir, "review-decisions.json");
  if (fs.existsSync(local)) return local;
  const dl = path.join(os.homedir(), "Downloads");
  const hits = fs.existsSync(dl) ? fs.readdirSync(dl).filter((f) => f.startsWith(`review-decisions-${run}`) && f.endsWith(".json")).map((f) => path.join(dl, f)) : [];
  hits.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  if (!hits.length) throw new Error(`No decisions file. Open ${path.join(dir, "review.html")}, click "Save decisions", then run this again (or pass the file's path).`);
  return hits[0];
}

async function main() {
  const dir = process.argv[2];
  if (!dir || !fs.existsSync(dir)) throw new Error("Usage: apply-review.ts <runDir> [decisions.json]");
  const run = path.basename(path.resolve(dir));
  const all = path.join(dir, "results-all.json");
  if (!fs.existsSync(all)) fs.copyFileSync(path.join(dir, "results.json"), all);
  const src = findDecisions(dir, run, process.argv[3]);
  const dec = JSON.parse(fs.readFileSync(src, "utf8")) as { run?: string; reviewedAt?: string; decisions: Decision[]; blocked?: BlockedChoice; core?: number[] };
  if (dec.run && dec.run !== run) throw new Error(`Decisions file is for run "${dec.run}", not "${run}".`);
  if (path.resolve(src) !== path.resolve(dir, "review-decisions.json")) fs.copyFileSync(src, path.join(dir, "review-decisions.json"));
  const byId = new Map(dec.decisions.map((d) => [d.id, d]));

  const j = JSON.parse(fs.readFileSync(all, "utf8")) as { description?: string; results: Res[]; [k: string]: unknown };
  const kept: string[] = [], rejected: string[] = [], changed: string[] = [], statusChanged: string[] = [];
  let unreviewed = 0;
  {
    const core = new Set(Array.isArray(dec.core) ? dec.core : []);
    for (const r of j.results) { if (core.has(r.case ?? -1)) r.core = true; else delete r.core; }
  }
  // Blocked cases first: removed ones leave the report entirely, kept ones carry the reviewer's reason.
  const removedBlocked: string[] = [];
  if (dec.blocked) {
    j.results = j.results.filter((r) => {
      if (r.status !== "blocked") return true;
      const c = dec.blocked!.cases.find((x) => x.case === r.case);
      if (!dec.blocked!.show || (c && !c.keep)) { removedBlocked.push(`Case ${r.case} ${r.title}`); return false; }
      if (c?.reason) r.actual = /^blocked\b/i.test(c.reason) ? c.reason : `Blocked: ${c.reason}`;
      return true;
    });
  }
  const heavy = (d: Disc) => d.severity === "critical" || d.severity === "major";
  for (const r of j.results) {
    const before = r.discrepancies ?? [];
    const out: Disc[] = [];
    before.forEach((d, i) => {
      const x = byId.get(`${r.case ?? "x"}-${i}`);
      if (!x) { unreviewed++; out.push(d); return; }
      const label = `Case ${r.case} · ${d.title}`;
      if (!x.keep) { rejected.push(`${label}${x.note ? ` — ${x.note}` : ""}`); return; }
      const nd = { ...d };
      if (x.severity && x.severity !== d.severity) { changed.push(`${label}: ${d.severity} → ${x.severity}`); nd.severity = x.severity; }
      if (x.note) nd.details = `${d.details ? d.details + " " : ""}Reviewer: ${x.note}`;
      kept.push(label); out.push(nd);
    });
    r.discrepancies = out;
    const old = r.status;
    if (r.status !== "blocked") {
      if (before.length && out.length < before.length && !out.length) {
        // Every finding of this case was rejected by the reviewer: neither pass nor fail. The rejected
        // findings and notes are not written anywhere in the report.
        r.status = "not-a-bug";
      } else if (out.some(heavy)) r.status = "fail";
      else if (before.length && out.length < before.length) r.status = "pass";
    }
    if (old !== r.status) statusChanged.push(`Case ${r.case} ${r.title}: ${old} → ${r.status}`);
  }
  const when = (dec.reviewedAt ?? new Date().toISOString()).slice(0, 10);
  // Rebuilt from the unreviewed text each time, so an earlier review's line never piles up.
  j.description = `${(j.description ?? "").replace(/\s*Findings reviewed by the QA engineer on [^.]*\.$/, "")} Findings reviewed by the QA engineer on ${when}.`.trim();
  fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify(j, null, 2));

  const md = [`# Review of findings: ${run}`, `Reviewed: ${dec.reviewedAt ?? "?"} · decisions file: ${path.basename(src)}`, "",
    `## Kept as bugs (${kept.length})`, ...kept.map((s) => `- ${s}`), "", `## Rejected, not bugs (${rejected.length})`, ...rejected.map((s) => `- ${s}`), "",
    `## Severity changed (${changed.length})`, ...changed.map((s) => `- ${s}`), "", `## Case status changed (${statusChanged.length})`, ...statusChanged.map((s) => `- ${s}`), "",
    `## Blocked cases removed from the report (${removedBlocked.length})`, ...removedBlocked.map((s) => `- ${s}`),
    ...(unreviewed ? ["", `Note: ${unreviewed} finding(s) had no decision (added after the review page was made) and were kept.`] : [])].join("\n");
  fs.writeFileSync(path.join(dir, "review-summary.md"), md + "\n");
  console.log(md);

  const script = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "write-report.ts");
  const res = spawnSync(`npx tsx "${script}" "${dir}"`, { stdio: "inherit", shell: true });
  if (res.status !== 0) throw new Error("write-report.ts failed");

  // Last, and optional: remember the decisions for the next review of this module.
  const n = await rememberReviewed(reviewedFindings(dir));
  if (n) console.log(`  memory: ${n} reviewed finding(s) stored on this computer`);
}
await main();
