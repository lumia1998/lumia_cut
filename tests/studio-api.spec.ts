import { test, expect, type Page } from '@playwright/test'
import { join, dirname } from 'node:path'
import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { launch, media, fixtures, button, selectOutput, useInstalledModels } from './helpers'
import type { StudioCommand, StudioResult } from '../packages/core-schema/src'

async function run(page: Page, command: StudioCommand): Promise<StudioResult> {
  return page.evaluate(
    async (command) =>
      new Promise<StudioResult>((resolve, reject) => {
        const id = crypto.randomUUID()
        const off = window.lumia.onStudio((event) => {
          if (event.id !== id || event.status === 'running') return
          off()
          if (event.status === 'succeeded') resolve(event.result ?? {})
          else reject(Error(event.message ?? event.status))
        })
        void window.lumia.studio(id, command).catch(reject)
      }),
    command,
  )
}
test('a cancelled full import resumes', async ({}, info) => {
  test.skip(
    process.env.LUMIA_PACKAGED !== '1' && !process.env.LUMIA_SIDECAR_PYTHON &&
      !existsSync('services/ai-sidecar/.venv/Scripts/python.exe') &&
      !existsSync('services/ai-sidecar/runtime/python.exe'),
    'Requires the local yt-dlp runtime',
  )
  const profile = info.outputPath('resume')
  const [source] = await fixtures(profile, 12, 360)
  const bytes = await readFile(source)
  const offsets: number[] = []
  const server = createServer((request, response) => {
    const start = Number(request.headers.range?.match(/^bytes=(\d+)-/)?.[1] ?? 0)
    if (request.method === 'GET') offsets.push(start)
    response.writeHead(start ? 206 : 200, {
      'Content-Type': 'video/mp4',
      'Content-Length': bytes.length - start,
      'Accept-Ranges': 'bytes',
      ...(start ? { 'Content-Range': 'bytes ' + start + '-' + (bytes.length - 1) + '/' + bytes.length } : {}),
    })
    if (request.method === 'HEAD') return response.end()
    let pos = start
    const timer = setInterval(() => {
      const next = Math.min(bytes.length, pos + 65536)
      response.write(bytes.subarray(pos, next))
      pos = next
      if (pos === bytes.length) response.end()
    }, 16)
    response.once('close', () => clearInterval(timer))
  })
  const { app, page } = await launch(profile)
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing local HTTP server')
    const url = 'http://127.0.0.1:' + address.port + '/sample.mp4'
    const status = await page.evaluate((url) => new Promise<string>((resolve, reject) => {
      const id = crypto.randomUUID()
      let stopped = false
      const off = window.lumia.onStudio((event) => {
        if (event.id !== id) return
        if (event.status !== 'running') {
          off()
          resolve(event.message && event.status === 'failed' ? event.message : event.status)
        } else if (!stopped && event.progress > 0.02 && event.stage.includes('MiB')) {
          stopped = true
          void window.lumia.stopStudio(id).catch(reject)
        }
      })
      void window.lumia.studio(id, { action: 'importFull', url, cookies: false }).catch(reject)
    }), url)
    expect(status).toBe('cancelled')
    offsets.length = 0
    const { media: imported } = await run(page, { action: 'importFull', url, cookies: false })
    expect(offsets.some((value) => value > 0 && value < bytes.length)).toBe(true)
    expect(imported?.kind).toBe('video')
    expect((await readFile(imported!.sourcePath)).equals(bytes)).toBe(true)
    expect(await readdir(join(dirname(imported!.sourcePath), '../cache/downloads'))).toEqual([])
  } finally {
    server.close()
    server.closeAllConnections()
    await app.close()
  }
})

test('import the entire linked video and verify duration and playable proxy', async ({}, info) => {
  test.skip(!process.env.LUMIA_FULL_LINK, 'Requires a public video URL for full import')
  test.setTimeout(600000)
  const { app, page } = await launch(info.outputPath('full'))
  try {
    const url = process.env.LUMIA_FULL_LINK!
    const { reference } = await run(page, { action: 'link', url, cookies: false, at: 0 })
    await button(page, '导入素材').click()
    await button(page, '链接导入').click()
    await page.getByLabel('视频链接').fill(url)
    await page.getByLabel('下载完整视频').check()
    await button(page, '导入完整视频').click()
    const error = page.locator('.link-form [role="alert"]')
    await expect(page.locator('.asset.video').or(error)).toBeVisible({ timeout: 500000 })
    expect(await error.allTextContents()).toEqual([])
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const { project } = await page.evaluate(() => window.lumia.open())
    const asset = project.assets[0]
    expect(asset.kind).toBe('video')
    expect(asset.proxyPath).toBeTruthy()
    for (const file of [asset.sourcePath, asset.proxyPath!]) {
      const probe = JSON.parse(media(['-show_format', '-show_streams', '-of', 'json', file], 'ffprobe'))
      expect(probe.streams.some((stream: { codec_type: string }) => stream.codec_type === 'video')).toBe(true)
      console.log('duration', probe.format.duration, 'size', probe.format.size)
      expect(Math.abs(Number(probe.format.duration) - reference!.duration / 120000)).toBeLessThan(1)
    }
  } finally {
    await app.close()
  }
})

