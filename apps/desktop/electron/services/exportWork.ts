import { createReadStream, type BigIntStats } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, open, rename, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function outputVersion(file: string) {
  try {
    const info = await lstat(file, { bigint: true })
    if (!info.isFile()) throw Error('导出目标不是普通文件')
    return info
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

export function sameFile(before: BigIntStats, after: BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino && before.birthtimeNs === after.birthtimeNs
}

function sameContent(before: BigIntStats, after: BigIntStats) {
  return sameFile(before, after) && before.size === after.size && before.mtimeNs === after.mtimeNs
}

export async function checkOutput(file: string, expected: BigIntStats, allowMissing = false) {
  const current = await outputVersion(file)
  if (!current && allowMissing) return
  if (!current || !sameContent(expected, current) || expected.ctimeNs !== current.ctimeNs)
    throw Error('导出期间文件已更改，请重新选择保存位置')
  return current
}

export type EncodedOutput = { file: string; version: BigIntStats }

export class OutputRecoveryError extends Error {}

async function removePartialCopy(target: string, created: BigIntStats) {
  // Recheck ownership on every retry. The user may have moved the partial copy.
  for (let attempt = 0; ; attempt++) {
    try {
      const current = await lstat(target, { bigint: true })
      if (current.isFile() && sameFile(created, current)) await rm(target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return
      if (attempt >= 2 || (code !== 'EBUSY' && code !== 'EPERM')) throw error
      await delay(50 * (attempt + 1))
    }
  }
}

async function copyExclusive({ file, version }: EncodedOutput, target: string, signal?: AbortSignal) {
  const destination = await open(target, 'wx')
  let created: BigIntStats | undefined
  try {
    try {
      created = await destination.stat({ bigint: true })
      signal?.throwIfAborted()
      for await (const chunk of createReadStream(file, { signal, highWaterMark: 1024 * 1024 })) {
        await destination.writeFile(chunk, { signal })
      }
    } finally {
      await destination.close()
    }
    await checkOutput(file, version)
    const current = await outputVersion(target)
    if (!current || !sameFile(created, current) || current.size !== version.size)
      throw Error('复制期间导出文件已更改，请重新选择保存位置')
    signal?.throwIfAborted()
  } catch (error) {
    try {
      if (created) await removePartialCopy(target, created)
    } catch (cause) {
      throw new OutputRecoveryError(String(error) + '，未能清理未完成的文件 ' + target, { cause })
    }
    throw error
  }
}

export async function publishExclusive({ file, version }: EncodedOutput, target: string, signal?: AbortSignal) {
  await checkOutput(file, version)
  signal?.throwIfAborted()
  try {
    await link(file, target)
  } catch (error) {
    // FAT volumes and some network shares don't support hard links.
    const code = (error as NodeJS.ErrnoException).code
    if (!code || !['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EXDEV', 'EINVAL'].includes(code)) throw error
    await checkOutput(file, version)
    signal?.throwIfAborted()
    await copyExclusive({ file, version }, target, signal)
  }
}

export class ExportWork {
  private readonly entries = new Map<string, BigIntStats>()
  private readonly scratch = new Set<string>()

  private constructor(readonly dir: string, private readonly original: BigIntStats) {}

  static async create(destination: string) {
    const dir = await mkdtemp(join(dirname(destination), '.lumia-'))
    return ExportWork.at(dir)
  }

  static async at(dir: string) {
    return new ExportWork(dir, await lstat(dir, { bigint: true }))
  }

  async checkDirectory(dir = this.dir) {
    const original = dir === this.dir ? this.original : this.entries.get(dir)
    if (!original?.isDirectory()) throw Error('导出临时目录未登记')
    if (dir !== this.dir) await this.checkDirectory(dirname(dir))
    const current = await lstat(dir, { bigint: true })
    if (!current.isDirectory() || !sameFile(original, current))
      throw Error('导出临时目录已更换')
  }

  async write(name: string, data: string | Uint8Array) {
    const file = join(this.dir, name)
    const parent = dirname(file)
    if (parent !== this.dir) await this.checkDirectory(parent)
    const handle = await open(file, 'wx')
    let written: BigIntStats | undefined
    try {
      await handle.writeFile(data)
    } finally {
      const created = await handle.stat({ bigint: true }).catch(() => undefined)
      await handle.close()
      // Capture the final Windows write time, including partial writes on a full disk.
      const current = await outputVersion(file).catch(() => undefined)
      if (created && current && sameFile(created, current) && created.size === current.size) {
        written = current
        this.entries.set(file, current)
      }
    }
    if (!written) throw Error('导出临时文件已更改')
    return written
  }

  async encode(name: string, run: (file: string) => Promise<unknown>): Promise<EncodedOutput> {
    const file = join(this.dir, name)
    await this.checkDirectory()
    const previous = this.entries.get(file)
    // A failed hardware encoder may have removed its output. Recreate it exclusively before retrying with -y.
    const existing = previous && await checkOutput(file, previous, true)
    const original = existing ?? await this.write(name, '')
    try {
      await run(file)
    } finally {
      const current = await outputVersion(file).catch(() => undefined)
      if (current && sameFile(original, current)) this.entries.set(file, current)
    }
    const version = this.entries.get(file)!
    await checkOutput(file, version)
    return { file, version }
  }

  async makeFolder(name: string) {
    const dir = join(this.dir, name)
    await this.checkDirectory(dirname(dir))
    await mkdir(dir)
    const info = await lstat(dir, { bigint: true })
    if (!info.isDirectory()) throw Error('动效临时目录已更换')
    this.entries.set(dir, info)
    return dir
  }

  // Give the renderer a fresh private tree for browser profiles, history and incomplete transactions.
  async makeScratch() {
    await this.checkDirectory()
    const dir = await mkdtemp(join(this.dir, 'hf-'))
    const info = await lstat(dir, { bigint: true })
    if (!info.isDirectory()) throw Error('动效临时目录已更换')
    this.entries.set(dir, info)
    this.scratch.add(dir)
    return dir
  }

  async acceptRender(source: string, name: string, signal: AbortSignal) {
    const file = join(this.dir, name)
    await this.checkDirectory(dirname(source))
    const version = await outputVersion(source)
    if (!version || !version.size) throw Error('动效未生成有效视频')
    await publishExclusive({ file: source, version }, file, signal)
    const saved = await outputVersion(file)
    if (!saved) throw Error('动效文件已丢失')
    this.entries.set(file, saved)
    return file
  }

  async recordGenerated(dir: string, names: string[]) {
    await this.checkDirectory(dir)
    for (const name of names) {
      const path = join(dir, name)
      const info = await lstat(path, { bigint: true }).catch(() => undefined)
      if (info?.isFile() || info?.isDirectory()) this.entries.set(path, info)
    }
  }

  async checkRendered(file: string) {
    const version = this.entries.get(file)
    if (!version || dirname(file) !== this.dir) throw Error('渲染输出超出导出临时目录')
    await checkOutput(file, version)
  }

  async publishManual(output: EncodedOutput, target: string, original: BigIntStats | undefined, signal: AbortSignal) {
    if (!original) return publishExclusive(output, target, signal)
    await checkOutput(output.file, output.version)
    // Move the actual occupant aside first. A final stat followed by a replacing
    // rename could overwrite a different file saved in between those operations.
    const backup = join(await this.makeFolder('previous'), basename(target))
    await checkOutput(target, original)
    signal.throwIfAborted()
    await rename(target, backup)
    try {
      const moved = await outputVersion(backup)
      // A rename changes ctime on NTFS even when no content was written.
      if (!moved || !sameContent(original, moved)) throw Error('导出期间文件已更改，请重新选择保存位置')
      await publishExclusive(output, target, signal)
      this.entries.set(backup, moved)
    } catch (error) {
      // Rollback must run even on cancellation, without replacing a new occupant.
      try {
        const version = await outputVersion(backup)
        if (!version) throw Error('备份文件已移动')
        await publishExclusive({ file: backup, version }, target)
        this.entries.set(backup, version)
      } catch (cause) {
        throw new OutputRecoveryError('导出目标已更改，未能还原文件。请检查备份路径 ' + backup, { cause })
      }
      throw error
    }
  }

  async cleanup(warnings: string[]) {
    try {
      await this.checkDirectory()
      for (const [path, original] of Array.from(this.entries).reverse()) {
        const parent = dirname(path)
        if (parent !== this.dir) {
          try {
            await this.checkDirectory(parent)
          } catch {
            continue
          }
        }
        const current = await lstat(path, { bigint: true }).catch(() => undefined)
        if (!current) continue
        if (current.isDirectory() && sameFile(original, current)) {
          if (this.scratch.has(path)) await rm(path, { recursive: true, maxRetries: 4, retryDelay: 100 }).catch(() => {})
          else await rmdir(path).catch(() => {})
        }
        // Publishing a hard link changes ctime even though the contents are unchanged.
        else if (current.isFile() && sameContent(original, current)) await rm(path).catch(() => {})
      }
      await this.checkDirectory()
      await rmdir(this.dir)
    } catch {
      // Cleanup must not mask an encoder failure or turn a published video into a retry.
      warnings.push('未能清理导出临时目录 ' + this.dir)
    }
  }
}
