/**
 * Browser driver for the universal-qa-tester skill. Gives Claude Code the same browser tools the QA Agent's
 * AI tester has (navigate, click, fill, select, check, press, scroll, snapshot, screenshot), with the same
 * safety rules, by importing the project's own helpers. It never calls an AI provider.
 *
 * The browser is a VISIBLE, maximized Chrome window: actions are slowed down and each target element is
 * highlighted before it is used, so the user can follow along. Every action is logged for the report with a
 * screenshot taken right after it (<runDir>/live/), so the report shows each step with its screen.
 *
 * Run from the project root (d:\qa-agent):
 *   npx tsx .claude/skills/universal-qa-tester/scripts/browser.ts start --panel buyer --run <runDir>   (run in background)
 *   npx tsx .claude/skills/universal-qa-tester/scripts/browser.ts case --n 1 --title "TC_001: ..."
 *   npx tsx .claude/skills/universal-qa-tester/scripts/browser.ts click --by role --role button --name "Save" --why "Save the form to check validation"
 *   npx tsx .claude/skills/universal-qa-tester/scripts/browser.ts screenshot --label total-mismatch
 *   npx tsx .claude/skills/universal-qa-tester/scripts/browser.ts stop
 *
 * "start" keeps one Chromium open (logged in to the panel) and exposes it on a local debugging port; every
 * other command connects to it, does one thing, prints the page state and exits.
 * Exit codes: 0 ok, 1 error, 2 refused by a safety rule.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Browser, type Locator, type Page } from "@playwright/test";
import { assertSafeHost, config, hasLogin, isBlockedAction, loginNeeded, parsePanel, usePanel, type Panel } from "../../../../src/config.js";
import { login } from "../../../../src/explore.js";
import { messageBoxLabel, scroll, scrollHints } from "../../../../src/page-tools.js";
import { renderTree, type PageView } from "../../../../src/page-diff.js";

if (!fs.existsSync(path.join(process.cwd(), "src", "config.ts"))) {
  console.error("ERROR: run this from the QA Agent project root (the folder with src/config.ts).");
  process.exit(1);
}

// Same limits as src/execute.ts.
const MAX_SNAPSHOT_CHARS = 40_000;
const ACTION_TIMEOUT = 10_000;
/** Pause between Playwright operations so a person can follow the run (the QA Agent UI uses 150 ms). */
const SLOW_MO = 150;
/** How long the target element stays highlighted before the action. */
const HIGHLIGHT_MS = 600;
// Same exception as src/execute.ts: a plain "Send" in the in-app AI assistant's chat box is allowed.
const AI_CHAT_SEND = /^send( message)?$/i;
const AI_CHAT_BOX = /\bpactap ai\b/i;
/**
 * Business decisions the skill also guards, on top of the QA Agent's destructive list: approving or rejecting
 * an order, PPS, mass production, a quote or a lead-time change is irreversible for real buyers and suppliers.
 * Whole words only, so tabs such as "Approved Orders" or "Accepted Quotes" stay clickable.
 */
const DECISION = /\b(approve|reject|accept|decline)\b/i;
const isAllowedName = (name: string, allowed: string[]) => allowed.some((a) => a.trim().toLowerCase() === name.trim().toLowerCase());

const stateDir = path.join(config.paths.data, ".qa", "skill-runs", ".browser");
const sessionFile = path.join(stateDir, "session.json");
const signalsFile = path.join(stateDir, "signals.log");
/** The page as last printed, so the next command can print only what changed. */
const viewFile = path.join(stateDir, "view.json");

interface Session {
  panel: Panel;
  port: number;
  pid: number;
  baseUrl: string;
  allow: string[];
  startedAt: string;
  headless: boolean;
  /** Run folder: step screenshots, timelines and evidence are written here. */
  runDir: string;
  /** Current test case number (1-based) set with the "case" command; 0 = before the first case. */
  caseN: number;
}

type Target = { by: "role" | "label" | "placeholder" | "text" | "testId"; role: string | null; name: string };

