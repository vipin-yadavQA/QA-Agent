import fs from "node:fs";
import path from "node:path";
import { siteKey, type ReviewedFinding } from "../../../../src/memory.js";

/** The findings of a reviewed run that have a decision, from results-all.json and review-decisions.json. */
export function reviewedFindings(dir: string): ReviewedFinding[] {
  const read = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
  const all = read("results-all.json");
  const dec = read("review-decisions.json");
  const byId = new Map<string, { keep: boolean; severity?: string; note?: string }>(dec.decisions.map((d: { id: string }) => [d.id, d]));
  const run = path.basename(path.resolve(dir));
  const out: ReviewedFinding[] = [];
  for (const r of all.results ?? []) {
    (r.discrepancies ?? []).forEach((d: Record<string, string>, i: number) => {
      const id = `${r.case ?? "x"}-${i}`;
      const x = byId.get(id);
      if (!x || !d.title) return;
      out.push({
        run, id,
        panel: siteKey(all.panel, all.baseUrl),
        module: all.module ?? all.feature ?? "unknown",
        title: d.title, expected: d.expected, actual: d.actual,
        severity: x.severity || d.severity,
        confirmed: x.keep,
        note: x.note,
        reviewedAt: dec.reviewedAt ?? new Date().toISOString(),
      });
    });
  }
  return out;
}
