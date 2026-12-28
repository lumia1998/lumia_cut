import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Project } from '../packages/core-schema/src'
import { SECOND } from '../packages/core-schema/src/time'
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
    await writeFile(join(work, 'notes.txt'), 'user notes')
    await mkdir(join(work, 'review'))
    await writeFile(join(work, 'review', 'output.mp4'), 'user edit')
    await writeFile(join(other, 'keep.mp4'), 'keep')
    const before = await page.evaluate(() => window.lumia.cacheInfo(false))
    expect(before.renders).toMatchObject({ count: 3, removable: 3 })
    const stats = await page.evaluate(() => window.lumia.cacheInfo(true))
    expect(await readFile(original)).toEqual(bytes)
    expect(await readFile(join(other, 'keep.mp4'), 'utf8')).toBe('keep')
    expect(await readFile(join(work, 'notes.txt'), 'utf8')).toBe('user notes')
    expect(await readFile(join(work, 'review', 'output.mp4'), 'utf8')).toBe('user edit')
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

test('editing past a legacy checkpoint keeps the unaccepted revision in backup history', async ({}, info) => {
  const profile = info.outputPath('legacy-checkpoint')
  let { app, page } = await launch(profile)
  try {
    const root = join(profile, 'lumiacut')
    const id = (await readFile(join(root, 'current'), 'utf8')).trim()
    const dir = join(root, 'projects', id)
    const file = join(dir, 'project.json')
    await app.close()
    const saved = JSON.parse(await readFile(file, 'utf8'))
    const pending = { ...saved, name: '旧恢复稿', revision: saved.revision + 5 }
    await writeFile(join(dir, 'recovery.json'), JSON.stringify(pending))

    ;({ app, page } = await launch(profile))
    await expect(page.locator('.recovery-toast')).toBeVisible()
    await page.getByLabel('项目名').fill('继续编辑')
    await page.getByLabel('项目名').press('Enter')
    await page.keyboard.press('Control+s')
    await expect(page.locator('.recovery-toast')).toHaveCount(0)
    await expect(page.locator('.save')).toContainText('已保存')
    const current = JSON.parse(await readFile(file, 'utf8'))
    expect(current.name).toBe('继续编辑')
    expect(current.revision).toBeGreaterThan(pending.revision)
    const backup = join(dir, 'snapshots', String(pending.revision).padStart(16, '0') + '.json')
    expect(JSON.parse(await readFile(backup, 'utf8'))).toMatchObject(pending)
    await app.close()

    ;({ app, page } = await launch(profile))
    await expect(page.getByLabel('项目名')).toHaveValue('继续编辑')
    await expect(page.locator('.recovery-toast')).toHaveCount(0)
  } finally {
    if (!page.isClosed()) await app.close()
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

// Pause only the matching file lookup in the real main process, leaving IPC and disk writes intact.
async function pauseMediaLookup(app: ElectronApplication, source: string) {
  return app.evaluateHandle((_, path) => {
    const fs = process.getBuiltinModule('node:fs/promises')
    const original = fs.stat
    let release!: () => void
    const resume = new Promise<void>((resolve) => { release = resolve })
    const gate = {
      waiting: false,
      release() {
        fs.stat = original
        release()
      },
    }
    fs.stat = (async (...args: Parameters<typeof original>) => {
      if (args[0] === path) {
        gate.waiting = true
        await resume
      }
      return original(...args)
    }) as typeof original
    return gate
  }, source)
}

async function currentProjectFile(profile: string) {
  const root = join(profile, 'lumiacut')
  const id = (await readFile(join(root, 'current'), 'utf8')).trim()
  return join(root, 'projects', id, 'project.json')
}

test('closing while an import writes its completion log persists the returned asset', async ({}, info) => {
  const dir = info.outputPath('close-during-import')
  const [, image] = await fixtures(dir, 1, 360)
  const profile = join(dir, 'profile')
  const { app, page } = await launch(profile)
  try {
    const file = await currentProjectFile(profile)
    const log = await app.evaluateHandle(({ BrowserWindow, dialog }, source) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
      const win = BrowserWindow.getAllWindows()[0]
      const fs = process.getBuiltinModule('node:fs/promises')
      const appendFile = fs.appendFile
      const gate = { waiting: false }
      fs.appendFile = async (...args) => {
        const [path, line] = args
        const importLog = typeof line === 'string' && line.includes('"kind":"import"')
        if (typeof path === 'string' && path.endsWith('.log') && importLog) {
          fs.appendFile = appendFile
          await new Promise<void>((resume) => {
            gate.waiting = true
            // The close handler can wait for this very job before asking the renderer to save.
            win.once('close', () => setTimeout(resume, 300))
          })
        }
        return appendFile(...args)
      }
      return gate
    }, image)
    await button(page, '导入素材').click()
    await button(page, '本地导入').click()
    await expect.poll(() => log.evaluate((g) => g.waiting), { timeout: 30000 }).toBe(true)
    await expect(page.locator('.asset')).toHaveCount(0)
    await Promise.all([
      app.waitForEvent('close', { timeout: 15000 }),
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close()),
    ])
    expect(JSON.parse(await readFile(file, 'utf8')).assets).toMatchObject([{ kind: 'image', sourcePath: image }])
  } finally {
    // A failed assertion or close timeout can leave this test instance waiting on the import.
    if (!page.isClosed()) app.process().kill()
  }
})

async function splitDuringMediaLoad(
  app: ElectronApplication,
  page: Page,
  source: string,
  startLoad: () => Promise<void>,
  checkDisk: () => Promise<void>,
) {
  await page.locator('.clip.video').click()
  const split = await app.evaluateHandle(({ BrowserWindow }) => {
    const ipc = BrowserWindow.getAllWindows()[0].webContents.ipc
    const gate: { reply?: (cuts: number[]) => void } = {}
    ipc.handleOnce('lumia:detectScenes', () => new Promise<number[]>((resolve) => { gate.reply = resolve }))
    return gate
  })
  const media = await pauseMediaLookup(app, source)
  try {
    await button(page, '智能分镜').click()
    await expect.poll(() => split.evaluate((g) => !!g.reply)).toBe(true)
    await expect(button(page, '检测中…')).toBeDisabled()
    await startLoad()
    await expect.poll(() => media.evaluate((g) => g.waiting)).toBe(true)
    await checkDisk()
    await split.evaluate((g, cut) => g.reply!([cut]), SECOND)
    // The inspector resets its label after the renderer has handled the reply, even behind the picker.
    await expect(page.locator('.inspector').getByText('智能分镜', { exact: true })).toBeVisible()
    const reported = await page.getByText(/已自动拆分为 \d+ 个镜头/).isVisible()
    return reported || (await page.locator('.clip.video').count()) > 1
  } finally {
    await Promise.all([split.evaluate((g) => g.reply?.([])), media.evaluate((g) => g.release())])
  }
}

test('a late scene split cannot overwrite a checkpoint while its media loads', async ({}, info) => {
  const dir = info.outputPath('split-during-recovery')
  const [video, image] = await fixtures(dir, 2, 360)
  const profile = join(dir, 'profile')
  const { app, page } = await launch(profile)
  try {
    const file = await currentProjectFile(profile)
    await loadAssets(app, page, [video, image])
    await button(page, '添加 测试 片段.mp4').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const checkpoint: Project = JSON.parse(await readFile(file, 'utf8'))
    checkpoint.name = '恢复的图片稿'
    checkpoint.revision++
    checkpoint.assets = checkpoint.assets.filter((asset) => asset.kind === 'image')
    checkpoint.tracks.main.clips = []
    await page.evaluate((project) => window.lumia.checkpoint(project), checkpoint)
    await page.reload()
    await expect(button(page, '立即恢复')).toBeEnabled()

    const splitAccepted = await splitDuringMediaLoad(
      app, page, image,
      () => button(page, '立即恢复').click(),
      async () => {
        expect(JSON.parse(await readFile(file, 'utf8')).name).toBe(checkpoint.name)
      },
    )
    await expect(page.locator('.recovery-toast')).toHaveCount(0)
    await expect(page.getByLabel('项目名')).toHaveValue(checkpoint.name)
    await expect(button(page, '添加 画面.png')).toBeVisible()
    await expect(page.locator('.clip.video')).toHaveCount(0)
    await expect(page.locator('.save')).toContainText('已保存')
    await app.close()
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      name: checkpoint.name, assets: checkpoint.assets, tracks: checkpoint.tracks,
    })
    expect(splitAccepted).toBe(false)
  } finally {
    if (!page.isClosed()) await app.close()
  }
})