class Refused extends Error {}

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    panel: { type: "string" },
    port: { type: "string" },
    headless: { type: "boolean" },
    "no-login": { type: "boolean" },
    allow: { type: "string" },
    run: { type: "string" },
    n: { type: "string" },
    title: { type: "string" },
    why: { type: "string" },
    text: { type: "string" },
    path: { type: "string" },
    by: { type: "string" },
    role: { type: "string" },
    name: { type: "string" },
    value: { type: "string" },
    option: { type: "string" },
    checked: { type: "string" },
    key: { type: "string" },
    to: { type: "string" },
    label: { type: "string" },
    out: { type: "string" },
    viewport: { type: "boolean" },
    restart: { type: "boolean" },
    full: { type: "boolean" },
  },
});

const command = positionals[0];
const splitList = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const pad = (n: number, w = 2) => String(n).padStart(w, "0");

function readSession(): Session {
  if (!fs.existsSync(sessionFile)) throw new Error('No browser is running. Start one first: browser.ts start --panel <admin|buyer|supplier> --run <runDir> (in the background).');
  return JSON.parse(fs.readFileSync(sessionFile, "utf8"));
}
const saveSession = (s: Session) => fs.writeFileSync(sessionFile, JSON.stringify(s, null, 2));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// ---------- run log (read by write-report.ts) ----------

/** Folder and file names for the current case: case 0 (before any "case" command) is "00". */
const caseKey = (s: Session) => pad(s.caseN);
const timelineFile = (s: Session) => path.join(s.runDir, "timeline", `${caseKey(s)}.jsonl`);

/** One entry of the report's step-by-step log (TimelineEntry in src/report.ts, plus a label for evidence). */
function logEntry(s: Session, e: { kind: "status" | "thought" | "action" | "evidence" | "result"; text: string; ok?: boolean; error?: string; url?: string; shot?: string; label?: string; signals?: string[] }) {
  fs.mkdirSync(path.dirname(timelineFile(s)), { recursive: true });
  fs.appendFileSync(timelineFile(s), `${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`);
}

function activity(s: Session, line: string) {
  fs.mkdirSync(s.runDir, { recursive: true });
  fs.appendFileSync(path.join(s.runDir, "activity.log"), `[${new Date().toISOString().slice(0, 19).replace("T", " ")}] ${line}\n`);
}

/** Viewport screenshot after a step, saved as live/<case>-<step>.jpg; returns its path relative to the run folder. */
async function stepShot(s: Session, page: Page): Promise<string | undefined> {
  const dir = path.join(s.runDir, "live");
  fs.mkdirSync(dir, { recursive: true });
  const n = fs.readdirSync(dir).filter((f) => f.startsWith(`${caseKey(s)}-`)).length + 1;
  const file = path.join(dir, `${caseKey(s)}-${pad(n, 3)}.jpg`);
  const ok = await page.screenshot({ path: file, type: "jpeg", quality: 60 }).then(() => true, () => false);
  return ok ? path.relative(s.runDir, file).split(path.sep).join("/") : undefined;
}

function describe(t: Target | null) {
  if (!t) return "";
  const kind = t.by === "role" ? (t.role ?? "element") : t.by === "label" || t.by === "placeholder" ? "field" : t.by;
  return `${kind} "${t.name}"`;
}

// ---------- page helpers ----------

function target(required = true): Target | null {
  if (!opt.name) {
    if (required) throw new Error("This command needs a target: --by role|label|placeholder|text|testId --name <name> [--role button]");
    return null;
  }
  const by = (opt.by ?? (opt.role ? "role" : "text")) as Target["by"];
  if (!["role", "label", "placeholder", "text", "testId"].includes(by)) throw new Error(`--by must be role, label, placeholder, text or testId (got ${by})`);
  return { by, role: opt.role ?? null, name: opt.name };
}

/** Pages often keep hidden copies of controls; act on a visible one (same as src/execute.ts). */
function locate(page: Page, t: Target): Locator {
  const visible = (l: Locator) => l.filter({ visible: true }).first();
  switch (t.by) {
    case "role":
      return visible(page.getByRole((t.role ?? "button") as Parameters<Page["getByRole"]>[0], { name: t.name }));
    case "label":
      return visible(page.getByLabel(t.name));
    case "placeholder":
      return visible(page.getByPlaceholder(t.name));
    case "text":
      return visible(page.getByText(t.name));
    case "testId":
      return visible(page.getByTestId(t.name));
  }
}

