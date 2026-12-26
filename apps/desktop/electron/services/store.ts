import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { availableParallelism, totalmem } from 'node:os'
import {
  id,
  migrateProject,
  schemaVersion,
  type CanvasSize,
  type Project,
  type ProjectSummary,
} from '@lumia/core-schema'
import { createProject } from '@lumia/editor-core'

async function atomic(path: string, content: string) {
  const temp = path + '.' + randomUUID() + '.tmp'
  const handle = await open(temp, 'wx')
  try {
    await handle.writeFile(content)
    await handle.sync()
    await handle.close()
    await rename(temp, path)
  } finally {
    await handle.close()
    await rm(temp, { force: true })
  }
}

export class Store {
  directory = ''
  private saved?: Project
  private tail = Promise.resolve()
  constructor(readonly root: string) {}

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

  private async loadById(key: string): Promise<{ project: Project; warning?: string }> {
    const dir = join(this.root, 'projects', id.parse(key))
    await this.ensureFolders(dir)
    const files = ['project.json', ...(await this.snapshots(dir)).map((name) => join('snapshots', name))]
    for (const file of files) {
      try {
        const value = JSON.parse(await readFile(join(dir, file), 'utf8'))
        if (value?.schemaVersion > schemaVersion) throw new RangeError('工程由更高版本创建')
        const project = migrateProject(value)
        if (project.id !== key) continue
        this.directory = dir
        this.saved = project
        if (file === 'project.json') return { project }
        await atomic(join(dir, 'project.json'), JSON.stringify(project))
        return { project, warning: '工程文件异常，已从最近快照恢复' }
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
    throw new Error('工程和快照无法读取，请检查工程目录 ' + dir)
  }

  async load(): Promise<{ project: Project; warning?: string }> {
    const pointer = join(this.root, 'current')
    let key: string | null = null
    try {
      key = id.parse((await readFile(pointer, 'utf8')).trim())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (!key) return { project: await this.createNew() }
    return this.loadById(key)
  }

  async createNew(name?: string, canvas?: CanvasSize): Promise<Project> {
    await this.tail
    const fresh = createProject(name?.trim() || '未命名项目', canvas)
    fresh.settings.proxy = this.defaultProxy()
    this.directory = join(this.root, 'projects', fresh.id)
    this.saved = undefined
    await this.ensureFolders(this.directory)
    await this.save(fresh, true)
    await atomic(join(this.root, 'current'), fresh.id)
    return fresh
  }

  async switchTo(projectId: string): Promise<{ project: Project; warning?: string }> {
    await this.tail
    const loaded = await this.loadById(projectId)
    await atomic(join(this.root, 'current'), loaded.project.id)
    return loaded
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

  async deleteProject(projectId: string): Promise<ProjectSummary[]> {
    await this.tail
    const key = id.parse(projectId)
    const currentId = await readFile(join(this.root, 'current'), 'utf8')
      .then((s) => s.trim())
      .catch(() => this.saved?.id ?? '')
    if (key === currentId) throw Error('无法删除当前打开的工程，请先切换到其他工程')
    await rm(join(this.root, 'projects', key), { recursive: true, force: true, maxRetries: 3 })
    return this.listProjects()
  }

  save(p: Project, important: boolean) {
    const action = this.tail.then(async () => {
      if (this.saved && (this.saved.id !== p.id || this.saved.revision > p.revision))
        throw Error('拒绝过期工程')
      const snapshots = join(this.directory, 'snapshots')
      const previous = this.saved
      const snapshot = async (value: Project) => {
        const name = String(value.revision).padStart(16, '0') + '.json'
        await atomic(join(snapshots, name), JSON.stringify(value))
      }
      if (important && previous) await snapshot(previous)
      await atomic(join(this.directory, 'project.json'), JSON.stringify(p))
      this.saved = p
      await snapshot(p)
      for (const name of (await this.snapshots()).slice(12)) await rm(join(snapshots, name))
    })
    this.tail = action.catch(() => {})
    return action
  }
}
