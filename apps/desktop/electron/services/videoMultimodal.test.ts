import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { SECOND, type AssistantSettings } from '@lumia/core-schema'
import { MediaTools } from './tools'
import { Online } from './online'
import { Links } from './links'
import { Skills } from './skills'
import { StudioMedia } from './studioMedia'
import type { Sidecar } from './sidecar'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  },
  dialog: {},
}))
import {
  analyzeClipWithMultimodal,
  analyzeVideoAesthetics,
  buildTimestampedStoryboards,
  extractJsonObject,
  prepareNativeVideoPayload,
  snapHighlightsToCuts,
  videoEncodingProfile,
  type AestheticHighlight,
} from './videoMultimodal'

const repoRoot = resolve(__dirname, '../../../..')
const tools = new MediaTools(join(repoRoot, 'vendor', 'bin'))
const bundledFont = join(repoRoot, 'apps', 'desktop', 'assets', 'fonts', 'oppo-sans', 'OPPO Sans 4.0.ttf')

async function makeFixtureVideo(dir: string, durationSec = 10, withAudio = true) {
  const out = join(dir, 'sample.mp4')
  const args = [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=640x360:rate=24:duration=${durationSec}`,
    ...(withAudio ? ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${durationSec}`] : []),
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    ...(withAudio ? ['-c:a', 'aac', '-b:a', '64k'] : ['-an']),
    out,
  ]
  await tools.ffmpeg(args, { cwd: dir, timeout: 60000 })
  return out
}

async function startMockGateway(
  handler: (req: IncomingMessage, body: unknown, res: ServerResponse) => void,
) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.from(c)))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let parsed: unknown = text
      try {
        parsed = text ? JSON.parse(text) : {}
      } catch {
        // leave as string
      }
      handler(req, parsed, res)
    })
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Failed to bind mock gateway')
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections()
      }),
  }
}

async function makeOnline(dir: string, settings: Partial<AssistantSettings>) {
  const online = new Online(dir)
  await online.save({
    ...online.settings,
    provider: 'magpie',
    model: 'gemini-3-flash-preview',
    protocol: 'auto',
    shareFrames: true,
    shareTranscript: true,
    shareSkill: true,
    ...settings,
  })
  const p = online.settings.provider
  if (p === 'magpie' || p === 'openai' || p === 'gemini' || p === 'anthropic') {
    await online.setKey(p, 'test-key-123')
  }
  return online
}

describe('videoMultimodal pure helpers', () => {
  test('extractJsonObject strips prose or fences cleanly', () => {
    expect(extractJsonObject('```json\n{"overallAesthetic":"克制","highlights":[]}\n```')).toEqual({
      overallAesthetic: '克制',
      highlights: [],
    })
    expect(() => extractJsonObject('not json')).toThrow(/JSON/)
  })

  test('videoEncodingProfile keeps high clarity for 5–15s clip distillation and readable overview tiers', () => {
    expect(videoEncodingProfile(12, 'clip')).toMatchObject({ maxSide: 1280, fps: 4, crf: 23 })
    expect(videoEncodingProfile(20, 'overview')).toMatchObject({ maxSide: 960, fps: 2 })
    expect(videoEncodingProfile(90, 'overview')).toMatchObject({ maxSide: 720, fps: 1.5 })
    expect(videoEncodingProfile(300, 'overview')).toMatchObject({ maxSide: 640, fps: 0.75 })
    expect(videoEncodingProfile(900, 'overview')).toMatchObject({ maxSide: 540, fps: 0.5 })
  })

  test('snapHighlightsToCuts snaps within ±0.45s, clamps to 5–15s, and deduplicates close ranges', () => {
    const items: AestheticHighlight[] = [
      {
        startSeconds: 3.2,
        endSeconds: 10.1,
        title: '黄金开场匹配剪辑',
        reason: '匹配剪辑·节奏钩子',
        aestheticNote: '前 3 秒铺垫后精准卡点切入主景',
        tags: ['匹配剪辑'],
        techniques: [],
      },
      {
        // Within 2.5s of the first snapped highlight -> deduplicated
        startSeconds: 4.1,
        endSeconds: 11,
        title: '重复段',
        reason: '重复',
        aestheticNote: '',
        tags: [],
        techniques: [],
      },
      {
        // Shorter than 5s -> expanded to 5s; far from cuts -> unsnapped
        startSeconds: 18,
        endSeconds: 20,
        title: '安静情绪留白',
        reason: '构图留白·情绪推进',
        aestheticNote: '空镜停顿形成呼吸感',
        tags: ['留白'],
        techniques: [],
      },
      {
        // Longer than 15s -> clamped to 15s
        startSeconds: 30,
        endSeconds: 55,
        title: '长镜头推进',
        reason: '长镜头调度',
        aestheticNote: '',
        tags: [],
        techniques: [],
      },
    ]
    const cuts = [Math.round(3.0 * SECOND), Math.round(10.3 * SECOND), Math.round(25.0 * SECOND)]
    const result = snapHighlightsToCuts(items, cuts, 60 * SECOND, 0, 60 * SECOND, 6)
    expect(result).toHaveLength(3)
    expect(result[0]).toMatchObject({
      at: 3 * SECOND,
      end: Math.round(10.3 * SECOND),
      reason: '匹配剪辑·节奏钩子',
      source: 'ai',
    })
    expect(result[1]).toMatchObject({
      at: 18 * SECOND,
      end: 23 * SECOND,
      reason: '构图留白·情绪推进',
    })
    expect(result[2]).toMatchObject({
      at: 30 * SECOND,
      end: 45 * SECOND,
    })
  })
})

