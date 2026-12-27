import { defineConfig, devices } from '@playwright/test';

// Playwright's failure context includes form values even for password inputs.
// Keep organization keys out of the page snapshot as well as traces and PNGs.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';

const origin = new URL(process.env.BLUEWING_URL ?? 'http://127.0.0.1:8797');
if (
  origin.hostname !== '127.0.0.1' &&
  !(
    origin.protocol === 'https:' &&
    /^bluewing-pilot\.[a-z0-9-]+\.workers\.dev$/.test(origin.hostname)
  )
)
  throw new Error(
    'Use the local server or pilot deployment for the hosted checks.',
  );
export default defineConfig({
  testDir: './tests/browser',
  testMatch: '**/*.cloud.spec.ts',
  outputDir: 'test-results/cloud',
  workers: 1,
  fullyParallel: false,
  globalSetup: './tests/browser/global-setup.ts',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: {
    baseURL: origin.origin,
    trace: 'off',
    screenshot: 'off',
    actionTimeout: 30000,
    viewport: { width: 1440, height: 960 },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
  ],
});
