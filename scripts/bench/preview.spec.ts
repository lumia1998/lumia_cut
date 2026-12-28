import { test, expect } from '@playwright/test'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { readdir, stat, writeFile } from 'node:fs/promises'
import {
  button,
  fixtures,
  launch,
  loadAssets,
  media,
  selectOutput,
  verifyExport,
} from '../../tests/helpers'

async function bytes(dir: string): Promise<number> {
  const files = await readdir(dir, { recursive: true, withFileTypes: true })
  const sizes = await Promise.all(
    files
      .filter((f) => f.isFile())
      .map((f) =>
        stat(join(f.parentPath, f.name))
          .then((s) => s.size)
          .catch(() => 0),
      ),
  )
  return sizes.reduce((a, b) => a + b, 0)
}
function hardware() {
  const script = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
  $device = [ordered]@{
    cpu = (Get-CimInstance Win32_Processor).Name
    os = (Get-CimInstance Win32_OperatingSystem).Caption
    ram = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory
    gpu = @(Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,CurrentRefreshRate)
  }
  $device | ConvertTo-Json -Compress`
  return JSON.parse(
    execFileSync('pwsh', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000,
    }),
  )
}
async function gpuUsage(pid: number) {
  if (!Number.isInteger(pid)) throw Error('找不到 GPU 进程')
  const script = `$procFilter = 'pid_${pid}_*'
  $engines = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine |
    Where-Object { $_.Name -like $procFilter -and $_.UtilizationPercentage -gt 0 } |
    Select-Object Name,UtilizationPercentage)
  $memory = (Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory |
    Where-Object { $_.Name -like $procFilter } | Measure-Object -Property DedicatedUsage -Sum).Sum
  @{engines=$engines;dedicatedBytes=$memory} | ConvertTo-Json -Compress`
  const result = await promisify(execFile)('pwsh', ['-NoProfile', '-Command', script], {
    timeout: 18000,
    windowsHide: true,
  })
  return JSON.parse(result.stdout)
}
const motion = process.env.LUMIA_FX_BENCH === '1'
for (const height of motion ? [1080] : [1080, 720]) {
  test(height + (motion ? 'p60 HyperFrames preview and hardware export' : 'p60 preview and hardware export'), async ({}, info) => {
    const dir = info.outputPath('assets')
    const [video, , audio] = await fixtures(dir, 12, height)
    const device = hardware()
    const profile = join(dir, 'profile')
    const start = Date.now()
    const uncapped = process.env.LUMIA_UNCAPPED === '1'
    const { app, page } = await launch(
      profile,
      uncapped ? ['--disable-frame-rate-limit', '--disable-gpu-vsync'] : [],
    )
    try {
      const startupMs = Date.now() - start
      const display = await app.evaluate(({ screen, BrowserWindow, app }) => {
        const win = BrowserWindow.getAllWindows()[0]
        const display = screen.getDisplayMatching(win.getBounds())
        return { rate: display.displayFrequency, bounds: display.bounds, gpu: app.getGPUFeatureStatus() }
      })
      const targetFps = uncapped ? 60 : Math.min(60, display.rate || 60)
      await button(page, '项目设置').click()
      await page.getByLabel('画布比例与分辨率').selectOption('16:9-' + height)
      await page.getByLabel('新导入素材的代理').selectOption(String(height))
      await page.getByLabel('帧率').selectOption('60')
      await button(page, '保存设置').click()
      await loadAssets(app, page, [video, audio])
      await button(page, '添加 测试 片段.mp4').click()
      await button(page, '添加 静音.wav').click()
      await button(page, '添加文字').click()
      await page.getByLabel('时间线缩放').fill('55')
      const rect = await page.locator('.clip.text').boundingBox()
      if (!rect) throw Error('未找到文字片段')
      await page.mouse.move(rect.x + rect.width - 3, rect.y + 10)
      await page.mouse.down()
      await page.mouse.move(rect.x + 55 * 12 - 3, rect.y + 10, { steps: 10 })
      await page.mouse.up()
      await expect(page.locator('.clip.text')).toHaveCSS('width', '660px')
      if (motion) {
        await page.getByLabel('文字动效').selectOption('slide')
        await page.getByLabel('入场',{exact:true}).fill('3000')
        await page.getByLabel('退场',{exact:true}).fill('3000')
        await expect(page.locator('hyperframes-player')).toHaveJSProperty('ready',true,{timeout:15000})
      }
      await expect(page.locator('video')).toHaveJSProperty('readyState', 4)
      const gpuPid = await app.evaluate(({ app }) => app.getAppMetrics().find((m) => m.type === 'GPU')!.pid)
      const [gpu, stats] = await Promise.all([
        gpuUsage(gpuPid),
        page.evaluate(async () => {
          const player = document.querySelector('video')!
          const start = performance.now()
          const first = new Promise<number>((resolve) =>
            player.requestVideoFrameCallback((now) => resolve(now - start)),
          )
          document.querySelector<HTMLButtonElement>('.play')!.click()
          const latencyMs = await first
          await new Promise((resolve) => setTimeout(resolve, 250))
          const samples: number[] = []
          const quality = player.getVideoPlaybackQuality()
          const from = performance.now()
          let last = from
          const mediaStart = player.currentTime
          let displayed: number | undefined
          let frames = 0
          const fps = await new Promise<number>((resolve, reject) => {
            const timeout = setTimeout(() => reject(Error('预览未能持续出帧')), 13500)
            const collect: VideoFrameRequestCallback = (now, meta) => {
              displayed ??= meta.presentedFrames - 1
              const count = meta.presentedFrames - displayed
              if (now - last >= 990) {
                samples.push(((count - frames) * 1000) / (now - last))
                last = now
                frames = count
              }
              if (now - from >= 10500) {
                clearTimeout(timeout)
                resolve((count * 1000) / (now - from))
              } else player.requestVideoFrameCallback(collect)
            }
            player.requestVideoFrameCallback(collect)
          })
          const final = player.getVideoPlaybackQuality()
          const decoded = final.totalVideoFrames - quality.totalVideoFrames
          const dropped = final.droppedVideoFrames - quality.droppedVideoFrames
          const mediaRate = (player.currentTime - mediaStart) * 1000 / (performance.now() - from)
          document.querySelector<HTMLButtonElement>('.play')!.click()
          return { fps, latencyMs, samples, decoded, dropped, dropRate: dropped / decoded, mediaRate }
        }),
      ])
      const resources = await app.evaluate(({ app }) =>
        app
          .getAppMetrics()
          .map((m) => ({
            type: m.type,
            pid: m.pid,
            cpu: m.cpu.percentCPUUsage,
            memoryKB: m.memory.workingSetSize,
          })),
      )
      const output = join(dir, 'benchmark.mp4')
      await selectOutput(app, output)
      await button(page, '导出').click()
      const begin = Date.now()
      await button(page, '开始导出').click()
      await verifyExport(page)
      const exportMs = Date.now() - begin
      const probe = JSON.parse(
        media(
          [
            '-show_entries',
            'stream=codec_type,codec_name,width,height,duration,nb_frames,avg_frame_rate:stream_tags=encoder',
            '-of',
            'json',
            output,
          ],
          'ffprobe',
        ),
      )
      const report = {
        motion,
        device,
        display,
        uncapped,
        targetFps,
        gpu,
        ffmpeg: media(['-version']).split('\n')[0],
        height,
        startupMs,
        stats,
        resources,
        exportMs,
        exportSpeed: 12000 / exportMs,
        probe,
        cacheBytes: await bytes(join(profile, 'lumiacut', 'projects')),
      }
      console.log({ height, uncapped, rate: display.rate, stats, exportMs })
      await writeFile(info.outputPath('report.json'), JSON.stringify(report, null, 2))
      expect(stats.mediaRate).toBeCloseTo(1, 1)
      expect(stats.fps).toBeGreaterThanOrEqual(targetFps - 1)
      expect(stats.samples.length).toBeGreaterThanOrEqual(9)
      expect(Math.min(...stats.samples)).toBeGreaterThanOrEqual(targetFps * 55 / 60)
      expect(probe.streams).toContainEqual(expect.objectContaining({
        codec_type: 'video', height, nb_frames: '720', avg_frame_rate: '60/1',
      }))
    } finally {
      await app.close()
    }
  })
}
