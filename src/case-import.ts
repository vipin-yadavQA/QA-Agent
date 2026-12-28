import { CASE_TYPES, type ManualCase, type Upload } from "./suites.js";
import { isLegacySpreadsheet, isSpreadsheet, readSpreadsheet, UnsupportedSpreadsheet } from "./spreadsheet.js";

/**
 * Reads a list of manual test cases from an uploaded spreadsheet (Excel .xlsx/.xlsm, CSV, TSV): QA Agent's own
 * CSV and Excel exports, or any sheet with test-case columns (ID, Title/Scenario, Steps, Expected Result, ...).
 * Lets a task that is given a test-case list run it case by case (one browser session and turn budget per case)
 * instead of as one long task.
 */

type Field = keyof Pick<ManualCase, "id" | "section" | "title" | "type" | "priority" | "preconditions" | "steps" | "testData" | "expected">;

/** Header names seen in real test-case sheets, matched after lower-casing and stripping punctuation. */
const HEADERS: [Field, RegExp][] = [
  ["id", /^((tc|test ?case|test|case|scenario)( ?(id|#|no|number|ref|key))|id|#|tc|tc ?no|sr ?no|s ?no|sl ?no|serial ?no)$/],
  ["section", /^(module|sub ?module|section|screen|page|feature|area|component|functionality|test ?suite|suite)( ?name)?$/],
  ["title", /^(title|test ?case|test ?case ?(title|name|description|summary)|test ?scenario|scenario|scenario ?description|summary|description|test ?description|test ?objective|objective|name)$/],
  ["type", /^(type|test ?type|case ?type|category|test ?category)$/],
  ["priority", /^(priority|severity|test ?priority)$/],
  ["preconditions", /^(pre ?conditions?|pre ?requisites?|prerequisites?|setup)$/],
  ["steps", /^((test ?)?steps?|steps? to (execute|reproduce|follow)|test ?procedure|procedure|actions?|test ?steps? ?description)$/],
  ["testData", /^(test ?data|data|input ?data|inputs?|test ?inputs?)$/],
  ["expected", /^(expected|expected ?(result|outcome|behaviou?r|output)s?|expected ?and ?actual)$/],
];

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9#]+/g, " ").trim();
const SERIAL = /^(#|sr ?no|s ?no|sl ?no|serial ?no)$/;

/** The test cases in this file, or null when it is not a test-case list. Throws for .xls/.ods with a fix. */
export async function readCaseList(u: Upload): Promise<ManualCase[] | null> {
  if (isLegacySpreadsheet(u.name, u.type)) throw new UnsupportedSpreadsheet(u.name);
  if (!isSpreadsheet(u.name, u.type)) return null;
  const sheets = await readSpreadsheet(u.name, Buffer.from(u.data, "base64"), u.type);

  const multi = sheets.filter((s) => !s.hidden).length > 1;
  const perSheet = sheets.filter((s) => !s.hidden).map((s) => ({ name: s.name, found: casesFromTable(s.rows) }));
  // In QA Agent's Excel export each sheet is one section, while its Module column holds the module name: one
  // "section" value across several sheets means the sheet names are the real sections. In other workbooks a
  // sheet name is still the best section when no section column exists.
  const oneSection = new Set(perSheet.flatMap((p) => p.found.map((c) => c.section))).size === 1;
  const cases: ManualCase[] = perSheet.flatMap((p) =>
    p.found.map((c) => (multi && p.found.length && (c.section === "Imported" || oneSection) ? { ...c, section: p.name } : c)),
  );
  // Ids must be unique across sheets: prefix repeats with the section.
  const seen = new Map<string, number>();
  for (const c of cases) {
    const n = (seen.get(c.id) ?? 0) + 1;
    seen.set(c.id, n);
    if (n > 1) c.id = `${c.id}-${n}`;
  }
  return cases.length ? cases : null;
}

function casesFromTable(rows: string[][]): ManualCase[] {
  // The header row is the first one (of the first 15, so title rows and logos above it are fine) that names
  // steps or expected results plus an ID or title column.
  for (let h = 0; h < Math.min(rows.length, 15); h++) {
    const col = new Map<Field, number>();
    let serialId = false;
    rows[h].forEach((name, i) => {
      // "Scenario / Test Objective", "Test Steps / User Input": try the whole name, then each part.
      const names = [name, ...(name.includes("/") ? name.split("/") : [])].map(norm).filter(Boolean);
      for (const n of names) {
        const isSerial = SERIAL.test(n);
        // A serial-number column ("S.No") only holds the id slot until a real test-case id column appears.
        const hit = HEADERS.find(([f, re]) => re.test(n) && (!col.has(f) || (f === "id" && serialId && !isSerial)));
        if (!hit) continue;
        col.set(hit[0], i);
        if (hit[0] === "id") serialId = isSerial;
        break;
      }
    });
    if (!(col.has("steps") || col.has("expected")) || !(col.has("id") || col.has("title"))) continue;

    const get = (row: string[], f: Field) => (col.has(f) ? (row[col.get(f)!] ?? "").trim() : "");
    const out: ManualCase[] = [];
    let section = "";
    let last: ManualCase | undefined;
    for (const row of rows.slice(h + 1)) {
      if (get(row, "section")) section = get(row, "section");
      const id = get(row, "id");
      const body = get(row, "steps") || get(row, "expected") || get(row, "title");
      if (!body) continue;
      // A row with no id and no title that only adds steps/expected text continues the case above it
      // (sheets that put one step per row).
      // The same id repeated on every step row (one step per row) also continues the case above.
      if (last && ((!id && !get(row, "title")) || (id && id === last.id))) {
        last.steps.push(...splitSteps(get(row, "steps")));
        if (get(row, "expected")) last.expected = [last.expected, get(row, "expected")].filter(Boolean).join("\n");
        continue;
      }
      if (/^(id|tc ?id|test ?case ?id)$/i.test(id)) continue; // repeated header row
      const type = get(row, "type").toLowerCase();
      const priority = get(row, "priority").toLowerCase();
      last = {
        id: id || `TC_${String(out.length + 1).padStart(3, "0")}`,
        section: section || "Imported",
        title: get(row, "title") || firstLine(get(row, "steps")) || id,
        type: (CASE_TYPES.find((t) => new RegExp(`\\b${t}\\b`).test(type)) ?? "positive") as ManualCase["type"],
        priority: /high|critical|blocker|urgent|p0|p1/.test(priority) ? "high" : /low|minor|trivial|p3|p4/.test(priority) ? "low" : "medium",
        preconditions: get(row, "preconditions"),
        steps: splitSteps(get(row, "steps")),
        testData: get(row, "testData"),
        expected: get(row, "expected"),
        source: "document",
      };
      out.push(last);
    }
    return out;
  }
  return [];
}

const firstLine = (s: string) => s.split(/\r?\n/)[0].replace(/^\s*(step\s*)?\d+[.)\-:]\s*/i, "").slice(0, 120);

/** "1. Open X\n2. Click Y", "1) Open X 2) Click Y" or bullet lists -> ["Open X", "Click Y"]. */
export function splitSteps(text: string): string[] {
  let lines = text.split(/\r?\n/);
  // Numbered steps written on one line: split before each "2." / "3)" that follows a space.
  if (lines.length === 1 && /(^|\s)1[.)]\s/.test(text) && /\s2[.)]\s/.test(text)) lines = text.split(/\s(?=\d+[.)]\s)/);
  // Only a step number or bullet followed by a space is removed, so values such as "-1" or "1.5 kg" survive.
  return lines.map((s) => s.replace(/^\s*(?:(step\s*)?\d+[.)\-:](?=\s|[a-z])|step\s*\d+\b|[•\-*–·](?=\s))\s*/i, "").trim()).filter(Boolean);
}
