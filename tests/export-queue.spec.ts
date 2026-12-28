import { expect, test, type Page } from '@playwright/test'
import { mkdir, readdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button, launch, loadAssets, media } from './helpers'

async function stallTitleEncoder(page: Page) {
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (data: unknown, options?: StructuredSerializeOptions | Transferable[]) {
      if (!(data instanceof ImageBitmap) || document.body.dataset.encoderReleased) {
        return Reflect.apply(send, this, [data, options])
      }
      document.body.dataset.encoderStalled = 'true'
    }
  })
}

test('closing during title rendering persists a paused cancellation until explicit retry', async ({}, info) => {
  const dir = info.outputPath('queue-close')
  const folder = join(dir, 'exports')
  await mkdir(folder, { recursive: true })
  let { app, page } = await launch(dir)
  try {
    await app.evaluate(({ dialog }, target) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] })
    }, folder)
    await button(page, '添加文字').click()
    await button(page, '导出').click()
    await page.getByRole('tab', { name: /导出队列/ }).click()
    await button(page, '全部场景入队').click()
    await stallTitleEncoder(page)
    await button(page, '开始队列导出').click()
    await expect(page.locator('body')).toHaveAttribute('data-encoder-stalled', 'true')
    const closed = app.waitForEvent('close', { timeout: 15000 })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    await closed

    const root = join(dir, 'lumiacut')
    const id = (await readFile(join(root, 'current'), 'utf8')).trim()
    const file = join(root, 'projects', id, 'export-queue.json')
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      projectId: id, folder, paused: true, items: [{ status: 'cancelled' }],
    })
    ;({ app, page } = await launch(dir))
    await button(page, '导出').click()
    await expect(page.locator('.queue-status.cancelled')).toHaveCount(1)
    await expect(button(page, '重试失败项')).toBeEnabled()
    await expect(button(page, '继续队列')).toBeDisabled()
    expect(await readdir(folder)).toEqual([])
  } finally {
    if (!page.isClosed()) await app.close()
  }
})

test('interrupted queues reopen per project, preserve completed files and wait for explicit retry', async ({}, info) => {
  const dir = info.outputPath('queue-recovery')
  const folder = join(dir, '输出目录')
  await mkdir(folder, { recursive: true })
  let { app, page } = await launch(dir)
  try {
    const selectFolder = await app.evaluateHandle(({ dialog }, target) => {
      let select!: () => void
      const chosen = new Promise<void>((resolve) => { select = resolve })
      dialog.showOpenDialog = async () => {
        await chosen
        return { canceled: false, filePaths: [target] }
      }
      return select
    }, folder)
    await button(page, '添加文字').click()
    await page.getByLabel('场景').selectOption('new')
    await button(page, '添加文字').click()
    await button(page, '导出').click()
    await page.getByRole('tab', { name: /导出队列/ }).click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('24')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '全部场景入队').click()
    await button(page, '全部场景入队').click()
    await expect(page.locator('.queue-item')).toHaveCount(2)
    await button(page, '开始队列导出').click()
    // Folder selection and project saving can finish after the queue dialog updates.
    await expect(button(page, '暂停队列')).toBeDisabled()
    await expect(button(page, '取消当前')).toBeDisabled()
    await selectFolder.evaluate((select) => select())
    await button(page, '暂停队列').click()
    await expect(page.locator('.queue-status.succeeded')).toHaveCount(1, { timeout: 60000 })
    const finished = await page.locator('.queue-item strong').first().getAttribute('title')
    const original = await readFile(finished!)
    await stallTitleEncoder(page)
    await button(page, '继续队列').click()
    await expect(page.locator('body')).toHaveAttribute('data-encoder-stalled', 'true')
    await button(page, '关闭').click()
    await button(page, '导出').click()
    await expect(button(page, '取消当前')).toBeEnabled()
    const closed = app.waitForEvent('close', { timeout: 12000 })
    await app.evaluate(({ app }) => { setImmediate(() => app.exit(1)) })
    await closed
    const root = join(dir, 'lumiacut')
    const id = (await readFile(join(root, 'current'), 'utf8')).trim()
    const snapshot = JSON.parse(await readFile(join(root, 'projects', id, 'export-queue.json'), 'utf8'))
    expect(snapshot.items).toMatchObject([{ status: 'succeeded', output: finished }, { status: 'running' }])
    ;({ app, page } = await launch(dir))
    await button(page, '导出').click()
    await expect(page.locator('.queue-status.succeeded')).toHaveCount(1)
    await expect(page.locator('.queue-status.failed')).toHaveCount(1)
    await expect(page.locator('.queue-list')).toContainText('上次导出中断')
    await expect(page.getByLabel('分辨率')).toHaveValue('720')
    await expect(page.getByLabel('帧率')).toHaveValue('24')
    await expect(page.getByLabel('硬件加速')).not.toBeChecked()
    await expect(page.locator('.disk-estimate .truncate')).toHaveAttribute('title', folder)
    await app.evaluate(({ shell }) => {
      shell.showItemInFolder = (path) => { process.env.LUMIA_REVEALED_FILE = path }
    })
    await page.locator('.modal').getByRole('button', { name: '打开目录' }).click()
    await expect.poll(() => app.evaluate(() => process.env.LUMIA_REVEALED_FILE)).toBe(finished)
    await button(page, '关闭').click()
    await button(page, '项目草稿箱').click()
    await page.getByLabel('新工程名').fill('另一个工程')
    await button(page, '新建').click()
    await button(page, '添加文字').click()
    await button(page, '导出').click()
    await expect(page.getByRole('tab', { name: /导出队列/ })).toContainText('(0)')
    await button(page, '关闭').click()
    await button(page, '项目草稿箱').click()
    await page.locator('.modal').getByRole('button', { name: '打开', exact: true }).click()
    await button(page, '导出').click()
    await expect(page.locator('.queue-status.failed')).toHaveCount(1)
    await button(page, '重试失败项').click()
    await expect(page.locator('.queue-status.succeeded')).toHaveCount(2, { timeout: 60000 })
    expect(await readdir(folder)).toHaveLength(2)
    expect((await readFile(finished!)).equals(original)).toBe(true)
    await button(page, '清除已完成').click()
    await app.close()
    ;({ app, page } = await launch(dir))
    await button(page, '导出').click()
    await expect(page.getByRole('tab', { name: /导出队列/ })).toContainText('(0)')
  } finally {
    if (!page.isClosed()) await app.close()
  }
})

