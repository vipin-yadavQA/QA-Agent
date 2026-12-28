import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import type { Usage } from "./ai.js";
import { costUsd, type Role } from "./models.js";

/**
 * Every AI call is priced and written to .qa/usage/<YYYY-MM>.jsonl (no prompts or page content, only counts),
 * and counted against the current run's spending cap (QA_MAX_COST_USD).
 */

export interface ModelUsage extends Usage {
  model: string;
  role: Role;
  calls: number;
  usd: number;
}
export interface LedgerEntry extends Usage {
  at: string;
  run: string;
  role: Role;
  model: string;
  batch: boolean;
  usd: number | null;
  ms: number;
  stop: string;
}

const dir = () => path.join(process.env.QA_DATA_DIR ? path.resolve(process.env.QA_DATA_DIR) : process.cwd(), ".qa", "usage");

/** One run's spending. */
export class Meter {
  usd = 0;
  /** Calls whose model has no known price: the cap cannot cover them. */
  unpriced = 0;
  readonly rows = new Map<string, ModelUsage>();
  constructor(
    readonly run: string,
    readonly capUsd = Number(process.env.QA_MAX_COST_USD) || 0,
  ) {}

  add(role: Role, model: string, u: Usage, usd: number | undefined) {
    const id = `${role}|${model}`;
    const row = this.rows.get(id) ?? { model, role, calls: 0, usd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    row.calls++;
    row.input += u.input;
    row.output += u.output;
    row.cacheRead += u.cacheRead;
    row.cacheWrite += u.cacheWrite;
    row.usd += usd ?? 0;
    this.rows.set(id, row);
    this.usd += usd ?? 0;
    if (usd === undefined) this.unpriced++;
  }

  get exceeded() {
    return this.capUsd > 0 && this.usd >= this.capUsd;
  }
  get total(): Usage {
    const t: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const r of this.rows.values()) {
      t.input += r.input;
      t.output += r.output;
      t.cacheRead += r.cacheRead;
      t.cacheWrite += r.cacheWrite;
    }
    return t;
  }
  byModel(): ModelUsage[] {
    return [...this.rows.values()].sort((a, b) => b.usd - a.usd);
  }
}

const store = new AsyncLocalStorage<Meter>();
export const withMeter = <T>(meter: Meter, fn: () => Promise<T>): Promise<T> => store.run(meter, fn);

export function recordCall(e: { role: Role; model: string; usage: Usage; batch?: boolean; ms: number; stop: string }) {
  const usd = costUsd(e.model, e.usage, e.batch);
  const meter = store.getStore();
  meter?.add(e.role, e.model, e.usage, usd);
  const at = new Date().toISOString();
  const line: LedgerEntry = { at, run: meter?.run ?? "", role: e.role, model: e.model, batch: Boolean(e.batch), ...e.usage, usd: usd ?? null, ms: Math.round(e.ms), stop: e.stop };
  try {
    fs.mkdirSync(dir(), { recursive: true });
    fs.appendFileSync(path.join(dir(), `${at.slice(0, 7)}.jsonl`), `${JSON.stringify(line)}\n`);
  } catch (err) {
    // Bookkeeping must never fail a test run.
    console.warn(`  could not write the usage log: ${(err as Error).message}`);
  }
}

export function readLedger(month = new Date().toISOString().slice(0, 7)): LedgerEntry[] {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("Give the month as YYYY-MM");
  const file = path.join(dir(), `${month}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .flatMap((l) => {
      try {
        return l ? [JSON.parse(l) as LedgerEntry] : [];
      } catch {
        return []; // a line cut off by a crash
      }
    });
}
