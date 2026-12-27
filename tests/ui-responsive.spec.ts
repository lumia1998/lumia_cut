import { expect } from '@playwright/test'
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
