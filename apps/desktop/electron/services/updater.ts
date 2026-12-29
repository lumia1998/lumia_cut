import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { UpdateState } from '@lumia/core-schema'

export const DEFAULT_UPDATE_REPO = 'lumia1998/lumia_cut'
const GITHUB_API_BASE = 'https://api.github.com'
const TRUSTED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'codeload.github.com',
])
const STALL_TIMEOUT_MS = 60000
const CHECK_TIMEOUT_MS = 15000

interface GitHubAsset {
  name: string
  browser_download_url: string
  size: number
}

interface GitHubRelease {
  tag_name: string
  name?: string | null
  body?: string | null
  html_url?: string
  draft?: boolean
  prerelease?: boolean
  assets?: GitHubAsset[]
}

export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  build: number
  pre: string[]
}

export function parseVersion(raw: string): ParsedVersion | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('+', 1)[0]
  const [core, prePart] = cleaned.split('-', 2)
  const parts = core.split('.').map((n) => (/^\d+$/.test(n) ? Number(n) : NaN))
  if (parts.length < 2 || parts.length > 4 || parts.some((n) => !Number.isFinite(n))) return null
  return {
    major: parts[0] ?? 0,
    minor: parts[1] ?? 0,
    patch: parts[2] ?? 0,
    build: parts[3] ?? 0,
    pre: prePart ? prePart.split('.').filter(Boolean) : [],
  }
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return a.localeCompare(b)
  for (const key of ['major', 'minor', 'patch', 'build'] as const) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1
  }
  if (!pa.pre.length && !pb.pre.length) return 0
  if (!pa.pre.length) return 1
  if (!pb.pre.length) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x) ? Number(x) : null
    const ny = /^\d+$/.test(y) ? Number(y) : null
    if (nx !== null && ny !== null) return nx > ny ? 1 : -1
    if (nx !== null) return -1
    if (ny !== null) return 1
    return x > y ? 1 : -1
  }
  return 0
}

export function parseSha256Sums(content: string, assetName: string): string | undefined {
  const target = assetName.toLowerCase()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/)
    if (!match) continue
    if (basename(match[2].trim()).toLowerCase() === target) return match[1].toLowerCase()
  }
  return undefined
}

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function officialInstallerRegex(releaseVersion?: string): RegExp {
  if (releaseVersion !== undefined) {
    const clean = releaseVersion.trim().replace(/^v/i, '')
    if (!clean) return /^$/
    return new RegExp(`^LumiaCut-${escapeRegExp(clean)}-win-x64-Setup\\.exe$`, 'i')
  }
  return /^LumiaCut-[0-9A-Za-z._-]+-win-x64-Setup\.exe$/i
}

export function selectWindowsAssets(assets: GitHubAsset[] = [], releaseVersion?: string) {
  const checksums = assets.find((a) => /^SHA256SUMS\.txt$/i.test(a.name))
  if (releaseVersion !== undefined) {
    const exactRe = officialInstallerRegex(releaseVersion)
    const installer = assets.find((a) => exactRe.test(a.name))
    return { installer, checksums }
  }
  const installer = assets.find((a) => officialInstallerRegex().test(a.name))
  return { installer, checksums }
}

async function hashFileSha256(filePath: string): Promise<{ sha256: string; bytes: number }> {
  return new Promise((res, rej) => {
    const hash = createHash('sha256')
    let bytes = 0
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      hash.update(buf)
      bytes += buf.length
    })
    stream.once('error', rej)
    stream.once('end', () => res({ sha256: hash.digest('hex').toLowerCase(), bytes }))
  })
}

export interface UpgradeSaveCoordinatorOptions {
  isWindowReady: () => boolean
  isClosing: () => boolean
  setClosing: (value: boolean) => void
  requestFinalSave: (token: string) => Promise<void>
  timeoutMs?: number
}

/**
 * Coordinates the main<->renderer save handshake before spawning an installer.
 * Rejects immediately if the window is unavailable/reloading, times out cleanly,
 * binds each handshake to a unique end-to-end IPC transaction token, and aborts on renderer exit.
 */
export class UpgradeSaveCoordinator {
  private pending?: {
    token: string
    timer: ReturnType<typeof setTimeout>
    resolve: () => void
    reject: (err: Error) => void
  }

