import { expect } from '@playwright/test'
import { button, fixtures, loadAssets } from './helpers'
import { assertCleanLayout, test } from './ui-diagnostics'

test('controls support double-click reset, keyboard fine/Shift nudge, context menus, and custom shortcut conflict checks', async ({ openEditor }, info) => {
  const dir = info.outputPath('ui-interaction')
  const files = await fixtures(dir, 3, 720)
  const { app, page } = await openEditor(dir)
  await loadAssets(app, page, files)
  await button(page, '添加 测试 片段.mp4').click()

  // 1. Numeric output keyboard fine nudge, Shift large nudge, and double-click reset to default
  const scaleOut = page.locator('[data-control-value="缩放"]')
  await expect(scaleOut).toHaveText('100%')
  await scaleOut.focus()
  await page.keyboard.press('ArrowUp')
  await expect(scaleOut).toHaveText('101%')
  await page.keyboard.press('Shift+ArrowUp')
  await expect(scaleOut).toHaveText('111%')
  await scaleOut.dblclick()
  await expect(scaleOut).toHaveText('100%')

  // Click output to type exact value
  await scaleOut.click()
  const scaleInput = page.locator('[data-control-input="缩放"]')
  await expect(scaleInput).toBeVisible()
  await scaleInput.fill('135')
  await scaleInput.press('Enter')
  await expect(scaleOut).toHaveText('135%')
  await scaleOut.press('Enter')
  await scaleInput.fill('  ')
  await scaleInput.press('Enter')
  await expect(scaleOut).toHaveText('135%')
  await scaleOut.press('Enter')
  await scaleInput.fill('147')
  await scaleInput.press('Shift+ArrowDown')
  await scaleInput.press('ArrowUp')
  await expect(scaleInput).toHaveValue('138')
  await scaleInput.hover()
  await page.mouse.wheel(0, -100)
  await expect(scaleInput).toHaveValue('139')
  await scaleInput.press('Escape')
  await expect(scaleOut).toHaveText('135%')
  await scaleOut.press('Enter')
  await scaleInput.fill('156')
  await scaleInput.press('Shift+ArrowUp')
  await scaleInput.press('ArrowDown')
  await scaleInput.press('Tab')
  await expect(scaleOut).toHaveText('165%')
  await button(page, '撤销 Ctrl+Z').click()
  await expect(scaleOut).toHaveText('135%')

  // 2. Context menu stays inside viewport and triggers clip actions
  const clip = page.locator('.clip.video').first()
  await clip.click({ button: 'right' })
  const menu = page.locator('.context-menu')
  await expect(menu).toBeVisible()
  await assertCleanLayout(page, info, 'timeline-clip-menu')
  const menuBox = (await menu.boundingBox())!
  const vp = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
  expect(menuBox.x).toBeGreaterThanOrEqual(0)
  expect(menuBox.y).toBeGreaterThanOrEqual(0)
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(vp.width)
  expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(vp.height)
  await page.getByRole('menuitem', { name: /复制样式属性/ }).click()
  await expect(page.locator('.toast')).toContainText('已复制片段属性')

  // 3. Custom shortcuts modal: conflict detection + custom binding + restore default
  await button(page, '快捷键一览').click()
  await expect(page.locator('.modal')).toContainText('快捷键自定义与交互一览')
  // Try rebinding "在播放头处添加书签" to "B" (conflicts with 分割)
  await page.getByRole('button', { name: '修改快捷键 在播放头处添加书签' }).click()
  await page.keyboard.press('b')
  await expect(page.locator('.modal .problem')).toContainText('冲突')

  // Now rebind to a non-conflicting key "K"
  await page.keyboard.press('k')
  await expect(page.getByRole('button', { name: '修改快捷键 在播放头处添加书签' })).toContainText('K')
  await assertCleanLayout(page, info, 'shortcuts-rebound')

  // Verify new custom shortcut K opens bookmark dialog
  await button(page, '关闭').click()
  await page.keyboard.press('k')
  await expect(page.locator('.modal')).toContainText('时间线书签')
  await button(page, '关闭').click()

  // Restore default shortcuts
  await button(page, '快捷键一览').click()
  await button(page, '恢复默认快捷键').click()
  await expect(page.getByRole('button', { name: '修改快捷键 在播放头处添加书签' })).toContainText('M')
  await button(page, '关闭').click()

  // 4. Magpie prompt favorites & history persist across panel switches
  await button(page, '特效与贴纸').click()
  const promptBox = page.getByLabel('特效绘图提示词')
  await promptBox.fill('霓虹赛博贴纸图标')
  await button(page, '收藏').click()
  await expect(button(page, '已收藏')).toBeVisible()
  await button(page, '素材与抓片').click()
  await button(page, '特效与贴纸').click()
  await page.locator('.prompt-bank summary').click()
  await expect(page.locator('.prompt-chip.fav')).toContainText('霓虹赛博贴纸图标')

  await button(page, '画面特效与运镜').click()
  const search = page.getByLabel('搜索画面特效')
  const choices = page.locator('.effect-choice:visible')
  await search.fill('  RiPpLe ')
  await expect(choices).toHaveText(['水波折射'])
  await page.getByLabel('特效分类').selectOption('镜头')
  await expect(choices).toHaveCount(0)
  await button(page, '清除筛选').click()
  await expect(choices).toHaveCount(16)
  await search.fill('扭曲')
  await expect(choices).toHaveCount(4)
  await search.fill('水波')
  await expect(choices).toHaveCount(1)
  await expect.poll(() => choices.locator('canvas').evaluate((node: HTMLCanvasElement) =>
    node.getContext('2d')!.getImageData(96, 54, 1, 1).data[3])).toBe(255)
  await choices.click()
  await expect(page.locator('.clip.effect')).toHaveCount(1)
  await assertCleanLayout(page, info, 'filtered-effect')
})
