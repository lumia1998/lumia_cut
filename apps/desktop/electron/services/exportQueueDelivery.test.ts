import { link, mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { apply, createProject, insert, patch } from '@lumia/editor-core'
import { effectPaths } from './effects'
import { captureOutputTarget, exportGraph, exportLayer, exportVideo } from './export'
import * as gpu from './gpu'
import { MediaTools } from './tools'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs, link: vi.fn(fs.link), rm: vi.fn(fs.rm),
    open: vi.fn(fs.open), rename: vi.fn(fs.rename),
  }
})

const roots: string[] = []
afterEach(async () => {
  vi.resetAllMocks()
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true })
})

function failure(code: string) {
  return Object.assign(Error(code), { code })
}

// Interrupt the first destination write only. Rollback must use the real disk.
async function interruptCopy(target: string, interrupt: () => void | Promise<void>) {
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(link).mockRejectedValue(failure('ENOTSUP'))
  let interrupted = false
  vi.mocked(open).mockImplementation(async (path, flags, mode) => {
    const handle = await fs.open(path, flags, mode)
    if (path === target && !interrupted) {
      interrupted = true
      const write = handle.writeFile.bind(handle)
      vi.spyOn(handle, 'writeFile').mockImplementationOnce(async (data, options) => {
        await write(data, options)
        await interrupt()
      })
    }
    return handle
  })
}

async function delivery() {
  const dir = await mkdtemp(join(tmpdir(), 'lumia-delivery-'))
  roots.push(dir)
  const file = join(dir, '成片.mp4')
  const empty = createProject()
  const project = structuredClone(apply(empty, patch(empty, '标题', insert(empty, 'text', 0))))
  const layer = { id: project.tracks.overlay[0].clips[0].id, png: new Uint8Array([137, 80]) }
  const options = { resolution: 720 as const, fps: project.fps, hardware: false, audio: false, bitrate: 12 }
  const tools = new MediaTools(dir)
  const { count, width, height } = exportGraph(project, options, dir)
  const controller = new AbortController()
  const encode = vi.spyOn(tools, 'ffmpeg').mockImplementation(async (args) => {
    const output = args.at(-1)!
    if (output !== '-') await writeFile(output, 'verified')
    return { stdout: '', stderr: '' }
  })
  const probe = vi.spyOn(tools, 'probe').mockResolvedValue({
    streams: [{ codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width, height, nb_frames: String(count) }],
    format: { format_name: 'mp4' },
  })
  const paths = effectPaths(dir, false)
  function video(
    reserved?: Set<string>,
    delivered?: (output: string) => Promise<void>,
    target: Parameters<typeof exportVideo>[4] = file,
  ) {
    return exportVideo(tools, project, options, [layer], target, controller.signal, () => {}, paths, undefined, reserved, delivered)
  }
  const verify = vi.spyOn(tools, 'verify').mockResolvedValue(undefined)
  async function picture(format: 'png' | 'mov' = 'png', signal = controller.signal) {
    probe.mockResolvedValue({ streams: [{ codec_type: 'video', codec_name: format, pix_fmt: 'rgba', nb_frames: String(count) }],
      format: { format_name: format } })
    const target = await captureOutputTarget(join(dir, '标题.' + format))
    await tools.verify()
    signal.throwIfAborted()
    return exportLayer(tools, project, layer, 0, format, target, signal, () => {}, paths)
  }
  return { dir, file, project, video, picture, encode, probe, verify, controller, options, tools }
}

test('simultaneous queue deliveries avoid reserved source paths and existing files', async () => {
  const { dir, file, video } = await delivery()
  await writeFile(file, 'original')
  const reserved = new Set([join(dir, '成片 (2).mp4').toLowerCase()])
  const results = await Promise.all([video(reserved), video(reserved)])
  expect(new Set(results.map((item) => item.output))).toEqual(new Set([
    join(dir, '成片 (3).mp4'), join(dir, '成片 (4).mp4'),
  ]))
  expect(await readFile(file, 'utf8')).toBe('original')
  expect(await readdir(dir)).toHaveLength(3)
})

