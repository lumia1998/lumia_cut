import { expect, test } from '@playwright/test'
import { access, readdir, readFile, unlink } from 'node:fs/promises'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { button, fixtures, launch, loadAssets, media, selectOutput, verifyExport } from './helpers'

test('cancel a failed close and save subsequent edits on next close', async ({}, info) => {
  const profile = info.outputPath('profile')
  const { app, page } = await launch(profile)
  try {
    const root = join(profile, 'lumiacut')
    const file = join(root, 'projects', await readFile(join(root, 'current'), 'utf8'), 'project.json')
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
    })
    const fs = await import('node:fs/promises')
    await fs.rename(file, file + '.original')
    await fs.mkdir(file)
    await page.getByLabel('项目名').fill('首次保存')
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    await expect(page.locator('.save')).toContainText('保存失败')
    await fs.rmdir(file)
    await fs.rename(file + '.original', file)
    await page.getByLabel('项目名').fill('再次编辑')
    const closed = app.waitForEvent('close', { timeout: 15000 })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    await closed
    expect(JSON.parse(await readFile(file, 'utf8')).name).toBe('再次编辑')
  } finally {
    if (!page.isClosed()) await app.close()
  }
})

test('local edit, crash recovery, deterministic export, cancellation and synchronization', async ({}, info) => {
  const dir = info.outputPath('local')
  const files = await fixtures(dir)
  const profile = join(dir, 'profile')
  let { app, page } = await launch(profile)
  try {
    const prefs = await app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents as Electron.WebContents & {
        getLastWebPreferences(): Electron.WebPreferences
      }
      const prefs = contents.getLastWebPreferences()
      return [prefs?.sandbox, prefs?.contextIsolation, prefs?.nodeIntegration]
    })
    expect(prefs).toEqual([true, true, false])
    expect(
      await page.evaluate(() => [typeof window.require, document.fonts.check('14px "OPPO Sans"')]),
    ).toEqual(['undefined', true])
    await page.screenshot({ path: info.outputPath('empty.png') })
    await button(page, '风格技能坊').click()
    await button(page, '返回剪辑台').click()
    await button(page, '项目设置').click()
    await page.getByLabel('新导入素材的代理').selectOption('720')
    await button(page, '保存设置').click()
    await loadAssets(app, page, files)
    await button(page, '添加 测试 片段.mp4').click()
    await expect(page.locator('video')).toHaveJSProperty('readyState', 4, { timeout: 10000 })
    await button(page, '添加 静音.wav').click()
    await button(page, '添加 画面.png').click()
    await page.getByLabel('缩放', { exact: true }).fill('22')
    await button(page, '添加文字').click()
    await page.getByLabel('文字内容').fill('本地剪辑测试')
    await page.getByLabel('文字内容').blur()
    await page.locator('.ruler-hit').click({ position: { x: 84, y: 18 } })
    await button(page, '分割 B').click()
    await expect(page.locator('.clip')).toHaveCount(5)
    await button(page, '撤销 Ctrl+Z').click()
    await expect(page.locator('.clip')).toHaveCount(4)
    await button(page, '重做 Ctrl+Y').click()
    await expect(page.locator('.clip')).toHaveCount(5)
    await button(page, '添加书签 M').click()
    await page.getByLabel('备注').fill('镜头切点')
    await button(page, '保存书签').click()
    await page.getByLabel('项目名').fill('回归验证')
    await page.getByLabel('项目名').press('Enter')
    await page.screenshot({ path: info.outputPath('editing.png') })
    await expect(page.locator('.save')).toContainText('已保存', { timeout: 10000 })
    const folder = join(profile, 'lumiacut')
    const id = await readFile(join(folder, 'current'), 'utf8')
    const path = join(folder, 'projects', id, 'project.json')
    const before = await readFile(path, 'utf8')
    expect(JSON.parse(before).assets).toHaveLength(3)
    const exit = once(app.process(), 'exit')
    const mainPid = await app.evaluate(() => process.pid)
    execFileSync('taskkill', ['/pid', String(mainPid), '/t', '/f'], { windowsHide: true, timeout: 10000 })
    await exit
    const proxy = JSON.parse(before).assets[0].proxyPath
    await unlink(proxy)
    const audioProxy = JSON.parse(before).assets.find((a: { kind: string }) => a.kind === 'audio').proxyPath
    expect(audioProxy).toMatch(/-720\.m4a$/)
    await unlink(audioProxy)
    // Windows may still be releasing Chromium's profile lock after the main process exits.
    const restored = await launch(profile).catch(async (error) => {
      if (!String(error).includes('browser has been closed')) throw error
      return launch(profile)
    })
    app = restored.app
    page = restored.page
    await expect(page.getByLabel('项目名')).toHaveValue('回归验证')
    await expect(page.locator('.clip')).toHaveCount(5)
    await expect(page.locator('.asset')).toHaveCount(3)
    await expect(button(page, '镜头切点')).toBeVisible()
    await expect(page.locator('video')).toHaveJSProperty('readyState', 4, { timeout: 15000 })
    await access(proxy)
    await expect
      .poll(() =>
        access(audioProxy).then(
          () => true,
          () => false,
        ),
      )
      .toBe(true)
    await button(page, '播放').click()
    await expect
      .poll(() => page.locator('video').evaluate((el) => (el as HTMLVideoElement).currentTime))
      .toBeGreaterThan(0.2)
    await button(page, '暂停').click()
    expect(await readFile(path, 'utf8')).toEqual(before)
    const hashes: string[] = []
    for (const [i, resolution] of [1080, 1080, 720].entries()) {
      const file = join(dir, 'cut-' + i + '.mp4')
      await selectOutput(app, file)
      await button(page, 'Export').click()
      await page.getByLabel('硬件加速').setChecked(false)
      await page.getByLabel('分辨率').selectOption(String(resolution))
      await button(page, '开始导出').click()
      await verifyExport(page)
      const result = JSON.parse(media(['-show_streams', '-of', 'json', file], 'ffprobe'))
      const [v, a] = result.streams
      expect(v.codec_name).toBe('h264')
      expect(v.height).toBe(resolution)
      expect(v.nb_frames).toBe('300')
      expect(a.codec_name).toBe('aac')
      expect(Math.abs(Number(a.duration) - Number(v.duration))).toBeLessThanOrEqual(1 / 60)
      if (resolution === 1080) hashes.push(media(['-i', file, '-map', '0:v', '-f', 'hash', '-']))
    }
    expect(hashes[0]).toEqual(hashes[1])
    console.log('decoded', hashes[0])
    const partial = join(dir, 'cancelled.mp4')
    await selectOutput(app, partial)
    await button(page, 'Export').click()
    await page.getByLabel('硬件加速').setChecked(false)
    await button(page, '开始导出').click()
    await button(page, '取消').click()
    await expect(page.locator('.toast')).toContainText('已取消')
    await expect(access(partial)).rejects.toThrow()
    expect((await readdir(dir)).filter((f) => f.startsWith('.lumia-'))).toEqual([])
  } finally {
    await app.close()
  }
})
