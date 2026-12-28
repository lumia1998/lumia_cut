import { expect, test } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { SECOND, snapFrame } from '../packages/core-schema/src/time'
import { button, launch, loadAssets, media } from './helpers'

function makeCamera(dir: string, name: string, color: string, freq: number, delayMs?: number) {
  const file = join(dir, name)
  const tone = 'sine=frequency=' + freq + ':sample_rate=48000:duration='
  const sound = delayMs === undefined ? tone + '4' : tone + '0.7,adelay=' + delayMs + ':all=1,apad=whole_dur=4'
  media([
    '-y',
    '-f', 'lavfi', '-i', `color=${color}:s=640x360:r=24:d=4`,
    '-f', 'lavfi', '-i', sound,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    file,
  ])
  return file
}

test('negative camera sync and a fixed camera soundtrack survive switching, undo and reopen', async ({}, info) => {
  const dir = info.outputPath('camera-sound')
  await mkdir(dir, { recursive: true })
  const first = makeCamera(dir, 'late.mp4', 'red', 440, 1400)
  const second = makeCamera(dir, 'early.mp4', 'blue', 520, 400)
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [first, second])
    await button(page, '创作工作台').click()
    const offset = page.getByLabel('机位 2 同步偏移')
    await button(page, '波形自动同步').click()
    await expect(page.locator('.toast').last()).toContainText('自动同步 1 路')
    expect(Math.abs(Number(await offset.inputValue()) + 1000)).toBeLessThan(45)

    await offset.fill('')
    await offset.pressSequentially('-800')
    await offset.press('Enter')
    expect(Math.abs(Number(await offset.inputValue()) + 800)).toBeLessThan(22)
    await page.getByLabel('多机位主音轨').selectOption({ label: '机位 2 原声：early.mp4' })
    const monitors = page.locator('.multicam-monitor video')
    await expect(monitors.nth(0)).toHaveJSProperty('muted', true)
    await expect(monitors.nth(1)).toHaveJSProperty('muted', false)
    const scrub = page.getByLabel('多机位预览时间')
    await scrub.fill(String(SECOND))
    await scrub.blur()
    await page.keyboard.press('2')
    await expect(monitors.nth(1)).toHaveJSProperty('muted', false)
    const failExtraction = await app.evaluateHandle(({ BrowserWindow }) => {
      const ipc = BrowserWindow.getAllWindows()[0].webContents.ipc
      let release!: () => void
      const wait = new Promise<void>((resolve) => { release = resolve })
      ipc.handleOnce('lumia:studio', async () => {
        await wait
        throw Error('模拟原声提取失败')
      })
      return release
    })
    await button(page, '生成可编辑多机位时间线').click()
    await expect(page.getByRole('tab', { name: '智能配音' })).toBeDisabled()
    await expect(button(page, '关闭')).toBeDisabled()
    await page.keyboard.press('Escape')
    await failExtraction.evaluate((release) => release())
    await expect(page.locator('.modal .toast')).toContainText('模拟原声提取失败')
    await expect(page.locator('.prod-chip')).toContainText('机位 2')
    await expect(button(page, '关闭')).toBeEnabled()
    await button(page, '生成可编辑多机位时间线').click()
    await expect(page.locator('.clip.audio')).toHaveCount(1)
    await page.keyboard.press('Control+z')
    await expect(page.locator('.asset')).toHaveCount(2)
    await expect(page.locator('.clip.video')).toHaveCount(0)
    await page.keyboard.press('Control+y')
    await expect(page.locator('.clip.video')).toHaveCount(2)
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    await page.reload()
    await expect(page.locator('.clip.audio')).toHaveCount(1)
    const project = await page.evaluate(async () => (await window.lumia.open()).project)
    const [a, b] = project.tracks.main.clips
    const audio = project.tracks.audio[0].clips[0]
    expect(a.in).toBe(snapFrame(0.8 * SECOND, project.fps))
    expect(b.in).toBe(a.end)
    expect(audio).toMatchObject({ in: 0, start: 0, end: b.end, out: b.end })
    expect([a.transform.volume, b.transform.volume]).toEqual([0, 0])
  } finally {
    await app.close()
  }
})

test('multicam workflow: multi-angle preview, sync offset, master audio, keyboard switching, and editable scene generation', async ({}, info) => {
  const dir = info.outputPath('multicam')
  await mkdir(dir, { recursive: true })
  const cam1 = makeCamera(dir, 'cam-a.mp4', 'red', 440)
  const cam2 = makeCamera(dir, 'cam-b.mp4', 'blue', 440)
  const master = join(dir, 'master.wav')
  media(['-y', '-f', 'lavfi', '-i', 'sine=frequency=520:sample_rate=48000:duration=4', master])

  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [cam1, cam2, master])
    await button(page, '创作工作台').click()
    await expect(page.locator('.modal')).toContainText('专业创作工作台')

    // Verify both angle monitors render
    await expect(page.locator('.multicam-tile')).toHaveCount(2)

    // Adjust sync offset on camera 2
    const offsetInput = page.getByLabel('机位 2 同步偏移')
    await offsetInput.fill('80')

    // Select external master audio track
    await page.getByLabel('多机位主音轨').selectOption({ label: '独立音频：master.wav' })

    // Scrub forward and switch camera using hotkey "2"
    const scrubber = page.getByLabel('多机位预览时间')
    await scrubber.fill(String(120000 * 2))
    await scrubber.blur()
    await page.keyboard.press('2')
    await expect(page.locator('.prod-chip')).toHaveCount(1)
    await expect(page.locator('.prod-chip')).toContainText('机位 2')

    const savedOffset = await offsetInput.inputValue()
    const masterAudio = page.locator('.prod-transport audio')
    const oldAudio = await masterAudio.evaluateHandle((audio: HTMLAudioElement) => audio)
    await button(page, '同步播放').click()
    await expect(masterAudio).toHaveJSProperty('paused', false)
    await page.getByRole('tab', { name: '模板工程' }).click()
    await expect(page.locator('.multicam-monitor video, .prod-transport audio')).toHaveCount(0)
    await expect.poll(() => oldAudio.evaluate((audio) => audio.paused)).toBe(true)
    await oldAudio.dispose()
    await page.keyboard.press('1')
    await page.getByRole('tab', { name: '多机位剪辑' }).click()
    await expect(button(page, '同步播放')).toBeVisible()
    await expect(page.locator('.prod-chip')).toHaveCount(1)
    await expect(page.locator('.prod-chip')).toContainText('机位 2')
    await expect(offsetInput).toHaveValue(savedOffset)
    await expect(masterAudio).toHaveJSProperty('paused', true)
    const position = Number(await scrubber.inputValue()) / SECOND
    expect(position).toBeGreaterThanOrEqual(2)
    await expect.poll(() => masterAudio.evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeCloseTo(position, 2)

    // Generate editable multicam timeline scene
    await button(page, '生成可编辑多机位时间线').click()
    await expect(page.locator('.modal')).toBeHidden()
    await expect(page.locator('.clip.video')).toHaveCount(2)
    await expect(page.locator('.clip.audio')).toHaveCount(1)

    // Verify generated scene is saved and editable
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const proj = await page.evaluate(async () => (await window.lumia.open()).project)
    expect(proj.sceneName).toContain('多机位')
    expect(proj.tracks.main.clips).toHaveLength(2)
    expect(proj.tracks.main.clips.every((c) => c.transform.volume === 0)).toBe(true)
    expect(proj.tracks.audio).toHaveLength(1)
  } finally {
    await app.close()
  }
})