  constructor(private readonly options: UpgradeSaveCoordinatorOptions) {}

  hasPending(): boolean {
    return Boolean(this.pending)
  }

  get activeToken(): string | undefined {
    return this.pending?.token
  }

  async prepare(): Promise<void> {
    if (this.pending || this.options.isClosing()) {
      throw Error('应用正在保存或关闭中，请稍候')
    }
    if (!this.options.isWindowReady()) {
      throw Error('编辑窗口未就绪或正在重载，已中止自动升级以保护数据')
    }
    this.options.setClosing(true)
    const token = randomUUID()
    const timeoutMs = this.options.timeoutMs ?? 15000
    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          if (this.pending?.token !== token) return
          this.pending = undefined
          this.options.setClosing(false)
          rejectPromise(Error('等待保存确认超时，已取消重启升级'))
        }, timeoutMs)
        timer.unref?.()
        this.pending = { token, timer, resolve: resolvePromise, reject: rejectPromise }
        void Promise.resolve()
          .then(() => this.options.requestFinalSave(token))
          .then(() => {
            if (this.pending?.token === token && !this.options.isWindowReady()) {
              this.abort('编辑窗口已重载或关闭，已取消重启升级')
            }
          })
          .catch((err) => {
            if (this.pending?.token !== token) return
            this.abort(err instanceof Error ? err.message : String(err))
          })
      })
    } catch (err) {
      this.options.setClosing(false)
      throw err
    }
  }

  complete(ok: boolean, token?: string): 'matched' | 'stale' | 'none' {
    const current = this.pending
    if (!current) return 'none'
    if (!token || token !== current.token) return 'stale'
    this.pending = undefined
    clearTimeout(current.timer)
    if (!ok) {
      this.options.setClosing(false)
      current.reject(Error('部分修改未能保存，已取消重启升级'))
      return 'matched'
    }
    current.resolve()
    return 'matched'
  }

  abort(reason: string): boolean {
    const current = this.pending
    if (!current) return false
    this.pending = undefined
    clearTimeout(current.timer)
    this.options.setClosing(false)
    current.reject(Error(reason))
    return true
  }
}

export interface UpdaterOptions {
  currentVersion: string
  repo?: string
  apiBaseUrl?: string
  tempDir?: string
  fetchFn?: typeof fetch
  spawnInstaller?: (installerPath: string, args: string[]) => Promise<void> | void
  onEmit?: (state: UpdateState) => void
  onPrepareQuit?: () => Promise<void> | void
  onAbortQuit?: () => Promise<void> | void
  onFinalizeQuit?: () => Promise<void> | void
  /** @deprecated use onPrepareQuit/onFinalizeQuit */
  onBeforeQuit?: () => Promise<void> | void
}

interface DownloadTarget {
  latestVersion: string
  releaseName: string
  releaseNotes: string
  releaseUrl: string
  assetName: string
  assetUrl: string
  checksumUrl: string
  assetSize: number
}

interface VerifiedInstaller {
  path: string
  sha256: string
  bytes: number
  version: string
  assetName: string
  releaseName: string
  releaseNotes: string
  releaseUrl: string
}

export class AppUpdater {
  private readonly repo: string
  private readonly apiBaseUrl: string
  private readonly isLocalTestApi: boolean
  private readonly localApiOrigin?: string
  private readonly tempDir: string
  private readonly fetchFn: typeof fetch
  private readonly spawnInstaller: (installerPath: string, args: string[]) => Promise<void>
  private readonly onEmit?: (state: UpdateState) => void
  private readonly onPrepareQuit?: () => Promise<void> | void
  private readonly onAbortQuit?: () => Promise<void> | void
  private readonly onFinalizeQuit?: () => Promise<void> | void

  private state: UpdateState
  private target?: DownloadTarget
  private verified?: VerifiedInstaller
  private pendingCheck?: Promise<UpdateState>
  private pendingDownload?: Promise<UpdateState>
  private downloadAbort?: AbortController
  private installing = false
  private phaseSeq = 0