/** Outline the element in red for a moment so the person watching sees what is about to be used. */
async function highlight(el: Locator) {
  await el.scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT }).catch(() => {});
  await el
    .evaluate((node, ms) => {
      // No named helper functions in here: tsx wraps them in __name(), which does not exist in the page.
      const h = node as HTMLElement;
      const before = { outline: h.style.outline, offset: h.style.outlineOffset };
      h.style.outline = "3px solid #e53935";
      h.style.outlineOffset = "2px";
      setTimeout(() => {
        h.style.outline = before.outline;
        h.style.outlineOffset = before.offset;
      }, ms);
    }, HIGHLIGHT_MS)
    .catch(() => {});
  await new Promise((r) => setTimeout(r, HIGHLIGHT_MS));
}

function drainSignals(): string[] {
  if (!fs.existsSync(signalsFile)) return [];
  const text = fs.readFileSync(signalsFile, "utf8");
  fs.writeFileSync(signalsFile, "");
  return text.split("\n").filter(Boolean);
}

/** Page state in the same format the QA Agent's tester reads after every action. */
async function observe(page: Page, issues: string[], full = Boolean(opt.full)): Promise<string> {
  const aria = await page.locator("body").ariaSnapshot().catch((e: Error) => `(snapshot failed: ${e.message})`);
  let prev: PageView | undefined;
  try {
    prev = JSON.parse(fs.readFileSync(viewFile, "utf8"));
  } catch {
    // nothing printed yet in this case
  }
  const tree = renderTree(prev, page.url(), aria, { full, maxChars: MAX_SNAPSHOT_CHARS });
  fs.writeFileSync(viewFile, JSON.stringify(tree.view));
  const more = await scrollHints(page);
  return [
    `URL: ${page.url()}`,
    `Title: ${await page.title()}`,
    issues.length ? `Errors since last action:\n${issues.map((i) => `- ${i}`).join("\n")}` : "Errors since last action: none",
    ...(more.length
      ? [
          `Not everything is loaded or in view:\n${more.map((m) => `- ${m}`).join("\n")}\n` +
            "Lists may load more items as you scroll, and a count in a heading may only cover the items loaded so far. " +
            "Before counting or comparing a list, scroll it to the bottom with the scroll command.",
        ]
      : []),
    tree.text,
  ].join("\n");
}

async function settle(page: Page) {
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
}

