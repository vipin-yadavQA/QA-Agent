import { isAuto, roleModel, ROLE_INFO, type Effort, type Role } from "./models.js";

/** AI settings from the environment. Kept apart from ai.ts so config.ts, and with it every browser command, loads without the AI libraries. */

export type ProviderKind = "anthropic" | "openai";
export interface AiSettings {
  provider: ProviderKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Whether the model can look at images (screenshots, design files). */
  vision: boolean;
  maxOutputTokens: number;
  effort?: Effort;
}

/** Current settings. Older setups with only ANTHROPIC_API_KEY / ANTHROPIC_MODEL keep working. */
export function aiSettings(env: NodeJS.ProcessEnv = process.env): AiSettings {
  const provider: ProviderKind = (env.AI_PROVIDER || "").toLowerCase() === "openai" || (!env.AI_PROVIDER && env.AI_BASE_URL) ? "openai" : "anthropic";
  if (provider === "anthropic") {
    return {
      provider,
      baseUrl: env.AI_BASE_URL || "",
      apiKey: env.AI_API_KEY || env.ANTHROPIC_API_KEY || "",
      model: isAuto(env) ? ROLE_INFO.executor.model : env.AI_MODEL || env.ANTHROPIC_MODEL || "",
      vision: env.AI_VISION !== "false",
      maxOutputTokens: Number(env.AI_MAX_OUTPUT_TOKENS) || 64000,
    };
  }
  return {
    provider,
    baseUrl: (env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    apiKey: env.AI_API_KEY || "",
    model: env.AI_MODEL || "",
    vision: env.AI_VISION !== "false",
    maxOutputTokens: Number(env.AI_MAX_OUTPUT_TOKENS) || 8192,
  };
}

/** Settings for one role of the agent team: same provider and key, its own model and effort. */
export function roleSettings(role: Role, env: NodeJS.ProcessEnv = process.env): AiSettings {
  const s = aiSettings(env);
  return { ...s, ...roleModel(role, s.provider, s.model, env) };
}
