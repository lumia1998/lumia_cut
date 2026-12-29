import { expect } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { button, fixtures, loadAssets } from './helpers'
import { assertCleanLayout, test } from './ui-diagnostics'

test('visual screenshot regression covers all 16 major surfaces and states without rendering errors', async ({ openEditor }, info) => {
  const dir = info.outputPath('ui-visual')
  const shots = join(dir, 'shots')
  await mkdir(shots, { recursive: true })
  const files = await fixtures(dir, 3, 720)
  const { app, page } = await openEditor(dir, ['--force-device-scale-factor=1'])
  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(String(err)))

  async function snap(name: string, region: string, mask?: string) {
    await page.mouse.move(0, 0)
    await assertCleanLayout(page, info, `visual-${name}`, { skipPreviewCheck: region === '.studio-guide' })
    await page.screenshot({ path: join(shots, `${name}.png`), animations: 'disabled' })
    await expect(page.locator(region)).toHaveScreenshot(`${name}.png`, {
      scale: 'css',
      animations: 'disabled',
      mask: mask ? [page.locator(mask)] : [],
      maxDiffPixelRatio: 0.001,
    })
  }

  await page.setViewportSize({ width: 1440, height: 900 })
  const logo = page.locator('.brand img.logo')
  await expect(logo).toBeVisible()
  await logo.evaluate((img: HTMLImageElement) => img.decode())
  const favicon = await page.locator('link[rel="icon"]').evaluate((link: HTMLLinkElement) => link.href)
  await expect(logo).toHaveJSProperty('currentSrc', favicon)
  await snap('01-empty-editor', '.library')

  await loadAssets(app, page, files)
  await button(page, '添加 测试 片段.mp4').click()
  await button(page, '添加 静音.wav').click()
  await button(page, '添加 画面.png').click()
  await button(page, '添加文字').click()
  await snap('02-library-and-timeline', '.timeline-tools')

  await button(page, '音效与 BGM').click()
  await snap('03-audio-panel', '.audio-library')

  await button(page, '特效与贴纸').click()
  await snap('04-elements-and-magpie', '.subtitle-preset-box')

  await button(page, '画面特效与运镜').click()
  await snap('05-video-effects', '.resource-body', '.effect-grid canvas')

  await button(page, '转场').click()
  await snap('06-transitions', '.preset-panel')

  await button(page, '滤镜').click()
  await snap('07-filters', '.preset-panel')

  await button(page, 'AI 副驾驶').click()
  await snap('08-ai-copilot', '.chatbox')

  await button(page, '属性').click()
  await snap('09-inspector-properties', '.properties')

  await button(page, '项目草稿箱').click()
  await expect(page.locator('.modal .config-list')).toContainText('（当前）')
  await snap('10-projects-home', '.modal', '.config-list p')
  await button(page, '关闭').click()

  await button(page, '项目设置').click()
  await snap('11-settings-modal', '.modal')
  await button(page, '关闭').click()

  await button(page, '导出').click()
  await snap('12-export-modal', '.modal', '.disk-estimate')
  await button(page, '关闭').click()

  await button(page, '创作工作台').click()
  await snap('13-production-multicam', '.modal')
  await page.getByRole('tab', { name: '模板工程' }).click()
  await snap('14-production-templates', '.modal')
  await page.getByRole('tab', { name: '数字人与口型' }).click()
  await snap('15-production-presenter', '.modal')
  await button(page, '关闭').click()

  await button(page, '风格技能坊').click()
  await snap('16-style-workshop', '.studio-guide')
  await button(page, '剪辑台').click()

  expect(pageErrors).toEqual([])
})
