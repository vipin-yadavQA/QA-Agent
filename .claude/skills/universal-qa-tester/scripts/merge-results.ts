/**
 * Builds <runDir>/results.json from the testers' <runDir>/results/NN.json files, so a supervisor never has to
 * read and retype them. Run details (feature, module, panel, ...) come from <runDir>/run.json.
 *
 *   npx tsx .claude/skills/universal-qa-tester/scripts/merge-results.ts <runDir>
 *
 * Can be run at any point of a run. Exit code 1 when a file is unreadable or a planned case has no result.
 */
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2] && path.resolve(process.argv[2]);
if (!dir || !fs.existsSync(path.join(dir, "results"))) {
  console.log("Usage: merge-results.ts <runDir>   (the folder must contain results/NN.json files)");
  process.exit(1);
}
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""));

// Once the user has reviewed the findings, results.json holds their decisions: never overwrite those.
if (fs.existsSync(path.join(dir, "results-all.json"))) {
  console.log("ERROR this run has already been reviewed (results-all.json exists). Merging would undo the review.");
  process.exit(1);
}

const problems: string[] = [];
const results: Record<string, unknown>[] = [];
const unsure: string[] = [];
for (const f of fs.readdirSync(path.join(dir, "results")).filter((n) => /^\d+\.json$/.test(n))) {
  const n = Number(path.parse(f).name);
  try {
    const r = readJson(path.join(dir, "results", f));
    if (r.case !== n) throw new Error(`"case" is ${r.case}, the file name says ${n}`);
    if (!["pass", "fail", "blocked"].includes(r.status)) throw new Error(`status "${r.status}" is not pass, fail or blocked`);
    if (!r.title || !r.actual) throw new Error("title or actual is missing");
    if (r.discrepancies !== undefined && !Array.isArray(r.discrepancies)) throw new Error("discrepancies must be a list");
    if (r.status === "fail" && !r.discrepancies?.length) throw new Error("a failed case needs at least one discrepancy");
    if (r.status === "pass" && r.discrepancies?.some((d: { kind: string; severity: string }) => d.kind === "bug" && /critical|major/.test(d.severity))) {
      throw new Error("a pass cannot carry a critical or major bug");
    }
    if (r.unsure) unsure.push(`${n}: ${r.unsure}`);
    results.push(r);
  } catch (e) {
    problems.push(`${f}: ${(e as Error).message}`);
  }
}
results.sort((a, b) => Number(a.case) - Number(b.case));

const runFile = path.join(dir, "run.json");
const run = fs.existsSync(runFile) ? readJson(runFile) : {};
const planned = Number(run.planned) || 0;
if (planned) {
  const have = new Set(results.map((r) => r.case));
  const missing = Array.from({ length: planned }, (_, i) => i + 1).filter((n) => !have.has(n));
  if (missing.length) problems.push(`no usable result for case(s) ${missing.join(", ")}`);
}
const out = path.join(dir, "results.json");
fs.writeFileSync(`${out}.tmp`, JSON.stringify({ model: "Claude Code (subscription)", ...run, results }, null, 2));
fs.renameSync(`${out}.tmp`, out);

const count = (s: string) => results.filter((r) => r.status === s).length;
console.log(`MERGED ${results.length}${planned ? ` of ${planned}` : ""} case(s): ${count("pass")} pass, ${count("fail")} fail, ${count("blocked")} blocked -> ${out}`);
for (const u of unsure) console.log(`UNSURE ${u}`);
for (const p of problems) console.log(`PROBLEM ${p}`);
process.exit(problems.length ? 1 : 0);
