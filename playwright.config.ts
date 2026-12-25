import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'tests',
  outputDir: 'test-results/e2e',
  timeout: 150000,
  workers: 1,
  reporter: 'list',
  use: { trace: 'retain-on-failure' },
})
