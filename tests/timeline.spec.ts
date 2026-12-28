import { expect, test, type Page } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { SECOND } from '../packages/core-schema/src/time'
import { button, launch, loadAssets, media, selectOutput, verifyExport } from './helpers'

async function readSavedProject(page: Page) {
  await page.keyboard.press('Control+s')
  await expect(page.locator('.save')).toContainText('已保存', { timeout: 10000 })
  return page.evaluate(async () => (await window.lumia.open()).project)
}

function makeAvClip(dir: string, name: string, seconds = 4) {
  const file = join(dir, name)
  media([
    '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=640x360:rate=30:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    file,
  ])
  return file
}

test('explicit tracks retain their position when emptied and can be locked, reopened, removed and restored', async ({}, info) => {
  const { app, page } = await launch(info.outputPath('empty-tracks'))
  try {
    const menu = (name: string) => page.getByRole('menuitem', { name, exact: true })
    const tracks = page.locator('.lane')
    const rightClick = async (row: number) => {
      await tracks.nth(row).locator('.track').click({ button: 'right', position: { x: 145, y: 20 } })
      await expect(menu('新建画面轨')).toBeVisible()
    }
    await rightClick(0)
    await expect(menu('删除空轨道')).toHaveCount(0)
    await menu('新建画面轨').click()
    await expect(tracks).toHaveCount(2)
    await rightClick(0)
    await menu('新建音频轨').click()
    await expect(tracks.last()).toHaveAttribute('data-kind', 'audio')
    await rightClick(0)
    await menu('新建文字轨').click()
    await expect(tracks.first()).toHaveAttribute('data-kind', 'text')
    await rightClick(0)
    await menu('在此处添加文字').click()
    await expect(tracks.first().locator('.clip.text')).toHaveCount(1)
    await page.keyboard.press('Delete')
    await expect(page.locator('.lane.text .clip')).toHaveCount(0)
    await expect(tracks).toHaveCount(4)
    await tracks.first().getByRole('button', { name: '锁定轨道' }).click()
    const saved = await readSavedProject(page)
    expect(saved.tracks.overlay[1]).toMatchObject({ kind: 'text', keepEmpty: true, locked: true, clips: [] })
    await page.reload()
    await expect(tracks).toHaveCount(4)
    await rightClick(0)
    await expect(menu('删除空轨道')).toBeDisabled()
    await page.keyboard.press('Escape')
    await tracks.first().getByRole('button', { name: '解锁轨道' }).click()
    await rightClick(0)
    await menu('删除空轨道').click()
    await expect(tracks).toHaveCount(3)
    await button(page, '撤销 Ctrl+Z').click()
    await expect(tracks.first()).toHaveAttribute('data-lane', saved.tracks.overlay[1].id)
    await button(page, '重做 Ctrl+Y').click()
    await expect(tracks).toHaveCount(3)
  } finally {
    await app.close()
  }
})

test('volume keys preserve base gain and align with the retimed timeline, black canvas clears saved color', async ({}, info) => {
  const dir = info.outputPath('volume')
  await mkdir(dir, { recursive: true })
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [makeAvClip(dir, 'gain.mp4')])
    await button(page, '添加 gain.mp4').click()
    await page.getByLabel('音量', { exact: true }).fill('50')
    await page.locator('details summary', { hasText: '3段均衡器' }).click()
    const gain = page.getByLabel('关键帧增益', { exact: true })
    await button(page, '添加音量关键帧').click()
    await page.locator('.ruler-hit').click({ position: { x: 168, y: 12 } })
    await gain.fill('50')
    await button(page, '上一音量关键帧').click()
    await expect(gain).toHaveValue('100')
    await button(page, '下一音量关键帧').click()
    await expect(gain).toHaveValue('50')
    const lane = page.locator('.lane').filter({ has: page.locator('.clip.video') })
    await lane.getByRole('button', { name: '锁定轨道' }).click()
    await expect(gain).toBeDisabled()
    await expect(button(page, '删除音量关键帧')).toBeDisabled()
    await lane.getByRole('button', { name: '解锁轨道' }).click()
    await page.keyboard.press('Home')
    await page.locator('details summary', { hasText: '变速与倒放' }).click()
    await button(page, '2x').click()
    await expect(page.locator('.clip.video .key-marker')).toHaveCount(2)
    await expect(page.locator('.clip.video .key-marker').last()).toHaveCSS('left', '84px')
    await page.locator('.ruler-hit').click({ position: { x: 42, y: 12 } })
    await expect(gain).toHaveValue('75')
    for (const mode of ['color', 'black']) {
      await button(page, '项目设置').click()
      await page.getByLabel('画布背景填充').selectOption(mode)
      await button(page, '保存设置').click()
      const p = await readSavedProject(page)
      expect(p.settings.background?.mode).toBe(mode === 'black' ? undefined : mode)
      expect(p.tracks.main.clips[0]).toMatchObject({
        transform: { volume: 0.5 },
        volumeKeys: [{ at: 0, value: 1 }, { at: SECOND, value: 0.5 }],
      })
    }
    await page.reload()
    await expect(page.locator('.clip.video .key-marker')).toHaveCount(2)
    expect((await readSavedProject(page)).settings.background).toBeUndefined()
  } finally {
    await app.close()
  }
})

