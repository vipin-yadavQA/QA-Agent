import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config, siteOf, type Panel } from "./config.js";
import type { TaskInput } from "./execute.js";
import type { ActionLog, TestResult } from "./report.js";
import { storeUploads, type SuiteFile, type Upload } from "./suites.js";

/**
 * Saved tasks: every workflow that passes is remembered with its data (as editable fields) and the
 * path that worked, so it can be rerun with new data. Stored in .qa/tasks/<id>.json.
 */

export interface Field {
  name: string;
  value: string;
}

export interface SavedTask {
  id: string;
  name: string;
  panel: Panel;
  /** "others" only: the site the test passed on. */
  site?: string;
  module: string;
  about: string;
  instructions: string;
  allowedActions: string[];
  fields: Field[];
  /** Free-text test data that isn't "Name: value" shaped. */
  notes: string;
  /** Steps from the most recent passing run, in plain words. */
  path: string[];
  createdAt: string;
  updatedAt: string;
  runs: { at: string; status: string; report: string; bugs: number }[];
  /** Reference documents from the last passing run, stored in .qa/tasks/<id>/ and reused on reruns. */
  documents?: SuiteFile[];
}

const tasksDir = () => path.join(config.paths.data, ".qa", "tasks");
const MAX_RUNS_KEPT = 30;
const MAX_PATH_STEPS = 60;

/** Split "Email: x" / "Qty = 5" lines into fields; anything else stays as notes. */
export function parseFields(testData: string): { fields: Field[]; notes: string } {
  const fields: Field[] = [];
  const notes: string[] = [];
  for (const line of testData.split(/\r?\n/)) {
    const m = line.match(/^\s*([^:=]{1,60}?)\s*[:=]\s*(.+?)\s*$/);
    // "https://..." would otherwise parse as a field called "https".
    if (m && !m[2].startsWith("//") && !/^https?$/i.test(m[1])) fields.push({ name: m[1].trim(), value: m[2] });
    else if (line.trim()) notes.push(line.trim());
  }
  return { fields, notes: notes.join("\n") };
}

export function fieldsToTestData(fields: Field[], notes = ""): string {
  return [...fields.filter((f) => f.name.trim()).map((f) => `${f.name.trim()}: ${f.value}`), notes.trim()].filter(Boolean).join("\n");
}

function describeTarget(t?: { by?: string; role?: string | null; name?: string }): string {
  if (!t?.name) return "the element";
  const kind = t.by === "role" ? t.role || "element" : t.by === "label" || t.by === "placeholder" ? "field" : t.by === "testId" ? "element" : "text";
  return `${kind} "${t.name}"`;
}

/** Turn the successful actions of a run into short plain-language steps. */
export function pathFromLog(log: ActionLog[]): string[] {
  const steps: string[] = [];
  for (const entry of log) {
    if (!entry.ok) continue;
    const i = (entry.input ?? {}) as { path?: string; target?: { by?: string; role?: string | null; name?: string }; value?: string; option?: string; checked?: boolean; key?: string };
    let s: string | undefined;
    switch (entry.tool) {
      case "navigate":
        s = `Go to ${i.path}`;
        break;
      case "click":
        s = `Click ${describeTarget(i.target)}`;
        break;
      case "fill":
        s = `Type "${i.value}" into ${describeTarget(i.target)}`;
        break;
      case "select":
        s = `Choose "${i.option}" in ${describeTarget(i.target)}`;
        break;
      case "check":
        s = `${i.checked ? "Tick" : "Untick"} ${describeTarget(i.target)}`;
        break;
      case "press":
        s = `Press ${i.key}`;
        break;
    }
    if (s && steps[steps.length - 1] !== s) steps.push(s);
  }
  return steps.slice(0, MAX_PATH_STEPS);
}

/** Fields typed by the user, plus values the tester chose that aren't already covered. */
function mergeFields(given: Field[], used: { field: string; value: string }[] = []): Field[] {
  const out = [...given];
  const names = new Set(given.map((f) => f.name.toLowerCase()));
  const values = new Set(given.map((f) => f.value.trim().toLowerCase()));
  for (const u of used) {
    const name = u.field.trim();
    if (!name || names.has(name.toLowerCase()) || values.has(u.value.trim().toLowerCase())) continue;
    out.push({ name, value: u.value });
    names.add(name.toLowerCase());
  }
  return out;
}

