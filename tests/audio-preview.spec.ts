import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { button, launch, loadAssets, media, selectOutput, verifyExport } from './helpers'

// Tap the last connection to the speakers, after clip effects, gain and balance.
// The test window is muted downstream of Web Audio.
function monitorPreview(page: Page) {
  return page.evaluateHandle(() => {
    const samples = new Float32Array(8192)
    let meters: AnalyserNode[] = []
    AudioNode.prototype.connect = new Proxy(AudioNode.prototype.connect, {
      apply(connect, node: AudioNode, args) {
        if (args[0] === node.context.destination) {
          const split = node.context.createChannelSplitter(2)
          node.connect(split)
          meters = [0, 1].map((channel) => {
            const meter = node.context.createAnalyser()
            meter.fftSize = samples.length
            split.connect(meter, channel)
            return meter
          })
        }
        return Reflect.apply(connect, node, args)
      },
    })
    return (pitch: boolean) => {
      const result = meters.map((meter) => {
        meter.getFloatTimeDomainData(samples)
        let energy = 0
        for (const sample of samples) energy += sample * sample
        return Math.sqrt(energy / samples.length)
      })
      if (pitch) {
        meters[0].getFloatTimeDomainData(samples)
        for (const hz of [1380, 620]) {
          const step = 2 * Math.PI * hz / meters[0].context.sampleRate
          let re = 0
          let im = 0
          for (let i = 0; i < samples.length; i++) {
            re += samples[i] * Math.cos(step * i)
            im += samples[i] * Math.sin(step * i)
          }
          result.push(2 * Math.hypot(re, im) / samples.length)
        }
      }
      return result
    }
  })
}

function exportRms(file: string) {
  const streams = JSON.parse(media(['-select_streams', 'a:0', '-show_streams', '-of', 'json', file], 'ffprobe')).streams
  expect(streams).toMatchObject([{ codec_name: 'aac', channels: 2 }])
  const pcm = execFileSync(resolve('vendor/bin/ffmpeg.exe'), [
    '-v', 'error', '-ss', '1', '-i', file, '-t', '0.5', '-map', '0:a:0', '-f', 'f32le', 'pipe:1',
  ], { windowsHide: true, timeout: 10000 })
  const frames = pcm.length / 8
  expect(frames).toBeGreaterThan(20000)
  const energy = [0, 0]
  for (let offset = 0; offset < pcm.length; offset += 8) {
    energy[0] += pcm.readFloatLE(offset) ** 2
    energy[1] += pcm.readFloatLE(offset + 4) ** 2
  }
  return energy.map((sum) => Math.sqrt(sum / frames))
}

const tone = '0.125*sin(2*PI*500*t)'
const left = 0.125 * Math.SQRT1_2
const right = 0.05 * Math.SQRT1_2
const mono = left * Math.SQRT1_2

