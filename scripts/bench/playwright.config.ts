import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: '.',
  testMatch: 'preview.spec.ts',
  outputDir:
    process.env.LUMIA_UNCAPPED === '1' ? '../../test-results/diagnostic' : '../../test-results/benchmark',
  workers: 1,
  timeout: 180000,
  reporter: 'list',
})