test('a disk without hard links uses exclusive copy and cancellation skips the fallback', async () => {
  const { dir, file, video, controller } = await delivery()
  await writeFile(file, 'original')
  vi.mocked(link).mockRejectedValue(failure('ENOTSUP'))
  expect((await video(new Set())).output).toBe(join(dir, '成片 (2).mp4'))
  expect(await readFile(file, 'utf8')).toBe('original')
  vi.mocked(open).mockClear()
  vi.mocked(link).mockImplementationOnce(async () => {
    controller.abort()
    throw failure('EPERM')
  })
  const reserved = new Set([file.toLowerCase(), join(dir, '成片 (2).mp4').toLowerCase()])
  await expect(video(reserved)).rejects.toMatchObject({ name: 'AbortError' })
  expect(open).not.toHaveBeenCalledWith(join(dir, '成片 (3).mp4'), 'wx')
  expect(await readdir(dir)).toHaveLength(2)
})

test('an exclusive copy keeps all chunks in order, including the short final chunk', async () => {
  const { dir, file, video, encode } = await delivery()
  await writeFile(file, 'previous version')
  const bytes = Buffer.concat([Buffer.alloc(1024 * 1024, 1), Buffer.alloc(1024 * 1024, 2), Buffer.from('end')])
  encode.mockImplementationOnce(async (args) => {
    await writeFile(args.at(-1)!, bytes)
    return { stdout: '', stderr: '' }
  })
  vi.mocked(link).mockRejectedValue(failure('EXDEV'))
  expect((await video()).output).toBe(file)
  expect((await readFile(file)).equals(bytes)).toBe(true)
  expect(await readdir(dir)).toEqual(['成片.mp4'])
})

test('cancelling a manual copy after a write restores the previous version and clears partial files', async () => {
  const { dir, file, controller, video, encode } = await delivery()
  await writeFile(file, 'previous version')
  encode.mockImplementationOnce(async (args) => {
    await writeFile(args.at(-1)!, Buffer.alloc(3 * 1024 * 1024))
    return { stdout: '', stderr: '' }
  })
  await interruptCopy(file, () => controller.abort())
  await expect(video()).rejects.toMatchObject({ name: 'AbortError' })
  expect(await readFile(file, 'utf8')).toBe('previous version')
  expect(await readdir(dir)).toEqual(['成片.mp4'])
})

test('cancelling the final write of a queued copy preserves earlier deliveries', async () => {
  const { dir, file, controller, video } = await delivery()
  await writeFile(file, 'earlier delivery')
  const delivered = vi.fn()
  await interruptCopy(join(dir, '成片 (2).mp4'), () => controller.abort())
  await expect(video(new Set(), delivered)).rejects.toMatchObject({ name: 'AbortError' })
  expect(delivered).not.toHaveBeenCalled()
  expect(await readFile(file, 'utf8')).toBe('earlier delivery')
  expect(await readdir(dir)).toEqual(['成片.mp4'])
})

test('a cancelled copy leaves an external replacement and reports the surviving original', async () => {
  const { dir, file, controller, video } = await delivery()
  await writeFile(file, 'original')
  await interruptCopy(file, async () => {
    await rename(file, join(dir, 'moved.mp4'))
    await writeFile(file, 'new occupant')
    controller.abort()
  })
  await expect(video()).rejects.toThrow(/备份路径/)
  expect(await readFile(file, 'utf8')).toBe('new occupant')
  const work = (await readdir(dir)).find((entry) => entry.startsWith('.lumia-'))!
  expect(await readFile(join(dir, work, 'previous', '成片.mp4'), 'utf8')).toBe('original')
})

test('a source changed during a fallback copy cannot be delivered as a verified video', async () => {
  const { dir, file, video, encode } = await delivery()
  await interruptCopy(file, async () => {
    await writeFile(encode.mock.calls[0][0].at(-1)!, 'different video')
  })
  await expect(video(new Set())).rejects.toThrow(/更改/)
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readdir(dir)).toHaveLength(1)
  expect(await readFile(encode.mock.calls[0][0].at(-1)!, 'utf8')).toBe('different video')
})

