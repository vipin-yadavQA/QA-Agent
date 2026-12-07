import ExcelJS from "exceljs";
import type { ManualCase, Suite } from "./suites.js";

/**
 * Test suite as an editable Excel workbook in the team's standard layout (same as the
 * ui-test-case-generator skill): a Summary sheet, then one sheet per module section, with blank
 * Actual Result and Pass/Fail columns for manual execution. Opens in Excel and Google Sheets.
 */

const FONT = "Arial";
const HEADER_BG = "FF1F3864";
const ALT_ROW_BG = "FFEBF3FB";
const PRIORITY_BG: Record<string, string> = { high: "FFFF4C4C", medium: "FFFFA500", low: "FF70AD47" };
const STATUSES = ["Pass", "Fail", "Blocked", "Not Run"];
const MAX_ROWS = 1000; // rows covered by the Pass/Fail dropdown and summary formulas

const COLUMNS: { header: string; width: number; wrap?: boolean }[] = [
  { header: "TC ID", width: 10 },
  { header: "Module", width: 20, wrap: true },
  { header: "Title", width: 35, wrap: true },
  { header: "Preconditions", width: 30, wrap: true },
  { header: "Steps", width: 45, wrap: true },
  { header: "Expected Result", width: 45, wrap: true },
  { header: "Actual Result", width: 25, wrap: true },
  { header: "Priority", width: 12 },
  { header: "Pass/Fail", width: 12 },
  // Extra columns go after Pass/Fail.
  { header: "Test Type", width: 13 },
  { header: "Test Data", width: 28, wrap: true },
  { header: "Source", width: 12 },
  { header: "Executed By", width: 16 },
  { header: "Execution Date", width: 15 },
  { header: "Bug ID", width: 14 },
  { header: "Comments", width: 30, wrap: true },
];
const PASS_FAIL_COL = "I";

const cap = (s: string) => (s === "ui" ? "UI" : s ? s[0].toUpperCase() + s.slice(1) : s);
const font = (extra: Partial<ExcelJS.Font> = {}): Partial<ExcelJS.Font> => ({ name: FONT, size: 10, ...extra });
const fill = (argb: string): ExcelJS.Fill => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
const thin = { style: "thin" as const, color: { argb: "FFD0D7E2" } };
const border: Partial<ExcelJS.Borders> = { top: thin, left: thin, bottom: thin, right: thin };

/** Excel sheet names: max 31 characters, none of []:*?/\ and unique within the workbook. */
function sheetName(raw: string, used: Set<string>): string {
  const base = (raw.replace(/[[\]:*?/\\]+/g, " ").replace(/\s+/g, " ").trim() || "Test Cases").slice(0, 31);
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 31 - String(n).length - 1)} ${n}`;
  used.add(name.toLowerCase());
  return name;
}
const ref = (name: string) => `'${name.replace(/'/g, "''")}'`;

function styleHeader(row: ExcelJS.Row) {
  row.height = 22;
  row.eachCell((c) => {
    c.font = font({ bold: true, color: { argb: "FFFFFFFF" } });
    c.fill = fill(HEADER_BG);
    c.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    c.border = border;
  });
}

