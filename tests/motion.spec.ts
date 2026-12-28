import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { button, fixtures, launch, loadAssets, media, selectOutput, verifyExport } from './helpers'

test('2x enhancement preserves portrait, rotated, wide, square and anamorphic display sizes and sound', async ({}, info) => {
  const dir = info.outputPath('upscale')
  const { app, page } = await launch(dir)
  try {
    const samples = [
      { name: 'portrait.mov', size: '1080x1920', width: 2160, height: 3840, pcm: true },
      { name: 'rotated.mp4', size: '1280x720', width: 1440, height: 2560, rotate: true },
      { name: 'wide.mp4', size: '2560x1080', width: 3840, height: 1620 },
      { name: 'square.mp4', size: '1440x1440', width: 2160, height: 2160 },
      { name: 'anamorphic.mp4', size: '1440x1080', width: 3840, height: 2160, sar: '4/3' },
    ]
    const files = samples.map((sample) => {
      const input = join(dir, sample.name)
      const raw = sample.rotate ? join(dir, 'landscape.mp4') : input
      media([
        '-y', '-f', 'lavfi', '-i', 'color=red:r=24:d=0.125:s=' + sample.size + ',setsar=' + (sample.sar ?? '1'),
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.125', '-c:a', sample.pcm ? 'pcm_s16le' : 'aac',
        '-c:v', 'libx264', '-preset', 'ultrafast', raw,
      ])
      if (sample.rotate) media(['-y', '-display_rotation', '90', '-i', raw, '-c', 'copy', input])
      return input
    })
    await loadAssets(app, page, files)
    for (const [index, sample] of samples.entries()) {
      await button(page, '添加 ' + sample.name).click()
      const panel = page.locator('summary').filter({ hasText: 'AI 智能视觉' })
      if (!await button(page, '2x 画质超清').isVisible()) await panel.click()
      await button(page, '2x 画质超清').click()
      await expect(page.locator('.asset.video')).toHaveCount(samples.length + index + 1, { timeout: 25000 })
      await page.keyboard.press('Control+s')
      await expect(page.locator('.save')).toContainText('已保存')
      const { project } = await page.evaluate(() => window.lumia.open())
      const asset = project.assets.find((item) => item.name === '[2x超清] ' + sample.name)!
      const { width, height } = sample
      expect(asset).toMatchObject({ width, height, hasAudio: true })
      const { streams } = JSON.parse(media(['-show_streams', '-of', 'json', asset.sourcePath], 'ffprobe'))
      expect(streams[0]).toMatchObject({ width, height, sample_aspect_ratio: '1:1', nb_frames: '3' })
      expect(streams[1].codec_name).toBe('aac')
      media(['-xerror', '-i', asset.proxyPath!, '-f', 'null', '-'])
    }
  } finally {
    await app.close()
  }
})

test('reframe and tracking keep a single selected final frame at 60 fps', async ({}, info) => {
  const dir = info.outputPath('last-frame')
  const [file] = await fixtures(dir, 1, 360)
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [file])
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const times = await page.evaluate(async () => {
      const { id, durationTicks: end } = (await window.lumia.open()).project.assets[0]
      const crop = await window.lumia.autoReframe(id, end - 2000, end, { width: 720, height: 1280 })
      const track = await window.lumia.trackObject(id, end - 2000, end, { x: 0.2, y: 0.3, w: 0.1, h: 0.2 })
      return [crop, track].map(({ keyframes }) => keyframes.map((k) => k.at))
    })
    expect(times).toEqual([[0], [0]])
  } finally {
    await app.close()
  }
})

