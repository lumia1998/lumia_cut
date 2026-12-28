import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { MediaAsset, Project } from '../packages/core-schema/src'
import { frame, SECOND } from '../packages/core-schema/src/time'
import { button, launch, loadAssets, media } from './helpers'

const flags = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']

async function microphone(page: Page) {
  return page.evaluateHandle(() => {
    const device = {
      mode: 'ready',
      tracks: [] as MediaStreamTrack[],
      grant: undefined as (() => void) | undefined,
    }
    // A continuous, inaudible test input makes both the meter and the saved waveform deterministic.
    navigator.mediaDevices.getUserMedia = async () => {
      if (device.mode === 'deny') throw new DOMException('Denied', 'NotAllowedError')
      const context = new AudioContext()
      const oscillator = context.createOscillator()
      const output = context.createMediaStreamDestination()
      oscillator.connect(output)
      oscillator.start()
      await context.resume()
      const track = output.stream.getAudioTracks()[0]
      const stop = track.stop.bind(track)
      track.stop = () => {
        stop()
        void context.close()
      }
      device.tracks.push(track)
      if (device.mode === 'wait') await new Promise<void>((resolve) => { device.grant = resolve })
      return output.stream
    }
    return device
  })
}

async function currentFolder(profile: string) {
  const root = join(profile, 'lumiacut')
  const id = (await readFile(join(root, 'current'), 'utf8')).trim()
  return join(root, 'projects', id)
}

async function savedProject(page: Page, profile: string): Promise<Project> {
  await page.keyboard.press('Control+s')
  await expect(page.locator('.save')).toContainText('已保存', { timeout: 10000 })
  return JSON.parse(await readFile(join(await currentFolder(profile), 'project.json'), 'utf8'))
}

// Intercept one request, replay it through the real preload and main process, then
// hold only the reply. This leaves a real encoded file awaiting UI confirmation.
async function holdAudioReply(
  app: ElectronApplication,
  page: Page,
  method: 'saveVoiceover' | 'synthesizeSpeech',
  trigger: () => Promise<void>,
) {
  const gate = await app.evaluateHandle(({ BrowserWindow }, method) => {
    const ipc = BrowserWindow.getAllWindows()[0].webContents.ipc
    const channel = 'lumia:' + method
    const pending = {
      args: undefined as unknown[] | undefined,
      release: undefined as ((asset: MediaAsset) => void) | undefined,
    }
    ipc.handle(channel, (_event, ...args) => {
      ipc.removeHandler(channel)
      if (method === 'saveVoiceover') args[2] = Array.from(args[2])
      pending.args = args
      return new Promise<MediaAsset>((resolve) => { pending.release = resolve })
    })
    return pending
  }, method)
  await trigger()
  await expect.poll(() => gate.evaluate((g) => !!g.release), { timeout: 10000 }).toBe(true)
  const args = await gate.evaluate((g) => g.args!)
  const asset = await page.evaluate(({ method, args }) => {
    if (method === 'saveVoiceover') {
      args[2] = new Uint8Array(args[2] as number[])
      return window.lumia.saveVoiceover(...args as Parameters<typeof window.lumia.saveVoiceover>)
    }
    return window.lumia.synthesizeSpeech(...args as Parameters<typeof window.lumia.synthesizeSpeech>)
  }, { method, args })
  return async () => {
    await gate.evaluate((g, result) => g.release!(result), asset)
    await gate.dispose()
  }
}

