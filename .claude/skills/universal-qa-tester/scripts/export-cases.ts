/**
 * Exports an approved test suite to the QA Agent's standard Excel workbook (src/suite-excel.ts) and CSV
 * (src/suites.ts suiteCsv). No AI calls.
 *
 * Run from the project root:
 *   npx tsx .claude/skills/universal-qa-tester/scripts/export-cases.ts <suite.json>
 *
 * suite.json has the QA Agent suite shape (see references/test-case-generation.md):
 *   { "panel", "module", "about", "summary", "gaps": [], "cases": [ { id, section, title, type, priority,
 *     preconditions, steps: [], testData, expected, source } ] }
 * Writes <Module>_Test_Cases.xlsx and <Module>_Test_Cases.csv next to suite.json.
 */
import fs from "node:fs";
import path from "node:path";
import { suiteXlsx, suiteXlsxName } from "../../../../src/suite-excel.js";
import { CASE_TYPES, suiteCsv, type Suite } from "../../../../src/suites.js";

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error("Usage: export-cases.ts <suite.json>");
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Suite>;
  if (!raw.module || !Array.isArray(raw.cases) || !raw.cases.length) throw new Error("suite.json needs a module name and at least one case.");

  const problems: string[] = [];
  raw.cases.forEach((c, i) => {
    const where = c.id || `case ${i + 1}`;
    if (!c.id || !c.title || !c.expected) problems.push(`${where}: id, title and expected are required`);
    if (!Array.isArray(c.steps) || !c.steps.length) problems.push(`${where}: steps must be a non-empty list`);
    if (c.type && !(CASE_TYPES as readonly string[]).includes(c.type)) problems.push(`${where}: type "${c.type}" is not one of ${CASE_TYPES.join(", ")}`);
    if (c.priority && !["high", "medium", "low"].includes(c.priority)) problems.push(`${where}: priority must be high, medium or low`);
  });
  if (problems.length) throw new Error(`Fix suite.json first:\n- ${problems.join("\n- ")}`);

  const suite: Suite = {
    id: raw.id ?? path.basename(file, ".json"),
    panel: raw.panel ?? "admin",
    module: raw.module,
    about: raw.about ?? "",
    createdAt: raw.createdAt ?? new Date().toISOString(),
    model: raw.model ?? "Claude Code (subscription)",
    files: raw.files ?? [],
    summary: raw.summary ?? "",
    gaps: raw.gaps ?? [],
    cases: raw.cases.map((c) => ({
      ...c,
      section: c.section || raw.module!,
      type: c.type ?? "positive",
      priority: c.priority ?? "medium",
      preconditions: c.preconditions ?? "",
      testData: c.testData ?? "",
      source: c.source ?? "document",
    })),
  };

  const dir = path.dirname(path.resolve(file));
  const xlsx = path.join(dir, suiteXlsxName(suite));
  fs.writeFileSync(xlsx, await suiteXlsx(suite));
  const csv = xlsx.replace(/\.xlsx$/, ".csv");
  fs.writeFileSync(csv, suiteCsv(suite));
  console.log(`EXCEL ${xlsx}`);
  console.log(`CSV   ${csv}`);
  console.log(`${suite.cases.length} case(s), ${suite.gaps.length} open question(s).`);
}

main().catch((e) => {
  console.error(`ERROR: ${(e as Error).message}`);
  process.exit(1);
});