test('portrait to landscape reframe holds the subject through a hard cut in the encoded frames', async ({}, info) => {
  const dir = info.outputPath('reframe')
  const { app, page } = await launch(dir)
  try {
    const input = join(dir, 'portrait.mp4')
    const output = join(dir, 'wide.mp4')
    media([
      '-y', '-f', 'lavfi', '-i', 'color=0x202020:s=360x640:r=30:d=1,drawbox=x=120:y=120:w=120:h=80:c=0xE1AF91:t=fill',
      '-f', 'lavfi', '-i', 'color=0x686868:s=360x640:r=30:d=1,drawbox=x=120:y=440:w=120:h=80:c=0xE1AF91:t=fill',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-c:v', 'libx264', input,
    ])
    await loadAssets(app, page, [input])
    await button(page, '添加 portrait.mp4').click()
    await page.locator('.clip.video').first().click()
    await page.locator('summary').filter({ hasText: 'AI 智能视觉' }).click()
    await button(page, '智能转比例 (Auto Reframe)').click()
    await expect(page.locator('.toast').last()).toContainText('智能转比例完成', { timeout: 35000 })
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const project = await page.evaluate(async () => (await window.lumia.open()).project)
    const keys = project.tracks.main.clips[0].keyframes!
    expect(keys.some((key) => key.easing === 'hold')).toBe(true)
    expect(keys[0].pose.y).toBeGreaterThan(0.5)
    expect(keys.at(-1)!.pose.y).toBeLessThan(-0.5)
    await selectOutput(app, output)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('30')
    await page.getByLabel('AAC 音频').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    const pixels = execFileSync(resolve('vendor/bin/ffmpeg.exe'), [
      '-v', 'error', '-i', output, '-vf', 'scale=160:90', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ], { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 15000 })
    const stride = 160 * 90 * 3
    expect(pixels.length).toBe(60 * stride)
    for (let frame = 0; frame < 60; frame++) {
      const image = pixels.subarray(frame * stride, (frame + 1) * stride)
      const samples = Array.from({ length: 90 }, (_, y) => image[(y * 160 + 80) * 3])
      const center = (samples.findIndex((r) => r > 180) + samples.findLastIndex((r) => r > 180)) / 2
      expect(Math.abs(center - 44.5), 'subject at frame ' + frame).toBeLessThan(5)
      expect(Math.min(image[0], image[stride - 3]), 'edge at frame ' + frame).toBeGreaterThan(15)
    }
  } finally {
    await app.close()
  }
})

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
test('each curve drag has one undo step and panning does not move the selected layer', async ({}, info) => {
  const dir = info.outputPath('gestures')
  const { app, page } = await launch(dir, ['--force-device-scale-factor=1'])
  try {
    const source = join(dir, 'test.png')
    media(['-f', 'lavfi', '-i', 'color=blue:s=480x480', '-frames:v', '1', source])
    await loadAssets(app, page, [source])
    await button(page, '添加 test.png').click()
    await page.locator('summary').filter({ hasText: '滤镜与调色' }).click()
    await page.locator('summary').filter({ hasText: 'HSL 7色' }).click()
    const point = page.locator('.curve-graph:visible circle').nth(2)
    async function drag(delta: number) {
      await point.scrollIntoViewIfNeeded()
      const box = (await point.boundingBox())!
      const x = box.x + box.width / 2
      const y = box.y + box.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x, y + delta, { steps: 8 })
      await page.mouse.up()
    }
    const original = (await point.getAttribute('cy'))!
    await drag(-18)
    const first = (await point.getAttribute('cy'))!
    expect(Number(first)).toBeLessThan(Number(original))
    await drag(26)
    expect(Number(await point.getAttribute('cy'))).toBeGreaterThan(Number(original))
    await page.keyboard.press('Control+z')
    await expect(point).toHaveAttribute('cy', first)
    await page.keyboard.press('Control+z')
    await expect(point).toHaveAttribute('cy', original)
    await page.getByLabel('预览缩放').selectOption('1.5')
    const layer = page.locator('.layer-target')
    const screen = page.locator('.screen')
    const start = (await layer.boundingBox())!
    const x = start.x + start.width / 2
    const y = start.y + start.height / 2
    const left = (await screen.boundingBox())!.x
    await page.mouse.move(x, y)
    await page.keyboard.down('Alt')
    await page.mouse.down()
    await page.mouse.move(x + 36, y, { steps: 4 })
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await expect.poll(async () => (await screen.boundingBox())!.x - left).toBeCloseTo(36, 0)
    expect((await layer.boundingBox())!.x - start.x).toBeCloseTo(36, 0)
    await page.mouse.down()
    await page.mouse.move(x + 80, y)
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await page.mouse.up()
    expect((await layer.boundingBox())!.x - start.x).toBeCloseTo(36, 0)
  } finally {
    await app.close()
  }
})