function addCaseSheet(wb: ExcelJS.Workbook, name: string, module: string, cases: ManualCase[]) {
  const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = COLUMNS.map((c) => ({ header: c.header, width: c.width }));
  styleHeader(ws.getRow(1));

  cases.forEach((c, i) => {
    const row = ws.addRow([
      c.id.replace(/^TC-/, "TC_"),
      module,
      c.title,
      c.preconditions || "",
      c.steps.map((s, n) => `${n + 1}. ${s}`).join("\n"),
      c.expected,
      "",
      cap(c.priority),
      "",
      cap(c.type),
      c.testData || "",
      cap(c.source),
      "",
      "",
      "",
      "",
    ]);
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      cell.font = font();
      cell.border = border;
      cell.alignment = { vertical: "top", wrapText: Boolean(COLUMNS[col - 1]?.wrap) };
      if (i % 2 === 1) cell.fill = fill(ALT_ROW_BG);
    });
    const pri = row.getCell(8);
    pri.fill = fill(PRIORITY_BG[c.priority] ?? PRIORITY_BG.medium);
    pri.font = font({ bold: true, color: { argb: "FFFFFFFF" } });
    pri.alignment = { vertical: "top", horizontal: "center" };
    row.getCell(9).alignment = { vertical: "top", horizontal: "center" };
    row.getCell(14).numFmt = "dd-mmm-yyyy";
  });

  // Pass/Fail dropdown and colours for the tester, also on rows they add later.
  const range = `${PASS_FAIL_COL}2:${PASS_FAIL_COL}${MAX_ROWS}`;
  for (let r = 2; r <= Math.max(cases.length + 1, 200); r++) {
    ws.getCell(`${PASS_FAIL_COL}${r}`).dataValidation = {
      type: "list",
      allowBlank: true,
      formulae: [`"${STATUSES.join(",")}"`],
      showErrorMessage: true,
      errorTitle: "Pass/Fail",
      error: `Choose ${STATUSES.join(", ")}`,
    };
  }
  const status = (text: string, bg: string, fg: string): ExcelJS.ConditionalFormattingRule => ({
    type: "containsText",
    operator: "containsText",
    text,
    priority: 1,
    style: { fill: { type: "pattern", pattern: "solid", bgColor: { argb: bg } }, font: { bold: true, color: { argb: fg } } },
  });
  ws.addConditionalFormatting({
    ref: range,
    rules: [status("Pass", "FFC6EFCE", "FF006100"), status("Fail", "FFFFC7CE", "FF9C0006"), status("Blocked", "FFFFEB9C", "FF9C5700"), status("Not Run", "FFEDEDED", "FF595959")],
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: COLUMNS.length } };
  return ws;
}

function addSummary(ws: ExcelJS.Worksheet, suite: Suite, sections: { name: string; cases: ManualCase[] }[]) {
  ws.columns = [{ width: 28 }, { width: 18 }, { width: 18 }, { width: 60 }];
  ws.mergeCells("A1:D1");
  const title = ws.getCell("A1");
  title.value = `Test Cases: ${suite.module}`;
  title.font = font({ size: 16, bold: true, color: { argb: "FFFFFFFF" } });
  title.fill = fill(HEADER_BG);
  title.alignment = { vertical: "middle", indent: 1 };
  ws.getRow(1).height = 30;

  let r = 3;
  const info = (k: string, v: string) => {
    ws.getCell(`A${r}`).value = k;
    ws.getCell(`A${r}`).font = font({ bold: true });
    ws.mergeCells(`B${r}:D${r}`);
    const cell = ws.getCell(`B${r}`);
    cell.value = v;
    cell.font = font();
    cell.alignment = { wrapText: true, vertical: "top" };
    r++;
  };
  info("Module", suite.module);
  info("Panel", cap(suite.panel));
  info("Date generated", new Date(suite.createdAt).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }));
  info("Generated by", `QA Agent (${suite.model})`);
  info("Total test cases", String(suite.cases.length));
  if (suite.files.length) info("Source documents", suite.files.map((f) => f.name).join(", "));
  if (suite.summary) {
    info("Module summary", suite.summary);
    ws.getRow(r - 1).height = Math.min(120, 15 * Math.ceil(suite.summary.length / 90));
  }

  const table = (heading: string, header: string[], rows: (string | number | ExcelJS.CellFormulaValue)[][], colour?: (row: number, label: string) => void) => {
    r++;
    const h = ws.getRow(r);
    h.values = [heading, ...header];
    styleHeader(h);
    h.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
    r++;
    rows.forEach((vals, i) => {
      const row = ws.getRow(r);
      row.values = vals;
      row.eachCell({ includeEmpty: true }, (c, col) => {
        if (col > vals.length) return;
        c.font = font();
        c.border = border;
        if (i % 2 === 1) c.fill = fill(ALT_ROW_BG);
        if (col > 1) c.alignment = { horizontal: "center" };
      });
      colour?.(r, String(vals[0]));
      r++;
    });
  };

  const count = <T extends string>(keys: readonly T[], of: (c: ManualCase) => string) =>
    keys.map((k) => [cap(k), suite.cases.filter((c) => of(c) === k).length] as [string, number]).filter(([, n]) => n);

  table("Test Type", ["Count"], count(["positive", "negative", "boundary", "edge", "validation", "ui", "permission", "exploratory"], (c) => c.type));
  table("Priority", ["Count"], count(["high", "medium", "low"], (c) => c.priority), (row, label) => {
    const c = ws.getCell(`A${row}`);
    c.fill = fill(PRIORITY_BG[label.toLowerCase()]);
    c.font = font({ bold: true, color: { argb: "FFFFFFFF" } });
  });
  table("Section (sheet)", ["Count"], sections.map((s) => [s.name, s.cases.length]));

  // Live execution progress: updates as testers fill in Pass/Fail on the section sheets.
  const countif = (status: string) => ({
    formula: sections.map((s) => `COUNTIF(${ref(s.name)}!${PASS_FAIL_COL}2:${PASS_FAIL_COL}${MAX_ROWS},"${status}")`).join("+"),
  });
  const total = suite.cases.length;
  const executedRow = r + 2; // row of "Pass" in the table below
  table(
    "Execution Progress",
    ["Count"],
    [
      ["Pass", countif("Pass")],
      ["Fail", countif("Fail")],
      ["Blocked", countif("Blocked")],
      ["Not Run (incl. blank)", { formula: `${total}-B${executedRow}-B${executedRow + 1}-B${executedRow + 2}` }],
      ["Executed %", { formula: `IF(${total}=0,0,(B${executedRow}+B${executedRow + 1}+B${executedRow + 2})/${total})` }],
    ],
    (row, label) => {
      const colours: Record<string, string> = { Pass: "FFC6EFCE", Fail: "FFFFC7CE", Blocked: "FFFFEB9C" };
      if (colours[label]) ws.getCell(`A${row}`).fill = fill(colours[label]);
      if (label === "Executed %") ws.getCell(`B${row}`).numFmt = "0%";
    },
  );
  r++;
  ws.getCell(`A${r}`).value = "Fill in Actual Result and Pass/Fail on each section sheet; these counts update by themselves.";
  ws.getCell(`A${r}`).font = font({ italic: true, color: { argb: "FF646A73" } });
}

