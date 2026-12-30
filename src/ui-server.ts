import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { aiSettings, assertAiReady, listModels, roleSettings, testConnection, testTeam, type AiSettings } from "./ai.js";
import { assertSameSite, config, describePanel, PANELS, parsePanel, readPanelSettings, writePanelSettings, writeSharedEnv } from "./config.js";
import { isAuto, resetAvailability, ROLES, ROLE_INFO } from "./models.js";
import { executeSuite, executeTask, showBrowser, type RunEvent, type TaskInput } from "./execute.js";
import { exportShareable, shareName } from "./report.js";
import { costSummary, listBugs, listRuns, reviewOf, runDir, saveReview, servable, setHidden } from "./runs.js";
import { suiteXlsx, suiteXlsxName } from "./suite-excel.js";
import { readCaseList } from "./case-import.js";
import { isLegacySpreadsheet, isSpreadsheet } from "./spreadsheet.js";
import { mailReady, mailSettings, parseEmails, sendReportEmail, sendTestMail, type MailSettings } from "./mailer.js";
import { generateSuite, listSuites, loadSuite, loadSuiteUploads, suiteCsv, toBlocks, type Suite, type Upload } from "./suites.js";
import { deleteTask, fieldsToTestData, listTasks, loadTask, loadTaskDocuments, rememberRun, taskFilesDir } from "./tasks.js";

/**
 * Web UI: run a written workflow, or generate a test suite from documents and designs and run it.
 * Start with `npm run ui` or the QA Agent launcher, or deploy the Docker image (see DEPLOY.md).
 *
 * By default it listens on this PC only. With UI_SHARE=lan in .env it also serves the network:
 * teammates sign in with UI_ACCESS_PASSWORD; Settings (panel logins, AI provider) needs UI_ADMIN_PASSWORD.
 * Requests from this PC itself are treated as the owner unless UI_LOCAL_ADMIN=false (always on a server).
 * UI_HOSTS lists extra host names to answer to (your domain or server IP); UI_TRUST_PROXY=true makes
 * sign-in lockouts use the X-Forwarded-For address behind a reverse proxy.
 */

const PORT = Number(process.env.UI_PORT || 4800);
const PAGE = path.join(config.paths.root, "ui", "index.html");
const LOGIN_PAGE = path.join(config.paths.root, "ui", "login.html");
const SUITES = path.join(config.paths.data, ".qa", "suites");

// ---------- Sharing and access ----------

