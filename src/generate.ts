import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { config, PANELS } from "./config.js";
import type { Exploration } from "./explore.js";
import { generateStructuredBatch } from "./ai.js";
import { generateJson } from "./llm.js";

// ---------- Feature files ----------

export const FeatureSchema = z.object({
  name: z.string().regex(/^[a-z0-9_-]+$/i, "name must be file-safe"),
  description: z.string(),
  /** Which app this feature lives in; picks .env.<panel> for URL and login. */
  panel: z.enum(PANELS).optional(),
  startPath: z.string().optional(),
  /** Several entry points to explore; takes precedence over startPath. */
  startPaths: z.array(z.string()).optional(),
  requiresAuth: z.boolean().optional(),
  maxPages: z.number().int().positive().optional(),
  focus: z.array(z.string()).optional(),
  /** Concrete values the LLM should use in fill steps and boundary tests. */
  testData: z.record(z.string(), z.unknown()).optional(),
  /** Element names that may be clicked even though they look destructive (e.g. "Reject"). */
  allowedActions: z.array(z.string()).optional(),
});
export type Feature = z.infer<typeof FeatureSchema>;

export async function loadFeature(file: string): Promise<Feature> {
  const raw = YAML.parse(await fs.readFile(file, "utf8"));
  return FeatureSchema.parse(raw);
}

// ---------- Test plan (LLM output) ----------

const TargetSchema = z.object({
  by: z.enum(["role", "label", "placeholder", "text", "testId", "css"]),
  role: z.string().nullable().describe("ARIA role when by='role', e.g. 'button', 'link', 'textbox'; otherwise null"),
  name: z.string().describe("Accessible name, label text, placeholder, visible text, test id, or CSS selector"),
});

const StepSchema = z.object({
  action: z.enum(["goto", "click", "fill", "select", "check", "press", "expectVisible", "expectText", "expectUrl"]),
  target: TargetSchema.nullable().describe("Element to act on; null for goto and expectUrl"),
  value: z
    .string()
    .nullable()
    .describe("Path for goto, text for fill/expectText, option for select, key for press, URL fragment for expectUrl"),
  description: z.string(),
});

const TestCaseSchema = z.object({
  title: z.string(),
  type: z.enum(["positive", "negative", "boundary", "permission"]),
  priority: z.enum(["high", "medium", "low"]),
  expected: z.string().describe('Expected outcome; prefix with "ASSUMPTION:" if not confirmed by the snapshots'),
  steps: z.array(StepSchema),
});

/** What the LLM returns. */
const GeneratedPlanSchema = z.object({
  feature: z.string(),
  tests: z.array(TestCaseSchema),
});

/** What is stored on disk: each test must be approved by a human before codegen emits it. */
export const TestPlanSchema = z.object({
  feature: z.string(),
  tests: z.array(TestCaseSchema.extend({ approved: z.boolean().default(false) })),
});
export type TestPlan = z.infer<typeof TestPlanSchema>;
export type Step = z.infer<typeof StepSchema>;

const SYSTEM = `You are a senior QA engineer writing end-to-end UI tests for a web application.
You are given accessibility (ARIA) snapshots of pages that were actually crawled.
Only reference elements that appear in those snapshots - never invent elements.
Prefer locators in this order: role+name, label, placeholder, text, testId, css.
Each test must start with a 'goto' step using a path relative to the base URL,
be independent of other tests, and end with at least one assertion step.
Cover positive flows, negative/validation cases, boundary values, and permission checks.
Use the provided test data values where relevant.
Do not click anything named like delete, remove, pay, purchase, send, cancel, or logout
unless it is listed in allowedActions. Codegen drops any test that does.`;

export async function generatePlan(feature: Feature, exploration: Exploration): Promise<TestPlan> {
  const generated = await generateJson({ schema: GeneratedPlanSchema, system: SYSTEM, prompt: await planPrompt(feature, exploration) });
  return savePlan(feature, generated);
}

/** Plans for several features at half price, through the Batches API. Failed ones are reported at the end. */
export async function generatePlansBatch(jobs: { feature: Feature; exploration: Exploration }[]): Promise<void> {
  const items = await Promise.all(jobs.map(async (j) => ({ id: j.feature.name, content: await planPrompt(j.feature, j.exploration) })));
  if (new Set(items.map((i) => i.id)).size !== items.length) throw new Error("Two feature files have the same name; rename one.");
  const answers = await generateStructuredBatch({ role: "designer", schema: GeneratedPlanSchema, system: SYSTEM, maxTokens: 32000, items, onStatus: (t) => console.log(`  ${t}`) });
  const failed: string[] = [];
  for (const { feature } of jobs) {
    const a = answers.get(feature.name);
    if (a?.ok) await savePlan(feature, a.data);
    else failed.push(`${feature.name} (${a?.error ?? "no answer"})`);
  }
  if (failed.length) throw new Error(`No plan for: ${failed.join(", ")}`);
}

