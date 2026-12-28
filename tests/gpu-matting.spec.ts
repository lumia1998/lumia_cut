import { expect, test, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import manifest from '../services/ai-sidecar/models.lock.json'
import { button, fixtures, installedModels, launch, loadAssets, media, useInstalledModels } from './helpers'

async function openModels(page: Page) {
  await button(page, 'AI 设置').click()
  await page.getByRole('tab', { name: '网络与本地 MCP' }).click()
  await page.getByRole('button', { name: /启动本地服务|刷新模型状态/ }).click()
  const devices = page.getByLabel('推理显卡')
  await expect(devices).toBeVisible({ timeout: 30000 })
  return devices
}

async function adjustMatte(page: Page) {
  const summary = page.locator('summary').filter({ hasText: '抠像边缘细修' })
  await summary.click()
  const slider = (name: string) => summary.locator('..').getByRole('slider', { name, exact: true })
  await slider('边缘偏移').press('ArrowLeft')
  await slider('边缘羽化').press('ArrowRight')
  await slider('去色污染').press('Shift+ArrowRight')
  await slider('边缘稳定').press('End')
  await expect(summary).toContainText('已启用')
}

test('matting controls preserve four-argument calls and validate optional edge settings', async ({}, info) => {
  const profile = info.outputPath('matte-controls')
  const [movie] = await fixtures(profile, 1, 180)
  const { app, page } = await launch(profile)
  try {
    await loadAssets(app, page, [movie])
    await button(page, '添加 测试 片段.mp4').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const { project } = await page.evaluate(() => window.lumia.open())
    const asset = project.assets[0]
    const original = [asset.id, 0, asset.durationTicks, project.settings.proxy]
    // Capture the real preload's arguments in this isolated app without starting MODNet.
    const calls = await app.evaluateHandle(({ ipcMain }) => {
      const recorded: unknown[][] = []
      ipcMain.removeHandler('lumia:videoMatting')
      ipcMain.handle('lumia:videoMatting', (_event, ...args) => {
        recorded.push(args)
        return 'matte-test'
      })
      return recorded
    })
    await page.getByText(/^AI 智能视觉/).click()
    const render = button(page, '视频动态人像抠像（透明 MOV）')
    await render.click()
    await adjustMatte(page)
    await render.click()
    await button(page, '重置抠像细修').click()
    await expect(button(page, '重置抠像细修')).toBeDisabled()
    await render.click()
    const rejected = await page.evaluate(async () => {
      for (const invalid of [{ edgeShift: -9 }, { feather: 8.1 }, { despill: -1 }, { stability: NaN },
        { edgeShift: 0, device: 'cpu' }]) {
        try {
          await window.lumia.videoMatting('test', 0, 1, 720, invalid)
          return false
        } catch {
          continue
        }
      }
      return true
    })
    expect(rejected).toBe(true)
    await expect.poll(() => calls.jsonValue()).toEqual([
      original,
      [...original, { edgeShift: -0.5, feather: 0.5, despill: 10, stability: 100 }],
      original,
    ])
  } finally {
    await app.close()
  }
})

test('a pending model task stays cancellable across settings tabs and dialog reopen', async ({}, info) => {
  const { app, page } = await launch(info.outputPath('model-progress'))
  try {
    await openModels(page)
    const releaseFolder = await app.evaluateHandle(({ dialog }, target) => {
      let release!: () => void
      const pending = new Promise<void>((resolve) => { release = resolve })
      dialog.showOpenDialog = async () => {
        await pending
        return { canceled: false, filePaths: [target] }
      }
      return release
    }, info.outputPath('cancelled-migration'))
    const move = button(page, '迁移模型目录')
    const progress = page.locator('.model-progress')
    await move.click()
    await expect(progress).toContainText('准备')
    await page.getByRole('tab', { name: '生图特效' }).click()
    await page.getByRole('tab', { name: '全部概览' }).click()
    await expect(move).toBeDisabled()
    await button(page, '关闭').click()
    await button(page, 'AI 设置').click()
    await expect(move).toBeDisabled()
    await progress.getByRole('button', { name: '取消' }).click()
    await releaseFolder.evaluate((release) => release())
    await expect(move).toBeEnabled()
    await expect(progress).toHaveCount(0)
    await expect(readdir(info.outputPath('cancelled-migration'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await app.close()
  }
})

test('cancel a running matte, then retry on the last source frame without extending the selection', async ({}, info) => {
  test.skip(!process.env.LUMIA_MODELS, 'Requires DirectML and the MODNet weights')
  const profile = info.outputPath('short')
  await useInstalledModels(profile)
  const [movie] = await fixtures(profile, 4, 720)
  const { app, page } = await launch(profile)
  try {
    await loadAssets(app, page, [movie])
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const { project } = await page.evaluate(() => window.lumia.open())
    const asset = project.assets[0]
    const root = join(profile, 'lumiacut', 'projects', project.id)
    const folder = join(root, 'media')
    const files = async () => ({
      work: (await readdir(root)).filter((name) => name.startsWith('job-')).sort(),
      media: (await readdir(folder)).sort(),
      previews: (await readdir(join(root, 'proxy'))).sort(),
      thumbnails: (await readdir(join(root, 'cache'))).sort(),
    })
    const before = await files()
    const run = (start: number, end: number) => page.evaluate(
      ({ id, start, end, proxy }) => window.lumia.videoMatting(id, start, end, proxy),
      { id: asset.id, start, end, proxy: project.settings.proxy },
    )
    await run(0, asset.durationTicks)
    const toast = page.locator('.toast')
    await expect(toast).toContainText(/动态抠像 \d+\/96/, { timeout: 30000 })
    await toast.getByRole('button', { name: '取消' }).click()
    await expect(toast).toContainText('已取消', { timeout: 15000 })
    expect(await files()).toEqual(before)
    await expect(page.locator('.asset.video')).toHaveCount(1)
    // Cancel after the thumbnail is complete but before the WebM proxy is published.
    const status = await page.evaluate(({ id, end, proxy }) => new Promise<string>((resolve, reject) => {
      const stop = window.lumia.onJob((job) => {
        if (job.kind !== 'import') return
        if (job.stage === '创建预览代理') void window.lumia.cancel(job.id)
        if (['succeeded', 'failed', 'cancelled'].includes(job.status)) {
          stop()
          resolve(job.status)
        }
      })
      window.lumia.videoMatting(id, 0, end, proxy, { edgeShift: 1, feather: 1, despill: 50, stability: 80 })
        .catch(reject)
    }), { id: asset.id, end: asset.durationTicks / 4, proxy: project.settings.proxy })
    expect(status).toBe('cancelled')
    expect(await files()).toEqual(before)
    await run(30000, 30000)
    await expect(toast).toContainText('有效抠像区间')
    await run(asset.durationTicks - 2000, asset.durationTicks)
    await expect(page.locator('.asset.video')).toHaveCount(2, { timeout: 30000 })
    const outputs = (await readdir(folder)).filter((name) => name.endsWith('.mov'))
    expect(outputs).toHaveLength(1)
    const data = JSON.parse(media(['-show_streams', '-of', 'json', join(folder, outputs[0])], 'ffprobe'))
    expect(data.streams[0]).toMatchObject({ nb_frames: '1', pix_fmt: expect.stringMatching(/^yuva/) })
  } finally {
    await app.close()
  }
})

test('DirectML matting keeps the entire trimmed range beyond 15 seconds', async ({}, info) => {
  test.skip(!process.env.LUMIA_MODELS, 'Requires DirectML and the MODNet weights')
  const profile = info.outputPath('long')
  await useInstalledModels(profile)
  const movie = join(profile, 'long.mp4')
  media(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=17', '-c:v', 'libx264', movie])
  const { app, page } = await launch(profile)
  try {
    await loadAssets(app, page, [movie])
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    await page.evaluate(async () => {
      const { project } = await window.lumia.open()
      const asset = project.assets[0]
      const second = asset.durationTicks / 17
      await window.lumia.videoMatting(asset.id, second, asset.durationTicks - second / 2, project.settings.proxy)
    })
    await expect(page.locator('.asset.video')).toHaveCount(2, { timeout: 90000 })
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const { project } = await page.evaluate(() => window.lumia.open())
    const matte = project.assets.find((item) => item.name.startsWith('[透明抠像]'))!
    const probe = JSON.parse(media(['-count_frames', '-show_streams', '-of', 'json', matte.sourcePath], 'ffprobe'))
    expect(probe.streams[0]).toMatchObject({
      nb_read_frames: '372', duration: '15.500000', pix_fmt: expect.stringMatching(/^yuva/),
    })
  } finally {
    await app.close()
  }
})

test('move and verify MODNet, retain the selected DirectML GPU and render a transparent clip', async ({}, info) => {
  test.skip(!process.env.LUMIA_MODELS, 'Requires DirectML and the MODNet weights')
  const profile = info.outputPath('gpu')
  const [movie] = await fixtures(profile, 2, 720)
  const root = join(profile, 'lumiacut')
  const relative = join('modnet', manifest.modnet.revision, 'onnx', 'model.onnx')
  const source = join(root, 'models', relative)
  const target = info.outputPath('迁移后')
  const directory = join(target, 'LumiaCut', 'models')
  await mkdir(dirname(source), { recursive: true })
  await mkdir(target, { recursive: true })
  await copyFile(join(await installedModels(), relative), source)
  const extra = join(root, 'models', 'keep.txt')
  await writeFile(extra, 'keep')
  let { app, page } = await launch(profile)
  try {
    const selector = await openModels(page)
    const adapter = selector.locator('option').nth(1)
    await expect(adapter).toBeAttached()
    const id = (await adapter.getAttribute('value'))!
    const name = (await adapter.innerText()).split(' · ')[0].replace(/^#\d+ /, '')
    await selector.selectOption(id)
    await app.evaluate(({ dialog }, selected) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] })
    }, target)
    await button(page, '迁移模型目录').click()
    await expect(page.getByText(directory, { exact: true })).toBeVisible({ timeout: 30000 })
    const row = page.locator('[title="modnet"]').locator('../..')
    await expect(row).toContainText('已校验')
    await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(extra, 'utf8')).toBe('keep')
    const expected = manifest.modnet.files['onnx/model.onnx']
    const moved = await readFile(join(directory, relative))
    expect(createHash('sha256').update(moved).digest('hex')).toBe(expected.sha256)
    expect(await page.evaluate(async () => (await window.lumia.cacheInfo(false)).models))
      .toMatchObject({ count: 1, bytes: expected.size })
    await page.screenshot({ path: info.outputPath('model-directory.png') })
    await button(page, '保存设置').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await app.close()
    ;({ app, page } = await launch(profile))
    await expect(await openModels(page)).toHaveValue(id)
    await expect(page.getByText(directory, { exact: true })).toBeVisible()
    const reopened = page.locator('[title="modnet"]').locator('../..')
    await reopened.getByRole('button', { name: '校验' }).click()
    await expect(reopened).toContainText('已校验')
    await button(page, '保存设置').click()
    await loadAssets(app, page, [movie])
    await button(page, '添加 测试 片段.mp4').click()
    await page.getByText(/^AI 智能视觉/).click()
    await adjustMatte(page)
    await button(page, '视频动态人像抠像（透明 MOV）').click()
    const progress = page.locator('.toast h3').filter({ hasText: /GPU (\d+%|占用不可用)/ })
    await expect(progress).toContainText('DirectML · ' + name, { timeout: 30000 })
    console.log(await progress.innerText())
    await page.screenshot({ path: info.outputPath('gpu-progress.png') })
    await expect(page.locator('.asset.video').nth(1).or(page.getByText('处理失败', { exact: true })))
      .toBeVisible({ timeout: 90000 })
    expect(await page.locator('.toast').allTextContents()).not.toEqual(expect.arrayContaining([expect.stringContaining('处理失败')]))
    await expect(page.locator('.asset.video')).toHaveCount(2)
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const { project } = await page.evaluate(() => window.lumia.open())
    const matte = project.assets.find((item) => item.name.startsWith('[透明抠像]'))!
    expect(matte.proxyPath).toMatch(/\.webm$/)
    const probe = JSON.parse(media(['-show_streams', '-of', 'json', matte.sourcePath], 'ffprobe'))
    expect(probe.streams[0]).toMatchObject({ codec_name: 'prores', nb_frames: '48', pix_fmt: expect.stringMatching(/^yuva/) })
  } finally {
    await app.close()
  }
})
