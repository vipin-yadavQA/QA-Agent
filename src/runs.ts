import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { readLedger } from "./ledger.js";
import { memoryUp, recallForFindings, siteKey, type MemoryNote } from "./memory.js";

/**
 * Finished runs from both testers: this app (.qa/reports) and the Claude Code skill (.qa/skill-runs).
 * Also the review of a run's findings; it goes through the skill's apply-review.ts, so both give the same final report.
 */
export type Source = "app" | "claude";
export const SOURCES: Source[] = ["app", "claude"];

const roots = (): Record<Source, string> => ({ app: config.paths.reports, claude: path.join(config.paths.data, ".qa", "skill-runs") });
const HIDDEN = "hidden.flag";
const SEVERITIES = ["critical", "major", "minor", "trivial"];

interface Disc {
  title?: string;
  severity?: string;
  kind?: string;
  step?: string;
  expected?: string;
  actual?: string;
  details?: string;
  impact?: string;
  evidence?: string | null;
}
interface Res {
  case?: number;
  title?: string;
  status?: string;
  actual?: string;
  priority?: string;
  timeline?: unknown[];
  /** Numbered here, not by the tester: the number says nothing about which step log belongs to the case. */
  caseGuessed?: boolean;
  discrepancies?: Disc[];
  screenshots?: { label: string; file: string }[];
}
interface Report {
  feature?: string;
  module?: string;
  panel?: string;
  baseUrl?: string;
  startedAt?: string;
  finishedAt?: string;
  costUsd?: number;
  documents?: unknown[];
  results?: Res[];
}

export interface RunSummary {
  source: Source;
  id: string;
  title: string;
  module: string;
  panel: string;
  /** "others" only: the host that was tested. */
  site: string;
  startedAt: string;
  finishedAt: string;
  pass: number;
  fail: number;
  blocked: number;
  notABug: number;
  findings: number;
  review: "none" | "needed" | "done";
  hidden: boolean;
  costUsd: number | null;
  documents: number;
  log: boolean;
}
export interface Bug {
  id: string;
  site: string;
  severity: string;
  kind: string;
  title: string;
  step: string;
  expected: string;
  actual: string;
  module: string;
  panel: string;
  test: string;
  foundAt: string;
  confirmed: boolean;
  evidence: string | null;
  source: Source;
  run: string;
  /** How many runs reported the same finding. */
  seen: number;
  firstFound: string;
}

const exists = (f: string) => fs.access(f).then(() => true, () => false);

/** A run's folder, refusing anything that is not a plain folder name directly inside the source's folder. */
export function runDir(source: string, id: string): string {
  if (!SOURCES.includes(source as Source) || !/^[A-Za-z0-9_][\w.-]*$/.test(id)) throw Object.assign(new Error("Unknown run"), { status: 404 });
  return path.join(roots()[source as Source], id);
}

/** Files of a run the browser may open: the report and what it shows. Skill runs also hold notes, logs and login data. */
export function servable(rel: string): boolean {
  const p = rel.replace(/\\/g, "/");
  if (p.split("/").some((s) => s === ".." || s.startsWith("."))) return false;
  return /^(report\.html|report-share\.html|report\.pdf|discrepancies\.csv|activity\.log)$/.test(p) || /^(screenshots|live)\/.+\.(jpe?g|png|webp|gif)$/i.test(p) || /^documents\/.+/.test(p);
}

// Reports with many cases are large; parse each version of a file once.
const cache = new Map<string, { stamp: string; run: RunSummary; bugs: Bug[] }>();

