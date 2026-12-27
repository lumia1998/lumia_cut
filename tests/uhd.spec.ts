import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { button, launch, media, loadAssets, selectOutput, verifyExport } from './helpers'

test('AV1 and HEVC 10-bit exports retain the requested format, including across codec changes', async ({}, info) => {
  const dir = info.outputPath('ten-bit')
  await mkdir(dir, { recursive: true })
  const source = join(dir, 'ramp.mkv')
  media(['-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=1,format=yuv420p10le', '-c:v', 'ffv1', source])
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [source])
    await button(page, '添加 ramp.mkv').click()
    await page.setViewportSize({ width: 1090, height: 720 })
    for (const [codec, depth, hardware] of [
      ['av1', 10, true], ['hevc', 10, true], ['av1', 10, false], ['h264', 8, true], ['av1', 8, true],
    ] as const) {
      const file = join(dir, [codec, depth, hardware].join('-') + '.mp4')
      await selectOutput(app, file)
      await button(page, '导出').click()
      await page.getByLabel('编码格式').selectOption(codec)
      const depthSelect = page.getByLabel('编码位深')
      if (depth === 10) await depthSelect.selectOption('10')
      else if (codec === 'h264') await expect(depthSelect).toHaveCount(0)
      else await expect(depthSelect).toHaveValue('8')
      await page.getByLabel('分辨率').selectOption('720')
      await page.getByLabel('帧率').selectOption('30')
      await page.getByLabel('硬件加速').setChecked(hardware)
      await page.getByLabel('AAC 音频').uncheck()
      await button(page, '开始导出').click()
      await verifyExport(page)
      const [video] = JSON.parse(media(['-show_streams', '-of', 'json', file], 'ffprobe')).streams
      expect(video).toMatchObject({
        codec_name: codec, pix_fmt: depth === 10 ? 'yuv420p10le' : 'yuv420p', nb_frames: '30', width: 1280, height: 720,
      })
      console.log(codec, depth, hardware, video.tags.encoder, video.pix_fmt)
    }
  } finally {
    await app.close()
  }
})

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
