import { expect } from '@playwright/test'
import { rename } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { button, fixtures, loadAssets } from './helpers'
import { assertCleanLayout, test } from './ui-diagnostics'

const RESOLUTIONS = [
  { width: 1280, height: 720 },
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1536, height: 864 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
] as const

const DPI_SCALES = [1, 1.25, 1.5, 1.75, 2] as const

test('desktop, tablet and phone viewports keep the editing surface and controls reachable', async ({ openEditor }, info) => {
  const dir = info.outputPath('screens')
  const video = process.env.LUMIA_UI_SAMPLE || (await fixtures(dir, 3, 720))[0]
  const [sample] = await fixtures(join(dir, 'camera-2'), 4, 360)
  const secondAngle = join(dir, '测试机位 2.mp4')
  await rename(sample, secondAngle)
  const { app, page } = await openEditor(dir, ['--force-device-scale-factor=1'])
  await loadAssets(app, page, [video, secondAngle])
  await button(page, '添加 ' + basename(video)).click()
  await expect(page.locator('.screen video').first()).toBeVisible()
  const videoReady = () => page.locator('.screen video').first().evaluate((v: HTMLVideoElement) => v.readyState)
  const more = button(page, '更多工具')
  const checkRuler = async () => {
    await expect.poll(() => page.locator('.track-scroll').evaluate((scroll) => {
      const left = scroll.querySelector('.ruler-corner')!.getBoundingClientRect().right
      const right = scroll.getBoundingClientRect().left + scroll.clientWidth
      const labels = [...scroll.querySelectorAll('.ruler-unit span')]
      if (!labels.length) return ['empty ruler']
      return labels.filter((label) => {
        const rect = label.getBoundingClientRect()
        return rect.left < left - 0.5 || rect.right > right + 0.5
      }).map((label) => label.textContent)
    })).toEqual([])
  }
  const closeDialog = async () => {
    await button(page, '关闭').click()
    await expect(page.locator('.modal')).toHaveCount(0)
  }
  await expect.poll(videoReady).toBeGreaterThanOrEqual(2)
  await expect(page.locator('.save')).toContainText('已保存')
  for (const [width, height] of [[1440, 900], [820, 1180], [390, 844]]) {
    const size = width + 'x' + height
    const check = async (name: string) => {
      await page.mouse.move(0, 0)
      await page.screenshot({ path: info.outputPath(name + '-' + size + '.png'), animations: 'disabled' })
      await assertCleanLayout(page, info, name + '-' + size)
      const overflow = await page.locator(
        'main, .upper, .preview, .modal, .project-tools:popover-open, .ai-tabs, .ai-config-grid, .prod-body, .prod-footer, .dub-list, .batch-list, .studio',
      ).evaluateAll(
        (nodes) => nodes.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className),
      )
      expect(overflow).toEqual([])
    }
    await page.setViewportSize({ width, height })
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    await expect.poll(videoReady).toBeGreaterThanOrEqual(2)
    await check('editor')
    await checkRuler()
    for (const target of ['.screen', '.topbar .export', '.library', '.timeline', '.asset-main']) {
      await expect(page.locator(target).first()).toBeInViewport({ ratio: 0.99 })
    }
    expect((await page.locator('.screen').boundingBox())!.width).toBeGreaterThan(width < 1090 ? width * 0.8 : 600)
    await button(page, '播放').click()
    await button(page, '暂停').click()
    await button(page, '适配全片视野').click()
    await checkRuler()
    if (width < 1090) {
      const tracks = page.locator('.track-scroll')
      await tracks.evaluate((el) => { el.scrollLeft = 19 })
      await checkRuler()
      await tracks.evaluate((el) => { el.scrollLeft = 0 })
      await checkRuler()
    }
    await button(page, '属性').click()
    await expect(page.locator('.properties')).toBeInViewport()
    await check('panel')
    const addGrade = button(page, '添加调节图层（全局调色）')
    await addGrade.scrollIntoViewIfNeeded()
    await addGrade.click()
    await expect(button(page, '复制调色')).toBeInViewport({ ratio: 0.99 })
    await expect(button(page, '重置调色')).toBeDisabled()
    await check('adjustment')
    const mainTrack = page.getByRole('group', { name: '画面 1', exact: true })
    for (const [action, inverse] of [['锁定轨道', '解锁轨道'], ['静音', '取消静音']]) {
      const control = mainTrack.getByRole('button', { name: action, exact: true })
      await expect(control).toBeInViewport({ ratio: 0.99 })
      await control.click()
      await expect(mainTrack.getByRole('button', { name: inverse, exact: true })).toBeVisible()
      await page.keyboard.press('Control+z')
      await expect(control).toBeVisible()
    }
    await page.keyboard.press('Control+z')
    await expect(page.locator('.clip.shape')).toHaveCount(0)
    await page.locator('.clip.video').first().click()
    await button(page, 'AI 副驾驶').click()
    await expect(page.locator('.chatbox')).toBeInViewport()
    await check('assistant')
    await button(page, 'AI 设置').click()
    await check('ai-settings')
    const engine = page.getByLabel('对话引擎')
    const chat = (await page.locator('.ai-chat-settings').boundingBox())!
    const image = (await page.locator('.ai-image-settings').boundingBox())!
    const network = (await page.locator('.ai-network-settings').boundingBox())!
    expect(image.x).toBeCloseTo(chat.x, 0)
    expect(image.y - chat.y - chat.height).toBeGreaterThanOrEqual(12)
    expect(image.y - chat.y - chat.height).toBeLessThanOrEqual(24)
    if (width > 780) {
      expect(network.y).toBeCloseTo(chat.y, 0)
      expect(network.x).toBeGreaterThan(chat.x + chat.width)
    } else {
      expect(network.y).toBeGreaterThan(image.y + image.height)
    }
    await engine.selectOption('magpie')
    await expect(page.getByLabel('模型路由 ID')).toBeVisible()
    await check('ai-magpie')
    await engine.selectOption('local')
    await page.getByRole('tab', { name: '生图特效' }).click()
    await check('ai-image')
    const gateway = page.getByLabel(/自定义生图网关地址/)
    await gateway.fill('http://127.0.0.1:3425/v1')
    await expect(gateway).toHaveValue('http://127.0.0.1:3425/v1')
    expect((await gateway.boundingBox())!.width).toBeGreaterThan(260)
    await gateway.clear()
    await page.getByRole('tab', { name: '网络与本地 MCP' }).click()
    if (process.env.LUMIA_MODELS) await expect(page.getByLabel('推理显卡')).toBeVisible({ timeout: 30000 })
    await check('ai-local')
    if (process.env.LUMIA_MODELS) {
      await page.getByRole('tab', { name: '全部概览' }).click()
      const models = page.locator('.ai-model-settings')
      const bounds = (await models.boundingBox())!
      expect(bounds.x).toBeCloseTo(chat.x, 0)
      expect(bounds.x + bounds.width).toBeCloseTo(network.x + network.width, 0)
      const sections = await page.locator('.ai-image-settings, .ai-network-settings').evaluateAll(
        (nodes) => nodes.map((el) => el.getBoundingClientRect().bottom),
      )
      expect(bounds.y).toBeGreaterThanOrEqual(Math.max(...sections))
      const lastModel = models.locator('.ai-model-list .button').last()
      await lastModel.scrollIntoViewIfNeeded()
      await expect(lastModel).toBeInViewport({ ratio: 0.99 })
      await check('ai-models')
    }
    await page.getByRole('tab', { name: '对话与 Magpie' }).click()
    await expect(engine).toBeInViewport({ ratio: 0.99 })
    await check('ai-chat')
    await closeDialog()
    await button(page, '属性').click()
    if (width < 660) await button(page, '素材库').click()
    await button(page, '导出').click()
    await expect(button(page, '开始导出')).toBeInViewport()
    await check('export')
    await page.getByRole('tab', { name: /导出队列/ }).click()
    await check('queue')
    await closeDialog()
    if (width < 1090) {
      await more.click()
      await check('tools')
      await page.keyboard.press('Escape')
      await expect(page.locator('.project-tools')).toBeHidden()
      await more.click()
    }
    await button(page, '项目设置').click()
    await expect(button(page, '保存设置')).toBeInViewport()
    await check('settings')
    await button(page, '缓存与备份').click()
    await expect(button(page, '清理全部安全缓存')).toBeEnabled()
    await check('storage')
    const restore = button(page, '恢复此版本').first()
    await restore.scrollIntoViewIfNeeded()
    await expect(restore).toBeInViewport({ ratio: 0.99 })
    await closeDialog()
    await button(page, '项目草稿箱').click()
    await check('projects')
    await closeDialog()
    await button(page, '音效与 BGM').click()
    await expect(button(page, '录制旁白')).toBeInViewport()
    await check('audio')
    const tts = page.locator('.audio-library summary').filter({ hasText: '文本朗读' })
    await tts.click()
    await page.getByLabel('朗读文本').fill('剪辑预览')
    const generate = button(page, '生成配音并入轨')
    await generate.scrollIntoViewIfNeeded()
    await expect(generate).toBeInViewport({ ratio: 0.99 })
    await check('dubbing')
    await tts.click()
    await button(page, '素材与抓片').click()
    if (width < 1090) await more.click()
    await button(page, '创作工作台').click()
    const monitors = page.locator('.multicam-monitor video')
    await expect(monitors).toHaveCount(2)
    await expect.poll(() => monitors.evaluateAll((videos: HTMLVideoElement[]) =>
      videos.every((video) => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.seeking),
    )).toBe(true)
    await check('multicam')
    await button(page, '生成可编辑多机位时间线').scrollIntoViewIfNeeded()
    await check('multicam-controls')
    for (const [tab, name] of [['模板工程', 'template'], ['批量成片', 'batch'], ['智能配音', 'voices'], ['数字人与口型', 'presenter']]) {
      await page.getByRole('tab', { name: tab }).click()
      if (name === 'template') {
        await page.getByLabel('新模板名称').fill('剪辑预览 ' + size)
        await button(page, '保存当前场景为模板').click()
        await expect(page.locator('.prod-card').first()).toContainText('剪辑预览 ' + size)
        await expect(page.locator('.prod-card-main[aria-pressed=true]')).toHaveCount(1)
        const notice = page.locator('.modal .toast').filter({ hasText: '已保存模板' })
        await notice.getByRole('button', { name: '忽略' }).click()
        await expect(page.locator('.modal')).toBeVisible()
      }
      await check(name)
      if (name === 'voices') {
        await button(page, '加一行').click()
        await page.getByLabel('第 1 句配音台词').fill('剪辑预览')
        await expect(button(page, '批量合成配音并入轨')).toBeEnabled()
        await check('voices-row')
        await button(page, '删除配音行 1').click()
      }
      if (name === 'presenter') {
        await button(page, '添加到时间线').scrollIntoViewIfNeeded()
        await check('presenter-controls')
      }
    }
    await closeDialog()
    if (width < 1090) {
      await more.click()
      await button(page, '风格技能坊').click()
      await check('workshop')
      await more.click()
      await button(page, '剪辑台').click()
      await expect(page.locator('.preview')).toBeVisible()
    }
    await page.keyboard.press('Home')
  }
})