  constructor(options: UpdaterOptions) {
    this.repo = (options.repo || DEFAULT_UPDATE_REPO).trim()
    this.apiBaseUrl = (options.apiBaseUrl || GITHUB_API_BASE).replace(/\/+$/, '')
    const parsedApi = new URL(this.apiBaseUrl)
    this.isLocalTestApi =
      parsedApi.protocol === 'http:' &&
      (parsedApi.hostname === '127.0.0.1' || parsedApi.hostname === 'localhost')
    this.localApiOrigin = this.isLocalTestApi ? parsedApi.origin : undefined
    this.tempDir = resolve(options.tempDir || join(tmpdir(), 'LumiaCut-Updates'))
    this.fetchFn = options.fetchFn ?? fetch
    this.spawnInstaller = async (installerPath, args) => {
      if (options.spawnInstaller) {
        await options.spawnInstaller(installerPath, args)
        return
      }
      await new Promise<void>((res, rej) => {
        const child = spawn(installerPath, args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        })
        child.once('error', rej)
        child.once('spawn', () => {
          child.unref()
          res()
        })
      })
    }
    this.onEmit = options.onEmit
    this.onPrepareQuit = options.onPrepareQuit
    this.onAbortQuit = options.onAbortQuit
    this.onFinalizeQuit = options.onFinalizeQuit ?? options.onBeforeQuit
    this.state = {
      status: 'idle',
      currentVersion: options.currentVersion.replace(/^v/i, ''),
      repo: this.repo,
    }
  }

  getState(): UpdateState {
    return { ...this.state }
  }

  getReleasePageUrl(): string {
    const fallback = `https://github.com/${this.repo}/releases`
    if (!this.state.releaseUrl) return fallback
    try {
      const parsed = new URL(this.state.releaseUrl)
      if (
        parsed.protocol === 'https:' &&
        parsed.hostname.toLowerCase() === 'github.com' &&
        parsed.pathname.toLowerCase().startsWith(`/${this.repo.toLowerCase()}/`)
      ) {
        return parsed.href
      }
    } catch {
      // fall through
    }
    return fallback
  }

  private assertTrustedDownloadUrl(rawUrl: string, kind: string) {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      throw Error(`${kind}地址格式无效`)
    }
    if (this.isLocalTestApi) {
      if (parsed.origin !== this.localApiOrigin) throw Error(`${kind}地址超出测试源范围`)
      return
    }
    if (parsed.protocol !== 'https:') throw Error(`${kind}必须使用 HTTPS 传输`)
    const host = parsed.hostname.toLowerCase()
    if (!TRUSTED_DOWNLOAD_HOSTS.has(host)) {
      throw Error(`${kind}来源不受信任（${host}）`)
    }
    if (
      host === 'github.com' &&
      !parsed.pathname.toLowerCase().startsWith(`/${this.repo.toLowerCase()}/releases/download/`)
    ) {
      throw Error(`${kind}不属于当前仓库的发布资产`)
    }
  }

  private isInsideTempDir(targetPath: string) {
    const rel = relative(this.tempDir, resolve(targetPath))
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
  }

  private isBusyTransferOrInstall() {
    return (
      this.installing ||
      Boolean(this.pendingDownload) ||
      this.state.status === 'downloading' ||
      this.state.status === 'verifying' ||
      this.state.status === 'installing'
    )
  }

  private setState(patch: Partial<UpdateState>) {
    this.state = { ...this.state, ...patch }
    this.onEmit?.(this.getState())
    return this.getState()
  }

  private headers(): Record<string, string> {
    return {
      Accept: 'application/vnd.github+json',
      'User-Agent': `LumiaCut/${this.state.currentVersion}`,
    }
  }

  private async fetchLatestRelease(signal: AbortSignal): Promise<GitHubRelease | null> {
    const latestRes = await this.fetchFn(`${this.apiBaseUrl}/repos/${this.repo}/releases/latest`, {
      headers: this.headers(),
      signal,
    })
    if (latestRes.ok) {
      const release = (await latestRes.json()) as GitHubRelease
      return release.draft || release.prerelease ? null : release
    }
    if (latestRes.status === 404) {
      const listRes = await this.fetchFn(`${this.apiBaseUrl}/repos/${this.repo}/releases?per_page=10`, {
        headers: this.headers(),
        signal,
      })
      if (!listRes.ok) {
        if (listRes.status === 404) return null
        throw Error(`GitHub 返回 HTTP ${listRes.status}`)
      }
      const list = (await listRes.json()) as GitHubRelease[]
      return list.find((r) => !r.draft && !r.prerelease) ?? null
    }
    if (latestRes.status === 403 || latestRes.status === 429) {
      throw Error('GitHub API 请求频率受限，请稍后重试')
    }
    throw Error(`GitHub 返回 HTTP ${latestRes.status}`)
  }

  check(silent = false): Promise<UpdateState> {
    if (this.isBusyTransferOrInstall()) {
      return Promise.resolve(this.getState())
    }
    if (this.pendingCheck) return this.pendingCheck
    this.pendingCheck = this.runCheck(silent).finally(() => {
      this.pendingCheck = undefined
    })
    return this.pendingCheck
  }

  private async runCheck(silent: boolean, fromDownload = false): Promise<UpdateState> {
    const checkSeq = this.phaseSeq
    const priorStatus = this.state.status
    if (!silent) {
      this.setState({ status: 'checking', error: undefined })
    }
    const isSuperseded = () =>
      checkSeq !== this.phaseSeq || (fromDownload ? this.installing : this.isBusyTransferOrInstall())
    try {
      const release = await this.fetchLatestRelease(AbortSignal.timeout(CHECK_TIMEOUT_MS))
      if (isSuperseded()) {
        return this.getState()
      }
      const checkedAt = new Date().toISOString()
      if (!release?.tag_name) {
        this.target = undefined
        this.verified = undefined
        return this.setState({
          status: 'up-to-date',
          installerPath: undefined,
          checkedAt,
          error: undefined,
        })
      }
      const latestVersion = release.tag_name.trim().replace(/^v/i, '')
      if (!parseVersion(latestVersion)) {
        throw Error(`发布版本号格式无效（${release.tag_name}）`)
      }
      const { installer, checksums } = selectWindowsAssets(release.assets, latestVersion)
      const releaseName = release.name || release.tag_name
      const releaseUrl = release.html_url || `https://github.com/${this.repo}/releases/tag/${release.tag_name}`
      const releaseNotes = (release.body ?? '').trim().slice(0, 6000)

      if (compareVersions(latestVersion, this.state.currentVersion) > 0) {
        if (!installer) {
          this.target = undefined
          this.verified = undefined
          if (silent) return this.getState()
          return this.setState({
            status: 'error',
            latestVersion,
            releaseName,
            releaseNotes,
            releaseUrl,
            assetName: undefined,
            assetSize: undefined,
            installerPath: undefined,
            checkedAt,
            error: `检查更新失败：v${latestVersion} 缺少版本匹配的官方 Windows 安装包`,
          })
        }
        if (!Number.isSafeInteger(installer.size) || installer.size <= 0) {
          this.target = undefined
          this.verified = undefined
          if (silent) return this.getState()
          return this.setState({
            status: 'error',
            latestVersion,
            releaseName,
            releaseNotes,
            releaseUrl,
            assetName: installer.name,
            assetSize: undefined,
            installerPath: undefined,
            checkedAt,
            error: '检查更新失败：发布清单中的安装包大小无效，已拒绝自动升级',
          })
        }
        this.assertTrustedDownloadUrl(installer.browser_download_url, '安装包')
        if (!checksums?.browser_download_url) {
          this.target = undefined
          this.verified = undefined
          if (silent) return this.getState()
          return this.setState({
            status: 'error',
            latestVersion,
            releaseName,
            releaseNotes,
            releaseUrl,
            assetName: installer.name,
            assetSize: installer.size,
            installerPath: undefined,
            checkedAt,
            error: '检查更新失败：该发布缺少 SHA256SUMS.txt 校验清单，已拒绝自动升级',
          })
        }
        this.assertTrustedDownloadUrl(checksums.browser_download_url, '校验清单')

        const nextTarget: DownloadTarget = {
          latestVersion,
          releaseName,
          releaseNotes,
          releaseUrl,
          assetName: installer.name,
          assetUrl: installer.browser_download_url,
          checksumUrl: checksums.browser_download_url,
          assetSize: installer.size,
        }

        // Preserve already-verified installer if GitHub still points to the same version & size.
        if (
          this.verified &&
          this.verified.version === latestVersion &&
          this.verified.assetName === installer.name &&
          this.verified.bytes === installer.size &&
          (priorStatus === 'ready' || this.state.installerPath === this.verified.path)
        ) {
          const info = await stat(this.verified.path).catch(() => null)
          if (isSuperseded()) {
            return this.getState()
          }
          if (info?.isFile() && info.size === this.verified.bytes) {
            this.target = nextTarget
            this.verified = {
              ...this.verified,
              releaseName,
              releaseNotes,
              releaseUrl,
            }
            return this.setState({
              status: 'ready',
              latestVersion,
              releaseName,
              releaseNotes,
              releaseUrl,
              assetName: installer.name,
              assetSize: installer.size,
              installerPath: this.verified.path,
              downloadedBytes: this.verified.bytes,
              totalBytes: this.verified.bytes,
              progress: 1,
              checkedAt,
              error: undefined,
            })
          }
        }

        this.target = nextTarget
        this.verified = undefined
        return this.setState({
          status: 'available',
          latestVersion,
          releaseName,
          releaseNotes,
          releaseUrl,
          assetName: installer.name,
          assetSize: installer.size,
          progress: 0,
          downloadedBytes: 0,
          totalBytes: installer.size,
          installerPath: undefined,
          checkedAt,
          error: undefined,
        })
      }

      this.target = undefined
      this.verified = undefined
      return this.setState({
        status: 'up-to-date',
        latestVersion,
        releaseName,
        releaseNotes,
        releaseUrl,
        assetName: undefined,
        assetSize: undefined,
        installerPath: undefined,
        checkedAt,
        error: undefined,
      })
    } catch (error) {
      if (isSuperseded()) {
        return this.getState()
      }
      if (silent) return this.getState()
      const msg = error instanceof Error ? error.message : String(error)
      return this.setState({
        status: 'error',
        error: '检查更新失败：' + msg.slice(0, 160),
        checkedAt: new Date().toISOString(),
      })
    }
  }

  download(): Promise<UpdateState> {
    if (this.installing) {
      return Promise.reject(Error('正在安装更新，请勿重复操作'))
    }
    if (this.pendingDownload) return this.pendingDownload
    this.pendingDownload = this.runDownload().finally(() => {
      this.pendingDownload = undefined
    })
    return this.pendingDownload
  }

  private async runDownload(): Promise<UpdateState> {
    if (!this.target) {
      const checked = await this.runCheck(false, true)
      if (checked.status !== 'available' || !this.target) {
        return checked
      }
    }
    // Bump phaseSeq so any concurrent in-flight background check cannot overwrite this download's version metadata.
    this.phaseSeq++
    const frozen: DownloadTarget = { ...this.target }
    if (!Number.isSafeInteger(frozen.assetSize) || frozen.assetSize <= 0) {
      return this.setState({ status: 'error', error: '下载更新失败：安装包预期大小无效' })
    }
    this.assertTrustedDownloadUrl(frozen.assetUrl, '安装包')
    this.assertTrustedDownloadUrl(frozen.checksumUrl, '校验清单')

    const safeName = basename(frozen.assetName).replace(/[^a-zA-Z0-9._-]/g, '_')
    if (!officialInstallerRegex(frozen.latestVersion).test(safeName)) {
      return this.setState({ status: 'error', error: '更新包文件名与目标版本不一致或不符合官方规范' })
    }

    const controller = new AbortController()
    this.downloadAbort = controller
    this.verified = undefined
    this.setState({
      status: 'downloading',
      latestVersion: frozen.latestVersion,
      releaseName: frozen.releaseName,
      releaseNotes: frozen.releaseNotes,
      releaseUrl: frozen.releaseUrl,
      assetName: frozen.assetName,
      assetSize: frozen.assetSize,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: frozen.assetSize,
      installerPath: undefined,
      error: undefined,
    })

    const finalPath = join(this.tempDir, safeName)
    const partPath = join(this.tempDir, `${safeName}.${randomUUID().slice(0, 8)}.part`)
    let writer: ReturnType<typeof createWriteStream> | undefined
    let stallTimer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const resetStall = () => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, STALL_TIMEOUT_MS)
    }

    try {
      await mkdir(this.tempDir, { recursive: true })
      resetStall()
      const res = await this.fetchFn(frozen.assetUrl, {
        headers: { 'User-Agent': `LumiaCut/${this.state.currentVersion}` },
        redirect: 'follow',
        signal: controller.signal,
      })
      if (!res.ok || !res.body) throw Error(`下载失败（HTTP ${res.status}）`)
      if (res.url) this.assertTrustedDownloadUrl(res.url, '安装包重定向')

      const headerLen = Number(res.headers.get('content-length') || 0)
      const expectedBytes = frozen.assetSize
      if (headerLen > 0 && headerLen !== expectedBytes) {
        throw Error('安装包响应大小与发布清单不符')
      }

      const hash = createHash('sha256')
      writer = createWriteStream(partPath)
      let writeErr: Error | null = null
      writer.once('error', (err) => {
        writeErr = err
      })

      const reader = res.body.getReader()
      let downloadedBytes = 0
      let lastEmit = 0
      while (true) {
        resetStall()
        const { done, value } = await reader.read()
        if (done) break
        if (!value?.length) continue
        if (writeErr) throw writeErr
        hash.update(value)
        downloadedBytes += value.length
        if (downloadedBytes > expectedBytes) {
          throw Error('安装包大小超出发布声明，已终止下载')
        }
        if (!writer.write(value)) {
          await new Promise<void>((resDrain, rejDrain) => {
            const onDrain = () => {
              writer?.off('error', onErr)
              resDrain()
            }
            const onErr = (err: Error) => {
              writer?.off('drain', onDrain)
              rejDrain(err)
            }
            writer!.once('drain', onDrain)
            writer!.once('error', onErr)
          })
        }
        const now = Date.now()
        if (now - lastEmit >= 120) {
          lastEmit = now
          this.setState({
            status: 'downloading',
            downloadedBytes,
            totalBytes: expectedBytes,
            progress: Math.min(0.99, downloadedBytes / expectedBytes),
          })
        }
      }

      await new Promise<void>((resEnd, rejEnd) => {
        if (writeErr) return rejEnd(writeErr)
        writer!.once('error', rejEnd)
        writer!.end(() => resEnd())
      })
      writer = undefined

      if (downloadedBytes !== expectedBytes) {
        throw Error(`安装包下载不完整（已下载 ${downloadedBytes} 字节，预期 ${expectedBytes} 字节）`)
      }

      this.setState({
        status: 'verifying',
        downloadedBytes,
        totalBytes: expectedBytes,
        progress: 1,
      })

      // Mandatory SHA-256 verification against GitHub release SHA256SUMS.txt
      const actualHash = hash.digest('hex').toLowerCase()
      const verifySignal = AbortSignal.any([controller.signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)])
      const sumRes = await this.fetchFn(frozen.checksumUrl, {
        headers: { 'User-Agent': `LumiaCut/${this.state.currentVersion}` },
        redirect: 'follow',
        signal: verifySignal,
      })
      if (!sumRes.ok) {
        throw Error(`无法获取 SHA256SUMS.txt（HTTP ${sumRes.status}），已拒绝安装`)
      }
      if (sumRes.url) this.assertTrustedDownloadUrl(sumRes.url, '校验清单重定向')
      const sumText = await sumRes.text()
      const expectedHash = parseSha256Sums(sumText, frozen.assetName)
      if (!expectedHash) {
        throw Error('SHA256SUMS.txt 中缺少当前安装包的校验哈希，已拒绝安装')
      }
      if (expectedHash !== actualHash) {
        throw Error('安装包 SHA-256 校验失败，已终止升级')
      }

      await rm(finalPath, { force: true }).catch(() => {})
      await rename(partPath, finalPath)
      const resolvedFinal = resolve(finalPath)
      this.target = frozen
      this.verified = {
        path: resolvedFinal,
        sha256: expectedHash,
        bytes: downloadedBytes,
        version: frozen.latestVersion,
        assetName: frozen.assetName,
        releaseName: frozen.releaseName,
        releaseNotes: frozen.releaseNotes,
        releaseUrl: frozen.releaseUrl,
      }
      return this.setState({
        status: 'ready',
        latestVersion: frozen.latestVersion,
        releaseName: frozen.releaseName,
        releaseNotes: frozen.releaseNotes,
        releaseUrl: frozen.releaseUrl,
        assetName: frozen.assetName,
        assetSize: frozen.assetSize,
        installerPath: resolvedFinal,
        progress: 1,
        downloadedBytes,
        totalBytes: expectedBytes,
        error: undefined,
      })
    } catch (error) {
      if (writer) writer.destroy()
      await rm(partPath, { force: true }).catch(() => {})
      if (controller.signal.aborted && !timedOut) {
        return this.setState({
          status: 'available',
          latestVersion: frozen.latestVersion,
          releaseName: frozen.releaseName,
          releaseNotes: frozen.releaseNotes,
          releaseUrl: frozen.releaseUrl,
          assetName: frozen.assetName,
          assetSize: frozen.assetSize,
          progress: 0,
          downloadedBytes: 0,
          totalBytes: frozen.assetSize,
          installerPath: undefined,
          error: undefined,
        })
      }
      const msg = timedOut
        ? '下载连接超时，请检查网络或代理后重试'
        : error instanceof Error
          ? error.message
          : String(error)
      return this.setState({
        status: 'error',
        latestVersion: frozen.latestVersion,
        releaseName: frozen.releaseName,
        releaseNotes: frozen.releaseNotes,
        releaseUrl: frozen.releaseUrl,
        assetName: frozen.assetName,
        assetSize: frozen.assetSize,
        installerPath: undefined,
        error: '下载更新失败：' + msg.slice(0, 180),
      })
    } finally {
      if (stallTimer) clearTimeout(stallTimer)
      if (this.downloadAbort === controller) this.downloadAbort = undefined
    }
  }

  cancel(): UpdateState {
    if (this.downloadAbort) {
      this.downloadAbort.abort()
      this.downloadAbort = undefined
    }
    return this.getState()
  }

  async install(): Promise<void> {
    if (this.installing) {
      throw Error('正在准备安装更新，请勿重复操作')
    }
    if (this.pendingDownload) {
      throw Error('安装包仍在下载中，请等待校验完成')
    }
    const verified = this.verified
    const installerPath = this.state.installerPath
    if (
      this.state.status !== 'ready' ||
      !installerPath ||
      !verified ||
      verified.version !== this.state.latestVersion
    ) {
      throw Error('尚未完成当前版本安装包的下载与完整性校验')
    }
    const resolvedPath = resolve(installerPath)
    if (resolvedPath !== verified.path || !this.isInsideTempDir(resolvedPath)) {
      throw Error('安装包路径不在受信任的临时更新目录中')
    }

    this.installing = true
    this.phaseSeq++
    this.setState({ status: 'installing', error: undefined })
    let prepared = false
    let spawned = false
    let integrityFailed = false
    try {
      const info = await stat(resolvedPath).catch(() => null)
      if (!info?.isFile() || info.size !== verified.bytes || verified.bytes <= 0) {
        integrityFailed = true
        this.verified = undefined
        this.setState({
          status: 'error',
          installerPath: undefined,
          error: '安装包文件已变更或损坏，请重新下载',
        })
        throw Error('安装包文件已变更或损坏，请重新下载')
      }
      // Re-verify on-disk SHA-256 right before launching installer
      const disk = await hashFileSha256(resolvedPath)
      if (disk.bytes !== verified.bytes || disk.sha256 !== verified.sha256) {
        integrityFailed = true
        this.verified = undefined
        await rm(resolvedPath, { force: true }).catch(() => {})
        this.setState({
          status: 'error',
          installerPath: undefined,
          error: '启动前二次 SHA-256 校验失败，已清理损坏安装包',
        })
        throw Error('启动前二次 SHA-256 校验失败，已清理损坏安装包')
      }

      // Complete full application save & flush handshake BEFORE spawning installer (reversible on failure).
      await this.onPrepareQuit?.()
      prepared = true

      await this.spawnInstaller(resolvedPath, [
        '/SP-',
        '/SILENT',
        '/NORESTART',
        '/CLOSEAPPLICATIONS',
        '/LUMIARELAUNCH=1',
      ])
      spawned = true
      await this.onFinalizeQuit?.()
    } finally {
      if (!spawned) {
        this.installing = false
        if (prepared) {
          await this.onAbortQuit?.()
        }
        if (!integrityFailed && this.verified && this.getState().status === 'installing') {
          this.setState({ status: 'ready', error: undefined })
        }
      }
    }
  }
}
