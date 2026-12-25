import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { button, launch, loadAssets, media, selectOutput, verifyExport } from './helpers'

// Reduce the decoded image to the same viewport before comparing the visible title.
function measure(path: string, seconds = 0) {
  const pixels = execFileSync(
    resolve('vendor/bin/ffmpeg.exe'),
    [
      '-v',
      'error',
      '-ss',
      String(seconds),
      '-i',
      path,
      '-frames:v',
      '1',
      '-vf',
      'scale=640:360',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { timeout: 15000, windowsHide: true },
  )
  let count = 0,
    x = 0,
    y = 0,
    r = 0,
    g = 0,
    b = 0
  for (let i = 0; i < 640 * 360; i++) {
    if (pixels[3 * i] < 90 || pixels[3 * i] < pixels[3 * i + 2] + 40) continue
    x += i % 640
    y += Math.floor(i / 640)
    count++
    r += pixels[3 * i]
    g += pixels[3 * i + 1]
    b += pixels[3 * i + 2]
  }
  return {
    count,
    x: x / count,
    y: y / count,
    red: r / count,
    green: g / count,
    blue: b / count,
    background: pixels[(40 * 640 + 40) * 3 + 2],
  }
}

test('HyperFrames over footage matches preview color, position, alpha and subsecond timing', async ({}, info) => {
  const dir = info.outputPath('composite')
  await mkdir(dir, { recursive: true })
  const movie = join(dir, 'plate.mp4')
  media([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=0x0a2570:s=1920x1080:r=60:d=4',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=stereo:d=4',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-c:a',
    'aac',
    movie,
  ])
  const { app, page } = await launch(join(dir, 'profile'))
  try {
    await loadAssets(app, page, [movie])
    await button(page, '添加 plate.mp4').click()
    await page.locator('.ruler-hit').click({ position: { x: 42, y: 10 } })
    await button(page, '特效与贴纸').click()
    await button(page, '滑入花字').click()
    await page.getByLabel('入场', { exact: true }).fill('1500')
    await page.getByLabel('水平', { exact: true }).fill('15')
    const player = page.locator('hyperframes-player')
    await expect(player).toHaveJSProperty('ready', true, { timeout: 18000 })
    await page.keyboard.press('Escape')
    await page.locator('.track-space.above').click({ position: { x: 175, y: 12 } })
    expect(
      await page.evaluate(() =>
        Array.from(document.fonts).some(
          (face) => face.family.includes('OPPO Sans') && face.status === 'loaded',
        ),
      ),
    ).toBe(true)
    const samples = []
    for (const time of [1, 2.5]) {
      await page.locator('.ruler-hit').click({ position: { x: 84 * time, y: 10 } })
      await expect
        .poll(() => player.evaluate((el) => (el as HTMLElement & { currentTime: number }).currentTime))
        .toBeCloseTo(time - 0.5, 2)
      const capture = info.outputPath('at-' + time + '.png')
      await expect
        .poll(async () => {
          await page.locator('.screen').screenshot({ path: capture })
          return measure(capture).count
        })
        .toBeGreaterThan(150)
      samples.push({ time, preview: measure(capture) })
    }
    const file = join(dir, 'composite.mp4')
    await selectOutput(app, file)
    await button(page, 'Export').click()
    await page.getByLabel('帧率').selectOption('30')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    expect(measure(file, 0.4).count).toBe(0)
    expect(measure(file, 3.5).count).toBe(0)
    for (const { time, preview } of samples) {
      const rendered = measure(file, time)
      console.log({ time, preview, rendered })
      expect(rendered.background).toBeGreaterThan(90)
      expect(Math.abs(rendered.background - preview.background)).toBeLessThan(8)
      expect(Math.abs(rendered.x - preview.x)).toBeLessThan(3)
      expect(Math.abs(rendered.y - preview.y)).toBeLessThan(3)
      for (const key of ['red', 'green', 'blue'] as const)
        expect(Math.abs(rendered[key] - preview[key])).toBeLessThan(19)
      expect(Math.abs(rendered.count / preview.count - 1)).toBeLessThan(0.18)
    }
    const streams = JSON.parse(
      media(['-show_entries', 'stream=codec_name,duration,nb_frames', '-of', 'json', file], 'ffprobe'),
    ).streams
    expect(streams[0].nb_frames).toBe('120')
    expect(Math.abs(Number(streams[0].duration) - Number(streams[1].duration))).toBeLessThanOrEqual(1 / 30)
  } finally {
    await app.close()
  }
})
