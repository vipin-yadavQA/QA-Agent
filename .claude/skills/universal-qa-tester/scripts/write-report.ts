/**
 * Builds the QA Agent's discrepancy report from a run folder with the project's own report writer
 * (src/report.ts writeReport), then adds what the skill needs on top, without changing src/report.ts:
 *  - every step of every case with its screenshot, merged from the logs browser.ts writes (timeline/NN.jsonl)
 *  - a "Discrepancy details" section: one card per discrepancy with steps to reproduce, page, test data,
 *    expected vs actual, impact, console/network errors and a large evidence screenshot
 *  - "Exit criteria": release readiness against the team's bar (default: at least 95% of executed cases pass,
 *    no open critical or major bug, every high-priority case executed). Override the pass bar with
 *    "exitCriteria": {"minPassPercent": 90} in results.json.
 *    Core business functions gate: a case with "core": true in results.json is a basic business function
 *    (for example "show my pending orders"). If any core case fails, the run is FAILED whatever the pass
 *    percentage, and a blocked core case means readiness is not met.
 *  - "Blocked test cases": each blocked case with the reason it could not run
 *  - "Download HTML report" / "Download PDF" buttons
 *  - report.pdf rebuilt from the final shareable HTML
 *  - a light shareable file (lighten-report.ts): smaller screenshots, each stored once, set only as they
 *    scroll into view, so a run with hundreds of screenshots still opens without freezing the browser
 * No AI calls.
 *
 * Run from the project root:
 *   npx tsx .claude/skills/universal-qa-tester/scripts/write-report.ts <runDir>
 *
 * <runDir>/results.json is written by Claude during the run (shape: references/bug-reporting.md).
 * Paths in it are relative to <runDir>.
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";
import { shareName, writeReport, type RunReport, type TestResult, type TimelineEntry } from "../../../../src/report.js";
import { lazyLocal, lightenHtml } from "./lighten-report.js";

const SEVERITIES = ["critical", "major", "minor", "trivial"];
const KINDS = ["bug", "assumption", "ux", "data"];
/** "not-a-bug": set by apply-review.ts when the QA engineer rejected every finding of a case (neither pass nor fail). */
const STATUSES = ["pass", "fail", "blocked", "not-a-bug"];
/** Default minimum pass rate for the exit criteria (pass ÷ (pass + fail); blocked and not-a-bug not counted). */
const MIN_PASS_PERCENT = 95;
/**
 * Typical industry pass-rate benchmarks by module type (references/exit-benchmarks.md). Commonly used exit
 * targets, not a formal standard: shown next to the team's own pass mark for comparison only.
 * The first match on the module/feature name wins; override with "exitCriteria": {"category": "<key>"}.
 */
const BENCHMARKS = [
  { key: "security", label: "Security, login and permissions", min: 100, match: /secur|auth|login|sign.?in|permission|role|access control|password|otp/i, why: "a single failure can expose data or accounts" },
  { key: "payments", label: "Payments, pricing and billing", min: 98, match: /payment|checkout|invoice|billing|wallet|refund|pricing|price|tax/i, why: "money and legal records" },
  { key: "ai", label: "AI chatbot and assistant features", min: 90, match: /\bai\b|chat ?bot|assistant|llm|copilot|genai|recommend/i, why: "answers are non-deterministic, so some variation is accepted" },
  { key: "transactional", label: "Core business flows (orders, quotes, approvals)", min: 95, match: /order|approval|quote|rfq|shipment|cart|onboard|registration|catalog|product|supplier|buyer|admin/i, why: "main revenue path for users" },
  { key: "ui", label: "UI, content and reporting", min: 90, match: /\bui\b|layout|design|dashboard|report|content|accessib|look/i, why: "cosmetic issues rarely block release" },
  { key: "general", label: "General functional module", min: 95, match: /.*/, why: "common default exit target" },
];
const KIND_TEXT: Record<string, string> = {
  bug: "Bug: the application does not match the specification",
  assumption: "Assumption mismatch: the expected result was an assumption; a person must decide which behaviour is right",
  ux: "Usability: confusing or awkward, not against the specification",
  data: "Data: wrong or suspicious data rather than logic",
};