test('a beat scene uses music markers, reopens and can be undone as one edit', async ({}, info) => {
  const dir = info.outputPath('beat')
  await mkdir(dir, { recursive: true })
  const { app, page } = await launch(dir)
  try {
    const sound = join(dir, 'pulse.wav')
    media(['-y', '-f', 'lavfi', '-i', 'sine=frequency=700:duration=3', sound])
    await loadAssets(app, page, [makeAvClip(dir, 'first.mp4'), makeAvClip(dir, 'second.mp4', 3), sound])
    await button(page, '添加 first.mp4').click()
    await button(page, '添加 second.mp4').click()
    await page.keyboard.press('Home')
    await button(page, '添加 pulse.wav').click()
    for (const x of [84, 168]) {
      await page.locator('.ruler-hit').click({ position: { x, y: 12 } })
      await page.keyboard.press('m')
      await button(page, '保存书签').click()
    }
    const before = await readSavedProject(page)
    await page.locator('.clip.audio').click()
    await button(page, '生成卡点场景').click()
    await expect(page.locator('.clip.video')).toHaveCount(3)
    const after = await readSavedProject(page)
    expect(after.otherScenes[0].tracks).toEqual(before.tracks)
    expect(after.tracks.main.clips.map((clip) => clip.start)).toEqual([0, SECOND, SECOND * 2])
    expect(after.tracks.audio[0].clips[0].end).toBe(3 * SECOND)
    await button(page, '撤销 Ctrl+Z').click()
    expect((await readSavedProject(page)).tracks).toEqual(before.tracks)
    await button(page, '重做 Ctrl+Y').click()
    expect((await readSavedProject(page)).tracks).toEqual(after.tracks)
    await page.reload()
    await expect(page.locator('.clip.video')).toHaveCount(3)
    expect((await readSavedProject(page)).bookmarks).toEqual(after.bookmarks)
  } finally {
    await app.close()
  }
})

test('multi-duration proposal keeps detached sound and captions through reopen and export', async ({}, info) => {
  const dir = info.outputPath('cutdown')
  await mkdir(dir, { recursive: true })
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [makeAvClip(dir, 'take.mp4')])
    await button(page, '添加 take.mp4').click()
    await button(page, '分离音频到音轨').click()
    await expect(page.locator('.clip.audio')).toHaveCount(1, { timeout: 15000 })
    const p = await readSavedProject(page)
    const video = p.tracks.main.clips[0]
    if (video.kind !== 'video') throw Error('missing video')
    p.transcripts = [{
      assetId: video.assetId, language: 'en', source: 'WhisperX',
      segments: [0, 3].map((s) => ({
        text: s ? 'End' : 'Hello', start: s * SECOND, end: (s + 1) * SECOND, words: [],
      })),
    }]
    p.revision++
    await page.evaluate((project) => window.lumia.save(project, true), p)
    await page.reload()
    await button(page, '逐字稿').click()
    await button(page, '生成字幕').click()
    await expect(page.locator('.clip.text')).toHaveCount(2)
    await button(page, 'AI 副驾驶').click()
    await button(page, '多时长版本').click()
    await button(page, '接受').click()
    await expect(page.getByRole('option', { name: '15秒精剪版', exact: true })).toHaveCount(1)
    const versions = await readSavedProject(page)
    const short = versions.otherScenes[0]
    expect(short.tracks.main.clips).toHaveLength(2)
    await page.getByLabel('场景', { exact: true }).selectOption(short.id)
    expect((await readSavedProject(page)).tracks).toEqual(short.tracks)
    await page.reload()
    await expect(page.locator('.clip.audio')).toHaveCount(2)
    await expect(page.locator('.clip.text')).toHaveCount(2)
    const file = join(dir, 'cutdown.mp4')
    await selectOutput(app, file)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('30')
    await page.getByLabel('AAC 音频').check()
    await button(page, '开始导出').click()
    await verifyExport(page)
    const streams = JSON.parse(media(['-show_streams', '-of', 'json', file], 'ffprobe')).streams
    expect(streams).toMatchObject([{ codec_type: 'video', nb_frames: '60' }, { codec_type: 'audio' }])
    for (const second of [0, 1]) {
      const stats = media(['-ss', String(second), '-i', file, '-t', '1', '-vn',
        '-af', 'astats=metadata=1:reset=0,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-', '-f', 'null', '-'])
      const db = Number(stats.trim().split('=').at(-1))
      expect(db).toBeGreaterThan(-35)
    }
    await page.locator('.clip.video').first().click()
    await page.keyboard.press('Control+a')
    await button(page, '创建复合片段').click()
    await expect(page.locator('.clip.video')).toHaveCount(1, { timeout: 30000 })
    const grouped = await readSavedProject(page)
    const child = grouped.otherScenes.find((scene) => scene.name.startsWith('复合片段'))!
    expect(child.tracks.overlay[0].clips).toMatchObject([
      { caption: { sourceTrackId: child.tracks.main.id } },
      { caption: { sourceTrackId: child.tracks.main.id } },
    ])
    expect(child.tracks.main.clips[0].linkId).toBeTruthy()
    expect(child.tracks.main.clips[0].linkId).toBe(child.tracks.audio[0].clips[0].linkId)
    expect(child.tracks.main.clips[0].linkId).not.toBe(short.tracks.main.clips[0].linkId)
    await button(page, '撤销 Ctrl+Z').click()
    expect((await readSavedProject(page)).tracks).toEqual(short.tracks)
  } finally {
    await app.close()
  }
})

