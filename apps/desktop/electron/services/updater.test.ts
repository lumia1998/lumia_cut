import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  AppUpdater,
  UpgradeSaveCoordinator,
  compareVersions,
  parseSha256Sums,
  selectWindowsAssets,
} from './updater'

describe('updater pure helpers', () => {
  test('compareVersions handles leading v, 3-part and 4-part semver, and prereleases', () => {
    expect(compareVersions('v0.0.2', '0.0.1')).toBe(1)
    expect(compareVersions('0.0.1', 'v0.0.1')).toBe(0)
    expect(compareVersions('0.0.1', '0.0.2')).toBe(-1)
    expect(compareVersions('1.2.3.5', '1.2.3.4')).toBe(1)
    expect(compareVersions('1.2.3.4', '1.2.3.4')).toBe(0)
    expect(compareVersions('0.1.0', '0.1.0-beta.1')).toBe(1)
    expect(compareVersions('0.1.0-beta.2', '0.1.0-beta.1')).toBe(1)
    expect(compareVersions('1.0.0', '0.9.9')).toBe(1)
  })

  test('parseSha256Sums matches exact installer filename', () => {
    const hash = 'a'.repeat(64)
    const content = `${hash}  LumiaCut-0.0.2-win-x64-Setup.exe\n`
    expect(parseSha256Sums(content, 'LumiaCut-0.0.2-win-x64-Setup.exe')).toBe(hash)
    expect(parseSha256Sums(content, 'other.exe')).toBeUndefined()
  })

  test('selectWindowsAssets strictly matches official LumiaCut setup exe and rejects arbitrary .exe', () => {
    const ok = selectWindowsAssets(
      [
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://x/sums', size: 100 },
        { name: 'LumiaCut-0.0.2-win-x64-Setup.exe', browser_download_url: 'https://x/setup.exe', size: 1024 },
      ],
      '0.0.2',
    )
    expect(ok.installer?.name).toBe('LumiaCut-0.0.2-win-x64-Setup.exe')
    expect(ok.checksums?.name).toBe('SHA256SUMS.txt')

    const arbitrary = selectWindowsAssets(
      [{ name: 'random-tool.exe', browser_download_url: 'https://x/random.exe', size: 1024 }],
      '0.0.2',
    )
    expect(arbitrary.installer).toBeUndefined()

    const mismatchedVersion = selectWindowsAssets(
      [
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://x/sums', size: 100 },
        { name: 'LumiaCut-1.0.0-win-x64-Setup.exe', browser_download_url: 'https://x/v1.exe', size: 1024 },
      ],
      '2.0.0',
    )
    expect(mismatchedVersion.installer).toBeUndefined()
  })
})

