import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { availableParallelism, totalmem } from 'node:os'
import { id, migrateProject, schemaVersion, type Project } from '@lumia/core-schema'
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
  private async snapshots() {
    return (await readdir(join(this.directory, 'snapshots')))
      .filter((s) => s.endsWith('.json'))
      .sort()
      .reverse()
  }
  async load(): Promise<{ project: Project; warning?: string }> {
    const pointer = join(this.root, 'current')
    const fresh = createProject()
    let key: string
    try {
      key = id.parse(await readFile(pointer, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      key = fresh.id
    }
    this.directory = join(this.root, 'projects', key)
    for (const folder of ['media', 'proxy', 'cache', 'snapshots']) {
      await mkdir(join(this.directory, folder), { recursive: true })
    }
    if (key === fresh.id) {
      const memory = totalmem() / 2 ** 30
      const cpus = availableParallelism()
      if (memory < 7 || cpus < 4) fresh.settings.proxy = 540
      else if (memory < 14 || cpus < 8) fresh.settings.proxy = 720
      await this.save(fresh, true)
      await atomic(pointer, key)
      return { project: fresh }
    }
    const files = ['project.json', ...(await this.snapshots()).map((name) => join('snapshots', name))]
    for (const file of files) {
      try {
        const value = JSON.parse(await readFile(join(this.directory, file), 'utf8'))
        if (value?.schemaVersion > schemaVersion) throw new RangeError('工程由更高版本创建')
        const project = migrateProject(value)
        if (project.id !== key) continue
        this.saved = project
        if (file === 'project.json') return { project }
        await atomic(join(this.directory, 'project.json'), JSON.stringify(project))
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
    throw new Error('工程和快照无法读取，请检查工程目录 ' + this.directory)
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