test('timeline drag cancels on blur and only the initiating pointer can commit', async ({}, info) => {
  const { app, page } = await launch(info.outputPath('timeline-pointer'))
  try {
    await button(page, '添加文字').click()
    const clip = page.locator('.clip.text')
    const guide = page.locator('.track-inner .drop-guide')
    const before = await readSavedProject(page)
    const box = (await clip.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    const startDrag = async () => {
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 42, y)
      await expect(guide).toBeVisible()
    }

    await startDrag()
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await expect(guide).toBeHidden()
    await expect(clip).toHaveCSS('opacity', '1')
    await page.mouse.move(x + 84, y)
    await page.mouse.up()
    const canceled = await readSavedProject(page)
    expect(canceled.revision).toBe(before.revision)
    expect(canceled.tracks).toEqual(before.tracks)

    await startDrag()
    await page.evaluate(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 77 }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 88, clientX: 0, clientY: 0 }))
      window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 88 }))
    })
    await expect(guide).toBeVisible()
    await expect(clip).toHaveCSS('left', '0px')
    await page.mouse.move(x + 84, y)
    await page.mouse.up()
    await expect(guide).toBeHidden()
    const moved = await readSavedProject(page)
    expect(moved.revision).toBe(before.revision + 1)
    expect(moved.tracks.overlay[0].clips[0].start).toBe(SECOND)
  } finally {
    await app.close()
  }
})