test('resizing across breakpoints keeps tool panels, menus and the export queue accessible', async ({ openEditor }, info) => {
  const dir = info.outputPath('breakpoints')
  const video = process.env.LUMIA_UI_SAMPLE || (await fixtures(dir, 3, 720))[0]
  const { app, page } = await openEditor(dir, ['--force-device-scale-factor=1'])
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await loadAssets(app, page, [video])
  await button(page, '添加 ' + basename(video)).click()
  await expect(page.locator('.save')).toContainText('已保存')

  const sizes = [
    [1920, 1080], [1440, 900], [1281, 720], [1280, 720], [1180, 720], [1179, 720],
    [1090, 720], [1089, 1220], [1024, 1366], [821, 1024], [820, 1180], [781, 1024],
    [780, 1024], [721, 844], [720, 760], [660, 800], [659, 800], [600, 850],
    [412, 915], [390, 844], [375, 812], [360, 720],
  ] as const
  const resize = async (width: number, height: number) => {
    await page.setViewportSize({ width, height })
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  }
  const panels = page.locator([
    'main', '.upper', '.preview', '.modal', '.modal > div', '.project-tools:popover-open',
    '.library', '.inspector', '.cover-body', '.timeline-tools', '.copilot', '.rail',
    '.resource-body', '.shortcuts', '.field', '.panel-title', '.properties', '.export-settings', '.shelf',
  ].join(', '))
  const check = async (label: string) => {
    await page.mouse.move(0, 0)
    await assertCleanLayout(page, info, label)
    const overflow = await panels.evaluateAll((nodes) => nodes
      .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
      .map((el) => ({ panel: el.className, pixels: el.scrollWidth - el.clientWidth })))
    expect(overflow, label).toEqual([])
    expect(errors, label).toEqual([])
  }
  // Keep one editor alive so that stale measurements survive the change of layout.
  for (const [width, height] of sizes) {
    await resize(width, height)
    await check('editor-' + width)
  }
  for (const [width, height] of [...sizes].reverse()) {
    await resize(width, height)
    if (width < 1090) {
      await button(page, '更多工具').click()
      await check('tools-' + width)
      await page.keyboard.press('Escape')
    }
    await button(page, '导出').click()
    await check('export-' + width)
    await page.getByRole('tab', { name: /导出队列/ }).click()
    await check('queue-' + width)
    await button(page, '关闭').click()
  }
  for (const [width, height] of [[360, 720], [390, 844], [660, 800], [820, 1180], [1090, 720], [1440, 900]]) {
    await resize(width, height)
    for (const name of ['快捷键一览', '版权与许可声明', '时间线互导', '封面工坊']) {
      if (width < 1090) await button(page, '更多工具').click()
      await button(page, name).click()
      await check(name + '-' + width)
      await button(page, name === '封面工坊' ? '关闭封面工坊' : '关闭').click()
    }
    for (const tab of [
      '特效与贴纸', '画面特效与运镜', '转场', '滤镜', '高能与批注', '技能资产', '逐字稿',
      '音效与 BGM', '素材与抓片', '属性', 'AI 副驾驶',
    ]) {
      await button(page, tab).click()
      await check(tab + '-' + width)
    }
    await button(page, '属性').click()
    if (width < 660) await button(page, '素材库').click()
  }
})

