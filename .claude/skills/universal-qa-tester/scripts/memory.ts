/**
 * The local memory of reviewed findings (Hindsight, see deploy/hindsight/compose.yaml). No AI calls.
 *
 *   memory.ts status
 *   memory.ts import <runDir> [...]            store the reviewed findings of finished runs (safe to repeat)
 *   memory.ts recall --panel buyer --module "<name>" "<text>"    past findings like this text
 *   memory.ts forget <run folder name>         remove one run's memories
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { forgetRun, memoryUp, recallReviewed, rememberReviewed } from "../../../../src/memory.js";
import { reviewedFindings } from "./reviewed.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { panel: { type: "string" }, module: { type: "string" } } });
const [command, ...rest] = positionals;

if (command !== "status" && !(await memoryUp())) {
  console.log("The memory is not running (or is switched off). Start it with: npm run memory:up");
  process.exit(1);
}
if (command === "status") {
  console.log((await memoryUp()) ? "Memory: running" : "Memory: not running (tests work without it)");
} else if (command === "import" && rest.length) {
  for (const dir of rest) {
    if (!fs.existsSync(path.join(dir, "review-decisions.json")) || !fs.existsSync(path.join(dir, "results-all.json"))) {
      console.log(`SKIPPED ${path.basename(dir)}: not reviewed yet`);
      continue;
    }
    const found = reviewedFindings(dir);
    const n = await rememberReviewed(found);
    console.log(`${n === undefined ? "FAILED" : "STORED"} ${path.basename(dir)}: ${n ?? 0} of ${found.length} finding(s)`);
    if (n === undefined) process.exitCode = 1;
  }
} else if (command === "recall" && rest[0] && values.panel) {
  const notes = await recallReviewed(rest.join(" "), { panel: values.panel, module: values.module, limit: 15, minScore: 0.4 });
  for (const n of notes) console.log(`${n.score.toFixed(2)} ${n.confirmed ? `BUG (${n.severity})` : "NOT A BUG"} ${n.date} ${n.title}${n.note ? ` | reviewer: ${n.note}` : ""} | ${n.run}`);
  if (!notes.length) console.log("Nothing similar remembered.");
} else if (command === "forget" && rest[0]) {
  console.log(`Removed ${await forgetRun(rest[0])} memory item(s) of ${rest[0]}`);
} else {
  console.log("Usage: memory.ts status | import <runDir>... | recall --panel <portal> [--module <name>] <text> | forget <run>");
  process.exitCode = 1;
}