test('unlocked horizontal scale rotates with the picture and survives undo, save and export', async ({}, info) => {
  const dir = info.outputPath('axes')
  const { app, page } = await launch(dir, ['--force-device-scale-factor=1'])
  try {
    const source = join(dir, 'axes.png')
    media(['-f', 'lavfi', '-i', 'color=blue:s=480x480', '-frames:v', '1', source])
    await loadAssets(app, page, [source])
    await button(page, '添加 axes.png').click()
    await button(page, '解锁宽高比').click()
    await page.getByLabel('横向缩放', { exact: true }).fill('50')
    await expect(page.getByLabel('纵向缩放', { exact: true })).toHaveValue('100')
    await page.getByLabel('旋转', { exact: true }).fill('90')
    await button(page, '锁定宽高比').click()
    await button(page, '添加关键帧').click()
    await button(page, '还原变换').click()
    await expect(page.getByLabel('旋转', { exact: true })).toHaveValue('0')
    await page.keyboard.press('Control+z')
    await expect(page.getByLabel('旋转', { exact: true })).toHaveValue('90')
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    await page.reload()
    await expect(page.locator('.layer-target')).toHaveCount(1)
    const preview = info.outputPath('axes-preview.png')
    await page.locator('.screen').screenshot({ path: preview, style: '.layer-target { visibility: hidden }' })
    const file = join(dir, 'axes.mp4')
    await selectOutput(app, file)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    for (const sample of [preview, file]) {
      const region = analyzeBlue(sample, '0')
      expect(Math.abs(region.width - 180)).toBeLessThan(4)
      expect(Math.abs(region.height - 90)).toBeLessThan(4)
      expect(Math.abs(region.x - 160)).toBeLessThan(3)
      expect(Math.abs(region.y - 90)).toBeLessThan(3)
    }
  } finally {
    await app.close()
  }
})

test('glitch entrance keeps its horizontal motion and fade in the exported frames', async ({}, info) => {
  const dir = info.outputPath('glitch')
  const { app, page } = await launch(dir, ['--force-device-scale-factor=1'])
  try {
    const source = join(dir, 'square.png')
    media(['-f', 'lavfi', '-i', 'color=blue:s=480x480', '-frames:v', '1', source])
    await button(page, '项目设置').click()
    await page.getByLabel('帧率').selectOption('24')
    await button(page, '保存设置').click()
    await loadAssets(app, page, [source])
    await button(page, '添加 square.png').click()
    await page.locator('.properties summary').filter({ hasText: /^转场$/ }).click()
    await page.getByLabel('入场转场').selectOption('glitch')
    await button(page, '下一帧').click()
    await button(page, '下一帧').click()
    const preview = info.outputPath('glitch-preview.png')
    await page.locator('.screen').screenshot({ path: preview, style: '.layer-target { visibility: hidden }' })
    const file = join(dir, 'glitch.mp4')
    await selectOutput(app, file)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('24')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    const screen = analyzeBlue(preview, '0')
    const encoded = analyzeBlue(file, '0.08333')
    const steady = analyzeBlue(file, '0.5')
    expect(screen.x - steady.x).toBeGreaterThan(4)
    expect(Math.abs(encoded.x - screen.x)).toBeLessThan(2)
    expect(Math.abs(encoded.peak - screen.peak)).toBeLessThan(20)
  } finally {
    await app.close()
  }
})