test('cover preview stays usable when changing window and image orientation', async ({ openEditor }, info) => {
  const dir = info.outputPath('cover')
  const video = process.env.LUMIA_UI_SAMPLE || (await fixtures(dir, 3, 720))[0]
  const { app, page } = await openEditor(dir, ['--force-device-scale-factor=1'])
  await loadAssets(app, page, [video])
  await button(page, '添加 ' + basename(video)).click()
  await page.setViewportSize({ width: 360, height: 720 })
  await button(page, '更多工具').click()
  await button(page, '封面工坊').click()
  const empty = page.locator('.cover-canvas .empty')
  await expect(empty).toBeInViewport({ ratio: 0.99 })
  expect((await empty.boundingBox())!.width).toBeGreaterThan(280)
  await button(page, '抽取当前帧').click()
  const save = button(page, '保存封面')
  await expect(save).toBeEnabled({ timeout: 10000 })
  await page.getByLabel('封面标题').fill('剪辑预览 01')
  const canvas = page.getByLabel('封面预览')
  const vertical = page.getByLabel('垂直位置', { exact: true })
  for (const [width, height] of [[360, 720], [390, 844], [659, 800], [660, 800], [820, 1180], [1440, 900]]) {
    await page.setViewportSize({ width, height })
    for (const [ratio, w, h] of [['16:9', 1920, 1080], ['9:16', 1080, 1920]] as const) {
      await button(page, ratio).click()
      await expect(canvas).toHaveAttribute('width', String(w))
      await expect(canvas).toHaveAttribute('height', String(h))
      await expect(canvas).toBeInViewport({ ratio: 0.99 })
      const box = (await canvas.boundingBox())!
      expect(Math.min(box.width, box.height)).toBeGreaterThan(120)
      expect(Math.max(box.width, box.height)).toBeGreaterThan(215)
      expect(Math.abs(box.width - box.height * w / h)).toBeLessThan(1)
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.75, { steps: 4 })
      await page.mouse.up()
      expect(Number(await vertical.inputValue())).toBeCloseTo(75, 0)
      await vertical.press('ArrowUp')
      await expect(vertical).toHaveValue('76')
      await expect(vertical).toBeInViewport({ ratio: 0.99 })
      await expect(save).toBeEnabled()
      await expect(save).toBeInViewport({ ratio: 0.99 })
      const name = 'cover-' + w + '-' + width + 'x' + height
      await assertCleanLayout(page, info, name)
      await page.mouse.move(0, 0)
      await page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' })
    }
  }
  await button(page, '关闭封面工坊').click()
})

