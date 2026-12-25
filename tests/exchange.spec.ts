import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { button, fixtures, launch, loadAssets, selectOutput } from './helpers'
import { readdir } from 'node:fs/promises'
test('round trip three local formats as undoable scenes', async ({}, info) => {
  const dir = info.outputPath('exchange')
  const files = await fixtures(dir, 3, 720)
  const { app, page } = await launch(join(dir, 'profile'))
  try {
    await loadAssets(app, page, files)
    for (const name of ['测试 片段.mp4', '画面.png', '静音.wav']) await button(page, '添加 ' + name).click()
    for (const format of ['otio', 'fcpxml', 'jianying']) {
      await button(page, '时间线互导').click()
      await page.getByLabel('时间线格式').selectOption(format)
      let path = join(dir, 'test.' + format)
      await selectOutput(app, path)
      await app.evaluate(({ dialog }, dir) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] })
      }, dir)
      await button(page, '导出时间线').click()
      const status = page.getByRole('dialog').locator('p[role=status]')
      await expect(status).toContainText('exchange', { timeout: 15000 })
      if (format === 'jianying')
        path = join(
          dir,
          (await readdir(dir)).find((n) => n.startsWith('未命名项目-'))!,
          'draft_content.json',
        )
      await app.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
      }, path)
      await button(page, '选择时间线文件').click()
      await expect(button(page, '导入为新场景')).toBeEnabled({ timeout: 15000 })
      await button(page, '导入为新场景').click()
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20000 })
      await expect(page.locator('.clip')).toHaveCount(3)
      await button(page, '撤销 Ctrl+Z').click()
      await expect(page.locator('.asset')).toHaveCount(3)
    }
  } finally {
    await app.close()
  }
})