async function load(source: Source, id: string): Promise<{ run: RunSummary; bugs: Bug[] } | undefined> {
  const dir = path.join(roots()[source], id);
  const file = path.join(dir, "results.json");
  const [st, reviewed, hidden] = await Promise.all([fs.stat(file).catch(() => undefined), exists(path.join(dir, "review-decisions.json")), exists(path.join(dir, HIDDEN))]);
  if (!st) return undefined;
  const stamp = `${st.mtimeMs}-${st.size}-${reviewed}-${hidden}`;
  const hit = cache.get(dir);
  if (hit?.stamp === stamp) return hit;
  let r: Report;
  try {
    r = JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return undefined; // still being written
  }
  const results = r.results ?? [];
  const count = (s: string) => results.filter((x) => x.status === s).length;
  const module = r.module || r.feature || "(no module)";
  const site = siteKey(r.panel, r.baseUrl).match(/^others-(.+)/)?.[1] ?? "";
  const startedAt = r.startedAt ?? st.mtime.toISOString();
  const bugs: Bug[] = results.flatMap((t, i) =>
    (t.discrepancies ?? []).map((d, j) => {
      const shot = (t.screenshots ?? []).find((s) => d.evidence && s.label === d.evidence)?.file.replace(/\\/g, "/");
      return {
        id: `${source}/${id}#${i}-${j}`,
        site,
        severity: d.severity ?? "minor",
        kind: d.kind ?? "bug",
        title: d.title ?? "(no title)",
        step: d.step ?? "",
        expected: d.expected ?? "",
        actual: d.actual ?? "",
        module,
        panel: r.panel ?? "",
        test: t.title ?? "",
        foundAt: startedAt,
        confirmed: reviewed,
        evidence: shot && servable(shot) ? shot : null,
        source,
        run: id,
        seen: 1,
        firstFound: startedAt,
      };
    }),
  );
  const run: RunSummary = {
    source,
    id,
    title: r.feature ?? id,
    module,
    panel: r.panel ?? "",
    site,
    startedAt,
    finishedAt: r.finishedAt ?? startedAt,
    pass: count("pass"),
    fail: count("fail"),
    blocked: count("blocked"),
    notABug: count("not-a-bug"),
    findings: bugs.length,
    review: reviewed ? "done" : bugs.length ? "needed" : "none",
    hidden,
    costUsd: r.costUsd ?? null,
    documents: r.documents?.length ?? 0,
    log: await exists(path.join(dir, "activity.log")),
  };
  const entry = { stamp, run, bugs };
  cache.set(dir, entry);
  return entry;
}

