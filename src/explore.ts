import fs from "node:fs/promises";
import path from "node:path";
import { chromium, type Locator, type Page } from "@playwright/test";
import { assertSafeHost, config, hasLogin } from "./config.js";
import type { Feature } from "./generate.js";

export interface PageSnapshot {
  url: string;
  title: string;
  /** Playwright ARIA snapshot (YAML) of the page body */
  aria: string;
}

export interface Exploration {
  feature: string;
  baseUrl: string;
  exploredAt: string;
  pages: PageSnapshot[];
}

/** GET links like /logout or /items/3/delete would end the session or change data. */
const UNSAFE_PATH = /log-?out|sign-?out|delete|remove|destroy/i;

/**
 * Breadth-first crawl from the feature's start path, staying on the same origin,
 * and capture an accessibility snapshot of each page for the LLM.
 */
export async function explore(feature: Feature): Promise<Exploration> {
  assertSafeHost();
  const browser = await chromium.launch({ headless: config.headless });
  const context = await browser.newContext({ baseURL: config.baseUrl });
  const page = await context.newPage();

  const origin = new URL(config.baseUrl).origin;
  const maxPages = feature.maxPages ?? config.maxPages;
  const starts = feature.startPaths ?? [feature.startPath ?? "/"];
  const queue = starts.map((p) => new URL(p, config.baseUrl).href);
  const seen = new Set<string>();
  const pages: PageSnapshot[] = [];

  try {
    if (feature.requiresAuth) {
      if (!hasLogin()) throw new Error(`Feature "${feature.name}" requires auth; set QA_USER and QA_PASS in .env`);
      await login(page);
    }

    while (queue.length && pages.length < maxPages) {
      const url = queue.shift()!;
      if (seen.has(url)) continue;
      seen.add(url);

      console.log(`  exploring ${url}`);
      try {
        await page.goto(url, { waitUntil: "domcontentloaded" });
        await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      } catch (err) {
        console.warn(`  failed to load ${url}: ${(err as Error).message}`);
        continue;
      }

      pages.push({
        url: page.url(),
        title: await page.title(),
        aria: await page.locator("body").ariaSnapshot(),
      });

      const links = await page.$$eval("a[href]", (as) => as.map((a) => (a as HTMLAnchorElement).href));
      for (const link of links) {
        const u = new URL(link);
        u.hash = "";
        if (u.origin === origin && !seen.has(u.href) && !UNSAFE_PATH.test(u.pathname)) {
          queue.push(u.href);
        }
      }
    }
  } finally {
    await browser.close();
  }

  const result: Exploration = {
    feature: feature.name,
    baseUrl: config.baseUrl,
    exploredAt: new Date().toISOString(),
    pages,
  };
  await fs.mkdir(config.paths.explore, { recursive: true });
  const out = path.join(config.paths.explore, `${feature.name}.json`);
  await fs.writeFile(out, JSON.stringify(result, null, 2));
  console.log(`  saved ${pages.length} page(s) -> ${path.relative(config.paths.root, out)}`);
  return result;
}

/** A login input found by <label>, accessible name, or placeholder - forms differ in which they use. */
export function loginField(page: Page, name: RegExp) {
  return page.getByLabel(name).or(page.getByRole("textbox", { name })).or(page.getByPlaceholder(name)).first();
}

/** Same login flow as tests/global.setup.ts - keep the locators in sync with your app. */
export async function login(page: Page) {
  if (config.panel === "others") return loginAnywhere(page);
  await page.goto(config.login.path);
  await loginField(page, /email|username/i).fill(config.login.username).catch((e: Error) => {
    if (!/Timeout/.test(e.message)) throw e;
    throw new Error(`No login form found for the ${config.panel} panel at ${page.url()}. Check the site address and login path (${config.login.path}) in Settings.`);
  });
  await loginField(page, /password/i).fill(config.login.password);
  await page.getByRole("button", { name: /log ?in|sign ?in/i }).click();
  // The session token is stored only once the app redirects away from the login page; callers copy
  // storageState right after this, so wait for that redirect instead of returning early.
  const loggedIn = await page
    .waitForURL((u) => !u.pathname.startsWith(config.login.path), { timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  if (!loggedIn) {
    throw new Error(`Login failed for the ${config.panel} panel: still on ${config.login.path} (check QA_USER/QA_PASS in ${config.panelFile})`);
  }
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
}

const SIGN_IN = /^\s*(log ?in|sign ?in)\s*$/i;
/** The control that opens a login form on sites without a login page. */
export const signInControl = (page: Page) => page.getByRole("button", { name: SIGN_IN }).or(page.getByRole("link", { name: SIGN_IN })).first();

/** Login on a site we know nothing about: the form may only open after pressing "Sign in", and the address may never change. */
async function loginAnywhere(page: Page) {
  await page.goto(config.login.path, { waitUntil: "domcontentloaded" });
  const user = loginField(page, /email|username/i);
  const pass = loginField(page, /password/i);
  const visible = (l: Locator, timeout: number) => l.waitFor({ state: "visible", timeout }).then(() => true, () => false);
  await visible(user.or(signInControl(page)).first(), 20_000);
  if (!(await visible(user, 2_000))) await signInControl(page).click({ timeout: 5_000 }).catch(() => {});
  if (!(await visible(user, 10_000)) || !(await visible(pass, 5_000))) {
    throw new Error(`No login form with an email or username and a password found at ${page.url()}. Check the address and login path in Settings. Logins with a code (OTP), a captcha or separate steps are not supported.`);
  }
  await user.fill(config.login.username);
  await pass.fill(config.login.password);
  const submit = page.locator("form").filter({ has: page.locator("input[type=password]") }).getByRole("button", { name: /log ?in|sign ?in|continue|submit/i }).first();
  if (await submit.isVisible()) await submit.click();
  else await pass.press("Enter");
  const gone = await pass.waitFor({ state: "hidden", timeout: 20_000 }).then(() => true, () => false);
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
  // A wrong password can reload the page, which hides the form for a moment or closes the pop-up again.
  if (!gone || (await pass.isVisible()) || (await signInControl(page).isVisible())) {
    throw new Error(`Login failed at ${page.url()}: the site still asks to sign in. Check the username and password in Settings.`);
  }
}

export async function loadExploration(featureName: string): Promise<Exploration> {
  const file = path.join(config.paths.explore, `${featureName}.json`);
  return JSON.parse(await fs.readFile(file, "utf8"));
}