test('timeline zoom stays together and leaves the main track clickable on small screens', async ({ openEditor }, info) => {
  const { page } = await openEditor(info.outputPath('toolbar'), ['--force-device-scale-factor=1'])
  await button(page, '添加调节图层（全局调色）').click()
  const mute = page.getByRole('group', { name: '画面 1', exact: true }).getByRole('button', { name: '静音', exact: true })
  const zoom = page.getByLabel('时间线缩放')
  const widths = [360, 375, 390, 412, 431, 432, 519, 520, 600, 659, 660, 720, 820]
  for (const width of widths) {
    await page.setViewportSize({ width, height: 720 })
    await expect(page.locator('.dropzone .primary')).toBeInViewport({ ratio: 0.99 })
    await expect(page.locator('.track-hint')).toBeInViewport({ ratio: 0.99 })
    for (const child of await page.locator('.dropzone > :visible').all()) {
      await expect(child).toBeInViewport({ ratio: 0.99 })
    }
    await expect(zoom).toBeInViewport({ ratio: 0.99 })
    const slider = (await zoom.boundingBox())!
    const minus = button(page, '缩小时间线')
    const plus = button(page, '放大时间线')
    for (const action of [minus, plus]) {
      const box = (await action.boundingBox())!
      expect(Math.abs(box.y + box.height / 2 - (slider.y + slider.height / 2))).toBeLessThan(1)
      const gap = action === minus ? slider.x - box.x - box.width : box.x - slider.x - slider.width
      expect(gap).toBeGreaterThanOrEqual(0)
      expect(gap).toBeLessThanOrEqual(8)
      await action.click()
    }
    await expect(mute).toBeInViewport({ ratio: 0.99 })
    await mute.click()
    await page.keyboard.press('Control+z')
    await expect(mute).toBeVisible()
    await assertCleanLayout(page, info, 'zoom-' + width)
    if (width === 360 || width === 660) {
      await page.mouse.move(0, 0)
      await page.screenshot({ path: info.outputPath('zoom-' + width + 'x720.png'), animations: 'disabled' })
    }
  }
  await page.getByLabel('场景', { exact: true }).selectOption('new')
  await button(page, '添加图形').click()
  await button(page, '添加文字').click()
  await page.keyboard.press('Control+a')
  const compound = button(page, '创建复合片段')
  await expect(compound).toBeVisible()
  for (const width of widths) {
    await page.setViewportSize({ width, height: 720 })
    for (const control of [compound, button(page, '删除当前场景'), zoom, button(page, '放大时间线')]) {
      await expect(control).toBeInViewport({ ratio: 0.99 })
    }
    expect(await page.locator('.timeline-tools').evaluate((el) => el.scrollHeight - el.clientHeight), String(width)).toBe(0)
    await assertCleanLayout(page, info, 'multi-scene-' + width)
    if (width === 360 || width === 390) {
      await page.mouse.move(0, 0)
      await page.screenshot({ path: info.outputPath('multi-' + width + 'x720.png'), animations: 'disabled' })
    }
  }
})

