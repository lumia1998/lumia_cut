import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import electron from 'electron'
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit'

if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('请在 Windows x64 上构建')
const appName = 'LumiaCut'
const exeName = appName + '.exe'
const dir = resolve(process.env.LUMIA_RELEASE_DIR || 'release')
const target = join(dir, appName)
const pkg = JSON.parse(await readFile('apps/desktop/package.json', 'utf8'))
const appVersion = process.env.LUMIA_APP_VERSION?.trim() || pkg.version
await mkdir(dir, { recursive: true })
const stage = await mkdtemp(join(dir, '.build-'))
const previous = join(dir, '.old-' + randomUUID())
const marker = 'resources/app/package.json'
let rotated = false

async function embedAppResources(executablePath) {
  const executable = NtExecutable.from(await readFile(executablePath))
  const resources = NtExecutableResource.from(executable)
  const [group] = Resource.IconGroupEntry.fromEntries(resources.entries)
  const icon = Data.IconFile.from(await readFile('apps/desktop/assets/lumiacut.ico'))
  if (!group || !icon.icons.length) throw Error('缺少应用图标或 Electron 图标资源组')
  Resource.IconGroupEntry.replaceIconsForResource(
    resources.entries,
    group.id,
    group.lang,
    icon.icons.map((item) => item.data),
  )

  const versions = Resource.VersionInfo.fromEntries(resources.entries)
  if (!versions.length) throw Error('缺少 Electron 版本信息资源')
  // Windows 的固定版本字段只接受数字，显示字段保留完整的包版本号。
  const numericVersion = appVersion.split(/[+-]/, 1)[0]
  for (const info of versions) {
    info.setFileVersion(numericVersion)
    info.setProductVersion(numericVersion)
    for (const language of info.getAllLanguagesForStringValues()) {
      info.setStringValues(language, {
        CompanyName: appName,
        ProductName: appName,
        FileDescription: appName,
        InternalName: exeName,
        OriginalFilename: exeName,
        FileVersion: appVersion,
        ProductVersion: appVersion,
      })
      info.removeStringValue(language, 'LegalCopyright')
      info.removeStringValue(language, 'SquirrelAwareVersion')
    }
    info.outputToResourceEntries(resources.entries)
  }
  resources.outputResource(executable)
  await writeFile(executablePath, new Uint8Array(executable.generate()))
}

function packageRoot(entryPath, pkgName) {
  let current = dirname(realpathSync(entryPath))
  while (true) {
    const manifest = join(current, 'package.json')
    if (existsSync(manifest)) {
      try {
        const meta = JSON.parse(readFileSync(manifest, 'utf8'))
        if (meta.name === pkgName) return { root: current, meta }
      } catch {
        // continue walking up
      }
    }
    const parent = dirname(current)
    if (parent === current) throw Error('找不到依赖根目录 ' + pkgName)
    current = parent
  }
}

