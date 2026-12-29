import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { availableParallelism, totalmem } from 'node:os'
import {
  exportQueue,
  type ExportQueue,
  id,
  migrateProject,
  schemaVersion,
  storedTemplate,
  type StoredTemplate,
  type TemplateSelection,
  type CanvasSize,
  type MediaAsset,
  type Project,
  type ProjectSummary,
  type RecoveryInfo,
  type SnapshotInfo,
  type StorageCategory,
  type StorageStats,
} from '@lumia/core-schema'
import { createProject } from '@lumia/editor-core'
import { z } from 'zod'
import { TemplateLuts } from './templateLuts'
import { checksum } from './tools'

type LoadedProject = { project: Project; warning?: string; recovery?: RecoveryInfo }

class DamagedDraft extends Error {}

const RETRYABLE_RENAME = new Set(['EPERM', 'EBUSY', 'EACCES'])
const snapshotName = /^\d{16}\.json$/

function allowMissing(error: unknown) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  return undefined
}

function parseProject(value: unknown, key: string) {
  if (value && typeof value === 'object' && 'schemaVersion' in value && Number(value.schemaVersion) > schemaVersion) {
    throw new RangeError('工程由更高版本创建')
  }
  const project = migrateProject(value)
  if (project.id !== key) throw Error('工程标识与目录不匹配')
  return project
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!sameJsonValue(a[i] === undefined ? null : a[i], b[i] === undefined ? null : b[i])) return false
    }
    return true
  }
  if (Array.isArray(b)) return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const leftKeys = Object.keys(left)
  let definedLeft = 0
  for (let i = 0; i < leftKeys.length; i++) {
    const key = leftKeys[i]
    const lv = left[key]
    if (lv === undefined) continue
    definedLeft++
    const rv = right[key]
    if (rv === undefined || !sameJsonValue(lv, rv)) return false
  }
  const rightKeys = Object.keys(right)
  let definedRight = 0
  for (let i = 0; i < rightKeys.length; i++) {
    if (right[rightKeys[i]] !== undefined) definedRight++
  }
  return definedLeft === definedRight
}

function sameProject(a: Project, b: Project) {
  if (a === b) return true
  if (a.id !== b.id || a.revision !== b.revision) return false
  return sameJsonValue(a, b)
}

function fileDigest(bytes: string | Buffer | undefined) {
  return bytes === undefined ? 'missing' : createHash('sha256').update(bytes).digest('hex')
}

async function readStoredFile(file: string) {
  const info = await lstat(file).catch(allowMissing)
  if (!info) return
  if (!info.isFile()) throw Error('工程文件路径无效，请检查 ' + file)
  return readFile(file)
}

async function checkDraftDirectory(dir: string) {
  if (!(await lstat(dir)).isDirectory() || await lstat(join(dir, '.lumia-deleted')).catch(allowMissing))
    throw Error('工程已删除或目录无效')
}

async function replaceStoredFile(file: string, content: string | Buffer, expected: string) {
  await atomic(file, content, async (from, to) => {
    // Recheck after fsync, including on each retry after a Windows sharing violation.
    if (fileDigest(await readStoredFile(file)) !== expected) throw Error('工程文件已更新，请重新打开工程')
    await rename(from, to)
  })
}

async function renameWithRetry(commit: () => Promise<void>) {
  for (let attempt = 0; ; attempt++) {
    try {
      await commit()
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!code || !RETRYABLE_RENAME.has(code) || attempt >= 4) throw error
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt))
    }
  }
}

async function archiveRecovery(path: string, expected: string) {
  const backup = path + '.' + randomUUID() + '.bak'
  await renameWithRetry(async () => {
    if (fileDigest(await readStoredFile(path)) !== expected) throw Error('恢复检查点已更新，请重新打开工程')
    await rename(path, backup)
  })
}

