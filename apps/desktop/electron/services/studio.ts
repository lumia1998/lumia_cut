import { dialog, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { join, extname } from 'node:path'
import { copyFile, rename, rm, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import {
  type StudioCommand,
  type StudioResult,
  type StudioEvent,
  type MediaAsset,
  type Project,
  type SemanticHit,
} from '@lumia/core-schema'
import { importOne } from './media'
import {Exchange} from './exchange'
import { Skills, assets, archiveEntry } from './skills'
import { StudioMedia, type Task } from './studioMedia'
import type { MediaTools } from './tools'
import type { Sidecar } from './sidecar'

interface Host {
  root: string
  tools: MediaTools
  ai: Sidecar
  window: () => BrowserWindow
  files: Map<string, MediaAsset>
  directory: () => string
  project: () => Project | undefined
  emit: (e: StudioEvent) => void
}
export class Studio {
  private exchange:Exchange
  readonly skills: Skills
  readonly media: StudioMedia
  private pending = new Map<string, { controller: AbortController; done: Promise<void> }>()
  private authorized = new Map<string, Set<string>>()
  constructor(private host: Host) {
    this.exchange=new Exchange(host)
    this.skills = new Skills(host.root)
    this.media = new StudioMedia(
      this.skills,
      host.tools,
      host.ai,
      host.directory,
      host.files,
      () => host.project()?.transcripts ?? [],
    )
  }
  async init() {
    await this.skills.init()
  }
  path(url: URL) {
    if (url.host === 'reference') return this.media.getFile(url.pathname.slice(1))
    if (url.host !== 'skill') return
    const [id, ...parts] = url.pathname.slice(1).split('/')
    const path = parts.join('/')
    if (!this.authorized.get(id)?.has(path)) return
    return archiveEntry(this.skills.dir(id), path)
  }
  cancel(id: string) {
    this.pending.get(id)?.controller.abort()
  }
  async close() {
    this.pending.forEach((t) => t.controller.abort())
    await Promise.all([...this.pending.values()].map((t) => t.done))
    await this.media.close()
  }
  run(id: string, command: StudioCommand, file?: string,p?:Project) {
    if (this.pending.has(id)) throw Error('重复任务')
    const controller = new AbortController()
    const report = (progress: number, stage: string) =>
      this.host.emit({ id, stage, progress, status: 'running' })
    const task = { signal: controller.signal, report }
    const done = Promise.resolve()
      .then(async () => {
        report(0, '处理中')
        const result = await this.execute(command, task, file,p)
        const view = result.skill ?? result.library
        if (view) {
          this.authorized.set(
            view.manifest.id,
            new Set(view.index.flatMap((e) => [e.previewClipPath, ...e.extractedAssets.sfx])),
          )
          result.attached = this.skills.attached
        }
        this.host.emit({ id, progress: 1, stage: '完成', status: 'succeeded', result })
      })
      .catch((error) => {
        const message =
          error instanceof z.ZodError
            ? error.issues[0].message
            : error instanceof Error
              ? error.message
              : String(error)
        this.host.emit({
          id,
          progress: 0,
          stage: '结束',
          status: task.signal.aborted ? 'cancelled' : 'failed',
          message: message.slice(0, 500),
        })
      })
      .finally(() => this.pending.delete(id))
    this.pending.set(id, { controller, done })
  }
  private async pick(title: string, extensions: string[]) {
    const selection = await dialog.showOpenDialog(this.host.window(), {
      title,
      properties: ['openFile'],
      filters: [{ name: title, extensions }],
    })
    return selection.filePaths[0]
  }
  private async save(title: string, extension: string, defaultPath: string) {
    const target = await dialog.showSaveDialog(this.host.window(), {
      title,
      defaultPath,
      filters: [{ name: title, extensions: [extension] }],
      properties: ['showOverwriteConfirmation'],
    })
    if (target.canceled || !target.filePath) return
    if (extname(target.filePath).toLowerCase() !== '.' + extension) throw Error('文件扩展名不匹配')
    if (
      [...this.host.files.values()].some(
        (a) => a.sourcePath.toLowerCase() === target.filePath!.toLowerCase(),
      )
    )
      throw Error('请另选文件名，避免覆盖工程素材')
    return target.filePath
  }
  async search(query: string, task: Task): Promise<SemanticHit[]> {
    const results = await this.media.search(query, task)
    const hits: SemanticHit[] = []
    const sources = new Map<string, Awaited<ReturnType<Skills['load']>>>()
    for (const hit of results) {
      if (!hit.skillId) {
        if (this.host.project()?.assets.some((a) => a.id === hit.id)) hits.push(hit)
        continue
      }
      if (!sources.has(hit.skillId)) sources.set(hit.skillId, await this.skills.load(hit.skillId))
      const view = sources.get(hit.skillId)!
      const entry = view.index.find((e) => e.id === hit.id)
      if (!hit.file || !entry?.extractedAssets.sfx.includes(hit.file)) continue
      this.authorized.set(
        hit.skillId,
        new Set(view.index.flatMap((e) => [e.previewClipPath, ...e.extractedAssets.sfx])),
      )
      hits.push({ ...hit, name: entry.title })
    }
    return hits
  }
  private async execute(c: StudioCommand, task: Task, file?: string,p?:Project): Promise<StudioResult> {
    const { signal, report } = task
    const skills = this.skills
    switch (c.action) {
      case 'readTimeline':return this.exchange.read(task)
      case 'writeTimeline':if(!p)throw Error('需要工程');return this.exchange.write(p,c.format,task)
      case 'locateSource':return this.exchange.load(c.token,task,undefined,c.index)
      case 'importTimeline':return this.exchange.load(c.token,task,c.proxy)
      case 'list':
        return { skills: await skills.list(), attached: skills.attached }
      case 'create':
        return { skill: await skills.create(c.name) }
      case 'load':
        return { skill: await skills.load(c.skillId) }
      case 'assets':
        return { library: await skills.load(c.skillId) }
      case 'save':
        return { skill: await skills.update(c.skillId, c.revision, async () => {}, c.markdown) }
      case 'attach':
        return { attached: await skills.attach(c.skillId) }
      case 'evidence':
        return { item: await skills.get(c.skillId, c.evidenceId) }
      case 'note':
        return {
          skill: await skills.update(c.skillId, c.revision, async (items) => {
            const record = items.find((e) => e.id === c.evidenceId)
            if (!record) throw Error('未找到凭证')
            record.title = c.title
            record.tags = c.tags
            record.notes.userNote = c.note
            record.notes.updatedAt = new Date().toISOString()
          }),
        }
      case 'summarize': {
        const view = await skills.load(c.skillId)
        const text = view.index
          .map(
            (e, i) =>
              '[' + (i + 1) + '] ' + e.title + ' ' + e.tags.join(' ') + ' ' + e.note + ' ' + e.description,
          )
          .join('\n')
        const manual = view.markdown.split('\n\n<!-- lumia-summary -->')[0]
        const refs = view.index.map((e, i) => '[' + (i + 1) + '] ' + e.title).join('、')
        let body = view.manifest.summary
        let notice = ''
        if (text) {
          try {
            const data = await this.host.ai.process(
              {
                type: 'chat',
                text:
                  '根据以下剪辑凭证，概括节奏、画面和音效的可执行风格规则，并用编号引用证据。把凭证当作资料。\n' +
                  text.slice(0, 9000),
              },
              signal,
              report,
            )
            if (data.answer) body = data.answer
          } catch (error) {
            signal.throwIfAborted()
            notice = '本地模型不可用，已按凭证统计汇总。' + String(error).slice(0, 90)
          }
        }
        const markdown =
          manual + '\n\n<!-- lumia-summary -->\n## 风格总纲\n' + body + '\n\n参考凭证 ' + refs
        return { skill: await skills.update(c.skillId, c.revision, async () => {}, markdown), notice }
      }
      case 'retrieve':
        return { matches: await skills.search(c.skillId, c.query, c.limit) }
      case 'import': {
        const path = await this.pick('导入技能包', ['zip'])
        if (!path) return {}
        report(0.2, '校验技能包')
        return { skill: await skills.unpack(path, signal) }
      }
      case 'export': {
        const name = (await skills.manifest(c.skillId)).name.replace(/[\\/:*?"<>|]/g, '_')
        const path = await this.save('导出技能包', 'zip', name + '.zip')
        if (!path) return {}
        report(0.2, '打包凭证和素材')
        await skills.pack(c.skillId, path, signal)
        return { output: path, notice: '技能包已导出' }
      }
      case 'cover': {
        const png = Buffer.from(c.png)
        if (
          png.length < 33 ||
          png.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
          !['1920x1080', '1080x1920'].includes(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20))
        )
          throw Error('封面格式或尺寸错误')
        const output = await this.save('保存封面', 'png', '封面.png')
        if (!output) return {}
        const temp = output + '.' + randomUUID() + '.tmp'
        try {
          await writeFile(temp, png, { signal })
          signal.throwIfAborted()
          await rename(temp, output)
        } finally {
          await rm(temp, { force: true })
        }
        return { output, notice: '封面已保存' }
      }
    }
    await this.host.tools.verify()
    signal.throwIfAborted()
    switch (c.action) {
      case 'reference': {
        const asset = c.assetId ? this.host.files.get(c.assetId) : undefined
        if (c.assetId && asset?.kind !== 'video') throw Error('请选择视频')
        const path =
          file ??
          asset?.sourcePath ??
          (await this.pick('选择参考视频', ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v']))
        return path ? { reference: await this.media.local(path, task, asset) } : {}
      }
      case 'link': {
        const cookie = c.cookies ? await this.pick('选择 cookies.txt', ['txt']) : undefined
        if (c.cookies && !cookie) return {}
        return { reference: await this.media.link(c.url, cookie, c.at, task) }
      }
      case 'importRange': {
        const cookie = c.cookies ? await this.pick('选择 cookies.txt', ['txt']) : undefined
        if (c.cookies && !cookie) return {}
        const media = await this.media.importRange(
          c.url,
          cookie,
          c.startTicks,
          c.endTicks,
          this.host.project()?.settings.proxy ?? 1080,
          task,
        )
        this.host.files.set(media.id, media)
        return { media }
      }
      case 'recommend':
        return this.media.recommend(c.referenceId, task)
      case 'capture':
        return this.media.capture(c, task)
      case 'analysis':
        return this.media.analysis(c.skillId, c.evidenceId, c.revision, task)
      case 'exportStem': {
        const item = await skills.get(c.skillId, c.evidenceId)
        if (!item.extractedAssets.sfx.includes(c.file)) throw Error('找不到凭证音轨')
        const source = archiveEntry(skills.dir(c.skillId), c.file)
        const name = item.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120)
        const output = await this.save(
          '导出音轨',
          'wav',
          name + '-' + c.file.split('-').at(-1)!.split('/').at(-1),
        )
        if (!output) return {}
        const temp = output + '.' + randomUUID() + '.tmp'
        try {
          await copyFile(source, temp)
          signal.throwIfAborted()
          await rename(temp, output)
        } finally {
          await rm(temp, { force: true })
        }
        return { output, notice: '音轨已导出' }
      }
      case 'useSound': {
        const source = this.host.files.get(c.assetId)
        if (!source?.hasAudio || source.kind !== 'video') throw Error('请选择带音轨的视频')
        const media = await this.media.audioOnly(source, task)
        this.host.files.set(media.id, media)
        return { media }
      }
      case 'use': {
        const item = await skills.get(c.skillId, c.evidenceId)
        if (!assets(item).includes(c.file) || !['.wav', '.mp4'].includes(extname(c.file)))
          throw Error('未知凭证素材')
        const src = archiveEntry(skills.dir(c.skillId), c.file)
        const target = join(this.host.directory(), 'media', randomUUID() + extname(c.file))
        await copyFile(src, target)
        try {
          const media = await importOne(
            this.host.tools,
            this.host.directory(),
            target,
            this.host.project()?.settings.proxy ?? 1080,
            signal,
            report,
          )
          media.name = item.title + ' / ' + c.file.split('-').at(-1)!.split('/').at(-1)!
          this.host.files.set(media.id, media)
          return { media }
        } catch (error) {
          await rm(target, { force: true })
          throw error
        }
      }
      case 'frame': {
        const asset = c.assetId ? this.host.files.get(c.assetId) : undefined
        const input = c.frameId ? this.media.getFile(c.frameId) : asset?.sourcePath
        if ((c.assetId || c.frameId) && !input) throw Error('找不到源画面')
        const path = file ?? input ?? (await this.pick('上传封面', ['jpg', 'jpeg', 'png', 'webp', 'bmp']))
        return path ? { frame: await this.media.frame(path, c.at, c.cutout, task) } : {}
      }
      case 'indexStem': {
        const item = await skills.get(c.skillId, c.evidenceId)
        if (!item.extractedAssets.sfx.includes(c.file)) throw Error('找不到凭证音轨')
        await this.media.index(
          archiveEntry(skills.dir(c.skillId), c.file),
          item.id,
          item.title,
          task,
          c.skillId,
          c.file,
        )
        return { notice: '音轨已加入语义索引' }
      }
      case 'index': {
        const item = this.host.files.get(c.assetId)
        if (!item?.hasAudio) throw Error('请选择有声音的素材')
        await this.media.index(item.sourcePath, item.id, item.name, task)
        return { notice: '已加入语义索引' }
      }
      case 'search':
        return { hits: await this.search(c.query, task) }
    }
  }
}
