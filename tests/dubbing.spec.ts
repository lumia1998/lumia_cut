import { expect, test } from '@playwright/test'
import { mkdir, readFile, rename } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { SECOND } from '../packages/core-schema/src/time'
import { button, launch, loadAssets, media, selectOutput, verifyExport } from './helpers'

test('a partial dubbing retry only synthesizes failed or edited lines and reuses the same audio track', async ({}, info) => {
  const dir = info.outputPath('dub-retry')
  const { app, page } = await launch(dir)
  const requests: string[] = []
  const file = join(dir, 'reply.wav')
  const longer = join(dir, 'longer.wav')
  let rejectSecond = true
  let releaseSpeech!: () => void
  const firstResponse = new Promise<void>((resolve) => { releaseSpeech = resolve })
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models?kind=speech')
      return res.end(JSON.stringify({ data: [{ id: 'test/voice', kind: 'speech' }] }))
    if (req.url !== '/v1/audio/speech') return res.end('{"data":[]}')
    let body = ''
    for await (const chunk of req) body += chunk.toString()
    const { input } = JSON.parse(body)
    requests.push(input)
    if (requests.length === 1) await firstResponse
    if ((input === '第二句' && rejectSecond) || input === '重配第二句') return res.writeHead(400).end()
    res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(await readFile(input === '改词' ? longer : file))
  })
  try {
    media(['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=0.5', file])
    media(['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', longer])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('missing port')
    await page.evaluate(async (port) => {
      const { settings } = await window.lumia.aiStatus(false)
      await window.lumia.preferences({ ...settings, provider: 'magpie', endpoint: 'http://127.0.0.1:' + port })
    }, address.port)
    await button(page, '创作工作台').click()
    await page.getByRole('tab', { name: '智能配音' }).click()
    await page.getByLabel('批量配音引擎').selectOption('magpie')
    for (const [index, line] of ['第一句', '第二句'].entries()) {
      await button(page, '加一行').click()
      await page.getByLabel(`第 ${index + 1} 句配音台词`).fill(line)
    }
    const submit = button(page, '批量合成配音并入轨')
    await submit.click()
    await expect.poll(() => requests).toEqual(['第一句'])
    await expect(button(page, '关闭')).toBeDisabled()
    await expect(page.getByRole('tab', { name: '模板工程' })).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(page.getByLabel('第 1 句配音台词')).toHaveValue('第一句')
    await button(page, '本句完成后停止').click()
    releaseSpeech()
    await expect(submit).toBeEnabled()
    await expect(page.locator('.dub-badge.done')).toHaveCount(1)
    expect(requests).toEqual(['第一句'])
    await submit.click()
    await expect(page.locator('.dub-badge.failed')).toHaveCount(1)
    await expect(page.locator('.dub-badge.done')).toHaveCount(1)
    expect(requests).toEqual(['第一句', '第二句'])
    await page.getByRole('tab', { name: '模板工程' }).click()
    await expect(page.getByLabel('第 1 句配音台词')).toBeHidden()
    await page.getByRole('tab', { name: '智能配音' }).click()
    await button(page, '同步字幕').click()
    await expect(page.getByLabel('第 2 句配音台词')).toHaveValue('第二句')
    await expect(page.locator('.dub-badge.done')).toHaveCount(1)
    rejectSecond = false
    await submit.click()
    await expect(page.locator('.dub-badge.done')).toHaveCount(2)
    await expect(submit).toBeDisabled()
    await page.getByLabel('批量配音音量').fill('70')
    await submit.click()
    await expect(page.locator('.dub-badge.done')).toHaveCount(2)
    expect(requests).toEqual(['第一句', '第二句', '第二句'])
    await page.getByLabel('第 1 句配音台词').fill('改词')
    await page.getByLabel('第 2 句配音台词').fill('重配第二句')
    await submit.click()
    await expect(page.locator('.dub-badge.failed')).toHaveCount(1)
    await expect(page.locator('.dub-badge.done')).toHaveCount(1)
    const sent = ['第一句', '第二句', '第二句', '改词', '重配第二句']
    expect(requests).toEqual(sent)
    await button(page, '关闭').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const tracks = await page.evaluate(async () => (await window.lumia.open()).project.tracks.audio)
    expect(tracks).toHaveLength(1)
    expect(tracks[0].clips.map((clip) => clip.transform.volume)).toEqual([0.7, 0.7])
    const [extended, retained] = tracks[0].clips
    expect(extended.end).toBe(4 * SECOND)
    expect(retained.start).toBe(extended.end)
    expect(retained.end - retained.start).toBe(SECOND / 2)

    // Editing an imported subtitle does not turn it into a manually added line.
    await button(page, '添加文字').click()
    await page.getByLabel('文字内容').fill('工程字幕原文')
    await page.getByLabel('文字内容').blur()
    await button(page, '创作工作台').click()
    await page.getByRole('tab', { name: '智能配音' }).click()
    await page.getByLabel('批量配音引擎').selectOption('magpie')
    await page.getByLabel('第 1 句配音台词').fill('工程字幕改写后')
    await submit.click()
    await expect(page.locator('.dub-badge.failed')).toHaveAttribute('title', /允许发送逐字稿/)
    expect(requests).toEqual(sent)
    await page.evaluate(async () => {
      const { settings } = await window.lumia.aiStatus(false)
      await window.lumia.preferences({ ...settings, shareTranscript: true })
    })
    await submit.click()
    await expect(page.locator('.dub-badge.done')).toHaveCount(1)
    expect(requests.at(-1)).toBe('工程字幕改写后')
    await button(page, '删除配音行 1').click()
    await button(page, '同步字幕').click()
    await expect(page.getByLabel('第 1 句配音台词')).toHaveValue('工程字幕原文')
    await submit.click()
    await expect(page.locator('.dub-badge.done')).toHaveCount(1)
    expect(requests.at(-1)).toBe('工程字幕原文')
    const submitted = requests.length
    await button(page, '删除配音行 1').click()
    await button(page, '同步字幕').click()
    await submit.click()
    await expect(page.locator('.dub-badge.done')).toHaveCount(1)
    expect(requests).toHaveLength(submitted)
    await button(page, '关闭').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const finalTracks = await page.evaluate(async () => (await window.lumia.open()).project.tracks.audio)
    expect(finalTracks.map((track) => track.clips.length).sort()).toEqual([1, 2])
  } finally {
    releaseSpeech()
    server.close()
    await app.close()
  }
})