/** Build the workbook; returns the .xlsx file contents. */
export async function suiteXlsx(suite: Suite): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "QA Agent";
  wb.created = new Date(suite.createdAt);
  const used = new Set(["summary", "open questions"]);
  const summary = wb.addWorksheet("Summary");

  // Sections in the order they first appear; suites from before sections existed get one sheet.
  const order: string[] = [];
  const bySection = new Map<string, ManualCase[]>();
  for (const c of suite.cases) {
    const key = (c.section ?? "").trim() || suite.module;
    if (!bySection.has(key)) {
      bySection.set(key, []);
      order.push(key);
    }
    bySection.get(key)!.push(c);
  }
  const sections = order.map((key) => ({ name: sheetName(key, used), cases: bySection.get(key)! }));
  for (const s of sections) addCaseSheet(wb, s.name, suite.module, s.cases);
  addSummary(summary, suite, sections);

  if (suite.gaps.length) {
    const ws = wb.addWorksheet("Open Questions", { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = [
      { header: "#", width: 6 },
      { header: "Open question / gap in the documents", width: 90 },
      { header: "Answer / decision", width: 40 },
      { header: "Answered by", width: 18 },
    ];
    styleHeader(ws.getRow(1));
    suite.gaps.forEach((g, i) => {
      const row = ws.addRow([i + 1, g, "", ""]);
      row.eachCell({ includeEmpty: true }, (c) => {
        c.font = font();
        c.border = border;
        c.alignment = { vertical: "top", wrapText: true };
        if (i % 2 === 1) c.fill = fill(ALT_ROW_BG);
      });
    });
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** File name in the team's convention: <Module>_Test_Cases.xlsx */
export const suiteXlsxName = (suite: Suite) =>
  `${suite.module.replace(/[^\w -]+/g, "").trim().replace(/\s+/g, "_") || "Module"}_Test_Cases.xlsx`;
