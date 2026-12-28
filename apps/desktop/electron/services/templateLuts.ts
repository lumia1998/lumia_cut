import { createHash } from 'node:crypto'
import { lstat, mkdir, open, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, sep } from 'node:path'
import { allClips, id, type ClipFilter, type StoredTemplate } from '@lumia/core-schema'
import { parseCube } from './lut'

// Only the library uses these relative references. Scenes always receive a project file.
const archived = /^template-luts\/([a-f0-9]{64})(?:-\d+)?\.cube$/
const device = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i
const maxBytes = 128 * 1024 ** 2 // Same input limit as readCube.

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

// Apply only to source reads. A failed write must never produce an ungraded scene.
function unavailable(error: NodeJS.ErrnoException) {
  if (error.code && !['ENOENT', 'ENOTDIR', 'EINVAL', 'ENAMETOOLONG', 'ELOOP'].includes(error.code)) throw error
  return undefined
}

function lutFailure(action: string, cause: NodeJS.ErrnoException): never {
  const code = cause.code ? ' (' + cause.code + ')' : ''
  throw new Error('模板 LUT ' + action + '失败' + code + '，请检查磁盘空间和目录权限后重试', { cause })
}

function* filters(items: StoredTemplate[]) {
  for (const item of items) {
    for (const clip of allClips(item.template.scene.tracks)) {
      if ('filter' in clip && clip.filter) yield [item.id + '/' + clip.id, clip.filter] as const
    }
  }
}

function setLut(filter: ClipFilter, path?: string) {
  if (path) filter.lutPath = path
  else {
    delete filter.lutPath
    delete filter.lutName
  }
}

async function directory(path: string, create = false) {
  if (create) {
    await mkdir(path).catch((error) => {
      if (error.code !== 'EEXIST') throw error
    })
  }
  // Check each component separately, including Windows junctions.
  if (!(await lstat(path)).isDirectory()) throw Error('无效的 LUT 目录')
}

async function readBytes(file: string) {
  const info = await lstat(file, { bigint: true })
  if (!info.isFile() || info.nlink !== 1n || info.size > maxBytes) throw Error('无效的 LUT 文件')
  const handle = await open(file, 'r')
  try {
    const opened = await handle.stat({ bigint: true })
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size || opened.nlink !== 1n)
      throw Error('LUT 文件已更改')
    const bytes = await handle.readFile()
    if (bytes.length > maxBytes) throw Error('LUT 文件过大')
    return bytes
  } finally {
    await handle.close()
  }
}

async function keepCopy(folder: string, hash: string, bytes: Buffer) {
  await directory(folder, true)
  // An unrelated file can already have the chosen name. Never replace it, even on a race.
  for (let index = 0; ; index++) {
    const file = join(folder, hash + (index ? '-' + index : '') + '.cube')
    const handle = await open(file, 'wx').catch((error) => {
      if (error.code !== 'EEXIST') throw error
    })
    if (!handle) {
      if ((await readBytes(file)).equals(bytes)) return file
      continue
    }
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } catch (error) {
      const own = await handle.stat({ bigint: true }).catch(() => undefined)
      const current = await lstat(file, { bigint: true }).catch(() => undefined)
      if (own && current?.isFile() && current.dev === own.dev && current.ino === own.ino)
        await unlink(file).catch(() => {})
      throw error
    } finally {
      await handle.close()
    }
    return file
  }
}

// One pass per serialized library operation. Cache paths only, never large LUT buffers.
export class TemplateLuts {
  private readonly projects = new Set<string>()

  constructor(
    private readonly root: string,
    private readonly validProject: (dir: string, key: string) => Promise<boolean>,
  ) {}

  private async project(key: string) {
    if (!id.safeParse(key).success || device.test(key)) throw Error('无效的 LUT 工程标识')
    const projects = join(this.root, 'projects')
    const dir = join(projects, key)
    if (!this.projects.has(key)) {
      await directory(this.root)
      await directory(projects)
      if (!await this.validProject(dir, key)) throw Error('无效的 LUT 来源工程')
      this.projects.add(key)
    }
    return join(dir, 'luts')
  }

  private async projectCube(path: string) {
    const name = basename(path)
    const owner = basename(dirname(dirname(path)))
    if (device.test(name) || /[\\/:]/.test(name) || extname(name).toLowerCase() !== '.cube' ||
        path.replaceAll('/', sep) !== join(this.root, 'projects', owner, 'luts', name))
      throw Error('无效的工程 LUT 路径')
    const folder = await this.project(owner)
    await directory(folder)
    const file = join(folder, name)
    const bytes = await readBytes(file)
    parseCube(bytes)
    return { file, bytes }
  }

  private async archive(path: string) {
    const source = await this.projectCube(path).catch(unavailable)
    if (!source) return
    const saved = await keepCopy(join(this.root, 'template-luts'), digest(source.bytes), source.bytes)
    return 'template-luts/' + basename(saved)
  }

  private async archivedCube(path: string, hash: string, folder: string) {
    const local = join(folder, hash + '.cube')
    const existing = await directory(folder).then(() => readBytes(local)).catch(unavailable)
    if (existing && digest(existing) === hash) {
      parseCube(existing)
      return { file: local, bytes: existing }
    }
    await directory(join(this.root, 'template-luts'))
    const file = join(this.root, path)
    const bytes = await readBytes(file)
    if (digest(bytes) !== hash) throw Error('模板 LUT 内容已更改')
    parseCube(bytes)
    return { file, bytes }
  }

  private async materialize(path: string, key: string) {
    const folder = await this.project(key)
    const match = archived.exec(path)
    // Older libraries contain the absolute path originally returned by pickLut.
    const source = await (match ? this.archivedCube(path, match[1], folder) : this.projectCube(path)).catch(unavailable)
    if (!source || dirname(source.file) === folder) return source?.file
    return keepCopy(folder, match?.[1] ?? digest(source.bytes), source.bytes)
  }

  async load(items: StoredTemplate[], projectId?: string) {
    const paths = new Map<string, string | undefined>()
    for (const [, filter] of filters(items)) {
      const path = filter.lutPath
      if (!path) continue
      if (!paths.has(path)) {
        const local = projectId && await this.materialize(path, projectId).catch((error) => lutFailure('写入当前工程', error))
        paths.set(path, local)
      }
      setLut(filter, paths.get(path))
    }
    return paths
  }

  async save(items: StoredTemplate[], current: StoredTemplate[], views: ReadonlyMap<string, string | undefined>) {
    const previous = new Map(filters(current))
    const paths = new Map<string, string | undefined>()
    let missingLuts = 0
    for (const [key, filter] of filters(items)) {
      const original = previous.get(key)
      const path = filter.lutPath
      // The editor saves the whole list. Keep an unavailable original intact, even after a rename.
      if (original?.lutPath && views.has(original.lutPath) && views.get(original.lutPath) === path &&
          (!path || archived.test(original.lutPath))) {
        filter.lutPath = original.lutPath
        if (!path) filter.lutName = original.lutName
        continue
      }
      if (!path) continue
      if (!paths.has(path)) paths.set(path, await this.archive(path).catch((error) => lutFailure('存档', error)))
      const saved = paths.get(path)
      if (saved) filter.lutPath = saved
      else if (path === original?.lutPath) missingLuts++
      else {
        throw Error('模板 LUT 文件缺失或损坏，请恢复文件或重新导入 LUT 后再保存')
      }
    }
    return missingLuts
  }
}
