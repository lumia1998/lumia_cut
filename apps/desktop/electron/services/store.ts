import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { availableParallelism, totalmem } from 'node:os'
import {
  exportQueue,
  type ExportQueue,
  id,
  migrateProject,
  schemaVersion,
  storedTemplate,
  type StoredTemplate,
  type CanvasSize,
  type Project,
  type ProjectSummary,
  type RecoveryInfo,
  type SnapshotInfo,
} from '@lumia/core-schema'
import { createProject } from '@lumia/editor-core'
import { z } from 'zod'

type LoadedProject = { project: Project; warning?: string; recovery?: RecoveryInfo }

const RETRYABLE_RENAME = new Set(['EPERM', 'EBUSY', 'EACCES'])

async function renameWithRetry(from: string, to: string, renameFn: typeof rename = rename) {
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFn(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!code || !RETRYABLE_RENAME.has(code) || attempt >= 4) throw error
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt))
    }
  }
}

export async function atomic(path: string, content: string, renameFn: typeof rename = rename) {
  const temp = path + '.' + randomUUID() + '.tmp'
  const handle = await open(temp, 'wx')
  let closed = false
  try {
    await handle.writeFile(content)
    await handle.sync()
    await handle.close()
    closed = true
    await renameWithRetry(temp, path, renameFn)
  } finally {
    if (!closed) await handle.close().catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
  }
}

export class Store {
  directory = ''
  private saved?: Project
  private checkpointRevision = -1
  private tail = Promise.resolve()
  constructor(readonly root: string) {}

  private serialize<T>(write: () => Promise<T>) {
    const action = this.tail.then(write)
    this.tail = action.then(() => {}, () => {})
    return action
  }