test('smart batch dubbing, 2D digital human with transparent background, expression switch, and audio-driven lip sync', async ({}, info) => {
  const dir = info.outputPath('dubbing')
  await mkdir(dir, { recursive: true })
  // Create a speech-like audio with active tone + silent pause + active tone to verify silence closure
  const speechWav = join(dir, 'speech-pause.wav')
  media([
    '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.8',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:duration=0.8',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=0.82',
    '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]',
    '-map', '[a]',
    speechWav,
  ])
  const customAvatar = join(dir, 'custom-avatar.png')
  media(['-y', '-f', 'lavfi', '-i', 'color=0x22cc88@0.9:s=256x256,format=rgba', '-frames:v', '1', customAvatar])

  let { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [speechWav, customAvatar])
    await button(page, '添加 speech-pause.wav').click()
    await button(page, '添加文字').click()
    await page.getByLabel('文字内容').fill('大家好，欢迎来到智能配音测试')
    await page.getByLabel('文字内容').blur()

    // 1. Smart batch dubbing using local Windows SAPI voices
    await button(page, '创作工作台').click()
    await page.getByRole('tab', { name: '智能配音' }).click()
    await expect(page.locator('.dub-row')).toHaveCount(1)
    await page.getByLabel('批量配音语速').selectOption('1.1')
    await page.getByLabel('配音时长匹配').selectOption('fit')
    await button(page, '批量合成配音并入轨').click()
    await expect(page.locator('.dub-badge.done')).toHaveCount(1, { timeout: 30000 })
    await expect(button(page, '批量合成配音并入轨')).toBeDisabled()

    // 2. Digital Human + Audio-driven Lip Sync (verifying silence closure + manual override + expression)
    await page.getByRole('tab', { name: '数字人与口型' }).click()
    await page.getByLabel('自定义角色素材').selectOption({ label: 'custom-avatar.png' })
    await expect.poll(() => page.getByLabel('数字人透明背景预览').evaluate((canvas: HTMLCanvasElement) => {
      const ctx = canvas.getContext('2d')!
      const center = ctx.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data
      const corner = ctx.getImageData(0, 0, 1, 1).data
      return center[1] > 180 && center[0] < 60 && center[3] > 180 && corner[3] === 0
    })).toBe(true)
    await page.getByLabel('选择数字人角色').selectOption('cat')
    await page.getByLabel('选择数字人表情').selectOption('happy')
    const voices = page.getByLabel('驱动口型音轨素材')
    const generated = voices.locator('option').filter({ hasText: '[本地配音]' })
    await voices.selectOption((await generated.getAttribute('value'))!)
    await button(page, '音频驱动口型').click()
    await expect(page.locator('.toast')).toContainText('系统语音视素', { timeout: 15000 })
    await page.getByLabel('驱动口型音轨素材').selectOption({ label: 'speech-pause.wav' })
    await button(page, '音频驱动口型').click()
    await expect(page.locator('.toast')).toContainText('音频能量', { timeout: 15000 })

    // Verify silence pause produced closed mouth '0' AND active segments produced non-zero states
    const barsCount = await page.locator('.mouth-bar').count()
    expect(barsCount).toBeGreaterThan(10)
    await button(page, '平滑口型').click()
    const bar = page.locator('.mouth-bar').nth(3)
    await bar.click()
    const mouth = await bar.getAttribute('title')
    const pressed = page.getByRole('group', { name: '口型状态预览' }).locator('[aria-pressed=true]')
    const state = await pressed.innerText()
    await page.getByRole('tab', { name: '智能配音' }).click()
    await expect(page.locator('.dub-badge.done')).toHaveCount(1)
    await page.getByRole('tab', { name: '数字人与口型' }).click()
    await expect(page.getByLabel('选择数字人角色')).toHaveValue('cat')
    await expect(page.getByLabel('选择数字人表情')).toHaveValue('happy')
    await expect(voices.locator('option:checked')).toHaveText('speech-pause.wav')
    await expect(bar).toHaveAttribute('title', mouth!)
    await expect(pressed).toHaveText(state)
    await expect.poll(() => page.getByLabel('数字人透明背景预览').evaluate((canvas: HTMLCanvasElement) =>
      canvas.getContext('2d')!.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3],
    )).toBeGreaterThan(0)
    await button(page, '添加到时间线').click()
    await expect(page.locator('.modal')).toBeHidden()

    // Verify presenter clip appears in Inspector with expression switch & manual mouth override
    await expect(page.getByLabel('数字人角色')).toHaveValue('cat')
    await page.getByLabel('数字人表情').selectOption('wink')
    await page.getByRole('button', { name: '大张' }).click()

    // Verify saved project contains presenter with silence zeros & active non-zeros
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const proj = await page.evaluate(async () => (await window.lumia.open()).project)
    const voice = proj.assets.find((asset) => asset.name.startsWith('[本地配音]'))!
    expect(voice.visemes).toMatch(/[1-4]/)
    const spoken = await page.evaluate((id) => window.lumia.speechMouths(id), voice.id)
    expect(spoken).toHaveLength(voice.visemes!.length)
    expect(spoken).toMatch(/[1-4].*0$/)
    expect([...spoken].every((v, i) => v === '0' || voice.visemes![i] === '.' || voice.visemes![i] === v)).toBe(true)
    const speech = proj.assets.find((asset) => asset.name === 'speech-pause.wav')!
    const mouths = await page.evaluate((id) => window.lumia.speechMouths(id), speech.id)
    expect(mouths).toHaveLength(61)
    expect(mouths.slice(22, 38)).toBe('0'.repeat(16))
    expect(mouths.at(-1)).toMatch(/[1-4]/) // The last 20 ms are shorter than one mouth frame.
    const presenterClip = proj.tracks.overlay
      .flatMap((l) => l.clips)
      .find((c) => c.kind === 'shape' && c.presenter)
    expect(presenterClip && presenterClip.kind === 'shape' && presenterClip.presenter).toBeTruthy()
    if (presenterClip && presenterClip.kind === 'shape' && presenterClip.presenter) {
      expect(presenterClip.presenter.style).toBe('cat')
      expect(presenterClip.presenter.expression).toBe('wink')
      // Middle pause region (around index 25..35 at 25fps) should contain closed mouth '0'
      const middleSlice = presenterClip.presenter.mouths.slice(22, 38)
      expect(middleSlice).toContain('0')
      expect(presenterClip.presenter.mouths).toMatch(/[1-4]/)
    }

    // Export short clip containing animated digital human to verify end-to-end ffconcat lip-sync export
    const outFile = join(dir, 'digital-human.mp4')
    await selectOutput(app, outFile)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('硬件加速').setChecked(false)
    await button(page, '开始导出').click()
    await verifyExport(page)
    const streams = JSON.parse(media(['-show_streams', '-of', 'json', outFile], 'ffprobe')).streams
    expect(streams.some((s: { codec_type: string }) => s.codec_type === 'video')).toBe(true)
    await app.close()
    const moved = join(dir, 'moved-voice.wav')
    await rename(voice.sourcePath, moved)
    ;({ app, page } = await launch(dir))
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, moved)
    const card = page.locator('.asset').filter({ hasText: voice.name })
    await card.hover()
    await button(page, '重新链接 ' + voice.name).click()
    await expect(page.locator('.toast')).toContainText('已重新链接', { timeout: 15000 })
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    await app.close()
    ;({ app, page } = await launch(dir))
    const restored = await page.evaluate(async (file) => {
      const { project } = await window.lumia.open()
      const asset = project.assets.find((item) => item.sourcePath === file)!
      return { visemes: asset.visemes, mouths: await window.lumia.speechMouths(asset.id) }
    }, moved)
    expect(restored).toEqual({ visemes: voice.visemes, mouths: spoken })
  } finally {
    await app.close()
  }
})
