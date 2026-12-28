import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { extractText, getDocumentProxy } from "unpdf";
import { z } from "zod";
import { recordCall } from "./ledger.js";
import { aiSettings, roleSettings, type AiSettings, type ProviderKind } from "./ai-settings.js";
import { markUnavailable, ROLE_INFO, supportsEffort, supportsFallback, type Role } from "./models.js";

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
  /** cache: everything up to and including this part is the same in other requests, so keep it cached (Claude; at most 2 per request). */
  | { type: "text"; text: string; cache?: boolean }
  | { type: "image"; mediaType: ImageType; data: string; cache?: boolean }
  /** A reference document: plain text, or a PDF (base64) that providers without PDF support get as text. */
  | { type: "document"; title: string; text?: string; pdfBase64?: string; cache?: boolean };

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
  /** Picks the model and effort; the standard tester when left out. */
  role?: Role;
  system: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  maxTokens: number;
  signal?: AbortSignal;
}

// ---------- Settings ----------

export { aiSettings, roleSettings, type AiSettings, type ProviderKind };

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
  const role = req.role ?? "executor";
  return withModel(role, async (s) => {
    const started = Date.now();
    const r = s.provider === "anthropic" ? await anthropicChat(s, req) : await openaiChat(s, req);
    recordCall({ role, model: s.model, usage: r.usage, ms: Date.now() - started, stop: r.stop });
    return r;
  });
}

/** The account may not use this model: unknown to it, no permission, or it needs a data-retention setting. */
const noAccess = (e: unknown) =>
  (e instanceof Anthropic.NotFoundError && /model/i.test(e.message)) ||
  (e instanceof Anthropic.PermissionDeniedError && /model/i.test(e.message)) ||
  (e instanceof Anthropic.BadRequestError && /retention/i.test(e.message));

/** Runs a request with the role's model, moving to its stand-in when the account has no access to it. */
async function withModel<T>(role: Role, run: (s: AiSettings) => Promise<T>): Promise<T> {
  for (;;) {
    const s = roleSettings(role);
    assertAiReady(s);
    try {
      return await run(s);
    } catch (e) {
      if (s.provider !== "anthropic" || !noAccess(e)) throw e;
      const next = markUnavailable(s.model);
      // Unchanged means the model was chosen by hand: say so instead of silently using another.
      if (!next || roleSettings(role).model === s.model) throw e;
      console.warn(`  this API key cannot use ${s.model}; using ${next} instead`);
    }
  }
}

/** Ask for JSON that matches a Zod schema; validated, with one repair attempt on providers without strict output. */
export async function generateStructured<T extends z.ZodType>(opts: StructuredRequest<T>): Promise<z.infer<T>> {
  return withModel(opts.role, (s) => (s.provider === "anthropic" ? anthropicStructured(s, opts) : openaiStructured(s, opts)));
}