test('a scene split reported while loading project B leaves project A intact on reopening', async ({}, info) => {
  const dir = info.outputPath('split-during-switch')
  const [video, image] = await fixtures(dir, 2, 360)
  const profile = join(dir, 'profile')
  const { app, page } = await launch(profile)
  try {
    const fileB = await currentProjectFile(profile)
    const name = page.getByLabel('项目名', { exact: true })
    await loadAssets(app, page, [image])
    await name.fill('工程 B')
    await name.press('Enter')
    await button(page, '项目草稿箱').click()
    await page.getByLabel('新工程名').fill('工程 A')
    await button(page, '新建').click()
    await expect(name).toHaveValue('工程 A')
    const fileA = await currentProjectFile(profile)
    await loadAssets(app, page, [video])
    await button(page, '添加 测试 片段.mp4').click()

    const splitAccepted = await splitDuringMediaLoad(
      app, page, image,
      async () => {
        await button(page, '项目草稿箱').click()
        await button(page, '打开').click()
      },
      async () => {
        expect(await currentProjectFile(profile)).toBe(fileB)
      },
    )
    await expect(name).toHaveValue('工程 B')
    await expect(page.locator('.clip.video')).toHaveCount(0)
    await expect(button(page, '添加 画面.png')).toBeVisible()
    await button(page, '项目草稿箱').click()
    await button(page, '打开').click()
    await expect(name).toHaveValue('工程 A')
    await expect(page.locator('.clip.video')).toHaveCount(1)
    expect(JSON.parse(await readFile(fileA, 'utf8')).tracks.main.clips).toHaveLength(1)
    expect(splitAccepted).toBe(false)
  } finally {
    await app.close()
  }
})

