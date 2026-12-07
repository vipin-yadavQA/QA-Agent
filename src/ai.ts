import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { extractText, getDocumentProxy } from "unpdf";
import { z } from "zod";

/**
 * One interface for every AI provider. Two connectors:
 *  - "anthropic": Claude through the Anthropic API (native PDFs, prompt caching, structured output).
 *  - "openai":    any OpenAI-compatible Chat Completions API: OpenAI, Google Gemini, Groq, OpenRouter,
 *                 Mistral, DeepSeek, Together, a local Ollama or LM Studio, ...
 * Settings come from .env (AI_PROVIDER, AI_BASE_URL, AI_API_KEY, AI_MODEL, AI_VISION,
 * AI_MAX_OUTPUT_TOKENS) and are read on every call, so changes from the UI apply at once.
 */

// ---------- Neutral message format ----------

export type ImageType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export type Part =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: ImageType; data: string }
  /** A reference document: plain text, or a PDF (base64) that providers without PDF support get as text. */
  | { type: "document"; title: string; text?: string; pdfBase64?: string };

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}
export interface ToolResultMsg {
  id: string;
  isError?: boolean;
  content: string | Part[];
}
export type ChatMessage =
  | { role: "user"; content: string | Part[] }
  /** raw keeps the provider's own assistant message so it can be sent back unchanged. */
  | { role: "assistant"; text: string; toolCalls: ToolCall[]; raw?: unknown }
  | { role: "tool"; results: ToolResultMsg[] };

export interface ToolSpec {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  stop: "end" | "tool_use" | "max_tokens" | "refusal";
  usage: Usage;
  raw?: unknown;
}
export interface ChatRequest {
  system: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  maxTokens: number;
  signal?: AbortSignal;
}

// ---------- Settings ----------

export type ProviderKind = "anthropic" | "openai";
export interface AiSettings {
  provider: ProviderKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Whether the model can look at images (screenshots, design files). */
  vision: boolean;
  maxOutputTokens: number;
}

