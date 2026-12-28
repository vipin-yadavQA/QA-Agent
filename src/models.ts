import type { Usage } from "./ai.js";

/**
 * Which model does which job, and what it costs. Each role gets the cheapest model that can do it well;
 * the most capable one only supervises. Override a role with AI_MODEL_<ROLE> / AI_EFFORT_<ROLE> in .env,
 * or set AI_ROUTING=single to run everything on AI_MODEL.
 */
export const ROLES = ["supervisor", "designer", "specialist", "executor", "light", "auditor"] as const;
export type Role = (typeof ROLES)[number];
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export const ROLE_INFO: Record<Role, { model: string; effort: Effort; job: string }> = {
  supervisor: { model: "claude-fable-5-2", effort: "high", job: "judges failed and blocked cases, orders retests" },
  designer: { model: "claude-opus-5-6", effort: "high", job: "writes test cases from documents" },
  specialist: { model: "claude-opus-5-6", effort: "medium", job: "retests cases the standard tester could not settle" },
  executor: { model: "claude-sonnet-5-6", effort: "medium", job: "runs high-priority, visual, permission and exploratory cases" },
  light: { model: "claude-haiku-5-5", effort: "medium", job: "runs short, lower-priority cases" },
  auditor: { model: "claude-sonnet-5-6", effort: "medium", job: "checks that the light tester's passes are backed by evidence" },
};

/** The next stronger tester for a retest. */
export const ESCALATE: Partial<Record<Role, Role>> = { light: "executor", executor: "specialist" };

/** With AI_MODEL=auto (or no model at all) every role uses its own model from ROLE_INFO. */
export const isAuto = (env: NodeJS.ProcessEnv = process.env) => {
  const m = (env.AI_MODEL ?? "").trim().toLowerCase();
  // ANTHROPIC_MODEL is only for older setups without AI_PROVIDER.
  return m === "auto" || (!m && (Boolean(env.AI_PROVIDER) || !env.ANTHROPIC_MODEL));
};

/** What to use when an account has no access to a model. */
const STAND_IN: Record<string, string> = {
  "claude-fable-5-2": "claude-opus-5-6",
  "claude-opus-5-6": "claude-opus-5-5",
  "claude-opus-5-5": "claude-sonnet-5-6",
  "claude-haiku-5-5": "claude-sonnet-5-6",
  "claude-sonnet-5-6": "claude-sonnet-5-5",
};
const unavailable = new Set<string>();
/** Remember that this account cannot use a model. Returns the stand-in, or undefined when there is none. */
export function markUnavailable(model: string): string | undefined {
  if (!STAND_IN[model]) return undefined;
  unavailable.add(model);
  const next = usable(model);
  return unavailable.has(next) ? undefined : next;
}
function usable(model: string): string {
  while (unavailable.has(model) && STAND_IN[model]) model = STAND_IN[model];
  return model;
}
/** Forget it all, for example after a new key was saved. */
export const resetAvailability = () => unavailable.clear();

const EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const key = (role: Role) => role.toUpperCase();

/** The model and effort for a role. `base` is the model saved in Settings (AI_MODEL). */
export function roleModel(role: Role, provider: "anthropic" | "openai", base: string, env: NodeJS.ProcessEnv = process.env): { model: string; effort: Effort } {
  const info = ROLE_INFO[role];
  const wanted = (env[`AI_EFFORT_${key(role)}`] ?? "").toLowerCase();
  const effort = EFFORTS.includes(wanted) ? (wanted as Effort) : info.effort;
  const override = env[`AI_MODEL_${key(role)}`]?.trim();
  if (override) return { model: override, effort };
  // Other providers have no known model line-up, so every role uses the one chosen model unless overridden.
  if (provider === "openai" || (env.AI_ROUTING ?? "").toLowerCase() === "single") return { model: base, effort };
  // The model picked in Settings is the standard tester; the other roles keep their own.
  if (role === "executor" && !isAuto(env)) return { model: base, effort };
  return { model: usable(info.model), effort };
}

/** Older models reject the effort setting. */
export const supportsEffort = (model: string) => !/haiku-4|sonnet-4-5|opus-4-[01]|claude-3/.test(model);
/** Claude Haiku has no server-side refusal fallback; older models do not take the parameter. */
export const supportsFallback = (model: string) => /^claude-(fable-5|opus-5|sonnet-5-[56])/.test(model);

// ---------- Prices ----------

interface Price {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}
/** USD per million tokens, 5-minute cache writes. Source: platform.claude.com pricing page, 2026-12-28. */
const p = (input: number, cacheRead: number, output: number): Price => ({ input, cacheWrite: input * 1.25, cacheRead, output });
const PRICES: [RegExp, Price][] = [
  [/^claude-(fable|mythos)-5-2$/, p(8, 0.2, 40)],
  [/^claude-(fable|mythos)-5-1$/, p(10, 0.25, 50)],
  [/^claude-(fable|mythos)-5$/, p(10, 1, 50)],
  [/^claude-opus-5-[56]$/, p(4, 0.2, 20)],
  [/^claude-opus-(5|4-[5678])$/, p(5, 0.5, 25)],
  [/^claude-sonnet-5-[56]$/, p(2, 0.1, 10)],
  [/^claude-sonnet-5$/, p(2, 0.2, 10)],
  [/^claude-sonnet-4-[56]$/, p(3, 0.3, 15)],
  [/^claude-haiku-5-5$/, p(0.1, 0.01, 0.5)],
  [/^claude-haiku-4-5$/, p(1, 0.1, 5)],
];
const HAIKU_LONG = p(0.5, 0.05, 2.5);

/** Cost of ONE request in USD (Haiku 5.5 is priced by that request's prompt length); undefined if the price is unknown. */
export function costUsd(model: string, u: Usage, batch = false): number | undefined {
  let price = PRICES.find(([re]) => re.test(model))?.[1];
  if (!price) return undefined;
  if (model === "claude-haiku-5-5" && u.input + u.cacheRead + u.cacheWrite > 100_000) price = HAIKU_LONG;
  const usd = (u.input * price.input + u.cacheWrite * price.cacheWrite + u.cacheRead * price.cacheRead + u.output * price.output) / 1e6;
  return batch ? usd / 2 : usd;
}