test('checkpoint recovery protects the editor until the new media set is ready', async ({}, info) => {
  const dir = info.outputPath('restore-media-set')
  const [video, image] = await fixtures(dir, 1, 360)
  const profile = join(dir, 'profile')
  let { app, page } = await launch(profile)
  try {
    const root = join(profile, 'lumiacut')
    const folder = join(root, 'projects', (await readFile(join(root, 'current'), 'utf8')).trim())
    const file = join(folder, 'project.json')
    const checkpoint = join(folder, 'recovery.json')
    await loadAssets(app, page, [video, image])
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    await app.close()
    const saved = JSON.parse(await readFile(file, 'utf8'))
    const project = { ...saved, name: '只保留图片', revision: saved.revision + 1, assets: [saved.assets[1]] }
    await writeFile(checkpoint, JSON.stringify({ project, savedAt: new Date().toISOString() }))

    ;({ app, page } = await launch(profile))
    const name = page.getByLabel('项目名', { exact: true })
    const rect = (await name.boundingBox())!
    const gate = await pauseMediaLookup(app, image)
    try {
      await button(page, '立即恢复').click()
      await expect.poll(() => gate.evaluate((g) => g.waiting)).toBe(true)
      await app.evaluate(({ dialog }) => {
        dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
      })
      await expect(page.evaluate(() => window.lumia.importMedia([], 540))).rejects.toThrow('请等待当前任务结束')
      await page.mouse.click(rect.x + 12, rect.y + rect.height / 2)
      await page.keyboard.press('Control+a')
      await page.keyboard.insertText('恢复期间的输入')
      await page.keyboard.press('Enter')
      await page.keyboard.press('Control+Shift+p')
      await expect(page.locator('.modal')).toHaveCount(0)
      await expect(page.locator('.project-name')).toHaveValue(saved.name)
    } finally {
      await gate.evaluate((g) => g.release())
    }
    await expect(page.locator('.recovery-toast')).toHaveCount(0)
    await expect(page.locator('.save')).toContainText('已保存')
    await expect(name).toHaveValue(project.name)
    await expect(page.locator('.asset')).toHaveCount(1)
    await name.fill('恢复后继续编辑')
    await name.press('Enter')
    await expect.poll(async () => {
      const data = await readFile(checkpoint, 'utf8').catch(() => '')
      return data && JSON.parse(data).project.name
    }, { intervals: [100, 200] }).toBe('恢复后继续编辑')
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ name: '恢复后继续编辑', assets: project.assets })
    await page.reload()
    await expect(name).toHaveValue('恢复后继续编辑')
    await expect(page.locator('.asset')).toHaveCount(1)
  } finally {
    if (!page.isClosed()) await app.close()
  }
})