function resolvePackage(fromDir, pkgName) {
  let current = resolve(fromDir)
  while (true) {
    const candidate = join(current, 'node_modules', pkgName, 'package.json')
    if (existsSync(candidate)) {
      const root = realpathSync(dirname(candidate))
      return { root, meta: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  const req = createRequire(join(fromDir, 'package.json'))
  try {
    return packageRoot(req.resolve(pkgName + '/package.json'), pkgName)
  } catch {
    try {
      return packageRoot(req.resolve(pkgName), pkgName)
    } catch {
      return null
    }
  }
}

async function bundleEffects(stageDir) {
  const effectsDir = join(stageDir, 'resources/effects')
  const rootModules = join(effectsDir, 'node_modules')
  await mkdir(rootModules, { recursive: true })
  await cp(process.execPath, join(effectsDir, 'node.exe'))

  const installedRoot = new Map()
  const visited = new Set()

  async function install(pkgName, fromDir, parentModules, required = false) {
    const resolved = resolvePackage(fromDir, pkgName)
    if (!resolved) {
      if (required) throw Error(`无法解析必需的动效依赖 ${pkgName}，请先运行 pnpm install --frozen-lockfile`)
      return
    }
    const { root, meta } = resolved
    const version = meta.version ?? ''
    const existing = installedRoot.get(pkgName)
    const targetModules = !existing || existing === version ? rootModules : parentModules
    const dest = join(targetModules, pkgName)
    const visitKey = dest + '@' + root
    if (visited.has(visitKey)) return
    visited.add(visitKey)
    if (targetModules === rootModules) installedRoot.set(pkgName, version)
    await mkdir(dirname(dest), { recursive: true })
    await cp(root, dest, {
      recursive: true,
      dereference: true,
      filter: (file) => !relative(root, file).split(/[\\/]/).includes('node_modules'),
    })
    const deps = {
      ...(meta.dependencies ?? {}),
      ...(meta.optionalDependencies ?? {}),
    }
    for (const dep of Object.keys(deps)) {
      await install(dep, root, join(dest, 'node_modules'))
    }
  }

  const desktopDir = resolve('apps/desktop')
  for (const name of ['hyperframes', 'gsap', '@hyperframes/player']) {
    await install(name, desktopDir, rootModules, true)
  }
}

async function bundleSidecar(stageDir) {
  const sidecarSrc = resolve('services/ai-sidecar')
  const sidecarDest = join(stageDir, 'resources/ai-sidecar')
  await mkdir(sidecarDest, { recursive: true })
  await cp(join(sidecarSrc, 'app'), join(sidecarDest, 'app'), {
    recursive: true,
    filter: (file) => !file.includes('__pycache__') && !file.endsWith('.pyc'),
  })
  for (const name of ['models.lock.json', 'pyproject.toml', 'uv.lock']) {
    const src = join(sidecarSrc, name)
    if (existsSync(src)) await cp(src, join(sidecarDest, name))
  }
  const portableRuntime = join(sidecarSrc, 'runtime')
  const installedPython = join(sidecarSrc, '.venv/Scripts/python.exe')
  const runtime = join(sidecarDest, 'runtime')
  if (existsSync(portableRuntime)) {
    await cp(portableRuntime, runtime, { recursive: true, dereference: true })
  } else if (existsSync(installedPython)) {
    const options = { windowsHide: true, timeout: 30000, encoding: 'utf8' }
    const base = execFileSync(installedPython, ['-c', 'import sys; print(sys.base_prefix)'], options).trim()
    const copyTree = (from, to, excluded = []) => {
      // Robocopy codes 0 through 7 indicate success, including newly copied files.
      try {
        execFileSync('robocopy.exe', [from, to, '/E', '/XJ', '/R:1', '/W:1', '/MT:8', '/NFL', '/NDL',
          '/XD', '__pycache__', ...excluded, '/XF', '*.pyc'], { ...options, timeout: 240000 })
      } catch (error) {
        if (!Number.isInteger(error.status) || error.status >= 8) throw error
      }
    }
    await mkdir(runtime, { recursive: true })
    const pyDlls = execFileSync(
      installedPython,
      ['-c', 'import sys; print(f"python{sys.version_info.major}{sys.version_info.minor}.dll")'],
      options,
    ).trim()
    for (const name of ['python.exe', 'python3.dll', pyDlls, 'vcruntime140.dll', 'vcruntime140_1.dll', 'LICENSE.txt']) {
      if (existsSync(join(base, name))) await cp(join(base, name), join(runtime, name))
    }
    copyTree(join(base, 'DLLs'), join(runtime, 'DLLs'))
    copyTree(join(base, 'Lib'), join(runtime, 'Lib'), ['site-packages'])
    copyTree(join(sidecarSrc, '.venv/Lib/site-packages'), join(runtime, 'Lib/site-packages'))
  }
  if (!existsSync(runtime)) throw Error('缺少本地 AI 运行库，请先运行 pnpm sidecar:setup')
  execFileSync(
    join(runtime, 'python.exe'),
    [
      '-I',
      '-B',
      '-c',
      'import onnxruntime, numpy, PIL, fastapi, torch, sherpa_onnx, whisperx, transformers, yt_dlp, yt_dlp_ejs, lancedb, pyarrow, opentimelineio, pyJianYingDraft, defusedxml\n' +
      'assert "DmlExecutionProvider" in onnxruntime.get_available_providers(), "DirectML missing"',
    ],
    { windowsHide: true, timeout: 60000 },
  )
}

try {
  await cp(dirname(electron), stage, {
    recursive: true,
    filter: (file) => !file.endsWith('default_app.asar'),
  })
  await rename(join(stage, 'electron.exe'), join(stage, exeName))
  await embedAppResources(join(stage, exeName))
  const app = join(stage, 'resources/app')
  await cp('apps/desktop/out', join(app, 'out'), { recursive: true })
  await cp('apps/desktop/assets', join(app, 'assets'), { recursive: true })
  await cp('vendor/bin', join(stage, 'resources/vendor/bin'), { recursive: true })
  for (const name of ['FFmpeg-LICENSE.txt', 'media-tools.json', 'yt-dlp.json']) {
    await cp(join('vendor', name), join(stage, 'resources/vendor', name))
  }
  await cp('THIRD_PARTY_NOTICES.md', join(stage, 'resources/THIRD_PARTY_NOTICES.md'))
  await bundleEffects(stage)
  await bundleSidecar(stage)
  await writeFile(
    join(stage, marker),
    JSON.stringify({ name: appName, version: appVersion, main: pkg.main }),
  )
  try {
    const current = JSON.parse(await readFile(join(target, marker), 'utf8'))
    if (current.name !== appName) throw Error('输出目录被占用')
    await rename(target, previous)
    rotated = true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  try {
    await rename(stage, target)
  } catch (error) {
    if (rotated) await rename(previous, target)
    throw error
  }
  if (rotated) await rm(previous, { recursive: true, force: true })
  console.log(join(target, exeName))
} finally {
  await rm(stage, { recursive: true, force: true })
}