export interface StructuredRequest<T extends z.ZodType> {
  role: Role;
  schema: T;
  system: string;
  content: string | Part[];
  maxTokens: number;
  signal?: AbortSignal;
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
    maxTokens: 2000,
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

/** Automatic mode: one tiny request to every model of the team, so a missing permission shows up before a run. */
export async function testTeam(s: AiSettings): Promise<{ ok: boolean; toolCalling: boolean; message: string }> {
  const models = [...new Set(Object.values(ROLE_INFO).map((r) => r.model))];
  const results = await Promise.all(
    models.map(async (model) => {
      try {
        return { model, ok: (await testConnection({ ...s, model })).toolCalling };
      } catch (e) {
        if (!noAccess(e)) throw e;
        return { model, ok: false };
      }
    }),
  );
  const missing = results.filter((r) => !r.ok).map((r) => r.model);
  if (missing.length === models.length) throw new Error("This key cannot use any of the Claude models QA Agent needs.");
  return {
    ok: true,
    toolCalling: true,
    message: missing.length ? `Connected. This key cannot use ${missing.join(", ")}; the next best model does that work.` : `Connected. All ${models.length} models of the team work; QA Agent picks the right one for each job.`,
  };
}

// ---------- Anthropic ----------

const anthropicClients = new Map<string, Anthropic>();
function anthropicClient(s: AiSettings): Anthropic {
  const key = `${s.apiKey}|${s.baseUrl}`;
  let c = anthropicClients.get(key);
  if (!c) {
    c = new Anthropic({ apiKey: s.apiKey, maxRetries: 4, ...(s.baseUrl ? { baseURL: s.baseUrl } : {}) });
    anthropicClients.set(key, c);
  }
  return c;
}

type ABlock = Anthropic.Beta.BetaContentBlockParam;

function anthropicParts(parts: string | Part[], vision: boolean): string | ABlock[] {
  if (typeof parts === "string") return parts;
  return parts.map((p): ABlock => {
    const cached = p.cache ? { cache_control: { type: "ephemeral" as const } } : {};
    if (p.type === "text") return { type: "text", text: p.text, ...cached };
    if (p.type === "image") {
      return vision ? { type: "image", source: { type: "base64", media_type: p.mediaType, data: p.data }, ...cached } : { type: "text", text: "(image omitted: vision is off)" };
    }
    if (p.pdfBase64) return { type: "document", title: p.title, source: { type: "base64", media_type: "application/pdf", data: p.pdfBase64 }, ...cached };
    return { type: "document", title: p.title, source: { type: "text", media_type: "text/plain", data: p.text ?? "" }, ...cached };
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

/** Refusal fallback, for the models that have it. */
const extras = (model: string) =>
  supportsFallback(model) ? { betas: ["server-side-fallback-2026-07-01"] as Anthropic.Beta.AnthropicBeta[], fallbacks: "default" as const } : {};
const effortOf = (s: AiSettings) => (supportsEffort(s.model) ? { effort: s.effort ?? ("medium" as const) } : {});
/** Tools and system prompt are the same for every case: cached on their own so a new case starts from a cache hit. */
const cachedSystem = (text: string) => [{ type: "text" as const, text, cache_control: { type: "ephemeral" as const } }];

const usageOf = (u: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }): Usage => ({
  input: u.input_tokens,
  output: u.output_tokens,
  cacheRead: u.cache_read_input_tokens ?? 0,
  cacheWrite: u.cache_creation_input_tokens ?? 0,
});

/**
 * The SDK retries a request that fails before the answer starts. A connection or overload error in the middle
 * of a streamed answer is not covered by that, so start the whole request again (nothing was used from it yet).
 */
async function restartBrokenStream<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      const broken = e instanceof Anthropic.APIConnectionError || (e instanceof Anthropic.APIError && !(e instanceof Anthropic.APIUserAbortError) && (e.status === undefined || e.status >= 500));
      if (!broken || signal?.aborted || attempt >= 2) throw e;
      await sleep(2000 * 2 ** attempt, signal);
    }
  }
}

/** Errors no retry or next test case can fix: wrong key, no access, no credit. */
export const isFatalAiError = (e: unknown) =>
  e instanceof Anthropic.AuthenticationError ||
  e instanceof Anthropic.PermissionDeniedError ||
  (e instanceof Anthropic.BadRequestError && /credit balance/i.test(e.message)) ||
  [401, 402, 403].includes((e as { status?: number })?.status ?? 0);

async function anthropicChat(s: AiSettings, req: ChatRequest): Promise<ChatResult> {
  const body = {
      model: s.model,
      max_tokens: Math.min(req.maxTokens, s.maxOutputTokens),
      ...extras(s.model),
      // The growing conversation; the fixed part has its own cache marker.
      cache_control: { type: "ephemeral" as const },
      ...(supportsEffort(s.model) ? { output_config: effortOf(s) } : {}),
      system: cachedSystem(req.system),
      tools: req.tools?.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Beta.BetaTool["input_schema"] })),
      messages: anthropicMessages(req.messages, s.vision),
  };
  const r = await restartBrokenStream(() => anthropicClient(s).beta.messages.stream(body, { signal: req.signal }).finalMessage(), req.signal);
  return {
    text: r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim(),
    toolCalls: r.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, input: b.input }] : [])),
    stop: r.stop_reason === "refusal" ? "refusal" : r.stop_reason === "max_tokens" ? "max_tokens" : r.stop_reason === "tool_use" ? "tool_use" : "end",
    usage: usageOf(r.usage),
    raw: r.content,
  };
}