/** Current settings. Older setups with only ANTHROPIC_API_KEY / ANTHROPIC_MODEL keep working. */
export function aiSettings(env: NodeJS.ProcessEnv = process.env): AiSettings {
  const provider: ProviderKind = (env.AI_PROVIDER || "").toLowerCase() === "openai" || (!env.AI_PROVIDER && env.AI_BASE_URL) ? "openai" : "anthropic";
  if (provider === "anthropic") {
    return {
      provider,
      baseUrl: env.AI_BASE_URL || "",
      apiKey: env.AI_API_KEY || env.ANTHROPIC_API_KEY || "",
      model: env.AI_MODEL || env.ANTHROPIC_MODEL || "claude-opus-5-5",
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

export function assertAiReady(s = aiSettings()) {
  if (!s.model) throw new Error("No AI model chosen: pick one in Settings > AI provider");
  // Local servers such as Ollama need no key.
  const local = /\/\/(localhost|127\.0\.0\.1|host\.docker\.internal|\[::1\])[:/]/.test(s.baseUrl);
  if (!s.apiKey && !local) throw new Error("No AI API key: add one in Settings > AI provider");
}

export const modelLabel = (s = aiSettings()) => s.model || "(no model)";

// ---------- Public calls ----------

/** One model turn, with optional tools. */
export async function chat(req: ChatRequest): Promise<ChatResult> {
  const s = aiSettings();
  assertAiReady(s);
  return s.provider === "anthropic" ? anthropicChat(s, req) : openaiChat(s, req);
}

/** Ask for JSON that matches a Zod schema; validated, with one repair attempt on providers without strict output. */
export async function generateStructured<T extends z.ZodType>(opts: {
  schema: T;
  system: string;
  content: string | Part[];
  maxTokens: number;
  signal?: AbortSignal;
}): Promise<z.infer<T>> {
  const s = aiSettings();
  assertAiReady(s);
  return s.provider === "anthropic" ? anthropicStructured(s, opts) : openaiStructured(s, opts);
}

/** Model names the provider offers, for the Settings picker. */
export async function listModels(s = aiSettings()): Promise<string[]> {
  if (s.provider === "anthropic") {
    const out: string[] = [];
    for await (const m of anthropicClient(s).models.list({ limit: 100 })) out.push(m.id);
    return out;
  }
  const res = await fetch(`${s.baseUrl}/models`, { headers: authHeaders(s) });
  if (!res.ok) throw new Error(`Listing models failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { data?: { id: string }[]; models?: { name?: string; id?: string }[] };
  const ids = (body.data ?? body.models ?? []).map((m) => ("id" in m && m.id ? m.id : (m as { name?: string }).name ?? "")).filter(Boolean);
  return [...new Set(ids)].sort();
}

/**
 * Check a configuration end to end: a tiny request that must come back as a tool call, which is what
 * the browser-testing agent needs. Does not use the saved settings unless passed them.
 */
export async function testConnection(s: AiSettings): Promise<{ ok: boolean; toolCalling: boolean; message: string }> {
  assertAiReady(s);
  const req: ChatRequest = {
    system: "You are a connection test. Call the tool exactly as asked.",
    messages: [{ role: "user", content: 'Call the "ping" tool with value "ok".' }],
    tools: [{ name: "ping", description: "Connection test.", schema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }],
    maxTokens: 200,
  };
  const r = s.provider === "anthropic" ? await anthropicChat(s, req) : await openaiChat(s, req);
  const toolCalling = r.toolCalls.some((c) => c.name === "ping");
  return {
    ok: true,
    toolCalling,
    message: toolCalling
      ? `Connected to ${s.model}. Tool calling works, so it can run browser tests.`
      : `Connected to ${s.model}, but it did not call the tool. It can generate test cases, but browser test runs need a model with tool (function) calling.`,
  };
}

// ---------- Anthropic ----------

const anthropicClients = new Map<string, Anthropic>();
function anthropicClient(s: AiSettings): Anthropic {
  const key = `${s.apiKey}|${s.baseUrl}`;
  let c = anthropicClients.get(key);
  if (!c) {
    c = new Anthropic({ apiKey: s.apiKey, ...(s.baseUrl ? { baseURL: s.baseUrl } : {}) });
    anthropicClients.set(key, c);
  }
  return c;
}

type ABlock = Anthropic.Beta.BetaContentBlockParam;

function anthropicParts(parts: string | Part[], vision: boolean): string | ABlock[] {
  if (typeof parts === "string") return parts;
  return parts.map((p): ABlock => {
    if (p.type === "text") return { type: "text", text: p.text };
    if (p.type === "image") {
      return vision ? { type: "image", source: { type: "base64", media_type: p.mediaType, data: p.data } } : { type: "text", text: "(image omitted: vision is off)" };
    }
    if (p.pdfBase64) return { type: "document", title: p.title, source: { type: "base64", media_type: "application/pdf", data: p.pdfBase64 } };
    return { type: "document", title: p.title, source: { type: "text", media_type: "text/plain", data: p.text ?? "" } };
  });
}

function anthropicMessages(messages: ChatMessage[], vision: boolean): Anthropic.Beta.BetaMessageParam[] {
  return messages.map((m): Anthropic.Beta.BetaMessageParam => {
    if (m.role === "user") return { role: "user", content: anthropicParts(m.content, vision) };
    if (m.role === "assistant") {
      if (m.raw) return { role: "assistant", content: m.raw as Anthropic.Beta.BetaContentBlockParam[] };
      return {
        role: "assistant",
        content: [
          ...(m.text ? [{ type: "text" as const, text: m.text }] : []),
          ...m.toolCalls.map((c) => ({ type: "tool_use" as const, id: c.id, name: c.name, input: c.input })),
        ],
      };
    }
    return {
      role: "user",
      content: m.results.map((r) => ({
        type: "tool_result" as const,
        tool_use_id: r.id,
        is_error: r.isError,
        content: anthropicParts(r.content, vision) as Anthropic.Beta.BetaToolResultBlockParam["content"],
      })),
    };
  });
}

const ANTHROPIC_EXTRAS = { betas: ["server-side-fallback-2026-07-01"] as Anthropic.Beta.AnthropicBeta[], fallbacks: "default" as const };

async function anthropicChat(s: AiSettings, req: ChatRequest): Promise<ChatResult> {
  const stream = anthropicClient(s).beta.messages.stream(
    {
      model: s.model,
      max_tokens: Math.min(req.maxTokens, s.maxOutputTokens),
      ...ANTHROPIC_EXTRAS,
      cache_control: { type: "ephemeral" },
      output_config: { effort: "high" },
      system: req.system,
      tools: req.tools?.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Beta.BetaTool["input_schema"] })),
      messages: anthropicMessages(req.messages, s.vision),
    },
    { signal: req.signal },
  );
  const r = await stream.finalMessage();
  return {
    text: r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim(),
    toolCalls: r.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, input: b.input }] : [])),
    stop: r.stop_reason === "refusal" ? "refusal" : r.stop_reason === "max_tokens" ? "max_tokens" : r.stop_reason === "tool_use" ? "tool_use" : "end",
    usage: {
      input: r.usage.input_tokens,
      output: r.usage.output_tokens,
      cacheRead: r.usage.cache_read_input_tokens ?? 0,
      cacheWrite: r.usage.cache_creation_input_tokens ?? 0,
    },
    raw: r.content,
  };
}

async function anthropicStructured<T extends z.ZodType>(
  s: AiSettings,
  opts: { schema: T; system: string; content: string | Part[]; maxTokens: number; signal?: AbortSignal },
): Promise<z.infer<T>> {
  const stream = anthropicClient(s).beta.messages.stream(
    {
      model: s.model,
      max_tokens: Math.min(opts.maxTokens, s.maxOutputTokens),
      ...ANTHROPIC_EXTRAS,
      output_config: { effort: "high", format: betaZodOutputFormat(opts.schema) },
      system: opts.system,
      messages: [{ role: "user", content: anthropicParts(opts.content, s.vision) }],
    },
    { signal: opts.signal },
  );
  const message = await stream.finalMessage();
  if (message.stop_reason === "refusal") throw new Error("The model declined this request.");
  if (message.stop_reason === "max_tokens") throw new Error("The answer was too long to finish; narrow the input or split the documents.");
  if (!message.parsed_output) throw new Error("The model's answer did not match the expected format.");
  return message.parsed_output as z.infer<T>;
}

// ---------- OpenAI-compatible ----------

function authHeaders(s: AiSettings): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (s.apiKey) h.authorization = `Bearer ${s.apiKey}`;
  // OpenRouter asks apps to identify themselves; harmless elsewhere.
  if (s.baseUrl.includes("openrouter.ai")) h["x-title"] = "QA Agent";
  return h;
}

const pdfText = new Map<string, Promise<string>>();
/** Providers without PDF input get the PDF's text, extracted locally once per file. */
async function documentText(p: Extract<Part, { type: "document" }>): Promise<string> {
  if (p.text !== undefined || !p.pdfBase64) return p.text ?? "";
  const key = `${p.title}:${p.pdfBase64.length}:${p.pdfBase64.slice(0, 64)}`;
  if (!pdfText.has(key)) {
    pdfText.set(
      key,
      (async () => {
        const pdf = await getDocumentProxy(new Uint8Array(Buffer.from(p.pdfBase64!, "base64")));
        const { text } = await extractText(pdf, { mergePages: true });
        return String(text).trim() || "(this PDF has no extractable text; it may be scanned images)";
      })(),
    );
  }
  return pdfText.get(key)!;
}

type OAContent = string | ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[];
type OAMessage =
  | { role: "system" | "user"; content: OAContent }
  | { role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; content: string };

async function openaiContent(parts: string | Part[], vision: boolean): Promise<OAContent> {
  if (typeof parts === "string") return parts;
  const out: Exclude<OAContent, string> = [];
  for (const p of parts) {
    if (p.type === "text") out.push({ type: "text", text: p.text });
    else if (p.type === "image") {
      out.push(vision ? { type: "image_url", image_url: { url: `data:${p.mediaType};base64,${p.data}` } } : { type: "text", text: "(image omitted: this model is set up without vision)" });
    } else out.push({ type: "text", text: `<document title="${p.title.replace(/"/g, "'")}">\n${await documentText(p)}\n</document>` });
  }
  // Plain strings are the most widely supported form when there are no images.
  return out.every((c) => c.type === "text") ? out.map((c) => (c as { text: string }).text).join("\n\n") : out;
}

async function openaiMessages(system: string, messages: ChatMessage[], vision: boolean): Promise<OAMessage[]> {
  const out: OAMessage[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "user") out.push({ role: "user", content: await openaiContent(m.content, vision) });
    else if (m.role === "assistant") {
      out.push({
        role: "assistant",
        content: m.text || (m.toolCalls.length ? null : ""),
        ...(m.toolCalls.length
          ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) } })) }
          : {}),
      });
    } else {
      // Tool messages carry text only; screenshots follow in one user message.
      const images: Part[] = [];
      for (const r of m.results) {
        const parts = typeof r.content === "string" ? [{ type: "text" as const, text: r.content }] : r.content;
        const text = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
        for (const p of parts) if (p.type === "image") images.push(p);
        out.push({ role: "tool", tool_call_id: r.id, content: `${r.isError ? "ERROR: " : ""}${text || "done"}` });
      }
      if (images.length && vision) {
        out.push({ role: "user", content: await openaiContent([{ type: "text", text: "Screenshot(s) returned by the tool call(s) above:" }, ...images], vision) });
      }
    }
  }
  return out;
}

