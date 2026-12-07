import { defineConfig, devices } from "@playwright/test";
import { assertSafeHost, config } from "./src/config.js";

// Pick the app with PANEL=admin|buyer|supplier (default admin); see .env.<panel>.
assertSafeHost();

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: config.baseUrl,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "setup",
      testMatch: /global\.setup\.ts/,
    },
    {
      name: "chromium",
      testDir: "./tests/generated",
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: config.paths.authState },
    },
  ],
});