async function connect(): Promise<{ browser: Browser; page: Page; session: Session }> {
  const session = readSession();
  if (!alive(session.pid)) {
    fs.rmSync(sessionFile, { force: true });
    throw new Error("The browser session has ended (its process is gone or the window was closed). Start it again.");
  }
  usePanel(session.panel);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${session.port}`, { slowMo: session.headless ? 0 : SLOW_MO });
  const page = livePages(browser).at(-1);
  if (!page) throw new Error("The browser has no open page. Stop it and start it again.");
  await page.bringToFront().catch(() => {});
  return { browser, page, session };
}

const livePages = (browser: Browser) =>
  browser.contexts().flatMap((c) => c.pages()).filter((p) => !p.isClosed() && !p.url().startsWith("devtools:"));

/**
 * admin, buyer and supplier are the QA Agent's built-in panels. Any other portal works in this skill when a
 * .env.<name> file with the same keys exists (the QA Agent UI itself still shows only the built-in three).
 */
function resolvePanel(value: string): Panel {
  try {
    return parsePanel(value);
  } catch (e) {
    const name = value.trim().toLowerCase();
    if (/^[a-z0-9-]+$/.test(name) && fs.existsSync(path.join(config.paths.data, `.env.${name}`))) return name as Panel;
    throw new Error(`${(e as Error).message}. For another portal, create .env.${name} (copy .env.panel.example) and fill it in.`);
  }
}

// ---------- start ----------

async function start() {
  if (fs.existsSync(sessionFile)) {
    const old: Session = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
    if (alive(old.pid)) throw new Error(`A browser for the ${old.panel} panel is already running (pid ${old.pid}). Run "stop" first.`);
    fs.rmSync(sessionFile, { force: true });
  }
  const panel = resolvePanel(opt.panel ?? process.env.PANEL ?? "admin");
  usePanel(panel);
  assertSafeHost();
  const port = Number(opt.port) || 9333;
  const headless = Boolean(opt.headless);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const runDir = path.resolve(opt.run ?? path.join(config.paths.data, ".qa", "skill-runs", `${panel}-session-${stamp}`));
  const profile = path.join(stateDir, `profile-${panel}`);
  // A fresh profile every time, so each session starts logged out and from a known state.
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(signalsFile, "");

  const context = await chromium.launchPersistentContext(profile, {
    headless,
    baseURL: config.baseUrl,
    // Visible runs use the real (maximized) window size; headless runs a desktop-sized page.
    ...(headless ? { viewport: { width: 1440, height: 900 } } : { viewport: null, slowMo: SLOW_MO }),
    args: [`--remote-debugging-port=${port}`, ...(headless ? [] : ["--start-maximized"])],
  });
  const record = (s: string) => fs.appendFileSync(signalsFile, `${s.replace(/\s+/g, " ").slice(0, 500)}\n`);
  const watch = (p: Page) => {
    p.on("console", (m) => m.type() === "error" && record(`console error: ${m.text()}`));
    p.on("pageerror", (e) => record(`uncaught exception: ${e.message}`));
    p.on("response", (r) => r.status() >= 400 && record(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`));
  };
  // Browser pop-ups (confirm/alert/prompt) are dismissed, never accepted, and reported in the page state so a
  // silent "Are you sure?" or an alert-based validation message is not missed.
  const watchDialogs = (p: Page) =>
    p.on("dialog", (d) => {
      record(`browser ${d.type()} dialog dismissed: "${d.message()}"`);
      d.dismiss().catch(() => {});
    });
  context.pages().forEach(watchDialogs);
  context.on("page", watchDialogs);
  context.pages().forEach(watch);
  context.on("page", watch);
  const page = context.pages()[0] ?? (await context.newPage());

  const session: Session = { panel, port, pid: process.pid, baseUrl: config.baseUrl, allow: splitList(opt.allow), startedAt: new Date().toISOString(), headless, runDir, caseN: 0 };
  activity(session, `START    ${panel} panel (${config.baseUrl})${headless ? " [headless]" : " [visible window]"}`);
  const anonymous = opt["no-login"] || !loginNeeded();
  if (anonymous) {
    await page.goto(new URL(config.startPath, config.baseUrl).href, { waitUntil: "domcontentloaded" });
  } else {
    if (!hasLogin()) throw new Error(`No login for the ${panel} panel: QA_USER / QA_PASS are missing in ${config.panelFile}. Set them in the QA Agent UI (Settings), or pass --no-login.`);
    await login(page);
    activity(session, `STATUS   Logged in to the ${panel} panel as ${config.login.username}`);
  }

  saveSession(session);
  await settle(page);
  console.log(`READY ${panel} panel at ${config.baseUrl} (${anonymous ? "not logged in" : `logged in as ${config.login.username}`}), ${headless ? "HEADLESS (no window)" : "VISIBLE browser window"}, debugging port ${port}, pid ${process.pid}`);
  console.log(`RUN FOLDER ${runDir}`);
  console.log(await observe(page, drainSignals(), true));

  const cleanup = () => {
    try {
      const s: Session = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
      if (s.pid === process.pid) fs.rmSync(sessionFile, { force: true });
    } catch {
      // already gone
    }
  };
  process.on("SIGINT", () => context.close().finally(() => process.exit(0)));
  process.on("SIGTERM", () => context.close().finally(() => process.exit(0)));
  await new Promise<void>((resolve) => context.on("close", () => resolve()));
  cleanup();
  console.log("CLOSED browser session ended.");
  process.exit(0);
}

// ---------- case / note ----------