test('a delivery is recorded before cleanup and a queue write error keeps the published output', async () => {
  const { dir, file, video } = await delivery()
  await writeFile(file, 'original')
  const delivered = vi.fn(async (output: string) => {
    expect(await readFile(output, 'utf8')).toBe('verified')
    expect((await readdir(dir)).some((name) => name.startsWith('.lumia-'))).toBe(true)
    throw failure('ENOSPC')
  })
  const result = await video(new Set(), delivered)
  expect(result.output).toBe(join(dir, '成片 (2).mp4'))
  expect(delivered).toHaveBeenCalledExactlyOnceWith(result.output)
  expect(result.warnings.join(' ')).toContain('ENOSPC')
  expect(await readFile(file, 'utf8')).toBe('original')
  expect(await readdir(dir)).toHaveLength(2)
})

test('a full disk while writing the first graphic releases the partial file', async () => {
  const { dir, file, video, encode } = await delivery()
  await writeFile(file, 'original')
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(open).mockImplementationOnce(async (path, flags) => {
    const handle = await fs.open(path, flags)
    vi.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
      await handle.write('partial')
      throw failure('ENOSPC')
    })
    return handle
  })
  await expect(video(new Set())).rejects.toMatchObject({ code: 'ENOSPC' })
  expect(encode).not.toHaveBeenCalled()
  expect(await readdir(dir)).toEqual(['成片.mp4'])
  expect(await readFile(file, 'utf8')).toBe('original')
})

test('a full disk preserves the real error and existing files when the partial file is temporarily busy', async () => {
  const { dir, file, video } = await delivery()
  await writeFile(file, 'original')
  await interruptCopy(join(dir, '成片 (2).mp4'), () => { throw failure('ENOSPC') })
  vi.mocked(rm).mockRejectedValueOnce(failure('EBUSY'))
  await expect(video(new Set())).rejects.toMatchObject({ code: 'ENOSPC' })
  expect(await readFile(file, 'utf8')).toBe('original')
  expect(await readdir(dir)).toEqual(['成片.mp4'])
})

test('a locked partial copy is reported with its path even on cancellation', async () => {
  const { file, video, controller } = await delivery()
  await interruptCopy(file, () => controller.abort())
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(rm).mockImplementation(async (path, options) => {
    if (path === file) throw failure('EBUSY')
    return fs.rm(path, options)
  })
  await expect(video(new Set())).rejects.toThrow('未能清理未完成的文件 ' + file)
})

test('a full disk during manual publication rolls the original back on a disk without links', async () => {
  const { dir, file, video } = await delivery()
  await writeFile(file, 'original')
  await interruptCopy(file, () => { throw failure('ENOSPC') })
  await expect(video()).rejects.toMatchObject({ code: 'ENOSPC' })
  expect(await readFile(file, 'utf8')).toBe('original')
  expect(await readdir(dir)).toEqual(['成片.mp4'])
})

test('cleanup failures after publication do not cause duplicate video or layer retries', async () => {
  const { video, picture } = await delivery()
  vi.mocked(rm).mockRejectedValueOnce(failure('EBUSY')).mockRejectedValueOnce(failure('EBUSY'))
  const movie = await video(new Set())
  const still = await picture()
  expect(await readFile(movie.output, 'utf8')).toBe('verified')
  expect(await readFile(still.output, 'utf8')).toBe('verified')
})

test.each([true, false])('manual export does not overwrite a changed destination (existed: %s)', async (existed) => {
  const { file, video, encode } = await delivery()
  if (existed) await writeFile(file, 'confirmed')
  encode.mockImplementationOnce(async (args) => {
    await writeFile(file, 'other user file')
    await writeFile(args.at(-1)!, 'verified')
    return { stdout: '', stderr: '' }
  })
  await expect(video()).rejects.toThrow()
  expect(await readFile(file, 'utf8')).toBe('other user file')
})

test('a confirmed, unchanged manual destination may be replaced', async () => {
  const { dir, file, video } = await delivery()
  await writeFile(file, 'confirmed')
  expect((await video()).output).toBe(file)
  expect(await readFile(file, 'utf8')).toBe('verified')
  expect(await readdir(dir)).toEqual(['成片.mp4'])
})

