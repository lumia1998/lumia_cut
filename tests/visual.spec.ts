import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { button, launch, loadAssets, media, selectOutput, verifyExport } from './helpers'
import { assertCleanLayout } from './ui-diagnostics'

async function savedProject(page: Page) {
  await page.keyboard.press('Control+s')
  await expect(page.locator('.save')).toContainText('已保存')
  return page.evaluate(async () => (await window.lumia.open()).project)
}

function colorClips(dir: string, seconds: number) {
  return ['red', 'blue'].map((color) => {
    const file = join(dir, color + '.mp4')
    media(['-y', '-f', 'lavfi', '-i', 'color=' + color + ':s=640x360:r=24:d=' + seconds,
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=' + seconds, '-c:v', 'libx264', '-c:a', 'aac', file])
    return file
  })
}

function gradePixel(pixels: Buffer, frame = 0, x = 80) {
  const start = ((frame * 90 + 45) * 160 + x) * 3
  return [...pixels.subarray(start, start + 3)]
}

function pixelColor([r, g, b]: number[]) {
  if (r > 180 && g < 70 && b < 70) return 'red'
  if (g > 180 && r < 70 && b < 70) return 'green'
  if (r > 24 && Math.max(r, g, b) - Math.min(r, g, b) < 10) return 'gray'
  return [r, g, b]
}

const gradeOutput = ['-vf', 'scale=160:90:flags=area', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']
async function previewPixel(page: Page, x = 80) {
  const input = await page.locator('.screen').screenshot({ style: '.layer-target { visibility: hidden }' })
  const pixels = execFileSync(resolve('vendor/bin/ffmpeg.exe'), ['-v', 'error', '-i', 'pipe:0', ...gradeOutput],
    { input, windowsHide: true })
  return gradePixel(pixels, 0, x)
}

async function gradeFilm({ app, page }: Awaited<ReturnType<typeof launch>>, dir: string) {
  const output = join(dir, 'film.mp4')
  await selectOutput(app, output)
  await button(page, '导出').click()
  await page.getByLabel('分辨率').selectOption('720')
  await page.getByLabel('帧率').selectOption('30')
  await page.getByLabel('硬件加速').uncheck()
  await button(page, '开始导出').click()
  await verifyExport(page)
  return execFileSync(resolve('vendor/bin/ffmpeg.exe'), ['-v', 'error', '-i', output, ...gradeOutput],
    { windowsHide: true, maxBuffer: 10 * 1024 * 1024 })
}

test('adjustment preserves placement and local masks through paste, undo, reload and frame boundaries', async ({}, info) => {
  const dir = info.outputPath('grade')
  const editor = await launch(dir)
  const { app, page } = editor
  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await loadAssets(app, page, colorClips(dir, 6))
    await button(page, '添加 red.mp4').click()
    const scale = page.getByLabel('缩放', { exact: true })
    await scale.fill('77')
    await page.getByText('蒙版与绿幕抠像', { exact: true }).click()
    await page.getByLabel('画中画蒙版').selectOption('rect')
    await page.getByLabel('范围', { exact: true }).fill('25')
    await page.getByLabel('仅在蒙版区域局部调色').check()
    await expect.poll(async () => pixelColor(await previewPixel(page, 40))).toBe('red')
    await button(page, '添加调节图层（全局调色）').click()
    await expect(page.getByRole('heading', { name: '调节图层', exact: true })).toBeVisible()
    await expect(page.getByLabel('图形', { exact: true })).toHaveCount(0)
    await expect(scale).toHaveCount(0)
    await expect(button(page, '重置调色')).toBeDisabled()
    const layer = page.locator('.clip.shape')
    await layer.click({ button: 'right' })
    await expect(page.getByRole('menuitem', { name: '复制调色' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: /添加入场叠化/ })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await button(page, '转场').click()
    await button(page, '叠化').click()
    await expect(page.locator('.toast').last()).toContainText('调节图层仅用于调色')
    await page.getByLabel('亮度', { exact: true }).fill('50')
    await expect.poll(async () => (await previewPixel(page, 8))[0]).toBeGreaterThan(120)
    await button(page, '重置调色').click()
    await expect.poll(async () => (await previewPixel(page, 8))[0]).toBeLessThan(22)
    const preset = page.getByLabel('开源滤镜预设')
    await preset.selectOption('bw')
    await expect.poll(async () => pixelColor(await previewPixel(page))).toBe('gray')
    await button(page, '复制调色').click()
    await page.locator('.clip.video').click()
    await expect(button(page, '选择性粘贴…')).toHaveCount(0)
    await button(page, '粘贴调色').click()
    await expect(scale).toHaveValue('77')
    await expect(preset).toHaveValue('bw')
    await expect(page.getByLabel('仅在蒙版区域局部调色')).toBeChecked()
    await page.keyboard.press('Control+z')
    await expect(preset).toHaveValue('none')
    await page.keyboard.press('Control+y')
    await expect(preset).toHaveValue('bw')
    await page.keyboard.press('Control+z')
    await expect(preset).toHaveValue('none')
    const project = await savedProject(page)
    const source = project.tracks.main.clips[0]
    expect(source).toMatchObject({ transform: { scale: .77 }, localGrade: true, mask: { shape: 'rect', radius: .25 } })
    expect(source).not.toHaveProperty('transitionIn')
    await page.reload()
    await layer.click()
    await expect(preset).toHaveValue('bw')
    await expect.poll(async () => pixelColor(await previewPixel(page))).toBe('gray')
    const pixels = await gradeFilm(editor, dir)
    expect(pixels.length).toBe(180 * 160 * 90 * 3)
    for (const frame of [0, 149, 150, 179]) {
      for (const x of [40, 80]) expect(pixelColor(gradePixel(pixels, frame, x))).toBe(frame < 150 ? 'gray' : 'red')
    }
  } finally {
    await app.close()
  }
})

test('adjustment grades the canvas behind transparent pixels in preview and export', async ({}, info) => {
  const dir = info.outputPath('transparent')
  const editor = await launch(dir)
  const { app, page } = editor
  try {
    const file = join(dir, 'half.png')
    media(['-f', 'lavfi', '-i', 'color=black@0:s=640x360,format=rgba,drawbox=x=320:y=0:w=320:h=360:color=red:t=fill:replace=1',
      '-frames:v', '1', file])
    await page.setViewportSize({ width: 1440, height: 900 })
    await button(page, '项目设置').click()
    await page.getByLabel('画布背景填充').selectOption('color')
    await page.getByLabel('背景颜色').fill('#00ff00')
    await button(page, '保存设置').click()
    await loadAssets(app, page, [file])
    await button(page, '添加 half.png').click()
    await expect.poll(async () => pixelColor(await previewPixel(page, 40))).toBe('green')
    await expect.poll(async () => pixelColor(await previewPixel(page, 120))).toBe('red')
    await button(page, '添加调节图层（全局调色）').click()
    await page.getByLabel('开源滤镜预设').selectOption('bw')
    await expect.poll(async () => pixelColor(await previewPixel(page, 120))).toBe('gray')
    await expect.poll(async () => pixelColor(await previewPixel(page, 40))).toBe('gray')
    const pixels = await gradeFilm(editor, dir)
    for (const x of [40, 120]) expect(pixelColor(gradePixel(pixels, 0, x))).toBe('gray')
    expect(gradePixel(pixels, 0, 40)[0]).toBeGreaterThan(gradePixel(pixels, 0, 120)[0])
  } finally {
    await app.close()
  }
})

test('adjustment LUT survives template reuse in another project without either original file', async ({}, info) => {
  const dir = info.outputPath('template-lut')
  const editor = await launch(dir)
  const { app, page } = editor
  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    const [red, blue] = colorClips(dir, 2)
    await loadAssets(app, page, [red])
    await button(page, '添加 red.mp4').click()
    await button(page, '添加调节图层（全局调色）').click()
    const file = join(dir, 'green.cube')
    await writeFile(file, 'LUT_3D_SIZE 2\n' + '0 1 0\n'.repeat(8))
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, file)
    await button(page, '导入 .cube 3D LUT').click()
    await expect.poll(async () => pixelColor(await previewPixel(page))).toBe('green')
    const original = await savedProject(page)
    const originalLayer = original.tracks.overlay.flatMap((lane) => lane.clips).find((c) => c.kind === 'shape')
    const source = originalLayer?.filter?.lutPath
    expect(dirname(source!)).toBe(join(dir, 'lumiacut', 'projects', original.id, 'luts'))
    await button(page, '创作工作台').click()
    await page.getByRole('tab', { name: '模板工程' }).click()
    await page.getByLabel('新模板名称').fill('跨工程调色')
    const lutBytes = await readFile(source!)
    await unlink(source!)
    await button(page, '保存当前场景为模板').click()
    await expect(page.locator('.modal [role="alert"]')).toContainText('LUT 文件缺失或损坏', { timeout: 3000 })
    await expect(page.locator('.prod-card')).toHaveCount(0)
    await writeFile(source!, lutBytes)
    await button(page, '重新加载模板库').click()
    await expect(page.getByLabel('新模板名称')).toHaveValue('跨工程调色')
    await button(page, '保存当前场景为模板').click()
    await expect(page.locator('.prod-card')).toContainText('跨工程调色')
    await button(page, '关闭').click()
    await button(page, '项目草稿箱').click()
    await page.getByLabel('新工程名').fill('调色目标')
    await page.getByLabel('新工程画布').selectOption('16:9-1080')
    await button(page, '新建').click()
    await expect(page.locator('.modal')).toBeHidden()
    await unlink(file)
    await unlink(source!)
    await loadAssets(app, page, [blue])
    const next = await savedProject(page)
    await button(page, '创作工作台').click()
    await page.getByRole('tab', { name: '智能配音' }).click()
    await page.getByRole('tab', { name: '数字人与口型' }).click()
    expect(await readdir(join(dir, 'lumiacut', 'projects', next.id))).not.toContain('luts')
    await page.getByRole('tab', { name: '模板工程' }).click()
    await expect(page.getByLabel('替换占位素材 red.mp4').locator('option:checked')).toHaveText('blue.mp4')
    await page.getByRole('tab', { name: '批量成片' }).click()
    await expect(page.getByLabel('批量成片模板').locator('option')).toHaveCount(2)
    expect(await readdir(join(dir, 'lumiacut', 'projects', next.id))).not.toContain('luts')
    await page.getByRole('tab', { name: '模板工程' }).click()
    const archive = join(dir, 'lumiacut', 'template-luts')
    const stored = join(archive, (await readdir(archive))[0])
    await writeFile(stored, 'LUT_3D_SIZE 2\n' + '1 0 0\n'.repeat(8))
    await button(page, '套用模板并新建场景').click()
    await expect(page.locator('.modal [role="alert"]')).toContainText('LUT 文件缺失或损坏')
    expect(await readdir(join(dir, 'lumiacut', 'projects', next.id))).not.toContain('luts')
    await writeFile(stored, lutBytes)
    await button(page, '重新加载模板库').click()
    await button(page, '套用模板并新建场景').click()
    await expect(page.locator('.modal')).toBeHidden()
    const target = await savedProject(page)
    expect(target.id).not.toBe(original.id)
    const layer = target.tracks.overlay.flatMap((lane) => lane.clips).find((c) => c.kind === 'shape')
    expect(dirname(layer?.filter?.lutPath ?? '')).toBe(join(dir, 'lumiacut', 'projects', target.id, 'luts'))
    await page.reload()
    await expect.poll(async () => pixelColor(await previewPixel(page))).toBe('green')
    expect(pixelColor(gradePixel(await gradeFilm(editor, dir)))).toBe('green')
  } finally {
    await app.close()
  }
})

test('adjustment uses the project copy of a long named UTF-8 LUT in preview and export', async ({}, info) => {
  const dir = info.outputPath("O'Neil")
  const editor = await launch(dir)
  const { app, page } = editor
  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await loadAssets(app, page, colorClips(dir, 1))
    await button(page, '添加 red.mp4').click()
    await button(page, '添加调节图层（全局调色）').click()
    const name = '电影调色'.repeat(30) + '.cube'
    const file = info.outputPath(name)
    await writeFile(file, '\uFEFF  LUT_3D_SIZE 2\n' + '0 1 0\n'.repeat(8))
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, file)
    await button(page, '导入 .cube 3D LUT').click()
    const selected = page.getByTitle(name, { exact: true })
    await expect(selected).toBeVisible()
    await selected.scrollIntoViewIfNeeded()
    await expect(selected).toBeInViewport({ ratio: 0.99 })
    await expect(button(page, '清除')).toBeInViewport({ ratio: 0.99 })
    await assertCleanLayout(page, info, 'long-lut-name')
    await expect.poll(async () => pixelColor(await previewPixel(page))).toBe('green')
    await savedProject(page)
    await unlink(file)
    await page.reload()
    await expect.poll(async () => pixelColor(await previewPixel(page))).toBe('green')
    const pixels = await gradeFilm(editor, dir)
    expect(pixelColor(gradePixel(pixels))).toBe('green')
  } finally {
    await app.close()
  }
})

