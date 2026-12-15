/**
 * Turns a requirement document or test-case sheet into text Claude can read, with the QA Agent's own readers
 * (src/suites.ts toBlocks, src/case-import.ts readCaseList). No AI calls.
 *
 * Run from the project root:
 *   npx tsx .claude/skills/universal-qa-tester/scripts/read-doc.ts <file>           document text (DOCX, XLSX/XLSM, CSV, TSV, TXT, MD, HTML, JSON, PDF)
 *   npx tsx .claude/skills/universal-qa-tester/scripts/read-doc.ts <file> --cases   test cases found in a spreadsheet, as JSON
 *
 * PDFs and images can also be opened directly with Claude Code's Read tool, which sees layout and pictures;
 * use this script for PDFs only when Read cannot open them.
 */
import fs from "node:fs";
import path from "node:path";
import { extractText, getDocumentProxy } from "unpdf";
import { readCaseList } from "../../../../src/case-import.js";
import { toBlocks, type Upload } from "../../../../src/suites.js";

const MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".txt": "text/plain",
  ".md": "text/markdown",
};

async function main() {
  const [file, flag] = process.argv.slice(2);
  if (!file) throw new Error("Usage: read-doc.ts <file> [--cases]");
  const bytes = fs.readFileSync(file);
  const name = path.basename(file);
  const upload: Upload = { name, type: MIME[path.extname(name).toLowerCase()] ?? "", data: bytes.toString("base64") };

  if (flag === "--cases") {
    const cases = await readCaseList(upload);
    if (!cases) throw new Error(`${name} does not look like a test-case sheet (no ID/Title plus Steps/Expected columns found).`);
    console.log(JSON.stringify(cases, null, 2));
    console.error(`${cases.length} test case(s) read from ${name}.`);
    return;
  }

  const { blocks, skipped } = await toBlocks([upload]);
  for (const s of skipped) console.error(`Skipped ${s}`);
  for (const b of blocks) {
    if (b.type === "text") console.log(b.text);
    else if (b.type === "image") console.log(`(image: open ${path.resolve(file)} with the Read tool to look at it)`);
    else if (b.text !== undefined) console.log(`<document title="${b.title}">\n${b.text}\n</document>`);
    else if (b.pdfBase64) {
      const pdf = await getDocumentProxy(new Uint8Array(bytes));
      const { text } = await extractText(pdf, { mergePages: true });
      console.log(`<document title="${b.title}">\n${String(text).trim() || "(no extractable text; the PDF may be scanned images, open it with the Read tool)"}\n</document>`);
    }
  }
}

main().catch((e) => {
  console.error(`ERROR: ${(e as Error).message}`);
  process.exit(1);
});
