import { test, expect, type Page } from '@playwright/test'
import { join } from 'node:path'
import { mkdir, symlink, readFile } from 'node:fs/promises'
import { launch, media, fixtures, button, selectOutput } from './helpers'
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
    await page.getByLabel('时长（秒）').fill('5')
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
  await mkdir(join(profile, 'lumiacut'), { recursive: true })
  await symlink(
    join(process.env.APPDATA!, 'LumiaCut/lumiacut/models'),
    join(profile, 'lumiacut/models'),
    'junction',
  )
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