test('checkpoint recovery waits for active media imports in both the UI and main process', async ({}, info) => {
  const dir = info.outputPath('restore-during-import')
  const [, image] = await fixtures(dir, 1, 360)
  const { app, page } = await launch(join(dir, 'profile'))
  try {
    const root = join(dir, 'profile', 'lumiacut')
    const folder = join(root, 'projects', (await readFile(join(root, 'current'), 'utf8')).trim())
    const file = join(folder, 'project.json')
    const saved = JSON.parse(await readFile(file, 'utf8'))
    const project = { ...saved, name: '待恢复', revision: saved.revision + 1 }
    await writeFile(join(folder, 'recovery.json'), JSON.stringify({ project, savedAt: new Date().toISOString() }))
    await page.reload()
    const restore = button(page, '立即恢复')
    await expect(restore).toBeEnabled()
    await app.evaluate(({ dialog }, source) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
    }, image)
    const gate = await pauseMediaLookup(app, image)
    try {
      await button(page, '导入素材').click()
      await button(page, '本地导入').click()
      await expect.poll(() => gate.evaluate((g) => g.waiting)).toBe(true)
      await expect(restore).toBeDisabled()
      await expect(page.evaluate(({ id, revision }) => window.lumia.restoreRecovery(id, revision), project))
        .rejects.toThrow('请等待当前任务结束')
    } finally {
      await gate.evaluate((g) => g.release())
    }
    await expect(page.locator('.asset')).toHaveCount(1)
    await expect(page.locator('.recovery-toast')).toHaveCount(0)
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    expect(JSON.parse(await readFile(file, 'utf8')).assets[0].sourcePath).toBe(image)
    const backup = join(folder, 'snapshots', String(project.revision).padStart(16, '0') + '.json')
    expect(JSON.parse(await readFile(backup, 'utf8'))).toMatchObject(project)
  } finally {
    await app.close()
  }
})