test('open folder follows the latest successful retry across directories and restarts', async ({}, info) => {
  const dir = info.outputPath('queue-latest')
  const initial = join(dir, '原目录')
  const retry = join(dir, '重试目录')
  await mkdir(initial, { recursive: true })
  await mkdir(retry)
  let { app, page } = await launch(dir)
  const pickFolder = async (folder: string) => {
    await app.evaluate(({ dialog }, target) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] })
    }, folder)
    await button(page, '选择目录').click()
    await expect(page.locator('.disk-estimate .truncate')).toHaveAttribute('title', folder)
  }
  const checkReveal = async (file: string) => {
    await app.evaluate(({ shell }) => {
      shell.showItemInFolder = (path) => { process.env.LUMIA_REVEALED_FILE = path }
    })
    await page.locator('.modal').getByRole('button', { name: '打开目录' }).click()
    await expect.poll(() => app.evaluate(() => process.env.LUMIA_REVEALED_FILE)).toBe(file)
  }
  try {
    await button(page, '添加文字').click()
    await page.getByLabel('场景').selectOption('new')
    await button(page, '添加文字').click()
    await button(page, '导出').click()
    await page.getByRole('tab', { name: /导出队列/ }).click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('24')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '全部场景入队').click()
    await pickFolder(initial)
    await stallTitleEncoder(page)
    await button(page, '开始队列导出').click()
    await expect(page.locator('body')).toHaveAttribute('data-encoder-stalled', 'true')
    await button(page, '取消当前').click()
    await expect(page.locator('.queue-status.cancelled')).toHaveCount(1)
    await page.evaluate(() => { document.body.dataset.encoderReleased = 'true' })
    await button(page, '继续队列').click()
    await expect(page.locator('.queue-status.succeeded')).toHaveCount(1, { timeout: 60000 })
    await pickFolder(retry)
    await button(page, '重试失败项').click()
    await expect(page.locator('.queue-status.succeeded')).toHaveCount(2, { timeout: 60000 })
    const files = await readdir(retry)
    expect(files).toHaveLength(1)
    const latest = join(retry, files[0])
    await expect(page.locator('.queue-item strong').first()).toHaveAttribute('title', latest)
    await checkReveal(latest)
    await app.close()
    ;({ app, page } = await launch(dir))
    await button(page, '导出').click()
    await expect(page.locator('.queue-status.succeeded')).toHaveCount(2)
    await checkReveal(latest)
  } finally {
    if (!page.isClosed()) await app.close()
  }
})

