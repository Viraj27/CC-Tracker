import { defineConfig } from "@playwright/test";

// Optional smoke test: `npm run test:e2e`. Runs against a throwaway DB.
// `npm run test:e2e:workers` does the same against the Workers build (workerd + a throwaway local D1).
// Both start their own server and stop it afterwards.
// Set E2E_BASE_URL to test an already running server instead. Build that server with
// CATALOG_DIR pointing at the output of `tsx scripts/e2e-catalog.ts <dir>`, or e2e/v9.spec.ts fails.
const external = process.env.E2E_BASE_URL;
const workers = process.env.E2E_WORKERS === "1";

// A copy of catalog/ with a made-up feed, so the Deals page has something to show (e2e/feedFixture.ts).
const catalog = "npx tsx scripts/e2e-catalog.ts .e2e-catalog";
const nodeServer = {
  command: `${catalog} && npm run db:setup && npx next dev -p 3100`,
  url: "http://localhost:3100",
  timeout: 120_000,
  reuseExistingServer: false,
  env: { DATABASE_URL: "file:./e2e-smoke.db", CATALOG_DIR: ".e2e-catalog" },
};
const workersServer = {
  command: `rm -rf .wrangler/e2e && ${catalog} && npm run preview -- --port 8788 --persist-to .wrangler/e2e`,
  url: "http://localhost:8788",
  timeout: 300_000, // includes the Worker build
  reuseExistingServer: false,
  // The Worker uses D1, but building it also migrates the SQLite database: keep that off the real one.
  env: { DATABASE_URL: "file:./e2e-smoke.db", CATALOG_DIR: ".e2e-catalog" },
  // Let scripts/preview.mjs stop wrangler and workerd before Playwright resorts to SIGKILL.
  gracefulShutdown: { signal: "SIGTERM" as const, timeout: 15_000 },
};

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  // The specs share one database and each imports the demo seed, so run them one at a time.
  workers: 1,
  use: {
    baseURL: external ?? (workers ? workersServer : nodeServer).url,
    launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {},
  },
  webServer: external ? undefined : workers ? workersServer : nodeServer,
});