test('precision timeline editing: single-undo slider, detachSound inheritance, snap guide, locked track, deep copy, selective paste, reload fidelity', async ({}, info) => {
  const dir = info.outputPath('timeline')
  await mkdir(dir, { recursive: true })
  const vid = makeAvClip(dir, 'clip-a.mp4', 4)
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [vid])
    await button(page, '添加 clip-a.mp4').click()
    await expect(page.locator('.clip.video')).toHaveCount(1)

    // 1. Continuous slider drag produces ONLY ONE undo record
    const opacitySlider = page.getByLabel('不透明度', { exact: true })
    const box = (await opacitySlider.boundingBox())!
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2, { steps: 5 })
    await page.mouse.move(box.x + box.width * 0.35, box.y + box.height / 2, { steps: 5 })
    await page.mouse.up()
    await expect(page.locator('[data-control-value="不透明度"]')).not.toHaveText('100%')
    await page.keyboard.press('Control+z')
    await expect(page.locator('[data-control-value="不透明度"]')).toHaveText('100%')

    // 2. Trim + speed + detachSound inherits in/out, speed, and timeline position
    await page.locator('.ruler-hit').click({ position: { x: 84, y: 16 } })
    await button(page, '裁掉左侧').click()
    await page.locator('details summary', { hasText: '变速与倒放' }).click()
    await button(page, '2x').click()
    const beforeDetach = await readSavedProject(page)
    const videoClip = beforeDetach.tracks.main.clips[0]
    expect(videoClip.in).toBeGreaterThan(0)
    expect('speed' in videoClip && videoClip.speed).toBe(2)

    await button(page, '分离音频到音轨').click()
    await expect(page.locator('.clip.audio')).toHaveCount(1, { timeout: 15000 })
    const afterDetach = await readSavedProject(page)
    const detachedAudio = afterDetach.tracks.audio[0].clips[0]
    expect(detachedAudio.start).toBe(videoClip.start)
    expect(detachedAudio.end).toBe(videoClip.end)
    expect(detachedAudio.in).toBe(videoClip.in)
    expect(detachedAudio.out).toBe(videoClip.out)
    expect('speed' in detachedAudio && detachedAudio.speed).toBe(2)

    // 3. Duplicate does not share mutable properties + selective paste copies only color
    await page.locator('.clip.video').first().click()
    await page.locator('.ruler-hit').click({ position: { x: 126, y: 16 } })
    await button(page, '添加关键帧').click()
    await page.locator('details summary', { hasText: '滤镜与调色' }).click()
    await page.getByLabel('开源滤镜预设').selectOption('cinematic')
    await button(page, '复制属性').click()

    await page.keyboard.press('Control+d')
    await expect(page.locator('.clip.video')).toHaveCount(2)
    // Modify filter on copy -> original must remain unchanged
    await page.getByLabel('开源滤镜预设').selectOption('vivid')
    const afterDup = await readSavedProject(page)
    const [c1, c2] = afterDup.tracks.main.clips
    expect('filter' in c1 && c1.filter?.preset).toBe('cinematic')
    expect('filter' in c2 && c2.filter?.preset).toBe('vivid')

    // Selective paste (only color) back onto copy
    await button(page, '选择性粘贴…').click()
    await button(page, '仅调色').click()
    await button(page, '应用所选属性').click()
    const afterSelective = await readSavedProject(page)
    const pastedCopy = afterSelective.tracks.main.clips[1]
    expect('filter' in pastedCopy && pastedCopy.filter?.preset).toBe('cinematic')
    await button(page, '选择性粘贴…').click()
    await button(page, '仅关键帧').click()
    await button(page, '应用所选属性').click()
    const [original, pasted] = (await readSavedProject(page)).tracks.main.clips
    expect(original.keyframes).toHaveLength(1)
    expect(pasted.keyframes).toEqual(original.keyframes)

    // 4. Ripple delete closes gap between clips (second clip shifts cleanly to first clip's start)
    await page.locator('.clip.video').first().click()
    await button(page, '波纹删除（自动前移补空）').click()
    await expect(page.locator('.clip.video')).toHaveCount(1)
    const afterRipple = await readSavedProject(page)
    expect(afterRipple.tracks.main.clips[0].start).toBe(videoClip.start)

    // 5. Locked track prevents accidental delete
    await page.locator('.lane.video').first().getByRole('button', { name: '锁定轨道' }).click()
    await page.locator('.clip.video').first().click()
    await page.keyboard.press('Delete')
    await expect(page.locator('.clip.video')).toHaveCount(1)
    await button(page, '添加 clip-a.mp4').hover()
    await button(page, '移除 clip-a.mp4').click()
    await expect(page.locator('.toast')).toContainText('轨道已锁定')
    await expect(page.locator('.clip.video')).toHaveCount(1)
    await page.locator('.lane.video').first().getByRole('button', { name: '解锁轨道' }).click()

    // 6. Reload project preserves exact parameters & tracks
    const preReload = await readSavedProject(page)
    await page.reload()
    await expect(page.locator('.clip.video')).toHaveCount(1)
    await expect(page.locator('.clip.audio')).toHaveCount(1)
    const postReload = await page.evaluate(async () => (await window.lumia.open()).project)
    expect(postReload.tracks.main.clips[0]).toEqual(preReload.tracks.main.clips[0])
    expect(postReload.tracks.audio[0].clips[0]).toEqual(preReload.tracks.audio[0].clips[0])
  } finally {
    await app.close()
  }
})

test('a freeze frame stays at the invocation time even if the playhead moves during extraction', async ({}, info) => {
  const dir = info.outputPath('freeze')
  await mkdir(dir, { recursive: true })
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [makeAvClip(dir, 'frame.mp4')])
    await button(page, '添加 frame.mp4').click()
    await page.locator('.ruler-hit').click({ position: { x: 84, y: 16 } })
    await button(page, '定格画面').click()
    await page.keyboard.press('Home')
    await expect(page.locator('.clip.image')).toHaveCount(1, { timeout: 15000 })
    const saved = await readSavedProject(page)
    const still = saved.tracks.overlay.flatMap((lane) => lane.clips).find((clip) => clip.kind === 'image')
    expect(still?.start).toBe(SECOND)
  } finally {
    await app.close()
  }
})