test('a video keeps the version selected in the dialog through tool verification', async () => {
  const { file, video } = await delivery()
  await writeFile(file, 'confirmed')
  const target = await captureOutputTarget(file)
  await writeFile(file, 'newer file saved before the encoder started')
  await expect(video(undefined, undefined, target)).rejects.toThrow(/更改/)
  expect(await readFile(file, 'utf8')).toBe('newer file saved before the encoder started')
})

test('manual delivery preserves a new save between the final check and rename', async () => {
  const { dir, file, video } = await delivery()
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  await writeFile(file, 'confirmed')
  vi.mocked(rename).mockImplementationOnce(async (source, destination) => {
    await writeFile(file, 'just saved by another application')
    await fs.rename(source, destination)
  })
  await expect(video()).rejects.toThrow(/更改/)
  expect(await readFile(file, 'utf8')).toBe('just saved by another application')
  expect(await readdir(dir)).toEqual(['成片.mp4'])
})

test('two manual deliveries confirmed against the same version have only one winner', async () => {
  const { dir, file, video } = await delivery()
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  await writeFile(file, 'confirmed')
  let other!: ReturnType<typeof video>
  vi.mocked(rename).mockImplementationOnce(async (source, destination) => {
    other = video()
    await other
    await fs.rename(source, destination)
  })
  await expect(video()).rejects.toThrow(/更改/)
  expect((await other).output).toBe(file)
  expect(await readFile(file, 'utf8')).toBe('verified')
  expect(await readdir(dir)).toEqual(['成片.mp4'])
})

test('cancellation during replacement restores the original even without hard links', async () => {
  const { dir, file, video, controller } = await delivery()
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  await writeFile(file, 'confirmed')
  vi.mocked(link).mockRejectedValue(failure('ENOTSUP'))
  vi.mocked(rename).mockImplementationOnce(async (source, destination) => {
    await fs.rename(source, destination)
    controller.abort()
  })
  await expect(video()).rejects.toMatchObject({ name: 'AbortError' })
  expect(await readFile(file, 'utf8')).toBe('confirmed')
  expect(await readdir(dir)).toEqual(['成片.mp4'])
})

test('an interrupted manual publication restores the original and can be retried', async () => {
  const { dir, file, video } = await delivery()
  await writeFile(file, 'confirmed')
  vi.mocked(link).mockRejectedValueOnce(failure('ENOSPC'))
  await expect(video()).rejects.toMatchObject({ code: 'ENOSPC' })
  expect(await readFile(file, 'utf8')).toBe('confirmed')
  expect(await readdir(dir)).toEqual(['成片.mp4'])
  expect((await video()).output).toBe(file)
  expect(await readFile(file, 'utf8')).toBe('verified')
})

test('a new occupant blocks both publication and rollback and the surviving backup is reported', async () => {
  const { file, video } = await delivery()
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  await writeFile(file, 'confirmed')
  let backup = ''
  vi.mocked(rename).mockImplementationOnce(async (source, destination) => {
    await fs.rename(source, destination)
    backup = String(destination)
    await writeFile(file, 'new occupant')
  })
  const [result] = await Promise.allSettled([video()])
  expect(result.status).toBe('rejected')
  if (result.status === 'rejected') expect(String(result.reason)).toContain(backup)
  expect(await readFile(file, 'utf8')).toBe('new occupant')
  expect(await readFile(backup, 'utf8')).toBe('confirmed')
})

test('a directory alias cannot be used to overwrite the source video', async () => {
  const { dir, file, project, video, encode } = await delivery()
  await writeFile(file, 'source video')
  const alias = join(dir, 'alias')
  await symlink(dir, alias, 'junction')
  try {
    project.assets.push({
      id: 'video', name: '素材', kind: 'video', sourcePath: join(alias, '成片.mp4'),
      durationTicks: 1, hasAudio: false, hash: '0'.repeat(64),
    })
    await expect(video()).rejects.toThrow(/素材/)
    expect(encode).not.toHaveBeenCalled()
    expect(await readFile(file, 'utf8')).toBe('source video')
  } finally {
    await rm(alias)
  }
})

