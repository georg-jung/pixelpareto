import { defineConfig, devices } from '@playwright/test';
import { TEST_SITE } from './test/e2e/helpers';

const PORT = 4317;

/**
 * Browser tests run against a `--mode test` production build (which enables
 * the test hook, see src/main.ts) served by `vite preview`.
 *
 * Projects: the full suite at 1440×900; layout, accessibility and the
 * primary flow also at 1024×768 and 390×844.
 */
export default defineConfig({
  testDir: 'test/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: `http://127.0.0.1:${PORT}/`,
    trace: 'retain-on-failure',
    colorScheme: 'dark',
  },
  projects: [
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    {
      name: 'laptop',
      grep: /@layout/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1024, height: 768 } },
    },
    {
      name: 'narrow',
      grep: /@layout/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
    },
  ],
  webServer: {
    command: `npm run build:test && npx vite preview --mode test --outDir dist-test --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    // Site links are built in only with a site origin (empty by default).
    env: { PP_SITE_URL: TEST_SITE },
  },
});