async function planPrompt(feature: Feature, exploration: Exploration): Promise<string> {
  const pages = exploration.pages
    .map((p) => `### ${p.title || "(untitled)"}\nURL: ${p.url}\n\`\`\`yaml\n${p.aria}\n\`\`\``)
    .join("\n\n");

  const focus = feature.focus?.length ? `Focus areas:\n${feature.focus.map((f) => `- ${f}`).join("\n")}\n` : "";
  const testData = feature.testData ? `Test data:\n${JSON.stringify(feature.testData, null, 2)}\n` : "";
  const allowed = `allowedActions: ${JSON.stringify(feature.allowedActions ?? [])}\n`;
  const previous = await loadPlan(feature.name).catch(() => undefined);
  const keepTitles = previous?.tests.length
    ? `Existing test titles (reuse the exact title when you write an equivalent test):\n${previous.tests.map((t) => `- ${t.title}`).join("\n")}\n`
    : "";
  return `Feature: ${feature.name}
Description: ${feature.description}
${focus}${testData}${allowed}${keepTitles}Base URL: ${exploration.baseUrl}

Crawled pages:

${pages}

Write a focused test plan (typically 5-15 tests) covering the focus areas.`;

}

async function savePlan(feature: Feature, generated: z.infer<typeof GeneratedPlanSchema>): Promise<TestPlan> {
  const previous = await loadPlan(feature.name).catch(() => undefined);
  const plan: TestPlan = {
    feature: feature.name,
    tests: generated.tests.map((t) => ({ ...t, approved: false })),
  };
  if (previous) carryOverApprovals(previous, plan);

  await fs.mkdir(config.paths.plans, { recursive: true });
  const out = path.join(config.paths.plans, `${feature.name}.json`);
  await fs.writeFile(out, JSON.stringify(plan, null, 2));
  await fs.writeFile(out.replace(/\.json$/, ".csv"), toCsv(plan));
  console.log(`  saved ${plan.tests.length} test(s) -> ${path.relative(config.paths.root, out)} (+ .csv for review)`);
  return plan;
}

const titleKey = (title: string) => title.trim().replace(/\s+/g, " ").toLowerCase();
// Descriptions are ignored: rewording a step's comment doesn't change what the test does.
const stepKey = (steps: Step[]) => JSON.stringify(steps.map((s) => [s.action, s.target?.by, s.target?.role, s.target?.name, s.value]));
const sameSteps = (a: Step[], b: Step[]) => stepKey(a) === stepKey(b);

/** Keep "approved" on regenerated tests whose title and steps match an approved test in the previous plan. */
function carryOverApprovals(previous: TestPlan, plan: TestPlan) {
  const approved = new Map(previous.tests.filter((t) => t.approved).map((t) => [titleKey(t.title), t]));
  if (approved.size === 0) return;

  let kept = 0;
  for (const t of plan.tests) {
    const old = approved.get(titleKey(t.title));
    if (!old) continue;
    approved.delete(titleKey(t.title));
    // The reviewer approved specific steps; new steps need a fresh review.
    if (!sameSteps(old.steps, t.steps)) {
      console.warn(`  approval reset, steps changed: "${t.title}"`);
      continue;
    }
    t.approved = true;
    kept++;
  }
  console.log(`  carried over ${kept} approval(s)`);
  for (const old of approved.values()) console.warn(`  approved test no longer generated: "${old.title}"`);
}

/** Read-only review copy for Excel. Approval is recorded in the JSON, not here. */
function toCsv(plan: TestPlan): string {
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const header = ["#", "Title", "Type", "Priority", "Steps", "Expected", "Approved"];
  const rows = plan.tests.map((t, i) =>
    [i + 1, t.title, t.type, t.priority, t.steps.map((s, n) => `${n + 1}. ${s.description}`).join("\n"), t.expected, t.approved]
      .map(esc)
      .join(","),
  );
  return [header.join(","), ...rows].join("\r\n");
}

export async function loadPlan(featureName: string): Promise<TestPlan> {
  const file = path.join(config.paths.plans, `${featureName}.json`);
  return TestPlanSchema.parse(JSON.parse(await fs.readFile(file, "utf8")));
}