  private async snapshots(dir = this.directory) {
    return (await readdir(join(dir, 'snapshots')))
      .filter((s) => s.endsWith('.json'))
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

  private async readRecovery(dir: string, key: string): Promise<RecoveryInfo | undefined> {
    try {
      const raw = JSON.parse(await readFile(join(dir, 'recovery.json'), 'utf8')) as {
        savedAt?: string
        project?: unknown
      }
      const candidate = raw?.project ?? raw
      if (candidate && typeof candidate === 'object' && 'schemaVersion' in candidate && (candidate as { schemaVersion: number }).schemaVersion > schemaVersion) {
        return undefined
      }
      const parsed = migrateProject(candidate)
      if (parsed.id !== key) return undefined
      return { project: parsed, savedAt: typeof raw?.savedAt === 'string' ? raw.savedAt : new Date().toISOString() }
    } catch {
      return undefined
    }
  }

  private async loadById(key: string): Promise<LoadedProject> {
    const dir = join(this.root, 'projects', id.parse(key))
    await this.ensureFolders(dir)
    const pendingRecovery = await this.readRecovery(dir, key)
    const files = ['project.json', ...(await this.snapshots(dir)).map((name) => join('snapshots', name))]
    for (const file of files) {
      try {
        const value = JSON.parse(await readFile(join(dir, file), 'utf8'))
        if (value?.schemaVersion > schemaVersion) throw new RangeError('工程由更高版本创建')
        const project = migrateProject(value)
        if (project.id !== key) continue
        const recovery =
          pendingRecovery && pendingRecovery.project.revision > project.revision ? pendingRecovery : undefined
        if (!recovery && pendingRecovery) await rm(join(dir, 'recovery.json'), { force: true }).catch(() => {})
        if (file === 'project.json') return { project, ...(recovery ? { recovery } : {}) }
        await atomic(join(dir, 'project.json'), JSON.stringify(project))
        return { project, warning: '工程文件异常，已从最近快照恢复', ...(recovery ? { recovery } : {}) }
      } catch (error) {
        if (error instanceof RangeError) throw error
        if (
          !(error instanceof SyntaxError) &&
          (error as Error).name !== 'ZodError' &&
          (error as NodeJS.ErrnoException).code !== 'ENOENT'
        )
          throw error
      }
    }
    if (pendingRecovery) {
      await atomic(join(dir, 'project.json'), JSON.stringify(pendingRecovery.project))
      await rm(join(dir, 'recovery.json'), { force: true }).catch(() => {})
      return { project: pendingRecovery.project, warning: '工程文件异常，已从崩溃检查点恢复' }
    }
    throw new Error('工程和快照无法读取，请检查工程目录 ' + dir)
  }

  private activate(loaded: LoadedProject) {
    this.directory = join(this.root, 'projects', loaded.project.id)
    this.saved = loaded.project
    this.checkpointRevision = loaded.recovery?.project.revision ?? -1
    return loaded
  }

  isCurrent(project: Project) {
    return this.saved === project
  }

  saveExportQueue(queue: ExportQueue) {
    return this.serialize(async () => {
      if (this.saved?.id !== queue.projectId) throw Error('工程已切换，无法写入原工程的导出队列')
      await atomic(join(this.directory, 'export-queue.json'), JSON.stringify(queue))
    })
  }

  loadExportQueue() {
    return this.serialize(async () => {
      const file = join(this.directory, 'export-queue.json')
      try {
        const queue = exportQueue.parse(JSON.parse(await readFile(file, 'utf8')))
        if (queue.projectId !== this.saved?.id) throw Error('导出队列与当前工程不匹配')
        return queue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    })
  }

  loadTemplates(): Promise<StoredTemplate[]> {
    return this.serialize(async () => {
      const file = join(this.root, 'templates.json')
      try {
        const raw = JSON.parse(await readFile(file, 'utf8'))
        if (!Array.isArray(raw)) return []
        const out: StoredTemplate[] = []
        for (const item of raw) {
          const parsed = storedTemplate.safeParse(item)
          if (parsed.success) out.push(parsed.data)
          if (out.length >= 40) break
        }
        return out
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        return []
      }
    })
  }

  saveTemplates(items: StoredTemplate[]) {
    return this.serialize(async () => {
      const valid = z.array(storedTemplate).max(40).parse(items)
      await mkdir(this.root, { recursive: true })
      await atomic(join(this.root, 'templates.json'), JSON.stringify(valid))
    })
  }

  load() {
    return this.serialize(async (): Promise<LoadedProject> => {
      const pointer = join(this.root, 'current')
      let key: string
      try {
        key = id.parse((await readFile(pointer, 'utf8')).trim())
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return { project: await this.createDraft() }
      }
      return this.activate(await this.loadById(key))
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
    await atomic(join(dir, 'project.json'), JSON.stringify(fresh))
    await this.snapshot(dir, fresh)
    await atomic(join(this.root, 'current'), fresh.id)
    return this.activate({ project: fresh }).project
  }

  switchTo(projectId: string) {
    return this.serialize(async () => {
      const loaded = await this.loadById(projectId)
      await atomic(join(this.root, 'current'), loaded.project.id)
      return this.activate(loaded)
    })
  }

  checkpoint(p: Project) {
    return this.serialize(async () => {
      if (this.saved?.id !== p.id || p.revision <= Math.max(this.saved.revision, this.checkpointRevision)) return
      const payload = JSON.stringify({ savedAt: new Date().toISOString(), project: p })
      await atomic(join(this.directory, 'recovery.json'), payload)
      this.checkpointRevision = p.revision
    })
  }

  restoreRecovery(projectId: string, revision: number) {
    return this.serialize(async () => {
      if (this.saved?.id !== projectId) throw Error('工程已切换，请重新打开原工程')
      const recovery = await this.readRecovery(this.directory, projectId)
      if (!recovery || recovery.project.revision !== revision || revision <= this.saved.revision)
        throw Error('恢复检查点已更新或失效，请重新打开工程')
      const project = { ...recovery.project, revision: revision + 1 }
      await this.writeProject(project, true)
      return { project }
    })
  }

  discardRecovery() {
    const directory = this.directory
    return this.serialize(async () => {
      if (!directory || directory !== this.directory) return
      await rm(join(directory, 'recovery.json'), { force: true })
      this.checkpointRevision = -1
    })
  }

  async listSnapshots(): Promise<SnapshotInfo[]> {
    if (!this.directory) return []
    const dir = join(this.directory, 'snapshots')
    const names = await this.snapshots(this.directory).catch(() => [] as string[])
    const out: SnapshotInfo[] = []
    for (const name of names) {
      try {
        const info = await stat(join(dir, name))
        const revision = Number(name.replace(/\.json$/, ''))
        if (Number.isFinite(revision)) {
          out.push({ name, revision, updatedAt: info.mtime.toISOString() })
        }
      } catch {
        // skip unreadable entry
      }
    }
    return out
  }

  restoreSnapshot(name: string) {
    const directory = this.directory
    return this.serialize(async () => {
      if (!directory || !/^[0-9]{16}\.json$/.test(name)) throw Error('无效的备份快照名')
      if (directory !== this.directory) throw Error('工程已切换，请重新选择快照')
      const raw = JSON.parse(await readFile(join(directory, 'snapshots', name), 'utf8'))
      const parsed = migrateProject(raw)
      if (parsed.id !== this.saved?.id) throw Error('快照不属于当前工程')
      const restored: Project = {
        ...parsed,
        revision: Math.max(this.saved.revision, this.checkpointRevision, parsed.revision) + 1,
      }
      await this.writeProject(restored, true)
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
      const file = join(projectsDir, entry.name, 'project.json')
      try {
        const [raw, info] = await Promise.all([readFile(file, 'utf8'), stat(file)])
        const parsed = migrateProject(JSON.parse(raw))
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
      const currentId = await readFile(join(this.root, 'current'), 'utf8')
        .then((s) => s.trim())
        .catch(() => this.saved?.id ?? '')
      if (key === currentId || key === this.saved?.id) throw Error('无法删除当前打开的工程，请先切换到其他工程')
      await rm(join(this.root, 'projects', key), { recursive: true, force: true, maxRetries: 3 })
      return this.listProjects()
    })
  }

  save(p: Project, important: boolean) {
    return this.serialize(() => this.writeProject(p, important))
  }

  private snapshot(dir: string, value: Project) {
    const name = String(value.revision).padStart(16, '0') + '.json'
    return atomic(join(dir, 'snapshots', name), JSON.stringify(value))
  }

  private async writeProject(p: Project, important: boolean) {
    if (this.saved && (this.saved.id !== p.id || this.saved.revision > p.revision))
      throw Error('拒绝过期工程')
    const snapshots = join(this.directory, 'snapshots')
    if (important && this.saved) await this.snapshot(this.directory, this.saved)
    await atomic(join(this.directory, 'project.json'), JSON.stringify(p))
    this.saved = p
    if (this.checkpointRevision >= 0 && this.checkpointRevision <= p.revision) {
      await rm(join(this.directory, 'recovery.json'), { force: true }).catch(() => {})
      this.checkpointRevision = -1
    }
    await this.snapshot(this.directory, p)
    for (const name of (await this.snapshots()).slice(12)) await rm(join(snapshots, name))
  }
}