async function loadAll() {
  const all = await Promise.all(
    SOURCES.map(async (source) => {
      const names = (await fs.readdir(roots()[source], { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory() && !d.name.startsWith("."));
      return Promise.all(names.map((d) => load(source, d.name)));
    }),
  );
  return all.flat().filter((x) => x !== undefined);
}

/** Every finished run, newest first. */
export async function listRuns(): Promise<RunSummary[]> {
  return (await loadAll()).map((x) => x.run).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/**
 * Findings of all visible runs: confirmed ones first, then most severe and newest. The same finding in several runs is listed once,
 * as its latest confirmed (else latest) report.
 */
export async function listBugs(): Promise<Bug[]> {
  const groups = new Map<string, Bug[]>();
  for (const { run, bugs } of await loadAll()) {
    if (run.hidden) continue;
    for (const b of bugs) {
      const key = [b.panel, b.site, b.module, b.title].join("|").toLowerCase().replace(/\s+/g, " ");
      groups.set(key, [...(groups.get(key) ?? []), b]);
    }
  }
  return [...groups.values()]
    .map((g) => {
      g.sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || b.foundAt.localeCompare(a.foundAt));
      return { ...g[0], seen: new Set(g.map((b) => `${b.source}/${b.run}`)).size, firstFound: g.map((b) => b.foundAt).sort()[0] };
    })
    .sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || b.foundAt.localeCompare(a.foundAt));
}

export async function setHidden(source: string, id: string, hidden: boolean) {
  const dir = runDir(source, id);
  if (!(await exists(path.join(dir, "results.json")))) throw Object.assign(new Error("Unknown run"), { status: 404 });
  if (hidden) await fs.writeFile(path.join(dir, HIDDEN), "Hidden in the QA Agent app. Delete this file to show the run again.\n");
  else await fs.rm(path.join(dir, HIDDEN), { force: true });
}

// ---------- Review ----------

export interface ReviewItem extends Disc {
  id: string;
  case: number;
  caseTitle: string;
  status: string;
  image: string | null;
  keep: boolean;
  note: string;
  original: string;
  memory: MemoryNote[];
}
interface Decisions {
  run: string;
  reviewedAt: string;
  decisions: { id: string; keep: boolean; severity: string; note: string }[];
  blocked: { show: boolean; cases: { case: number; keep: boolean; reason: string }[] };
  core: number[];
}

/** The unreviewed results with a number on every case (finding ids are made from it). */
async function unreviewed(dir: string): Promise<Report & { results: Res[] }> {
  const all = path.join(dir, "results-all.json");
  const text = await fs.readFile((await exists(all)) ? all : path.join(dir, "results.json"), "utf8").catch(() => {
    throw Object.assign(new Error("This run has no results yet."), { status: 404 });
  });
  const r = JSON.parse(text) as Report;
  const results = r.results ?? [];
  // Runs of this app have no case numbers. Older skill runs neither; a partly numbered list keeps its numbers.
  const used = new Set(results.map((x) => x.case));
  const embedded = results.some((x) => x.timeline?.length);
  let next = 1;
  for (const [i, x] of results.entries()) {
    if (typeof x.case === "number") continue;
    if (embedded) x.caseGuessed = true;
    if (!used.has(i + 1)) x.case = i + 1;
    else {
      while (used.has(next)) next++;
      x.case = next;
    }
    used.add(x.case);
  }
  return { ...r, results };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export async function reviewOf(source: string, id: string) {
  const dir = runDir(source, id);
  const r = await unreviewed(dir);
  const old: Partial<Decisions> = JSON.parse(await fs.readFile(path.join(dir, "review-decisions.json"), "utf8").catch(() => "{}"));
  const was = new Map((old.decisions ?? []).map((d) => [d.id, d]));
  const items: ReviewItem[] = [];
  for (const t of r.results) {
    for (const [i, d] of (t.discrepancies ?? []).entries()) {
      const fid = `${t.case}-${i}`;
      const x = was.get(fid);
      let image = (t.screenshots ?? []).find((s) => d.evidence && s.label === d.evidence)?.file.replace(/\\/g, "/") ?? null;
      if (!image && d.evidence) {
        // Skill runs before their report is built: browser.ts saves evidence as screenshots/NN/SS-<label>.jpg.
        const folder = `screenshots/${String(t.case).padStart(2, "0")}`;
        const f = (await fs.readdir(path.join(dir, folder)).catch(() => [] as string[])).find((n) => n.replace(/^\d+-/, "").replace(/\.\w+$/, "") === slug(d.evidence!));
        if (f) image = `${folder}/${f}`;
      }
      items.push({ ...d, id: fid, case: t.case!, caseTitle: t.title ?? "", status: t.status ?? "", image: image && servable(image) ? image : null, original: d.severity ?? "minor", severity: x?.severity || d.severity || "minor", keep: x?.keep ?? true, note: x?.note ?? "", memory: [] });
    }
  }
  if (items.length && (await memoryUp())) {
    const notes = await recallForFindings(
      items.map((d) => ({ title: d.title ?? "", expected: d.expected, actual: d.actual })),
      { panel: siteKey(r.panel, r.baseUrl), module: r.module ?? r.feature ?? "unknown", notRun: id },
    );
    items.forEach((d, i) => (d.memory = notes[i]));
  }
  items.sort((a, b) => SEVERITIES.indexOf(a.original) - SEVERITIES.indexOf(b.original) || a.case - b.case);
  const wasBlocked = new Map((old.blocked?.cases ?? []).map((c) => [c.case, c]));
  return {
    source,
    id,
    title: r.feature ?? id,
    module: r.module ?? "",
    panel: r.panel ?? "",
    site: siteKey(r.panel, r.baseUrl).replace(/^others-?/, ""),
    startedAt: r.startedAt ?? "",
    reviewedAt: old.reviewedAt ?? null,
    items,
    showBlocked: old.blocked?.show ?? true,
    blocked: r.results
      .filter((t) => t.status === "blocked")
      .map((t) => ({ case: t.case!, title: t.title ?? "", keep: wasBlocked.get(t.case!)?.keep ?? true, reason: wasBlocked.get(t.case!)?.reason ?? String(t.actual ?? "").replace(/^\s*blocked\s*[:.-]\s*/i, "").trim() })),
    failed: r.results.filter((t) => t.status === "fail").map((t) => ({ case: t.case!, title: t.title ?? "", core: (old.core ?? []).includes(t.case!) })),
  };
}

const applying = new Set<string>();

/** Saves the QA engineer's decisions and builds the final report from the confirmed findings. */
export async function saveReview(source: string, id: string, body: Record<string, unknown>): Promise<RunSummary> {
  const dir = runDir(source, id);
  if (applying.has(dir)) throw Object.assign(new Error("The final report for this run is already being built."), { status: 409 });
  applying.add(dir);
  try {
    const r = await unreviewed(dir);
    const given = new Map((Array.isArray(body.decisions) ? body.decisions : []).map((d: Record<string, unknown>) => [String(d?.id), d]));
    const decisions = r.results.flatMap((t) =>
      (t.discrepancies ?? []).map((_, i) => {
        const fid = `${t.case}-${i}`;
        const d = given.get(fid);
        // Never decide for the reviewer: a finding the page did not send means it changed in between.
        if (!d || typeof d.keep !== "boolean" || !SEVERITIES.includes(String(d.severity))) throw new Error("The findings of this run have changed. Reload the page and review again.");
        return { id: fid, keep: d.keep, severity: String(d.severity), note: String(d.note ?? "").trim().slice(0, 1000) };
      }),
    );
    const b = (body.blocked ?? {}) as { show?: unknown; cases?: unknown };
    const blockedCases = new Set(r.results.filter((t) => t.status === "blocked").map((t) => t.case));
    const failed = new Set(r.results.filter((t) => t.status === "fail").map((t) => t.case));
    const out: Decisions = {
      run: id,
      reviewedAt: new Date().toISOString(),
      decisions,
      blocked: {
        show: b.show !== false,
        cases: (Array.isArray(b.cases) ? b.cases : [])
          .map((c: Record<string, unknown>) => ({ case: Number(c.case), keep: c.keep !== false, reason: String(c.reason ?? "").trim().slice(0, 1000) }))
          .filter((c) => blockedCases.has(c.case)),
      },
      core: (Array.isArray(body.core) ? body.core : []).map(Number).filter((n) => failed.has(n)),
    };
    // The untouched findings are kept, so a review can always be redone.
    const all = path.join(dir, "results-all.json");
    // Written again when an old copy had no case numbers: apply-review.ts finds each decision by them.
    const master = JSON.parse(await fs.readFile(all, "utf8").catch(() => "{}")) as Report;
    if (!master.results || master.results.some((x) => typeof x.case !== "number")) await fs.writeFile(all, JSON.stringify(r, null, 2));
    // Applied from a separate file: the run only counts as reviewed once the final report was built.
    const pending = path.join(dir, "review-pending.json");
    const final = path.join(dir, "review-decisions.json");
    const before = await fs.readFile(final).catch(() => undefined);
    const results = await fs.readFile(path.join(dir, "results.json"));
    await fs.writeFile(pending, JSON.stringify(out, null, 2));
    const script = path.join(config.paths.root, ".claude", "skills", "universal-qa-tester", "scripts", "apply-review.ts");
    try {
      await new Promise<void>((resolve, reject) => {
        execFile(process.execPath, ["--import", "tsx", script, dir, pending], { cwd: config.paths.root, timeout: 10 * 60_000, maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (e, _o, stderr) => {
          if (!e) return resolve();
          console.error(`  review of ${id} failed: ${String(stderr).slice(-1500)}`);
          reject(new Error("Your decisions were not applied: the final report could not be built. Details are in the QA Agent window."));
        });
      });
    } catch (e) {
      if (before) await fs.writeFile(final, before);
      else await fs.rm(final, { force: true });
      await fs.writeFile(path.join(dir, "results.json"), results);
      throw e;
    } finally {
      await fs.rm(pending, { force: true });
    }
    const done = await load(source as Source, id);
    if (!done) throw new Error("The final report could not be read back.");
    return done.run;
  } finally {
    applying.delete(dir);
  }
}

// ---------- Cost ----------

/** What a month's AI calls cost, by role and model, and by run. */
export function costSummary(month?: string) {
  if (month && !/^\d{4}-\d{2}$/.test(month)) throw new Error("Give the month as YYYY-MM");
  const entries = readLedger(month);
  const group = (key: (e: (typeof entries)[number]) => string) => {
    const rows = new Map<string, { name: string; calls: number; tokens: number; cached: number; usd: number; unpriced: number }>();
    for (const e of entries) {
      const k = key(e);
      const r = rows.get(k) ?? { name: k, calls: 0, tokens: 0, cached: 0, usd: 0, unpriced: 0 };
      r.calls++;
      r.tokens += e.input + e.output + e.cacheRead + e.cacheWrite;
      r.cached += e.cacheRead;
      r.usd += e.usd ?? 0;
      if (e.usd === null) r.unpriced++;
      rows.set(k, r);
    }
    return [...rows.values()].sort((a, b) => b.usd - a.usd || b.tokens - a.tokens);
  };
  const byRole = group((e) => `${e.role} · ${e.model}${e.batch ? " (batch)" : ""}`);
  return { month: month ?? new Date().toISOString().slice(0, 7), usd: byRole.reduce((n, r) => n + r.usd, 0), calls: entries.length, unpriced: byRole.reduce((n, r) => n + r.unpriced, 0), byRole, byRun: group((e) => e.run || "(outside a run)").slice(0, 50) };
}