for (const sample of [
  { name: 'mono', wave: tone, left: mono, right: mono, mix: mono },
  // Distinct frequencies and amplitudes expose swapped, summed and duplicated channels.
  { name: 'stereo', wave: tone + '|0.05*sin(2*PI*1000*t)', left, right, mix: Math.hypot(left, right) / 2 },
  { name: '44.1 kHz effects', wave: '0.4*sin(2*PI*1000*t)|0.002*sin(2*PI*3000*t)', rate: 44100 },
]) {
  test(sample.name + ' preview and AAC export agree on each output channel', async ({}, info) => {
    const dir = info.outputPath('project')
    const { app, page } = await launch(dir)
    try {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true))
      const probe = await monitorPreview(page)
      const wav = join(dir, 'tone.wav')
      media(['-y', '-f', 'lavfi', '-i', 'aevalsrc=' + sample.wave + ':s=' + (sample.rate ?? 48000) + ':d=3', '-c:a', 'pcm_s16le', wav])
      await loadAssets(app, page, [wav])
      await button(page, '添加 tone.wav').click()
      const fill = page.getByLabel('声道填充')
      await expect(fill).toHaveValue('stereo')

      const check = (label: string, expectedLeft: number, expectedRight: number) => test.step(label, async () => {
        const audio = page.locator('.preview audio')
        await expect(audio).toHaveJSProperty('readyState', 4)
        await expect.poll(() => audio.evaluate((node: HTMLAudioElement) => node.currentTime)).toBeLessThan(0.01)
        await button(page, '播放').click()
        // Sample three windows so one buffered seek or audio callback underrun
        // cannot turn an otherwise steady tone into a false channel imbalance.
        const windows: number[][] = []
        for (const time of [0.8, 1.0, 1.2]) {
          await page.waitForFunction((at) => {
            const el = document.querySelector<HTMLAudioElement>('.preview audio')
            return el && !el.paused && !el.seeking && el.currentTime >= at
          }, time, { timeout: 8000 })
          const pair = await probe.evaluate((read, pitch) => read(pitch), label === 'chipmunk')
          expect(pair).toHaveLength(label === 'chipmunk' ? 4 : 2)
          windows.push(pair)
        }
        const preview = windows[0].map((_, channel) => windows.map((pair) => pair[channel]).sort((a, b) => a - b)[1])
        await button(page, '暂停').click()
        await page.keyboard.press('Home')

        const file = join(dir, label + '.mp4')
        await selectOutput(app, file)
        await button(page, '导出').click()
        await page.getByLabel('硬件加速').uncheck()
        await page.getByLabel('分辨率').selectOption('720')
        await page.getByLabel('帧率').selectOption('30')
        await page.getByLabel('AAC 音频').check()
        await button(page, '开始导出').click()
        await verifyExport(page)
        const exported = exportRms(file)
        console.log(sample.name, label, { preview, exported })
        if (label === 'chipmunk') {
          expect(preview[2], '1.38x tone').toBeGreaterThan(0.34)
          expect(preview[3], 'opposite-pitch image').toBeLessThan(0.02)
        }
        // Allow AAC quantization and a partial cycle in the analyser window.
        for (const [channel, expected] of [expectedLeft, expectedRight].entries()) {
          const tolerance = Math.max(label === 'denoise' ? 0.00025 : 0.001, expected * 0.06)
          expect(Math.abs(preview[channel] - expected), 'preview channel ' + channel).toBeLessThan(tolerance)
          expect(Math.abs(exported[channel] - expected), 'export channel ' + channel).toBeLessThan(tolerance)
          expect(Math.abs(preview[channel] - exported[channel]), 'RMS delta channel ' + channel).toBeLessThan(tolerance)
        }
      })

      if (sample.rate !== undefined) {
        // The quiet 3 kHz tone isolates spectral attenuation from a low-pass filter.
        const noise = page.getByLabel('音频智能降噪', { exact: false })
        await noise.check()
        await check('denoise', 0.28283, 0.000112)
        await noise.uncheck()
        const loudness = page.getByLabel('响度统一', { exact: false })
        await loudness.check()
        await check('loudnorm', 0.15886, 0.000794)
        await loudness.uncheck()
        await page.locator('details summary', { hasText: '3段均衡器' }).click()
        const ratio = page.getByLabel('压缩比', { exact: true })
        const limit = page.getByLabel('限制阈值', { exact: true })
        await ratio.fill('4')
        await check('compression', 0.17872, 0.000894)
        await ratio.fill('1')
        await limit.fill('-18')
        await check('limiter', 0.08902, 0.000445)
        await limit.fill('0')
        await page.getByLabel('趣味变声与人声增强').selectOption('chipmunk')
        await check('chipmunk', 0.28268, 0.001412)
        return
      }
      await check('default', sample.left, sample.right)
      await fill.selectOption('left')
      await check('fill-left', sample.left, sample.left)
      await fill.selectOption('right')
      await check('fill-right', sample.right, sample.right)
      await fill.selectOption('mono')
      await check('mix', sample.mix, sample.mix)
      await fill.selectOption('stereo')
      if (sample.name === 'mono') {
        // Both 180 ms and 320 ms delays are whole cycles of the 500 Hz test tone.
        await page.getByLabel('趣味变声与人声增强').selectOption('echo')
        await check('echo', mono * 1.125, mono * 1.125)
      } else {
        await button(page, '多轨音频混音台').click()
        const pan = page.getByLabel('音频 1声相')
        await pan.fill('-100')
        await check('pan-left', left, 0)
        await pan.fill('50')
        await fill.selectOption('left')
        await check('fill-left-pan-right', left / 2, left)
      }
    } finally {
      await app.close()
    }
  })
}