async function anthropicStructured<T extends z.ZodType>(s: AiSettings, opts: StructuredRequest<T>): Promise<z.infer<T>> {
  const body = {
    model: s.model,
    max_tokens: Math.min(opts.maxTokens, s.maxOutputTokens),
    ...extras(s.model),
    output_config: { ...effortOf(s), format: betaZodOutputFormat(opts.schema) },
    system: opts.system,
    messages: [{ role: "user" as const, content: anthropicParts(opts.content, s.vision) }],
  };
  // An answer that misses the schema is discarded; asking once more usually works.
  for (let attempt = 0; attempt < 2; attempt++) {
    const started = Date.now();
    let usage: Usage | undefined;
    let stop = "";
    try {
      const message = await restartBrokenStream(() => {
        const stream = anthropicClient(s).beta.messages.stream(body, { signal: opts.signal });
        // Read usage from the stream, so an answer that fails to parse is still counted.
        stream.on("streamEvent", (_e, snapshot) => {
          usage = usageOf(snapshot.usage);
          stop = snapshot.stop_reason ?? stop;
        });
        return stream.finalMessage();
      }, opts.signal);
      if (message.stop_reason === "refusal") throw new Error("The model declined this request.");
      if (message.stop_reason === "max_tokens") throw new Error("The answer was too long to finish; narrow the input or split the documents.");
      if ((message.stop_reason as string) !== "schema_enforcement_failed" && message.parsed_output) return message.parsed_output as z.infer<T>;
    } catch (e) {
      if (stop === "max_tokens") throw new Error("The answer was too long to finish; narrow the input or split the documents.");
      // Anything but the SDK failing to parse the answer is a real error.
      if (!(e instanceof Anthropic.AnthropicError) || e instanceof Anthropic.APIError) throw e;
    } finally {
      if (usage) recordCall({ role: opts.role, model: s.model, usage, ms: Date.now() - started, stop });
    }
  }
  throw new Error("The model's answer did not match the expected format.");
}

// ---------- Batches (half price, for work nobody is waiting on) ----------

export interface BatchItem {
  id: string;
  content: string | Part[];
}
export type BatchAnswer<T> = { ok: true; data: T } | { ok: false; error: string };

const batchDir = () => path.join(process.env.QA_DATA_DIR ? path.resolve(process.env.QA_DATA_DIR) : process.cwd(), ".qa", "batches");

/**
 * Ask many independent questions through the Message Batches API. The batch id is saved on disk under a hash
 * of the questions, so running the same work again after a crash collects the batch already paid for instead of
 * sending it twice. Items the batch did not answer in time are asked live. Other providers run live.
 */
export async function generateStructuredBatch<T extends z.ZodType>(
  opts: Omit<StructuredRequest<T>, "content"> & { items: BatchItem[]; maxWaitMs?: number; pollMs?: number; onStatus?: (text: string) => void },
): Promise<Map<string, BatchAnswer<z.infer<T>>>> {
  const s = roleSettings(opts.role);
  assertAiReady(s);
  const answers = new Map<string, BatchAnswer<z.infer<T>>>();
  if (s.provider === "anthropic" && opts.items.length) {
    try {
      await runBatch(s, opts, answers);
    } catch (e) {
      if (opts.signal?.aborted || isFatalAiError(e)) throw e;
      opts.onStatus?.(`The batch failed (${(e as Error).message.split("\n")[0]}); asking directly instead.`);
    }
  }
  for (const item of opts.items) {
    if (answers.get(item.id)?.ok) continue;
    if (opts.signal?.aborted) break;
    try {
      answers.set(item.id, { ok: true, data: await generateStructured({ ...opts, content: item.content }) });
    } catch (e) {
      if (isFatalAiError(e)) throw e;
      answers.set(item.id, { ok: false, error: (e as Error).message });
    }
  }
  return answers;
}