const SHARE = (process.env.UI_SHARE || "").toLowerCase() === "lan";
const ACCESS_PASSWORD = process.env.UI_ACCESS_PASSWORD || "";
const ADMIN_PASSWORD = process.env.UI_ADMIN_PASSWORD || "";
if (SHARE && (ACCESS_PASSWORD.length < 8 || ADMIN_PASSWORD.length < 8 || ACCESS_PASSWORD === ADMIN_PASSWORD)) {
  console.error("UI_SHARE=lan needs UI_ACCESS_PASSWORD and UI_ADMIN_PASSWORD in .env: at least 8 characters each, and different.");
  process.exit(1);
}
const BIND = process.env.UI_BIND || (SHARE ? "0.0.0.0" : "127.0.0.1");
/** On a server, a request from 127.0.0.1 may be a reverse proxy relaying anyone; never trust it there. */
const LOCAL_ADMIN = process.env.UI_LOCAL_ADMIN !== "false";
const EXTRA_HOSTS = (process.env.UI_HOSTS || "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
const TRUST_PROXY = process.env.UI_TRUST_PROXY === "true";

function lanAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((a): a is os.NetworkInterfaceInfo => Boolean(a && a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")))
    .map((a) => a.address);
}
const shareUrls = () => (SHARE ? lanAddresses().map((ip) => `http://${ip}:${PORT}`) : []);

/** Host names this server answers to; anything else is refused so another site can't reach it by DNS tricks. */
function hostAllowed(req: http.IncomingMessage): boolean {
  const host = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (EXTRA_HOSTS.includes("*")) return true;
  const names = new Set(["localhost", "127.0.0.1", "::1", os.hostname().toLowerCase(), ...(SHARE ? lanAddresses() : []), ...EXTRA_HOSTS]);
  return names.has(host);
}

type Role = "admin" | "team";
const SESSION_HOURS = 12;
const sessions = new Map<string, { role: Role; expires: number }>();
const failures = new Map<string, { count: number; first: number; until: number }>();

const isLoopback = (req: http.IncomingMessage) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
/** "This PC" counts as the owner only on a desktop install. */
const isOwnerPc = (req: http.IncomingMessage) => LOCAL_ADMIN && isLoopback(req);
const clientIp = (req: http.IncomingMessage) =>
  (TRUST_PROXY ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() : "") || req.socket.remoteAddress || "?";
const isHttps = (req: http.IncomingMessage) => TRUST_PROXY && String(req.headers["x-forwarded-proto"] ?? "").startsWith("https");

function sessionToken(req: http.IncomingMessage): string | undefined {
  return (req.headers.cookie ?? "")
    .split(";")
    .map((c) => c.trim().split("="))
    .find(([k]) => k === "qa_session")?.[1];
}

function roleOf(req: http.IncomingMessage): Role | null {
  if (isOwnerPc(req)) return "admin";
  const token = sessionToken(req);
  const s = token ? sessions.get(token) : undefined;
  if (!s) return null;
  if (s.expires < Date.now()) {
    sessions.delete(token!);
    return null;
  }
  return s.role;
}

function samePassword(given: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Check a sign-in attempt; 5 wrong passwords lock that address out for 5 minutes. */
function signIn(req: http.IncomingMessage, password: string): { role?: Role; error?: string } {
  const ip = clientIp(req);
  const f = failures.get(ip);
  if (f && f.until > Date.now()) return { error: "Too many wrong passwords. Try again in a few minutes." };
  const role: Role | undefined = samePassword(password, ADMIN_PASSWORD) ? "admin" : samePassword(password, ACCESS_PASSWORD) ? "team" : undefined;
  if (!role) {
    // Count wrong passwords within a 15-minute window; the 5th locks the address for 5 minutes.
    const recent = f && f.first > Date.now() - 15 * 60_000;
    const count = (recent ? f.count : 0) + 1;
    const first = recent ? f.first : Date.now();
    failures.set(ip, { count, first, until: count >= 5 ? Date.now() + 5 * 60_000 : 0 });
    console.log(`  sign-in failed from ${ip} (${count})`);
    return { error: "Wrong password." };
  }
  failures.delete(ip);
  console.log(`  ${role} signed in from ${ip}`);
  return { role };
}

type JobEvent = RunEvent | { type: "suite"; id: string };
interface Job {
  id: string;
  kind: "run" | "generate";
  title: string;
  work: (job: Job) => Promise<unknown>;
  events: (JobEvent & { at: string })[];
  listeners: Set<http.ServerResponse>;
  controller: AbortController;
  done: boolean;
  /** Email the finished run's report to these addresses. */
  emailTo?: string[];
}
const jobs = new Map<string, Job>();
let active: Job | undefined;
/** Jobs waiting for the active one. Kept in memory: a restart empties it. */
const queue: Job[] = [];
const MAX_QUEUE = 20;

function send(res: http.ServerResponse, status: number, body: unknown, type = "application/json", extra: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...extra });
  res.end(type === "application/json" ? JSON.stringify(body) : (body as string | Buffer));
}

async function readJson(req: http.IncomingMessage, limit = 100_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error(`Request too large (limit ${Math.round(limit / 1024 / 1024)} MB)`);
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function publish(job: Job, e: JobEvent) {
  const event = { ...e, at: new Date().toISOString() };
  job.events.push(event);
  for (const res of job.listeners) res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function finish(job: Job) {
  job.done = true;
  for (const res of job.listeners) {
    res.write("event: end\ndata: {}\n\n");
    res.end();
  }
  job.listeners.clear();
  if (active === job) active = undefined;
  startNext();
}

/** Add a background job. Runs drive one visible browser, so jobs go one at a time; the others wait in line. */
function startJob(kind: Job["kind"], id: string, title: string, work: (job: Job) => Promise<unknown>, emailTo: string[] = []): Job {
  if (queue.length >= MAX_QUEUE) throw Object.assign(new Error(`${MAX_QUEUE} tests are already waiting. Let some finish first.`), { status: 409 });
  assertAiReady();
  const job: Job = { id, kind, title, work, events: [], listeners: new Set(), controller: new AbortController(), done: false, emailTo };
  jobs.set(id, job);
  // Email problems never stop a test from running; say up front if the report cannot be sent.
  if (emailTo.length) {
    publish(job, {
      type: "status",
      text: mailReady() ? `The report will be emailed to ${emailTo.join(", ")} when the test finishes.` : "Email is not set up (Settings > Email), so the report will not be emailed.",
    });
  }
  if (active) publish(job, { type: "status", text: `Waiting in line: ${queue.length + 1} before it.` });
  queue.push(job);
  startNext();
  return job;
}

function startNext() {
  if (active) return;
  const job = queue.shift();
  if (!job) return;
  active = job;
  // Started in a promise, so work that throws right away is reported like any other failure.
  Promise.resolve()
    .then(() => job.work(job))
    .catch((e: Error) => {
      const msg = job.controller.signal.aborted ? "Stopped." : `Failed: ${e.message.split("\n")[0]}`;
      publish(job, { type: "status", text: msg });
    })
    .then(() => emailReport(job))
    .finally(() => finish(job));
}

/** Stop a running job before its next step, or take a waiting one out of the line. */
function stopJob(job: Job) {
  if (job.done) return;
  job.controller.abort();
  const at = queue.indexOf(job);
  if (at >= 0) {
    queue.splice(at, 1);
    publish(job, { type: "status", text: "Removed from the line before it started." });
    finish(job);
  } else publish(job, { type: "status", text: "Stop requested. It will stop before the next step." });
}

/** What the page needs to follow a job it has just added. */
const jobRef = (job: Job) => ({ id: job.id, waiting: queue.includes(job) });

/** After a run, email its report (partial reports of stopped runs included) to the addresses given for it. */
async function emailReport(job: Job) {
  if (!job.emailTo?.length) return;
  if (!mailReady()) {
    publish(job, { type: "status", text: "The report was not emailed: email is not set up (Settings > Email)." });
    return;
  }
  const result = [...job.events].reverse().find((e) => e.type === "result") as { report?: string } | undefined;
  if (!result?.report) {
    publish(job, { type: "status", text: "No report was written, so nothing was emailed." });
    return;
  }
  publish(job, { type: "status", text: `Emailing the report to ${job.emailTo.join(", ")}…` });
  try {
    publish(job, { type: "status", text: await sendReportEmail(path.join(config.paths.reports, path.dirname(result.report)), job.emailTo) });
  } catch (e) {
    publish(job, { type: "status", text: `Email failed: ${(e as Error).message}` });
  }
}

/** Mail settings as shown in Settings; the password itself is never sent back. */
function publicMail(s: MailSettings) {
  return { host: s.host, port: s.port, secure: s.secure, user: s.user, from: s.from, defaultTo: s.defaultTo.join(", "), hasPassword: Boolean(s.pass), ready: mailReady(s) };
}

/** Mail settings from the Settings form; a blank password keeps the saved one for the same server and user. */
function mailFromBody(b: Record<string, unknown>): MailSettings {
  const saved = mailSettings();
  const host = String(b.host ?? "").trim();
  if (!host || /[\s/]/.test(host)) throw new Error("Enter the SMTP server name, e.g. smtp.gmail.com");
  const port = Number(b.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Enter the SMTP port (usually 587, or 465 for SSL)");
  const user = String(b.user ?? "").trim();
  const typed = String(b.pass ?? "");
  const from = String(b.from ?? "").trim();
  if (from && !/@/.test(from)) throw new Error('"From" must contain an email address, e.g. QA Agent <qa@company.com>');
  return {
    host,
    port,
    secure: Boolean(b.secure),
    user,
    pass: typed || (host === saved.host && user === saved.user ? saved.pass : ""),
    from,
    defaultTo: parseEmails(b.defaultTo),
  };
}

let lastStamp = "";
let sameStamp = 1;
/** Date and time for a job id; jobs added within one second get a number too. */
const stamp = () => {
  const s = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  sameStamp = s === lastStamp ? sameStamp + 1 : 1;
  lastStamp = s;
  return sameStamp > 1 ? `${s}-${sameStamp}` : s;
};

/** AI settings as shown in Settings; the key itself is never sent back. */
function publicAi(s: AiSettings) {
  return { provider: s.provider, baseUrl: s.baseUrl, model: s.provider === "anthropic" && isAuto() ? "" : s.model, maxCostUsd: Number(process.env.QA_MAX_COST_USD) || 0, vision: s.vision, maxOutputTokens: s.maxOutputTokens, hasKey: Boolean(s.apiKey), team: ROLES.map((role) => ({ role, model: roleSettings(role).model, job: ROLE_INFO[role].job })) };
}

/**
 * AI settings from the Settings form. A blank key keeps the saved one, but only for the same
 * provider and address, so one provider's key is never sent to another.
 */
function aiFromBody(b: Record<string, unknown>, needModel = true): AiSettings {
  const saved = aiSettings();
  const provider = String(b.provider ?? "") === "openai" ? "openai" : "anthropic";
  const baseUrl = provider === "openai" ? String(b.baseUrl ?? "").trim().replace(/\/+$/, "") : "";
  if (provider === "openai") {
    try {
      if (!/^https?:$/.test(new URL(baseUrl).protocol)) throw new Error();
    } catch {
      throw new Error("Enter the provider's API address, e.g. https://api.groq.com/openai/v1");
    }
  }
  const sameEndpoint = provider === saved.provider && (provider === "anthropic" || baseUrl === saved.baseUrl);
  const typed = String(b.apiKey ?? "").trim();
  const apiKey = typed || (sameEndpoint ? saved.apiKey : provider === "anthropic" ? process.env.ANTHROPIC_API_KEY || "" : "");
  // Claude without a model: QA Agent picks one for each job.
  const model = String(b.model ?? "").trim() || (provider === "anthropic" ? "auto" : "");
  if (needModel && !model) throw new Error("Choose a model (use Load models, or type its name).");
  const max = Number(b.maxOutputTokens);
  return {
    provider,
    baseUrl,
    apiKey,
    model,
    vision: b.vision !== false,
    maxOutputTokens: Number.isFinite(max) && max >= 256 ? Math.floor(max) : provider === "anthropic" ? 64000 : 8192,
  };
}

/**
 * An AI provider's error, without its HTTP status: passed on as ours, a 401 for a wrong key would
 * look like "signed out" and send the page to the sign-in screen.
 */
async function askProvider<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (e) {
    const { status, message } = e as Error & { status?: number };
    throw new Error(status === 401 ? "The AI provider rejected this API key. Check that the whole key was copied and that it belongs to the chosen provider." : message);
  }
}

function requireReadyPanel(value: unknown) {
  const panel = parsePanel(String(value ?? ""));
  const status = describePanel(panel);
  if (!status.ready) {
    if (panel === "others") throw new Error("Others is not set up: add the site's address in Settings");
    throw new Error(`The ${panel} panel is not set up: add its URL and login in Settings`);
  }
  return panel;
}

function startRun(body: Record<string, unknown>): Job {
  const panel = requireReadyPanel(body.panel);
  const instructions = String(body.instructions ?? "").trim();
  if (!instructions) throw new Error("Describe the workflow to test first.");
  const module = String(body.module ?? "").trim();
  const about = String(body.about ?? "").trim();
  const testData = String(body.testData ?? "");
  const allowedActions = String(body.allowedActions ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const documents = parseUploads(body.files);
  return startTaskJob({ panel, module, about, instructions, testData, allowedActions, documents }, undefined, parseEmails(body.emailTo));
}

/** Uploaded files from a request body, keeping only the expected fields. */
function parseUploads(value: unknown): Upload[] {
  return (Array.isArray(value) ? value : [])
    .map((f: { name?: unknown; type?: unknown; data?: unknown }) => ({ name: String(f?.name ?? ""), type: String(f?.type ?? ""), data: String(f?.data ?? "") }))
    .filter((f) => f.name && f.data);
}

/** Run a written workflow; when it passes, remember it (or refresh the saved task it came from). */
function startTaskJob(input: TaskInput, savedTaskId?: string, emailTo: string[] = []): Job {
  const id = `${input.panel}-task-${stamp()}`;
  const title = `${input.module?.trim() || input.instructions.split("\n")[0].slice(0, 80)} (${input.panel})`;
  const caseFile = input.documents?.find((d) => isSpreadsheet(d.name, d.type) || isLegacySpreadsheet(d.name, d.type));
  if (caseFile) {
    // A test-case list is run case by case (own browser session and turn budget each) with one combined
    // report; as one task, every case shares a single budget and only the first ~20 get done.
    return startJob("run", id, title, async (job) => {
      const hooks = { onEvent: (e: RunEvent) => publish(job, e), signal: job.controller.signal };
      const cases = await readCaseList(caseFile).catch((e: Error) => {
        publish(job, { type: "status", text: `Could not read test cases from ${caseFile.name}: ${e.message}` });
        return null;
      });
      if (!cases) {
        publish(job, { type: "status", text: `${caseFile.name} has no test-case columns (ID/Title plus Steps or Expected Result); using it as a reference document.` });
        await executeTask(input, hooks, id);
        return;
      }
      const others = (input.documents ?? []).filter((d) => d !== caseFile);
      const suite: Suite = {
        id,
        panel: input.panel,
        module: input.module?.trim() || path.parse(caseFile.name).name,
        about: [
          input.about?.trim(),
          input.instructions.trim() && `Instructions from the QA engineer (they apply to every test case):\n${input.instructions.trim()}`,
          input.testData?.trim() && `Test data:\n${input.testData.trim()}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
        createdAt: new Date().toISOString(),
        model: config.model,
        files: [],
        summary: "",
        gaps: [],
        cases,
      };
      publish(job, {
        type: "status",
        text: `${caseFile.name} is a list of ${cases.length} test case(s). Running each in its own session, with one combined report${others.length ? ` (every case also gets: ${others.map((d) => d.name).join(", ")})` : ""}.`,
      });
      const docs = others.length ? (await toBlocks(others)).blocks : undefined;
      await executeSuite(suite, cases.map((c) => c.id), hooks, id, { docs, allowedActions: input.allowedActions });
    }, emailTo);
  }
  console.log(`\n> run ${id}\n  ${input.module ? `${input.module}: ` : ""}${input.instructions.split("\n")[0]}${savedTaskId ? `  (saved task ${savedTaskId})` : ""}`);
  return startJob("run", id, title, async (job) => {
    const { report, result } = await executeTask(input, { onEvent: (e) => publish(job, e), signal: job.controller.signal }, id);
    if (job.controller.signal.aborted) return;
    const { task, created } = await rememberRun(input, result, path.relative(config.paths.reports, report), savedTaskId);
    if (task && result.status === "pass") {
      publish(job, { type: "status", text: created ? `Remembered as a saved task: "${task.name}". Rerun it any time with new data.` : `Saved task "${task.name}" updated with this run.` });
    }
  }, emailTo);
}

async function startSavedTask(taskId: string, body: Record<string, unknown>): Promise<Job> {
  const task = await loadTask(taskId);
  requireReadyPanel(task.panel);
  assertSameSite(task.panel, task.site);
  const fields = (Array.isArray(body.fields) ? body.fields : task.fields).map((f: { name?: unknown; value?: unknown }) => ({
    name: String(f.name ?? ""),
    value: String(f.value ?? ""),
  }));
  const notes = typeof body.notes === "string" ? body.notes : task.notes;
  return startTaskJob(
    {
      panel: task.panel,
      module: task.module,
      about: task.about,
      instructions: task.instructions,
      testData: fieldsToTestData(fields, notes),
      allowedActions: task.allowedActions,
      knownPath: task.path,
      documents: await loadTaskDocuments(task),
    },
    task.id,
    parseEmails(body.emailTo),
  );
}

function startGenerate(body: Record<string, unknown>): Job {
  const panel = parsePanel(String(body.panel ?? ""));
  const module = String(body.module ?? "").trim();
  const about = String(body.about ?? "").trim();
  const uploads = parseUploads(body.files);
  const exploreLive = Boolean(body.exploreLive);
  if (exploreLive) requireReadyPanel(panel);
  const id = `generate-${panel}-${stamp()}`;
  console.log(`\n> generate ${id}: ${module} (${uploads.length} file(s))`);
  return startJob("generate", id, `Write test cases: ${module} (${panel})`, async (job) => {
    const log = (text: string) => publish(job, { type: "status", text });
    log(`Reading ${uploads.length} file(s) for "${module}"…`);
    const suite = await generateSuite(
      { panel, module, about, uploads, exploreLive, startPath: String(body.startPath ?? "") },
      log,
      job.controller.signal,
    );
    publish(job, { type: "suite", id: suite.id });
  });
}

async function startSuiteRun(suiteId: string, body: Record<string, unknown>): Promise<Job> {
  const suite = await loadSuite(suiteId);
  requireReadyPanel(suite.panel);
  assertSameSite(suite.panel, suite.site);
  const caseIds = (Array.isArray(body.caseIds) ? body.caseIds : []).map(String);
  if (!caseIds.length) throw new Error("Select at least one test case to run.");
  const id = `${suite.panel}-suite-${stamp()}`;
  console.log(`\n> run ${id}: ${suite.module}, ${caseIds.length} case(s)`);
  const emailTo = parseEmails(body.emailTo);
  const allowedActions = (Array.isArray(body.allowedActions) ? body.allowedActions.map(String) : String(body.allowedActions ?? "").split(","))
    .map((a) => a.trim())
    .filter(Boolean);
  return startJob(
    "run",
    id,
    `${suite.module}: ${caseIds.length} case(s) (${suite.panel})`,
    async (job) => {
      // The documents and design screenshots the suite was written from: "ui" cases are judged against them.
      const uploads = await loadSuiteUploads(suite);
      const { blocks, skipped } = uploads.length ? await toBlocks(uploads) : { blocks: [], skipped: [] };
      for (const s of skipped) publish(job, { type: "status", text: `Reference file not used: ${s}` });
      if (blocks.length) publish(job, { type: "status", text: `Every case reads the suite's ${uploads.length - skipped.length} reference file(s) first.` });
      return executeSuite(suite, caseIds, { onEvent: (e) => publish(job, e), signal: job.controller.signal }, id, {
        docs: blocks.length ? blocks : undefined,
        allowedActions: allowedActions.length ? allowedActions : undefined,
      });
    },
    emailTo,
  );
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".csv": "text/csv; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".log": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
  ".tsv": "text/tab-separated-values; charset=utf-8",
};

/** Serve a file from inside `root`, refusing anything that escapes it. `rel` is already URL-decoded. */
async function serveFile(root: string, rel: string, res: http.ServerResponse) {
  const base = path.resolve(root);
  const file = path.resolve(base, rel);
  if (file === base || !file.startsWith(base + path.sep)) return send(res, 403, { error: "Forbidden" });
  try {
    send(res, 200, await fs.readFile(file), TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream");
  } catch {
    send(res, 404, { error: "Not found" });
  }
}

const server = http.createServer(async (req, res) => {
  if (!hostAllowed(req)) {
    return send(res, 421, { error: `Unknown host name "${req.headers.host ?? ""}". Add it to UI_HOSTS in the .env file and restart QA Agent.` });
  }
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  try {
    // Only this page may change things, so another website can't drive the browser or read settings.
    if (req.method !== "GET") {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
        return send(res, 403, { error: "Cross-origin request refused" });
      }
    }

    // ---- Public: sign-in page, health check, icons ----
    if (req.method === "GET" && url.pathname === "/api/health") return send(res, 200, { ok: true, app: "qa-agent" });
    if (req.method === "GET" && parts[0] === "assets") {
      return serveFile(path.join(config.paths.root, "ui", "assets"), parts.slice(1).join("/"), res);
    }
    if (req.method === "GET" && url.pathname === "/login") {
      if (roleOf(req)) return send(res, 302, "", "text/plain", { location: "/" });
      return send(res, 200, await fs.readFile(LOGIN_PAGE), TYPES[".html"]);
    }
    if (req.method === "POST" && url.pathname === "/api/login") {
      if (!SHARE) return send(res, 400, { error: "Sharing is off; open QA Agent on this PC." });
      const result = signIn(req, String((await readJson(req)).password ?? ""));
      if (!result.role) return send(res, 401, { error: result.error });
      const token = crypto.randomBytes(32).toString("hex");
      sessions.set(token, { role: result.role, expires: Date.now() + SESSION_HOURS * 3_600_000 });
      return send(res, 200, { role: result.role }, "application/json", {
        "set-cookie": `qa_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}${isHttps(req) ? "; Secure" : ""}`,
      });
    }
    if (req.method === "POST" && url.pathname === "/api/logout") {
      const token = sessionToken(req);
      if (token) sessions.delete(token);
      return send(res, 200, { ok: true }, "application/json", { "set-cookie": "qa_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" });
    }

    // ---- Everything else needs a signed-in user (this PC counts as the owner) ----
    const role = roleOf(req);
    if (!role) {
      if (req.method === "GET" && !url.pathname.startsWith("/api/")) return send(res, 302, "", "text/plain", { location: "/login" });
      return send(res, 401, { error: "Please sign in again." });
    }

    if (req.method === "GET" && url.pathname === "/") return send(res, 200, await fs.readFile(PAGE), TYPES[".html"]);

    if (req.method === "GET" && url.pathname === "/api/whoami") {
      return send(res, 200, { role, local: isOwnerPc(req), share: SHARE, shareUrls: role === "admin" && LOCAL_ADMIN ? shareUrls() : [] });
    }

    if (req.method === "GET" && url.pathname === "/api/panels") {
      const ai = aiSettings();
      let aiReady = true;
      try {
        assertAiReady(ai);
      } catch {
        aiReady = false;
      }
      return send(res, 200, {
        panels: PANELS.map(describePanel),
        active: active?.id ?? null,
        activeKind: active?.kind ?? null,
        model: ai.model,
        ai: { provider: ai.provider, model: ai.provider === "anthropic" && isAuto() ? "Automatic" : ai.model, ready: aiReady, vision: ai.vision },
        browserVisible: showBrowser(),
        server: !LOCAL_ADMIN,
      });
    }

    if (req.method === "GET" && url.pathname === "/api/queue") {
      const view = (j: Job) => ({ id: j.id, kind: j.kind, title: j.title });
      return send(res, 200, { active: active ? view(active) : null, waiting: queue.map(view) });
    }

    // ---- Settings (per-panel URL and login): owner only ----
    if (parts[0] === "api" && parts[1] === "settings" && role !== "admin") {
      return send(res, 403, { error: "Only the QA Agent owner can view or change panel logins. Sign in with the admin password." });
    }
    if (req.method === "GET" && url.pathname === "/api/settings") return send(res, 200, PANELS.map(readPanelSettings));

    // ---- AI provider settings (owner only, covered by the check above) ----
    if (req.method === "GET" && url.pathname === "/api/settings/ai") return send(res, 200, publicAi(aiSettings()));
    if (req.method === "POST" && url.pathname === "/api/settings/ai") {
      if (active) return send(res, 409, { error: "Wait for the current run to finish before changing the AI provider." });
      const body = await readJson(req);
      const next = aiFromBody(body);
      const cap = Number(body.maxCostUsd ?? process.env.QA_MAX_COST_USD ?? 0);
      if (!Number.isFinite(cap) || cap < 0) throw new Error("The spending limit must be a number in US dollars, or 0 for no limit.");
      writeSharedEnv({
        QA_MAX_COST_USD: cap ? String(cap) : "",
        AI_PROVIDER: next.provider,
        AI_BASE_URL: next.provider === "openai" ? next.baseUrl : "",
        AI_API_KEY: next.apiKey === aiSettings().apiKey && next.provider === "anthropic" && !process.env.AI_API_KEY ? "" : next.apiKey,
        AI_MODEL: next.model,
        AI_VISION: next.vision ? "" : "false",
        AI_MAX_OUTPUT_TOKENS: String(next.maxOutputTokens),
      });
      resetAvailability();
      console.log(`  AI provider saved: ${next.provider} ${next.model}${next.baseUrl ? ` (${next.baseUrl})` : ""}`);
      return send(res, 200, publicAi(aiSettings()));
    }
    if (req.method === "POST" && url.pathname === "/api/settings/ai/models") {
      return send(res, 200, { models: await askProvider(listModels(aiFromBody(await readJson(req), false))) });
    }
    if (req.method === "POST" && url.pathname === "/api/settings/ai/test") {
      const s = aiFromBody(await readJson(req));
      return send(res, 200, await askProvider(s.model === "auto" ? testTeam(s) : testConnection(s)));
    }
    // ---- Email (SMTP) settings (owner only, covered by the check above) ----
    if (req.method === "GET" && url.pathname === "/api/settings/email") return send(res, 200, publicMail(mailSettings()));
    if (req.method === "POST" && url.pathname === "/api/settings/email") {
      const m = mailFromBody(await readJson(req));
      writeSharedEnv({
        SMTP_HOST: m.host,
        SMTP_PORT: String(m.port),
        SMTP_SECURE: String(m.secure),
        SMTP_USER: m.user,
        SMTP_PASS: m.pass,
        MAIL_FROM: m.from,
        REPORT_EMAILS: m.defaultTo.join(","),
      });
      console.log(`  email settings saved: ${m.host}:${m.port}`);
      return send(res, 200, publicMail(mailSettings()));
    }
    if (req.method === "POST" && url.pathname === "/api/settings/email/test") {
      const b = await readJson(req);
      return send(res, 200, { message: await sendTestMail(mailFromBody(b), parseEmails(b.to)) });
    }
    if (req.method === "POST" && parts[0] === "api" && parts[1] === "settings" && parts[2]) {
      const panel = parsePanel(parts[2]);
      if (active) return send(res, 409, { error: "Wait for the current run to finish before changing settings." });
      const b = await readJson(req);
      const saved = writePanelSettings(panel, {
        baseUrl: String(b.baseUrl ?? ""),
        loginPath: String(b.loginPath ?? ""),
        username: String(b.username ?? ""),
        password: String(b.password ?? ""),
        allowedHosts: String(b.allowedHosts ?? ""),
        needsLogin: Boolean(b.needsLogin),
        rules: String(b.rules ?? ""),
      });
      console.log(`  settings saved for ${panel} (${saved.baseUrl})`);
      return send(res, 200, saved);
    }

    // ---- Finished runs of this app and of Claude Code, their findings and their review ----
    if (req.method === "GET" && url.pathname === "/api/runs") return send(res, 200, await listRuns());
    if (req.method === "GET" && url.pathname === "/api/cost") {
      if (role !== "admin") return send(res, 403, { error: "Only the QA Agent owner can see costs." });
      return send(res, 200, costSummary(url.searchParams.get("month") ?? undefined));
    }
    if (parts[0] === "api" && parts[1] === "review" && parts[2] && parts[3]) {
      // Owner only, reading too: it shows the findings that were rejected.
      if (role !== "admin") return send(res, 403, { error: "Only the QA Agent owner can review findings. Sign in with the admin password." });
      if (req.method === "GET") return send(res, 200, await reviewOf(parts[2], parts[3]));
      if (req.method === "POST") {
        if (jobs.get(parts[3])?.done === false) return send(res, 409, { error: "This run has not finished yet." });
        return send(res, 200, await saveReview(parts[2], parts[3], await readJson(req, 5 * 1024 * 1024)));
      }
    }
    if (req.method === "POST" && url.pathname === "/api/runs/hide") {
      if (role !== "admin") return send(res, 403, { error: "Only the QA Agent owner can hide runs." });
      const b = await readJson(req);
      await setHidden(String(b.source), String(b.id), b.hidden !== false);
      return send(res, 200, { ok: true });
    }
    // Recipients pre-filled in the run form (everyone may see these; SMTP details stay owner-only).
    if (req.method === "GET" && url.pathname === "/api/email") {
      const m = mailSettings();
      return send(res, 200, { ready: mailReady(m), defaultTo: m.defaultTo.join(", ") });
    }
    if (req.method === "GET" && url.pathname === "/api/bugs") return send(res, 200, await listBugs());

    // ---- Written workflow run ----
    if (req.method === "POST" && url.pathname === "/api/run") return send(res, 200, jobRef(startRun(await readJson(req, 45 * 1024 * 1024))));

    // ---- Saved tasks (remembered after a pass; rerun with new data) ----
    if (req.method === "GET" && url.pathname === "/api/tasks") return send(res, 200, await listTasks());
    if (parts[0] === "api" && parts[1] === "tasks" && parts[2]) {
      if (req.method === "POST" && parts[3] === "run") return send(res, 200, jobRef(await startSavedTask(parts[2], await readJson(req))));
      if (req.method === "GET" && parts[3] === "files" && parts[4]) return serveFile(taskFilesDir(parts[2]), parts.slice(4).join("/"), res);
      if (req.method === "DELETE" && parts.length === 3) {
        if (role !== "admin") return send(res, 403, { error: "Only the QA Agent owner can delete saved tasks." });
        await deleteTask(parts[2]);
        return send(res, 200, { ok: true });
      }
    }

    // ---- Generated suites ----
    if (req.method === "POST" && url.pathname === "/api/suites/generate") {
      return send(res, 200, jobRef(startGenerate(await readJson(req, 45 * 1024 * 1024))));
    }
    if (req.method === "GET" && url.pathname === "/api/suites") return send(res, 200, await listSuites());
    if (parts[0] === "api" && parts[1] === "suites" && parts[2]) {
      const suiteId = parts[2];
      if (req.method === "GET" && parts.length === 3) return send(res, 200, await loadSuite(suiteId));
      if (req.method === "GET" && parts[3] === "xlsx") {
        const suite = await loadSuite(suiteId);
        const name = suiteXlsxName(suite);
        return send(res, 200, await suiteXlsx(suite), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", {
          "content-disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        });
      }
      if (req.method === "GET" && parts[3] === "csv") {
        const suite = await loadSuite(suiteId);
        return send(res, 200, suiteCsv(suite), "text/csv; charset=utf-8", {
          "content-disposition": `attachment; filename="${suite.id}.csv"`,
        });
      }
      if (req.method === "GET" && parts[3] === "files" && parts[4]) {
        return serveFile(path.join(SUITES, path.basename(suiteId)), parts.slice(4).join("/"), res);
      }
      if (req.method === "POST" && parts[3] === "run") {
        return send(res, 200, jobRef(await startSuiteRun(suiteId, await readJson(req))));
      }
    }

    // ---- Live events and stop, for any job ----
    if (parts[0] === "api" && parts[1] === "runs" && parts[2]) {
      const job = jobs.get(parts[2]);
      if (!job) return send(res, 404, { error: "Unknown run" });
      if (req.method === "GET" && parts[3] === "events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        for (const e of job.events) res.write(`data: ${JSON.stringify(e)}\n\n`);
        if (job.done) {
          res.write("event: end\ndata: {}\n\n");
          return res.end();
        }
        job.listeners.add(res);
        req.on("close", () => job.listeners.delete(res));
        return;
      }
      // Email this run's report: when it finishes, or right away if it already has.
      if (req.method === "POST" && parts[3] === "email") {
        if (job.kind !== "run") return send(res, 400, { error: "Only test runs have a report to email." });
        const to = parseEmails((await readJson(req)).to);
        if (!to.length) return send(res, 400, { error: "Enter at least one email address." });
        if (!mailReady()) return send(res, 400, { error: "Email is not set up yet: open Settings > Email." });
        if (!job.done) {
          job.emailTo = to;
          publish(job, { type: "status", text: `The report will be emailed to ${to.join(", ")} when the test finishes.` });
          return send(res, 200, { message: `Will email the report to ${to.join(", ")} when the test finishes.`, queued: true });
        }
        const result = [...job.events].reverse().find((e) => e.type === "result") as { report?: string } | undefined;
        if (!result?.report) return send(res, 400, { error: "This run wrote no report." });
        return send(res, 200, { message: await sendReportEmail(path.join(config.paths.reports, path.dirname(result.report)), to) });
      }
      if (req.method === "POST" && parts[3] === "stop") {
        stopJob(job);
        return send(res, 200, { ok: true });
      }
    }

    // ---- Shareable report download (PDF or single-file HTML), made on demand for older runs ----
    if (req.method === "GET" && parts[0] === "api" && parts[1] === "reports" && parts[2] && parts[3] === "download") {
      const outDir = runDir(url.searchParams.get("source") ?? "app", parts[2]);
      const kind = url.searchParams.get("as") === "html" ? "html" : "pdf";
      const file = path.join(outDir, kind === "pdf" ? "report.pdf" : "report-share.html");
      const report = JSON.parse(await fs.readFile(path.join(outDir, "results.json"), "utf8").catch(() => {
        throw Object.assign(new Error("This run has no report yet."), { status: 404 });
      }));
      if (!(await fs.access(file).then(() => true, () => false))) await exportShareable(outDir);
      const name = shareName(report, kind);
      return send(res, 200, await fs.readFile(file), kind === "pdf" ? TYPES[".pdf"] : TYPES[".html"], {
        "content-disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      });
    }

    // ---- Email any finished report ----
    if (req.method === "POST" && parts[0] === "api" && parts[1] === "reports" && parts[2] && parts[3] === "email") {
      const outDir = runDir(url.searchParams.get("source") ?? "app", parts[2]);
      if (!(await fs.access(path.join(outDir, "results.json")).then(() => true, () => false))) return send(res, 404, { error: "This run has no report yet." });
      const to = parseEmails((await readJson(req)).to);
      if (!to.length) return send(res, 400, { error: "Enter at least one email address." });
      return send(res, 200, { message: await sendReportEmail(outDir, to) });
    }

    if (req.method === "GET" && parts[0] === "claude-runs" && parts[1]) {
      const rel = parts.slice(2).join("/");
      if (!servable(rel)) return send(res, 404, { error: "Not found" });
      return serveFile(runDir("claude", parts[1]), rel, res);
    }
    if (req.method === "GET" && url.pathname === "/runs.js") return serveFile(path.join(config.paths.root, "ui"), "runs.js", res);
    // What the reviewer rejected stays on this computer.
    if (parts[0] === "reports" && /^(results-all\.json|review-.*|hidden\.flag)$/i.test(parts[2] ?? "")) return send(res, 404, { error: "Not found" });
    if (req.method === "GET" && parts[0] === "reports") return serveFile(config.paths.reports, parts.slice(1).join("/"), res);

    send(res, 404, { error: "Not found" });
  } catch (e) {
    const err = e as Error & { status?: number };
    send(res, err.status ?? 400, { error: err.message.split("\n")[0] });
  }
});

server.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. QA Agent may already be running: open http://localhost:${PORT}`);
  } else {
    console.error(e.message);
  }
  process.exit(1);
});

server.listen(PORT, BIND, () => {
  console.log(`QA agent UI: http://localhost:${PORT}`);
  if (SHARE) {
    console.log(`Shared on the office network (team password needed):`);
    for (const u of shareUrls()) console.log(`  ${u}`);
  } else {
    console.log("Only this PC can open it (set UI_SHARE=lan in .env to share on the office network).");
  }
  for (const p of PANELS.map(describePanel)) {
    console.log(`  ${p.panel.padEnd(8)} ${p.baseUrl || `(not set up: use Settings)`}${p.hasLogin ? "" : "  [no login]"}`);
  }
  const ai = aiSettings();
  console.log(`  AI       ${ai.provider === "anthropic" ? "Anthropic" : ai.baseUrl} · ${ai.model || "(no model: use Settings > AI provider)"}`);
  console.log(`  Browser  ${showBrowser() ? "visible Chrome window" : "hidden (server mode)"} · data in ${config.paths.data}`);
});