test('canvas fill follows the current video frame and covers the screen independently of foreground transforms', async ({}, info) => {
  const dir = info.outputPath('fill')
  const { app, page } = await launch(dir, ['--force-device-scale-factor=1'])
  try {
    const source = join(dir, 'fill.mp4')
    media(['-f', 'lavfi', '-i', 'color=red:s=240x480:d=1:r=30', '-f', 'lavfi', '-i', 'color=blue:s=240x480:d=1:r=30',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source])
    await loadAssets(app, page, [source])
    await button(page, '添加 fill.mp4').click()
    await page.getByLabel('缩放', { exact: true }).fill('40')
    await page.getByLabel('水平', { exact: true }).fill('20')
    await page.getByLabel('旋转', { exact: true }).fill('45')
    for (const mode of ['blur', 'extend']) {
      await button(page, '项目设置').click()
      await page.getByLabel('画布背景填充').selectOption(mode)
      await button(page, '保存设置').click()
      await expect(page.locator('.screen video')).toHaveCount(1)
      const background = page.locator('.canvas-fill canvas')
      const currentColor = () => background.evaluate((canvas: HTMLCanvasElement) => {
        const [r, , b] = canvas.getContext('2d')!.getImageData(3, 3, 1, 1).data
        return b - r
      })
      await page.locator('.ruler-hit').click({ position: { x: 42, y: 12 } })
      await expect.poll(currentColor).toBeLessThan(-190)
      await page.locator('.ruler-hit').click({ position: { x: 126, y: 12 } })
      await expect.poll(currentColor).toBeGreaterThan(190)
      const preview = info.outputPath(mode + '.png')
      await page.locator('.screen').screenshot({ path: preview, style: '.layer-target { visibility: hidden }' })
      const file = join(dir, mode + '.mp4')
      await selectOutput(app, file)
      await button(page, '导出').click()
      await page.getByLabel('分辨率').selectOption('720')
      await page.getByLabel('硬件加速').uncheck()
      await button(page, '开始导出').click()
      await verifyExport(page)
      expect(analyzeBlue(file, '0.5').peak).toBe(0)
      for (const region of [analyzeBlue(preview, '0'), analyzeBlue(file, '1.5')]) {
        expect(region.width).toBeGreaterThan(315)
        expect(region.height).toBeGreaterThan(175)
      }
    }
  } finally {
    await app.close()
  }
})

test('asymmetric crop after mirroring matches exported pixels and rotated fit/fill updates the current key', async ({}, info) => {
  const dir = info.outputPath('frame')
  const { app, page } = await launch(dir, ['--force-device-scale-factor=1'])
  try {
    const source = join(dir, 'split.png')
    media(['-f', 'lavfi', '-i', 'color=red:s=480x480,drawbox=w=240:h=480:color=blue:t=fill', '-frames:v', '1', source])
    await loadAssets(app, page, [source])
    await button(page, '添加 split.png').click()
    await button(page, '镜像').click()
    await page.getByText('裁剪与混合模式', { exact: true }).click()
    await page.getByLabel('左裁', { exact: true }).fill('25')
    await button(page, '适配画布').click()
    const bounds = (await page.locator('.screen').boundingBox())!
    const target = (await page.locator('.layer-target').boundingBox())!
    expect(Math.abs(target.width / bounds.height - 0.75)).toBeLessThan(0.01)
    const preview = info.outputPath('crop.png')
    await page.locator('.screen').screenshot({ path: preview, style: '.layer-target { visibility: hidden }' })
    const file = join(dir, 'crop.mp4')
    await selectOutput(app, file)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    for (const sample of [file, preview]) {
      const region = analyzeBlue(sample, '0')
      expect(Math.abs(region.x - 182)).toBeLessThan(3)
      expect(Math.abs(region.width - 90)).toBeLessThan(4)
      expect(region.height).toBeGreaterThan(174)
    }
    const scale = page.getByLabel('缩放', { exact: true })
    await button(page, '添加关键帧').click()
    await page.locator('.ruler-hit').click({ position: { x: 84, y: 12 } })
    await page.getByLabel('旋转', { exact: true }).fill('90')
    await button(page, '适配画布').click()
    // A quarter turn puts the cropped 360 px side along the original 480 px height.
    await expect(scale).toHaveValue('133')
    await button(page, '填满画布').click()
    await expect(scale).toHaveValue('178')
    await button(page, '上一关键帧').click()
    await expect(scale).toHaveValue('100')
    await expect(page.getByLabel('旋转', { exact: true })).toHaveValue('0')
    await page.getByLabel('左裁', { exact: true }).fill('45')
    await page.getByLabel('右裁', { exact: true }).fill('45')
    await page.getByLabel('旋转', { exact: true }).fill('45')
    await button(page, '填满画布').click()
    await expect(scale).toHaveValue('400')
    await expect(page.locator('.toast')).toContainText('已达到缩放范围限制')
    const lane = page.locator('.lane').filter({ has: page.locator('.clip.image') })
    await lane.getByRole('button', { name: '锁定轨道' }).click()
    await expect(button(page, '适配画布')).toBeDisabled()
    await expect(button(page, '填满画布')).toBeDisabled()
    await expect(page.getByLabel('左裁', { exact: true })).toBeDisabled()
    await expect(scale).toBeDisabled()
    await lane.getByRole('button', { name: '解锁轨道' }).click()
    await button(page, '下一关键帧').click()
    await expect(scale).toHaveValue('178')
  } finally {
    await app.close()
  }
})