test('cancel a stalled title encoder, then export with the canvas fallback if the worker fails', async ({}, info) => {
  const dir = info.outputPath('title-queue')
  const folder = join(dir, 'exports')
  await mkdir(folder, { recursive: true })
  const { app, page } = await launch(dir)
  try {
    await app.evaluate(({ dialog }, target) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] })
    }, folder)
    await button(page, '添加文字').click()
    await button(page, '导出').click()
    await page.getByRole('tab', { name: /导出队列/ }).click()
    await button(page, '选择目录').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '全部场景入队').click()
    await page.evaluate(() => {
      let attempts = 0
      const send = Worker.prototype.postMessage
      Worker.prototype.postMessage = function (data: unknown, options?: StructuredSerializeOptions | Transferable[]) {
        if (!(data instanceof ImageBitmap)) return Reflect.apply(send, this, [data, options])
        document.body.dataset.encoderAttempts = String(++attempts)
        if (attempts > 1) this.dispatchEvent(new ErrorEvent('error', { message: 'worker unavailable' }))
      }
    })
    await button(page, '开始队列导出').click()
    await expect(page.locator('body')).toHaveAttribute('data-encoder-attempts', '1')
    await button(page, '取消当前').click()
    await expect(page.locator('.queue-status.cancelled')).toHaveCount(1)
    expect(await readdir(folder)).toEqual([])
    await button(page, '重试失败项').click()
    await expect(page.locator('body')).toHaveAttribute('data-encoder-attempts', '2')
    await expect(page.locator('.queue-status.succeeded')).toHaveCount(1, { timeout: 60000 })
    const file = await page.locator('.queue-item strong').getAttribute('title')
    const stats = media(['-i', file!, '-vf', 'signalstats,metadata=print:file=-', '-frames:v', '1', '-f', 'null', '-'])
    expect(Number(stats.match(/YMAX=(\d+)/)?.[1])).toBeGreaterThan(180)
    expect(Number(stats.match(/YMIN=(\d+)/)?.[1])).toBeLessThan(32)
  } finally {
    await app.close()
  }
})

test('queue renders 10-bit AV1 and HEVC with a title and an effect on the same footage', async ({}, info) => {
  const dir = info.outputPath('ten-bit-queue')
  const folder = join(dir, 'exports')
  await mkdir(folder, { recursive: true })
  const source = join(dir, 'base.mp4')
  media(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:r=30:d=3', '-c:v', 'libx264', source])
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [source])
    await button(page, '添加 base.mp4').click()
    await button(page, '画面特效与运镜').click()
    await button(page, '画面特效').click()
    await button(page, '水波折射').click()
    await button(page, '添加文字').click()
    await expect(page.locator('.clip.effect')).toHaveCount(1)
    await expect(page.locator('.clip.text')).toHaveCount(1)
    await app.evaluate(({ dialog }, target) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] })
    }, folder)
    await page.setViewportSize({ width: 1090, height: 720 })
    await button(page, '导出').click()
    await expect(page.getByLabel('导出摘要')).toContainText('1 个画面 · 1 条文字')
    await page.getByRole('tab', { name: /导出队列/ }).click()
    await button(page, '选择目录').click()
    for (const codec of ['av1', 'hevc']) {
      await page.getByLabel('编码格式').selectOption(codec)
      await page.getByLabel('编码位深').selectOption('10')
      await page.getByLabel('分辨率').selectOption('720')
      await page.getByLabel('帧率').selectOption('30')
      await page.getByLabel('AAC 音频').uncheck()
      await button(page, '全部场景入队').click()
      await expect(page.getByLabel('导出摘要')).toContainText('待导出 1 个场景')
      await expect(button(page, '开始队列导出')).toBeInViewport({ ratio: 0.99 })
      await button(page, '开始队列导出').click()
      await expect(page.locator('.queue-status')).toHaveText(/已完成|失败/, { timeout: 60000 })
      await expect(page.locator('.queue-item')).toContainText('已完成')
      const file = await page.locator('.queue-item strong').getAttribute('title')
      const [video] = JSON.parse(media(['-show_streams', '-of', 'json', file!], 'ffprobe')).streams
      expect(video).toMatchObject({ codec_name: codec, pix_fmt: 'yuv420p10le', width: 1280, height: 720, nb_frames: '90' })
      await button(page, '清除已完成').click()
    }
    expect(await readdir(folder)).toHaveLength(2)
  } finally {
    await app.close()
  }
})