test('short tablets can read, preview and decide AI proposals', async ({ openEditor }, info) => {
  const { page } = await openEditor(info.outputPath('tablet-review'), ['--force-device-scale-factor=1'])
  await page.setViewportSize({ width: 720, height: 768 })
  await button(page, '添加文字').click()
  await button(page, 'AI 副驾驶').click()
  const input = page.getByLabel('剪辑指令')
  const review = page.locator('.inspector .review')
  const clip = page.locator('.clip')
  const originalWidth = (await clip.boundingBox())!.width
  for (const [width, decision] of [[720, '拒绝'], [820, '接受']] as const) {
    await page.setViewportSize({ width, height: 768 })
    await input.fill('把当前片段后面2秒删掉')
    const send = button(page, '发送')
    await send.scrollIntoViewIfNeeded()
    const before = await send.boundingBox()
    await send.focus()
    expect(await send.boundingBox()).toEqual(before)
    await input.focus()
    await send.click()
    await expect(input).toHaveValue('')
    await expect(review.locator('h3')).toHaveText('裁掉末尾2秒')
    await expect(button(page, '拒绝')).toBeInViewport({ ratio: 0.99 })
    await expect(button(page, '接受')).toBeInViewport({ ratio: 0.99 })
    for (const target of [review.locator('h3'), review.locator('.review-line'), button(page, '预览提案')]) {
      await target.scrollIntoViewIfNeeded()
      await expect(target).toBeInViewport({ ratio: 0.99 })
    }
    await button(page, '预览提案').click()
    await expect(page.locator('.preview h2')).toHaveText('提案预览')
    await button(page, decision).click()
    if (decision === '接受') await button(page, '确认修改').click()
    await expect(review).toHaveCount(0)
    const widthAfterDecision = (await clip.boundingBox())!.width
    if (decision === '拒绝') expect(widthAfterDecision).toBe(originalWidth)
    else expect(widthAfterDecision).toBeLessThan(originalWidth)
  }
  await button(page, '属性').click()
  await button(page, 'AI 副驾驶').click()
  await expect(input).toHaveValue('')
})