/** Extra detail fields a discrepancy may carry (rendered by this script; src/report.ts ignores them). */
interface Detail {
  title: string;
  severity: string;
  kind: string;
  step: string;
  expected: string;
  actual: string;
  evidence: string | null;
  details?: string;
  stepsToReproduce?: string[];
  impact?: string;
  reproducibility?: string;
  suggestion?: string;
  url?: string;
  extraEvidence?: string[];
}

type LoggedEntry = TimelineEntry & { label?: string; signals?: string[] };

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const href = (file: string) => file.split(/[\\/]/).map(encodeURIComponent).join("/");
const pad = (n: number) => String(n).padStart(2, "0");
const MIME: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };

function readTimeline(outDir: string, caseN: number): LoggedEntry[] {
  const file = path.join(outDir, "timeline", `${pad(caseN)}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as LoggedEntry];
      } catch {
        return [];
      }
    });
}

async function main() {
  const dir = process.argv[2];
  if (!dir) throw new Error("Usage: write-report.ts <runDir>");
  const outDir = path.resolve(dir);
  const raw = JSON.parse(fs.readFileSync(path.join(outDir, "results.json"), "utf8")) as Omit<Partial<RunReport>, "results"> & { results?: (Partial<TestResult> & { case?: number })[] };
  if (!Array.isArray(raw.results) || !raw.results.length) throw new Error("results.json has no results yet.");

  const warnings: string[] = [];
  const now = new Date().toISOString();
  const logged: LoggedEntry[][] = [];

  // A results.json rewritten by an older version of this script: no case numbers, timelines embedded.
  const legacy = raw.results.every((r) => r.case == null) && raw.results.some((r) => r.timeline?.length);
  const results: (TestResult & { case?: number })[] = raw.results.map((r, i) => {
    const where = r.title || `result ${i + 1}`;
    if (!r.status || !STATUSES.includes(r.status)) throw new Error(`${where}: status must be pass, fail, blocked or not-a-bug`);
    for (const d of r.discrepancies ?? []) {
      if (!SEVERITIES.includes(d.severity)) throw new Error(`${where}: discrepancy "${d.title}" has severity "${d.severity}" (use ${SEVERITIES.join(", ")})`);
      if (!KINDS.includes(d.kind)) throw new Error(`${where}: discrepancy "${d.title}" has kind "${d.kind}" (use ${KINDS.join(", ")})`);
    }

    // Steps logged automatically by browser.ts for this case.
    // Results written before the case number was kept have no "case" but carry their timeline: never guess their
    // step log from the list position (a subset run numbers cases by TC id, so position N is another case's log).
    const known = typeof r.case === "number" || (!legacy && !r.timeline?.length);
    const caseN = r.case ?? i + 1;
    const entries = known ? readTimeline(outDir, caseN) : [];
    // Discrepancy cards read pages and reproduction steps from the log; an old result's embedded timeline serves.
    logged.push(entries.length ? entries : ((r.timeline ?? []) as LoggedEntry[]));
    // The step log from browser.ts is the source of truth when it exists (it reflects a case redone after an
    // earlier report); a timeline in results.json is used only for cases run without browser.ts.
    let timeline: TimelineEntry[] = entries.length
      ? entries.map(({ label: _l, signals: _s, ...t }) => t)
      : (r.timeline ?? []);
    if (timeline.length && !timeline.some((t) => t.kind === "result")) {
      const last = [...timeline].reverse().find((t) => t.shot);
      timeline = [
        ...timeline,
        {
          at: timeline[timeline.length - 1].at,
          kind: "result",
          text: `${r.status.toUpperCase()}: ${r.actual ?? ""}${r.discrepancies?.length ? ` (${r.discrepancies.length} discrepancy/ies)` : ""}`,
          shot: last?.shot,
        },
      ];
    }
    if (!timeline.length && known) warnings.push(`${where}: no step log found (timeline/${pad(caseN)}.jsonl); was "browser.ts case --n ${caseN}" run before its steps?`);

    // Evidence screenshots: those listed in results.json plus every one taken with browser.ts screenshot.
    const ownShots = `screenshots/${pad(caseN)}/`;
    const screenshots = (r.screenshots ?? [])
      .map((s) => ({ label: s.label, file: path.isAbsolute(s.file) ? path.relative(outDir, s.file) : s.file }))
      // Evidence of a case redone with "case --restart" was deleted on purpose; drop it instead of warning.
      .filter((s) => fs.existsSync(path.join(outDir, s.file)) || !s.file.replace(/\\/g, "/").startsWith(ownShots));
    for (const e of entries) {
      if (e.kind === "evidence" && e.shot && !screenshots.some((s) => s.file.replace(/\\/g, "/") === e.shot)) screenshots.push({ label: e.label ?? e.text, file: e.shot });
    }
    for (const s of screenshots) if (!fs.existsSync(path.join(outDir, s.file))) warnings.push(`${where}: screenshot not found: ${s.file}`);
    for (const d of r.discrepancies ?? []) {
      if (d.evidence && !screenshots.some((s) => s.label === d.evidence)) warnings.push(`${where}: discrepancy "${d.title}" names evidence "${d.evidence}", but no screenshot has that label`);
    }

    const signals = entries.length ? [...new Set(entries.flatMap((e) => e.signals ?? []))] : (r.signals ?? []);
    const times = timeline.map((t) => Date.parse(t.at)).filter((n) => !Number.isNaN(n));
    return {
      // Kept in results.json so a later report run still links this result to its own step log.
      ...(known ? { case: caseN } : {}),
      ...((r as { core?: boolean }).core ? { core: true } : {}),
      title: r.title ?? `Case ${i + 1}`,
      type: r.type ?? "positive",
      priority: r.priority ?? "medium",
      steps: r.steps ?? [],
      expected: r.expected ?? "",
      status: r.status,
      actual: r.actual ?? "",
      discrepancies: (r.discrepancies ?? []).map((d) => ({ ...d, evidence: d.evidence ?? null })),
      dataUsed: r.dataUsed,
      log: r.log ?? [],
      signals,
      screenshots,
      durationMs: r.durationMs ?? (times.length > 1 ? Math.max(...times) - Math.min(...times) : 0),
      timeline,
    };
  });

  const allTimes = results.flatMap((r) => (r.timeline ?? []).map((t) => t.at)).sort();
  const report: RunReport = {
    feature: raw.feature ?? raw.module ?? "QA run",
    module: raw.module,
    panel: raw.panel ?? "admin",
    description: raw.description ?? "",
    baseUrl: raw.baseUrl ?? "",
    model: raw.model ?? "Claude Code (subscription)",
    startedAt: raw.startedAt ?? allTimes[0] ?? now,
    finishedAt: raw.finishedAt ?? allTimes[allTimes.length - 1] ?? now,
    usage: raw.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    results,
    inputs: raw.inputs,
    documents: raw.documents,
    skippedDocuments: raw.skippedDocuments,
    events: raw.events,
    error: raw.error,
  };

  // Base report from the project's writer (report.html, report-share.html, report.pdf, CSV, JSON).
  const ec = (raw as { exitCriteria?: { minPassPercent?: number; category?: string } }).exitCriteria;
  const minPass = Number(ec?.minPassPercent ?? MIN_PASS_PERCENT);
  const exit = exitCriteria(report, minPass, ec?.category);
  const html = await writeReport(outDir, report, { shareable: false });
  const htmlName = shareName(report, "html");
  const pdfName = shareName(report, "pdf");

  // Excel-safe CSV: a byte-order mark so ₹ and accented text show correctly, and a leading ' on cells that start
  // with = + - @ so page text such as "-1 accepted" is never read as a formula.
  const csvFile = path.join(outDir, "discrepancies.csv");
  const csv = fs.readFileSync(csvFile, "utf8").replace(/^\uFEFF/, "");
  fs.writeFileSync(csvFile, "\uFEFF" + csv.replace(/(^|,)"([=+\-@])/gm, `$1"'$2`));

  // Add the skill's sections to both copies.
  const local = fs.readFileSync(html, "utf8");
  fs.writeFileSync(html, lazyLocal(enhance(local, report, logged, outDir, false, htmlName, pdfName, exit)));
  const shareFile = path.join(outDir, "report-share.html");
  const sharedBase = await shareHtml(outDir, report);
  const shared = enhance(sharedBase, report, logged, outDir, true, htmlName, pdfName, exit);
  // Smaller screenshots, each stored once, set only as they scroll into view: opens fast in any browser.
  const light = await lightenHtml(shared);
  fs.writeFileSync(shareFile, light.lazy);
  console.log(`LIGHT   report-share.html ${(light.before / 1e6).toFixed(1)} MB -> ${(light.after / 1e6).toFixed(1)} MB (${light.images} images, loaded on scroll)`);
  await pdf(light.eager, path.join(outDir, "report.pdf"), report.feature);

  for (const w of warnings) console.log(`WARNING ${w}`);
  const files = ["report-share.html", "report.pdf", "report.html", "discrepancies.csv", "results.json", "activity.log"].map((f) => path.join(outDir, f));
  for (const f of files) console.log(`${fs.existsSync(f) ? "WROTE  " : "MISSING"} ${f}`);
  console.log(`Share these: "${pdfName}" (report.pdf) and "${htmlName}" (report-share.html, has a Download button).`);
  const counts = Object.fromEntries(STATUSES.map((s) => [s, results.filter((r) => r.status === s).length]));
  const bugs = results.reduce((n, r) => n + r.discrepancies.length, 0);
  const steps = results.reduce((n, r) => n + (r.timeline ?? []).filter((t) => t.kind === "action").length, 0);
  console.log(`${results.length} case(s): ${counts.pass} pass, ${counts.fail} fail, ${counts.blocked} blocked${counts["not-a-bug"] ? `, ${counts["not-a-bug"]} not a bug (reviewed)` : ""}; ${bugs} discrepancy/ies; ${steps} logged step(s) with screenshots.`);
  const bd = exit.score.rate - exit.bench.min;
  console.log(`Industry benchmark (${exit.bench.label}): ${exit.bench.min}%; this run ${exit.score.rate.toFixed(1)}%: ${bd >= 0 ? "meets" : "below"} it (${bd >= 0 ? "+" : ""}${bd.toFixed(1)} points).`);
  if (!exit.core.total) console.log(`WARNING no case is marked "core": true; the core business functions gate cannot catch a failed basic question.`);
  else console.log(`Core business functions: ${exit.core.pass} of ${exit.core.total} passed${exit.core.failed.length ? `; FAILED: ${exit.core.failed.map((f) => f.title.split(":")[0]).join(", ")}` : ""}${exit.core.blocked.length ? `; blocked: ${exit.core.blocked.map((f) => f.title.split(":")[0]).join(", ")}` : ""}.`);
  console.log(`Exit criteria: ${exit.met ? "MET" : "NOT MET"}. ${exit.rows.map((r) => `${r.name}: ${r.actual} (${r.ok ? "met" : "not met"})`).join("; ")}.`);
}

interface Bench { key: string; label: string; min: number; why: string }
interface Core { total: number; pass: number; failed: { i: number; title: string }[]; blocked: { i: number; title: string }[] }
interface Exit { bench: Bench; core: Core; met: boolean; rows: { name: string; target: string; actual: string; ok: boolean }[]; score: { pass: number; of: number; rate: number; min: number } }

/** Release readiness. Pass rate = pass ÷ (pass + fail): blocked and not-a-bug cases are neither. */
function exitCriteria(report: RunReport, minPass: number, category?: string): Exit {
  const name = `${report.module ?? ""} ${report.feature ?? ""}`;
  const b = BENCHMARKS.find((x) => x.key === category) ?? BENCHMARKS.find((x) => x.match.test(name))!;
  const bench = { key: b.key, label: b.label, min: b.min, why: b.why };
  // Core business functions: a basic business question that fails sinks the run, whatever the percentage.
  const isCore = (r: TestResult) => Boolean((r as { core?: boolean }).core);
  const coreList = report.results.map((r, i) => ({ r, i })).filter(({ r }) => isCore(r));
  const core: Core = {
    total: coreList.length,
    pass: coreList.filter(({ r }) => r.status === "pass" || (r.status as string) === "not-a-bug").length,
    failed: coreList.filter(({ r }) => r.status === "fail").map(({ r, i }) => ({ i, title: r.title })),
    blocked: coreList.filter(({ r }) => r.status === "blocked").map(({ r, i }) => ({ i, title: r.title })),
  };
  const n = (s: string) => report.results.filter((r) => (r.status as string) === s).length;
  const pass = n("pass"), fail = n("fail");
  const rate = pass + fail ? (pass / (pass + fail)) * 100 : 0;
  const all = report.results.flatMap((r) => r.discrepancies);
  const crit = all.filter((d) => d.severity === "critical").length, major = all.filter((d) => d.severity === "major").length;
  const high = report.results.filter((r) => r.priority === "high" || r.priority === "critical");
  const highBlocked = high.filter((r) => r.status === "blocked").length;
  const rows = [
    {
      name: "Core business functions (basic questions the module exists for)",
      target: "all pass (0 failed, 0 blocked)",
      actual: core.total ? `${core.pass} of ${core.total} passed, ${core.failed.length} failed, ${core.blocked.length} blocked` : "no case marked core",
      ok: core.failed.length === 0 && core.blocked.length === 0,
    },
    { name: "Pass rate of executed cases", target: `at least ${minPass}%`, actual: pass + fail ? `${rate.toFixed(1)}% (${pass} of ${pass + fail} passed)` : "no case executed", ok: pass + fail > 0 && rate >= minPass },
    { name: "Open critical or major bugs", target: "0", actual: `${crit + major} (${crit} critical, ${major} major)`, ok: crit + major === 0 },
    { name: "High-priority cases executed", target: "all (0 blocked)", actual: `${high.length - highBlocked} of ${high.length} executed, ${highBlocked} blocked`, ok: highBlocked === 0 },
  ];
  return { bench, core, met: rows.every((r) => r.ok), rows, score: { pass, of: pass + fail, rate, min: minPass } };
}

/** The project's own shareable HTML (screenshots embedded), produced by src/report.ts exportShareable. */
async function shareHtml(outDir: string, report: RunReport): Promise<string> {
  const { exportShareable } = await import("../../../../src/report.js");
  // exportShareable also renders a PDF; it is replaced below by one made from the final HTML.
  await exportShareable(outDir);
  return fs.readFileSync(path.join(outDir, "report-share.html"), "utf8");
}

function imageSrc(outDir: string, file: string, share: boolean): string | undefined {
  if (!share) return href(file);
  const data = fs.existsSync(path.join(outDir, file)) ? fs.readFileSync(path.join(outDir, file)) : undefined;
  return data ? `data:${MIME[path.extname(file).toLowerCase()] ?? "image/jpeg"};base64,${data.toString("base64")}` : undefined;
}

function enhance(doc: string, report: RunReport, logged: LoggedEntry[][], outDir: string, share: boolean, htmlName: string, pdfName: string, exit: Exit): string {
  const css = `<style>
.thumb{width:220px!important;height:138px!important}
.dlbar{display:inline-flex;gap:8px;margin-right:10px}.head .dl,.dl{display:inline-block;font:inherit;font-weight:600;padding:5px 12px;border-radius:6px;border:1px solid #1f3864!important;background:#1f3864!important;color:#fff!important;text-decoration:none;cursor:pointer;opacity:1}.head .dl:hover{background:#2c4f8c!important}
.dd{border:1px solid var(--line);border-left:5px solid currentColor;border-radius:12px;padding:16px;margin:16px 0;break-inside:avoid-page}
.dd.sev-critical{color:var(--crit)}.dd.sev-major{color:var(--major)}.dd.sev-minor{color:var(--minor)}.dd.sev-trivial{color:var(--trivial)}
.dd>*{color:var(--fg)}.dd h3{margin-bottom:10px}.ddt th{width:190px;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.03em}.ddt td{white-space:pre-wrap}.ddt ol,.ddt ul{margin:0;padding-left:20px;white-space:normal}
.ddshots{display:flex;flex-direction:column;gap:12px;margin-top:12px}.ddshot{margin:0;width:100%}.ddshot img{display:block;width:100%;height:auto;border:1px solid var(--line);border-radius:6px;background:#fff}
.status-not-a-bug{color:#4b5f86}
.exit{border:1px solid var(--line);border-left:6px solid var(--fail);border-radius:12px;padding:12px 16px;margin:16px 0}.exit.met{border-left-color:var(--pass)}
.exit .big{margin:0 0 8px}
.exit-top{display:flex;gap:28px;align-items:center;flex-wrap:wrap;margin-bottom:12px}.exit-top>div:not(.score){flex:1 1 320px}
.score{--c:var(--fail);width:190px;height:190px;border-radius:50%;flex:none;display:grid;place-items:center;background:conic-gradient(var(--c) calc(var(--p)*1%),var(--line) 0);-webkit-print-color-adjust:exact;print-color-adjust:exact}
.score.pass{--c:var(--pass)}.score .in{width:152px;height:152px;border-radius:50%;background:var(--bg);border:3px solid var(--c);display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;line-height:1.1}
.score .pct{font-size:34px;font-weight:800;color:var(--c)}.score .frac{font-size:17px;font-weight:700;margin-top:4px}.score .word{font-size:17px;font-weight:800;letter-spacing:.12em;color:var(--c);margin-top:6px;border-top:2px solid var(--c);padding-top:4px}
.bench{margin:6px 0 4px;width:auto}
.corefail{border:1px solid var(--fail);background:rgba(198,40,40,.06);border-radius:8px;padding:8px 12px;margin:6px 0 10px}.corefail ul{margin:4px 0 6px;padding-left:20px}.bench th,.bench td{padding:4px 12px 4px 0;text-align:left}
.score .mark{font-size:11px;color:var(--muted);margin-top:2px}.ok{color:var(--pass);font-weight:700}.nok{color:var(--fail);font-weight:700}.exit th{text-align:left}
@media print{.thumb{width:150px!important;height:94px!important}.ddshot img{max-height:240mm;width:auto;max-width:100%;object-fit:contain}.dlbar{display:none}}
</style>`;

  const discrepancies = report.results.flatMap((r, i) => r.discrepancies.map((d) => ({ d: d as unknown as Detail, r, i })));
  discrepancies.sort((a, b) => SEVERITIES.indexOf(a.d.severity) - SEVERITIES.indexOf(b.d.severity));

  const cards = discrepancies
    .map(({ d, r, i }, k) => {
      const entries = logged[i] ?? [];
      const evidenceEntry = entries.find((e) => e.kind === "evidence" && e.label === d.evidence);
      const upTo = evidenceEntry ? entries.indexOf(evidenceEntry) : entries.length;
      const derived = [
        `Log in to the ${report.panel} portal (${report.baseUrl})`,
        ...entries.slice(0, upTo).filter((e) => e.kind === "action" && e.ok).map((e) => e.text),
      ];
      const steps = d.stepsToReproduce?.length ? d.stepsToReproduce : derived.length > 1 ? derived : [`Log in to the ${report.panel} portal`, ...r.steps];
      const url = d.url ?? evidenceEntry?.url ?? [...entries].reverse().find((e) => e.url)?.url ?? "";
      const shots = [d.evidence, ...(d.extraEvidence ?? [])]
        .filter((l): l is string => Boolean(l))
        .flatMap((label) => {
          const s = r.screenshots.find((x) => x.label === label);
          const src = s && imageSrc(outDir, s.file, share);
          return src ? [`<figure class="ddshot"><img class="${share ? "zoom" : ""}" src="${src}" alt="${esc(label)}"><figcaption>Evidence: ${esc(label)}</figcaption></figure>`] : [];
        })
        .join("");
      const row = (k: string, v: string | undefined, raw = false) => (v && v.trim() ? `<tr><th>${esc(k)}</th><td>${raw ? v : esc(v)}</td></tr>` : "");
      const data = r.dataUsed?.length ? `<ul>${r.dataUsed.map((x) => `<li><b>${esc(x.field)}</b>: ${esc(x.value)}</li>`).join("")}</ul>` : "";
      const signals = r.signals.length ? `<ul>${r.signals.map((s) => `<li><code>${esc(s)}</code></li>`).join("")}</ul>` : "";
      return `<section class="dd sev-${esc(d.severity)}" id="d${k + 1}">
  <h3><span class="sev sev-${esc(d.severity)}">${esc(d.severity)}</span> D-${pad(k + 1)} · ${esc(d.title)}</h3>
  <div class="table-wrap"><table class="ddt"><tbody>
  ${row("Test case", `<a href="#t${i + 1}">${esc(r.title)}</a> <span class="muted">(${esc(r.type)}, ${esc(r.priority)} priority, <span class="status status-${esc(r.status)}">${esc(r.status)}</span>)</span>`, true)}
  ${row("Type of issue", KIND_TEXT[d.kind] ?? d.kind)}
  ${row("Portal / page", `${report.panel} portal${url ? ` · ${url}` : ""}`)}
  ${row("Observed at step", d.step)}
  ${row("Description", d.details)}
  ${row("Steps to reproduce", `<ol>${steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>`, true)}
  ${row("Test data used", data, true)}
  ${row("Expected result", d.expected)}
  ${row("Actual result", d.actual)}
  ${row("Impact", d.impact)}
  ${row("Reproducibility", d.reproducibility)}
  ${row("Suggested fix / notes", d.suggestion)}
  ${row("Console / network errors in this case", signals, true)}
  </tbody></table></div>
  ${shots ? `<div class="ddshots">${shots}</div>` : `<p class="muted small">No evidence screenshot was attached to this discrepancy.</p>`}
</section>`;
    })
    .join("\n");

  const section = `<h2>Discrepancy details</h2>\n${cards || `<p class="muted">No discrepancies found.</p>`}\n`;
  const download = share
    ? `<span class="dlbar"><button type="button" class="dl" id="qa-download">&#11015; Download HTML report</button></span>`
    : `<span class="dlbar"><a class="dl" href="report-share.html" download="${esc(htmlName)}">&#11015; Download HTML report</a><a class="dl" href="report.pdf" download="${esc(pdfName)}">&#11015; Download PDF</a></span>`;

  let out = doc.replace("</head>", `${css}</head>`);
  // Cases whose findings were all rejected in the QA review: their own count, not pass and not fail.
  const reviewed = report.results.filter((r) => (r.status as string) === "not-a-bug").length;
  out = out.replace(/status-not-a-bug">not-a-bug</g, 'status-not-a-bug">not a bug (reviewed)<');
  if (reviewed) {
    out = out.replace(/(\d+) blocked\./, `$1 blocked, ${reviewed} not a bug (reviewed by QA).`);
    out = out.replace('<div class="card"><span class="muted">Discrepancies</span>', `<div class="card"><span class="muted">Not a bug (reviewed)</span><b class="status-not-a-bug">${reviewed}</b></div><div class="card"><span class="muted">Discrepancies</span>`);
  }
  // Exit criteria and the blocked cases with their reasons, right after the summary cards.
  // Exam-sheet style score: pass percentage in a circle, passed/executed under it, PASSED or FAILED against the pass mark.
  const sc = exit.score;
  const co = exit.core;
  const coreFailed = co.failed.length > 0;
  // PASSED needs both: the pass mark AND no failed core business function.
  const passed = sc.of > 0 && sc.rate >= sc.min && !coreFailed;
  const pct = sc.of ? `${Number.isInteger(sc.rate) ? sc.rate : sc.rate.toFixed(1)}%` : "–";
  const scoreHtml = `<div class="score${passed ? " pass" : ""}" style="--p:${sc.rate.toFixed(1)}" role="img" aria-label="Pass rate ${pct}, ${sc.pass} of ${sc.of}, ${passed ? "passed" : "failed"}"><div class="in"><span class="pct">${pct}</span><span class="frac">${sc.pass} / ${sc.of}</span><span class="word">${passed ? "PASSED" : "FAILED"}</span><span class="mark">${coreFailed ? `<b class="nok">${co.failed.length} core failed</b>` : `pass mark ${sc.min}%`}</span><span class="mark">industry ${exit.bench.min}%</span></div></div>`;
  const bn = exit.bench, diff = sc.rate - bn.min, meets = sc.of > 0 && diff >= 0;
  const benchHtml = `<table class="bench"><thead><tr><th>Comparison</th><th>Pass %</th><th>This run</th></tr></thead><tbody>
<tr><td>Team pass mark${coreFailed ? " (and every core function must pass)" : ""}</td><td>${sc.min}%</td><td class="${passed ? "ok" : "nok"}">${pct} · ${passed ? "Passed" : "Failed"}</td></tr>
<tr><td>Industry benchmark: <b>${esc(bn.label)}</b></td><td>${bn.min}%</td><td class="${meets ? "ok" : "nok"}">${pct} · ${sc.of ? `${meets ? "Meets" : "Below"} benchmark (${diff >= 0 ? "+" : ""}${diff.toFixed(1)} points)` : "–"}</td></tr></tbody></table>
<p class="muted small">Industry benchmark for this module type: ${bn.min}% (${esc(bn.why)}). These benchmarks are commonly used exit targets, not a formal standard; ISTQB and IEEE 829 leave the figure to each team. Release readiness uses the team pass mark.${coreFailed ? " Meeting a percentage does not make up for a failed core business function." : ""}</p>`;
  const exitHtml = `<h2>Exit criteria</h2><section class="exit${exit.met ? " met" : ""}"><div class="exit-top">${scoreHtml}<div><p class="big">Pass percentage: <b class="${passed ? "ok" : "nok"}">${pct} (${sc.pass} of ${sc.of} executed cases passed) · ${passed ? "PASSED" : "FAILED"}</b></p>
<p class="big">Core business functions: <b class="${coreFailed || co.blocked.length ? "nok" : "ok"}">${co.total ? `${co.pass} of ${co.total} passed` : "none marked"}</b>${coreFailed ? ` · <b class="nok">FAILED: a basic business function does not work, so the run fails whatever the percentage</b>` : ""}</p>
${coreFailed || co.blocked.length ? `<div class="corefail">${coreFailed ? `<b>Core business functions that failed (${co.failed.length})</b><ul>${co.failed.map((f) => `<li><a href="#t${f.i + 1}">${esc(f.title)}</a></li>`).join("")}</ul>` : ""}${co.blocked.length ? `<b>Core business functions not verified (blocked, ${co.blocked.length})</b><ul>${co.blocked.map((f) => `<li><a href="#t${f.i + 1}">${esc(f.title)}</a></li>`).join("")}</ul>` : ""}</div>` : ""}<p class="big">Release readiness: <span class="${exit.met ? "ok" : "nok"}">${exit.met ? "Met" : "Not met"}</span></p>${benchHtml}</div></div>
<div class="table-wrap"><table><thead><tr><th>Criterion</th><th>Target</th><th>Actual</th><th>Result</th></tr></thead><tbody>${exit.rows
    .map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.target)}</td><td>${esc(r.actual)}</td><td class="${r.ok ? "ok" : "nok"}">${r.ok ? "Met" : "Not met"}</td></tr>`)
    .join("")}</tbody></table></div>
<p class="muted small">Pass rate = passed ÷ (passed + failed). Blocked cases and cases marked "not a bug" in the QA review count as neither.</p></section>`;
  const blocked = report.results.map((r, i) => ({ r, i })).filter(({ r }) => r.status === "blocked");
  const blockedHtml = blocked.length
    ? `<h2>Blocked test cases (${blocked.length})</h2><div class="table-wrap"><table><thead><tr><th>Test case</th><th>Priority</th><th>Why it could not be run</th></tr></thead><tbody>${blocked
        .map(({ r, i }) => `<tr><td><a href="#t${i + 1}">${esc(r.title)}</a></td><td>${esc(r.priority)}</td><td>${esc(r.actual.replace(/^\s*blocked\s*[:.-]\s*/i, ""))}</td></tr>`)
        .join("")}</tbody></table></div>`
    : "";
  const summaryEnd = out.indexOf("<h2>Discrepancies</h2>");
  const at = summaryEnd >= 0 ? summaryEnd : out.indexOf("<h2>Discrepancy details</h2>");
  if (at >= 0) out = `${out.slice(0, at)}${exitHtml}${blockedHtml}${out.slice(at)}`;
  else out = out.replace("<h2>Test cases</h2>", `${exitHtml}${blockedHtml}<h2>Test cases</h2>`);
  out = out.replace('<div class="noprint">', `<div class="noprint">${download}`);
  out = out.replace("<h2>Test cases</h2>", `${section}<h2>Test cases</h2>`);
  if (share) {
    // The shareable report saves a copy of itself: works offline, from an email attachment or a shared drive.
    const script = `<script>document.getElementById("qa-download").addEventListener("click",function(){var b=new Blob(["<!doctype html>"+document.documentElement.outerHTML],{type:"text/html"});var u=window.URL.createObjectURL(b);var a=document.createElement("a");a.href=u;a.download=${JSON.stringify(htmlName).replace(/</g, "\\u003c")};document.body.appendChild(a);a.click();setTimeout(function(){window.URL.revokeObjectURL(u);a.remove()},1000)})</script>`;
    const at = out.lastIndexOf("</body>");
    out = `${out.slice(0, at)}${script}${out.slice(at)}`;
  }
  return out;
}

/** A4 PDF with the same settings as src/report.ts exportShareable. */
async function pdf(htmlText: string, file: string, feature: string) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(htmlText, { waitUntil: "load", timeout: 120_000 });
    await page.emulateMedia({ media: "print", colorScheme: "light" });
    await page.pdf({
      path: file,
      format: "A4",
      printBackground: true,
      margin: { top: "14mm", bottom: "16mm", left: "10mm", right: "10mm" },
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: `<div style="font-size:8px;color:#888;width:100%;padding:0 10mm;display:flex;justify-content:space-between"><span>QA report: ${esc(feature).slice(0, 90)}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
    });
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error(`ERROR: ${(e as Error).message}`);
  process.exit(1);
});