test('queue pauses, cancels, retries, and keeps existing exports with the same scene name', async ({}, info) => {
  const dir = info.outputPath('export-queue')
  const outDir = join(dir, 'exports')
  await mkdir(outDir, { recursive: true })
  const sentinel = join(outDir, '主场景.mp4')
  await writeFile(sentinel, 'ORIGINAL_SAFE_CONTENT')
  const vid = join(dir, 'short.mp4')
  media([
    '-y',
    '-f', 'lavfi', '-i', 'color=blue:s=640x360:r=24:d=1.5',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1.5',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    vid,
  ])

  const { app, page } = await launch(dir)
  try {
    await button(page, '项目设置').click()
    await page.getByLabel('画布比例与分辨率').selectOption('16:9-720')
    await page.getByLabel('帧率').selectOption('24')
    await button(page, '保存设置').click()

    await loadAssets(app, page, [vid])
    await button(page, '添加 short.mp4').click()

    // Create a second scene with content
    await page.getByLabel('场景').selectOption('new')
    await button(page, '添加 short.mp4').click()

    // Mock exportFolder dialog to return outDir
    await app.evaluate(({ dialog }, targetDir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetDir] })
    }, outDir)

    await button(page, '导出').click()
    const summary = page.getByLabel('导出摘要')
    await expect(summary).toContainText('预估输出与临时空间')
    await expect(page.locator('.disk-estimate')).toContainText('可用空间')

    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('24')
    await page.getByLabel('硬件加速').setChecked(false)
    const bitrate = page.getByLabel('码率 (Mbps)')
    await bitrate.fill('1.5')
    await expect(button(page, '开始导出')).toBeDisabled()
    await expect(button(page, '加入队列')).toBeDisabled()
    await bitrate.fill('8')
    await expect(summary).toContainText('预计成片 1.5 MB')

    // Switch to Export Queue tab, enqueue all scenes, pick folder, run queue
    await page.getByRole('tab', { name: /导出队列/ }).click()
    await expect(summary).toContainText('预计成片 0 B')
    await button(page, '全部场景入队').click()
    await expect(page.locator('.queue-item')).toHaveCount(2)
    await expect(summary).toContainText('预计成片 2.9 MB')
    await expect(summary).toContainText('00:00:03:00')
    await bitrate.fill('0')
    await expect(button(page, '开始队列导出')).toBeDisabled()
    await bitrate.fill('8')
    await button(page, '选择目录').click()
    await expect(page.locator('.disk-estimate .truncate')).toHaveAttribute('title', outDir)
    await page.getByRole('tab', { name: '单场景导出' }).click()
    await expect(page.locator('.disk-estimate')).toContainText('默认目录')
    await expect(page.locator('.disk-estimate')).toContainText('可用空间')
    await expect(page.locator('.disk-estimate .truncate')).not.toHaveAttribute('title', outDir)
    await page.getByRole('tab', { name: /导出队列/ }).click()
    await button(page, '开始队列导出').click()
    await expect(page.locator('.queue-status.running')).toHaveCount(1)
    await button(page, '暂停队列').click()
    await expect(page.locator('.queue-status.succeeded')).toHaveCount(1, { timeout: 90000 })
    await expect(page.locator('.queue-status.queued')).toHaveCount(1)
    await expect(summary).toContainText('预计成片 1.5 MB')
    await button(page, '继续队列').click()
    await expect(page.locator('.queue-status.running')).toHaveCount(1)
    await button(page, '取消当前').click()
    await expect(page.locator('.queue-status.cancelled')).toHaveCount(1)
    await expect(summary).toContainText('预计成片 0 B')
    await expect(page.locator('.modal').getByRole('button', { name: '打开目录' })).toBeVisible()
    await button(page, '清除已完成').click()
    await expect(page.locator('.queue-item')).toHaveCount(1)
    await button(page, '重试失败项').click()
    await expect(page.locator('.queue-status.succeeded')).toHaveCount(1, { timeout: 90000 })
    expect(await readFile(sentinel, 'utf8')).toBe('ORIGINAL_SAFE_CONTENT')
    expect((await readdir(outDir)).sort()).toEqual(['主场景.mp4', '主场景 (2).mp4', '场景 2.mp4'].sort())
    for (const name of ['主场景 (2).mp4', '场景 2.mp4']) {
      const probe = media(['-show_streams', '-of', 'json', join(outDir, name)], 'ffprobe')
      expect(JSON.parse(probe).streams).toContainEqual(expect.objectContaining({ codec_name: 'h264', height: 720 }))
    }
    await button(page, '清除已完成').click()
    await expect(page.locator('.queue-item')).toHaveCount(0)
    await button(page, '关闭').click()
  } finally {
    await app.close()
  }
})
