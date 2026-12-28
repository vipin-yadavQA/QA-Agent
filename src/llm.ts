import type { z } from "zod";
import { generateStructured } from "./ai.js";

/**
 * Ask the configured AI provider for a JSON response that is validated against a Zod schema.
 */
export async function generateJson<T extends z.ZodType>(opts: {
  schema: T;
  system: string;
  prompt: string;
}): Promise<z.infer<T>> {
  return generateStructured({ role: "designer", schema: opts.schema, system: opts.system, content: opts.prompt, maxTokens: 16000 });
}
