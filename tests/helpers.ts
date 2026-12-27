import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export function media(args: string[], tool = 'ffmpeg') {
  return execFileSync(resolve('vendor/bin/' + tool + '.exe'), ['-v', 'error', ...args], {
    windowsHide: true,
    timeout: 90000,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  })
}
export async function fixtures(folder: string, length = 4, height = 1080) {
  await mkdir(folder, { recursive: true })
  const video = join(folder, '测试 片段.mp4')
  const image = join(folder, '画面.png')
  const audio = join(folder, '静音.wav')
  media([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=' + (height * 16) / 9 + 'x' + height + ':rate=60:duration=' + length,
    '-c:v',
    'libx264',
    '-threads',
    '6',
    '-pix_fmt',
    'yuv420p',
    '-preset',
    'ultrafast',
    '-g',
    '30',
    video,
  ])
  media(['-y', '-f', 'lavfi', '-i', 'color=blue:size=320x180', '-frames:v', '1', image])
  media(['-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', String(length), audio])
  return [video, image, audio]
}
export async function installedModels() {
  if (process.env.LUMIA_MODEL_DIR) return resolve(process.env.LUMIA_MODEL_DIR)
  const root = join(process.env.APPDATA!, 'LumiaCut/lumiacut')
  try {
    const config = await readFile(join(root, 'model-directory.json'), 'utf8')
    return JSON.parse(config).directory as string
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return join(root, 'models')
  }
}

export async function useInstalledModels(profile: string) {
  const root = join(profile, 'lumiacut')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'model-directory.json'), JSON.stringify({ directory: await installedModels() }))
}

export async function launch(folder: string, flags: string[] = []) {
  await mkdir(folder, { recursive: true })
  const packaged = process.env.LUMIA_PACKAGED === '1'
  const headless = process.env.LUMIA_VISIBLE !== '1'
  const args = [
    ...flags,
    ...(headless ? ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'] : []),
    '--user-data-dir=' + folder,
  ]
  if (!packaged) args.push(resolve('apps/desktop'))
  const app = await electron.launch({
    args,
    timeout: 20000,
    env: {
      ...process.env,
      LUMIA_HEADLESS: headless ? '1' : '0',
    },
    executablePath: packaged ? resolve(process.env.LUMIA_RELEASE_DIR || 'release', 'LumiaCut/LumiaCut.exe') : undefined,
  })
  app.process().stderr?.on('data', (d) => {
    if (/Error|failed/i.test(d.toString())) console.log(String(d).slice(-500))
  })
  const page = await app.firstWindow({ timeout: 15000 })
  page.on('pageerror', (e) => console.log('页面错误', String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') console.log(m.text().slice(0, 500))
  })
  await page.waitForLoadState('domcontentloaded')
  await expect(page.locator('main'), await page.locator('body').innerText()).toBeVisible({ timeout: 12000 })
  expect(await app.evaluate(({ app }) => app.getPath('userData'))).toBe(folder)
  expect(page.url()).toMatch(/^file:/)
  await app.context().setOffline(true)
  return { app, page }
}
export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
export async function loadAssets(app: ElectronApplication, page: Page, files: string[]) {
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
  }, files)
  await button(page, '导入素材').click()
  await button(page, '本地导入').click()
  await expect(page.locator('.asset')).toHaveCount(files.length, { timeout: 30000 })
}
export async function selectOutput(app: ElectronApplication, file: string) {
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
  }, file)
}
export async function verifyExport(page: Page) {
  const toast = page.locator('.toast').last()
  await expect(toast).toContainText(/导出完成|处理失败/, { timeout: 90000 })
  await expect(toast).toContainText('导出完成')
  await button(page, '关闭通知').click()
}
