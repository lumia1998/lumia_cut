import { expect } from '@playwright/test'
import { rename } from 'node:fs/promises'
import { join } from 'node:path'
import { button, fixtures, loadAssets } from './helpers'
import { assertCleanLayout, test } from './ui-diagnostics'

test('empty filters, long mixed filenames and the asset menu remain usable in card and list views', async ({ openEditor }, info) => {
  const dir = info.outputPath('asset-menu')
  const [video] = await fixtures(dir, 1, 360)
  const name = '采访素材 Camera-A 2026 第三场 高分辨率原始视频-非常长的片段文件名-1080p-00001.mp4'
  const file = join(dir, name)
  await rename(video, file)
  const { app, page } = await openEditor(dir)
  await page.setViewportSize({ width: 1090, height: 720 })
  await loadAssets(app, page, [file])
  const filters = page.getByRole('group', { name: '按类型筛选素材' })
  await filters.getByRole('button', { name: '音频' }).click()
  await expect(page.getByText('未找到素材')).toBeVisible()
  await assertCleanLayout(page, info, 'library-filter-no-results')
  await filters.getByRole('button', { name: '全部' }).click()
  const card = button(page, '添加 ' + name)
  const menu = page.getByRole('menu', { name: '素材快捷菜单' })
  for (const view of ['卡片', '列表']) {
    if (view === '列表') await button(page, '列表视图').click()
    await card.hover()
    await expect(card).toHaveAttribute('title', name)
    const caption = card.locator('.asset-name .truncate')
    await expect(caption).toHaveCSS('text-overflow', 'ellipsis')
    expect(await caption.evaluate((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth)).toBe(true)
    await expect(button(page, '移除 ' + name)).toBeVisible()
    await expect(button(page, '重新链接 ' + name)).toBeVisible()
    const actions = (await page.locator('.asset-actions').boundingBox())!
    const plus = (await card.locator('.asset-plus').boundingBox())!
    const duration = (await card.locator('.duration').boundingBox())!
    expect(actions.x + actions.width).toBeLessThanOrEqual(plus.x)
    expect(actions.y + actions.height).toBeLessThanOrEqual(duration.y)
    await assertCleanLayout(page, info, 'library-long-name-' + view)
    await card.click({ button: 'right' })
    await expect(menu).toBeVisible()
    await assertCleanLayout(page, info, 'asset-menu-' + view)
    await page.keyboard.press('ArrowDown')
    await expect(menu.getByRole('menuitem', { name: '重新链接原片' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
  }
  await card.click({ button: 'right' })
  await menu.getByRole('menuitem', { name: '从工程移除' }).click()
  await expect(card).toHaveCount(0)
  await page.keyboard.press('Control+z')
  await card.click({ button: 'right' })
  await menu.getByRole('menuitem', { name: '添加到时间线' }).click()
  await expect(page.locator('.clip.video')).toHaveCount(1)
})

test('all core views and dialogs pass pixel-level layout, overlap, clipping and hit-target checks', async ({ openEditor }, info) => {
  const dir = info.outputPath('ui-layout')
  const files = await fixtures(dir, 3, 720)
  const { app, page } = await openEditor(dir)
  await page.setViewportSize({ width: 1440, height: 900 })
  await assertCleanLayout(page, info, 'editor-empty-1440x900')

  await loadAssets(app, page, files)
  // Hover first asset card and verify remove/relink buttons never overlap
  const firstAsset = page.locator('.asset').first()
  await firstAsset.hover()
  await expect(firstAsset.locator('.asset-actions')).toBeVisible()
  await assertCleanLayout(page, info, 'library-asset-hover-actions')

  // Add clips to timeline and verify inspector + timeline layout
  await button(page, '添加 测试 片段.mp4').click()
  await button(page, '添加 静音.wav').click()
  await button(page, '添加文字').click()
  await assertCleanLayout(page, info, 'editor-with-clips-and-inspector')

  // Audio panel with TTS expanded must still leave usable room for shelf
  await button(page, '音效与 BGM').click()
  await page.locator('.audio-library details summary', { hasText: 'AI 文本朗读配音 (TTS)' }).click()
  await expect(page.getByLabel('朗读文本')).toBeVisible()
  await assertCleanLayout(page, info, 'audio-tts-expanded')
  const shelfBox = await page.locator('.audio-library .shelf').boundingBox()
  expect(shelfBox?.height ?? 0).toBeGreaterThanOrEqual(150)
  await page.setViewportSize({ width: 1090, height: 720 })
  // A short timeline must fit immediately, before ResizeObserver updates the virtualized clips.
  const timeline = page.locator('.track-scroll')
  expect(await timeline.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
  await assertCleanLayout(page, info, 'min-window-tts-expanded')
  const audioTrack = page.getByRole('group', { name: '音频 1', exact: true })
  await audioTrack.getByRole('button', { name: '静音', exact: true }).click()
  await audioTrack.getByRole('button', { name: '取消静音' }).click()
  const audio = button(page, '添加 静音.wav')
  await audio.scrollIntoViewIfNeeded()
  await expect(audio).toBeInViewport({ ratio: 0.95 })
  await audio.click()
  await expect(page.locator('.clip.audio')).toHaveCount(2)
  await assertCleanLayout(page, info, 'min-window-tts-audio-click')
  await page.locator('.track-scroll').evaluate((el) => el.scrollTop = 0)
  const textTrack = page.getByRole('group', { name: '文字 1', exact: true })
  await textTrack.getByRole('button', { name: '锁定轨道' }).click()
  await textTrack.getByRole('button', { name: '解锁轨道' }).click()
  await button(page, '全选文字 1').click()
  await assertCleanLayout(page, info, 'min-window-text-track')
  await button(page, '创作工作台').click()
  for (const name of ['多机位剪辑', '模板工程', '批量成片', '智能配音', '数字人与口型']) {
    const tab = page.getByRole('tab', { name, exact: true })
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await assertCleanLayout(page, info, 'min-window-' + name)
  }
  await button(page, '关闭').click()
  await page.setViewportSize({ width: 1440, height: 900 })

  // Cycle every left-rail panel (元素 / 特效 / 转场 / 滤镜 / 批注 / 技能 / 逐字稿)
  for (const tab of ['特效与贴纸', '画面特效与运镜', '转场', '滤镜', '高能与批注', '技能资产', '逐字稿']) {
    await button(page, tab).click()
    await assertCleanLayout(page, info, 'library-tab-' + tab)
  }

  // Check Magpie dual status badges in Elements tab
  await button(page, '特效与贴纸').click()
  await expect(page.locator('.magpie-status-row')).toBeVisible()
  await expect(page.locator('.magpie-status-row')).toContainText('网关：')
  await expect(page.locator('.magpie-status-row')).toContainText('生图模型：')
  await assertCleanLayout(page, info, 'elements-magpie-status')

  // Check every primary modal stays within viewport and has zero overlaps
  for (const [trigger, label] of [
    ['项目草稿箱', 'modal-projects'],
    ['项目设置', 'modal-settings'],
    ['快捷键一览', 'modal-shortcuts'],
    ['创作工作台', 'modal-production'],
    ['导出', 'modal-export'],
  ] as const) {
    await button(page, trigger).click()
    await expect(page.locator('.modal')).toBeVisible()
    await assertCleanLayout(page, info, label)
    await button(page, '关闭').click()
  }

  // Check Storage & Cache modal inside Settings
  await button(page, '项目设置').click()
  await button(page, '缓存与备份').click()
  await expect(page.locator('.modal')).toContainText('分类缓存统计')
  await assertCleanLayout(page, info, 'modal-storage')
  await button(page, '关闭').click()

  // Check AI Settings modal
  await page.locator('.ai-pill').click()
  await expect(page.locator('.modal')).toBeVisible()
  await assertCleanLayout(page, info, 'modal-ai-settings')
  await button(page, '关闭').click()

  // Check Style Workshop view
  await button(page, '风格技能坊').click()
  await expect(page.locator('.studio')).toBeVisible()
  await assertCleanLayout(page, info, 'style-workshop', { skipPreviewCheck: true })
  await button(page, '剪辑台').click()
})