async function runBatch<T extends z.ZodType>(
  s: AiSettings,
  opts: Omit<StructuredRequest<T>, "content"> & { items: BatchItem[]; maxWaitMs?: number; pollMs?: number; onStatus?: (text: string) => void },
  answers: Map<string, BatchAnswer<z.infer<T>>>,
) {
  const api = anthropicClient(s).messages.batches;
  const { type, schema } = zodOutputFormat(opts.schema);
  const requests = opts.items.map((item, i) => ({
    custom_id: `item-${i}`,
    params: {
      model: s.model,
      max_tokens: Math.min(opts.maxTokens, s.maxOutputTokens),
      output_config: { ...effortOf(s), format: { type, schema } },
      system: cachedSystem(opts.system),
      messages: [{ role: "user" as const, content: anthropicParts(item.content, s.vision) as string | Anthropic.ContentBlockParam[] }],
    },
  }));
  const hash = crypto.createHash("sha256").update(JSON.stringify(requests)).digest("hex").slice(0, 24);
  const file = path.join(batchDir(), `${hash}.json`);
  await fs.mkdir(batchDir(), { recursive: true });

  let id = await fs.readFile(file, "utf8").then((t) => JSON.parse(t).id as string, () => undefined);
  let batch = id ? await api.retrieve(id).catch(() => undefined) : undefined;
  if (batch && !batch.cancel_initiated_at) opts.onStatus?.(`Picking up batch ${batch.id}, sent earlier.`);
  else {
    batch = await api.create({ requests });
    await fs.writeFile(file, JSON.stringify({ id: batch.id, role: opts.role, items: opts.items.length, at: new Date().toISOString() }));
    opts.onStatus?.(`Sent ${requests.length} request(s) as a half-price batch (${batch.id}).`);
  }
  id = batch.id;

  const deadline = Date.now() + (opts.maxWaitMs ?? (Number(process.env.QA_BATCH_MAX_WAIT_MIN) || 60) * 60_000);
  while (batch.processing_status !== "ended") {
    if (Date.now() > deadline && !batch.cancel_initiated_at) {
      opts.onStatus?.("The batch is taking too long; cancelling it and asking the rest directly.");
      batch = await api.cancel(id);
      continue;
    }
    // If the run is stopped here the batch keeps going and is picked up next time.
    await sleep(opts.pollMs ?? 20_000, opts.signal);
    batch = await api.retrieve(id);
  }

  for await (const r of await api.results(id)) {
    const item = opts.items[Number(r.custom_id.slice(5))];
    if (!item) continue;
    if (r.result.type !== "succeeded") {
      answers.set(item.id, { ok: false, error: `batch item ${r.result.type}` });
      continue;
    }
    const m = r.result.message;
    recordCall({ role: opts.role, model: s.model, usage: usageOf(m.usage), batch: true, ms: 0, stop: m.stop_reason ?? "" });
    try {
      if (m.stop_reason !== "end_turn") throw new Error(`stopped: ${m.stop_reason}`);
      const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      answers.set(item.id, { ok: true, data: opts.schema.parse(JSON.parse(text)) as z.infer<T> });
    } catch (e) {
      answers.set(item.id, { ok: false, error: (e as Error).message.slice(0, 200) });
    }
  }
  await fs.rm(file, { force: true });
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
    // An already stopped signal never fires "abort" again.
    if (signal?.aborted) return reject(new Error("Stopped."));
    const stop = () => {
      clearTimeout(t);
      reject(new Error("Stopped."));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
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
    usage?: OAUsage;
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
    usage: openaiUsage(r.usage),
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

interface OAUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}
/** prompt_tokens includes the cached ones; they are counted separately here, as Claude reports them. */
const openaiUsage = (u?: OAUsage): Usage => {
  const cacheRead = u?.prompt_tokens_details?.cached_tokens ?? 0;
  return { input: Math.max(0, (u?.prompt_tokens ?? 0) - cacheRead), output: u?.completion_tokens ?? 0, cacheRead, cacheWrite: 0 };
};

async function openaiStructured<T extends z.ZodType>(s: AiSettings, opts: StructuredRequest<T>): Promise<z.infer<T>> {
  const count = (u?: OAUsage) => recordCall({ role: opts.role, model: s.model, usage: openaiUsage(u), ms: 0, stop: "" });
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
        usage?: OAUsage;
      };
      count(r.usage);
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
  )) as { choices?: { message?: { content?: string } }[]; usage?: OAUsage };
  count(r.usage);
  const second = check(r.choices?.[0]?.message?.content ?? "");
  if (second.ok) return second.data;
  throw new Error(`The model's answer did not match the expected format (${second.error.slice(0, 200)}). Try a larger or stronger model.`);
}
