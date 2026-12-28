import fs from "node:fs/promises";
import path from "node:path";
import { chromium, type Page } from "@playwright/test";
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

export async function loadExploration(featureName: string): Promise<Exploration> {
  const file = path.join(config.paths.explore, `${featureName}.json`);
  return JSON.parse(await fs.readFile(file, "utf8"));
}