test('phone AI drafts follow the project and a region opens AI before capture finishes', async ({ openEditor }, info) => {
  const { app, page } = await openEditor(info.outputPath('phone-assistant'), ['--force-device-scale-factor=1'])
  await page.setViewportSize({ width: 390, height: 844 })
  const name = page.getByLabel('项目名', { exact: true })
  const firstName = await name.inputValue()
  const ai = button(page, 'AI 副驾驶')
  const input = page.getByLabel('剪辑指令')
  const firstDraft = '检查片头\n保留原声'
  await button(page, '添加文字').click()
  await ai.click()
  await input.fill(firstDraft)
  for (const tab of ['属性', '素材库']) {
    await button(page, tab).click()
    await expect(input).toBeHidden()
    await ai.click()
    await expect(input).toHaveValue(firstDraft)
  }
  await button(page, '项目草稿箱').click()
  await page.getByLabel('新工程名').fill('第二个工程')
  await button(page, '新建').click()
  await expect(name).toHaveValue('第二个工程')
  await ai.click()
  await expect(input).toHaveValue('')
  await input.fill('第二个工程的指令')
  const switchProject = async (target: string) => {
    await button(page, '项目草稿箱').click()
    await page.getByRole('dialog').getByRole('button', { name: '打开', exact: true }).click()
    await expect(name).toHaveValue(target)
  }
  await switchProject(firstName)
  await expect(button(page, '素材库')).toHaveAttribute('aria-pressed', 'true')
  await button(page, '圈选给 AI').click()
  const frame = (await page.locator('.screen').boundingBox())!
  const releaseCapture = await app.evaluateHandle(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents
    const capture = contents.capturePage
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    contents.capturePage = async (...args) => {
      const image = await capture.apply(contents, args)
      await gate
      return image
    }
    return () => {
      contents.capturePage = capture
      release()
    }
  })
  try {
    await page.mouse.move(frame.x + frame.width * 0.3, frame.y + frame.height * 0.3)
    await page.mouse.down()
    await page.mouse.move(frame.x + frame.width * 0.7, frame.y + frame.height * 0.7, { steps: 5 })
    await page.mouse.up()
    await expect(ai).toHaveAttribute('aria-pressed', 'true')
    await expect(input).toBeInViewport()
    await expect(input).toHaveValue(firstDraft)
    await expect(page.getByAltText('圈选截图')).toHaveCount(0)
  } finally {
    await releaseCapture.evaluate((release) => release())
  }
  await expect(page.getByAltText('圈选截图')).toBeInViewport()
  await switchProject('第二个工程')
  await ai.click()
  await expect(input).toHaveValue('第二个工程的指令')
  await expect(page.getByAltText('圈选截图')).toHaveCount(0)
})

test('a portrait Windows work area uses the stacked layout at native scale', async ({ openEditor }, info) => {
  const { app, page } = await openEditor(info.outputPath('portrait'), ['--force-device-scale-factor=1'])
  for (const width of [820, 390]) {
    const contentSize = await app.evaluate(({ BrowserWindow, screen }, width) => {
      const win = BrowserWindow.getAllWindows()[0]
      if (process.env.LUMIA_HEADLESS === '1') win.setIgnoreMouseEvents(true)
      const display = screen.getPrimaryDisplay()
      const workArea = { ...display.workArea, width, height: 960 }
      const desktop = { ...display, workArea }
      screen.getDisplayMatching = () => desktop
      screen.emit('display-metrics-changed', {}, desktop, ['workArea'])
      win.setBounds({ ...workArea, width: width - 2, height: workArea.height - 2 })
      return win.getContentSize()
    }, width)
    await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual(contentSize)
    await expect(button(page, '更多工具')).toBeVisible()
    await assertCleanLayout(page, info, 'portrait-' + width)
  }
})

