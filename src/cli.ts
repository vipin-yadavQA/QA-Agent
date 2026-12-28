import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { codegen } from "./codegen.js";
import { config, parsePanel, usePanel, type Panel } from "./config.js";
import { execute } from "./execute.js";
import { explore, loadExploration } from "./explore.js";
import { generatePlan, generatePlansBatch, loadFeature, loadPlan, type Feature } from "./generate.js";
import { Meter, readLedger, withMeter } from "./ledger.js";
import { ROLES } from "./models.js";
import { roleSettings } from "./ai.js";

const USAGE = `Usage: npm run qa -- <command> [--feature <file>]

Commands:
  explore    Crawl the app and save ARIA snapshots to .qa/explore/
  generate   Ask the LLM for a test plan from the exploration -> .qa/plans/
  codegen    Turn the approved tests in the plan into a Playwright spec -> tests/generated/
  all        explore + generate (then review the plan and run codegen or execute)
  execute    Manual testing: an AI tester runs the approved tests in a real browser
             and writes a discrepancy report -> .qa/reports/
  cost       What the AI calls of a month cost, per role, model and run (from .qa/usage/)
  team       Which model does which job with the current settings

Options:
  -f, --feature <file>   Feature YAML (default: every file in features/)
  -p, --panel <name>     admin | buyer | supplier: which .env.<panel> to use
                         (default: the feature's "panel:", else PANEL, else admin)
      --all-tests        execute: run every test in the plan, not only approved ones
      --batch            generate: write all features' plans as one half-price batch (can take up to an hour)
      --month <YYYY-MM>  cost: another month than this one
  -h, --help             Show this help`;

async function featureFiles(arg?: string): Promise<string[]> {
  if (arg) return [path.resolve(arg)];
  const files = await fs.readdir(config.paths.features);
  return files.filter((f) => /\.ya?ml$/.test(f)).map((f) => path.join(config.paths.features, f));
}

/** A feature that names its panel always runs there; --panel must not contradict it. */
function panelFor(feature: Feature, flag?: Panel): Panel {
  if (feature.panel && flag && feature.panel !== flag) {
    throw new Error(`Feature "${feature.name}" belongs to the ${feature.panel} panel, but --panel ${flag} was given`);
  }
  return feature.panel ?? flag ?? parsePanel(process.env.PANEL || "admin");
}

async function run(command: string, feature: Feature, opts: { allTests?: boolean }) {
  console.log(`\n> ${command}: ${feature.name}`);
  switch (command) {
    case "explore":
      await explore(feature);
      break;
    case "generate":
      await generatePlan(feature, await loadExploration(feature.name));
      break;
    case "codegen":
      await codegen(await loadPlan(feature.name), feature);
      break;
    case "execute":
      await execute(feature, await loadPlan(feature.name), opts);
      break;
    case "all": {
      const exploration = await explore(feature);
      await generatePlan(feature, exploration);
      break;
    }
    default:
      throw new Error(`Unknown command "${command}"\n\n${USAGE}`);
  }
}

function showCost(month?: string) {
  const entries = readLedger(month);
  if (!entries.length) return console.log("No AI calls recorded for that month.");
  const group = (key: (e: (typeof entries)[number]) => string) => {
    const rows = new Map<string, { calls: number; uncachedInput: number; cacheRead: number; cacheWrite: number; output: number; usd: number; unpriced: number }>();
    for (const e of entries) {
      const r = rows.get(key(e)) ?? { calls: 0, uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, usd: 0, unpriced: 0 };
      r.calls++;
      r.uncachedInput += e.input;
      r.cacheRead += e.cacheRead;
      r.cacheWrite += e.cacheWrite;
      r.output += e.output;
      r.usd += e.usd ?? 0;
      if (e.usd === null) r.unpriced++;
      rows.set(key(e), r);
    }
    return Object.fromEntries([...rows].sort(([, a], [, b]) => b.usd - a.usd).slice(0, 20).map(([k, r]) => [k, { ...r, usd: Number(r.usd.toFixed(4)) }]));
  };
  console.log("By role and model:");
  console.table(group((e) => `${e.role} · ${e.model}${e.batch ? " (batch)" : ""}`));
  console.log("By run (most expensive first):");
  console.table(group((e) => e.run || "(outside a run)"));
  console.log(`Total: $${entries.reduce((n, e) => n + (e.usd ?? 0), 0).toFixed(2)} (estimate from list prices; the provider's invoice is what counts)`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      feature: { type: "string", short: "f" },
      "all-tests": { type: "boolean" },
      batch: { type: "boolean" },
      month: { type: "string" },
      panel: { type: "string", short: "p" },
      help: { type: "boolean", short: "h" },
    },
  });

  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }

  if (command === "cost") return showCost(values.month);
  if (command === "team") {
    console.table(ROLES.map((role) => ({ role, model: roleSettings(role).model, effort: roleSettings(role).effort, provider: roleSettings(role).provider })));
    return;
  }
  if (values.batch) {
    if (command !== "generate") throw new Error("--batch works with the generate command only: browser runs need an answer after every step.");
    const features = await Promise.all((await featureFiles(values.feature)).map(loadFeature));
    const jobs = await Promise.all(features.map(async (feature) => ({ feature, exploration: await loadExploration(feature.name) })));
    await withMeter(new Meter("generate-batch"), () => generatePlansBatch(jobs));
    console.log('\nReview .qa/plans/*.json (or the .csv copy) and set "approved": true on tests to keep.');
    return;
  }

  const flagPanel = values.panel ? parsePanel(values.panel) : undefined;
  for (const file of await featureFiles(values.feature)) {
    const feature = await loadFeature(file);
    usePanel(panelFor(feature, flagPanel));
    console.log(`  panel: ${config.panel} (${config.baseUrl || `no BASE_URL in ${config.panelFile}`})`);
    await run(command, feature, { allTests: values["all-tests"] });
  }
  if (command === "generate" || command === "all") {
    console.log('\nReview .qa/plans/*.json (or the .csv copy), set "approved": true on tests to keep, then: npm run execute (manual) or npm run codegen (automated)');
  }
  if (command === "execute") {
    console.log("\nDone. Open the report.html above; findings are from an AI tester, so confirm each before filing.");
  }
  if (command === "codegen") {
    console.log("\nDone. Read the generated spec, then run it with: npm test");
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
