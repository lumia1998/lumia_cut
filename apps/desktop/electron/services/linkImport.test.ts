import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { SECOND, type StudioEvent } from '@lumia/core-schema'
import { Links } from './links'
import { Sidecar } from './sidecar'
import { Studio } from './studio'
import { MediaTools } from './tools'

vi.mock('electron', () => ({ dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } }))

const url = 'https://example.invalid/video'
let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'lumia-link-'))
  await mkdir(join(directory, 'media'))
  await mkdir(join(directory, 'proxy'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

function setup() {
  let current = directory
  const tools = new MediaTools(directory)
  const events: StudioEvent[] = []
  const controller = new AbortController()
  let finish!: () => void
  const done = new Promise<void>((resolve) => { finish = resolve })
  const startImport = vi.fn<ConstructorParameters<typeof Studio>[0]['startImport']>(() => ({ controller, done }))
  const files = new Map()
  const studio = new Studio({
    root: directory, node: 'node', tools, files, startImport,
    ai: new Sidecar(directory, directory, vi.fn(), vi.fn()),
    directory: () => current, project: () => undefined, window: vi.fn(),
    emit: (event) => events.push(event),
  })
  const task = { signal: controller.signal, report: vi.fn() }
  vi.spyOn(tools, 'probe').mockResolvedValue({
    streams: [{ codec_type: 'video', codec_name: 'h264', duration: '2', width: 640, height: 360 }],
    format: { format_name: 'mp4', duration: '2' },
  })
  const ffmpeg = vi.spyOn(tools, 'ffmpeg').mockImplementation(async (args, options) => {
    await writeFile(resolve(options!.cwd!, args.at(-1)!), 'preview')
    return { stdout: '', stderr: '' }
  })
  return { studio, files, events, startImport, task, finish, ffmpeg, switchAway: () => { current = join(directory, 'B') } }
}

test('full import cancellation targets only its own job and keeps resumable bytes', async () => {
  const { studio, startImport, events, task, finish } = setup()
  const download = vi.spyOn(Links.prototype, 'downloadFull').mockImplementation(async (dir, _url, _cookie, signal) => {
    await writeFile(join(dir, 'video.mp4.part'), 'partial')
    studio.cancel('unrelated')
    expect(signal.aborted).toBe(false)
    studio.cancel('panel')
    signal.throwIfAborted()
    throw Error('expected cancellation')
  })
  studio.run('panel', { action: 'importFull', url, cookies: false })
  const [run, onJob] = startImport.mock.calls[0]
  onJob({ id: 'job', kind: 'import', status: 'queued', stage: '准备中', progress: 0 })
  await expect(run(task, directory)).rejects.toMatchObject({ name: 'AbortError' })
  expect(await readFile(join(download.mock.calls[0][0], 'video.mp4.part'), 'utf8')).toBe('partial')
  expect(events.map((event) => event.status)).toEqual(['running'])
  onJob({ id: 'job', kind: 'import', status: 'cancelled', stage: '已取消', progress: 0 })
  finish()
  expect(events.at(-1)).toMatchObject({ id: 'panel', status: 'cancelled' })
  expect(await readdir(join(directory, 'media'))).toEqual([])
})

test('a finished full download is published only by the import job, even after a late cancel', async () => {
  const { studio, files, startImport, events, task, finish } = setup()
  vi.spyOn(Links.prototype, 'downloadFull').mockImplementation(async (dir) => {
    const file = join(dir, 'video.mp4')
    await writeFile(file, 'source')
    return { file, name: 'video.mp4', duration: 2 }
  })
  studio.run('panel', { action: 'importFull', url, cookies: false })
  const [run, onJob] = startImport.mock.calls[0]
  const media = await run(task, directory)
  expect(await readFile(media!.sourcePath, 'utf8')).toBe('source')
  expect(files.size).toBe(0)
  studio.cancel('panel')
  expect(events).toEqual([])
  onJob({ id: 'job', kind: 'import', status: 'succeeded', stage: '导入完成', progress: 1, assets: [media!] })
  finish()
  expect(events).toMatchObject([{ id: 'panel', status: 'succeeded', result: { media } }])
})

test('a range import cannot put its output or proxy into a newly selected project', async () => {
  const { studio, task, ffmpeg, switchAway } = setup()
  vi.spyOn(Links.prototype, 'metadata').mockResolvedValue({ name: 'clip', duration: 2 * SECOND, heat: [], platform: '' })
  vi.spyOn(Links.prototype, 'download').mockImplementation(async (dir) => {
    switchAway()
    return { file: join(dir, 'partial.mp4'), trim: 0 }
  })
  await expect(studio.media.importRange(directory, url, undefined, 0, SECOND, 720, task)).rejects.toThrow('工程已更换')
  expect(ffmpeg).not.toHaveBeenCalled()
  expect(await readdir(join(directory, 'cache'))).toEqual([])
  expect(await readdir(join(directory, 'media'))).toEqual([])
})

test('dismissing the cookie picker never starts a range download', async () => {
  const { studio, task, startImport, finish } = setup()
  const metadata = vi.spyOn(Links.prototype, 'metadata').mockRejectedValue(Error('unexpected download'))
  studio.run('panel', { action: 'importRange', url, startTicks: 0, endTicks: SECOND, cookies: true })
  const [run] = startImport.mock.calls[0]
  await expect(run(task, directory)).resolves.toBeUndefined()
  finish()
  expect(metadata).not.toHaveBeenCalled()
})