describe('AppUpdater GitHub release check, strict SHA-256 verification and safe install', () => {
  const dirs: string[] = []
  afterEach(async () => {
    while (dirs.length) {
      await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  test('enforces mandatory SHA256SUMS, exact byte size, on-disk re-hash, and safe save->spawn->quit order', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-updater-'))
    dirs.push(dir)

    const installerBytes = Buffer.from('MZ-mock-lumiacut-installer-binary-payload-v0.0.2')
    const validSha = createHash('sha256').update(installerBytes).digest('hex')
    let includeChecksumAsset = true
    let checksumMode: 'valid' | 'tampered' | 'malformed' | 'http503' = 'valid'
    let serveTruncatedBytes = false
    let releaseListOnlyPrerelease = false

    const server = createServer((req, res) => {
      const url = req.url ?? ''
      const host = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      if (url === '/repos/lumia1998/lumia_cut/releases/latest') {
        if (releaseListOnlyPrerelease) {
          res.writeHead(404)
          res.end()
          return
        }
        const assets = [
          {
            name: 'LumiaCut-0.0.2-win-x64-Setup.exe',
            browser_download_url: `${host}/download/LumiaCut-0.0.2-win-x64-Setup.exe`,
            size: installerBytes.length,
          },
          ...(includeChecksumAsset
            ? [{ name: 'SHA256SUMS.txt', browser_download_url: `${host}/download/SHA256SUMS.txt`, size: 100 }]
            : []),
        ]
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            tag_name: 'v0.0.2',
            name: 'LumiaCut v0.0.2',
            body: '### 新特性\n- 多模态 AI 审美高光\n- 自动升级',
            html_url: 'https://github.com/lumia1998/lumia_cut/releases/tag/v0.0.2',
            assets,
          }),
        )
        return
      }
      if (url.startsWith('/repos/lumia1998/lumia_cut/releases?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([{ tag_name: 'v0.0.3-beta.1', prerelease: true, draft: false, assets: [] }]))
        return
      }
      if (url === '/download/LumiaCut-0.0.2-win-x64-Setup.exe') {
        const body = serveTruncatedBytes ? Buffer.from('MZ!') : installerBytes
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(body.length),
        })
        res.end(body)
        return
      }
      if (url === '/download/SHA256SUMS.txt') {
        if (checksumMode === 'http503') {
          res.writeHead(503)
          res.end('Service Unavailable')
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        if (checksumMode === 'malformed') {
          res.end('not-a-valid-sha256-manifest\n')
          return
        }
        const hash = checksumMode === 'tampered' ? '0'.repeat(64) : validSha
        res.end(`${hash}  LumiaCut-0.0.2-win-x64-Setup.exe\n`)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

    try {
      // 1) Missing SHA256SUMS.txt is refused at check time
      includeChecksumAsset = false
      const noSums = new AppUpdater({ currentVersion: '0.0.1', apiBaseUrl: baseUrl, tempDir: dir })
      const missingRes = await noSums.check(false)
      expect(missingRes.status).toBe('error')
      expect(missingRes.error).toContain('SHA256SUMS.txt')

      // 2) Valid release check
      includeChecksumAsset = true
      const spawned: { path: string; args: string[] }[] = []
      const order: string[] = []
      const updater = new AppUpdater({
        currentVersion: '0.0.1',
        apiBaseUrl: baseUrl,
        tempDir: dir,
        onPrepareQuit: () => {
          order.push('prepare')
        },
        spawnInstaller: (path, args) => {
          order.push('spawn')
          spawned.push({ path, args })
        },
        onFinalizeQuit: () => {
          order.push('quit')
        },
      })
      const checked = await updater.check(false)
      expect(checked.status).toBe('available')

      // 3) Truncated download size is rejected
      serveTruncatedBytes = true
      expect((await updater.download()).status).toBe('error')
      serveTruncatedBytes = false

      // 4) Malformed SHA256SUMS.txt is rejected
      checksumMode = 'malformed'
      expect((await updater.download()).status).toBe('error')

      // 5) HTTP 503 on SHA256SUMS.txt is rejected
      checksumMode = 'http503'
      expect((await updater.download()).status).toBe('error')

      // 6) Mismatched hash is rejected
      checksumMode = 'tampered'
      const tamperedRes = await updater.download()
      expect(tamperedRes.status).toBe('error')
      expect(tamperedRes.error).toContain('SHA-256')

      // 7) Valid download succeeds
      checksumMode = 'valid'
      const ready = await updater.download()
      expect(ready.status).toBe('ready')
      expect((await readFile(ready.installerPath!)).equals(installerBytes)).toBe(true)

      // 8) Tampering on disk AFTER ready is caught by install() before spawn!
      const badByteCopy = Buffer.from(installerBytes)
      badByteCopy[0] ^= 0xff
      await writeFile(ready.installerPath!, badByteCopy)
      await expect(updater.install()).rejects.toThrow(/二次 SHA-256/)
      expect(spawned).toHaveLength(0)

      // 9) Re-download clean installer and verify save -> spawn -> quit order + exact Inno args
      const readyAgain = await updater.download()
      expect(readyAgain.status).toBe('ready')
      await updater.install()
      expect(order).toEqual(['prepare', 'spawn', 'quit'])
      expect(spawned).toHaveLength(1)
      expect(spawned[0].args).toEqual(['/SP-', '/SILENT', '/NORESTART', '/CLOSEAPPLICATIONS', '/LUMIARELAUNCH=1'])

      // 10) Failed prepareQuit or failed spawn never calls onFinalizeQuit
      const finalizeSpy = vi.fn()
      const failSaveUpdater = new AppUpdater({
        currentVersion: '0.0.1',
        apiBaseUrl: baseUrl,
        tempDir: dir,
        onPrepareQuit: () => {
          throw Error('保存失败')
        },
        spawnInstaller: () => {
          throw Error('should not spawn')
        },
        onFinalizeQuit: finalizeSpy,
      })
      await failSaveUpdater.download()
      await expect(failSaveUpdater.install()).rejects.toThrow(/保存失败/)
      expect(finalizeSpy).not.toHaveBeenCalled()

      const failSpawnUpdater = new AppUpdater({
        currentVersion: '0.0.1',
        apiBaseUrl: baseUrl,
        tempDir: dir,
        onPrepareQuit: () => {},
        spawnInstaller: () => {
          throw Error('EACCES spawn failed')
        },
        onFinalizeQuit: finalizeSpy,
      })
      await failSpawnUpdater.download()
      await expect(failSpawnUpdater.install()).rejects.toThrow(/EACCES/)
      expect(finalizeSpy).not.toHaveBeenCalled()

      // 11) 404 fallback skips prereleases
      releaseListOnlyPrerelease = true
      const preCheck = new AppUpdater({ currentVersion: '0.0.1', apiBaseUrl: baseUrl, tempDir: dir })
      expect((await preCheck.check(false)).status).toBe('up-to-date')
    } finally {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections()
      })
    }
  })

  test('rejects version-mismatched assets, zero asset size, concurrent install, and check/download races', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-updater-race-'))
    dirs.push(dir)

    const bytesV2 = Buffer.from('MZ-installer-payload-v0.0.2-exact')
    const shaV2 = createHash('sha256').update(bytesV2).digest('hex')
    const bytesV3 = Buffer.from('MZ-installer-payload-v0.0.3-newer-release')
    const shaV3 = createHash('sha256').update(bytesV3).digest('hex')

    let mode: 'v2' | 'v3' | 'mismatch' | 'zero-size' = 'v2'
    let releaseDelayMs = 0
    let downloadDelayMs = 0

    const server = createServer(async (req, res) => {
      const url = req.url ?? ''
      const host = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      if (url === '/repos/lumia1998/lumia_cut/releases/latest') {
        if (releaseDelayMs > 0) await new Promise((r) => setTimeout(r, releaseDelayMs))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (mode === 'mismatch') {
          res.end(
            JSON.stringify({
              tag_name: 'v2.0.0',
              assets: [
                { name: 'LumiaCut-1.0.0-win-x64-Setup.exe', browser_download_url: `${host}/v2.exe`, size: bytesV2.length },
                { name: 'SHA256SUMS.txt', browser_download_url: `${host}/sums-v2`, size: 96 },
              ],
            }),
          )
          return
        }
        if (mode === 'zero-size') {
          res.end(
            JSON.stringify({
              tag_name: 'v0.0.2',
              assets: [
                { name: 'LumiaCut-0.0.2-win-x64-Setup.exe', browser_download_url: `${host}/v2.exe`, size: 0 },
                { name: 'SHA256SUMS.txt', browser_download_url: `${host}/sums-v2`, size: 96 },
              ],
            }),
          )
          return
        }
        const ver = mode === 'v3' ? '0.0.3' : '0.0.2'
        const size = mode === 'v3' ? bytesV3.length : bytesV2.length
        const dlPath = mode === 'v3' ? '/v3.exe' : '/v2.exe'
        const sumPath = mode === 'v3' ? '/sums-v3' : '/sums-v2'
        res.end(
          JSON.stringify({
            tag_name: `v${ver}`,
            name: `LumiaCut v${ver}`,
            body: `Release notes for ${ver}`,
            html_url: `https://github.com/lumia1998/lumia_cut/releases/tag/v${ver}`,
            assets: [
              { name: `LumiaCut-${ver}-win-x64-Setup.exe`, browser_download_url: `${host}${dlPath}`, size },
              { name: 'SHA256SUMS.txt', browser_download_url: `${host}${sumPath}`, size: 96 },
            ],
          }),
        )
        return
      }
      if (url === '/v2.exe') {
        if (downloadDelayMs > 0) await new Promise((r) => setTimeout(r, downloadDelayMs))
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytesV2.length) })
        res.end(bytesV2)
        return
      }
      if (url === '/v3.exe') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytesV3.length) })
        res.end(bytesV3)
        return
      }
      if (url === '/sums-v2') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end(`${shaV2}  LumiaCut-0.0.2-win-x64-Setup.exe\n`)
        return
      }
      if (url === '/sums-v3') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end(`${shaV3}  LumiaCut-0.0.3-win-x64-Setup.exe\n`)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

    try {
      // 1) Release tag v2.0.0 with only v1.0.0 exe is rejected
      mode = 'mismatch'
      const mismatchUpdater = new AppUpdater({ currentVersion: '0.0.1', apiBaseUrl: baseUrl, tempDir: dir })
      const mismatchState = await mismatchUpdater.check(false)
      expect(mismatchState.status).toBe('error')
      expect(mismatchState.error).toContain('版本匹配')

      // 2) Zero asset size is rejected
      mode = 'zero-size'
      const zeroUpdater = new AppUpdater({ currentVersion: '0.0.1', apiBaseUrl: baseUrl, tempDir: dir })
      const zeroState = await zeroUpdater.check(false)
      expect(zeroState.status).toBe('error')
      expect(zeroState.error).toContain('大小无效')

      // 3) Cross-phase race: background check returns v3 while download finishes v2 -> state stays coherent on v2!
      mode = 'v2'
      const raceUpdater = new AppUpdater({ currentVersion: '0.0.1', apiBaseUrl: baseUrl, tempDir: dir })
      expect((await raceUpdater.check(false)).latestVersion).toBe('0.0.2')

      mode = 'v3'
      releaseDelayMs = 80
      downloadDelayMs = 140
      const bgCheckPromise = raceUpdater.check(true)
      // Start downloading v2 while bgCheckPromise is still in-flight!
      const dlPromise = raceUpdater.download()
      await bgCheckPromise
      const readyState = await dlPromise
      expect(readyState.status).toBe('ready')
      expect(readyState.latestVersion).toBe('0.0.2')
      expect(readyState.assetName).toBe('LumiaCut-0.0.2-win-x64-Setup.exe')
      expect(readyState.installerPath).toContain('LumiaCut-0.0.2-win-x64-Setup.exe')

      // 4) Re-checking while ready on same version preserves verified ready installer
      mode = 'v2'
      releaseDelayMs = 0
      downloadDelayMs = 0
      const sameCheck = await raceUpdater.check(false)
      expect(sameCheck.status).toBe('ready')
      expect(sameCheck.installerPath).toBe(readyState.installerPath)

      // 5) Re-checking when server actually upgrades to v3 invalidates old ready & switches cleanly to available v3
      mode = 'v3'
      const newerCheck = await raceUpdater.check(false)
      expect(newerCheck.status).toBe('available')
      expect(newerCheck.latestVersion).toBe('0.0.3')
      expect(newerCheck.installerPath).toBeUndefined()

      // 6) Global install lock rejects concurrent install() calls and spawns only once
      const spawnSpy = vi.fn()
      let releasePrepare!: () => void
      let enteredPrepare!: () => void
      const prepareEntered = new Promise<void>((res) => {
        enteredPrepare = res
      })
      const lockUpdater = new AppUpdater({
        currentVersion: '0.0.1',
        apiBaseUrl: baseUrl,
        tempDir: dir,
        onPrepareQuit: () =>
          new Promise<void>((res) => {
            releasePrepare = res
            enteredPrepare()
          }),
        spawnInstaller: spawnSpy,
        onFinalizeQuit: () => {},
      })
      expect((await lockUpdater.download()).status).toBe('ready')
      const firstInstall = lockUpdater.install()
      await prepareEntered
      await expect(lockUpdater.install()).rejects.toThrow(/请勿重复/)
      releasePrepare()
      await firstInstall
      expect(spawnSpy).toHaveBeenCalledTimes(1)
    } finally {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections()
      })
    }
  })

  test('UpgradeSaveCoordinator rejects unready window, aborts on renderer exit or timeout, and preserves live session if spawn fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-updater-handshake-'))
    dirs.push(dir)

    // 1) Window not ready -> rejects immediately without setting closing
    let windowReady = false
    let closing = false
    const coord = new UpgradeSaveCoordinator({
      isWindowReady: () => windowReady,
      isClosing: () => closing,
      setClosing: (v) => {
        closing = v
      },
      requestFinalSave: async () => {},
      timeoutMs: 60,
    })
    await expect(coord.prepare()).rejects.toThrow(/未就绪/)
    expect(closing).toBe(false)

    // 2) Renderer exits while awaiting closeReady -> rejects cleanly, resets closing, ignores stale reply
    windowReady = true
    const pAbort = coord.prepare()
    await new Promise((r) => setTimeout(r, 5))
    const abortedToken = coord.activeToken
    expect(abortedToken).toBeTruthy()
    expect(closing).toBe(true)
    expect(coord.abort('渲染进程已退出')).toBe(true)
    await expect(pAbort).rejects.toThrow(/渲染进程已退出/)
    expect(closing).toBe(false)
    expect(coord.complete(true, abortedToken)).toBe('none')

    // 3) Timeout awaiting closeReady -> rejects & resets closing
    const pTimeout = coord.prepare()
    await expect(pTimeout).rejects.toThrow(/超时/)
    expect(closing).toBe(false)

    // 4) End-to-end token isolation & IPC re-entrancy with real AppUpdater
    const installerBytes = Buffer.from('MZ-handshake-test-payload')
    const validSha = createHash('sha256').update(installerBytes).digest('hex')
    const server = createServer((req, res) => {
      const host = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      if (req.url === '/repos/lumia1998/lumia_cut/releases/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            tag_name: 'v0.0.2',
            assets: [
              { name: 'LumiaCut-0.0.2-win-x64-Setup.exe', browser_download_url: `${host}/setup.exe`, size: installerBytes.length },
              { name: 'SHA256SUMS.txt', browser_download_url: `${host}/sums.txt`, size: 96 },
            ],
          }),
        )
        return
      }
      if (req.url === '/setup.exe') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(installerBytes.length) })
        res.end(installerBytes)
        return
      }
      if (req.url === '/sums.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end(`${validSha}  LumiaCut-0.0.2-win-x64-Setup.exe\n`)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

    try {
      // 4a) Interleaved retry: Upgrade A times out -> Upgrade B starts -> A's late closeReady(true, tokenA) is IGNORED (spawnCount === 0!) -> B fails save cleanly
      const sentTokens: string[] = []
      let onTokenSent: ((token: string) => void) | undefined
      const nextToken = () =>
        new Promise<string>((res) => {
          onTokenSent = res
        })
      const interleaveCoord = new UpgradeSaveCoordinator({
        isWindowReady: () => windowReady,
        isClosing: () => closing,
        setClosing: (v) => {
          closing = v
        },
        requestFinalSave: async (token) => {
          sentTokens.push(token)
          onTokenSent?.(token)
        },
        timeoutMs: 90,
      })
      const interleaveSpawn = vi.fn()
      const interleaveUpdater = new AppUpdater({
        currentVersion: '0.0.1',
        apiBaseUrl: baseUrl,
        tempDir: dir,
        onPrepareQuit: () => interleaveCoord.prepare(),
        onAbortQuit: () => {
          closing = false
        },
        spawnInstaller: interleaveSpawn,
        onFinalizeQuit: () => {},
      })
      await interleaveUpdater.download()

      // Upgrade A times out
      await expect(interleaveUpdater.install()).rejects.toThrow(/超时/)
      expect(sentTokens).toHaveLength(1)
      const tokenA = sentTokens[0]
      expect(closing).toBe(false)
      expect(interleaveUpdater.getState().status).toBe('ready')

      // Immediately start Upgrade B and wait deterministically for tokenB
      const waitForB = nextToken()
      const upgradeB = interleaveUpdater.install()
      const tokenB = await waitForB
      expect(sentTokens).toHaveLength(2)
      expect(tokenB).not.toBe(tokenA)
      expect(interleaveUpdater.getState().status).toBe('installing')

      // Late closeReady(true, tokenA) arrives while B is waiting -> MUST be rejected as stale, spawn count stays 0!
      expect(interleaveCoord.complete(true, tokenA)).toBe('stale')
      expect(interleaveCoord.complete(true)).toBe('stale')
      await Promise.resolve()
      expect(interleaveSpawn).toHaveBeenCalledTimes(0)

      // B's own save fails -> B rejects cleanly, spawn count still 0!
      expect(interleaveCoord.complete(false, tokenB)).toBe('matched')
      await expect(upgradeB).rejects.toThrow(/未能保存/)
      expect(interleaveSpawn).toHaveBeenCalledTimes(0)
      expect(closing).toBe(false)
      expect(interleaveUpdater.getState().status).toBe('ready')

      // 4b) IPC re-entrancy: duplicate install() rejected while A waits MUST NOT clear closing or break A's handshake!
      let onReentrantToken: ((token: string) => void) | undefined
      const waitReentrantToken = () =>
        new Promise<string>((res) => {
          onReentrantToken = res
        })
      let studioClosed = false
      const abortQuitSpy = vi.fn(() => {
        closing = false
      })
      const reentrantCoord = new UpgradeSaveCoordinator({
        isWindowReady: () => windowReady,
        isClosing: () => closing,
        setClosing: (v) => {
          closing = v
        },
        requestFinalSave: async (token) => {
          onReentrantToken?.(token)
        },
        timeoutMs: 1500,
      })
      let shouldFailSpawn = true
      const reentrantSpawn = vi.fn(() => {
        if (shouldFailSpawn) throw Error('EACCES')
      })
      const updater = new AppUpdater({
        currentVersion: '0.0.1',
        apiBaseUrl: baseUrl,
        tempDir: dir,
        onPrepareQuit: () => reentrantCoord.prepare(),
        onAbortQuit: abortQuitSpy,
        spawnInstaller: reentrantSpawn,
        onFinalizeQuit: () => {
          studioClosed = true
        },
      })
      await updater.download()

      const waitA = waitReentrantToken()
      const firstRun = updater.install()
      const tokenForA = await waitA
      expect(closing).toBe(true)
      expect(updater.getState().status).toBe('installing')
      expect(tokenForA).toBeTruthy()

      // Duplicate concurrent install() is rejected AND MUST NOT reset closing or call onAbortQuit!
      await expect(updater.install()).rejects.toThrow(/请勿重复/)
      expect(closing).toBe(true)
      expect(abortQuitSpy).not.toHaveBeenCalled()
      expect(updater.getState().status).toBe('installing')

      // Complete A's save -> spawn fails (EACCES) -> onAbortQuit resets closing, studio stays alive, status returns to ready
      expect(reentrantCoord.complete(true, tokenForA)).toBe('matched')
      await expect(firstRun).rejects.toThrow(/EACCES/)
      expect(abortQuitSpy).toHaveBeenCalledTimes(1)
      expect(closing).toBe(false)
      expect(studioClosed).toBe(false)
      expect(updater.getState().status).toBe('ready')

      // Retry succeeds and THEN closes studio cleanly
      shouldFailSpawn = false
      const waitRetry = waitReentrantToken()
      const retryRun = updater.install()
      const tokenForRetry = await waitRetry
      expect(reentrantCoord.complete(true, tokenForRetry)).toBe('matched')
      await retryRun
      expect(reentrantSpawn).toHaveBeenCalledTimes(2)
      expect(studioClosed).toBe(true)
    } finally {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections()
      })
    }
  })
})
