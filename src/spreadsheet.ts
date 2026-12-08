import path from "node:path";
import ExcelJS from "exceljs";

/**
 * Reads spreadsheets (Excel workbooks, CSV, TSV) into plain rows of text, for test-case import and for
 * handing a sheet to the model as a reference document.
 */

/** Workbooks ExcelJS can open (Office Open XML; macros and templates included). */
export const WORKBOOK_EXTS = [".xlsx", ".xlsm", ".xltx", ".xltm"];
/** Delimited text exported from Excel or other tools. */
export const DELIMITED_EXTS = [".csv", ".tsv"];
/** Spreadsheet formats we recognise but cannot open: the user is asked to re-save them. */
export const LEGACY_EXTS = [".xls", ".xlsb", ".ods", ".numbers"];

export const SPREADSHEET_EXTS = [...WORKBOOK_EXTS, ...DELIMITED_EXTS];

export interface Sheet {
  name: string;
  hidden: boolean;
  rows: string[][];
}

export function isSpreadsheet(name: string, type = ""): boolean {
  const ext = path.extname(name).toLowerCase();
  return SPREADSHEET_EXTS.includes(ext) || /spreadsheetml|ms-excel\.sheet\.macro|text\/csv|tab-separated/.test(type);
}

export function isLegacySpreadsheet(name: string, type = ""): boolean {
  const ext = path.extname(name).toLowerCase();
  if (SPREADSHEET_EXTS.includes(ext)) return false; // Windows browsers label .csv as application/vnd.ms-excel
  return LEGACY_EXTS.includes(ext) || type === "application/vnd.ms-excel" || type === "application/vnd.oasis.opendocument.spreadsheet";
}

export class UnsupportedSpreadsheet extends Error {
  constructor(name: string) {
    super(`${name}: old Excel (.xls/.xlsb) and OpenDocument (.ods) files cannot be read; open it in Excel and "Save As" .xlsx or .csv`);
  }
}

/** Every sheet of the file as rows of cell text; throws UnsupportedSpreadsheet for .xls/.ods. */
export async function readSpreadsheet(name: string, bytes: Buffer, type = ""): Promise<Sheet[]> {
  const ext = path.extname(name).toLowerCase();
  if (isLegacySpreadsheet(name, type)) throw new UnsupportedSpreadsheet(name);
  if (DELIMITED_EXTS.includes(ext) || type === "text/csv" || type === "text/tab-separated-values") {
    const text = decodeText(bytes);
    return [{ name: path.parse(name).name, hidden: false, rows: parseDelimited(text, ext === ".tsv" ? "\t" : sniffDelimiter(text)) }];
  }
  if (bytes.subarray(0, 4).toString("hex") === "d0cf11e0") throw new UnsupportedSpreadsheet(name); // .xls renamed to .xlsx
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  } catch (e) {
    throw new Error(`${name}: could not open the workbook (${(e as Error).message}). If it is password-protected, remove the password and upload it again.`);
  }
  return wb.worksheets.map((ws) => {
    const rows: string[][] = [];
    ws.eachRow({ includeEmpty: false }, (r) => {
      if (r.hidden) return;
      const cells: string[] = [];
      // Merged cells report the top-left cell's value, so a merged "Module" cell fills every row it spans.
      r.eachCell({ includeEmpty: true }, (c, n) => {
        cells[n - 1] = cellText(c);
      });
      const row = Array.from(cells, (c) => c ?? "");
      if (row.some((c) => c.trim())) rows.push(row);
    });
    return { name: ws.name, hidden: ws.state !== "visible", rows: trimColumns(rows) };
  });
}

/** Readable text of one cell: formula results, rich text, hyperlinks, dates without time zones. */
function cellText(c: ExcelJS.Cell): string {
  const v = c.value as unknown;
  if (v == null) return "";
  if (v instanceof Date) return formatDate(v);
  if (typeof v === "object") {
    const o = v as { result?: unknown; richText?: { text: string }[]; text?: unknown; hyperlink?: string; error?: string };
    if ("result" in o) return o.result instanceof Date ? formatDate(o.result) : o.result == null ? "" : String(o.result);
    if (o.richText) return o.richText.map((t) => t.text).join("");
    if (o.text !== undefined) return typeof o.text === "object" ? cellTextOf(o.text) : String(o.text);
    if (o.error) return o.error;
  }
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return c.text ?? String(v);
}

function cellTextOf(v: unknown): string {
  const o = v as { richText?: { text: string }[] };
  return o?.richText ? o.richText.map((t) => t.text).join("") : String(v ?? "");
}

/** Excel stores dates as UTC wall-clock time; show them as written. */
function formatDate(d: Date): string {
  const iso = d.toISOString();
  return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso.slice(0, 16).replace("T", " ");
}

/** Drop trailing empty columns so wide, mostly-blank sheets stay compact. */
function trimColumns(rows: string[][]): string[][] {
  let width = 0;
  for (const r of rows) for (let i = r.length - 1; i >= width; i--) if (r[i]?.trim()) width = i + 1;
  return rows.map((r) => r.slice(0, width).concat(Array(Math.max(0, width - r.length)).fill("")));
}

/** UTF-8, or UTF-16 (Excel's "Unicode Text" export), with any byte-order mark removed. */
export function decodeText(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(2)).swap16().toString("utf16le");
  return bytes.toString("utf8").replace(/^﻿/, "");
}

/** Comma, semicolon (European Excel) or tab, whichever the first line uses most outside quotes. */
function sniffDelimiter(text: string): string {
  const first = (text.split(/\r?\n/, 1)[0] ?? "").replace(/"[^"]*"/g, "");
  const count = (ch: string) => first.split(ch).length - 1;
  return [",", ";", "\t"].sort((a, b) => count(b) - count(a))[0];
}

/** RFC 4180: quoted fields may contain delimiters, newlines and doubled quotes. */
export function parseDelimited(text: string, delimiter = ","): string[][] {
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
    else if (ch === delimiter) {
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

const MAX_ROWS_PER_SHEET = 3000;
const MAX_CHARS = 400_000;

/**
 * The workbook as text the model can read: one section per sheet, a header line, then one line per row
 * with cells separated by " | ". Very large sheets are cut, with a note saying so.
 */
export function sheetsToText(fileName: string, sheets: Sheet[]): string {
  const visible = sheets.filter((s) => s.rows.length);
  const out: string[] = [`Spreadsheet ${fileName}: ${visible.length} sheet(s) with data${sheets.length > visible.length ? ` (${sheets.length - visible.length} empty sheet(s) left out)` : ""}.`];
  let chars = out[0].length;
  for (const s of visible) {
    const width = Math.max(...s.rows.map((r) => r.length));
    const head = `\n## Sheet "${s.name}"${s.hidden ? " (hidden)" : ""}: ${s.rows.length} row(s) x ${width} column(s)`;
    out.push(head);
    chars += head.length;
    const rows = s.rows.slice(0, MAX_ROWS_PER_SHEET);
    for (let i = 0; i < rows.length; i++) {
      const line = `${i === 0 ? "Header" : `R${i + 1}`}: ${rows[i].map((c) => c.replace(/\s*\r?\n\s*/g, " / ").trim()).join(" | ")}`;
      if (chars + line.length > MAX_CHARS) {
        out.push(`… (cut here: the rest of the workbook is too large to include; ${s.rows.length - i} more row(s) in this sheet)`);
        return out.join("\n");
      }
      out.push(line);
      chars += line.length + 1;
    }
    if (s.rows.length > rows.length) out.push(`… (${s.rows.length - rows.length} more row(s) in this sheet not included)`);
  }
  return out.join("\n");
}
