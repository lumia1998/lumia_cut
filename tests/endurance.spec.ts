import { expect, test } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { SECOND, timecode } from '../packages/core-schema/src/time'
import { button, fixtures, launch, loadAssets } from './helpers'
import { assertCleanLayout } from './ui-diagnostics'

test('repeated scrubbing, zoom, undo/redo and panel switching preserve layout without page errors', async ({}, info) => {
  const dir = info.outputPath('endurance')
  const files = await fixtures(dir, 3, 720)
  const { app, page } = await launch(dir)
  const pageErrors: string[] = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))

  try {
    await loadAssets(app, page, files)
    for (let i = 0; i < 4; i++) {
      await button(page, '添加 测试 片段.mp4').click()
    }
    await button(page, '添加 静音.wav').click()
    await button(page, '添加文字').click()

    // Rapid playhead scrubbing across ruler (long-timeline responsiveness check)
    const ruler = page.locator('.ruler-hit')
    const rBox = (await ruler.boundingBox())!
    const t0 = Date.now()
    await page.mouse.move(rBox.x + 20, rBox.y + 12)
    await page.mouse.down()
    for (let step = 0; step < 24; step++) {
      const targetX = rBox.x + 20 + ((step % 12) * Math.min(480, rBox.width - 40)) / 12
      await page.mouse.move(targetX, rBox.y + 12)
    }
    await page.mouse.up()
    expect(Date.now() - t0).toBeLessThan(12000)

    // Repeated Ctrl+wheel zoom in & out keeping layout stable
    const scrollBox = (await page.locator('.track-scroll').boundingBox())!
    await page.mouse.move(scrollBox.x + scrollBox.width / 2, scrollBox.y + scrollBox.height / 2)
    await page.keyboard.down('Control')
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -120)
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 120)
    await page.keyboard.up('Control')

    // Repeated edit + undo + redo cycles
    await page.locator('.clip.video').first().click()
    await page.keyboard.press('Control+d')
    await expect(page.locator('.clip.video')).toHaveCount(5)
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Control+z')
      await page.keyboard.press('Control+y')
    }
    await page.keyboard.press('Control+z')
    await expect(page.locator('.clip.video')).toHaveCount(4)

    // Repeated panel & view cycling
    for (let round = 0; round < 3; round++) {
      for (const tab of ['音效与 BGM', '特效与贴纸', '画面特效与运镜', '转场', '滤镜', '素材与抓片']) {
        await button(page, tab).click()
      }
    }

    // Save & verify clean layout and zero runtime errors
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存', { timeout: 10000 })
    await assertCleanLayout(page, info, 'post-endurance-state')
    expect(pageErrors).toEqual([])
  } finally {
    await app.close()
  }
})

