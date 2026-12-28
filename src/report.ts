import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "@playwright/test";
import { config } from "./config.js";
import type { RecordResult } from "./execute.js";
import type { ModelUsage } from "./ledger.js";
import type { Role } from "./models.js";

export interface ActionLog {
  tool: string;
  input: unknown;
  ok: boolean;
  error?: string;
  refused?: boolean;
}

/** One line of the step-by-step log: what the agent thought or did, and what came of it. */
export interface TimelineEntry {
  at: string;
  kind: "status" | "thought" | "action" | "evidence" | "result";
  text: string;
  ok?: boolean;
  error?: string;
  /** Page URL after the step. */
  url?: string;
  /** Screenshot after the step, relative to the report folder. */
  shot?: string;
}

export interface TestResult extends RecordResult {
  title: string;
  type: string;
  priority: string;
  steps: string[];
  expected: string;
  log: ActionLog[];
  /** Console errors and failed HTTP requests seen during the test. */
  signals: string[];
  screenshots: { label: string; file: string }[];
  durationMs: number;
  /** Everything the agent thought and did, in order (missing in reports from older versions). */
  timeline?: TimelineEntry[];
  /** Which tester ran it, and what the supervisor or auditor thought of the result. */
  tester?: Role;
  review?: {
    by: "supervisor" | "auditor" | "rule";
    verdict: "supported" | "doubtful" | "retest";
    reason: string;
    retestedBy?: Role;
    firstStatus?: RecordResult["status"];
    firstActual?: string;
  };
}

export interface RunUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface RunReport {
  feature: string;
  /** Module name for runs started from the UI. */
  module?: string;
  panel: string;
  description: string;
  baseUrl: string;
  model: string;
  startedAt: string;
  finishedAt: string;
  usage: RunUsage;
  /** Tokens and cost per agent role and model. */
  usageByModel?: ModelUsage[];
  /** Total in USD; missing when a model's price is unknown. */
  costUsd?: number;
  results: TestResult[];
  /** What the tester was asked to do, as entered. */
  inputs?: { about?: string; instructions?: string; testData?: string; allowedActions?: string[] };
  /** Reference documents the tester read, relative to the report folder. */
  documents?: { name: string; file: string }[];
  /** Uploaded files that could not be read, with the reason. */
  skippedDocuments?: string[];
  /** Run-level progress (login, documents, failures), in order. */
  events?: { at: string; text: string }[];
  /** Set when the run stopped on an error instead of finishing normally. */
  error?: string;
  /** How many test cases the run set out to execute (suite runs); fewer results means it did not finish. */
  planned?: number;
}

const SEVERITY_ORDER = ["critical", "major", "minor", "trivial"];

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Screenshot paths in the report are relative to its folder; use forward slashes for the browser. */
const href = (file: string) => file.split(path.sep).map(encodeURIComponent).join("/");

const KIND_LABEL: Record<TimelineEntry["kind"], string> = {
  status: "Status",
  thought: "Thinking",
  action: "Action",
  evidence: "Evidence",
  result: "Result",
};

const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour12: false });

/** What the tester was asked to do and which documents it read. */
function inputsHtml(report: RunReport, share = false): string {
  const i = report.inputs;
  const docs = report.documents ?? [];
  if (!i && !docs.length) return "";
  const row = (k: string, v?: string) => (v?.trim() ? `<dt>${esc(k)}</dt><dd>${esc(v.trim())}</dd>` : "");
  const docLinks = docs.map((d) => (share ? esc(d.name) : `<a href="${href(d.file)}" target="_blank">${esc(d.name)}</a>`)).join(", ");
  return `<h2>What was tested</h2><dl class="inputs">
    ${row("Module", report.module)}${row("About the module", i?.about)}${row("Workflow", i?.instructions)}${row("Test data", i?.testData)}
    ${i?.allowedActions?.length ? row("Allowed risky buttons", i.allowedActions.join(", ")) : ""}
    ${docs.length ? `<dt>Reference documents</dt><dd>${docLinks}</dd>` : ""}
    ${report.skippedDocuments?.length ? row("Documents not read", report.skippedDocuments.join("; ")) : ""}
  </dl>`;
}

