import { defineConfig, devices } from "@playwright/test";

const PORT = 3112;

export default defineConfig({
  testDir: "tests/browser",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  reporter: "list",
  use: { baseURL: `http://localhost:${PORT}` },
  projects: [{ name: "chromium", use: devices["Desktop Chrome"] }],
  webServer: { command: `npm run start -- -p ${PORT}`, port: PORT, reuseExistingServer: !process.env.CI },
});
