import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { codegen } from "./codegen.js";
import { config, parsePanel, usePanel, type Panel } from "./config.js";
import { execute } from "./execute.js";
import { explore, loadExploration } from "./explore.js";
import { generatePlan, loadFeature, loadPlan, type Feature } from "./generate.js";

const USAGE = `Usage: npm run qa -- <command> [--feature <file>]

Commands:
  explore    Crawl the app and save ARIA snapshots to .qa/explore/
  generate   Ask the LLM for a test plan from the exploration -> .qa/plans/
  codegen    Turn the approved tests in the plan into a Playwright spec -> tests/generated/
  all        explore + generate (then review the plan and run codegen or execute)
  execute    Manual testing: an AI tester runs the approved tests in a real browser
             and writes a discrepancy report -> .qa/reports/

Options:
  -f, --feature <file>   Feature YAML (default: every file in features/)
  -p, --panel <name>     admin | buyer | supplier: which .env.<panel> to use
                         (default: the feature's "panel:", else PANEL, else admin)
      --all-tests        execute: run every test in the plan, not only approved ones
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

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      feature: { type: "string", short: "f" },
      "all-tests": { type: "boolean" },
      panel: { type: "string", short: "p" },
      help: { type: "boolean", short: "h" },
    },
  });

  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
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