function allDiscrepancies(report: RunReport) {
  return report.results
    .flatMap((r, i) => r.discrepancies.map((d) => ({ ...d, test: r.title, testIndex: i })))
    .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
}

function toCsv(report: RunReport): string {
  // A leading ' stops Excel reading page text such as "-1 accepted" or "=SUM(...)" as a formula.
  const cell = (v: unknown) => `"${String(v ?? "").replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
  const header = ["Severity", "Kind", "Title", "Test case", "Step", "Expected", "Actual", "Evidence"];
  const rows = allDiscrepancies(report).map((d) =>
    [d.severity, d.kind, d.title, d.test, d.step, d.expected, d.actual, d.evidence ?? ""].map(cell).join(","),
  );
  // Byte-order mark: Excel then reads the file as UTF-8, so ₹ and accented text show correctly.
  return "\uFEFF" + [header.join(","), ...rows].join("\r\n");
}

interface HtmlOptions {
  /** Shareable copy: screenshots embedded, no links to local files, no internal details. */
  share?: boolean;
  /** Embedded image data by report-relative path (share mode). */
  images?: Map<string, string>;
}

function toHtml(report: RunReport, opts: HtmlOptions = {}): string {
  const share = Boolean(opts.share);
  const counts = { pass: 0, fail: 0, blocked: 0 };
  for (const r of report.results) counts[r.status]++;
  const discrepancies = allDiscrepancies(report);
  const minutes = ((Date.parse(report.finishedAt) - Date.parse(report.startedAt)) / 60000).toFixed(1);
  const inputs = inputsHtml(report, share);
  const bySeverity = SEVERITY_ORDER.map((s) => [s, discrepancies.filter((d) => d.severity === s).length] as const).filter(([, n]) => n);

  /** An image: a link to the file locally, or embedded (click to enlarge) in the shareable copy. */
  const img = (file: string, cls: string, alt: string) => {
    if (!share) return `<a href="${href(file)}" target="_blank"><img class="${cls}" src="${href(file)}" alt="${esc(alt)}" loading="lazy"></a>`;
    const data = opts.images?.get(file);
    return data ? `<img class="${cls} zoom" src="${data}" alt="${esc(alt)}" title="Click to enlarge">` : "";
  };
  const evidenceFor = (testIndex: number, label: string | null) =>
    label ? report.results[testIndex].screenshots.find((s) => s.label === label)?.file : undefined;

  const unfinished = report.planned !== undefined && report.results.length < report.planned;
  const verdict = !report.results.length || (report.error && !report.results.some((r) => r.timeline?.length))
    ? ["blocked", "Run did not complete"]
    : counts.fail
      ? ["fail", unfinished ? "Failed (incomplete run)" : "Failed"]
      : unfinished
        ? ["blocked", "Incomplete"]
        : counts.blocked
          ? ["blocked", "Blocked"]
          : ["pass", "Passed"];

  const discrepancyRows = discrepancies
    .map((d) => {
      const ev = evidenceFor(d.testIndex, d.evidence);
      return `<tr>
        <td><span class="sev sev-${esc(d.severity)}">${esc(d.severity)}</span><div class="muted small">${esc(d.kind)}</div></td>
        <td><strong>${esc(d.title)}</strong><div class="muted">${esc(d.step)}</div><div class="muted small">Test: <a href="#t${d.testIndex + 1}">${esc(d.test)}</a></div></td>
        <td>${esc(d.expected)}</td>
        <td>${esc(d.actual)}</td>
        <td>${ev ? img(ev, "evidence", d.evidence ?? "evidence") : `<span class="muted small">none</span>`}</td>
      </tr>`;
    })
    .join("");

  const tests = report.results
    .map((r, i) => {
      const shots = r.screenshots
        .map((s) => `<figure>${img(s.file, "", s.label)}<figcaption>${esc(s.label)}</figcaption></figure>`)
        .join("");
      const log = r.log
        .map(
          (l) =>
            `<li class="${l.ok ? "" : "err"}"><code>${esc(l.tool)}</code> ${esc(JSON.stringify(l.input))}${
              l.ok ? "" : ` <span class="err">→ ${l.refused ? "refused: " : ""}${esc(l.error)}</span>`
            }</li>`,
        )
        .join("");
      const issues = r.discrepancies
        .map(
          (d) => `<li><span class="sev sev-${esc(d.severity)}">${esc(d.severity)}</span> <strong>${esc(d.title)}</strong>
          <dl><dt>Step</dt><dd>${esc(d.step)}</dd><dt>Expected</dt><dd>${esc(d.expected)}</dd>
          <dt>Actual</dt><dd>${esc(d.actual)}</dd>${d.evidence ? `<dt>Evidence</dt><dd>${esc(d.evidence)}</dd>` : ""}</dl></li>`,
        )
        .join("");
      const timeline = (r.timeline ?? [])
        .map((t, n) => {
          const outcome =
            t.kind === "action"
              ? t.ok
                ? `<span class="ok">done</span>`
                : `<span class="err">${esc(t.error ?? "failed")}</span>`
              : t.kind === "result"
                ? `<span class="status status-${esc(r.status)}">${esc(r.status)}</span>`
                : "";
          return `<tr class="k-${t.kind}"><td class="muted">${n + 1}</td><td class="muted nowrap">${esc(clock(t.at))}</td>
            <td><span class="kind">${esc(KIND_LABEL[t.kind])}</span> ${esc(t.text)}</td><td>${outcome}</td>
            <td class="url">${t.url ? esc(t.url.replace(report.baseUrl, "") || "/") : ""}</td><td>${t.shot ? img(t.shot, "thumb", `step ${n + 1}`) : ""}</td></tr>`;
        })
        .join("");
      return `<section class="test" id="t${i + 1}">
        <h3><span class="status status-${r.status}">${r.status}</span> ${i + 1}. ${esc(r.title)}</h3>
        <p class="muted">${esc(r.type)} · ${esc(r.priority)} priority · ${(r.durationMs / 1000).toFixed(0)}s</p>
        <div class="grid">
          <div><h4>Steps</h4><ol>${r.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></div>
          <div><h4>Expected</h4><p>${esc(r.expected)}</p><h4>Actual</h4><p>${esc(r.actual)}</p></div>
        </div>
        ${share || !r.review ? "" : `<p class="muted small">${esc(r.review.by === "rule" ? "Automatic check" : `Checked by the ${r.review.by}`)}: <strong>${esc(r.review.verdict)}</strong>. ${esc(r.review.reason)}${r.review.retestedBy ? ` Retested by the ${esc(r.review.retestedBy)} tester (first run: ${esc(r.review.firstStatus)}).` : ""}</p>`}
        ${issues ? `<h4>Discrepancies</h4><ul class="issues">${issues}</ul>` : ""}
        ${r.signals.length ? `<details ${share ? "open" : ""}><summary>Console / network errors (${r.signals.length})</summary><ul>${r.signals.map((s) => `<li><code>${esc(s)}</code></li>`).join("")}</ul></details>` : ""}
        ${timeline ? `<details open class="timeline"><summary>Step-by-step log (${r.timeline!.length} entries)</summary><div class="table-wrap"><table>
          <thead><tr><th>#</th><th>Time</th><th>What the agent did</th><th>Outcome</th><th>Page</th><th>Screen</th></tr></thead><tbody>${timeline}</tbody></table></div></details>` : ""}
        ${share ? "" : `<details><summary>Actions taken (${r.log.length})</summary><ol class="log">${log}</ol></details>`}
        ${shots ? `<h4>Screenshots</h4><div class="shots">${shots}</div>` : ""}
      </section>`;
    })
    .join("");

  const links = share
    ? `<button type="button" onclick="print()">Print / Save as PDF</button>`
    : `<a href="report.pdf" target="_blank">PDF</a> · <a href="report-share.html" target="_blank">Shareable HTML</a> · <a href="activity.log" target="_blank">Activity log</a> · <a href="results.json" target="_blank">Raw data</a> · <button type="button" onclick="print()">Print</button>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>QA report: ${esc(report.feature)}</title>
<style>
:root{--bg:#fff;--fg:#1d1d1f;--muted:#6e6e73;--line:#e3e3e8;--card:#f6f6f8;--pass:#1a7f37;--fail:#c62828;--blocked:#9a6700;--crit:#b71c1c;--major:#e65100;--minor:#8a6d00;--trivial:#5f6368}
@media screen and (prefers-color-scheme:dark){:root{--bg:#141416;--fg:#ececf1;--muted:#a1a1aa;--line:#2c2c31;--card:#1d1d21;--pass:#4ac26b;--fail:#ff6b6b;--blocked:#e3b341;--crit:#ff6b6b;--major:#ffa657;--minor:#e3b341;--trivial:#a1a1aa}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1200px;margin:0 auto;padding:24px 16px 64px}h1{margin:0 0 4px;font-size:24px}h2{margin:32px 0 12px;font-size:18px}h3{margin:0 0 4px;font-size:16px}h4{margin:12px 0 4px;font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.muted{color:var(--muted)}.small{font-size:12px}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin-top:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}.card b{display:block;font-size:24px}
.table-wrap{overflow-x:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;vertical-align:top;padding:8px;border-bottom:1px solid var(--line)}th{font-size:12px;color:var(--muted)}
.sev,.status{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;font-weight:600;text-transform:uppercase;border:1px solid currentColor}
.sev-critical{color:var(--crit)}.sev-major{color:var(--major)}.sev-minor{color:var(--minor)}.sev-trivial{color:var(--trivial)}
.status-pass{color:var(--pass)}.status-fail{color:var(--fail)}.status-blocked{color:var(--blocked)}
.test{border:1px solid var(--line);border-radius:12px;padding:16px;margin:16px 0}.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media (max-width:700px){.grid{grid-template-columns:1fr}}
.issues{padding-left:18px}.issues li{margin-bottom:10px}dl{display:grid;grid-template-columns:80px 1fr;gap:2px 8px;margin:6px 0}dt{color:var(--muted)}dd{margin:0}
details{margin-top:10px}summary{cursor:pointer;color:var(--muted)}.log{font-size:12px}.log code,li code{font-size:12px;word-break:break-all}.err{color:var(--fail)}
.shots{display:flex;flex-wrap:wrap;gap:10px;margin-top:8px}figure{margin:0;width:220px}figure img{width:100%;height:140px;object-fit:cover;object-position:top;border:1px solid var(--line);border-radius:6px}figcaption{font-size:12px;color:var(--muted)}
a{color:inherit}
.head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap}.head button{font:inherit;padding:4px 10px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}
.banner{border:1px solid var(--fail);color:var(--fail);border-radius:8px;padding:8px 12px}
.summary{border:1px solid var(--line);border-left:4px solid currentColor;border-radius:10px;padding:12px 16px;margin-top:16px}.summary p{margin:4px 0;color:var(--fg)}.summary .big{font-size:20px;font-weight:700}
.inputs{display:grid;grid-template-columns:160px 1fr;gap:6px 12px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-top:12px}.inputs dt{color:var(--muted)}.inputs dd{margin:0;white-space:pre-wrap}
.timeline table{font-size:13px}.timeline td{padding:6px}.nowrap{white-space:nowrap}.url{font-size:12px;color:var(--muted);overflow-wrap:anywhere;min-width:110px;max-width:220px}
.kind{display:inline-block;min-width:64px;font-size:11px;font-weight:700;text-transform:uppercase;color:var(--muted)}.k-thought td:nth-child(3){font-style:italic;color:var(--muted)}.k-result td{font-weight:600}
.thumb{width:120px;height:75px;object-fit:cover;object-position:top;border:1px solid var(--line);border-radius:4px}.ok{color:var(--pass)}
.evidence{width:180px;max-height:120px;object-fit:cover;object-position:top;border:1px solid var(--line);border-radius:4px}
.zoom{cursor:zoom-in}#lb{position:fixed;inset:0;background:rgba(0,0,0,.85);display:grid;place-items:center;z-index:9;cursor:zoom-out}#lb[hidden]{display:none}#lb img{max-width:96vw;max-height:96vh;background:#fff}
footer{margin-top:32px;padding-top:12px;border-top:1px solid var(--line);font-size:12px;color:var(--muted)}
@media print{.noprint{display:none}main{max-width:none;padding:0}h2{break-after:avoid}tr,.summary,.cards,figure{break-inside:avoid}.thumb{width:90px;height:56px}.evidence{width:140px}a{text-decoration:none}}
</style>
<script>addEventListener("beforeprint",()=>document.querySelectorAll("details").forEach(d=>d.open=true))</script>
</head><body><main>
<div class="head"><h1>QA report: ${esc(report.feature)}</h1><div class="noprint">${links}</div></div>
<p class="muted">${esc(report.panel)} panel · ${esc(report.baseUrl)} · ${esc(longDate(report.startedAt))} · ${minutes} min</p>
<section class="summary status-${verdict[0]}">
  <p class="big">Overall: ${esc(verdict[1])}</p>
  <p>${unfinished ? `${report.results.length} of ${report.planned} planned test(s) run` : `${report.results.length} test(s) run`}: ${counts.pass} passed, ${counts.fail} failed, ${counts.blocked} blocked.
  ${discrepancies.length ? `${discrepancies.length} discrepancy/ies found (${bySeverity.map(([s, n]) => `${n} ${s}`).join(", ")}).` : "No discrepancies found."}</p>
  ${report.results.length === 1 ? `<p>${esc(report.results[0].actual)}</p>` : ""}
</section>
${report.error ? `<p class="banner">The run stopped early: ${esc(report.error)}</p>` : ""}
${inputs ? "" : `<p>${esc(report.description)}</p>`}
${inputs}
<div class="cards">
  <div class="card"><span class="muted">Tests run</span><b>${report.results.length}</b></div>
  <div class="card"><span class="muted">Passed</span><b class="status-pass">${counts.pass}</b></div>
  <div class="card"><span class="muted">Failed</span><b class="status-fail">${counts.fail}</b></div>
  <div class="card"><span class="muted">Blocked</span><b class="status-blocked">${counts.blocked}</b></div>
  <div class="card"><span class="muted">Discrepancies</span><b>${discrepancies.length}</b></div>
</div>
<h2>Discrepancies</h2>
${discrepancies.length ? `<div class="table-wrap"><table><thead><tr><th>Severity</th><th>Issue</th><th>Expected</th><th>Actual</th><th>Evidence</th></tr></thead><tbody>${discrepancyRows}</tbody></table></div>` : `<p class="muted">None found.</p>`}
<h2>Test cases</h2>
${tests}
${report.events?.length ? `<h2>Run log</h2><ol class="log">${report.events.map((e) => `<li><span class="muted">${esc(clock(e.at))}</span> ${esc(e.text)}</li>`).join("")}</ol>` : ""}
<footer>Tested by QA Agent (AI tester, ${esc(report.model)}) on ${esc(longDate(report.startedAt))}. Findings come from an AI tester; confirm each one before filing a bug.${
    share ? "" : `<br>Tokens: ${report.usage.input.toLocaleString()} input, ${report.usage.cacheRead.toLocaleString()} cache read, ${report.usage.cacheWrite.toLocaleString()} cache write, ${report.usage.output.toLocaleString()} output.${report.costUsd === undefined ? "" : ` Estimated AI cost: $${report.costUsd.toFixed(2)}.`}${(report.usageByModel ?? []).map((m) => `<br>${esc(m.role)}: ${esc(m.model)}, ${m.calls} call(s), $${m.usd.toFixed(3)}`).join("")}`
  }</footer>
</main>
${share ? `<div id="lb" hidden><img alt=""></div>
<script>document.addEventListener("click",function(e){var lb=document.getElementById("lb");if(e.target.closest("#lb")){lb.hidden=true;return}var i=e.target.closest("img.zoom");if(!i)return;lb.querySelector("img").src=i.src;lb.hidden=false});document.addEventListener("keydown",function(e){if(e.key==="Escape")document.getElementById("lb").hidden=true})</script>` : ""}
</body></html>`;
}

const longDate = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

const MIME: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };

/** Every screenshot the report shows, read into data URIs so the shareable copy needs no other files. */
async function embedImages(outDir: string, report: RunReport): Promise<Map<string, string>> {
  const files = new Set<string>();
  for (const r of report.results) {
    for (const s of r.screenshots) files.add(s.file);
    for (const t of r.timeline ?? []) if (t.shot) files.add(t.shot);
  }
  const out = new Map<string, string>();
  for (const f of files) {
    const data = await fs.readFile(path.join(outDir, f)).catch(() => undefined);
    if (data) out.set(f, `data:${MIME[path.extname(f).toLowerCase()] ?? "image/jpeg"};base64,${data.toString("base64")}`);
  }
  return out;
}

/** A file name people can recognise when the report is sent around. */
export function shareName(report: Pick<RunReport, "feature" | "module" | "panel" | "startedAt">, ext: string): string {
  const what = (report.module || report.feature).replace(/[^\w -]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 50) || "run";
  const d = new Date(report.startedAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `QA Report - ${what} - ${report.panel} - ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}.${ext}`;
}

/**
 * Write the copies meant for other people: report-share.html (one self-contained file with every
 * screenshot embedded) and report.pdf. Works for any finished report folder, old ones included.
 */
export async function exportShareable(outDir: string): Promise<{ html: string; pdf: string }> {
  const report: RunReport = JSON.parse(await fs.readFile(path.join(outDir, "results.json"), "utf8"));
  const shareHtml = toHtml(report, { share: true, images: await embedImages(outDir, report) });
  const html = path.join(outDir, "report-share.html");
  await fs.writeFile(html, shareHtml);

  const pdf = path.join(outDir, "report.pdf");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(shareHtml, { waitUntil: "load", timeout: 60_000 });
    await page.emulateMedia({ media: "print", colorScheme: "light" });
    await page.pdf({
      path: pdf,
      format: "A4",
      printBackground: true,
      margin: { top: "14mm", bottom: "16mm", left: "10mm", right: "10mm" },
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: `<div style="font-size:8px;color:#888;width:100%;padding:0 10mm;display:flex;justify-content:space-between"><span>QA report: ${esc(report.feature).slice(0, 90)}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
    });
  } finally {
    await browser.close();
  }
  return { html, pdf };
}

/** Write report.html, discrepancies.csv and results.json into outDir, plus the shareable PDF and HTML; returns the HTML path. */
export async function writeReport(outDir: string, report: RunReport, opts: { shareable?: boolean } = {}): Promise<string> {
  // Written aside and renamed, so a crash mid-write cannot leave a half file in place of the last good one.
  const results = path.join(outDir, "results.json");
  await fs.writeFile(`${results}.tmp`, JSON.stringify(report, null, 2));
  await fs.rename(`${results}.tmp`, results);
  await fs.writeFile(path.join(outDir, "discrepancies.csv"), toCsv(report));
  const html = path.join(outDir, "report.html");
  await fs.writeFile(html, toHtml(report));
  if (opts.shareable === false) return html;
  console.log(`  report -> ${path.relative(config.paths.root, html)}`);
  try {
    const { pdf } = await exportShareable(outDir);
    console.log(`  shareable -> ${path.relative(config.paths.root, pdf)} (+ report-share.html)`);
  } catch (e) {
    // The run's own report is already saved; the shareable copies can be made later from the UI.
    console.warn(`  shareable copies not created: ${(e as Error).message.split("\n")[0]}`);
  }
  return html;
}
