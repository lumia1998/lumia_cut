import { expect, test } from '@playwright/test'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { button, launch, media, selectOutput, verifyExport } from './helpers'

test('import a sticker directly, export the title on its own as RGBA and ProRes 4444', async ({}, info) => {
  const directory = info.outputPath('transparent')
  await mkdir(directory, { recursive: true })
  const filePath = join(directory, 'local.png')
  media(['-y', '-f', 'lavfi', '-i', 'color=red@0.5:s=90x90,format=rgba', '-frames:v', '1', filePath])
  const { app, page } = await launch(join(directory, 'profile'))
  try {
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, filePath)
    await button(page, '项目设置').click()
    await page.getByLabel('画布比例与分辨率').selectOption('16:9-720')
    await page.getByLabel('帧率').selectOption('24')
    await button(page, '保存设置').click()
    await button(page, '特效与贴纸').click()
    await button(page, '导入贴纸').click()
    await expect(page.locator('.clip.image')).toHaveCount(1)
    await expect(page.getByLabel('缩放', { exact: true })).toHaveValue('32')
    await button(page, '旋入花字').click()
    await page.getByLabel('幅度', { exact: true }).fill('120')
    await page.locator('.ruler-hit').click({ position: { x: 84, y: 12 } })
    const player = page.locator('hyperframes-player')
    await expect(player).toHaveJSProperty('ready', true, { timeout: 15000 })
    await player.evaluate((el) => {
      ;(el as HTMLElement & { __kept?: boolean }).__kept = true
    })
    const box = await page.getByLabel('幅度', { exact: true }).boundingBox()
    if (!box) throw new Error('missing strength slider')
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.85, box.y + box.height / 2, { steps: 4 })
    expect(await player.evaluate((el) => (el as HTMLElement & { __kept?: boolean }).__kept)).toBe(true)
    await page.mouse.up()
    await expect
      .poll(() => player.evaluate((el) => (el as HTMLElement & { __kept?: boolean }).__kept))
      .toBeUndefined()
    await expect(player).toHaveJSProperty('ready', true, { timeout: 15000 })
    await page.screenshot({ path: info.outputPath('motion-panel.png') })
    for (const ext of ['png', 'mov']) {
      const file = join(directory, 'layer.' + ext)
      await selectOutput(app, file)
      await button(page, '透明 ' + ext.toUpperCase()).click()
      await verifyExport(page)
      const [video] = JSON.parse(media(['-show_streams', '-of', 'json', file], 'ffprobe')).streams
      expect(video.pix_fmt).toMatch(ext === 'mov' ? /^yuva444/ : /^rgba/)
      expect(video.width).toBe(1280)
      if (ext === 'mov') {
        expect(video.nb_frames).toBe('72')
        expect(video.codec_name).toBe('prores')
      }
      const values = media([
        '-ss',
        ext === 'mov' ? '1' : '0',
        '-i',
        file,
        '-vf',
        'alphaextract,format=yuv420p,signalstats,metadata=print:file=-',
        '-frames:v',
        '1',
        '-f',
        'null',
        '-',
      ])
      const min = Number(values.match(/YMIN=(\d+)/)?.[1])
      const max = Number(values.match(/YMAX=(\d+)/)?.[1])
      console.log(ext, video.pix_fmt, min, max)
      expect(min).toBeLessThan(20)
      expect(max).toBeGreaterThan(230)
    }
  } finally {
    await app.close()
  }
})