test('marquee, frame nudge, batch properties, camera motion and effect tracks survive undo and reload', async ({}, info) => {
  const dir = info.outputPath('batch')
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, colorClips(dir, 1))
    await button(page, '添加 red.mp4').click()
    await button(page, '添加 blue.mp4').click()
    const rects = await page.locator('.clip.video').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()))
    await page.keyboard.down('Shift')
    await page.mouse.move(rects[1].right + 32, rects[1].top + 8)
    await page.mouse.down()
    await page.mouse.move(rects[0].left + 24, rects[0].bottom - 5, { steps: 5 })
    await page.mouse.up()
    await page.keyboard.up('Shift')
    await expect(page.locator('.clip[aria-pressed=true]')).toHaveCount(2)
    await page.keyboard.press('Alt+ArrowRight')
    await page.getByLabel('统一透明度', { exact: true }).fill('78')
    const p = await savedProject(page)
    const step = Math.round(120000 * p.fps.den / p.fps.num)
    const clips = p.tracks.main.clips
    expect(clips[0].start).toBe(step)
    expect(clips[1].start).toBe(clips[0].end)
    expect(clips.map((c) => c.transform.opacity)).toEqual([.78, .78])
    await button(page, '画面特效与运镜').click()
    await button(page, '镜头运镜').click()
    await button(page, '缓慢推进').click()
    await button(page, '画面特效').click()
    await expect(page.locator('.effect-choice')).toHaveCount(16)
    await button(page, '水波折射').click()
    await expect(page.locator('.clip.effect')).toHaveCount(1)
    const canvas = page.locator('canvas.gpu-picture')
    const pixel = () => canvas.evaluate((node: HTMLCanvasElement) => {
      const gl = node.getContext('webgl2')!
      const rgba = new Uint8Array(4)
      gl.readPixels(20, 20, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
      return { alpha: rgba[3], error: gl.getError() }
    })
    await expect.poll(pixel).toEqual({ alpha: 255, error: 0 })
    const extension = await canvas.evaluateHandle((node: HTMLCanvasElement) =>
      node.getContext('webgl2')!.getExtension('WEBGL_lose_context')!)
    await extension.evaluate((ext) => ext.loseContext())
    await expect(canvas).toBeHidden()
    await expect(page.locator('.screen video').first().locator('..')).toHaveCSS('opacity', '1')
    await extension.evaluate((ext) => ext.restoreContext())
    await extension.dispose()
    await expect.poll(pixel).toEqual({ alpha: 255, error: 0 })
    await expect(canvas).toBeVisible()
    await page.keyboard.press('Control+z')
    await expect(page.locator('.clip.effect')).toHaveCount(0)
    await page.keyboard.press('Control+y')
    const edited = await savedProject(page)
    expect(edited.schemaVersion).toBe(9)
    expect(edited.tracks.main.clips.map((c) => c.keyframes?.length)).toEqual([2, 2])
    expect(edited.tracks.overlay.find((t) => t.kind === 'effect')?.clips[0]).toMatchObject({ fx: { type: 'ripple' } })
    await page.reload()
    await expect(page.locator('.clip.effect')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('independent effect curves survive a slider gesture, undo, seek, reload and actual rendering', async ({}, info) => {
  const dir = info.outputPath('effect-curves')
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, colorClips(dir, 1))
    await button(page, '添加 red.mp4').click()
    await button(page, '画面特效与运镜').click()
    await button(page, '老电影').click()
    const intensity = page.getByLabel('特效强度', { exact: true })
    const speed = page.getByLabel('特效速度', { exact: true })
    const markers = page.locator('.clip.effect .key-marker')
    await intensity.fill('0')
    await button(page, '添加特效强度关键帧').click()
    await button(page, '添加特效速度关键帧').click()
    await expect(markers).toHaveCount(1)
    await page.keyboard.press('End')
    await expect(intensity).toBeDisabled()
    await page.keyboard.press('ArrowLeft')
    await expect(intensity).toBeEnabled()
    const rect = (await intensity.boundingBox())!
    await page.mouse.move(rect.x + 5, rect.y + rect.height / 2)
    await page.mouse.down()
    await page.mouse.move(rect.x + rect.width - 1, rect.y + rect.height / 2, { steps: 10 })
    await page.mouse.up()
    await expect(intensity).toHaveValue('100')
    await expect(markers).toHaveCount(2)
    await page.keyboard.press('Control+z')
    await expect(intensity).toHaveValue('0')
    await expect(markers).toHaveCount(1)
    await page.keyboard.press('Control+y')
    await speed.fill('3')
    await expect(markers).toHaveCount(2)
    await button(page, '上一特效强度关键帧').click()
    await expect(speed).toHaveValue('1')
    await button(page, '下一特效速度关键帧').click()
    await expect(intensity).toHaveValue('100')
    await button(page, '移除特效速度关键帧').click()
    await expect(speed).toHaveValue('1')
    await expect(markers).toHaveCount(2)
    await page.keyboard.press('Control+z')
    await button(page, '清除特效速度关键帧').click()
    await expect(speed).toHaveValue('3')
    await expect(markers).toHaveCount(2)
    await page.keyboard.press('Control+z')
    for (const size of [{ width: 1090, height: 720 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(size)
      await assertCleanLayout(page, info, 'effect-curves-' + size.width)
      expect((await intensity.boundingBox())!.width).toBeGreaterThanOrEqual(32)
    }
    const project = await savedProject(page)
    const effect = project.tracks.overlay.find((track) => track.kind === 'effect')!.clips[0]
    if (effect.kind !== 'effect') throw Error('missing effect')
    expect(effect.fx.intensityKeys?.map((key) => key.value)).toEqual([0, 1])
    expect(effect.fx.speedKeys?.map((key) => key.value)).toEqual([1, 3])
    await page.reload()
    await expect(markers).toHaveCount(2)
    const output = join(dir, 'film.mp4')
    await selectOutput(app, output)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('30')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    const pixels = execFileSync(resolve('vendor/bin/ffmpeg.exe'), ['-v', 'error', '-i', output,
      '-vf', 'crop=320:180,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { windowsHide: true })
    expect(pixels.length).toBe(30 * 3)
    expect(pixels[0]).toBeGreaterThan(230)
    expect(pixels[1]).toBeLessThan(10)
    expect(pixels[15 * 3]).toBeGreaterThan(130)
    expect(pixels[15 * 3]).toBeLessThan(200)
    expect(pixels[29 * 3]).toBeLessThan(110)
    expect(pixels[29 * 3 + 1]).toBeGreaterThan(45)
  } finally {
    await app.close()
  }
})

test('a circular transition holds the previous frame and preserves both audio and video duration', async ({}, info) => {
  const dir = info.outputPath('bridge')
  const { app, page } = await launch(dir)
  try {
    await button(page, '项目设置').click()
    await page.getByLabel('画布比例与分辨率').selectOption('16:9-720')
    await page.getByLabel('帧率').selectOption('24')
    await button(page, '保存设置').click()
    await loadAssets(app, page, colorClips(dir, 1))
    await button(page, '添加 red.mp4').click()
    await button(page, '添加 blue.mp4').click()
    await button(page, '转场').click()
    await button(page, '片间转场').click()
    await page.locator('.visual-card').filter({ hasText: '圆形开幕' }).click()
    const output = join(dir, 'iris.mp4')
    await selectOutput(app, output)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('24')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    const tracks = JSON.parse(media(['-show_entries', 'stream=duration,codec_type,nb_frames', '-of', 'json', output], 'ffprobe')).streams
    expect(tracks).toContainEqual(expect.objectContaining({ codec_type: 'video', nb_frames: '48' }))
    expect(tracks).toContainEqual(expect.objectContaining({ codec_type: 'audio' }))
    for (const track of tracks) expect(Math.abs(+track.duration - 2)).toBeLessThan(.05)
    const frames = execFileSync(resolve('vendor/bin/ffmpeg.exe'), ['-v', 'error', '-i', output,
      '-vf', 'scale=160:90', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 3000000, windowsHide: true })
    const rgb = (i: number, x: number, y: number) => {
      const pos = (i * 160 * 90 + y * 160 + x) * 3
      return Array.from(frames.subarray(pos, pos + 3))
    }
    expect(rgb(24, 80, 45)[0]).toBeGreaterThan(220)
    expect(rgb(26, 80, 45)[2]).toBeGreaterThan(220)
    expect(rgb(26, 4, 45)[0]).toBeGreaterThan(220)
    expect(rgb(26, 58, 45)[2]).toBeGreaterThan(220)
    expect(rgb(26, 80, 23)[2]).toBeGreaterThan(220)
    expect(rgb(45, 4, 45)[2]).toBeGreaterThan(220)
  } finally {
    await app.close()
  }
})

test('Magpie analyzes sampled frames and retries only the missing sticker after a gateway failure', async ({}, info) => {
  const dir = info.outputPath('packaging')
  const { app, page } = await launch(dir)
  const model = 'example/transparent-image'
  const prompts: { model: string; prompt: string; background: string }[] = []
  const sticker = join(dir, 'gift.png')
  let frames = 0
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    let raw = ''
    for await (const chunk of req) raw += chunk.toString()
    if (req.url === '/v1/images/generations') {
      prompts.push(JSON.parse(raw))
      if (prompts.length === 2) return res.writeHead(503).end('{}')
      return res.end(JSON.stringify({ data: [{ b64_json: await readFile(sticker, 'base64') }] }))
    }
    if (req.url === '/v1/chat/completions') {
      frames = raw.split('data:image/jpeg;base64,').length - 1
      const content = JSON.stringify([{ index: 0, cue: 'party', subject: '原创礼盒' }, { index: 1, cue: 'heart', subject: '红心' }])
      return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }))
    }
    if (req.url === '/v1/models?kind=image') return res.end(JSON.stringify({ data: [{ id: model, kind: 'image' }] }))
    if (req.url === '/api/hello') return res.end(JSON.stringify({ name: 'magpie', version: '0.1' }))
    res.end(JSON.stringify({ data: [{ id: 'example/vision' }] }))
  })
  try {
    media(['-y', '-f', 'lavfi', '-i', 'color=0x33dd99@0.8:s=96x96,format=rgba', '-frames:v', '1', sticker])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('missing port')
    await page.evaluate(async (port) => {
      const { settings } = await window.lumia.aiStatus(false)
      await window.lumia.preferences({ ...settings, provider: 'magpie', protocol: 'chat-completions',
        endpoint: 'http://127.0.0.1:' + port, model: 'example/vision', imageProvider: 'magpie', shareFrames: true })
    }, address.port)
    await page.reload()
    await loadAssets(app, page, colorClips(dir, 2.5))
    await button(page, '添加 red.mp4').click()
    await button(page, '添加 blue.mp4').click()
    await page.keyboard.press('Control+a')
    await button(page, '画面特效与运镜').click()
    await button(page, '智能包装').click()
    await page.getByLabel('包装素材来源').selectOption('magpie')
    await page.getByLabel('包装生图模型').selectOption(model)
    await page.getByLabel('Magpie 看图选表情').check()
    await button(page, '生成包装提案').click()
    await expect(page.locator('.review')).toContainText('原创礼盒')
    expect(frames).toBe(2)
    expect(prompts).toHaveLength(0)
    await button(page, '接受').click()
    const confirm = button(page, '确认修改')
    await confirm.click()
    await expect.poll(() => prompts.length, { timeout: 15000 }).toBe(2)
    await expect(confirm).toBeEnabled()
    await expect(page.locator('.clip.image')).toHaveCount(0)
    await confirm.click()
    await expect(page.locator('.clip.image')).toHaveCount(2, { timeout: 15000 })
    expect(prompts).toHaveLength(3)
    expect(prompts[0]).toMatchObject({ model, background: 'transparent' })
    expect(prompts[0].prompt).toContain('原创礼盒')
    expect(prompts[1].prompt).toContain('红心')
    expect(prompts[2]).toEqual(prompts[1])
    await expect(page.locator('.clip.effect')).toHaveCount(2)
    await expect(page.locator('.clip.audio')).toHaveCount(2)
    await page.keyboard.press('Control+z')
    await expect(page.locator('.clip')).toHaveCount(2)
  } finally {
    server.close()
    await app.close()
  }
})
