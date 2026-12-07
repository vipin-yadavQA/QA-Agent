import path from "node:path";
import ExcelJS from "exceljs";
import { CASE_TYPES, type ManualCase, type Upload } from "./suites.js";

/**
 * Reads a list of manual test cases from an uploaded CSV or Excel file: QA Agent's own CSV and Excel exports,
 * or any sheet with an ID column plus Steps or Expected Result columns. Lets a task that is given a test-case
 * list run it case by case (one browser session and turn budget per case) instead of as one long task.
 */

type Field = keyof Pick<ManualCase, "id" | "section" | "title" | "type" | "priority" | "preconditions" | "steps" | "testData" | "expected">;

const HEADERS: [Field, RegExp][] = [
  ["id", /^(tc|test ?case|case)? ?(id|#|no\.?|number)$/i],
  ["section", /^(module|section|screen|feature|area)$/i],
  ["title", /^(title|test ?case|test ?case ?title|scenario|summary|description)$/i],
  ["type", /^(type|test ?type|category)$/i],
  ["priority", /^(priority|severity)$/i],
  ["preconditions", /^pre-?conditions?$/i],
  ["steps", /^(steps|test ?steps|steps to (execute|reproduce))$/i],
  ["testData", /^test ?data$/i],
  ["expected", /^expected( result| outcome)?s?$/i],
];

/** The test cases in this file, or null when it is not a test-case list. */
export async function readCaseList(u: Upload): Promise<ManualCase[] | null> {
  const ext = path.extname(u.name).toLowerCase();
  const bytes = Buffer.from(u.data, "base64");
  let tables: { sheet?: string; rows: string[][] }[];
  if (ext === ".csv" || u.type === "text/csv") tables = [{ rows: parseCsv(bytes.toString("utf8")) }];
  else if (ext === ".xlsx") tables = await readWorkbook(bytes);
  else return null;

  const cases: ManualCase[] = [];
  // In QA Agent's Excel export each sheet is one section, while its Module column holds the module name.
  for (const t of tables) cases.push(...casesFromTable(t.rows).map((c) => (t.sheet ? { ...c, section: t.sheet } : c)));
  return cases.length ? cases : null;
}

function casesFromTable(rows: string[][]): ManualCase[] {
  // The header row is the first one (of the first 5) that names an ID column and steps or expected results.
  for (let h = 0; h < Math.min(rows.length, 5); h++) {
    const col = new Map<Field, number>();
    rows[h].forEach((name, i) => {
      const hit = HEADERS.find(([, re]) => re.test(name.trim()));
      if (hit && !col.has(hit[0])) col.set(hit[0], i);
    });
    if (!col.has("id") || !(col.has("steps") || col.has("expected"))) continue;

    const get = (row: string[], f: Field) => (col.has(f) ? (row[col.get(f)!] ?? "").trim() : "");
    return rows
      .slice(h + 1)
      .filter((row) => get(row, "id") && (get(row, "steps") || get(row, "expected") || get(row, "title")))
      .map((row) => {
        const type = get(row, "type").toLowerCase();
        const priority = get(row, "priority").toLowerCase();
        return {
          id: get(row, "id"),
          section: get(row, "section") || "Imported",
          title: get(row, "title") || get(row, "id"),
          type: (CASE_TYPES as readonly string[]).includes(type) ? (type as ManualCase["type"]) : "positive",
          priority: /high|critical|p0|p1/.test(priority) ? "high" : /low|p3|p4/.test(priority) ? "low" : "medium",
          preconditions: get(row, "preconditions"),
          steps: splitSteps(get(row, "steps")),
          testData: get(row, "testData"),
          expected: get(row, "expected"),
          source: "document",
        };
      });
  }
  return [];
}

/** "1. Open X\n2. Click Y" -> ["Open X", "Click Y"]. */
function splitSteps(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.replace(/^\s*(step\s*)?\d+[.)\-:]\s*/i, "").trim())
    .filter(Boolean);
}

/** RFC 4180 CSV: quoted fields may contain commas, newlines and doubled quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim()));
}

/** Every worksheet as rows of text (QA Agent's Excel export has one sheet per section, plus a Summary). */
async function readWorkbook(bytes: Buffer): Promise<{ sheet: string; rows: string[][] }[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  return wb.worksheets.map((ws) => {
    const rows: string[][] = [];
    ws.eachRow({ includeEmpty: false }, (r) => {
      const cells: string[] = [];
      r.eachCell({ includeEmpty: true }, (c, n) => {
        cells[n - 1] = c.text ?? "";
      });
      rows.push(Array.from(cells, (c) => c ?? ""));
    });
    return { sheet: ws.name, rows };
  });
}
