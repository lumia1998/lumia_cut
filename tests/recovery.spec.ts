import { expect, test } from '@playwright/test'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button, fixtures, launch, loadAssets } from './helpers'

test('folder relink restores every reference to identical media in one undoable edit', async ({}, info) => {
  const dir = info.outputPath('duplicate-media')
  const profile = join(dir, 'profile')
  const [source] = await fixtures(dir, 1, 360)
  const folder = join(dir, 'new-location')
  const moved = join(folder, 'renamed.mp4')
  await mkdir(folder)
  let { app, page } = await launch(profile)
  try {
    await loadAssets(app, page, [source])
    await button(page, '添加 测试 片段.mp4').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const { project } = await page.evaluate(() => window.lumia.open())
    const path = join(profile, 'lumiacut', 'projects', project.id, 'project.json')
    await app.close()

    // Generated assets (e.g. repeated freezes) can have different IDs and identical bytes.
    const duplicate = { ...project.assets[0], id: 'duplicate' }
    project.assets.push(duplicate)
    const clips = project.tracks.main.clips
    const first = clips[0]
    if (first.kind !== 'video') throw Error('Expected video fixture')
    clips.push({ ...first, id: 'copy', assetId: duplicate.id, start: first.end, end: first.end * 2 })
    await writeFile(path, JSON.stringify(project))
    await rename(source, moved)
    ;({ app, page } = await launch(profile))
    await expect(page.locator('.clip.video')).toHaveCount(2)
    await app.evaluate(({ dialog }, target) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] })
    }, folder)
    await button(page, '项目设置').click()
    await button(page, '缓存与备份').click()
    await button(page, '按文件夹批量重链').click()
    await expect(page.locator('.toast')).toContainText('已批量重新链接 2 个素材', { timeout: 10000 })
    await page.keyboard.press('Escape')
    await expect(page.locator('.modal')).toHaveCount(0)
    const saveAndRead = async (): Promise<typeof project> => {
      await page.keyboard.press('Control+s')
      await expect(page.locator('.save')).toContainText('已保存')
      return JSON.parse(await readFile(path, 'utf8'))
    }
    await page.keyboard.press('Control+z')
    expect((await saveAndRead()).assets).toEqual(project.assets)
    await page.keyboard.press('Control+y')
    const saved = await saveAndRead()
    expect(saved.assets.map((asset) => asset.sourcePath)).toEqual([moved, moved])
    const ids = saved.assets.map((asset) => asset.id)
    expect(new Set(ids).size).toBe(2)
    expect(saved.tracks.main.clips.map((clip) => 'assetId' in clip && clip.assetId)).toEqual(ids)
    await app.close()
    ;({ app, page } = await launch(profile))
    const reopened = await page.evaluate(() => window.lumia.open())
    expect(reopened.warning).toBeFalsy()
    expect(reopened.project.assets).toEqual(saved.assets)
    expect(reopened.project.tracks).toEqual(saved.tracks)
  } finally {
    if (!page.isClosed()) await app.close()
  }
})