test('an external file returned by picture rendering never becomes disposable work', async () => {
  const { dir, video } = await delivery()
  const source = join(dir, 'original.mkv')
  await writeFile(source, 'source')
  vi.spyOn(gpu, 'preparePictures').mockResolvedValueOnce(new Map([['picture', source]]))
  await expect(video(new Set())).rejects.toThrow(/临时目录/)
  expect(await readFile(source, 'utf8')).toBe('source')
  expect(await readdir(dir)).toEqual(['original.mkv'])
})

test('cleanup never removes a replacement directory at the temporary path', async () => {
  const { dir, video, encode } = await delivery()
  let replacement = ''
  encode.mockImplementationOnce(async (args) => {
    const work = dirname(args.at(-1)!)
    await rename(work, join(dir, 'moved'))
    await mkdir(work)
    replacement = join(work, 'keep.mp4')
    await writeFile(replacement, 'user file')
    throw Error('工作目录已更换')
  })
  await expect(video(new Set())).rejects.toThrow(/工作目录/)
  expect(await readFile(replacement, 'utf8')).toBe('user file')
})

test('cleanup preserves unrelated files added to a working directory during export', async () => {
  const { video, encode } = await delivery()
  let work = ''
  encode.mockImplementationOnce(async (args) => {
    const output = args.at(-1)!
    work = dirname(output)
    await writeFile(output, 'verified')
    await writeFile(join(work, '个人视频.mp4'), 'user video')
    await mkdir(join(work, 'personal'))
    await writeFile(join(work, 'personal', 'layer.png'), 'user image')
    return { stdout: '', stderr: '' }
  })
  const result = await video(new Set())
  expect(await readFile(result.output, 'utf8')).toBe('verified')
  expect(await readFile(join(work, '个人视频.mp4'), 'utf8')).toBe('user video')
  expect(await readFile(join(work, 'personal', 'layer.png'), 'utf8')).toBe('user image')
  expect(await readdir(work)).toEqual(['personal', '个人视频.mp4'])
  expect(result.warnings.join(' ')).toContain(work)
})

test('a temporary video replaced during the final check is neither delivered nor deleted', async () => {
  const { dir, video, encode } = await delivery()
  let output = ''
  encode.mockImplementation(async (args) => {
    if (args.at(-1) === '-') {
      await rename(output, join(dir, 'original.mp4'))
      await writeFile(output, 'another file')
    } else {
      output = args.at(-1)!
      await writeFile(output, 'verified')
    }
    return { stdout: '', stderr: '' }
  })
  await expect(video(new Set())).rejects.toThrow(/更改/)
  expect(await readFile(output, 'utf8')).toBe('another file')
  expect(await readdir(dir)).not.toContain('成片.mp4')
})

test('a file replacing the working output after delivery survives cleanup', async () => {
  const { dir, video } = await delivery()
  let replaced = ''
  const result = await video(new Set(), async () => {
    const work = (await readdir(dir)).find((name) => name.startsWith('.lumia-'))!
    replaced = join(dir, work, 'output.mp4')
    await rm(replaced)
    await writeFile(replaced, 'another file')
  })
  expect(await readFile(result.output, 'utf8')).toBe('verified')
  expect(await readFile(replaced, 'utf8')).toBe('another file')
})

test.each(['png', 'mov'] as const)('a %s layer preserves a file created during tool verification', async (format) => {
  const { dir, picture, verify } = await delivery()
  const file = join(dir, '标题.' + format)
  verify.mockImplementationOnce(() => writeFile(file, 'created by another app'))
  await expect(picture(format)).rejects.toThrow()
  expect(await readFile(file, 'utf8')).toBe('created by another app')
  expect(await readdir(dir)).toEqual(['标题.' + format])
})

