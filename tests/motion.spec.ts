import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { button, launch, selectOutput, verifyExport } from './helpers'

function analyzeBlue(path: string, at: string) {
  const w = 320,
    h = 180
  const pixels = execFileSync(
    resolve('vendor/bin/ffmpeg.exe'),
    [
      '-v',
      'error',
      '-ss',
      at,
      '-i',
      path,
      '-frames:v',
      '1',
      '-vf',
      'scale=320:180',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { windowsHide: true, timeout: 12000 },
  )
  let left = w,
    top = h,
    right = 0,
    bottom = 0,
    peak = 0
  for (let i = 0; i < w * h; i++) {
    const b = pixels[i * 3 + 2]
    if (b - pixels[i * 3] < 45) continue
    left = Math.min(left, i % w)
    right = Math.max(right, i % w)
    top = Math.min(top, Math.floor(i / w))
    bottom = Math.max(bottom, Math.floor(i / w))
    peak = Math.max(peak, b)
  }
  return { x: (left + right) / 2, y: (top + bottom) / 2, width: right - left, height: bottom - top, peak }
}
test('keyframe editor matches encoded position, alpha, scale and rotation', async ({}, info) => {
  const dir = info.outputPath('keys')
  const { app, page } = await launch(dir)
  try {
    await button(page, '添加图形').click()
    await page.getByLabel('水平', { exact: true }).fill('-20')
    await button(page, '添加关键帧').click()
    await page.getByLabel('出帧曲线').selectOption('linear')
    await page.locator('.ruler-hit').click({ position: { x: 84, y: 12 } })
    await button(page, '添加关键帧').click()
    await page.getByLabel('水平', { exact: true }).fill('20')
    await page.getByLabel('垂直', { exact: true }).fill('10')
    await page.getByLabel('缩放', { exact: true }).fill('50')
    await page.getByLabel('旋转', { exact: true }).fill('90')
    await page.getByLabel('不透明度', { exact: true }).fill('50')
    await expect(page.locator('.key-marker')).toHaveCount(2)
    await button(page, '上一关键帧').click()
    await expect(page.getByLabel('水平', { exact: true })).toHaveValue('-20')
    await button(page, '下一关键帧').click()
    await button(page, '移除关键帧').click()
    await expect(page.locator('.key-marker')).toHaveCount(1)
    await button(page, '撤销 Ctrl+Z').click()
    await page.locator('.ruler-hit').click({ position: { x: 42, y: 12 } })
    await expect(page.getByLabel('水平', { exact: true })).toHaveValue('0')
    await expect(page.getByLabel('缩放', { exact: true })).toHaveValue('75')
    await expect(page.getByLabel('旋转', { exact: true })).toHaveValue('45')
    await expect(page.getByLabel('不透明度', { exact: true })).toHaveValue('75')
    await page.locator('.ruler-hit').click({ position: { x: 340, y: 12 } })
    await expect(page.getByLabel('水平', { exact: true })).toBeDisabled()
    await page.locator('.ruler-hit').click({ position: { x: 42, y: 12 } })
    await expect(page.getByLabel('水平', { exact: true })).toBeEnabled()
    await page.screenshot({ path: info.outputPath('keyframes.png') })
    const file = join(dir, 'keys.mp4')
    await selectOutput(app, file)
    await button(page, 'Export').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('24')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    const [start, mid, end] = ['0', '0.5', '1'].map((t) => analyzeBlue(file, t))
    console.log({ start, mid, end })
    for (const [value, expected] of [
      [start.x, 96],
      [start.y, 90],
      [mid.x, 160],
      [mid.y, 99],
      [end.x, 224],
      [end.y, 108],
      [start.width, 100],
      [end.width, 28],
      [end.height, 50],
    ])
      expect(Math.abs(value - expected)).toBeLessThan(3)
    expect(end.peak / start.peak).toBeGreaterThan(0.41)
    expect(end.peak / start.peak).toBeLessThan(0.62)
  } finally {
    await app.close()
  }
})