test('safe cache cleanup keeps downloaded originals and previews of missing media, and removes stale temporary files', async ({}, info) => {
  const dir = info.outputPath('cache')
  const [video, image] = await fixtures(dir, 1, 360)
  const profile = join(dir, 'profile')
  const { app, page } = await launch(profile)
  try {
    const downloads = join(profile, 'lumiacut', 'assets-cache')
    await mkdir(downloads, { recursive: true })
    const original = join(downloads, 'downloaded.png')
    await rename(image, original)
    const bytes = await readFile(original)
    await loadAssets(app, page, [video, original])
    await button(page, '添加 downloaded.png').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const { project } = await page.evaluate(() => window.lumia.open())
    const clip = project.assets.find((a) => a.kind === 'video')!
    const still = project.assets.find((a) => a.kind === 'image')!
    await rename(video, join(dir, 'moved.mp4'))
    const partial = join(downloads, 'interrupted.mp4.part')
    await writeFile(partial, 'unfinished')
    const folder = join(profile, 'lumiacut', 'projects', project.id)
    const work = join(folder, 'media', '.lumia-a123BC')
    const other = join(folder, '.lumia-backup')
    await mkdir(work)
    await mkdir(other)
    await writeFile(join(work, 'filter.txt'), 'filter graph')
    await writeFile(join(work, 'output.mp4'), 'incomplete')
    await writeFile(join(other, 'keep.mp4'), 'keep')
    const before = await page.evaluate(() => window.lumia.cacheInfo(false))
    expect(before.renders).toMatchObject({ count: 3, removable: 3 })
    const stats = await page.evaluate(() => window.lumia.cacheInfo(true))
    expect(await readFile(original)).toEqual(bytes)
    expect(await readFile(join(other, 'keep.mp4'), 'utf8')).toBe('keep')
    await expect(readFile(join(work, 'output.mp4'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(partial)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(still.thumbnail!)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await readFile(clip.proxyPath!)).length).toBeGreaterThan(0)
    expect((await readFile(clip.thumbnail!)).length).toBeGreaterThan(0)
    expect(stats.thumbnails).toMatchObject({ count: 1, removable: 0 })
    expect(stats.renders.count).toBe(0)
    await page.reload()
    await expect(page.locator('.screen img').first()).toHaveJSProperty('naturalWidth', 320)
    expect((await readFile(still.thumbnail!)).length).toBeGreaterThan(0)
  } finally {
    await app.close()
  }
})

test('a changed file does not block other previews and retry only rebuilds the failed one', async ({}, info) => {
  const dir = info.outputPath('partial-rebuild')
  const [video, image] = await fixtures(dir, 1, 360)
  const { app, page } = await launch(join(dir, 'profile'))
  try {
    const bytes = await readFile(video)
    await loadAssets(app, page, [video, image])
    await button(page, '添加 画面.png').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const { project } = await page.evaluate(() => window.lumia.open())
    const [clip, still] = project.assets
    await page.evaluate(() => window.lumia.cacheInfo(true))
    await writeFile(video, 'replaced')
    await page.reload()
    await expect(page.locator('.toast')).toContainText('源文件已变化', { timeout: 15000 })
    await expect(page.locator('.screen img').first()).toHaveJSProperty('naturalWidth', 320)
    const before = await readFile(still.thumbnail!)
    await writeFile(video, bytes)
    await rename(image, join(dir, 'moved.png'))
    await button(page, '重试').click()
    await expect(page.locator('.toast')).toHaveCount(0, { timeout: 15000 })
    expect((await readFile(clip.proxyPath!)).length).toBeGreaterThan(0)
    expect(await readFile(still.thumbnail!)).toEqual(before)
  } finally {
    await app.close()
  }
})

test('recover a newly imported image, preview it, save and reopen the recovered project', async ({}, info) => {
  const dir = info.outputPath('recover-new-media')
  const [, image] = await fixtures(dir, 1, 360)
  const profile = join(dir, 'profile')
  let { app, page } = await launch(profile)
  try {
    const root = join(profile, 'lumiacut')
    const id = (await readFile(join(root, 'current'), 'utf8')).trim()
    const folder = join(root, 'projects', id)
    const file = join(folder, 'project.json')
    const initial = await readFile(file, 'utf8')
    await loadAssets(app, page, [image])
    await button(page, '添加 画面.png').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const project = JSON.parse(await readFile(file, 'utf8'))
    await app.close()

    // Only the checkpoint contains the last import and timeline edit.
    await writeFile(file, initial)
    await writeFile(join(folder, 'recovery.json'), JSON.stringify({ project, savedAt: new Date().toISOString() }))
    ;({ app, page } = await launch(profile))
    await button(page, '立即恢复').click()
    await expect(page.locator('.recovery-toast')).toHaveCount(0)
    await expect(page.locator('.asset')).toHaveCount(1)
    await expect(page.locator('.screen img').first()).toHaveJSProperty('naturalWidth', 320)
    await page.getByLabel('项目名').fill('恢复后保存')
    await page.getByLabel('项目名').press('Enter')
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    await app.close()

    ;({ app, page } = await launch(profile))
    await expect(page.locator('.recovery-toast')).toHaveCount(0)
    await expect(page.getByLabel('项目名')).toHaveValue('恢复后保存')
    await expect(page.locator('.screen img').first()).toHaveJSProperty('naturalWidth', 320)
  } finally {
    await app.close()
  }
})

test('crash recovery checkpoint entry, backup snapshot restore, batch folder relink, and categorized cache cleanup', async ({}, info) => {
  const dir = info.outputPath('recovery')
  const profile = join(dir, 'profile')
  const mediaDir = join(dir, 'media-src')
  const movedDir = join(dir, 'media-moved')
  const files = await fixtures(mediaDir, 2, 720)
  await mkdir(movedDir, { recursive: true })

  let { app, page } = await launch(profile)
  try {
    await loadAssets(app, page, files)
    await button(page, '添加 测试 片段.mp4').click()
    await page.getByLabel('项目名').fill('快照基线版本')
    await page.getByLabel('项目名').press('Enter')
    await expect(page.locator('.save')).toContainText('已保存', { timeout: 10000 })

    // Create a second saved revision so snapshots exist
    await button(page, '添加文字').click()
    await page.getByLabel('文字内容').fill('新增加的文字')
    await page.getByLabel('文字内容').blur()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存', { timeout: 10000 })

    // Simulate an uncommitted crash recovery checkpoint newer than project.json
    const root = join(profile, 'lumiacut')
    const projId = (await readFile(join(root, 'current'), 'utf8')).trim()
    const projDir = join(root, 'projects', projId)
    const savedRaw = JSON.parse(await readFile(join(projDir, 'project.json'), 'utf8'))
    const checkpointProj = { ...savedRaw, revision: savedRaw.revision + 1, name: '崩溃前未保存编辑' }
    await writeFile(
      join(projDir, 'recovery.json'),
      JSON.stringify({ savedAt: new Date().toISOString(), project: checkpointProj }),
      'utf8',
    )

    // Move original media files to another folder to test batch folder relink
    for (const file of files) {
      const base = file.split(/[\\/]/).pop()!
      await rename(file, join(movedDir, base))
    }

    await app.close()

    // Relaunch and verify crash recovery entry appears
    const relaunched = await launch(profile)
    app = relaunched.app
    page = relaunched.page
    await expect(page.locator('.recovery-toast')).toBeVisible({ timeout: 10000 })
    await expect(page.locator('.recovery-toast')).toContainText('检测到异常退出前的未保存编辑')
    await button(page, '立即恢复').click()
    await expect(page.getByLabel('项目名')).toHaveValue('崩溃前未保存编辑')

    // Open Storage, Cache & Backup modal
    await button(page, '项目设置').click()
    await button(page, '缓存与备份').click()
    await expect(page.locator('.modal')).toContainText('分类缓存统计')
    await expect(page.locator('.storage-row')).toHaveCount(4)

    // Batch folder relink all moved media files at once
    await app.evaluate(({ dialog }, targetDir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetDir] })
    }, movedDir)
    await button(page, '按文件夹批量重链').click()
    await expect(page.locator('.toast')).toContainText('已批量重新链接 3 个素材', { timeout: 30000 })

    // Clean safe cache categories on demand, then verify live video preview STILL falls back cleanly to original
    await button(page, '清理全部安全缓存').click()
    await expect(page.locator('.toast')).toContainText('缓存清理完成')
    await expect(page.locator('.screen video').first()).toHaveJSProperty('readyState', 4, { timeout: 10000 })

    // Restore historical snapshot backup
    await expect(page.getByRole('button', { name: '恢复此版本' }).first()).toBeVisible()
    await page.getByRole('button', { name: '恢复此版本' }).last().click()
    await expect(page.locator('.toast')).toContainText('已恢复到所选历史版本')
  } finally {
    await app.close()
  }
})
