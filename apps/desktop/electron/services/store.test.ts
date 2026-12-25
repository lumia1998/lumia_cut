import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Store } from './store'

test('atomic saves, stale requests, retained snapshots and recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-store-'))
  try {
    const store = new Store(root)
    const { project } = await store.load()
    await Promise.all(
      Array.from({ length: 15 }, (_, i) => store.save({ ...project, revision: i + 1 }, true)),
    )
    expect(await readdir(join(store.directory, 'snapshots'))).toHaveLength(12)
    await expect(store.save(project, false)).rejects.toThrow(/过期/)
    const file = join(store.directory, 'project.json')
    await writeFile(file, '{')
    const result = await new Store(root).load()
    expect(result.project.revision).toBe(15)
    expect(result.warning).toContain('快照')
    await writeFile(file, JSON.stringify({ ...project, schemaVersion: 999 }))
    await expect(new Store(root).load()).rejects.toThrow(/更高版本/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