describe('videoMultimodal FFmpeg + Magpie Gemini / GPT integration', () => {
  const dirs: string[] = []
  afterEach(async () => {
    while (dirs.length) {
      const dir = dirs.pop()!
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  test('prepares compact native MP4 payload and timestamped 3x3 storyboards with bundled font', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-ffmpeg-'))
    dirs.push(dir)
    const video = await makeFixtureVideo(dir, 8, true)
    const signal = new AbortController().signal

    const nativePayload = await prepareNativeVideoPayload(tools, video, 8, dir, signal, true)
    expect(nativePayload).not.toBeNull()
    expect(nativePayload!.media.mimeType).toBe('video/mp4')
    expect(nativePayload!.bytes).toBeGreaterThan(2000)
    expect(nativePayload!.bytes).toBeLessThan(12 * 1024 * 1024)

    const board = await buildTimestampedStoryboards(tools, video, 8, dir, signal, {
      fontPath: bundledFont,
    })
    expect(board.images.length).toBeGreaterThanOrEqual(1)
    expect(board.images.length).toBeLessThanOrEqual(2)
    expect(board.images[0].startsWith('data:image/jpeg;base64,')).toBe(true)
    expect(board.images[0].length).toBeGreaterThan(20000)
  }, 45000)

  test('Magpie Gemini (gemini-v1beta) sends native video/mp4 inlineData and falls back to storyboards on HTTP 400', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-gemini-'))
    dirs.push(dir)
    const video = await makeFixtureVideo(dir, 12, true)
    const signal = new AbortController().signal

    const seenMimeTypes: string[] = []
    let rejectVideo = false
    const aiPlanJson = JSON.stringify({
      overallAesthetic: '节奏克制，善用前后景深与留白转折',
      styleTags: ['电影感', '匹配剪辑'],
      highlights: [
        {
          startSeconds: 1.2,
          endSeconds: 7.4,
          title: '开场构图钩子',
          reason: '黄金开场·构图留白',
          aestheticNote: '前两秒稳住视线再卡点推近',
          tags: ['开场', '构图'],
          techniques: [{ atSeconds: 1.5, category: 'cut', technique: '匹配剪辑', note: '动作连贯切镜' }],
        },
      ],
    })

    const gateway = await startMockGateway((_req, body, res) => {
      const payload = body as { contents?: Array<{ parts?: Array<{ inlineData?: { mimeType?: string } }> }> }
      const mimes =
        payload.contents?.[0]?.parts
          ?.map((p) => p.inlineData?.mimeType)
          .filter((m): m is string => Boolean(m)) ?? []
      seenMimeTypes.push(...mimes)
      if (rejectVideo && mimes.includes('video/mp4')) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'video/mp4 not supported by route' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: aiPlanJson }] } }],
        }),
      )
    })

    try {
      const online = await makeOnline(dir, {
        provider: 'magpie',
        endpoint: gateway.baseUrl,
        model: 'gemini-3-flash-preview',
        protocol: 'auto',
      })
      expect(online.supportsNativeVideo()).toBe(true)

      // 1) Native whole-video happy path
      const nativeResult = await analyzeVideoAesthetics({
        tools,
        online,
        file: video,
        durationTicks: 12 * SECOND,
        offsetTicks: 0,
        spanTicks: 12 * SECOND,
        hasAudio: true,
        cuts: [1 * SECOND, Math.round(7.5 * SECOND)],
        dir,
        signal,
        report: () => {},
        fontPath: bundledFont,
      })
      expect(nativeResult.mode).toBe('native-video')
      expect(seenMimeTypes).toContain('video/mp4')
      expect(nativeResult.candidates).toHaveLength(1)
      expect(nativeResult.candidates[0]).toMatchObject({
        at: 1 * SECOND,
        end: Math.round(7.5 * SECOND),
        reason: '黄金开场·构图留白',
        source: 'ai',
      })

      // 2) Automatic fallback to timestamped storyboard when gateway rejects video/mp4
      seenMimeTypes.length = 0
      rejectVideo = true
      const fallbackResult = await analyzeVideoAesthetics({
        tools,
        online,
        file: video,
        durationTicks: 12 * SECOND,
        offsetTicks: 0,
        spanTicks: 12 * SECOND,
        hasAudio: true,
        cuts: [1 * SECOND],
        dir,
        signal,
        report: () => {},
        fontPath: bundledFont,
      })
      expect(fallbackResult.mode).toBe('storyboard')
      expect(fallbackResult.notice).toContain('故事板')
      expect(seenMimeTypes[0]).toBe('video/mp4')
      expect(seenMimeTypes.slice(1).every((m) => m === 'image/jpeg')).toBe(true)
      expect(seenMimeTypes.length).toBeGreaterThanOrEqual(2)
      expect(fallbackResult.candidates).toHaveLength(1)
    } finally {
      await gateway.close()
    }
  }, 60000)

  test('Magpie GPT (responses + chat-completions) analyzes timestamped storyboards for whole video and single clip', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-gpt-'))
    dirs.push(dir)
    const video = await makeFixtureVideo(dir, 10, true)
    const signal = new AbortController().signal

    const seenEndpoints: string[] = []
    let sawInputImage = false
    let sawChatImageUrl = false

    const planText = JSON.stringify({
      overallAesthetic: '明快紧凑的商业节奏',
      styleTags: ['节奏感'],
      highlights: [
        {
          startSeconds: 0.5,
          endSeconds: 6.5,
          title: '高能节奏开场',
          reason: '节奏张力·视觉聚焦',
          aestheticNote: '构图主体明确，转场干净',
          tags: ['节奏'],
          techniques: [],
        },
      ],
    })
    const clipText = JSON.stringify({
      visualSummary: '画面主体居中，色彩对比鲜明，切点贴合节拍',
      tags: ['居中构图', '明快'],
      techniques: [{ atSeconds: 2.0, category: 'pacing', technique: '卡点快切', note: '对齐音频鼓点' }],
    })

    const gateway = await startMockGateway((req, body, res) => {
      seenEndpoints.push(req.url ?? '')
      if (req.url?.includes('/responses')) {
        const b = body as { input?: Array<{ content?: Array<{ type?: string; image_url?: string }> }> }
        const parts = b.input?.[0]?.content ?? []
        if (parts.some((p) => p.type === 'input_image' && p.image_url?.startsWith('data:image/jpeg;base64,'))) {
          sawInputImage = true
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            output: [{ type: 'message', content: [{ type: 'output_text', text: planText }] }],
          }),
        )
        return
      }
      // chat/completions
      const b = body as {
        messages?: Array<{ content?: string | Array<{ type?: string; image_url?: { url?: string } }> }>
      }
      const userMsg = b.messages?.find((m) => Array.isArray(m.content))
      if (
        Array.isArray(userMsg?.content) &&
        userMsg.content.some(
          (p) => p.type === 'image_url' && p.image_url?.url?.startsWith('data:image/jpeg;base64,'),
        )
      ) {
        sawChatImageUrl = true
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ message: { content: clipText } }],
        }),
      )
    })

    try {
      // GPT-5.4 via Magpie -> Responses API
      const onlineResponses = await makeOnline(dir, {
        provider: 'magpie',
        endpoint: gateway.baseUrl,
        model: 'gpt-5.4',
        protocol: 'auto',
      })
      expect(onlineResponses.supportsNativeVideo()).toBe(false)
      const videoRes = await analyzeVideoAesthetics({
        tools,
        online: onlineResponses,
        file: video,
        durationTicks: 10 * SECOND,
        offsetTicks: 0,
        spanTicks: 10 * SECOND,
        hasAudio: true,
        cuts: [],
        dir,
        signal,
        report: () => {},
        fontPath: bundledFont,
      })
      expect(videoRes.mode).toBe('storyboard')
      expect(sawInputImage).toBe(true)
      expect(videoRes.candidates[0]).toMatchObject({
        reason: '节奏张力·视觉聚焦',
        source: 'ai',
      })

      // GPT-4o via Magpie -> Chat Completions API for single-clip distillation
      const onlineChat = await makeOnline(dir, {
        provider: 'magpie',
        endpoint: gateway.baseUrl,
        model: 'gpt-4o',
        protocol: 'auto',
      })
      const clipRes = await analyzeClipWithMultimodal({
        tools,
        online: onlineChat,
        clipFile: video,
        lengthTicks: 10 * SECOND,
        hasAudio: true,
        cuts: [2 * SECOND],
        onsets: [2 * SECOND],
        colorFingerprint: { avgLuma: 120 },
        speech: '',
        dir,
        signal,
        report: () => {},
        fontPath: bundledFont,
      })
      expect(clipRes.mode).toBe('storyboard')
      expect(sawChatImageUrl).toBe(true)
      expect(clipRes.parsed.visualSummary).toContain('居中')
      expect(clipRes.parsed.techniques[0].technique).toBe('卡点快切')
      expect(seenEndpoints.some((u) => u.includes('/responses'))).toBe(true)
      expect(seenEndpoints.some((u) => u.includes('/chat/completions'))).toBe(true)
    } finally {
      await gateway.close()
    }
  }, 60000)

  test('Online.complete blocks media and image payloads when shareFrames is disabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-privacy-'))
    dirs.push(dir)
    const online = await makeOnline(dir, {
      provider: 'magpie',
      endpoint: 'http://127.0.0.1:9',
      model: 'gemini-3-flash-preview',
      shareFrames: false,
    })
    await expect(
      online.complete('sys', 'user', new AbortController().signal, undefined, [
        { mimeType: 'video/mp4', data: 'AAAA' },
      ]),
    ).rejects.toThrow(/参考画面/)
  })

  test('prepareNativeVideoPayload skips inline video for videos over 20 minutes so storyboards cover the full duration', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-long-'))
    dirs.push(dir)
    const res = await prepareNativeVideoPayload(
      tools,
      join(dir, 'nonexistent.mp4'),
      1500,
      dir,
      new AbortController().signal,
      true,
    )
    expect(res).toBeNull()
  })

  test('StudioMedia.recommend auto-downloads full compact online link via yt-dlp, analyzes beyond 15s, and caches for reuse', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-linkfull-'))
    dirs.push(dir)
    const fullVideo = await makeFixtureVideo(dir, 24, true)
    const previewVideo = await makeFixtureVideo(join(dir, 'preview-src'), 15, true).catch(async () => {
      const { mkdir } = await import('node:fs/promises')
      await mkdir(join(dir, 'preview-src'), { recursive: true })
      return makeFixtureVideo(join(dir, 'preview-src'), 15, true)
    })

    const url = 'https://www.bilibili.com/video/BV1LumiaFullTest'
    const metaSpy = vi
      .spyOn(Links.prototype, 'metadata')
      .mockResolvedValue({ name: 'B站完整参考样片', duration: 24 * SECOND, platform: 'BiliBili' })
    const partialSpy = vi.spyOn(Links.prototype, 'download').mockImplementation(async (workDir) => {
      const target = join(workDir, 'partial.mp4')
      await copyFile(previewVideo, target)
      return { file: target, trim: 0 }
    })
    const fullSpy = vi
      .spyOn(Links.prototype, 'downloadFull')
      .mockImplementation(async (workDir, _u, _c, _s, report) => {
        report(0.5, '下载完整参考视频 · 5.0 MiB')
        const target = join(workDir, 'video.mp4')
        await copyFile(fullVideo, target)
        return { file: target, name: 'B站完整参考样片.mp4', duration: 24 }
      })

    const aiPlanJson = JSON.stringify({
      overallAesthetic: '后半段节奏情绪层层推进',
      styleTags: ['电影感', '节奏推进'],
      highlights: [
        {
          startSeconds: 17.0,
          endSeconds: 23.0,
          title: '后半程高潮转折',
          reason: '后半程情绪高潮·精准转场',
          aestheticNote: '17 秒处节奏拉起并自然收束到结尾',
          tags: ['高潮'],
          techniques: [],
        },
      ],
    })
    const gateway = await startMockGateway((_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: aiPlanJson }] } }] }))
    })

    const skills = new Skills(dir)
    await skills.init()
    const online = await makeOnline(dir, {
      provider: 'magpie',
      endpoint: gateway.baseUrl,
      model: 'gemini-3-flash-preview',
      protocol: 'auto',
    })
    const fakeSidecar = { python: () => 'python', process: async () => ({}) } as unknown as Sidecar
    const studioMedia = new StudioMedia(
      skills,
      tools,
      fakeSidecar,
      () => dir,
      new Map(),
      () => [],
      online,
      'node',
      bundledFont,
    )

    try {
      const task = { signal: new AbortController().signal, report: () => {} }
      // 1) Initial link load stays fast with 15s preview
      const initial = await studioMedia.link(url, undefined, 0, task)
      expect(initial.full).toBe(false)
      expect(metaSpy).toHaveBeenCalledTimes(1)
      expect(partialSpy).toHaveBeenCalledTimes(1)

      // 2) AI 审美高光 triggers yt-dlp downloadFull (<=720p) and discovers highlight past 15s (17s..23s)
      const rec = await studioMedia.recommend(initial.id, task)
      expect(fullSpy).toHaveBeenCalledTimes(1)
      expect(fullSpy.mock.calls[0][5]).toMatchObject({ maxHeight: 720 })
      expect(rec.reference?.full).toBe(true)
      expect(rec.reference?.offset).toBe(0)
      expect(rec.candidates).toHaveLength(1)
      expect(rec.candidates[0]).toMatchObject({
        at: 17 * SECOND,
        end: 23 * SECOND,
        reason: '后半程情绪高潮·精准转场',
        source: 'ai',
      })

      // 3) Capturing the 17s..23s clip slices locally from the downloaded full video without calling yt-dlp again
      const created = await skills.create('B站风格')
      const captured = await studioMedia.capture(
        {
          action: 'capture',
          referenceId: initial.id,
          skillId: created.manifest.id,
          revision: created.manifest.revision,
          startTicks: 17 * SECOND,
          endTicks: 23 * SECOND,
          title: '后半程高潮转折',
          tags: ['高潮'],
          note: '',
        },
        task,
      )
      expect(captured.item.source.startTicks).toBe(17 * SECOND)
      expect(partialSpy).toHaveBeenCalledTimes(1)

      // 4) Reloading the same URL reuses fullLinkCache instantly with zero extra yt-dlp calls and preserves candidates
      const reloaded = await studioMedia.link(url, undefined, 0, task)
      expect(reloaded.full).toBe(true)
      expect(reloaded.candidates).toHaveLength(1)
      expect(metaSpy).toHaveBeenCalledTimes(1)
      expect(partialSpy).toHaveBeenCalledTimes(1)
      expect(fullSpy).toHaveBeenCalledTimes(1)
    } finally {
      await studioMedia.close()
      await gateway.close()
      metaSpy.mockRestore()
      partialSpy.mockRestore()
      fullSpy.mockRestore()
    }
  }, 60000)

  test('StudioMedia.recommend falls back gracefully to 15s preview if yt-dlp downloadFull fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-linkfb-'))
    dirs.push(dir)
    const previewVideo = await makeFixtureVideo(dir, 15, true)
    const url = 'https://www.youtube.com/watch?v=lumiafallback'
    const metaSpy = vi
      .spyOn(Links.prototype, 'metadata')
      .mockResolvedValue({ name: '回退测试', duration: 60 * SECOND, platform: 'Youtube' })
    const partialSpy = vi.spyOn(Links.prototype, 'download').mockImplementation(async (workDir) => {
      const target = join(workDir, 'partial.mp4')
      await copyFile(previewVideo, target)
      return { file: target, trim: 0 }
    })
    const fullSpy = vi
      .spyOn(Links.prototype, 'downloadFull')
      .mockRejectedValue(Error('站点限流 429'))

    const aiPlanJson = JSON.stringify({
      overallAesthetic: '开场预览构图稳定',
      styleTags: ['开场'],
      highlights: [
        {
          startSeconds: 1.0,
          endSeconds: 7.0,
          title: '预览段亮点',
          reason: '黄金开场·稳定构图',
          aestheticNote: '前 7 秒交代主题',
          tags: ['开场'],
          techniques: [],
        },
      ],
    })
    const gateway = await startMockGateway((_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: aiPlanJson }] } }] }))
    })

    const skills = new Skills(dir)
    await skills.init()
    const online = await makeOnline(dir, {
      provider: 'magpie',
      endpoint: gateway.baseUrl,
      model: 'gemini-3-flash-preview',
      protocol: 'auto',
    })
    const fakeSidecar = { python: () => 'python', process: async () => ({}) } as unknown as Sidecar
    const studioMedia = new StudioMedia(
      skills,
      tools,
      fakeSidecar,
      () => dir,
      new Map(),
      () => [],
      online,
      'node',
      bundledFont,
    )

    try {
      const task = { signal: new AbortController().signal, report: () => {} }
      const initial = await studioMedia.link(url, undefined, 0, task)
      const rec = await studioMedia.recommend(initial.id, task)
      expect(fullSpy).toHaveBeenCalledTimes(1)
      expect(rec.reference?.full).toBe(false)
      expect(rec.candidates).toHaveLength(1)
      expect(rec.notice).toContain('当前预览区间')
      expect(rec.notice).toContain('yt-dlp 完整视频下载失败')
    } finally {
      await studioMedia.close()
      await gateway.close()
      metaSpy.mockRestore()
      partialSpy.mockRestore()
      fullSpy.mockRestore()
    }
  }, 60000)

  test('strips audio track from native video when shareTranscript is false, and falls back to storyboards on malformed native JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-audioprivacy-'))
    dirs.push(dir)
    const video = await makeFixtureVideo(dir, 10, true)
    const signal = new AbortController().signal

    let capturedMp4Base64 = ''
    let callCount = 0
    const validPlanJson = JSON.stringify({
      overallAesthetic: '克制干净',
      styleTags: ['克制'],
      highlights: [
        {
          startSeconds: 1,
          endSeconds: 7,
          title: '故事板回退高光',
          reason: '构图稳健·层次清晰',
          aestheticNote: '回退后依然准确选段',
          tags: ['构图'],
          techniques: [],
        },
      ],
    })

    const gateway = await startMockGateway((_req, body, res) => {
      callCount++
      const payload = body as { contents?: Array<{ parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> }> }
      const mp4Part = payload.contents?.[0]?.parts?.find((p) => p.inlineData?.mimeType === 'video/mp4')
      if (mp4Part?.inlineData?.data) {
        capturedMp4Base64 = mp4Part.inlineData.data
        // Return invalid JSON on native video call to verify automatic fallback to storyboard
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Sorry I cannot parse video' }] } }] }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: validPlanJson }] } }] }))
    })

    try {
      const online = await makeOnline(dir, {
        provider: 'magpie',
        endpoint: gateway.baseUrl,
        model: 'gemini-3-flash-preview',
        protocol: 'auto',
        shareFrames: true,
        shareTranscript: false,
      })
      const res = await analyzeVideoAesthetics({
        tools,
        online,
        file: video,
        durationTicks: 10 * SECOND,
        offsetTicks: 0,
        spanTicks: 10 * SECOND,
        hasAudio: true,
        cuts: [],
        dir,
        signal,
        report: () => {},
        fontPath: bundledFont,
      })
      expect(callCount).toBe(2)
      expect(res.mode).toBe('storyboard')
      expect(res.candidates[0].reason).toBe('构图稳健·层次清晰')

      // Verify the native MP4 sent when shareTranscript=false had NO audio stream!
      expect(capturedMp4Base64.length).toBeGreaterThan(1000)
      const { writeFile } = await import('node:fs/promises')
      const dumped = join(dir, 'dumped-sent.mp4')
      await writeFile(dumped, Buffer.from(capturedMp4Base64, 'base64'))
      const probe = await tools.probe(dumped, signal)
      expect(probe.streams.some((s) => s.codec_type === 'audio')).toBe(false)
    } finally {
      await gateway.close()
    }
  }, 60000)

  test('buildTimestampedStoryboards evenly covers full 30-minute video with exact source PTS frames (zero 19s drift)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-longboard-'))
    dirs.push(dir)
    const longFile = join(dir, 'long-30m.mp4')
    // 1800s 1fps stream: exact multiples of 40s (0, 40, ..., 1760) are BRIGHT GREEN; all other seconds (incl. 19, 59, 1779) are BRIGHT RED!
    await tools.ffmpeg(
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        "color=c=black:s=64x36:r=1:d=1800,format=rgb24,geq=r='if(eq(mod(N,40),0),0,255)':g='if(eq(mod(N,40),0),255,0)':b=0",
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        longFile,
      ],
      { cwd: dir, timeout: 60000 },
    )
    const board = await buildTimestampedStoryboards(tools, longFile, 1800, dir, new AbortController().signal, {
      cellWidth: 160,
      cellHeight: 90,
      fontPath: bundledFont,
    })
    // 5 sheets x 9 cells = 45 frames across 1800s -> fps = 0.025 (0s, 40s, ..., 1760s)
    expect(board.fps).toBeCloseTo(45 / 1800, 4)
    expect(board.images).toHaveLength(5)

    // Decode sheet 1 and sheet 5 to raw RGB24 (480x270) and verify exact center pixel color of 0s, 40s, and 1760s!
    const { writeFile } = await import('node:fs/promises')
    const sampleCellRgb = async (dataUrl: string, name: string, col: number, row: number) => {
      const jpgPath = join(dir, name)
      const b64 = dataUrl.replace(/^data:image\/jpeg;base64,/, '')
      await writeFile(jpgPath, Buffer.from(b64, 'base64'))
      const chunks: Buffer[] = []
      await tools.ffmpeg(
        ['-v', 'error', '-i', jpgPath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
        { cwd: dir, output: (chunk) => chunks.push(chunk) },
      )
      const raw = Buffer.concat(chunks)
      const cx = col * 160 + 80
      const cy = row * 90 + 45
      const offset = (cy * 480 + cx) * 3
      return { r: raw[offset], g: raw[offset + 1], b: raw[offset + 2] }
    }

    const cell0s = await sampleCellRgb(board.images[0], 'check-s1.jpg', 0, 0)
    const cell40s = await sampleCellRgb(board.images[0], 'check-s1b.jpg', 1, 0)
    const cell1760s = await sampleCellRgb(board.images[4], 'check-s5.jpg', 2, 2)
    for (const sample of [cell0s, cell40s, cell1760s]) {
      expect(sample.g).toBeGreaterThan(180)
      expect(sample.r).toBeLessThan(60)
    }
  }, 60000)

  test('StudioMedia.capture preserves 720x1280 vertical clarity for 9:16 portrait evidence clips', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-portrait-'))
    dirs.push(dir)
    const vertical = join(dir, 'vertical.mp4')
    await tools.ffmpeg(
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1080x1920:rate=24:duration=8',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        vertical,
      ],
      { cwd: dir, timeout: 60000 },
    )
    const skills = new Skills(dir)
    await skills.init()
    const created = await skills.create('竖屏口播')
    const fakeSidecar = { python: () => 'python', process: async () => ({}) } as unknown as Sidecar
    const studioMedia = new StudioMedia(
      skills,
      tools,
      fakeSidecar,
      () => dir,
      new Map(),
      () => [],
      undefined,
      'node',
      bundledFont,
    )
    try {
      const task = { signal: new AbortController().signal, report: () => {} }
      const ref = await studioMedia.local(vertical, task)
      const cap = await studioMedia.capture(
        {
          action: 'capture',
          referenceId: ref.id,
          skillId: created.manifest.id,
          revision: created.manifest.revision,
          startTicks: 0,
          endTicks: 6 * SECOND,
          title: '竖屏字幕样片',
          tags: ['竖屏'],
          note: '',
        },
        task,
      )
      const clipPath = join(skills.dir(created.manifest.id), cap.item.previewClipPath!)
      const probe = await tools.probe(clipPath, task.signal)
      const vStream = probe.streams.find((s) => s.codec_type === 'video')
      expect(vStream?.width).toBe(720)
      expect(vStream?.height).toBe(1280)
    } finally {
      await studioMedia.close()
    }
  }, 60000)

  test('StudioMedia.learn aborts immediately without sending old transcript if shareTranscript is revoked mid-run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-revoke-'))
    dirs.push(dir)
    const clip = await makeFixtureVideo(dir, 10)
    const skills = new Skills(dir)
    await skills.init()
    const created = await skills.create('撤权测试技能')
    const online = new Online(dir)
    online.settings = {
      ...online.settings,
      provider: 'magpie',
      endpoint: 'http://127.0.0.1:9',
      model: 'gpt-5.2',
      protocol: 'responses',
      shareFrames: true,
      shareTranscript: true,
    }
    const sentPrompts: string[] = []
    online.complete = async (_sys, user) => {
      sentPrompts.push(user)
      return JSON.stringify({ overallAesthetic: 'ok', styleTags: [], highlights: [] })
    }
    const fakeSidecar = { python: () => 'python', process: async () => ({}) } as unknown as Sidecar
    const studioMedia = new StudioMedia(
      skills,
      tools,
      fakeSidecar,
      () => dir,
      new Map(),
      () => [
        {
          assetId: 'asset-secret-1',
          source: 'WhisperX',
          language: 'zh',
          segments: [{ start: 0, end: 5 * SECOND, text: '绝密未授权测试逐字稿内容', words: [] }],
        },
      ],
      online,
      'node',
      bundledFont,
    )
    try {
      const task = { signal: new AbortController().signal, report: () => {} }
      const ref = await studioMedia.local(clip, task, {
        id: 'asset-secret-1',
        name: 'secret.mp4',
        kind: 'video',
        sourcePath: clip,
        proxyPath: clip,
        hash: 'deadbeef',
        durationTicks: 10 * SECOND,
        width: 320,
        height: 180,
        fps: { num: 24, den: 1 },
        hasAudio: true,
      })
      // Revoke shareTranscript during async progress inside learn() before model request is sent!
      let revoked = false
      await expect(
        studioMedia.learn(
          {
            action: 'learn',
            referenceId: ref.id,
            skillId: created.manifest.id,
            revision: created.manifest.revision,
            count: 1,
          },
          {
            signal: task.signal,
            report: () => {
              if (!revoked) {
                revoked = true
                online.settings.shareTranscript = false
              }
            },
          },
        ),
      ).rejects.toThrow(/工程或共享设置已变化/)
      expect(sentPrompts).toHaveLength(0)
    } finally {
      await studioMedia.close()
    }
  }, 60000)

  test('StudioMedia.learn offline fallback slices directly from local 15s preview and never calls network capture', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-offline-learn-'))
    dirs.push(dir)
    const sample15s = await makeFixtureVideo(dir, 15)
    const skills = new Skills(dir)
    await skills.init()
    const created = await skills.create('离线预览回退')
    const fakeSidecar = { python: () => 'python', process: async () => ({}) } as unknown as Sidecar
    const studioMedia = new StudioMedia(
      skills,
      tools,
      fakeSidecar,
      () => dir,
      new Map(),
      () => [],
      undefined,
      'node',
      bundledFont,
    )
    const fakeLinks = (studioMedia as unknown as { links: Record<string, unknown> }).links
    let downloadCalls = 0
    fakeLinks.metadata = async () => ({ name: '长视频测试', duration: 600 * SECOND, platform: 'Bilibili' })
    fakeLinks.download = async () => {
      downloadCalls++
      if (downloadCalls === 1) return { file: sample15s, trim: 0 }
      throw Error('network offline during capture')
    }
    fakeLinks.downloadFull = async () => {
      throw Error('network offline during downloadFull')
    }
    try {
      const task = { signal: new AbortController().signal, report: () => {} }
      const ref = await studioMedia.link('https://example.com/watch?v=offline1', undefined, 30 * SECOND, task)
      expect(ref.offset).toBe(30 * SECOND)
      expect(ref.full).toBe(false)
      expect(downloadCalls).toBe(1)

      const res = await studioMedia.learn(
        {
          action: 'learn',
          referenceId: ref.id,
          skillId: created.manifest.id,
          revision: created.manifest.revision,
          count: 2,
        },
        task,
      )
      // Must slice directly from the already-downloaded [30s..45s] preview with ZERO extra network downloads!
      expect(downloadCalls).toBe(1)
      expect(res.completed).toBeGreaterThanOrEqual(1)
      expect(res.skill.index).toHaveLength(res.completed!)
      expect(res.skill.index[0].source.startTicks).toBeGreaterThanOrEqual(30 * SECOND)
      expect(res.skill.index[0].source.endTicks).toBeLessThanOrEqual(45 * SECOND)
    } finally {
      await studioMedia.close()
    }
  }, 60000)

  test('StudioMedia.link builds playable proxy at requested offset for non-playable full cache and drops stale candidates on settings change', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-nonplayable-'))
    dirs.push(dir)
    const video90s = join(dir, 'full-90s.mp4')
    await tools.ffmpeg(
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=teal:s=160x90:r=10:d=90',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        video90s,
      ],
      { cwd: dir, timeout: 60000 },
    )
    const skills = new Skills(dir)
    await skills.init()
    const online = new Online(dir)
    online.settings = {
      ...online.settings,
      provider: 'magpie',
      endpoint: 'http://127.0.0.1:9',
      model: 'gpt-model-a',
      protocol: 'responses',
      shareFrames: true,
      shareTranscript: false,
    }
    const fakeSidecar = { python: () => 'python', process: async () => ({}) } as unknown as Sidecar
    const studioMedia = new StudioMedia(
      skills,
      tools,
      fakeSidecar,
      () => dir,
      new Map(),
      () => [],
      online,
      'node',
      bundledFont,
    )
    try {
      const task = { signal: new AbortController().signal, report: () => {} }
      const url = 'https://example.com/watch?v=hevc90'
      const key = `${url}\0`
      const internal = studioMedia as unknown as {
        fullLinkCache: Map<string, { file: string; audio: boolean; playable: boolean; name: string; duration: number; platform: string }>
        videos: Map<string, { aestheticPlan?: unknown; aestheticPlanKey?: string; candidates: { at: number; reason: string; source?: string }[] }>
      }
      internal.fullLinkCache.set(key, {
        file: video90s,
        audio: false,
        playable: false,
        name: 'HEVC 全片',
        duration: 90 * SECOND,
        platform: 'YouTube',
      })

      // 1) Non-playable full cache at at=65s returns offset=65s with a newly clipped playable proxy (not raw full file at 0s)
      const ref1 = await studioMedia.link(url, undefined, 65 * SECOND, task)
      expect(ref1.offset).toBe(65 * SECOND)
      expect(ref1.full).toBe(false)
      const proxyPath = studioMedia.getFile(ref1.preview!)
      expect(proxyPath).toBeTruthy()
      expect(proxyPath).not.toBe(video90s)
      const proxyProbe = await tools.probe(proxyPath!, task.signal)
      const proxyDur = Number(proxyProbe.format.duration)
      expect(proxyDur).toBeGreaterThanOrEqual(14.5)
      expect(proxyDur).toBeLessThanOrEqual(15.5)

      // 2) Attach AI candidates for model A, switch model to B, reload -> stale candidates are NOT inherited!
      const stored = internal.videos.get(ref1.id)!
      stored.candidates = [{ at: 65 * SECOND, reason: '模型A旧候选', source: 'ai' }]
      stored.aestheticPlan = { mode: 'storyboard', includedAudio: false, plan: { overallAesthetic: '', styleTags: [], highlights: [] }, highlights: [], candidates: stored.candidates }
      stored.aestheticPlanKey = JSON.stringify([video90s, 0, 90 * SECOND, 'magpie', 'gpt-model-a', false])

      // Same settings -> valid plan & candidates preserved
      const refSame = await studioMedia.link(url, undefined, 65 * SECOND, task)
      expect(refSame.candidates).toHaveLength(1)

      // Switch model -> stale candidates dropped
      online.settings.model = 'gpt-model-b'
      const refChanged = await studioMedia.link(url, undefined, 65 * SECOND, task)
      expect(refChanged.candidates).toHaveLength(0)
    } finally {
      await studioMedia.close()
    }
  }, 60000)

  test('StudioMedia full download validation enforces tight duration tolerance (rejects 90s / 100s video that old 85% check accepted)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-duration-'))
    dirs.push(dir)
    const video90s = join(dir, 'trunc-90s.mp4')
    await tools.ffmpeg(
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=64x36:r=1:d=90',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        video90s,
      ],
      { cwd: dir, timeout: 60000 },
    )
    const skills = new Skills(dir)
    await skills.init()
    const fakeSidecar = { python: () => 'python', process: async () => ({}) } as unknown as Sidecar
    const studioMedia = new StudioMedia(
      skills,
      tools,
      fakeSidecar,
      () => dir,
      new Map(),
      () => [],
      undefined,
      'node',
      bundledFont,
    )
    const fakeLinks = (studioMedia as unknown as { links: Record<string, unknown> }).links
    // Metadata says 100s, downloadFull returns 90s (90% >= 85% old threshold, but 10s short > tight 2s tolerance!)
    fakeLinks.metadata = async () => ({ name: '百秒片', duration: 100 * SECOND, platform: 'Bilibili' })
    fakeLinks.download = async () => ({ file: video90s, trim: 0 })
    fakeLinks.downloadFull = async () => ({ file: video90s, name: 'trunc-90s.mp4', duration: 100 })
    try {
      const task = { signal: new AbortController().signal, report: () => {} }
      const ref = await studioMedia.link('https://example.com/watch?v=trunc100', undefined, 0, task)
      const res = await studioMedia.recommend(ref.id, task)
      expect(res.notice).toContain('时长不完整')
    } finally {
      await studioMedia.close()
    }
  }, 60000)

  test('StudioMedia.learn clears stale AI candidates after switching model when new model fails, and aborts persistence if revoked during local scan', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lumia-mm-model-switch-'))
    dirs.push(dir)
    const video100s = join(dir, 'plain-100s.mp4')
    await tools.ffmpeg(
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=gray:s=160x90:r=5:d=100',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        video100s,
      ],
      { cwd: dir, timeout: 60000 },
    )
    const skills = new Skills(dir)
    await skills.init()
    const created = await skills.create('换模型候选隔离')
    const online = new Online(dir)
    online.settings = {
      ...online.settings,
      provider: 'magpie',
      endpoint: 'http://127.0.0.1:9',
      model: 'model-a',
      protocol: 'responses',
      shareFrames: true,
      shareTranscript: false,
    }
    online.complete = async () => {
      throw Error('model-b gateway failure')
    }
    const fakeSidecar = { python: () => 'python', process: async () => ({}) } as unknown as Sidecar
    const studioMedia = new StudioMedia(
      skills,
      tools,
      fakeSidecar,
      () => dir,
      new Map(),
      () => [],
      online,
      'node',
      bundledFont,
    )
    try {
      const task = { signal: new AbortController().signal, report: () => {} }
      const ref = await studioMedia.local(video100s, task)
      // Seed a 64s AI candidate computed under model-a
      const internal = studioMedia as unknown as {
        videos: Map<string, { aestheticPlan?: unknown; aestheticPlanKey?: string; candidates: { at: number; reason: string; source?: string }[] }>
      }
      const stored = internal.videos.get(ref.id)!
      stored.candidates = [{ at: 64 * SECOND, reason: '模型A旧候选', source: 'ai' }]
      stored.aestheticPlan = {
        mode: 'storyboard',
        includedAudio: false,
        plan: { overallAesthetic: '', styleTags: [], highlights: [] },
        highlights: [],
        candidates: stored.candidates,
      }
      stored.aestheticPlanKey = JSON.stringify([video100s, 0, 100 * SECOND, 'magpie', 'model-a', false])

      // Switch to model-b (whose call fails) and invoke learn() directly -> must NOT reuse model-a's 64s candidate!
      online.settings.model = 'model-b'
      const learned = await studioMedia.learn(
        {
          action: 'learn',
          referenceId: ref.id,
          skillId: created.manifest.id,
          revision: created.manifest.revision,
          count: 1,
        },
        task,
      )
      expect(learned.completed).toBe(1)
      expect(learned.candidates).toHaveLength(0)
      // Clean local baseline for count=1 with no local cuts starts at 0s (NOT 64s!)
      expect(learned.skill.index[0].source.startTicks).toBe(0)

      // Also verify revoking shareFrames + switching provider to 'local' mid-analysis aborts BEFORE writing index!
      const evidenceId = learned.skill.index[0].id
      const revBefore = learned.skill.manifest.revision
      let revokedDuringScan = false
      await expect(
        studioMedia.analysis(
          created.manifest.id,
          evidenceId,
          revBefore,
          {
            signal: task.signal,
            report: (_p, stage) => {
              if (!revokedDuringScan && stage.includes('分析切点')) {
                revokedDuringScan = true
                online.settings.provider = 'local'
                online.settings.shareFrames = false
              }
            },
          },
          'quick',
        ),
      ).rejects.toThrow(/工程或共享设置已变化/)
      const afterLoad = await skills.load(created.manifest.id)
      expect(afterLoad.manifest.revision).toBe(revBefore)

      // Also verify revoking during capture() clip cutting in learn() aborts BEFORE committing skill revision!
      const freshSkill = await skills.create('裁切撤权验证')
      online.settings.provider = 'magpie'
      online.settings.shareFrames = true
      let revokedDuringClip = false
      const revBeforeClip = freshSkill.manifest.revision
      await expect(
        studioMedia.learn(
          {
            action: 'learn',
            referenceId: ref.id,
            skillId: freshSkill.manifest.id,
            revision: revBeforeClip,
            count: 1,
          },
          {
            signal: task.signal,
            report: (_p, stage) => {
              if (!revokedDuringClip && stage.includes('精确裁切凭证')) {
                revokedDuringClip = true
                online.settings.shareFrames = false
              }
            },
          },
        ),
      ).rejects.toThrow(/工程或共享设置已变化/)
      const afterClipRevoke = await skills.load(freshSkill.manifest.id)
      expect(afterClipRevoke.manifest.revision).toBe(revBeforeClip)
      expect(afterClipRevoke.index).toHaveLength(0)

      // Also verify beforeCommit guard inside skills.update aborts right before commitSkill!
      online.settings.provider = 'magpie'
      online.settings.shareFrames = true
      const origUpdate = skills.update.bind(skills)
      let trippedBeforeCommit = false
      skills.update = (id, rev, change, md, mutate, beforeCommit) =>
        origUpdate(
          id,
          rev,
          async (items, target) => {
            await change(items, target)
            if (!trippedBeforeCommit) {
              trippedBeforeCommit = true
              online.settings.shareFrames = false
            }
          },
          md,
          mutate,
          beforeCommit,
        )
      try {
        await expect(
          studioMedia.analysis(
            created.manifest.id,
            evidenceId,
            afterLoad.manifest.revision,
            task,
            'quick',
          ),
        ).rejects.toThrow(/工程或共享设置已变化/)
        const afterCommitRevoke = await skills.load(created.manifest.id)
        expect(afterCommitRevoke.manifest.revision).toBe(afterLoad.manifest.revision)
      } finally {
        skills.update = origUpdate
      }
    } finally {
      await studioMedia.close()
    }
  }, 60000)
})
