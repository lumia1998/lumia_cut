import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import type { ClipMask } from '../packages/core-schema/src'
import { SECOND } from '../packages/core-schema/src/time'
import { button, launch, loadAssets, media, selectOutput, verifyExport } from './helpers'

const size = 256
const pixels = size * size
const span = SECOND / 4

function pen(x: number, y: number, radius = 18) {
  const points = Array.from({ length: 64 }, (_, i): [number, number] => {
    const angle = i * 2 * Math.PI / 64
    return [(x + radius * Math.cos(angle)) / size, (y + radius * Math.sin(angle)) / size]
  })
  return { shape: 'pen' as const, points, radius: .85, feather: 0 }
}

function masks(): ClipMask[] {
  const top = [128, 208].map((x) => ({ ...pen(x, 48), combine: 'add' as const }))
  const key = { centerX: .5, centerY: .5, angle: 0, radius: .85, feather: 0, aspect: 1 }
  const keys = [
    { ...key, at: 0, points: pen(208, 208).points },
    { ...key, at: span / 2, points: pen(128, 208).points },
  ]
  return [
    { ...pen(48, 48), layers: [...top, { ...pen(48, 208), combine: 'add' }, { ...pen(208, 208), keys, combine: 'add' }] },
    { ...pen(48, 48), layers: top },
    { ...pen(48, 48), layers: [
      ...top,
      { ...pen(48, 48, 9), combine: 'subtract' },
      { ...pen(208, 48, 22), invert: true, combine: 'intersect' },
    ] },
  ]
}

const samples = [[0, 'five'], [4, 'moved'], [9, 'three'], [15, 'cut']] as const

// Compare the full matte with analytic disks, independently of GPU path packing.
function mismatches(image: ArrayLike<number>, view: typeof samples[number][1]) {
  if (image.length !== pixels) return pixels
  let errors = 0
  for (let i = 0; i < pixels; i++) {
    const x = i % size + .5
    const y = Math.floor(i / size) + .5
    const disk = (cx: number, cy: number, r = 18) => (x - cx) ** 2 + (y - cy) ** 2 < r * r
    let visible = disk(48, 48) || disk(128, 48) || disk(208, 48)
    if (view === 'five' || view === 'moved') visible ||= disk(48, 208) || disk(view === 'five' ? 208 : 128, 208)
    if (view === 'cut') visible &&= !disk(48, 48, 9) && !disk(208, 48, 22)
    if ((image[i] > 127) !== visible) errors++
  }
  return errors
}

test('three and five 64-point pen masks preserve their shapes, animation and boolean operations in preview and export', async ({}, info) => {
  const dir = info.outputPath('mask-layers')
  const { app, page } = await launch(dir)
  try {
    const source = join(dir, 'white.png')
    media(['-f', 'lavfi', '-i', 'color=white:s=256x256', '-frames:v', '1', source])
    await loadAssets(app, page, [source])
    await button(page, '添加 white.png').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const { project } = await page.evaluate(() => window.lumia.open())
    const image = project.tracks.main.clips[0]
    if (image.kind !== 'image') throw Error('图片片段缺失')
    project.canvas = { width: 1080, height: 1080 }
    project.fps = { num: 24, den: 1 }
    project.tracks.main.clips = masks().map((mask, i) => ({
      ...image, id: 'mask-' + i, start: span * i, end: span * (i + 1), in: 0, out: span, mask,
    }))
    project.revision++
    await page.evaluate((p) => window.lumia.save(p, true), project)
    await page.reload()
    await expect(page.locator('.clip.image')).toHaveCount(3)
    const preview = () => page.locator('canvas.gpu-picture').evaluate((canvas: HTMLCanvasElement) => {
      const gl = canvas.getContext('webgl2')!
      const { width, height } = canvas
      const rgba = new Uint8Array(width * height * 4)
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
      if (gl.getError() !== gl.NO_ERROR) throw Error('读取蒙版预览失败')
      // The screen framebuffer starts at the lower left.
      return Array.from({ length: width * height }, (_, i) => {
        const row = height - Math.floor(i / width) - 1
        return rgba[(row * width + i % width) * 4 + 3]
      })
    })
    await page.keyboard.press('Home')
    let position = 0
    for (const [index, view] of samples) {
      for (; position < index; position++) await page.keyboard.press('ArrowRight')
      await expect.poll(async () => mismatches(await preview(), view), { message: 'preview frame ' + index }).toBeLessThan(8)
    }

    const file = join(dir, 'masks.mp4')
    await selectOutput(app, file)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('24')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    const frames = execFileSync(resolve('vendor/bin/ffmpeg.exe'), [
      '-v', 'error', '-i', file, '-vf', 'scale=256:256', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1',
    ], { windowsHide: true, maxBuffer: 2 * 1024 * 1024 })
    expect(frames.length).toBe(18 * pixels)
    // White over black exposes coverage in the encoded luma. Allow edge resampling.
    for (const [index, view] of samples) {
      const frame = frames.subarray(index * pixels, (index + 1) * pixels)
      expect(mismatches(frame, view), 'frame ' + index).toBeLessThan(128)
    }
  } finally {
    await app.close()
  }
})