function taskId(input: Pick<TaskInput, "panel" | "module" | "instructions">): string {
  const key = `${input.panel}${siteOf(input.panel) ?? ""}\n${(input.module ?? "").trim().toLowerCase()}\n${input.instructions.trim().replace(/\s+/g, " ").toLowerCase()}`;
  const hash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
  const slug = ((input.module || input.instructions).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "task").slice(0, 40);
  return `${input.panel}-${slug}-${hash}`;
}

async function save(task: SavedTask) {
  await fs.mkdir(tasksDir(), { recursive: true });
  await fs.writeFile(path.join(tasksDir(), `${task.id}.json`), JSON.stringify(task, null, 2));
}

export async function loadTask(id: string): Promise<SavedTask> {
  if (!/^[\w.-]+$/.test(id)) throw new Error("Bad task id");
  return JSON.parse(await fs.readFile(path.join(tasksDir(), `${id}.json`), "utf8"));
}

export async function listTasks(): Promise<SavedTask[]> {
  const names = await fs.readdir(tasksDir()).catch(() => [] as string[]);
  const out: SavedTask[] = [];
  for (const n of names.filter((f) => f.endsWith(".json"))) {
    try {
      out.push(JSON.parse(await fs.readFile(path.join(tasksDir(), n), "utf8")));
    } catch {
      // Ignore unreadable files.
    }
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function deleteTask(id: string) {
  await loadTask(id); // validates the id and that it exists
  await fs.rm(path.join(tasksDir(), `${id}.json`));
  await fs.rm(taskFilesDir(id), { recursive: true, force: true });
}

/** Folder holding a saved task's reference documents. */
export function taskFilesDir(id: string): string {
  if (!/^[\w.-]+$/.test(id)) throw new Error("Bad task id");
  return path.join(tasksDir(), id);
}

/** A saved task's documents, ready to hand to the tester again. */
export async function loadTaskDocuments(task: SavedTask): Promise<Upload[]> {
  const out: Upload[] = [];
  for (const d of task.documents ?? []) {
    const data = await fs.readFile(path.join(taskFilesDir(task.id), path.basename(d.stored))).catch(() => undefined);
    if (!data) continue;
    const ext = path.extname(d.stored).toLowerCase();
    const type = d.kind === "image" ? `image/${ext === ".jpg" ? "jpeg" : ext.slice(1)}` : ext === ".pdf" ? "application/pdf" : "application/octet-stream";
    out.push({ name: d.name, type, data: data.toString("base64") });
  }
  return out;
}

/**
 * Record a finished run. A pass creates or refreshes the saved task (data fields and path);
 * other results only add to the history of a task that already exists.
 */
export async function rememberRun(
  input: TaskInput,
  result: TestResult,
  report: string,
  existingId?: string,
): Promise<{ task?: SavedTask; created: boolean }> {
  const id = existingId ?? taskId(input);
  const previous = await loadTask(id).catch(() => undefined);
  const run = { at: new Date().toISOString(), status: result.status, report, bugs: result.discrepancies.length };

  if (result.status !== "pass") {
    if (!previous) return { created: false };
    previous.runs = [run, ...previous.runs].slice(0, MAX_RUNS_KEPT);
    previous.updatedAt = run.at;
    await save(previous);
    return { task: previous, created: false };
  }

  const { fields, notes } = parseFields(input.testData ?? "");
  // The saved task keeps the documents of its last passing run.
  await fs.rm(taskFilesDir(id), { recursive: true, force: true });
  const documents = input.documents?.length ? await storeUploads(taskFilesDir(id), input.documents) : [];
  const firstStep = input.instructions.trim().split("\n")[0].slice(0, 80);
  const task: SavedTask = {
    id,
    name: previous?.name ?? (input.module?.trim() ? `${input.module.trim()}: ${firstStep}` : firstStep),
    panel: input.panel,
    site: siteOf(input.panel),
    module: input.module?.trim() ?? "",
    about: input.about?.trim() ?? "",
    instructions: input.instructions.trim(),
    allowedActions: input.allowedActions ?? [],
    fields: mergeFields(fields, result.dataUsed),
    notes,
    path: pathFromLog(result.log),
    createdAt: previous?.createdAt ?? run.at,
    updatedAt: run.at,
    runs: [run, ...(previous?.runs ?? [])].slice(0, MAX_RUNS_KEPT),
    documents,
  };
  await save(task);
  return { task, created: !previous };
}
