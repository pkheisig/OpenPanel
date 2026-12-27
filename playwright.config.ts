import { defineConfig, devices } from '@playwright/test'

// The check runner owns the loopback browser. Standalone Playwright runs
// (including headed debugging and the budget replay) keep their normal launch.
const endpoint = process.env.OPENPANEL_CHECK_BROWSER

export default defineConfig({
  testDir: './e2e',
  fullyParallel: Boolean(endpoint),
  workers: endpoint ? 3 : 1,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    connectOptions: endpoint ? { wsEndpoint: endpoint } : undefined,
    baseURL: 'http://127.0.0.1:4173',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: 'npm run preview -- --host 127.0.0.1 --port 4173',
    url: 'http://127.0.0.1:4173/OpenPanel/',
    reuseExistingServer: false,
    timeout: 30_000,
  },
})
