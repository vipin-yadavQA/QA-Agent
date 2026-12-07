import fs from "node:fs";
import path from "node:path";
import { test as setup, expect } from "@playwright/test";
import { config, hasLogin } from "../src/config.js";
import { loginField } from "../src/explore.js";

/**
 * Logs in once and saves the session so generated tests start authenticated.
 * Uses the active panel's .env.<panel> (PANEL=admin|buyer|supplier) and saves .auth/<panel>.json.
 * If QA_USER / QA_PASS are not set, saves an empty state instead.
 * Adjust the locators below to match your app's login form.
 */
setup("authenticate", async ({ page }) => {
  fs.mkdirSync(path.dirname(config.paths.authState), { recursive: true });
  const { path: loginPath, username, password } = config.login;

  if (hasLogin()) {
    await page.goto(loginPath);
    await loginField(page, /email|username/i).fill(username);
    await loginField(page, /password/i).fill(password);
    await page.getByRole("button", { name: /log ?in|sign ?in/i }).click();
    await expect(page).not.toHaveURL(new RegExp(loginPath));
  }

  await page.context().storageState({ path: config.paths.authState });
});