test('saving a voiceover survives library navigation, same-scene edits and the project picker', async ({}, info) => {
  const profile = info.outputPath('saving')
  const { app, page } = await launch(profile, flags)
  try {
    const mic = await microphone(page)
    await button(page, '音效与 BGM').click()
    await button(page, '录制旁白').click()
    await expect(page.locator('.voiceover')).toContainText('00:01', { timeout: 10000 })
    const release = await holdAudioReply(app, page, 'saveVoiceover', () => button(page, '停止录制').click())
    expect(await mic.evaluate((d) => d.tracks[0].readyState)).toBe('ended')
    await button(page, '素材与抓片').click()
    await button(page, '添加文字').click()
    await button(page, '音效与 BGM').click()
    await expect(page.locator('.voiceover')).toContainText('正在保存旁白')
    await expect(button(page, '录制旁白')).toHaveCount(0)
    await button(page, '素材与抓片').click()
    await button(page, '项目草稿箱').click()
    const picker = page.getByRole('dialog', { name: '项目草稿箱' })
    await expect(picker).toBeVisible()
    await release()
    await expect(page.locator('.lane.audio .clip')).toHaveCount(1)
    await picker.getByRole('button', { name: '关闭', exact: true }).click()
    const project = await savedProject(page, profile)
    expect(project.tracks.overlay.flatMap((lane) => lane.clips)).toHaveLength(1)
    expect(project.tracks.audio[0].clips[0]).toMatchObject({ assetId: project.assets[0].id, start: 0 })
    expect(await readdir(join(await currentFolder(profile), 'media'))).toEqual([project.assets[0].name])
    await page.reload()
    await expect(page.locator('.lane.audio .clip')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('cancelling a pending voiceover or switching projects or scenes discards late replies', async ({}, info) => {
  const profile = info.outputPath('discard')
  const { app, page } = await launch(profile, flags)
  try {
    const mic = await microphone(page)
    await button(page, '音效与 BGM').click()
    for (const action of ['cancel', 'project', 'scene']) {
      const folder = await currentFolder(profile)
      await button(page, '录制旁白').click()
      await expect(page.locator('.voiceover')).toContainText('00:01', { timeout: 10000 })
      const release = await holdAudioReply(app, page, 'saveVoiceover', () => button(page, '停止录制').click())
      expect(await readdir(join(folder, 'media'))).toHaveLength(1)
      expect(await mic.evaluate((d) => d.tracks.at(-1)?.readyState)).toBe('ended')
      if (action === 'cancel') {
        await button(page, '素材与抓片').click()
        await button(page, '音效与 BGM').click()
        await button(page, '取消录制').click()
      } else if (action === 'project') {
        await button(page, '项目草稿箱').click()
        await page.getByLabel('新工程名').fill('另一个工程')
        await button(page, '新建').click()
        await expect(page.getByLabel('项目名', { exact: true })).toHaveValue('另一个工程')
      } else {
        const scene = page.getByLabel('场景', { exact: true })
        await scene.selectOption('new')
        await scene.selectOption({ label: '主场景' })
      }
      await expect(button(page, '录制旁白')).toBeEnabled()
      await expect.poll(() => readdir(join(folder, 'media'))).toEqual([])
      await expect.poll(() => readdir(join(folder, 'proxy'))).toEqual([])
      await release()
      expect((await savedProject(page, profile)).assets).toHaveLength(0)
      await expect(page.locator('.lane.audio .clip')).toHaveCount(0)
      if (action !== 'scene') await expect(button(page, '撤销 Ctrl+Z')).toBeDisabled()
    }
  } finally {
    await app.close()
  }
})

test('single speech synthesis only clears its submitted draft and stays in the original project', async ({}, info) => {
  const profile = info.outputPath('speech')
  const { app, page } = await launch(profile)
  try {
    await button(page, '音效与 BGM').click()
    const summary = page.locator('.audio-library summary').filter({ hasText: '文本朗读' })
    await summary.click()
    await page.getByLabel('配音引擎', { exact: true }).selectOption('local')
    const input = page.getByLabel('朗读文本')
    const generate = button(page, '生成配音并入轨')
    await input.fill('第一段')
    const first = await holdAudioReply(app, page, 'synthesizeSpeech', () => generate.click())
    await input.fill('下一段')
    await first()
    await expect(page.locator('.lane.audio .clip')).toHaveCount(1)
    await expect(input).toHaveValue('下一段')
    await expect(generate).toBeEnabled()
    expect((await savedProject(page, profile)).assets[0].name).toContain('第一段')
    await generate.click()
    await expect(page.locator('.lane.audio .clip')).toHaveCount(2, { timeout: 30000 })
    await expect(input).toHaveValue('')
    await input.fill('原工程配音')
    const late = await holdAudioReply(app, page, 'synthesizeSpeech', () => generate.click())
    await button(page, '项目草稿箱').click()
    await page.getByLabel('新工程名').fill('新工程')
    await button(page, '新建').click()
    await expect(page.getByLabel('项目名', { exact: true })).toHaveValue('新工程')
    await summary.click()
    await expect(input).toHaveValue('')
    await input.fill('新工程草稿')
    await late()
    await expect(generate).toBeEnabled()
    await expect(input).toHaveValue('新工程草稿')
    expect((await savedProject(page, profile)).assets).toHaveLength(0)
  } finally {
    await app.close()
  }
})

test('voiceover follows the playhead and adds a persistent, editable audio lane in one undo step', async ({}, info) => {
  const profile = info.outputPath('editor')
  const { app, page } = await launch(profile, flags)
  try {
    const mic = await microphone(page)
    const bed = join(profile, '底轨.wav')
    media(['-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '10', bed])
    await loadAssets(app, page, [bed])
    await button(page, '添加 底轨.wav').click()
    await button(page, '音效与 BGM').click()
    await button(page, '下一帧').click()
    const counter = page.locator('.counter strong')
    const status = page.locator('.voiceover [role="status"]')
    await expect(counter).toHaveText('00:00:00:01')
    await button(page, '录制旁白').click()
    await expect(status).toHaveText('倒计时 3')
    await expect(status).toHaveText('倒计时 2')
    await expect(counter).toHaveText('00:00:00:01')
    await expect(button(page, '播放')).toBeVisible()
    await expect(button(page, '停止录制')).toBeVisible()
    await expect(button(page, '暂停')).toBeVisible()
    await expect.poll(() => page.getByRole('meter', { name: '麦克风音量' }).evaluate((el) => (el as HTMLMeterElement).value))
      .toBeGreaterThan(0)
    await expect.poll(() => page.locator('.preview audio').evaluate((el) => (el as HTMLAudioElement).currentTime))
      .toBeGreaterThan(0.2)
    await expect(status).toHaveText(/^00:0[1-9]$/)
    await expect(counter).not.toHaveText('00:00:00:01')
    await button(page, '停止录制').click()
    expect(await mic.evaluate((d) => d.tracks[0].readyState)).toBe('ended')
    await expect(page.locator('.lane.audio .clip')).toHaveCount(2, { timeout: 30000 })
    await expect(counter).toHaveText('00:00:00:01')
    await expect(button(page, '播放')).toBeVisible()
    const voice = page.locator('.lane.audio .clip').last()
    await expect(voice).toHaveAttribute('aria-pressed', 'true')
    await page.getByLabel('音量', { exact: true }).fill('50')
    await page.getByLabel('音量', { exact: true }).blur()
    const p = await savedProject(page, profile)
    const asset = p.assets[1]
    expect(p.tracks.audio).toHaveLength(2)
    expect(p.tracks.audio[0].clips[0]).toMatchObject({ assetId: p.assets[0].id, start: 0 })
    const clip = p.tracks.audio[1].clips[0]
    expect(clip).toMatchObject({ kind: 'audio', assetId: asset.id, start: frame(p.fps), transform: { volume: 0.5 } })
    expect(clip.end - clip.start).toBeGreaterThan(SECOND / 2)
    expect(clip.end - clip.start).toBeLessThanOrEqual(asset.durationTicks)
    expect(asset.name).toMatch(/^旁白-.*\.wav$/)
    expect(dirname(asset.sourcePath)).toBe(join(await currentFolder(profile), 'media'))
    expect(asset.waveform?.some((v) => v > 0.1)).toBe(true)
    const probe = media(['-show_entries', 'stream=codec_name,sample_rate,channels', '-of', 'json', asset.sourcePath], 'ffprobe')
    expect(JSON.parse(probe).streams).toEqual([{ codec_name: 'pcm_s16le', sample_rate: '48000', channels: 1 }])

    await button(page, '撤销 Ctrl+Z').click() // Volume
    await button(page, '撤销 Ctrl+Z').click() // Asset, track and clip
    await expect(page.locator('.lane.audio')).toHaveCount(1)
    await expect(page.locator('.audio-library .shelf .asset')).toHaveCount(1)
    await button(page, '重做 Ctrl+Y').click()
    await expect(page.locator('.lane.audio')).toHaveCount(2)
    await expect(page.locator('.audio-library .shelf .asset')).toHaveCount(2)
    await button(page, '重做 Ctrl+Y').click()
    expect((await savedProject(page, profile)).tracks.audio).toEqual(p.tracks.audio)
    await page.reload()
    await expect(page.locator('.lane.audio .clip')).toHaveCount(2)
    await expect(voice).toHaveAttribute('data-clip', clip.id)
  } finally {
    await app.close()
  }
})

test('recording into an empty timeline and again at its end creates separate takes', async ({}, info) => {
  const profile = info.outputPath('continue')
  const { app, page } = await launch(profile, flags)
  try {
    const mic = await microphone(page)
    await button(page, '音效与 BGM').click()
    const clips = page.locator('.lane.audio .clip')
    for (const count of [1, 2]) {
      await page.keyboard.press('End')
      await button(page, '录制旁白').click()
      await expect(page.locator('.voiceover')).toContainText('00:01', { timeout: 10000 })
      await button(page, '停止录制').click()
      await expect(clips).toHaveCount(count, { timeout: 30000 })
    }
    const p = await savedProject(page, profile)
    expect(p.tracks.audio).toHaveLength(2)
    const [first, second] = p.tracks.audio.map((track) => track.clips[0])
    expect(first.start).toBe(0)
    expect(second.start).toBe(first.end)
    expect(second.end).toBeGreaterThan(first.end)
    expect(await mic.evaluate((d) => d.tracks.map((t) => t.readyState))).toEqual(['ended', 'ended'])
    await button(page, '撤销 Ctrl+Z').click()
    const undone = await savedProject(page, profile)
    expect(undone.tracks.audio).toEqual([p.tracks.audio[0]])
    expect(undone.assets).toEqual([p.assets[0]])
  } finally {
    await app.close()
  }
})

test('permission failure, late grants, disconnects and switching projects leave no take or history', async ({}, info) => {
  const profile = info.outputPath('cancellation')
  const { app, page } = await launch(profile, flags)
  try {
    const original = await currentFolder(profile)
    const mic = await microphone(page)
    const start = button(page, '录制旁白')
    const cancel = button(page, '取消录制')
    await button(page, '音效与 BGM').click()
    await mic.evaluate((d) => { d.mode = 'deny' })
    await start.click()
    await expect(page.locator('.toast', { hasText: '麦克风权限被拒绝' })).toBeVisible()
    await mic.evaluate((d) => { d.mode = 'wait' })
    await start.click()
    await expect.poll(() => mic.evaluate((d) => !!d.grant)).toBe(true)
    await cancel.click()
    await mic.evaluate((d) => { d.mode = 'ready'; d.grant?.() })
    await expect.poll(() => mic.evaluate((d) => d.tracks[0].readyState)).toBe('ended')

    await start.click()
    await expect(page.locator('.voiceover')).toContainText('倒计时')
    await button(page, '素材与抓片').click()
    await button(page, '音效与 BGM').click()
    expect(await mic.evaluate((d) => d.tracks.at(-1)?.readyState)).toBe('ended')
    await start.click()
    await expect(button(page, '停止录制')).toBeVisible({ timeout: 10000 })
    await mic.evaluate((d) => d.tracks.at(-1)?.dispatchEvent(new Event('ended')))
    await expect(page.locator('.toast', { hasText: '麦克风已断开' })).toBeVisible()
    await start.click()
    await expect(page.locator('.voiceover')).toContainText('00:01', { timeout: 10000 })
    await expect(page.locator('.counter strong')).not.toHaveText('00:00:00:00')
    await cancel.click()
    await expect(page.locator('.counter strong')).toHaveText('00:00:00:00')
    await expect(button(page, '撤销 Ctrl+Z')).toBeDisabled()
    await start.click()
    await expect(button(page, '停止录制')).toBeVisible({ timeout: 10000 })
    await button(page, '项目草稿箱').click()
    await page.getByLabel('新工程名').fill('另一个工程')
    await button(page, '新建').click()
    await expect(page.getByLabel('项目名')).toHaveValue('另一个工程')
    expect(await mic.evaluate((d) => d.tracks.every((t) => t.readyState === 'ended'))).toBe(true)
    await expect(page.locator('.lane.audio')).toHaveCount(0)
    await expect(button(page, '撤销 Ctrl+Z')).toBeDisabled()
    expect((await savedProject(page, profile)).assets).toHaveLength(0)
    expect(await readdir(join(original, 'media'))).toEqual([])
    expect(await readdir(join(await currentFolder(profile), 'media'))).toEqual([])
  } finally {
    await app.close()
  }
})

test('reload discards an encoded take awaiting timeline confirmation', async ({}, info) => {
  const profile = info.outputPath('pending')
  const { app, page } = await launch(profile, flags)
  try {
    const project = await savedProject(page, profile)
    const folder = await currentFolder(profile)
    const sample = join(profile, 'input.webm')
    media(['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1', '-c:a', 'libopus', sample])
    const data = Array.from(await readFile(sample))
    // Simulate a renderer disappearing after the IPC save but before the history commit.
    const asset = await page.evaluate(
      ({ id, data, proxy }) => window.lumia.saveVoiceover(id, crypto.randomUUID(), new Uint8Array(data), proxy),
      { id: project.id, data, proxy: project.settings.proxy },
    )
    expect(await readdir(join(folder, 'media'))).toEqual([asset.name])
    expect(await readdir(join(folder, 'proxy'))).toHaveLength(1)
    await page.reload()
    await expect(button(page, '撤销 Ctrl+Z')).toBeDisabled()
    await expect.poll(() => readdir(join(folder, 'media'))).toEqual([])
    await expect.poll(() => readdir(join(folder, 'proxy'))).toEqual([])
    expect((await savedProject(page, profile)).assets).toHaveLength(0)
  } finally {
    await app.close()
  }
})