async function startCase() {
  const s = readSession();
  const n = Number(opt.n);
  if (!Number.isInteger(n) || n < 1) throw new Error('case needs --n <number>, 1 for the first case run, e.g. case --n 1 --title "TC_001: ..."');
  s.caseN = n;
  saveSession(s);
  // A new case may be run by a tester that has not seen the page yet: start it with a full view.
  fs.rmSync(viewFile, { force: true });
  const hasLog = fs.existsSync(timelineFile(s)) && fs.statSync(timelineFile(s)).size > 0;
  if (hasLog && opt.restart) {
    // Redo the case from scratch: its step log, step screenshots and evidence screenshots are discarded.
    fs.rmSync(timelineFile(s), { force: true });
    for (const f of fs.existsSync(path.join(s.runDir, "live")) ? fs.readdirSync(path.join(s.runDir, "live")) : []) {
      if (f.startsWith(`${pad(n)}-`)) fs.rmSync(path.join(s.runDir, "live", f), { force: true });
    }
    fs.rmSync(path.join(s.runDir, "screenshots", pad(n)), { recursive: true, force: true });
  }
  drainSignals();
  const resumed = hasLog && !opt.restart;
  logEntry(s, { kind: "status", text: `${resumed ? "Resumed" : "Started"} ${opt.title ?? `case ${n}`}` });
  activity(s, `CASE     ${n}: ${opt.title ?? ""}${resumed ? " (resumed)" : hasLog ? " (restarted)" : ""}`);
  if (resumed) console.log(`RESUMED case ${pad(n)}: new steps are added to its existing log. Use --restart to redo it from scratch.`);
  console.log(`CASE ${pad(n)} ${opt.title ?? ""}\nStep screenshots go to ${path.join(s.runDir, "live")}, evidence to ${path.join(s.runDir, "screenshots", pad(n))}.`);
}

function note() {
  const s = readSession();
  if (!opt.text) throw new Error('note needs --text "..."');
  logEntry(s, { kind: "thought", text: opt.text });
  activity(s, `AGENT    ${opt.text}`);
  console.log("OK note");
}

// ---------- actions ----------