test('project picker blocks dismissal during save, queue flush, create and open, then allows retry', async ({}, info) => {
  const { app, page } = await launch(info.outputPath('profile'))
  // Window-scoped handlers shadow the real IPC only until each failure has been observed.
  const gates = await app.evaluateHandle(({ BrowserWindow }) => {
    const ipc = BrowserWindow.getAllWindows()[0].webContents.ipc
    const waiting = new Set<string>()
    const releases = new Map<string, () => void>()
    for (const method of ['save', 'saveExportQueue', 'createProject', 'switchProject']) {
      const gate = new Promise<void>((resolve) => releases.set(method, resolve))
      ipc.handle('lumia:' + method, async () => {
        waiting.add(method)
        await gate
        throw Error('模拟失败 ' + method)
      })
    }
    const restore = (method: string) => {
      ipc.removeHandler('lumia:' + method)
      releases.get(method)!()
      releases.delete(method)
    }
    return { waiting, releases, restore }
  })
  try {
    const picker = page.getByRole('dialog', { name: '项目草稿箱' })
    const close = picker.getByRole('button', { name: '关闭', exact: true })
    const create = button(page, '新建')
    const open = button(page, '打开')
    const name = page.getByLabel('项目名', { exact: true })
    const checkBlocked = async (method: string) => {
      await expect.poll(() => gates.evaluate((g, key) => g.waiting.has(key), method)).toBe(true)
      await page.keyboard.press('Escape')
      await expect(picker).toBeVisible()
      await page.locator('.scrim').click({ position: { x: 8, y: 8 } })
      await expect(close).toBeDisabled()
      await expect(create).toBeDisabled()
      if (method === 'switchProject') await expect(open).toBeDisabled()
      // Keep rejecting automatic retries, including flushQueue's second write.
      await gates.evaluate((g, key) => g.releases.get(key)!(), method)
      await expect(close).toBeEnabled()
      await expect(create).toBeEnabled()
      await gates.evaluate((g, key) => g.restore(key), method)
    }

    await button(page, '添加文字').click()
    await button(page, '导出').click()
    await button(page, '加入队列').click()
    await button(page, '关闭').click()
    await name.fill('原工程的最后一次编辑')
    await name.press('Enter')
    await button(page, '项目草稿箱').click()
    await page.getByLabel('新工程名').fill('新工程')
    await create.click()
    await checkBlocked('save')
    await expect(page.locator('.save')).toContainText('保存失败')
    await create.click()
    await expect(page.locator('.save')).toContainText('已保存')
    await checkBlocked('saveExportQueue')
    await create.click()
    await checkBlocked('createProject')
    await expect(page.getByLabel('新工程名')).toHaveValue('新工程')
    await create.click()
    await expect(name).toHaveValue('新工程')

    await button(page, '项目草稿箱').click()
    await open.click()
    await checkBlocked('switchProject')
    await close.click()
    await expect(picker).toBeHidden()
    await expect(name).toHaveValue('新工程')
    await button(page, '项目草稿箱').click()
    await open.click()
    await expect(picker).toBeHidden()
    await expect(name).toHaveValue('原工程的最后一次编辑')
    await button(page, '导出').click()
    await expect(page.locator('.queue-item')).toHaveCount(1)
  } finally {
    await gates.evaluate((g) => g.releases.forEach((_, key) => g.restore(key)))
    await app.close()
  }
})

test('snapshot restore preserves unsaved edits and waits for a successful save before retrying', async ({}, info) => {
  const profile = info.outputPath('profile')
  const { app, page } = await launch(profile)
  try {
    const root = join(profile, 'lumiacut')
    const folder = join(root, 'projects', (await readFile(join(root, 'current'), 'utf8')).trim())
    const file = join(folder, 'project.json')
    const name = page.getByLabel('项目名')
    await name.fill('要恢复的版本')
    await name.press('Enter')
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const previous = JSON.parse(await readFile(file, 'utf8'))
    await rename(file, file + '.original')
    await mkdir(file)
    try {
      await name.fill('恢复前最后一次编辑')
      await name.press('Enter')
      await button(page, '项目设置').click()
      await button(page, '缓存与备份').click()
      const restore = page.getByText(`版本 rev ${previous.revision} ·`).locator('..').getByRole('button')
      await expect(page.locator('.modal')).toContainText('缓存统计读取失败')
      await expect(button(page, '清理全部安全缓存')).toBeDisabled()
      await restore.click()
      await expect(restore).toBeEnabled()
      await expect(page.locator('.save')).toContainText('保存失败')
      await expect(name).toHaveValue('恢复前最后一次编辑')
      await expect(page.locator('.modal')).toBeVisible()
    } finally {
      await rmdir(file)
      await rename(file + '.original', file)
    }
    await button(page, '重新读取').click()
    await expect(button(page, '清理全部安全缓存')).toBeEnabled()
    await expect(page.locator('.modal')).not.toContainText('缓存统计读取失败')
    await page.getByText(`版本 rev ${previous.revision} ·`).locator('..').getByRole('button').click()
    await expect(page.locator('.toast')).toContainText('已恢复到所选历史版本')
    await expect(name).toHaveValue('要恢复的版本')
    const snapshots = await page.evaluate(() => window.lumia.snapshots())
    const versions = await Promise.all(snapshots.map(async (snapshot) =>
      JSON.parse(await readFile(join(folder, 'snapshots', snapshot.name), 'utf8')).name,
    ))
    expect(versions).toContain('恢复前最后一次编辑')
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
