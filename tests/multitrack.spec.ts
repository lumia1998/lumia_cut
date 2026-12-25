import { expect, test } from '@playwright/test'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { button, launch, loadAssets, media, selectOutput, verifyExport } from './helpers'

function rgb(file: string, x: number, y: number) {
  const pixel = execFileSync(
    resolve('vendor/bin/ffmpeg.exe'),
    [
      '-v',
      'error',
      '-ss',
      '0.2',
      '-i',
      file,
      '-frames:v',
      '1',
      '-vf',
      'crop=2:2:' + x + ':' + y,
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { windowsHide: true, timeout: 10000 },
  )
  return { red: pixel[0], blue: pixel[2] }
}
function energy(file: string) {
  const pcm = execFileSync(
    resolve('vendor/bin/ffmpeg.exe'),
    ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-f', 'f32le', 'pipe:1'],
    { windowsHide: true, timeout: 10000 },
  )
  let sum = 0
  for (let i = 0; i < pcm.length; i += 4) sum += pcm.readFloatLE(i) ** 2
  return sum
}

test('two video layers, two synchronized audio tracks, independent visibility and mute', async ({}, info) => {
  const dir = info.outputPath('project')
  const { app, page } = await launch(dir)
  try {
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true),
    )
    const video = (color: string) => {
      const file = join(dir, color + '.mp4')
      media(['-y', '-f', 'lavfi', '-i', 'color=' + color + ':s=640x360:r=60:d=2', '-c:v', 'libx264', file])
      return file
    }
    const localClick = join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'Media',
      'Windows Navigation Start.wav',
    )
    const wav = join(dir, '本地音频.wav')
    const hasClick = existsSync(localClick)
    if (hasClick) {
      // Pad an existing Windows UI click. Keep the test window muted.
      media([
        '-y',
        '-i',
        localClick,
        '-af',
        'volume=0.25,adelay=250:all=1,apad=whole_dur=2',
        '-t',
        '2',
        wav,
      ])
    } else media(['-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '2', wav])
    await loadAssets(app, page, [video('red'), video('blue'), wav])
    await button(page, '添加 red.mp4').click()
    await expect(page.locator('video')).toHaveJSProperty('readyState', 4)
    await button(page, '添加 blue.mp4').dragTo(page.locator('.track-space.above'), {
      targetPosition: { x: 118, y: 15 },
    })
    await expect(page.locator('.lane.video')).toHaveCount(2)
    await page.getByLabel('缩放', { exact: true }).fill('50')
    for (let index = 0; index < 2; index++) {
      await button(page, '添加 本地音频.wav').dragTo(page.locator('.track-space.below'), {
        targetPosition: { x: 118, y: 13 },
      })
      await expect(page.locator('.lane.audio')).toHaveCount(index + 1)
    }
    await page.getByLabel('音量', { exact: true }).fill('50')
    await expect(page.locator('.lane.video .clip')).toHaveCount(2)
    await expect(page.locator('.lane.audio .clip')).toHaveCount(2)
    await expect(page.locator('video')).toHaveCount(2)
    await expect(page.locator('audio')).toHaveCount(2)
    await button(page, '播放').click()
    await expect
      .poll(() =>
        page
          .locator('video,audio')
          .evaluateAll((nodes) =>
            nodes.every(
              (el) => !(el as HTMLMediaElement).paused && (el as HTMLMediaElement).currentTime > 0.1,
            ),
          ),
      )
      .toBe(true)
    await button(page, '暂停').click()
    await page.screenshot({ path: info.outputPath('multitrack.png') })
    const render = async (name: string) => {
      const file = join(dir, name + '.mp4')
      await selectOutput(app, file)
      await button(page, 'Export').click()
      await page.getByLabel('硬件加速').uncheck()
      await page.getByLabel('分辨率').selectOption('720')
      await button(page, '开始导出').click()
      await verifyExport(page)
      return file
    }
    const both = await render('both')
    expect(rgb(both, 10, 10).red).toBeGreaterThan(240)
    expect(rgb(both, 640, 360).blue).toBeGreaterThan(240)
    const upper = page.getByRole('group', { name: '画面 2' })
    await upper.getByRole('button', { name: '隐藏轨道' }).click()
    const second = page.getByRole('group', { name: '音频 2' })
    await second.getByRole('button', { name: '静音' }).click()
    await expect(page.locator('video')).toHaveCount(1)
    const single = await render('single')
    expect(rgb(single, 640, 360).red).toBeGreaterThan(240)
    if (hasClick) {
      const ratio = Math.sqrt(energy(both) / energy(single))
      console.log('mixed/single RMS', ratio)
      expect(ratio).toBeGreaterThan(1.42)
      expect(ratio).toBeLessThan(1.58)
    } else expect(energy(both)).toBe(0)
  } finally {
    await app.close()
  }
})
