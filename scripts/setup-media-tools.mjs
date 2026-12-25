import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { execFileSync } from 'node:child_process'
import { join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../vendor/', import.meta.url))
const manifest = JSON.parse(await readFile(join(root, 'media-tools.json'), 'utf8'))
if (process.platform + '-' + process.arch !== manifest.platform)
  throw Error('目前仅锁定 Windows x64 媒体工具')
const target = join(root, 'bin')
await mkdir(target, { recursive: true })
const cache = await mkdtemp(join(root, '.setup-'))
async function matches(file, sha) {
  const hash = createHash('sha256')
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    return hash.digest('hex') === sha
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    return false
  }
}
async function fetchTools() {
  const zip = join(cache, 'ffmpeg.zip')
  const response = await fetch(manifest.url, { signal: AbortSignal.timeout(300000) })
  if (!response.ok) throw Error('FFmpeg 下载失败 ' + response.status)
  await pipeline(response.body, createWriteStream(zip))
  if (!(await matches(zip, manifest.archive))) throw Error('下载包校验失败')
  execFileSync(
    'tar.exe',
    ['-xf', zip, '-C', cache, ...Object.keys(manifest.files).map((name) => manifest.folder + '/' + name)],
    { timeout: 90000, windowsHide: true, maxBuffer: 65536 },
  )
}
try {
  let fetched = false
  for (const [name, sha] of Object.entries(manifest.files)) {
    const destination = join(target, name)
    if (!(await matches(destination, sha))) {
      let source
      for (const dir of process.env.PATH.split(delimiter).filter(Boolean)) {
        if (await matches(join(dir, name), sha)) {
          source = join(dir, name)
          break
        }
      }
      if (!source && !fetched) {
        await fetchTools()
        fetched = true
      }
      const temp = join(cache, randomUUID())
      await copyFile(source ?? join(cache, manifest.folder, name), temp)
      if (!(await matches(temp, sha))) throw Error(name + ' 校验失败')
      await rename(temp, destination)
    }
    const version = execFileSync(destination, ['-version'], {
      timeout: 5000,
      windowsHide: true,
      encoding: 'utf8',
    })
    if (!version.includes('version ' + manifest.version + '-')) throw Error('工具版本不匹配')
    console.log(name, manifest.version, 'SHA256 已验证')
  }
} finally {
  await rm(cache, { recursive: true, force: true })
}