const RETRY_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("Stopped."));
    });
  });

/** POST with retries for rate limits and busy servers, which are common on free tiers. */
async function post(s: AiSettings, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  let lastError = "";
  for (let attempt = 0; attempt < 6; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${s.baseUrl}/chat/completions`, { method: "POST", headers: authHeaders(s), body: JSON.stringify(body), signal });
    } catch (e) {
      if (signal?.aborted) throw e;
      lastError = `cannot reach ${s.baseUrl}: ${(e as Error).message}`;
      await sleep(2000 * 2 ** attempt, signal);
      continue;
    }
    if (res.ok) return (await res.json()) as Record<string, unknown>;
    const text = (await res.text()).slice(0, 500);
    lastError = `HTTP ${res.status}: ${text}`;
    if (!RETRY_STATUS.has(res.status)) throw Object.assign(new Error(`AI provider error ${lastError}`), { status: res.status });
    const after = Number(res.headers.get("retry-after"));
    await sleep(Math.min(60_000, after > 0 ? after * 1000 : 2000 * 2 ** attempt), signal);
  }
  throw new Error(`AI provider kept failing (${lastError}). Free tiers often limit requests per minute; wait and retry, or use another model.`);
}

/** Some models (reasoning models via Ollama/OpenRouter) put their thinking in <think> tags. */
const stripThinking = (t: string) => t.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

async function openaiChat(s: AiSettings, req: ChatRequest): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model: s.model,
    max_tokens: Math.min(req.maxTokens, s.maxOutputTokens),
    messages: await openaiMessages(req.system, req.messages, s.vision),
  };
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.schema } }));
    body.tool_choice = "auto";
  }
  const r = (await post(s, body, req.signal)) as {
    choices?: { message?: { content?: string | null; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    error?: { message?: string };
  };
  if (r.error) throw new Error(`AI provider error: ${r.error.message}`);
  const choice = r.choices?.[0];
  const msg = choice?.message ?? {};
  const toolCalls = (msg.tool_calls ?? []).map((c, i) => {
    let input: unknown = {};
    try {
      input = c.function?.arguments ? JSON.parse(c.function.arguments) : {};
    } catch {
      input = { _unparsed: c.function?.arguments };
    }
    return { id: c.id || `call_${Date.now()}_${i}`, name: c.function?.name ?? "", input };
  });
  const finish = choice?.finish_reason ?? "";
  return {
    text: stripThinking(msg.content ?? ""),
    toolCalls,
    stop: finish === "length" ? "max_tokens" : finish === "content_filter" ? "refusal" : toolCalls.length ? "tool_use" : "end",
    usage: {
      input: r.usage?.prompt_tokens ?? 0,
      output: r.usage?.completion_tokens ?? 0,
      cacheRead: r.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      cacheWrite: 0,
    },
  };
}

/** Which response_format each endpoint+model accepts, learned on first use. */
const jsonModes = new Map<string, "json_schema" | "json_object" | "none">();

function extractJson(text: string): unknown {
  const t = stripThinking(text).replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in the answer");
  return JSON.parse(t.slice(start, end + 1));
}

async function openaiStructured<T extends z.ZodType>(
  s: AiSettings,
  opts: { schema: T; system: string; content: string | Part[]; maxTokens: number; signal?: AbortSignal },
): Promise<z.infer<T>> {
  const { $schema: _, ...schema } = z.toJSONSchema(opts.schema) as Record<string, unknown>;
  const system = `${opts.system}\n\nReply with one JSON object only (no prose, no code fences) that matches this JSON Schema:\n${JSON.stringify(schema)}`;
  const messages = await openaiMessages(system, [{ role: "user", content: opts.content }], s.vision);
  const key = `${s.baseUrl}|${s.model}`;
  const formats = { json_schema: { type: "json_schema", json_schema: { name: "result", schema, strict: false } }, json_object: { type: "json_object" }, none: undefined };

  let answer = "";
  for (const mode of (jsonModes.has(key) ? [jsonModes.get(key)!] : (["json_schema", "json_object", "none"] as const))) {
    try {
      const r = (await post(s, { model: s.model, max_tokens: Math.min(opts.maxTokens, s.maxOutputTokens), messages, ...(formats[mode] ? { response_format: formats[mode] } : {}) }, opts.signal)) as {
        choices?: { message?: { content?: string }; finish_reason?: string }[];
      };
      if (r.choices?.[0]?.finish_reason === "length") throw new Error("The answer was too long to finish; raise AI_MAX_OUTPUT_TOKENS, narrow the input, or use a model with a larger output limit.");
      answer = r.choices?.[0]?.message?.content ?? "";
      jsonModes.set(key, mode);
      break;
    } catch (e) {
      const status = (e as { status?: number }).status;
      // An endpoint that rejects this response_format answers 400/422; try the next simpler mode.
      if ((status === 400 || status === 422) && mode !== "none") continue;
      throw e;
    }
  }

  const check = (text: string) => {
    try {
      const parsed = opts.schema.safeParse(extractJson(text));
      return parsed.success ? { ok: true as const, data: parsed.data } : { ok: false as const, error: parsed.error.message.slice(0, 2000) };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  };
  const first = check(answer);
  if (first.ok) return first.data;

  // One repair attempt: show the model what was wrong.
  const r = (await post(
    s,
    {
      model: s.model,
      max_tokens: Math.min(opts.maxTokens, s.maxOutputTokens),
      messages: [...messages, { role: "assistant", content: answer }, { role: "user", content: `That reply was not valid for the schema: ${first.error}\nReply again with the corrected JSON object only.` }],
    },
    opts.signal,
  )) as { choices?: { message?: { content?: string } }[] };
  const second = check(r.choices?.[0]?.message?.content ?? "");
  if (second.ok) return second.data;
  throw new Error(`The model's answer did not match the expected format (${second.error.slice(0, 200)}). Try a larger or stronger model.`);
}