test('one hour timeline keeps decoders and heap bounded across cuts, seeks and reopen', async ({}, info) => {
  const seconds = Number(process.env.LUMIA_ENDURANCE_SECONDS || 24)
  expect(Number.isFinite(seconds) && seconds >= 1).toBeTruthy()
  test.setTimeout(90000 + seconds * 1000)
  const dir = info.outputPath('long-project')
  const [video] = await fixtures(dir, 3, 720)
  const { app, page } = await launch(dir)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(String(error)))
  const samples: { elapsed: number; heapMiB: number; workingMiB: number; nodes: number; clips: number; scrubMs: number }[] = []
  const report = info.outputPath('resource-samples.json')
  try {
    await loadAssets(app, page, [video])
    await button(page, '添加 测试 片段.mp4').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const { project } = await page.evaluate(() => window.lumia.open())
    const clip = project.tracks.main.clips[0]
    expect(clip.end).toBe(3 * SECOND)
    project.tracks.main.clips = Array.from({ length: 1200 }, (_, i) => ({
      ...clip, id: 'part-' + i, start: i * clip.end, end: (i + 1) * clip.end,
    }))
    project.revision++
    await page.evaluate((p) => window.lumia.save(p, true), project)
    await page.reload()
    await expect(page.locator('.counter')).toContainText('01:00:00:00')
    const scroll = page.locator('.track-scroll')
    const ruler = page.locator('.ruler-corner')
    const box = (await ruler.boundingBox())!
    const zoom = (await page.locator('[data-clip="part-0"]').boundingBox())!.width / 3
    const x = Math.round(box.x + box.width)
    const y = Math.round(box.y + box.height / 2)
    const counter = page.locator('.counter strong')
    const session = await app.context().newCDPSession(page)
    const start = Date.now()
    let round = 0
    do {
      const part = (round * 283) % 1180
      const oldVideo = await page.locator('.screen video').elementHandle()
      await scroll.evaluate((el, left) => { el.scrollLeft = left }, 3 * zoom * part)
      await expect(page.locator('[data-clip="part-' + part + '"]')).toHaveCount(1)
      const before = Date.now()
      await page.mouse.move(x + 20, y)
      await page.mouse.down()
      await page.mouse.move(x + 7 * zoom, y, { steps: 14 })
      await page.mouse.move(x + 5 * zoom, y, { steps: 4 })
      await page.mouse.up()
      await expect(counter).toHaveText(timecode((part * 3 + 5) * SECOND, project.fps))
      const scrubMs = Date.now() - before
      await expect.poll(() => oldVideo!.evaluate((v) => !v.isConnected && !v.hasAttribute('src'))).toBe(true)
      await oldVideo!.dispose()
      await button(page, '播放').click()
      const playback = await counter.innerText()
      await expect(counter).not.toHaveText(playback)
      // Play through a cut and allow the incoming decoder to present a frame.
      await page.waitForFunction((value) => document.querySelector('.counter strong')!.textContent! >= value,
        timecode((part * 3 + 7) * SECOND, project.fps), { timeout: 10000 })
      await button(page, '暂停').click()
      await expect(page.locator('.screen video')).toHaveCount(1)
      await expect.poll(() => page.locator('.screen video').evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2)
      await session.send('HeapProfiler.collectGarbage')
      const { usedSize } = await session.send('Runtime.getHeapUsage')
      const workingKiB = await app.evaluate(({ app, BrowserWindow }) => {
        const pid = BrowserWindow.getAllWindows()[0].webContents.getOSProcessId()
        return app.getAppMetrics().find((proc) => proc.pid === pid)!.memory.workingSetSize
      })
      const counts = await page.evaluate(() => ({
        nodes: document.getElementsByTagName('*').length, clips: document.querySelectorAll('.clip.video').length,
      }))
      samples.push({ ...counts, elapsed: Date.now() - start, heapMiB: usedSize / 1048576, workingMiB: workingKiB / 1024, scrubMs })
      round++
    } while (round < 5 || Date.now() - start < seconds * 1000)
    const warm = samples[1]
    for (const sample of samples.slice(2)) {
      expect(sample.clips).toBeLessThan(30)
      expect(sample.nodes).toBeLessThan(warm.nodes + 150)
      expect(sample.heapMiB).toBeLessThan(warm.heapMiB + 32)
      expect(sample.workingMiB).toBeLessThan(warm.workingMiB + 384)
      expect(sample.scrubMs).toBeLessThan(6000)
    }
    await page.keyboard.press('m')
    await button(page, '保存书签').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    await page.reload()
    await expect(page.locator('.counter')).toContainText('01:00:00:00')
    const reopened = await page.evaluate(() => window.lumia.open())
    expect(reopened.warning).toBeFalsy()
    expect(reopened.project.tracks).toEqual(project.tracks)
    expect(reopened.project.bookmarks).toHaveLength(1)
    expect(errors).toEqual([])
  } finally {
    await writeFile(report, JSON.stringify({ samples, errors }, null, 2))
    await info.attach('resource-samples', { path: report, contentType: 'application/json' })
    await app.close()
  }
})
