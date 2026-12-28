import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { readFile, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { button, fixtures, launch } from './helpers'

// Replace just yt-dlp with a local, cancellable child. The real clip, probe, proxy and save paths still run.
async function localDownload(app: ElectronApplication, source: string) {
  return app.evaluateHandle((_, { node, source }) => {
    process.env.LUMIA_SIDECAR_PYTHON = node
    const childProcess = process.getBuiltinModule('node:child_process')
    const spawn = childProcess.spawn
    const gate = { waiting: false, release: () => {} }
    childProcess.spawn = new Proxy(spawn, {
      apply(target, self, args) {
        const params = args[1]
        if (!Array.isArray(params) || !params.includes('--ignore-config')) return Reflect.apply(target, self, args)
        const mode = params.includes('--simulate') ? 'metadata' : params.includes('--download-sections') ? 'range' : 'full'
        const script = `
          const fs = require('node:fs')
          const [mode, source] = process.argv.slice(1)
          const metadata = JSON.stringify({ title: '离线视频', duration: 3 })
          if (mode === 'metadata') console.log(metadata)
          else {
            if (mode === 'full') {
              fs.writeFileSync('video.mp4.part', 'partial')
              console.log('LUMIA 1024 2048 2048')
            }
            process.stdin.once('data', () => {
              fs.copyFileSync(source, mode === 'range' ? 'partial.mp4' : 'video.mp4')
              if (mode === 'full') console.log('RESULT ' + metadata)
            })
          }
        `
        const child = spawn(node, ['-e', script, mode, source], {
          cwd: args[2].cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        })
        if (mode !== 'metadata') {
          gate.waiting = true
          gate.release = () => child.stdin.end('finish')
          child.once('close', () => { gate.waiting = false })
        }
        return child
      },
    })
    return gate
  }, { node: process.execPath, source })
}

async function begin(page: Page, full: boolean) {
  await button(page, '导入素材').click()
  await button(page, '链接导入').click()
  await page.getByLabel('视频链接').fill('https://example.invalid/video')
  if (full) await page.getByLabel('下载完整视频').check()
  else await page.getByLabel(/^时长（秒/).fill('2')
  await button(page, full ? '导入完整视频' : '导入选定片段').click()
  await expect(page.locator('.link-form .studio-task')).toContainText(full ? 'MiB' : '下载选定区间', { timeout: 30000 })
}

async function projectDir(profile: string) {
  const root = join(profile, 'lumiacut')
  return join(root, 'projects', (await readFile(join(root, 'current'), 'utf8')).trim())
}

test('a background range import keeps its project and leaves a later dialog open', async ({}, info) => {
  const profile = info.outputPath('profile')
  const [source] = await fixtures(profile, 3, 360)
  const { app, page } = await launch(profile)
  try {
    const download = await localDownload(app, source)
    const first = await projectDir(profile)
    const firstId = (await page.evaluate(() => window.lumia.listProjects())).find((p) => p.current)!.id
    await button(page, '项目草稿箱').click()
    await page.getByLabel('新工程名').fill('下载工程')
    await button(page, '新建').click()
    await expect(page.getByLabel('项目名', { exact: true })).toHaveValue('下载工程')
    const owner = await projectDir(profile)
    await begin(page, false)
    await expect.poll(() => download.evaluate((gate) => gate.waiting)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(button(page, '项目草稿箱')).toBeDisabled()
    await expect(page.evaluate((id) => window.lumia.switchProject(id), firstId)).rejects.toThrow('请等待')
    await button(page, '项目设置').click()
    await download.evaluate((gate) => { gate.release() })
    await expect(page.locator('.asset.video')).toHaveCount(1, { timeout: 30000 })
    await expect(page.getByRole('dialog', { name: '项目设置' })).toBeVisible()
    await page.keyboard.press('Escape')
    await button(page, '项目草稿箱').click()
    await button(page, '打开').click()
    await expect(page.getByRole('dialog', { name: '项目草稿箱' })).toBeHidden()
    await expect(page.locator('.asset.video')).toHaveCount(0)
    expect(await projectDir(profile)).toBe(first)
    const saved = JSON.parse(await readFile(join(owner, 'project.json'), 'utf8'))
    expect(saved.assets).toHaveLength(1)
    expect(dirname(saved.assets[0].sourcePath)).toBe(join(owner, 'media'))
    expect(dirname(saved.assets[0].proxyPath)).toBe(join(owner, 'proxy'))
    expect(JSON.parse(await readFile(join(first, 'project.json'), 'utf8')).assets).toEqual([])
  } finally {
    await app.close()
  }
})

test('local cancel and window close both drain a full link download before final save', async ({}, info) => {
  const profile = info.outputPath('profile')
  const [source] = await fixtures(profile, 3, 360)
  const { app, page } = await launch(profile)
  try {
    await localDownload(app, source)
    const dir = await projectDir(profile)
    await begin(page, true)
    await button(page, '取消任务').click()
    await expect(page.locator('.link-form [role="alert"]')).toContainText('已取消')
    await expect(button(page, '本地导入')).toBeEnabled()
    await button(page, '导入完整视频').click()
    await expect(page.locator('.link-form .studio-task')).toContainText('MiB')
    await page.keyboard.press('Escape')
    const events: string[] = []
    page.on('console', (message) => {
      if (message.text().startsWith('link:')) events.push(message.text())
    })
    await page.evaluate(() => {
      window.lumia.onJob((job) => { if (job.kind === 'import') console.log('link:' + job.status) })
      window.lumia.onClose(() => console.log('link:closing'))
    })
    await Promise.all([
      app.waitForEvent('close', { timeout: 15000 }),
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close()),
    ])
    expect(events).toEqual(['link:cancelled', 'link:closing'])
    expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8')).assets).toEqual([])
    expect(await readdir(join(dir, 'media'))).toEqual([])
    const cache = join(dir, 'cache', 'downloads')
    const [key] = await readdir(cache)
    expect(await readFile(join(cache, key, 'video.mp4.part'), 'utf8')).toBe('partial')
  } finally {
    if (!page.isClosed()) app.process().kill()
  }
})

test('close retries a failed save with the completed link already in the checkpoint', async ({}, info) => {
  const profile = info.outputPath('profile')
  const [source] = await fixtures(profile, 3, 360)
  const { app, page } = await launch(profile)
  try {
    const download = await localDownload(app, source)
    const dir = await projectDir(profile)
    const file = join(dir, 'project.json')
    const save = await app.evaluateHandle(({ BrowserWindow, dialog }, file) => {
      const win = BrowserWindow.getAllWindows()[0]
      const fs = process.getBuiltinModule('node:fs/promises')
      const { appendFile, rename } = fs
      const gate = { logging: false, warning: false, retry: () => {} }
      fs.appendFile = async (...args) => {
        if (typeof args[1] === 'string' && args[1].includes('"kind":"import"')) {
          fs.appendFile = appendFile
          gate.logging = true
          await new Promise<void>((resolve) => win.once('close', () => resolve()))
        }
        return appendFile(...args)
      }
      fs.rename = async (from, to) => {
        if (to === file) {
          fs.rename = rename
          throw Error('模拟首次工程保存失败')
        }
        return rename(from, to)
      }
      dialog.showMessageBox = async () => {
        if (gate.warning) return { response: 1, checkboxChecked: false }
        gate.warning = true
        await new Promise<void>((resolve) => { gate.retry = resolve })
        return { response: 0, checkboxChecked: false }
      }
      return gate
    }, file)
    await begin(page, true)
    await page.keyboard.press('Escape')
    await download.evaluate((gate) => { gate.release() })
    await expect.poll(() => save.evaluate((gate) => gate.logging), { timeout: 30000 }).toBe(true)
    await expect(button(page, '项目草稿箱')).toBeDisabled()
    await expect(page.locator('.asset.video')).toHaveCount(0)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    await expect.poll(() => save.evaluate((gate) => gate.warning)).toBe(true)
    const checkpoint = JSON.parse(await readFile(join(dir, 'recovery.json'), 'utf8')).project
    expect(checkpoint.assets).toMatchObject([{ name: '离线视频.mp4', kind: 'video' }])
    expect((await readFile(checkpoint.assets[0].sourcePath)).equals(await readFile(source))).toBe(true)
    await Promise.all([
      app.waitForEvent('close', { timeout: 15000 }),
      save.evaluate((gate) => { gate.retry() }),
    ])
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(checkpoint)
  } finally {
    if (!page.isClosed()) app.process().kill()
  }
})
