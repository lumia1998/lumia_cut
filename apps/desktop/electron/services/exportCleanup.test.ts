import { EventEmitter } from 'node:events'
import { renameSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { frame, type MediaAsset } from '@lumia/core-schema'
import { apply, createProject, insert, patch, uid } from '@lumia/editor-core'
import { exportLayer, exportVideo } from './export'
import { ExportWork } from './exportWork'
import type { RenderHost } from './gpu'
import { MediaTools } from './tools'

const spawn = vi.hoisted(() => vi.fn<(exe: string, args: string[]) => ReturnType<typeof child>>())
vi.mock('node:child_process', () => ({ spawn }))

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lumia-cleanup-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  await rm(dir, { recursive: true, force: true })
})

const base = createProject()
const options = { resolution: 720 as const, fps: base.fps, audio: false, hardware: false, bitrate: 12 }
const paths = { cli: import.meta.filename, gsap: import.meta.filename, browser: 'mock', node: 'mock', runtime: '' }
const ignore = () => {}

test('renderer cleanup protects replaced scratch directories and unrelated project metadata', async () => {
  const work = await ExportWork.create(join(dir, 'out.mp4'))
  const scratch = await work.makeScratch()
  const folder = await work.makeFolder('fx')
  const metadata = await work.makeFolder(join('fx', '.hyperframes'))
  const stateFile = join(metadata, 'video-state.json')
  const note = join(metadata, 'keep.txt')
  await writeFile(stateFile, 'state')
  await writeFile(note, 'user notes')
  await work.recordGenerated(metadata, ['video-state.json'])
  await rename(scratch, join(dir, 'moved'))
  await mkdir(scratch)
  await writeFile(join(scratch, 'fx.mov'), 'user video')
  await expect(work.acceptRender(join(scratch, 'fx.mov'), 'fx.mov', new AbortController().signal))
    .rejects.toThrow(/已更换/)
  const warnings: string[] = []
  await work.cleanup(warnings)
  expect(warnings).toHaveLength(1)
  expect(await readdir(folder)).toEqual(['.hyperframes'])
  expect(await readdir(metadata)).toEqual(['keep.txt'])
  expect(await readFile(note, 'utf8')).toBe('user notes')
  expect(await readFile(join(scratch, 'fx.mov'), 'utf8')).toBe('user video')
})

function child(stdout: Readable = new PassThrough()) {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough().resume(), stdout, stderr: new PassThrough(), kill: vi.fn(),
  })
  return proc
}

test.each(['cancel', 'fail', 'replace'])('picture render cleans completed and partial MKVs on second clip (%s)', async (mode) => {
  const duration = frame(base.fps)
  const asset: MediaAsset = {
    id: uid(), kind: 'video', sourcePath: 'source.mp4', name: 'video', durationTicks: duration,
    hasAudio: false, hash: '0'.repeat(64), width: 720, height: 720,
  }
  const first = apply(base, patch(base, '添加', [{ type: 'addAsset', asset }, ...insert(base, asset, 0)]))
  const project = structuredClone(apply(first, patch(first, '添加', insert(first, asset, duration))))
  for (const clip of project.tracks.main.clips) {
    if (clip.kind === 'video') clip.mask = { shape: 'circle', radius: 0.7, feather: 0 }
  }
  const controller = new AbortController()
  const ipc = new EventEmitter()
  const client = {
    isDestroyed: () => false,
    send(channel: string, session: string, index: number, _tick: number, bytes: Buffer) {
      if (channel === 'lumia:renderFrame') ipc.emit('lumia:renderedFrame', { sender: client }, session, index, bytes)
    },
  }
  const host = { ipc, client, directory: dir } as unknown as RenderHost
  const files: string[] = []
  spawn.mockImplementation((_exe, argv) => {
    const file = argv.at(-1)!
    const decoder = file === 'pipe:1'
    const proc = child(decoder ? Readable.from([Buffer.alloc(720 * 720 * 4)]) : undefined)
    if (!decoder) {
      files.push(file)
      writeFileSync(file, 'encoded')
      if (files.length === 2 && mode === 'replace') {
        renameSync(files[0], join(dir, 'moved.mkv'))
        writeFileSync(files[0], 'user file')
      }
    }
    queueMicrotask(() => {
      if (!decoder && files.length === 2 && mode === 'cancel') controller.abort()
      proc.emit('close', !decoder && files.length === 2 ? 1 : 0)
    })
    return proc
  })
  const run = exportVideo(new MediaTools(dir), project, options, [], join(dir, 'out.mp4'),
    controller.signal, ignore, paths, host, new Set())
  await expect(run).rejects.toThrow(mode === 'cancel' ? /abort/i : /特效视频处理失败/)
  expect(files).toHaveLength(2)
  if (mode === 'replace') {
    expect(await readFile(files[0], 'utf8')).toBe('user file')
    await expect(readFile(files[1])).rejects.toMatchObject({ code: 'ENOENT' })
  } else expect(await readdir(dir)).toEqual([])
})

test.each(['setup', 'failure', 'cancel', 'probe', 'replace', 'folder'])('effect cleanup handles %s and protects existing files', async (mode) => {
  const project = structuredClone(apply(base, patch(base, '动效', insert(base, 'text', 0))))
  const clip = project.tracks.overlay[0].clips[0]
  if (clip.kind !== 'text') throw Error('text expected')
  clip.effect = { template: 'slide', seed: 1, version: 1 }
  const layer = { id: clip.id, png: new Uint8Array([137, 80]) }
  const tools = new MediaTools(dir)
  const target = join(dir, 'existing.mov')
  await writeFile(target, 'original')
  const local = { ...paths, browser: import.meta.filename, gsap: mode === 'setup' ? dir : paths.gsap }
  const controller = new AbortController()
  let replaced = ''
  spawn.mockImplementation((_exe, argv) => {
    const proc = child()
    const output = argv[argv.indexOf('--output') + 1]
    if (mode === 'failure') writeFileSync(output, 'partial')
    else {
      writeFileSync(output + '.part', 'completed')
      renameSync(output + '.part', output)
    }
    queueMicrotask(() => {
      if (mode === 'cancel') controller.abort()
      proc.emit('close', mode === 'failure' ? 1 : 0)
    })
    return proc
  })
  vi.spyOn(tools, 'probe').mockImplementation(async (file) => {
    if (mode === 'replace') {
      replaced = file
      renameSync(file, join(dir, 'moved.mov'))
      await writeFile(file, 'user movie')
    } else if (mode === 'folder') {
      const folder = join(dirname(file), 'fx-' + clip.id)
      const moved = join(dir, 'moved')
      await rename(folder, moved)
      await mkdir(folder)
      replaced = join(folder, 'layer.png')
      await rename(join(moved, 'layer.png'), replaced)
    }
    throw Error('probe failed')
  })
  const run = exportLayer(tools, project, layer, 0, 'mov', target, controller.signal, ignore, local)
  if (mode === 'cancel') await expect(run).rejects.toMatchObject({ name: 'AbortError' })
  else if (mode === 'setup') await expect(run).rejects.toThrow(/EISDIR|EPERM|EACCES/)
  else await expect(run).rejects.toThrow(mode === 'failure' ? /HyperFrames/ : /probe failed/)
  expect(await readFile(target, 'utf8')).toBe('original')
  if (mode === 'replace') expect(await readFile(replaced, 'utf8')).toBe('user movie')
  else if (mode === 'folder') expect(await readFile(replaced)).toEqual(Buffer.from(layer.png))
  else expect(await readdir(dir)).toEqual(['existing.mov'])
})