test('animated mask follows a crop, interpolates edits and exports continuously across a saved split', async ({}, info) => {
  const dir = info.outputPath('mask')
  const { app, page } = await launch(dir, ['--force-device-scale-factor=1'])
  try {
    const source = join(dir, 'mask.png')
    media(['-f', 'lavfi', '-i', 'color=blue:s=640x360', '-frames:v', '1', source])
    await loadAssets(app, page, [source])
    await button(page, '添加 mask.png').click()
    await page.getByText('裁剪与混合模式', { exact: true }).click()
    await page.getByLabel('左裁', { exact: true }).fill('20')
    await page.getByText('蒙版与绿幕抠像', { exact: true }).click()
    const shape = page.getByLabel('画中画蒙版')
    await shape.selectOption('rect')
    const horizontal = page.getByLabel('横向位置', { exact: true })
    const seek = (x: number) => page.locator('.ruler-hit').click({ position: { x, y: 12 } })
    await page.getByLabel('范围', { exact: true }).fill('25')
    await page.getByLabel('羽化', { exact: true }).fill('0')
    await horizontal.fill('25')
    await button(page, '+ 打点').click()
    await seek(84)
    await horizontal.fill('75')
    await button(page, '上一蒙版关键帧').click()
    await expect(horizontal).toHaveValue('25')
    await button(page, '下一蒙版关键帧').click()
    await expect(horizontal).toHaveValue('75')
    await seek(42)
    await expect(horizontal).toHaveValue('50')
    await button(page, '+ 打点').click()
    await expect(horizontal).toHaveValue('50')
    await horizontal.fill('60')
    await expect(page.getByText('蒙版关键帧 (3)')).toBeVisible()
    await button(page, '删点').click()
    await expect(horizontal).toHaveValue('50')
    const lane = page.locator('.lane').filter({ has: page.locator('.clip.image') })
    await lane.getByRole('button', { name: '锁定轨道' }).click()
    await expect(button(page, '+ 打点')).toBeDisabled()
    await expect(shape).toBeDisabled()
    await expect(horizontal).toBeDisabled()
    await lane.getByRole('button', { name: '解锁轨道' }).click()
    await button(page, '分割 B').click()
    await expect(page.locator('.clip.image')).toHaveCount(2)
    await button(page, '撤销 Ctrl+Z').click()
    await expect(page.locator('.clip.image')).toHaveCount(1)
    await button(page, '重做 Ctrl+Y').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    await page.reload()
    await expect(page.locator('.clip.image')).toHaveCount(2)
    await seek(63)
    const preview = info.outputPath('mask-preview.png')
    await page.locator('.screen').screenshot({ path: preview, style: '.layer-target { visibility: hidden }' })
    const file = join(dir, 'mask.mp4')
    await selectOutput(app, file)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('24')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    for (const [path, time, center] of [
      [file, '0', 96], [file, '0.25', 128], [file, '0.5', 160], [file, '0.75', 192],
      [file, '1', 224], [preview, '0', 192],
    ] as const) {
      const region = analyzeBlue(path, time)
      expect(Math.abs(region.x - center)).toBeLessThan(3)
      expect(Math.abs(region.width - 64)).toBeLessThan(4)
    }
  } finally {
    await app.close()
  }
})