async function act(): Promise<number> {
  const { browser, page, session } = await connect();
  const allowed = [...session.allow, ...splitList(opt.allow)];
  let note = "";
  let detail = "";
  /** True when this name may not be pressed: a business decision or a destructive action not allowed by exact name. */
  const isGuarded = (name: string) => (DECISION.test(name) && !isAllowedName(name, allowed)) || isBlockedAction(name, allowed);
  const guard = async (t: Target, from: Locator | null) => {
    // Locators match part of a name, so "Confirm" can resolve to "Confirm cancellation": check the element that
    // will actually be pressed as well as the name that was asked for.
    const resolved = from
      ? (
          await from
            .evaluate((el) => (el.getAttribute("aria-label") || (el as HTMLElement).innerText || (el as HTMLInputElement).value || el.getAttribute("title") || "").trim())
            .catch(() => "")
        )
          .split("\n")[0]
          .slice(0, 120)
      : "";
    const names = [t.name, resolved].filter((n) => n.trim());
    const hit = names.find(isGuarded);
    if (!hit) return;
    // The one exception: a plain "Send" in the Pactap AI assistant's chat box (both names must be a plain Send).
    if (names.every((n) => AI_CHAT_SEND.test(n.trim())) && AI_CHAT_BOX.test(await messageBoxLabel(page, from))) {
      note = `Note: "${hit}" was allowed by the safety guard because it sends a message to the AI assistant.`;
      return;
    }
    const decision = DECISION.test(hit) && !isAllowedName(hit, allowed);
    throw new Refused(`Refused by safety guard: "${hit}"${hit !== t.name ? ` (what "${t.name}" points to)` : ""} ${decision ? "is a business decision (approve/reject/accept/decline)" : "looks destructive"} and is not in the allowed actions. Do not work around it; record the case as blocked.`);
  };

  if (opt.why && command !== "snapshot") {
    logEntry(session, { kind: "thought", text: opt.why });
    activity(session, `AGENT    ${opt.why}`);
  }

  try {
    switch (command) {
      case "snapshot":
        break;
      case "navigate": {
        if (!opt.path) throw new Error("navigate needs --path, e.g. --path /orders?status=pending");
        detail = `Go to ${opt.path}`;
        const url = new URL(opt.path, config.baseUrl).href;
        try {
          assertSafeHost(url);
        } catch (e) {
          throw new Refused((e as Error).message);
        }
        await page.goto(url, { waitUntil: "domcontentloaded" });
        break;
      }
      case "click": {
        const t = target()!;
        detail = `Click ${describe(t)}`;
        const el = locate(page, t);
        await guard(t, el);
        await highlight(el);
        try {
          await el.click({ timeout: ACTION_TIMEOUT });
        } catch (e) {
          if (!/element is not stable/.test((e as Error).message) || !(await el.isEnabled().catch(() => false))) throw e;
          await el.click({ force: true, timeout: ACTION_TIMEOUT });
          note = `Note: "${t.name}" never stopped moving (continuous animation), so it was clicked without waiting for it to settle. Check that the click had the intended effect.`;
        }
        break;
      }
      case "fill": {
        const t = target()!;
        if (opt.value === undefined) throw new Error("fill needs --value");
        detail = `Type "${opt.value}" into ${describe(t)}`;
        const el = locate(page, t);
        await highlight(el);
        await el.fill(opt.value, { timeout: ACTION_TIMEOUT });
        break;
      }
      case "select": {
        const t = target()!;
        if (opt.option === undefined) throw new Error("select needs --option");
        detail = `Choose "${opt.option}" in ${describe(t)}`;
        const el = locate(page, t);
        await highlight(el);
        await el.selectOption(opt.option, { timeout: ACTION_TIMEOUT });
        break;
      }
      case "check": {
        const t = target()!;
        detail = `${opt.checked === "false" ? "Untick" : "Tick"} ${describe(t)}`;
        const el = locate(page, t);
        await guard(t, el);
        await highlight(el);
        await el.setChecked(opt.checked !== "false", { timeout: ACTION_TIMEOUT });
        break;
      }
      case "press": {
        if (!opt.key) throw new Error("press needs --key, e.g. --key Enter");
        detail = `Press ${opt.key}`;
        // Enter and Space activate the focused button; Enter in a field also submits its form, or sends a chat or
        // message box (no form) through the nearest button. All of those go through the guard.
        if (["Enter", "NumpadEnter", " ", "Space"].includes(opt.key)) {
          const isEnter = opt.key.endsWith("Enter");
          const trigger = await page.evaluate((isEnter) => {
            const el = document.activeElement as HTMLElement | null;
            if (!el) return "";
            let clickable: HTMLElement | null = el.matches("button, a, input[type=submit], input[type=button], [role=button]") ? el : null;
            if (!clickable && isEnter) {
              clickable = (el as HTMLInputElement).form?.querySelector<HTMLElement>("[type=submit], button:not([type])") ?? null;
              for (let up = el.parentElement, i = 0; !clickable && up && i < 4 && el.matches("textarea, input, [contenteditable=true], [role=textbox]"); up = up.parentElement, i++) {
                clickable = up.querySelector<HTMLElement>("button, [role=button]");
              }
            }
            if (!clickable) return "";
            return clickable.getAttribute("aria-label") || clickable.innerText || (clickable as HTMLInputElement).value || "";
          }, isEnter);
          if (trigger) await guard({ by: "text", role: null, name: trigger.trim() }, null);
        }
        await page.keyboard.press(opt.key);
        break;
      }
      case "scroll": {
        const to = (opt.to ?? "bottom") as "bottom" | "top" | "down" | "up";
        if (!["bottom", "top", "down", "up"].includes(to)) throw new Error("--to must be bottom, top, down or up");
        const t = target(false);
        detail = `Scroll ${t ? `the list around ${describe(t)}` : "the page"} ${to === "bottom" || to === "top" ? `to the ${to}` : to}`;
        // scroll() in src/execute.ts takes the same target shape.
        note = await scroll(page, to, t as Parameters<typeof scroll>[2]);
        break;
      }
      case "screenshot": {
        const label = opt.label ?? "shot";
        const out = opt.out ?? path.join(session.runDir, "screenshots", caseKey(session));
        fs.mkdirSync(out, { recursive: true });
        const safe = label.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 40) || "shot";
        const n = fs.readdirSync(out).filter((f) => /\.jpg$/i.test(f)).length + 1;
        const file = path.join(out, `${pad(n)}-${safe}.jpg`);
        await page.screenshot({ path: file, type: "jpeg", quality: 75, fullPage: !opt.viewport });
        const rel = path.relative(session.runDir, file).split(path.sep).join("/");
        logEntry(session, { kind: "evidence", text: `Screenshot "${label}"`, label, shot: rel, url: page.url() });
        activity(session, `EVIDENCE screenshot "${label}" (${rel})`);
        console.log(`SCREENSHOT ${path.resolve(file)}`);
        console.log(`Label: ${label}  (report path: ${rel})  URL: ${page.url()}`);
        console.log("Open the file with the Read tool to look at it, and use the label as the discrepancy's evidence.");
        return 0;
      }
      default:
        throw new Error(`Unknown command "${command}". Commands: start, status, case, note, snapshot, navigate, click, fill, select, check, press, scroll, screenshot, tabs, stop`);
    }

    // Clicking a link can leave the allowed hosts; come straight back (same as src/execute.ts).
    try {
      assertSafeHost(page.url());
    } catch (e) {
      await page.goBack().catch(() => {});
      throw new Refused(`${(e as Error).message}. Navigated back.`);
    }
    const current = livePages(browser).at(-1) ?? page;
    if (current !== page) note = `${note ? `${note}\n` : ""}Note: the action opened a new tab; it is now the active page.`;
    await settle(current);
    const issues = drainSignals();
    if (command !== "snapshot") {
      const shot = await stepShot(session, current);
      logEntry(session, { kind: "action", text: detail, ok: true, url: current.url(), shot, signals: issues.length ? issues : undefined });
      activity(session, `ACTION   ${detail} -> ok  [${current.url()}]`);
    }
    console.log(`OK ${command}`);
    if (note) console.log(note);
    console.log(await observe(current, issues, command === "snapshot" || Boolean(opt.full)));
    return 0;
  } catch (e) {
    const refused = e instanceof Refused;
    const msg = (e as Error).message.split("\n")[0];
    console.log(`${refused ? "REFUSED" : "ERROR"} ${command}: ${msg}`);
    if (!page.isClosed()) {
      await settle(page);
      const issues = drainSignals();
      const shot = await stepShot(session, page);
      logEntry(session, { kind: "action", text: detail || command, ok: false, error: `${refused ? "Refused: " : ""}${msg}`, url: page.url(), shot, signals: issues.length ? issues : undefined });
      activity(session, `ACTION   ${detail || command} -> ${refused ? "REFUSED" : "FAILED"}: ${msg}  [${page.url()}]`);
      console.log(await observe(page, issues).catch(() => ""));
    }
    return refused ? 2 : 1;
  }
}