test('metadata, buffered download, and exact online evidence', async ({}, info) => {
  test.skip(!process.env.LUMIA_LINK_SAMPLE, 'Requires a public sample URL')
  test.setTimeout(280000)
  const profile = info.outputPath('online')
  const { app, page } = await launch(profile)
  try {
    const { reference } = await run(page, {
      action: 'link',
      url: process.env.LUMIA_LINK_SAMPLE!,
      cookies: false,
      at: 0,
    })
    expect(reference?.duration).toBeGreaterThan(7 * 120000)
    console.log('metadata', reference?.name, reference?.duration, reference?.candidates.length)
    if (process.env.LUMIA_LINK_SAMPLE?.includes('bilibili.com'))
      expect(reference?.candidates.some((c) => c.reason === '弹幕热度')).toBe(true)
    const { skill } = await run(page, { action: 'create', name: '在线测试' })
    const skillId = skill!.manifest.id
    const { item } = await run(page, {
      action: 'capture',
      skillId,
      referenceId: reference!.id,
      revision: 1,
      startTicks: 2 * 120000,
      endTicks: 7 * 120000,
      title: '微切片',
      note: '',
      tags: [],
    })
    const clip = join(profile, 'lumiacut', 'skills', skillId, item!.previewClipPath!)
    const probe = JSON.parse(media(['-show_streams', '-of', 'json', clip], 'ffprobe'))
    expect(probe.streams[0].nb_frames).toBe('150')
    console.log('clip duration', probe.streams[0].duration)
    await button(page, '导入素材').click()
    await button(page, '链接导入').click()
    await page.getByLabel('视频链接').fill(process.env.LUMIA_LINK_SAMPLE!)
    await page.getByLabel('起点（秒）').fill('2')
    await page.getByLabel(/^时长（秒/).fill('5')
    await button(page, '导入选定片段').click()
    await expect(page.locator('.asset.video')).toHaveCount(1, { timeout: 130000 })
  } finally {
    await app.close()
  }
})
test('offline models analyze a local evidence and retrieve the indexed sound', async ({}, info) => {
  test.skip(!process.env.LUMIA_MODELS || !process.env.LUMIA_SPEECH_SAMPLE, 'Needs models and local sample')
  test.setTimeout(260000)
  const profile = info.outputPath('local')
  await useInstalledModels(profile)
  const [source] = await fixtures(profile, 6, 720)
  const video = join(profile, 'reel.mp4')
  media(['-y', '-i', source, '-i', process.env.LUMIA_SPEECH_SAMPLE!, '-c:v', 'copy', '-c:a', 'aac', video])
  const { app, page } = await launch(profile)
  try {
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, video)
    const { reference } = await run(page, { action: 'reference' })
    const suggested = await run(page, { action: 'recommend', referenceId: reference!.id })
    expect(suggested.candidates?.some((c) => c.reason.includes('语音峰值'))).toBe(true)
    const { skill } = await run(page, { action: 'create', name: '语音测试' })
    const skillId = skill!.manifest.id
    const saved = await run(page, {
      action: 'capture',
      skillId,
      referenceId: reference!.id,
      revision: 1,
      startTicks: 0,
      endTicks: 600000,
      title: '中文样本',
      note: '片段',
      tags: ['解说'],
    })
    const { item } = await run(page, {
      action: 'analysis',
      skillId,
      evidenceId: saved.item!.id,
      revision: 2,
    })
    expect(item?.extractedAssets.sfx).toHaveLength(5)
    expect(item?.speech.length).toBeGreaterThan(1)
    const { hits } = await run(page, { action: 'search', query: '人声' })
    expect(hits?.[0].id).toBe(item?.id)
    expect(hits?.[0].score).toBeGreaterThan(-1)
    const vocal = item!.extractedAssets.sfx.find((file) => file.endsWith('-vocals.wav'))!
    const extracted = join(profile, 'voice.wav')
    await selectOutput(app, extracted)
    await run(page, { action: 'exportStem', skillId, evidenceId: item!.id, file: vocal })
    expect(
      (await readFile(extracted)).equals(
        await readFile(join(profile, 'lumiacut', 'skills', skillId, vocal)),
      ),
    ).toBe(true)
    await run(page, { action: 'indexStem', skillId, evidenceId: item!.id, file: vocal })
    expect(
      (await run(page, { action: 'search', query: 'speech' })).hits?.some((h) => h.file === vocal),
    ).toBe(true)
    await button(page, '音效与 BGM').click()
    await page.getByLabel('语义搜索').fill('人声')
    await button(page, '搜索声音').click()
    await expect(page.locator('.sound-row')).toHaveCount(2, { timeout: 20000 })
    await button(page, '添加音效 中文样本 / 人声').click()
    await expect(page.locator('.clip.audio')).toHaveCount(1, { timeout: 15000 })
    await button(page, '建索引').click()
    await expect(page.getByText('已加入语义索引')).toBeVisible({ timeout: 15000 })
    await button(page, '搜索声音').click()
    await expect(page.locator('.sound-row')).toHaveCount(3, { timeout: 15000 })
    const captured = await run(page, {
      action: 'use',
      skillId,
      evidenceId: item!.id,
      file: item!.previewClipPath!,
    })
    const audio = await run(page, { action: 'useSound', assetId: captured.media!.id })
    expect(audio.media).toMatchObject({ kind: 'audio', hasAudio: true })
    console.log('analysis', item?.notes.aiObservation, item?.speech, hits?.[0].score)
    for (const file of item!.extractedAssets.sfx) {
      const wav = join(profile, 'lumiacut', 'skills', skillId, file)
      const meta = JSON.parse(media(['-show_streams', '-of', 'json', wav], 'ffprobe')).streams[0]
      expect(meta.channels).toBe(2)
      expect(Math.abs(+meta.duration - 5)).toBeLessThan(0.08)
    }
  } finally {
    await app.close()
  }
})
