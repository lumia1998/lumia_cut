import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import {
  copyFile,
  link,
  open,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { join, dirname, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { ZipFile } from 'yazl'
import * as yauzl from 'yauzl'
import {
  evidenceIndex,
  readManifest,
  readEvidence,
  skillId,
  skillPath,
  type Evidence,
  type EvidenceIndex,
  type SkillManifest,
  type SkillView,
  SECOND,
} from '@lumia/core-schema'
import { checksum } from './tools'
import { z } from 'zod'

const MB = 1024 * 1024
const allowed = (file: string) =>
  ['SKILL.md', 'skill.json', 'index.json'].includes(file) || skillPath.safeParse(file).success
export function archiveEntry(folder: string, file: string) {
  const abs = resolve(folder, file)
  if (!allowed(file) || !abs.startsWith(resolve(folder) + sep)) throw Error('技能包路径无效 ' + file)
  return abs
}
async function extract(path: string, folder: string, signal: AbortSignal) {
  const archive = await new Promise<yauzl.ZipFile>((res, rej) =>
    yauzl.open(path, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true }, (e, z) =>
      e ? rej(e) : res(z),
    ),
  )
  const names = new Set<string>()
  let total = 0
  try {
    if (archive.entryCount > 6000) throw Error('文件数量超过限制')
    await new Promise<void>((done, fail) => {
      archive.on('error', fail)
      archive.on('end', done)
      archive.on('entry', (entry: yauzl.Entry) => {
        void (async () => {
          signal.throwIfAborted()
          const file = entry.fileName
          if (/^(clips|sfx|fx|stickers|evidences)\/$/.test(file)) {
            archive.readEntry()
            return
          }
          const dest = archiveEntry(folder, file)
          if (
            names.has(file.toLowerCase()) ||
            entry.isEncrypted() ||
            ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000
          )
            throw Error('重复或无效的技能包文件')
          names.add(file.toLowerCase())
          total += entry.uncompressedSize
          if (total > 2048 * MB || entry.uncompressedSize > (/\.(json|md)$/.test(file) ? 16 : 128) * MB)
            throw Error('技能包超出大小限制')
          await mkdir(dirname(dest), { recursive: true })
          const stream = await new Promise<NodeJS.ReadableStream>((res, rej) =>
            archive.openReadStream(entry, (e, s) => (e ? rej(e) : res(s))),
          )
          await pipeline(stream, createWriteStream(dest, { flags: 'wx' }), { signal })
          archive.readEntry()
        })().catch(fail)
      })
      archive.readEntry()
    })
  } finally {
    archive.close()
  }
}
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
const writeJson = (path: string, data: unknown) => writeFile(path, JSON.stringify(data, null, 2), 'utf8')
const infoPath = (dir: string, id: string) => join(dir, 'evidences', skillId.parse(id) + '.json')
const getItem = async (dir: string, id: string) => {
  const record = readEvidence(await json(infoPath(dir, id)))
  if (
    record.id !== id ||
    record.previewClipPath !== 'clips/' + id + '.mp4' ||
    record.analysisPath !== 'evidences/' + id + '.md'
  )
    throw Error('凭证索引与路径不一致')
  return record
}
export function buildIndex(items: Evidence[]) {
  return items.map((e) =>
    evidenceIndex.parse({
      id: e.id,
      title: e.title,
      tags: e.tags,
      source: e.source,
      previewClipPath: e.previewClipPath,
      extractedAssets: e.extractedAssets,
      note: e.notes.userNote,
      description: e.notes.aiObservation.slice(0, 500),
    }),
  )
}
export function retrieve(index: EvidenceIndex[], query: string, limit: number) {
  const words = query
    .slice(0, 400)
    .trim()
    .toLocaleLowerCase()
    .split(/[\s,，。]+/)
    .filter(Boolean)
  const grams = words.flatMap((word) =>
    word.length < 3 ? [word] : Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2)),
  )
  return index
    .map((item, i) => {
      const label = [item.id, item.title, ...item.tags, item.note, item.description]
        .join(' ')
        .toLocaleLowerCase()
      const score =
        words.filter((w) => label.includes(w)).length * 10 + grams.filter((w) => label.includes(w)).length
      return { item, score, i }
    })
    .filter((m) => !words.length || m.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .map((m) => m.item)
}
function summary(items: Evidence[]) {
  const counts = new Map<string, number>()
  for (const e of items) for (const tag of e.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  const tags = [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([tag]) => tag)
  const avg =
    items.reduce((n, e) => n + e.source.endTicks - e.source.startTicks, 0) /
    SECOND /
    Math.max(items.length, 1)
  const cuts = items.reduce((n, e) => n + e.cuts.length, 0)
  return items.length
    ? items.length +
        ' 条凭证，平均时长 ' +
        avg.toFixed(1) +
        ' 秒，检测到 ' +
        cuts +
        ' 个切点。' +
        tags.join('、')
    : ''
}
export const divider = '\n\n<!-- lumia-evidence-index -->'
function generate(name: string, body: string, items: Evidence[]) {
  const manual = body.split(divider)[0].trim() || '# ' + name
  if (!items.length) return manual
  const lines = items.map(
    (e, i) =>
      '- [' +
      (i + 1) +
      '] ' +
      e.title +
      ' ' +
      e.tags
        .map((t) => '#' + t)
        .join(' ')
        .slice(0, 160) +
      ' ' +
      e.notes.userNote.slice(0, 160) +
      ' ' +
      e.notes.aiObservation.slice(0, 200),
  )
  return [manual + divider, '## 凭证索引', summary(items), ...lines].join('\n')
}
async function scaffold(dir: string) {
  for (const name of ['clips', 'sfx', 'fx', 'evidences', 'stickers'])
    await mkdir(join(dir, name), { recursive: true })
}
async function assemble(dir: string, manifest: SkillManifest, markdown: string, items: Evidence[]) {
  const index = buildIndex(items)
  const next = readManifest({
    ...manifest,
    revision: manifest.revision + 1,
    summary: summary(items),
    evidenceIds: items.map((e) => e.id),
  })
  const text = generate(next.name, markdown, items)
  await writeJson(join(dir, 'skill.json'), next)
  await writeJson(join(dir, 'index.json'), index)
  await writeFile(join(dir, 'SKILL.md'), text, 'utf8')
  for (const e of items) {
    await writeJson(infoPath(dir, e.id), e)
    await writeFile(
      archiveEntry(dir, e.analysisPath),
      [
        '# ' + e.title,
        e.notes.userNote,
        e.notes.aiObservation,
        e.speech,
        '镜头切点（秒） ' + e.cuts.map((t) => (t / SECOND).toFixed(2)).join(' / '),
      ].join('\n\n'),
      'utf8',
    )
  }
  return { manifest: next, index, markdown: text.split(divider)[0] }
}
export function assets(item: Evidence) {
  return [
    ...new Set([
      item.previewClipPath,
      ...item.extractedAssets.sfx,
      ...item.extractedAssets.fx,
      ...item.extractedAssets.stickers,
    ]),
  ]
}
const journal = z.object({
  id: skillId,
  files: z.array(z.object({ path: z.string(), existed: z.boolean() })),
})
async function exists(path: string) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// Each staged file disappears only after its replacement succeeds. Keep backups until rollback completes.
async function rollback(temp: string, dir: string, files: z.infer<typeof journal>['files']) {
  for (const { path, existed } of [...files].reverse()) {
    const staged = archiveEntry(temp, path)
    if (await exists(staged)) continue
    const target = archiveEntry(dir, path)
    if (existed) {
      const backup = archiveEntry(join(temp, 'previous'), path)
      const restore = staged + '.restore'
      await rm(restore, { force: true })
      await link(backup, restore).catch(() => copyFile(backup, restore))
      await rename(restore, target)
    } else await rm(target, { force: true })
  }
  await rm(join(temp, 'pending.json'))
}
async function commitSkill(temp: string, dir: string, id: string, paths: string[]) {
  const files = []
  for (const path of paths) {
    const dest = archiveEntry(dir, path)
    await mkdir(dirname(dest), { recursive: true })
    const existed = await exists(dest)
    if (existed) {
      const backup = archiveEntry(join(temp, 'previous'), path)
      await mkdir(dirname(backup), { recursive: true })
      await link(dest, backup).catch(() => copyFile(dest, backup))
    }
    files.push({ path, existed })
  }
  const pending = join(temp, 'pending.json')
  const handle = await open(pending + '.tmp', 'wx')
  try {
    await handle.writeFile(JSON.stringify({ id, files }))
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(pending + '.tmp', pending)
  try {
    for (const path of paths) await rename(archiveEntry(temp, path), archiveEntry(dir, path))
    await rm(pending)
  } catch (error) {
    await rollback(temp, dir, files)
    throw error
  }
}
export class Skills {
  private blocked = new Set<string>()
  private pending = Promise.resolve()
  private readonly base: string
  private mounted: SkillView | null = null
  get attached() {
    return this.mounted?.manifest ?? null
  }
  constructor(readonly root: string) {
    this.base = join(root, 'skills')
  }
  dir(id: string) {
    return join(this.base, skillId.parse(id))
  }
  async init() {
    await mkdir(this.base, { recursive: true })
    for (const name of await readdir(this.base)) {
      if (/^\.update-[a-zA-Z0-9]{6}$/.test(name)) {
        const temp = join(this.base, name)
        const pending = join(temp, 'pending.json')
        if (await exists(pending)) {
          const { id, files } = journal.parse(await json(pending))
          try {
            await rollback(temp, this.dir(id), files)
            this.blocked.delete(id)
          } catch {
            this.blocked.add(id)
            continue
          }
        }
        await rm(temp, { recursive: true, force: true }).catch(() => {})
        continue
      }
      if (!name.startsWith('.backup-')) continue
      const directory = this.dir(name.slice(8))
      if (!(await stat(directory).catch(() => null))) await rename(join(this.base, name), directory)
      else await rm(join(this.base, name), { recursive: true, force: true })
    }
    const active = await readFile(join(this.base, '.active'), 'utf8').catch(() => null)
    this.mounted = active ? await this.load(active).catch(() => null) : null
  }
  async manifest(id: string) {
    if (this.blocked.has(id)) throw Error('技能恢复未完成，请解除文件占用后重启')
    const m = readManifest(await json(join(this.dir(id), 'skill.json')))
    if (m.id !== id) throw Error('技能标识不一致')
    return m
  }
  async list() {
    const folders = await readdir(this.base, { withFileTypes: true })
    const results = await Promise.allSettled(
      folders
        .filter((f) => f.isDirectory() && skillId.safeParse(f.name).success)
        .map((f) => this.manifest(f.name)),
    )
    return results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
  }
  attach(id: string | null) {
    return this.serial(async () => {
      const next = id ? await this.load(id) : null
      const file = join(this.base, '.active')
      await writeFile(file + '.tmp', id ?? '')
      await rename(file + '.tmp', file)
      this.mounted = next
      return this.attached
    })
  }
  async load(id: string): Promise<SkillView> {
    const dir = this.dir(id)
    const manifest = await this.manifest(id)
    const markdown = (await readFile(join(dir, 'SKILL.md'), 'utf8')).split(divider)[0]
    const file = join(dir, 'index.json')
    let index: EvidenceIndex[]
    try {
      index = evidenceIndex.array().parse(await json(file))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      index = buildIndex(await Promise.all(manifest.evidenceIds.map((itemId) => getItem(dir, itemId))))
      const tmp = file + '.' + randomUUID() + '.tmp'
      try {
        await writeJson(tmp, index)
        await rename(tmp, file)
      } finally {
        await rm(tmp, { force: true })
      }
    }
    if (
      index.length !== manifest.evidenceIds.length ||
      index.some((e, i) => e.id !== manifest.evidenceIds[i])
    )
      throw Error('凭证索引无效')
    return { manifest, index, markdown }
  }
  async get(id: string, itemId: string) {
    const m = await this.manifest(id)
    if (!m.evidenceIds.includes(itemId)) throw Error('找不到凭证')
    return getItem(this.dir(id), itemId)
  }
  async search(id: string, query: string, limit: number, view?: SkillView) {
    const current = view ?? (this.mounted?.manifest.id === id ? this.mounted : await this.load(id))
    const matches = retrieve(current.index, query, limit)
    return Promise.all(
      matches.map(async (e) => {
        const item = await getItem(this.dir(id), e.id)
        const analysis = await readFile(archiveEntry(this.dir(id), item.analysisPath), 'utf8')
        return {
          ...item,
          analysis: analysis.slice(0, 24000),
          number: current.manifest.evidenceIds.indexOf(e.id) + 1,
        }
      }),
    )
  }
  async context(id: string, query: string, limit = 3) {
    const view = this.mounted?.manifest.id === id ? this.mounted : await this.load(id)
    const matches = await this.search(id, query, limit, view)
    const citations = matches.map((e) => '[' + e.number + '] ' + e.title)
    const examples = matches.map(
      (e, i) => citations[i] + ' ' + e.tags.join('、').slice(0, 70) + ' ' + e.analysis.slice(0, 350),
    )
    return {
      matches,
      citations,
      guide: [view.markdown.slice(0, 1050), view.manifest.summary.slice(0, 250), ...examples].join('\n'),
    }
  }
  private serial<T>(task: () => Promise<T>) {
    const result = this.pending.then(task)
    this.pending = result.then(
      () => {},
      () => {},
    )
    return result
  }
  create(name: string) {
    return this.serial(async () => {
      const meta = readManifest({
        schemaVersion: 1,
        id: randomUUID(),
        name,
        summary: '',
        evidenceIds: [],
        defaults: { fontFamily: 'OPPO Sans' },
        version: '1.0.0',
      })
      const temp = await mkdtemp(join(this.base, '.new-'))
      try {
        await scaffold(temp)
        const view = await assemble(temp, meta, '# ' + name, [])
        await rename(temp, this.dir(meta.id))
        return view
      } finally {
        await rm(temp, { recursive: true, force: true })
      }
    })
  }
  update(
    id: string,
    revision: number,
    change: (items: Evidence[], dir: string) => Promise<void>,
    markdown?: string,
  ) {
    return this.serial(async () => {
      const current = await this.load(id)
      if (current.manifest.revision !== revision) throw Error('技能已更新，请重新选择技能')
      const dir = this.dir(id)
      const temp = await mkdtemp(join(this.base, '.update-'))
      try {
        await scaffold(temp)
        const items = await Promise.all(current.manifest.evidenceIds.map((e) => getItem(dir, e)))
        await change(items, temp)
        const view = await assemble(temp, current.manifest, markdown ?? current.markdown, items)
        const paths: string[] = []
        for (const folder of ['clips', 'sfx', 'fx', 'stickers', 'evidences']) {
          for (const name of await readdir(join(temp, folder))) paths.push(folder + '/' + name)
        }
        paths.push('index.json', 'SKILL.md', 'skill.json')
        await commitSkill(temp, dir, id, paths)
        if (this.attached?.id === id) this.mounted = view
        return view
      } finally {
        if (await exists(join(temp, 'pending.json'))) {
          this.blocked.add(id)
          if (this.attached?.id === id) this.mounted = null
        } else await rm(temp, { recursive: true, force: true }).catch(() => {})
      }
    })
  }
  pack(id: string, file: string, signal: AbortSignal) {
    return this.serial(async () => {
      const view = await this.load(id)
      const dir = this.dir(id)
      const names = new Set(['skill.json', 'SKILL.md', 'index.json'])
      for (const e of view.index) {
        const item = await getItem(dir, e.id)
        names.add('evidences/' + item.id + '.json')
        names.add(item.analysisPath)
        assets(item).forEach((path) => names.add(path))
      }
      const temp = file + '.' + randomUUID() + '.tmp'
      const zip = new ZipFile()
      try {
        let total = 0
        for (const name of names) {
          const path = archiveEntry(dir, name)
          const size = (await stat(path)).size
          total += size
          if (total > 2048 * MB || size > 128 * MB) throw Error('技能包超出大小限制')
          zip.addFile(path, name, { compress: /\.(json|md)$/.test(name) })
        }
        zip.on('error', (e) => (zip.outputStream as import('node:stream').Readable).destroy(e))
        const done = pipeline(zip.outputStream, createWriteStream(temp, { flags: 'wx' }), { signal })
        zip.end()
        await done
        signal.throwIfAborted()
        await rename(temp, file)
      } finally {
        await rm(temp, { force: true })
      }
    })
  }
  unpack(path: string, signal: AbortSignal) {
    return this.serial(async () => {
      const temp = await mkdtemp(join(this.base, '.import-'))
      try {
        await scaffold(temp)
        await extract(path, temp, signal)
        const meta = readManifest(await json(join(temp, 'skill.json')))
        const markdown = await readFile(join(temp, 'SKILL.md'), 'utf8')
        if (markdown.length > 600000) throw Error('技能文档过大')
        const items = []
        for (const id of meta.evidenceIds) {
          signal.throwIfAborted()
          const item = await getItem(temp, id)
          for (const asset of assets(item)) await stat(archiveEntry(temp, asset))
          if ((await checksum(archiveEntry(temp, item.previewClipPath), signal)) !== item.contentHash)
            throw Error('凭证媒体校验失败')
          items.push(item)
        }
        if (await stat(this.dir(meta.id)).catch(() => null)) {
          meta.id = randomUUID()
          meta.name = meta.name.slice(0, 174) + '（副本）'
        }
        const view = await assemble(temp, meta, markdown, items)
        signal.throwIfAborted()
        await rename(temp, this.dir(meta.id))
        return view
      } finally {
        await rm(temp, { recursive: true, force: true })
      }
    })
  }
}