async function status() {
  if (!fs.existsSync(sessionFile)) return console.log("No browser session is running.");
  const s = readSession();
  console.log(
    alive(s.pid)
      ? `RUNNING ${s.panel} panel at ${s.baseUrl}, ${s.headless ? "headless" : "visible window"}, pid ${s.pid}, port ${s.port}, since ${s.startedAt}\nRun folder: ${s.runDir}\nCurrent case: ${s.caseN || "(none yet)"}\nAllowed actions: ${s.allow.join(", ") || "(none)"}`
      : "The last session's process is gone; start a new one.",
  );
}

async function tabs() {
  const { browser } = await connect();
  livePages(browser).forEach((p, i) => console.log(`${i + 1}. ${p.url()}`));
}

async function stop() {
  if (!fs.existsSync(sessionFile)) return console.log("No browser session is running.");
  const s = readSession();
  if (alive(s.pid)) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${s.port}`);
      const cdp = await browser.newBrowserCDPSession();
      await cdp.send("Browser.close").catch(() => {});
    } catch {
      // fall through to kill
    }
    for (let i = 0; i < 20 && alive(s.pid); i++) await new Promise((r) => setTimeout(r, 250));
    if (alive(s.pid)) process.kill(s.pid);
  }
  fs.rmSync(sessionFile, { force: true });
  activity(s, "STOP     browser closed");
  console.log(`STOPPED the ${s.panel} browser session. Run folder: ${s.runDir}`);
}

async function main() {
  switch (command) {
    case "start":
      return start();
    case "status":
      return status();
    case "case":
      return startCase();
    case "note":
      return note();
    case "stop":
      return stop();
    case "tabs":
      return tabs();
    case undefined:
      console.log("Usage: browser.ts <start|status|case|note|snapshot|navigate|click|fill|select|check|press|scroll|screenshot|tabs|stop> [options]");
      return;
    default:
      process.exitCode = await act();
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.log(`ERROR ${command ?? ""}: ${(e as Error).message.split("\n")[0]}`);
    process.exit(1);
  });
