import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { button, launch, media, loadAssets, selectOutput, verifyExport } from './helpers'

for (const rate of [30, 60])
  test('4K' + rate + ' source plays from a 1080p proxy and exports from the original', async ({}, info) => {
    test.setTimeout(200000)
    const dir = info.outputPath('uhd')
    await mkdir(dir, { recursive: true })
    const source = join(dir, 'Original.mp4')
    media([
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=3840x2160:rate=' + rate + ':duration=4',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo:d=4',
      '-c:v',
      'libx264',
      '-threads',
      '6',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      source,
    ])
    const { app, page } = await launch(join(dir, 'profile'))
    try {
      await button(page, '项目设置').click()
      await page.getByLabel('画布比例与分辨率').selectOption('16:9-4k')
      await page.getByLabel('帧率').selectOption(String(rate))
      await page.getByLabel('新导入素材的代理').selectOption('1080')
      await button(page, '保存设置').click()
      await loadAssets(app, page, [source])
      await button(page, '添加 Original.mp4').click()
      await expect(page.locator('video')).toHaveJSProperty('videoWidth', 1920)
      await expect(page.locator('video')).toHaveJSProperty('videoHeight', 1080)
      await button(page, '播放').click()
      await expect
        .poll(() => page.locator('video').evaluate((el) => (el as HTMLVideoElement).currentTime))
        .toBeGreaterThan(0.25)
      const sample = await page.locator('video').evaluate(async (el) => {
        const video = el as HTMLVideoElement
        const start = video.getVideoPlaybackQuality()
        const clock = performance.now()
        await new Promise((done) => setTimeout(done, 2500))
        const elapsed = performance.now() - clock
        const end = video.getVideoPlaybackQuality()
        const frames = end.totalVideoFrames - start.totalVideoFrames
        const dropped = end.droppedVideoFrames - start.droppedVideoFrames
        return { frames, dropped, fps: ((frames - dropped) * 1000) / elapsed }
      })
      console.log('4K' + rate + ' proxy', sample)
      expect(sample.frames).toBeGreaterThan(rate * 2)
      await button(page, '暂停').click()
      const outputs = rate === 30 ? ['h264', 'hevc', 'hevc-software'] : ['h264']
      for (const mode of outputs) {
        const codec = mode.split('-')[0]
        const file = join(dir, mode + '.mp4')
        await selectOutput(app, file)
        await button(page, '导出').click()
        await expect(page.getByLabel('分辨率')).toHaveValue('2160')
        await page.getByLabel('编码格式').selectOption(codec)
        await page.getByLabel('硬件加速').setChecked(!mode.endsWith('software'))
        const started = Date.now()
        await button(page, '开始导出').click()
        await verifyExport(page)
        const [v, a] = JSON.parse(media(['-show_streams', '-of', 'json', file], 'ffprobe')).streams
        expect(v.codec_name).toBe(codec)
        expect([v.width, v.height, v.nb_frames, v.avg_frame_rate]).toEqual([
          3840,
          2160,
          String(4 * rate),
          rate + '/1',
        ])
        expect(Math.abs(+a.duration - +v.duration)).toBeLessThanOrEqual(1 / rate)
        console.log(
          v.tags.encoder,
          v.width,
          v.height,
          v.nb_frames,
          v.duration,
          a.duration,
          Date.now() - started,
        )
      }
    } finally {
      await app.close()
    }
  })
