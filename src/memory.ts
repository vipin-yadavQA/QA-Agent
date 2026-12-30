import "./config.js"; // loads .env

/**
 * Optional memory of findings the QA engineer has reviewed, kept in a Hindsight server on this computer
 * (deploy/hindsight/compose.yaml).
 *
 * Rules that keep it from ever changing a result:
 *  - only reviewed findings are stored (apply-review.ts), never what a test agent believes
 *  - testers and auditors never see it; it only adds a note for the reviewer and past bugs for the case writer
 *  - every call has a short time limit and, on any problem, simply returns nothing: runs never depend on it
 */
export interface ReviewedFinding {
  /** Run folder name and finding id: the same finding reviewed again replaces its memory. */
  run: string;
  id: string;
  panel: string;
  module: string;
  title: string;
  expected?: string;
  actual?: string;
  severity?: string;
  confirmed: boolean;
  note?: string;
  reviewedAt: string;
}

/** Where a finding belongs: a Pactap portal, or for "others" the site, so two sites never share their bugs. */
export function siteKey(panel = "unknown", baseUrl = ""): string {
  if (panel !== "others") return panel;
  try {
    return `others-${new URL(baseUrl).host}`;
  } catch {
    return panel;
  }
}

export interface MemoryNote {
  title: string;
  confirmed: boolean;
  severity: string;
  note: string;
  run: string;
  date: string;
  /** How alike the texts are, 0 to 1. */
  score: number;
}

/** From 0.9 up two findings describe the same problem; below it they are mostly only related (checked on 162 past findings). */
const MIN_SIMILAR = 0.9;

function base(): string | undefined {
  if (/^(off|false|0)$/i.test(process.env.QA_MEMORY ?? "")) return undefined;
  const url = new URL(process.env.QA_MEMORY_URL || "http://127.0.0.1:8888");
  // Findings can hold order and supplier data, and the server has no login: never send them to another machine.
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("QA_MEMORY_URL must point to this computer (127.0.0.1).");
  return `${url.origin}/v1/default/banks/${encodeURIComponent(process.env.QA_MEMORY_BANK || "qa-agent")}`;
}

async function call<T>(method: string, path: string, body: unknown, timeoutMs: number): Promise<T | undefined> {
  const b = base();
  if (!b) return undefined;
  const res = await fetch(`${b}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`memory answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as T;
}

const tag = (kind: string, v: string) => `${kind}:${v.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
const clip = (s: string | undefined, n: number) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const text = (f: Pick<ReviewedFinding, "title" | "expected" | "actual">) =>
  [clip(f.title, 200), f.expected && `Expected: ${clip(f.expected, 250)}`, f.actual && `Actual: ${clip(f.actual, 250)}`].filter(Boolean).join("\n");

/** Stores reviewed findings. Returns how many were saved, or undefined when the memory is off or not running. */
export async function rememberReviewed(findings: ReviewedFinding[]): Promise<number | undefined> {
  let saved = 0;
  try {
    for (let i = 0; i < findings.length; i += 20) {
      const items = findings.slice(i, i + 20).map((f) => ({
        content: text(f),
        document_id: `${f.run}:${f.id}`,
        update_mode: "replace",
        timestamp: f.reviewedAt,
        tags: [tag("panel", f.panel), tag("module", f.module), tag("run", f.run), f.confirmed ? "confirmed" : "rejected"],
        metadata: { title: clip(f.title, 200), confirmed: String(f.confirmed), severity: f.severity ?? "", note: clip(f.note, 300), run: f.run, date: f.reviewedAt.slice(0, 10) },
      }));
      const r = await call<{ success: boolean }>("POST", "/memories", { items }, 60_000);
      if (!r?.success) return undefined;
      saved += items.length;
    }
    return saved;
  } catch (e) {
    console.warn(`  memory not updated (${reason(e)})`);
    return undefined;
  }
}

/** Reviewed findings similar to `query`, best first. Empty when the memory is off, down or slow. */
export async function recallReviewed(
  query: string,
  where: { panel: string; module?: string; confirmedOnly?: boolean; notRun?: string; limit?: number; minScore?: number },
): Promise<MemoryNote[]> {
  try {
    const tags = [tag("panel", where.panel), ...(where.module ? [tag("module", where.module)] : []), ...(where.confirmedOnly ? ["confirmed"] : [])];
    const r = await call<{ results: { metadata?: Record<string, string>; document_id?: string; scores?: { semantic?: number | null } }[] }>(
      "POST",
      "/memories/recall",
      { query: query.slice(0, 1500), tags, tags_match: "all_strict", budget: "low", max_tokens: 4000 },
      8_000,
    );
    const notes: MemoryNote[] = [];
    for (const x of r?.results ?? []) {
      const m = x.metadata;
      const score = x.scores?.semantic ?? 0;
      if (!m?.title || !m.run || m.run === where.notRun || score < (where.minScore ?? MIN_SIMILAR)) continue;
      notes.push({ title: m.title, confirmed: m.confirmed === "true", severity: m.severity ?? "", note: m.note ?? "", run: m.run, date: m.date ?? "", score });
    }
    // The same finding seen in several runs is one note, from its latest review.
    const latest = new Map<string, MemoryNote>();
    for (const n of notes.sort((a, b) => b.date.localeCompare(a.date) || b.score - a.score)) {
      const key = `${n.confirmed} ${n.title.toLowerCase()}`;
      if (!latest.has(key)) latest.set(key, n);
    }
    return [...latest.values()].sort((a, b) => b.score - a.score).slice(0, where.limit ?? 3);
  } catch (e) {
    warnOnce(`  memory not used (${reason(e)})`);
    return [];
  }
}

/** Notes for several findings, a few at a time. Same order as `findings`. */
export async function recallForFindings(findings: Pick<ReviewedFinding, "title" | "expected" | "actual">[], where: { panel: string; module: string; notRun: string }): Promise<MemoryNote[][]> {
  const out: MemoryNote[][] = findings.map(() => []);
  if (!findings.length || !(await memoryUp())) return out;
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let i = next++; i < findings.length; i = next++) out[i] = await recallReviewed(text(findings[i]), where);
    }),
  );
  return out;
}

/** Removes everything remembered from one run. */
export async function forgetRun(run: string): Promise<number> {
  let n = 0;
  for (;;) {
    const page = await call<{ items: { id: string }[] }>("GET", `/documents?limit=100&tags=${encodeURIComponent(tag("run", run))}&tags_match=all_strict`, undefined, 10_000);
    // Check the id as well, so a server that ignores the filter can never make this delete another run.
    const mine = (page?.items ?? []).filter((d) => d.id.startsWith(`${run}:`));
    if (!mine.length) return n;
    for (const d of mine) await call("DELETE", `/documents/${encodeURIComponent(d.id)}`, undefined, 10_000);
    n += mine.length;
  }
}

export async function memoryUp(): Promise<boolean> {
  try {
    const b = base();
    if (!b) return false;
    const r = await fetch(`${new URL(b).origin}/health`, { signal: AbortSignal.timeout(2_000) });
    return r.ok && ((await r.json()) as { status?: string }).status === "healthy";
  } catch {
    return false;
  }
}

let warned = false;
function warnOnce(msg: string) {
  if (!warned) console.warn(msg);
  warned = true;
}
const reason = (e: unknown) => {
  const err = e as Error & { cause?: { code?: string } };
  return err.name === "TimeoutError" ? "too slow" : err.cause?.code === "ECONNREFUSED" ? "not running" : err.message;
};