test('native maximize and restore preserve the editor layout and window bounds', async ({ openEditor }, info) => {
  const { app, page } = await openEditor(info.outputPath('maximize'))
  const size = () => page.evaluate(() => [innerWidth, innerHeight])
  // An off-screen window at the Windows coordinate limit can lose its frame
  // insets on restore. Test real work-area bounds without intercepting input.
  const original = await app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (process.env.LUMIA_HEADLESS === '1') win.setIgnoreMouseEvents(true)
    const { x, y } = screen.getPrimaryDisplay().workArea
    win.setBounds({ x: x + 8, y: y + 8, width: 1200, height: 800 })
    return win.getContentSize()
  })
  await expect.poll(size).toEqual(original)
  const maximized = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized())
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].maximize())
  await expect.poll(maximized).toBe(true)
  const contentSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize())
  await expect.poll(size).toEqual(contentSize)
  await assertCleanLayout(page, info, 'native-maximized')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].unmaximize())
  await expect.poll(maximized).toBe(false)
  await expect.poll(size).toEqual(original)
  await assertCleanLayout(page, info, 'native-restored')
  const min = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    const [width, height] = win.getMinimumSize()
    win.setSize(width, height)
    return { size: win.getContentSize(), zoom: win.webContents.getZoomFactor() }
  })
  await expect.poll(async () => {
    const [width, height] = await size()
    return width >= 1090 && height >= 720 &&
      Math.abs(width * min.zoom - min.size[0]) <= 2 && Math.abs(height * min.zoom - min.size[1]) <= 2
  }).toBe(true)
  await assertCleanLayout(page, info, 'native-minimum')
})

test('layout remains clean across 1280x720 to 2560x1440, extreme sidebar drags, and minimum window', async ({ openEditor }, info) => {
  const dir = info.outputPath('ui-responsive')
  const files = await fixtures(dir, 2, 720)
  const { app, page } = await openEditor(dir)
  await loadAssets(app, page, files)
  await button(page, '添加 测试 片段.mp4').click()

  // Test every target desktop resolution
  for (const res of RESOLUTIONS) {
    await app.evaluate(
      ({ BrowserWindow }, { width, height }) => {
        const win = BrowserWindow.getAllWindows()[0]
        win.setContentSize(width, height)
      },
      res,
    )
    await page.setViewportSize(res)
    await page.waitForTimeout(80)
    await assertCleanLayout(page, info, `res-${res.width}x${res.height}`)
  }

  // Test minimum window size (1090x720)
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setContentSize(1090, 720)
  })
  await page.setViewportSize({ width: 1090, height: 720 })
  await page.waitForTimeout(80)
  await assertCleanLayout(page, info, 'min-window-1090x720')

  // Test extreme sidebar drags on both left & right simultaneously at 1280x720
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setContentSize(1280, 720)
  })
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.waitForTimeout(80)

  const leftSplit = page.getByLabel('调整左侧资源栏宽度')
  const lb = (await leftSplit.boundingBox())!
  await page.mouse.move(lb.x + lb.width / 2, lb.y + lb.height / 2)
  await page.mouse.down()
  await page.mouse.move(lb.x + 360, lb.y + lb.height / 2, { steps: 6 })
  await page.mouse.up()

  const rightSplit = page.getByLabel('调整右侧属性与 AI 栏宽度')
  const rb = (await rightSplit.boundingBox())!
  await page.mouse.move(rb.x + rb.width / 2, rb.y + rb.height / 2)
  await page.mouse.down()
  await page.mouse.move(rb.x - 360, rb.y + rb.height / 2, { steps: 6 })
  await page.mouse.up()

  // Preview must NEVER overflow or collapse below usable size
  const previewBox = (await page.locator('.preview').boundingBox())!
  expect(previewBox.width).toBeGreaterThanOrEqual(300)
  await assertCleanLayout(page, info, 'extreme-dual-sidebar-drag-1280x720')

  // Double-click splitters to restore defaults
  await leftSplit.dblclick()
  await rightSplit.dblclick()
  await assertCleanLayout(page, info, 'restored-splitters')
})