test('mirrored crop uses screen coordinates for inverted local grading in preview and export', async ({}, info) => {
  const dir = info.outputPath('local-grade')
  const { app, page } = await launch(dir, ['--force-device-scale-factor=1'])
  try {
    const source = join(dir, 'grade.png')
    media(['-f', 'lavfi', '-i', 'color=blue:s=640x360', '-frames:v', '1', source])
    await loadAssets(app, page, [source])
    await button(page, '添加 grade.png').click()
    await button(page, '镜像').click()
    await page.getByText('裁剪与混合模式', { exact: true }).click()
    await page.getByLabel('左裁', { exact: true }).fill('20')
    await page.locator('details summary', { hasText: '滤镜与调色' }).click()
    await page.getByLabel('饱和度', { exact: true }).fill('0')
    await page.getByText('蒙版与绿幕抠像', { exact: true }).click()
    await page.getByLabel('画中画蒙版').selectOption('rect')
    await page.getByLabel('横向位置', { exact: true }).fill('25')
    await page.getByLabel('范围', { exact: true }).fill('25')
    await page.getByLabel('羽化', { exact: true }).fill('0')
    await page.getByLabel('反转蒙版区域').check()
    await page.getByLabel('仅在蒙版区域局部调色').check()
    const preview = info.outputPath('local-grade.png')
    await page.locator('.screen').screenshot({ path: preview, style: '.layer-target { visibility: hidden }' })
    const file = join(dir, 'grade.mp4')
    await selectOutput(app, file)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('24')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    for (const path of [preview, file]) {
      const region = analyzeBlue(path, '0')
      expect(Math.abs(region.x - 96)).toBeLessThan(3)
      expect(Math.abs(region.width - 64)).toBeLessThan(4)
    }
  } finally {
    await app.close()
  }
})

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
    await button(page, '上一关键帧').click()
    const easing = page.getByLabel('出帧曲线')
    await button(page, '透明 2').click()
    await easing.selectOption('hold')
    await button(page, '位置 X 2').click()
    await expect(easing).toHaveValue('linear')
    await easing.selectOption('bezier')
    const handle = page.getByLabel('贝塞尔前段控制点')
    await handle.scrollIntoViewIfNeeded()
    const initial = await handle.inputValue()
    const box = await handle.boundingBox()
    if (!box) throw Error('缺少贝塞尔手柄')
    const y = box.y + box.height / 2
    await page.mouse.move(box.x + box.width * 0.2, y)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.75, y, { steps: 8 })
    await page.mouse.up()
    expect(Number(await handle.inputValue())).toBeGreaterThan(0.65)
    await button(page, '撤销 Ctrl+Z').click()
    await expect(handle).toHaveValue(initial)
    await easing.selectOption('linear')
    await button(page, '全部 (2)').click()
    await expect(easing).toHaveValue('mixed')
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    await page.reload()
    await page.locator('.clip.shape').click()
    await page.locator('.ruler-hit').click({ position: { x: 42, y: 12 } })
    await expect(page.getByLabel('水平', { exact: true })).toHaveValue('0')
    await expect(page.getByLabel('旋转', { exact: true })).toHaveValue('45')
    await expect(page.getByLabel('不透明度', { exact: true })).toHaveValue('100')
    await page.screenshot({ path: info.outputPath('keyframes.png') })
    const file = join(dir, 'keys.mp4')
    await selectOutput(app, file)
    await button(page, '导出').click()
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
    expect(mid.peak / start.peak).toBeGreaterThan(0.9)
    expect(end.peak / start.peak).toBeGreaterThan(0.41)
    expect(end.peak / start.peak).toBeLessThan(0.62)
    await button(page, '透明 2').click()
    await button(page, '复制全部关键帧').click()
    await page.locator('.ruler-hit').click({ position: { x: 252, y: 12 } })
    await button(page, '添加图形').click()
    await expect(page.locator('.clip.shape')).toHaveCount(2)
    await page.getByLabel('水平', { exact: true }).fill('7')
    await button(page, '粘贴关键帧').click()
    await page.locator('.ruler-hit').click({ position: { x: 294, y: 12 } })
    await expect(page.getByLabel('水平', { exact: true })).toHaveValue('7')
    await expect(page.getByLabel('不透明度', { exact: true })).toHaveValue('100')
    await page.locator('.ruler-hit').click({ position: { x: 336, y: 12 } })
    await expect(page.getByLabel('不透明度', { exact: true })).toHaveValue('50')
    await expect(page.getByLabel('旋转', { exact: true })).toHaveValue('0')
  } finally {
    await app.close()
  }
})