export async function atomic(path: string, content: string | Buffer, renameFn: typeof rename = rename) {
  const temp = path + '.' + randomUUID() + '.tmp'
  const handle = await open(temp, 'wx')
  let written: BigIntStats | undefined
  let version: BigIntStats | undefined
  async function ownTemp() {
    const current = await lstat(temp, { bigint: true }).catch(allowMissing)
    if (!written || !current?.isFile() || written.dev !== current.dev || written.ino !== current.ino ||
        written.birthtimeNs !== current.birthtimeNs || written.size !== current.size) return false
    // Capture Windows write timestamps after closing the handle, then verify on retries and cleanup.
    version ??= current
    return version.mtimeNs === current.mtimeNs && version.ctimeNs === current.ctimeNs
  }
  try {
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      written = await handle.stat({ bigint: true }).catch(() => undefined)
      await handle.close()
    }
    await renameWithRetry(async () => {
      if (!(await ownTemp())) throw Error('保存时临时文件已更改')
      await renameFn(temp, path)
    })
  } catch (error) {
    if (await ownTemp().catch(() => false)) await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

const templateList = z.array(storedTemplate).max(40).refine(
  (items) => new Set(items.map((item) => item.id)).size === items.length,
  '模板标识重复',
)
const templateDecoder = new TextDecoder('utf-8', { fatal: true })

async function readTemplateFile(file: string) {
  try {
    return await readFile(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

// Scan the ASCII delimiters before decoding each record. A write interrupted in the
// middle of a UTF-8 character must not damage the complete templates before it.
function recoverTemplateRecords(bytes: Buffer) {
  const records: unknown[] = []
  const opening = bytes.indexOf('[')
  if (opening < 0 || bytes.toString('utf8', 0, opening).trim()) return records
  let depth = 0
  let quoted = false
  let start = opening + 1
  for (let i = start; i < bytes.length; i++) {
    const ch = String.fromCharCode(bytes[i])
    if (quoted && ch === '\\') {
      i++
    } else if (ch === '"') {
      quoted = !quoted
    } else if (!quoted) {
      if (ch === '{' || ch === '[') depth++
      if (ch === '}' || ch === ']') depth--
      if (depth < 0) break
      if (ch === '}' && depth === 0) {
        try {
          records.push(JSON.parse(templateDecoder.decode(bytes.subarray(start, i + 1))))
        } catch {
          // Keep looking for the next complete record.
        }
      }
      if (ch === ',' && depth === 0) start = i + 1
    }
  }
  return records
}

function parseTemplateFile(bytes: Buffer) {
  const items: StoredTemplate[] = []
  const ids = new Set<string>()
  const invalidIds = new Set<string>()
  let raw: unknown
  let damaged = false
  try {
    raw = JSON.parse(templateDecoder.decode(bytes))
  } catch {
    raw = recoverTemplateRecords(bytes)
    damaged = true
  }
  if (!Array.isArray(raw)) return { items, invalidIds, damaged: true }
  for (const record of raw) {
    const parsed = storedTemplate.safeParse(record)
    if (!parsed.success || ids.has(parsed.data.id)) {
      damaged = true
      if (typeof record?.id === 'string') invalidIds.add(record.id)
      continue
    }
    items.push(parsed.data)
    ids.add(parsed.data.id)
  }
  for (const key of ids) invalidIds.delete(key)
  return { items, invalidIds, damaged }
}

function templateRevision(bytes: Buffer | undefined) {
  return bytes ? createHash('sha256').update(bytes).digest('hex') : 'missing'
}

export class Store {
  directory = ''
  private saved?: Project
  private savedDigest = 'missing'
  private templatesRevision?: string | null
  private templatePaths = new Map<string, string | undefined>()
  private checkpointProject?: Project
  private checkpointDigest = 'missing'
  private offeredRecovery?: RecoveryInfo
  private queueDigest: string | null = null
  private session = 0
  private static readonly pending = new Map<string, Promise<void>>()
  constructor(readonly root: string) {}

  private serialize<T>(write: () => Promise<T>) {
    // Keep the final digest check and rename ordered across Store instances.
    const key = resolve(this.root).toLowerCase()
    const action = (Store.pending.get(key) ?? Promise.resolve()).then(write)
    const release = () => {
      if (Store.pending.get(key) === tail) Store.pending.delete(key)
    }
    const tail = action.then(release, release)
    Store.pending.set(key, tail)
    return action
  }

  private async snapshots(dir = this.directory) {
    const folder = join(dir, 'snapshots')
    const info = await lstat(folder).catch(allowMissing)
    if (!info) return []
    if (!info.isDirectory()) throw Error('无效的工程快照目录')
    return (await readdir(folder, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && snapshotName.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse()
  }

  private async ensureFolders(dir: string) {
    for (const folder of ['media', 'proxy', 'cache', 'snapshots']) {
      await mkdir(join(dir, folder), { recursive: true })
    }
  }

  private defaultProxy() {
    const memory = totalmem() / 2 ** 30
    const cpus = availableParallelism()
    if (memory < 7 || cpus < 4) return 540 as const
    if (memory < 14 || cpus < 8) return 720 as const
    return 1080 as const
  }

  private async readRecovery(dir: string, key: string, warnings?: string[]) {
    const path = join(dir, 'recovery.json')
    const bytes = await readStoredFile(path)
    if (!bytes) return
    try {
      const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      const project = parseProject(raw?.project ?? raw, key)
      const savedAt = typeof raw?.savedAt === 'string' ? raw.savedAt : new Date().toISOString()
      return { project, savedAt, digest: fileDigest(bytes) }
    } catch (error) {
      if (error instanceof RangeError) throw error
      if (!warnings) throw new DamagedDraft('恢复检查点损坏，请检查 ' + path)
      await archiveRecovery(path, fileDigest(bytes))
      warnings.push('恢复检查点损坏，已保留原文件备份')
    }
  }

  private parseStoredProject(bytes: Buffer | undefined, key: string, name?: string) {
    if (!bytes) return
    try {
      const project = parseProject(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), key)
      if (name && project.revision !== Number(name.slice(0, 16))) return
      return { project, bytes }
    } catch (error) {
      if (error instanceof RangeError) throw error
      // Only malformed content can fall back to an older version. I/O errors propagate.
      return undefined
    }
  }

  private async readProject(file: string, key: string, name?: string) {
    return this.parseStoredProject(await readStoredFile(file), key, name)
  }

  private async findProject(dir: string, key: string) {
    await checkDraftDirectory(dir)
    const file = join(dir, 'project.json')
    const primary = await this.readProject(file, key)
    if (primary) return { file, ...primary }
    for (const name of await this.snapshots(dir)) {
      const snapshot = join(dir, 'snapshots', name)
      const backup = await this.readProject(snapshot, key, name)
      if (backup) return { file: snapshot, ...backup }
    }
  }

  private async loadById(key: string) {
    const dir = join(this.root, 'projects', id.parse(key))
    const found = await this.findProject(dir, key)
    const warnings: string[] = []
    const pending = await this.readRecovery(dir, key, found ? warnings : undefined)
    const project = found?.project ?? pending?.project
    if (!project) throw new DamagedDraft('工程和快照无法读取，请检查工程目录 ' + dir)
    await this.ensureFolders(dir)
    const file = join(dir, 'project.json')
    const content = found?.file === file ? found.bytes : JSON.stringify(project)
    if (found?.file !== file) {
      const damaged = await readStoredFile(file)
      if (this.parseStoredProject(damaged, key)) throw Error('工程文件已更新，请重新打开工程')
      if (damaged) await atomic(file + '.' + randomUUID() + '.bak', damaged)
      await replaceStoredFile(file, content, fileDigest(damaged))
      warnings.push(found ? '工程文件异常，已从最近快照恢复' : '工程文件异常，已从崩溃检查点恢复')
    }
    let recovery: RecoveryInfo | undefined
    let checkpointDigest = pending?.digest
    if (pending) {
      const identical = sameProject(pending.project, project)
      if (!identical && pending.project.revision >= project.revision) {
        recovery = { project: pending.project, savedAt: pending.savedAt }
      } else {
        const path = join(dir, 'recovery.json')
        if (found && identical) {
          if (fileDigest(await readStoredFile(path)) !== pending.digest) throw Error('恢复检查点已更新，请重新打开工程')
          try {
            await rm(path)
            checkpointDigest = undefined
          } catch (error) {
            if (!RETRYABLE_RENAME.has((error as NodeJS.ErrnoException).code ?? '')) throw error
            // The primary already contains this revision. Guard any later write with the retained digest.
            warnings.push('已保存的恢复检查点被占用，暂时保留原文件')
          }
        } else {
          await archiveRecovery(path, pending.digest)
          checkpointDigest = undefined
        }
      }
    }
    return {
      project, warning: warnings.join('\n') || undefined, recovery, digest: fileDigest(content),
      checkpointDigest,
      // A direct save between activation and renderer hydration must also detect a competing first write.
      queueDigest: await readStoredFile(join(dir, 'export-queue.json')).then(fileDigest, () => null),
    }
  }

  private activate({ digest, checkpointDigest, queueDigest, ...loaded }: LoadedProject & {
    digest: string; checkpointDigest?: string; queueDigest: string | null
  }) {
    this.directory = join(this.root, 'projects', loaded.project.id)
    this.saved = loaded.project
    this.savedDigest = digest
    this.session++
    this.queueDigest = queueDigest
    this.offeredRecovery = loaded.recovery
    this.checkpointProject = loaded.recovery?.project
    this.checkpointDigest = checkpointDigest ?? 'missing'
    return loaded
  }

  isCurrent(project: Project) {
    return this.saved === project
  }

  get projectSession() {
    return this.session
  }

  private parseQueue(bytes: Buffer | undefined, key: string) {
    if (!bytes) return
    const queue = exportQueue.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
    if (queue.projectId !== key) throw Error('导出队列与当前工程不匹配')
    return queue
  }

  saveExportQueue(queue: ExportQueue) {
    const session = this.session
    return this.serialize(async () => {
      if (session !== this.session || this.saved?.id !== queue.projectId)
        throw Error('工程已切换，无法写入原工程的导出队列')
      await checkDraftDirectory(this.directory)
      const file = join(this.directory, 'export-queue.json')
      const bytes = await readStoredFile(file)
      const digest = fileDigest(bytes)
      if (this.queueDigest !== digest)
        throw Error('导出队列已更新或尚未加载，请重新打开工程')
      let previous
      try {
        previous = this.parseQueue(bytes, queue.projectId)
      } catch (error) {
        if (!bytes) throw error
        await atomic(file + '.' + randomUUID() + '.bak', bytes)
      }
      // A pause or queue edit can arrive between publication and the renderer's job event.
      const completed = new Map(previous?.items.filter((item) => item.status === 'succeeded' && item.output)
        .map((item) => [item.id, item]))
      const items = queue.items.map((item) => {
        const delivered = completed.get(item.id)
        return delivered?.sceneId === item.sceneId ? delivered : item
      })
      const content = JSON.stringify({ ...queue, items })
      await replaceStoredFile(file, content, digest)
      this.queueDigest = fileDigest(content)
    })
  }

  completeExport(projectId: string, itemId: string, sceneId: string, output: string) {
    return this.serialize(async () => {
      const directory = join(this.root, 'projects', id.parse(projectId))
      await checkDraftDirectory(directory)
      const file = join(directory, 'export-queue.json')
      const bytes = await readStoredFile(file)
      const queue = this.parseQueue(bytes, projectId)
      const item = queue?.items.find((entry) => entry.id === itemId && entry.sceneId === sceneId)
      if (!item) throw Error('导出任务已更改或移除，请检查输出目录')
      if (item.status === 'succeeded') return
      item.status = 'succeeded'
      item.output = output
      delete item.error
      const digest = fileDigest(bytes)
      const content = JSON.stringify(queue)
      await replaceStoredFile(file, content, digest)
      if (this.saved?.id === projectId && this.queueDigest === digest) this.queueDigest = fileDigest(content)
    })
  }

  loadExportQueue(opening = true) {
    const session = this.session
    return this.serialize(async () => {
      if (session !== this.session) throw Error('工程已切换，请重新打开原工程')
      if (!this.saved) return
      if (opening) this.queueDigest = null
      const bytes = await readStoredFile(join(this.directory, 'export-queue.json'))
      const digest = fileDigest(bytes)
      if (opening) this.queueDigest = digest
      else if (this.queueDigest !== digest) throw Error('导出队列已更新，请重新打开工程')
      return this.parseQueue(bytes, this.saved.id)
    })
  }

  private async templateSnapshots() {
    try {
      const names = await readdir(join(this.root, 'template-snapshots'))
      return names.filter((name) => /^\d{16}\.json$/.test(name)).sort().reverse()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private async readTemplateLibrary() {
    const bytes = await readTemplateFile(join(this.root, 'templates.json'))
    const current = bytes && parseTemplateFile(bytes)
    if (current && current.items.length > 40) throw Error('模板库超过 40 个模板，请检查 templates.json')
    // A valid [] is an intentional deletion, even if older snapshots still contain templates.
    if (current && !current.damaged) return { bytes, items: current.items, recovered: false }
    const names = await this.templateSnapshots()
    if (!bytes && !names.length) return { bytes, items: [], recovered: false }

    const items = current?.items ?? []
    for (const name of names) {
      const backup = await readTemplateFile(join(this.root, 'template-snapshots', name))
      if (!backup) continue
      const snapshot = parseTemplateFile(backup)
      if (snapshot.damaged || snapshot.items.length > 40) continue
      // A file cut half way through a record can lose the ID as well as the closing bracket.
      if (!items.length || (bytes && backup.subarray(0, bytes.length).equals(bytes))) {
        if (bytes && !snapshot.items.length) break
        return { bytes, items: snapshot.items, recovered: true }
      }
      // Restore only the damaged records by ID. Other missing IDs may have been deleted.
      items.push(...snapshot.items.filter((entry) => current?.invalidIds.has(entry.id)))
      break
    }
    if (!items.length) throw Error('模板库损坏，找不到可恢复的模板。请检查 templates.json 和 template-snapshots 备份目录')
    if (items.length > 40) throw Error('恢复后超过 40 个模板，请检查 templates.json')
    return { bytes, items, recovered: true }
  }

  private templateLuts() {
    return new TemplateLuts(resolve(this.root), async (dir, key) =>
      !!(await this.findProject(dir, key) || await this.readRecovery(dir, key)))
  }

  // Background reads must not advance the open template editor's write revision.
  listTemplates(selection?: TemplateSelection, checkRevision = false): Promise<StoredTemplate[]> {
    const session = this.session
    return this.serialize(async () => {
      const { items, bytes } = await this.readTemplateLibrary()
      if (!selection) {
        await this.templateLuts().load(items)
        return items
      }
      if (session !== this.session || selection.projectId !== this.saved?.id)
        throw Error('工程已切换，请重新选择模板')
      if (checkRevision && this.templatesRevision !== templateRevision(bytes))
        throw Error('模板库有变化，请重新加载后再套用')
      const selected = items.filter((item) => item.id === selection.templateId)
      const paths = await this.templateLuts().load(selected, selection.projectId)
      if ([...paths.values()].includes(undefined))
        throw Error('模板 LUT 文件缺失或损坏，请恢复文件或重新导入 LUT 后再套用')
      return selected
    })
  }

  loadTemplates(mode?: 'catalog' | TemplateSelection): Promise<StoredTemplate[]> {
    if (typeof mode === 'object') return this.listTemplates(mode, true)
    return this.serialize(async () => {
      // A failed load must not grant the same write access as a new store on first use.
      this.templatesRevision = null
      const library = await this.readTemplateLibrary()
      const projectId = mode === 'catalog' ? undefined : this.saved?.id
      this.templatePaths = await this.templateLuts().load(library.items, projectId)
      this.templatesRevision = templateRevision(library.bytes)
      return library.items
    })
  }

  saveTemplates(items: StoredTemplate[], mode?: 'migrate') {
    return this.serialize(async () => {
      const parsed = templateList.parse(items)
      const current = await this.readTemplateLibrary()
      const revision = templateRevision(current.bytes)
      const needsReload = this.templatesRevision !== undefined || current.recovered
      if ((needsReload && this.templatesRevision !== revision) || (mode === 'migrate' && current.items.length)) {
        throw Error('模板库有变化，请重新加载后再保存')
      }
      // Legacy records may already refer to a missing LUT. Keep the reference for a later repair.
      const previousItems = mode === 'migrate' ? parsed : current.items
      const missingLuts = await this.templateLuts().save(parsed, previousItems, this.templatePaths)
      const next = Buffer.from(JSON.stringify(parsed))
      const folder = join(this.root, 'template-snapshots')
      await mkdir(folder, { recursive: true })
      const names = await this.templateSnapshots()
      let sequence = Math.max(Date.now(), Number(names[0]?.slice(0, 16) ?? 0) + 1)
      const snapshot = async (data: Buffer) => {
        const name = String(sequence++).padStart(16, '0') + '.json'
        await atomic(join(folder, name), data)
        names.unshift(name)
        return name
      }

      // Preserve the exact original separately from rotating, validated snapshots.
      if (current.recovered && current.bytes) {
        await atomic(join(this.root, 'templates-damaged-' + revision + '.json'), current.bytes)
      }
      if (current.bytes || current.recovered) {
        const previous = Buffer.from(JSON.stringify(current.items))
        const newest = names.length ? await readTemplateFile(join(folder, names[0])) : undefined
        if (!newest || !newest.equals(previous)) await snapshot(previous)
      }
      const pending = await snapshot(next)
      try {
        const file = join(this.root, 'templates.json')
        if (templateRevision(await readTemplateFile(file)) !== revision) {
          throw Error('模板库有变化，请重新加载后再保存')
        }
        await atomic(file, next)
      } catch (error) {
        await rm(join(folder, pending), { force: true })
        throw error
      }
      this.templatesRevision = templateRevision(next)
      for (const name of names.slice(12)) await rm(join(folder, name), { force: true }).catch(() => {})
      // Return the saved catalog without retaining temporary source paths in the editor.
      this.templatePaths = await this.templateLuts().load(parsed)
      return { catalog: parsed, missingLuts }
    })
  }

  load() {
    return this.serialize(async (): Promise<LoadedProject> => {
      const pointer = join(this.root, 'current')
      const bytes = await readStoredFile(pointer)
      const key = id.safeParse(bytes?.toString('utf8').trim())
      let damaged: DamagedDraft | undefined
      if (key.success) {
        const dir = join(this.root, 'projects', key.data)
        if ((await lstat(dir).catch(allowMissing))?.isDirectory() &&
            !(await lstat(join(dir, '.lumia-deleted')).catch(allowMissing))) {
          try {
            return this.activate(await this.loadById(key.data))
          } catch (error) {
            if (!(error instanceof DamagedDraft)) throw error
            damaged = error
          }
        }
      }

      const [recent] = await this.listProjects()
      if (!recent) {
        if (damaged) throw damaged
        if (bytes) throw Error('无法定位上次打开的工程，请检查工程目录 ' + this.root)
        return { project: await this.createDraft() }
      }
      const loaded = await this.loadById(recent.id)
      if (bytes) await atomic(pointer + '.' + randomUUID() + '.bak', bytes)
      await replaceStoredFile(pointer, recent.id, fileDigest(bytes))
      loaded.warning = [damaged?.message, '上次工程记录异常，已打开最近保存的工程', loaded.warning].filter(Boolean).join('\n')
      return this.activate(loaded)
    })
  }

  createNew(name?: string, canvas?: CanvasSize) {
    return this.serialize(() => this.createDraft(name, canvas))
  }

  private async createDraft(name?: string, canvas?: CanvasSize) {
    const fresh = createProject(name?.trim() || '未命名项目', canvas)
    fresh.settings.proxy = this.defaultProxy()
    const dir = join(this.root, 'projects', fresh.id)
    await this.ensureFolders(dir)
    const content = JSON.stringify(fresh)
    await atomic(join(dir, 'project.json'), content)
    await this.snapshot(dir, fresh)
    await atomic(join(this.root, 'current'), fresh.id)
    return this.activate({ project: fresh, digest: fileDigest(content), queueDigest: 'missing' }).project
  }

  switchTo(projectId: string) {
    return this.serialize(async () => {
      const loaded = await this.loadById(projectId)
      await atomic(join(this.root, 'current'), loaded.project.id)
      return this.activate(loaded)
    })
  }

  private async checkForChanges(checkpointOnly = false) {
    await checkDraftDirectory(this.directory)
    // A locked or missing primary must still allow the user to retain a crash checkpoint.
    const primary = readStoredFile(join(this.directory, 'project.json'))
    const bytes = await (checkpointOnly ? primary.catch(() => undefined) : primary)
    if ((!checkpointOnly || bytes) && (!bytes || fileDigest(bytes) !== this.savedDigest))
      throw Error('工程文件已更新，请重新打开工程')
    if (fileDigest(await readStoredFile(join(this.directory, 'recovery.json'))) !== this.checkpointDigest)
      throw Error('恢复检查点已更新，请重新打开工程')
  }

  checkpoint(p: Project) {
    const session = this.session
    return this.serialize(async () => {
      if (session !== this.session || this.saved?.id !== p.id || p.revision <= this.saved.revision) return
      if (this.checkpointProject && p.revision <= this.checkpointProject.revision) return
      await this.checkForChanges(true)
      if (this.offeredRecovery) await this.snapshot(this.directory, this.offeredRecovery.project)
      const payload = JSON.stringify({ savedAt: new Date().toISOString(), project: p })
      await replaceStoredFile(join(this.directory, 'recovery.json'), payload, this.checkpointDigest)
      this.checkpointDigest = fileDigest(payload)
      this.checkpointProject = p
      this.offeredRecovery = undefined
    })
  }

  restoreRecovery(projectId: string, revision: number) {
    const offered = this.offeredRecovery
    return this.serialize(async () => {
      if (this.saved?.id !== projectId) throw Error('工程已切换，请重新打开原工程')
      const recovery = await this.readRecovery(this.directory, projectId)
      if (!offered || offered !== this.offeredRecovery || !recovery || recovery.project.revision !== revision ||
          !sameProject(offered.project, recovery.project) || revision < this.saved.revision)
        throw Error('恢复检查点已更新或失效，请重新打开工程')
      const project = { ...recovery.project, revision: revision + 1 }
      await this.writeProject(project, true)
      this.session++
      return { project }
    })
  }

  discardRecovery() {
    const offered = this.offeredRecovery
    return this.serialize(async () => {
      if (!offered || offered !== this.offeredRecovery) return
      await this.checkForChanges()
      await rm(join(this.directory, 'recovery.json'), { force: true })
      this.checkpointDigest = 'missing'
      this.checkpointProject = undefined
      this.offeredRecovery = undefined
    })
  }

  private async cacheReferences(active: Iterable<MediaAsset>, previews: ReadonlyMap<string, boolean>) {
    if (!this.saved) throw Error('请先打开工程')
    const dir = this.directory
    const key = this.saved.id
    await checkDraftDirectory(dir)
    const retained = new Set<string>()
    const sources = new Map<string, { path: string; hash: string }[]>()
    function collect(assets: Iterable<MediaAsset>) {
      for (const item of assets) {
        retained.add(resolve(item.sourcePath).toLowerCase())
        for (const file of [item.proxyPath, item.thumbnail]) {
          if (!file) continue
          const path = resolve(file).toLowerCase()
          if (!previews.has(path)) continue
          // Relinking can leave different originals pointing at the same preview.
          const entries = sources.get(item.sourcePath) ?? []
          entries.push({ path, hash: item.hash })
          sources.set(item.sourcePath, entries)
        }
      }
    }
    collect(active)
    collect(this.saved.assets)
    if (this.checkpointProject) collect(this.checkpointProject.assets)
    const primary = await this.readProject(join(dir, 'project.json'), key)
    const recovery = await this.readRecovery(dir, key)
    if (primary) collect(primary.project.assets)
    if (recovery) collect(recovery.project.assets)
    for (const name of await this.snapshots(dir)) {
      const snapshot = await this.readProject(join(dir, 'snapshots', name), key, name)
      if (snapshot) collect(snapshot.project.assets)
    }
    return { retained, sources, saved: this.saved, checkpoint: this.checkpointProject }
  }

  async cacheStats(
    active: Iterable<MediaAsset>,
    candidates: Record<StorageCategory, string[]>,
    categories: ReadonlySet<StorageCategory>,
    checkIdle: () => void,
  ): Promise<StorageStats> {
    const session = this.session
    const previews = new Map<string, boolean>()
    for (const category of ['proxies', 'thumbnails'] as const) {
      for (const file of candidates[category]) previews.set(resolve(file).toLowerCase(), categories.has(category))
    }
    const { retained, sources, saved, checkpoint } = await this.serialize(() => this.cacheReferences(active, previews))
    const verified = new Map<string, Map<string, BigIntStats>>()
    for (const [source, entries] of sources) {
      if (categories.size) checkIdle()
      const info = await stat(source, { bigint: true }).catch(() => null)
      if (!info?.isFile()) {
        for (const { path } of entries) retained.add(path)
        continue
      }
      // Only deletion needs restoreMedia's full content check. Hash once per
      // original outside the write queue so checkpoints can still be saved.
      if (!entries.some(({ path }) => previews.get(path) && !retained.has(path))) continue
      const digest = await checksum(source).catch(() => undefined)
      for (const { path, hash } of entries) {
        if (hash !== digest) retained.add(path)
        else {
          const originals = verified.get(path) ?? new Map<string, BigIntStats>()
          originals.set(source, info)
          verified.set(path, originals)
        }
      }
    }

    async function canRemove(path: string) {
      const key = resolve(path).toLowerCase()
      if (retained.has(key)) return false
      for (const [source, before] of verified.get(key) ?? []) {
        const now = await stat(source, { bigint: true }).catch(() => null)
        if (!now?.isFile() || now.dev !== before.dev || now.ino !== before.ino || now.size !== before.size ||
            now.mtimeNs !== before.mtimeNs || now.ctimeNs !== before.ctimeNs || now.birthtimeNs !== before.birthtimeNs)
          return false
      }
      return true
    }

    async function summarize(category: StorageCategory) {
      const stats = { count: 0, bytes: 0, removable: 0 }
      for (const path of candidates[category]) {
        const removable = await canRemove(path)
        if (removable && categories.has(category)) {
          checkIdle()
          await rm(path, { force: true })
          continue
        }
        const info = await stat(path).catch(() => null)
        if (!info?.isFile()) continue
        stats.count++
        stats.bytes += info.size
        if (removable) stats.removable++
      }
      return stats
    }
    return this.serialize(async () => {
      if (session !== this.session || saved !== this.saved || checkpoint !== this.checkpointProject)
        throw Error('工程已更新，请重新检查缓存')
      if (categories.size) await this.checkForChanges()
      return {
        proxies: await summarize('proxies'),
        thumbnails: await summarize('thumbnails'),
        renders: await summarize('renders'),
        models: await summarize('models'),
      }
    })
  }

  async listSnapshots(): Promise<SnapshotInfo[]> {
    if (!this.saved) return []
    const key = this.saved.id
    const dir = join(this.directory, 'snapshots')
    const names = await this.snapshots(this.directory).catch(() => [] as string[])
    const out: SnapshotInfo[] = []
    for (const name of names) {
      try {
        const file = join(dir, name)
        const snapshot = await this.readProject(file, key, name)
        if (!snapshot) continue
        const info = await stat(file)
        out.push({ name, revision: snapshot.project.revision, updatedAt: info.mtime.toISOString() })
      } catch {
        // skip unreadable entry
      }
    }
    return out
  }

  restoreSnapshot(name: string, draft?: Project) {
    const session = this.session
    return this.serialize(async () => {
      if (!this.saved || !snapshotName.test(name)) throw Error('无效的备份快照名')
      if (session !== this.session) throw Error('工程已切换，请重新选择快照')
      const parsed = (await this.readProject(join(this.directory, 'snapshots', name), this.saved.id, name))?.project
      if (!parsed) throw Error('快照已损坏或不属于当前工程')
      const revision = Math.max(
        this.saved.revision, this.checkpointProject?.revision ?? -1, parsed.revision, draft?.revision ?? -1,
      ) + 1
      if (!Number.isSafeInteger(revision)) throw Error('工程版本超出范围')
      // Keep the selected snapshot available for retry until the restored primary commits.
      if (draft) await this.writeProject(draft, true, { beforeRestore: true })
      const restored: Project = { ...parsed, revision }
      await this.writeProject(restored, true)
      this.session++
      return { project: restored, warning: `已恢复到备份版本 rev ${parsed.revision}` }
    })
  }

  async listProjects(): Promise<ProjectSummary[]> {
    const projectsDir = join(this.root, 'projects')
    await mkdir(projectsDir, { recursive: true })
    const currentId = await readFile(join(this.root, 'current'), 'utf8')
      .then((s) => s.trim())
      .catch(() => this.saved?.id ?? '')
    const entries = await readdir(projectsDir, { withFileTypes: true })
    const summaries: ProjectSummary[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !id.safeParse(entry.name).success) continue
      const dir = join(projectsDir, entry.name)
      try {
        const found = await this.findProject(dir, entry.name)
        const parsed = found?.project ?? (await this.readRecovery(dir, entry.name))?.project
        if (!parsed) continue
        const info = await stat(found?.file ?? join(dir, 'recovery.json'))
        summaries.push({
          id: parsed.id,
          name: parsed.name,
          revision: parsed.revision,
          updatedAt: info.mtime.toISOString(),
          canvas: parsed.canvas,
          current: parsed.id === currentId,
        })
      } catch {
        // Ignore corrupted or incomplete directories in listing
      }
    }
    return summaries.sort((a, b) => Number(b.current) - Number(a.current) || b.updatedAt.localeCompare(a.updatedAt))
  }

  deleteProject(projectId: string) {
    return this.serialize(async () => {
      const key = id.parse(projectId)
      const currentId = (await readFile(join(this.root, 'current'), 'utf8')).trim()
      if ([currentId, this.saved?.id].some((id) => id?.toLowerCase() === key.toLowerCase()))
        throw Error('无法删除当前打开的工程，请先切换到其他工程')
      const dir = join(this.root, 'projects', key)
      if (!(await this.findProject(dir, key)) && !(await this.readRecovery(dir, key)))
        throw Error('找不到对应工程')
      // Imported media can be referenced by other drafts. Hide only this draft in place.
      const marker = await open(join(dir, '.lumia-deleted'), 'wx')
      await marker.close()
      return this.listProjects()
    })
  }

  save(p: Project, important: boolean) {
    const session = this.session
    return this.serialize(() => {
      if (session !== this.session) throw Error('工程已切换，请重新打开原工程')
      return this.writeProject(p, important)
    })
  }

  private async snapshot(dir: string, value: Project) {
    const folder = join(dir, 'snapshots')
    if (!(await lstat(folder)).isDirectory()) throw Error('无效的工程快照目录')
    const name = String(value.revision).padStart(16, '0') + '.json'
    const file = join(folder, name)
    const previous = await readStoredFile(file)
    if (previous) {
      try {
        const parsed = parseProject(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(previous)), value.id)
        if (sameProject(parsed, value)) return
      } catch (error) {
        if (error instanceof RangeError) throw error
      }
      await atomic(file + '.' + randomUUID() + '.bak', previous)
    }
    const content = JSON.stringify(value)
    await replaceStoredFile(file, content, fileDigest(previous))
    return { file, previous, content }
  }

  private async rotateSnapshots(key: string) {
    const names = await this.snapshots()
    if (names.length <= 12) return
    let count = 0
    for (const name of names) {
      const file = join(this.directory, 'snapshots', name)
      if (await this.readProject(file, key, name) && ++count > 12) await rm(file, { force: true })
    }
  }

  private async writeProject(p: Project, important: boolean, { beforeRestore = false } = {}) {
    if (this.saved?.id !== p.id || this.saved.revision > p.revision ||
        (this.saved.revision === p.revision && !sameProject(this.saved, p)))
      throw Error('拒绝过期工程')
    if (!Number.isSafeInteger(p.revision)) throw Error('工程版本超出范围')
    const checkpoint = this.checkpointProject
    if (checkpoint?.revision === p.revision && !sameProject(checkpoint, p)) throw Error('拒绝过期工程')
    // A retry can carry the draft already committed by the previous attempt.
    if (beforeRestore && p.revision === this.saved.revision) return
    await this.checkForChanges()
    const superseded = checkpoint && checkpoint.revision <= p.revision
    if (important) await this.snapshot(this.directory, this.saved)
    if (superseded && !sameProject(checkpoint, p)) await this.snapshot(this.directory, checkpoint)
    const pending = await this.snapshot(this.directory, p)
    const content = pending?.content ?? JSON.stringify(p)
    try {
      await replaceStoredFile(join(this.directory, 'project.json'), content, this.savedDigest)
    } catch (error) {
      if (pending?.previous) {
        await replaceStoredFile(pending.file, pending.previous, fileDigest(content)).catch(() => {})
      } else if (pending && (await readStoredFile(pending.file).catch(() => undefined))?.equals(Buffer.from(content))) {
        await rm(pending.file, { force: true }).catch(() => {})
      }
      throw error
    }
    this.saved = p
    this.savedDigest = fileDigest(content)
    if (superseded) {
      const path = join(this.directory, 'recovery.json')
      try {
        if (fileDigest(await readStoredFile(path)) === this.checkpointDigest) {
          await rm(path, { force: true })
          this.checkpointDigest = 'missing'
        }
      } catch {
        // A locked checkpoint can be retired on the next open.
      }
      this.checkpointProject = undefined
      this.offeredRecovery = undefined
    }
    // Once project.json has been committed, rotation cannot turn success into a failed save.
    if (!beforeRestore) await this.rotateSnapshots(p.id).catch(() => {})
  }
}