for (const scale of DPI_SCALES) {
  test(`Windows ${Math.round(scale * 100)}% DPI fits the editor into each desktop work area`, async ({ openEditor }, info) => {
    const dir = info.outputPath(`dpi-${Math.round(scale * 100)}`)
    const { app, page } = await openEditor(dir, [`--force-device-scale-factor=${scale}`])
    await app.evaluate(({ BrowserWindow, screen }) => {
      const win = BrowserWindow.getAllWindows()[0]
      if (process.env.LUMIA_HEADLESS === '1') win.setIgnoreMouseEvents(true)
      const { x, y } = screen.getPrimaryDisplay().workArea
      win.setBounds({ x: x + 8, y: y + 8, width: 1200, height: 800 })
    })
    for (const res of RESOLUTIONS) {
      // Simulate the monitor work area only. Chromium, the title bar, window
      // bounds and the application's resize/zoom handlers stay active.
      const area = { width: Math.floor(res.width / scale), height: Math.floor(res.height / scale) - 48 }
      const { fitted, bounds, width, height, zoom } = await app.evaluate(({ BrowserWindow, screen }, area) => {
        const win = BrowserWindow.getAllWindows()[0]
        const display = screen.getPrimaryDisplay()
        const workArea = { ...display.workArea, ...area }
        const desktop = { ...display, workArea }
        screen.getDisplayMatching = () => desktop
        screen.emit('display-metrics-changed', {}, desktop, ['workArea'])
        const fitted = win.getBounds()
        win.setBounds({ ...workArea, width: area.width - 2, height: area.height - 2 })
        const [width, height] = win.getContentSize()
        return { fitted, bounds: win.getBounds(), width, height, zoom: win.webContents.getZoomFactor() }
      }, area)
      const label = `dpi-${Math.round(scale * 100)}pct-${res.width}x${res.height}`
      for (const frame of [fitted, bounds]) {
        expect(frame.width, label).toBeLessThanOrEqual(area.width)
        expect(frame.height, label).toBeLessThanOrEqual(area.height)
      }
      expect(zoom, label).toBeCloseTo(Math.min(1, width / 1090, height / 720), 2)
      await expect.poll(() => page.evaluate(({ width, height, zoom, scale }) =>
        Math.abs(innerWidth * zoom - width) <= 2 &&
        Math.abs(innerHeight * zoom - height) <= 2 &&
        Math.abs(devicePixelRatio - scale * zoom) < 0.01, { width, height, zoom, scale }),
      { message: label }).toBe(true)
      const audit = await assertCleanLayout(page, info, label)
      expect(audit.viewport.width, label).toBeGreaterThanOrEqual(1090)
      expect(audit.viewport.height, label).toBeGreaterThanOrEqual(720)
      if (res.width === 1280) {
        await button(page, '项目设置').click()
        await assertCleanLayout(page, info, label + '-settings')
        await button(page, '关闭').click()
        await expect(page.locator('.modal')).toHaveCount(0)
      }
    }
  })
}

test('region capture uses the visible pixels after desktop scaling and a reload', async ({ openEditor }, info) => {
  const { app, page } = await openEditor(info.outputPath('scaled-capture'), ['--force-device-scale-factor=1.75'])
  await app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (process.env.LUMIA_HEADLESS === '1') win.setIgnoreMouseEvents(true)
    win.setMinimumSize(640, 320)
    const { x, y } = screen.getPrimaryDisplay().workArea
    win.setBounds({ x: x + 8, y: y + 8, width: 732, height: 364 })
  })
  await page.reload()
  await expect(page.locator('.preview')).toBeVisible()
  await expect.poll(() => page.evaluate(() => innerHeight)).toBeGreaterThanOrEqual(720)
  await page.addStyleTag({
    content: 'body::after { content: ""; position: fixed; inset: 240px auto auto 500px; width: 80px; height: 80px; background: lime; z-index: 9999 }',
  })
  const pixel = await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const image = new Image()
    image.src = await window.lumia.thumbnail({ x: 520, y: 260, width: 40, height: 40 })
    await image.decode()
    const ctx = document.createElement('canvas').getContext('2d')!
    ctx.drawImage(image, 0, 0, 1, 1)
    return Array.from(ctx.getImageData(0, 0, 1, 1).data)
  })
  expect(pixel[1]).toBeGreaterThan(245)
  expect(pixel[0] + pixel[2]).toBeLessThan(10)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1200, 800))
  await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBeCloseTo(1.75, 2)
})