test.each(['png', 'mov'] as const)('a %s layer requires fresh confirmation after an edit during tool verification', async (format) => {
  const { dir, picture, verify } = await delivery()
  const file = join(dir, '标题.' + format)
  await writeFile(file, 'confirmed')
  verify.mockImplementationOnce(() => writeFile(file, 'changed by another app'))
  await expect(picture(format)).rejects.toThrow(/更改/)
  expect(await readFile(file, 'utf8')).toBe('changed by another app')
  expect((await picture(format)).output).toBe(file)
  expect(await readFile(file, 'utf8')).toBe('verified')
})

test('a cancelled or failed layer verification can be retried without touching the destination', async () => {
  const { dir, picture, verify, controller, encode } = await delivery()
  const file = join(dir, '标题.png')
  await writeFile(file, 'confirmed')
  verify.mockRejectedValueOnce(Error('verification failed')).mockImplementationOnce(async () => controller.abort())
  await expect(picture()).rejects.toThrow('verification failed')
  await expect(picture()).rejects.toMatchObject({ name: 'AbortError' })
  expect(encode).not.toHaveBeenCalled()
  expect(await readdir(dir)).toEqual(['标题.png'])
  expect(await readFile(file, 'utf8')).toBe('confirmed')
  await picture('png', new AbortController().signal)
  expect(await readFile(file, 'utf8')).toBe('verified')
})

test('a layer swapped during validation cannot replace a confirmed destination', async () => {
  const { dir, picture, probe } = await delivery()
  const destination = join(dir, '标题.png')
  await writeFile(destination, 'existing')
  let replaced = ''
  probe.mockImplementationOnce(async (file) => {
    replaced = file
    await rename(file, join(dir, 'moved.png'))
    await writeFile(file, 'user image')
    return { streams: [{ codec_type: 'video', codec_name: 'png', pix_fmt: 'rgba' }], format: { format_name: 'png' } }
  })
  await expect(picture()).rejects.toThrow(/更改/)
  expect(await readFile(destination, 'utf8')).toBe('existing')
  expect(await readFile(replaced, 'utf8')).toBe('user image')
})

test('cleanup keeps later replacements of both filter and graphic files', async () => {
  const { project, video, encode } = await delivery()
  const layer = project.tracks.overlay[0].clips[0].id + '.png'
  let work = ''
  encode.mockImplementationOnce(async (args) => {
    const output = args.at(-1)!
    work = dirname(output)
    await writeFile(output, 'verified')
    await writeFile(join(work, layer), 'user image')
    await writeFile(join(work, 'filter.txt'), 'notes')
    return { stdout: '', stderr: '' }
  })
  const result = await video(new Set())
  expect(await readFile(join(work, layer), 'utf8')).toBe('user image')
  expect(await readFile(join(work, 'filter.txt'), 'utf8')).toBe('notes')
  expect(result.warnings.join(' ')).toContain(work)
})

test('a failed hardware encode cannot retry over a replacement file', async () => {
  const { dir, video, encode, tools, options } = await delivery()
  options.hardware = true
  vi.spyOn(tools, 'hardware').mockResolvedValue('test_encoder')
  let replaced = ''
  encode.mockImplementationOnce(async (args) => {
    replaced = args.at(-1)!
    await rename(replaced, join(dir, 'failed.mp4'))
    await writeFile(replaced, 'user video')
    throw Error('device lost')
  })
  await expect(video(new Set())).rejects.toThrow(/更改/)
  expect(encode).toHaveBeenCalledTimes(1)
  expect(await readFile(replaced, 'utf8')).toBe('user video')
})

test.each(['partial', 'missing'])('a hardware retry delivers software output after a %s file', async (state) => {
  const { dir, video, encode, tools, options } = await delivery()
  options.hardware = true
  vi.spyOn(tools, 'hardware').mockResolvedValue('test_encoder')
  encode.mockImplementationOnce(async (args) => {
    if (state === 'missing') await rm(args.at(-1)!)
    else await writeFile(args.at(-1)!, 'partial output')
    throw Error('device lost')
  })
  const result = await video(new Set())
  expect(result.encoder).toBe('libx264')
  expect(await readFile(result.output, 'utf8')).toBe('verified')
  expect(await readdir(dir)).toEqual(['成片.mp4'])
})
