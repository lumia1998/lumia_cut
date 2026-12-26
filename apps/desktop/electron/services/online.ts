import { safeStorage, dialog, type BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import {
  annotation,
  assistantSettings,
  filterPreset,
  transitionType,
  type AiInput,
  type AiJob,
  type DiscoveredModel,
  type FilterPreset,
  type ImageApiProtocol,
  type OnlineMedia,
  type AssistantSettings,
  type PatchProposal,
  type ServiceName,
  type Transcript,
  type TransitionType,
} from '@lumia/core-schema'

const execFileAsync = promisify(execFile)
import type { Mcp } from './mcp'
import {
  detectMagpieEndpoint,
  encodeModelPath,
  ensureV1,
  normalizeGatewayUrl,
  probeProviderEndpoint,
  ProposalAccumulator,
  runAgentLoop,
  stripV1,
} from './agent'

const defaults: AssistantSettings = {
  provider: 'local',
  protocol: 'auto',
  model: '',
  endpoint: '',
  mcp: false,
  shareTranscript: false,
  shareSkill: false,
  shareFrames: false,
  hotkey: 'F8',
  maxSeconds: 25,
  imageProvider: 'gemini',
  imageProtocol: 'auto',
  imageModel: '',
  imageEndpoint: '',
  imageTransparent: true,
  hfMirror: '',
  proxyUrl: '',
}
const link = z.url().refine((s) => /^https?:\/\//i.test(s), '仅支持 HTTP 或 HTTPS 接口地址')
const httpsLink = z.url().refine((s) => s.startsWith('https://'))
const user = z.union([z.string(), z.number()]).transform((s) => String(s))
const pixabay = z.object({
  hits: z.array(z.object({ id: user, user, pageURL: httpsLink, webformatURL: httpsLink, tags: z.string() })),
})
const pexels = z.object({
  videos: z.array(
    z.object({
      id: user,
      user: z.object({ name: user }),
      url: httpsLink,
      video_files: z.array(z.object({ width: z.number(), link: z.string(), file_type: z.string() })),
    }),
  ),
})
const freesound = z.object({
  results: z.array(
    z.object({
      id: user,
      name: user,
      username: user,
      license: user,
      url: httpsLink,
      previews: z.record(z.string(), z.string()),
    }),
  ),
})

export function detectPngHasAlphaChannel(bytes: Buffer): boolean {
  // PNG signature + IHDR chunk: byte 25 is color type (4 = gray+alpha, 6 = RGBA)
  if (bytes.length >= 26 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    const colorType = bytes[25]
    return colorType === 4 || colorType === 6
  }
  return false
}

export class Online {
  settings: AssistantSettings = { ...defaults }
  private credentials: Record<string, string> = {}
  private downloads = new Map<string, { url: string; ext: string; origin: Pick<OnlineMedia, 'url' | 'license' | 'author'> & { provider: string } }>()
  origin(id: string) {
    return this.downloads.get(id)?.origin
  }
  private discoveredCatalog = new Map<
    string,
    { endpoint: string; isMagpie: boolean; models: DiscoveredModel[]; imageModels: DiscoveredModel[] }
  >()
  private sessionIds = new Map<string, string>()
  constructor(readonly root: string) {}
  get configured() {
    return Object.keys(this.credentials)
  }
  private optionalKey(provider: string): string | undefined {
    const value = this.credentials[provider]
    if (!value) return undefined
    return safeStorage.decryptString(Buffer.from(value, 'base64'))
  }
  private key(provider: string) {
    const value = this.optionalKey(provider)
    if (!value) throw Error('请先配置 ' + provider + ' 密钥')
    return value
  }
  async load() {
    const data = await readFile(join(this.root, 'assistant.json'), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!data) return
    const config = z
      .object({ settings: assistantSettings, credentials: z.record(z.string(), z.string()) })
      .parse(JSON.parse(data))
    this.settings = { ...defaults, ...config.settings }
    this.credentials = config.credentials
  }
  async save(settings: AssistantSettings) {
    const path = join(this.root, 'assistant.json')
    const temp = path + '.' + randomUUID()
    await writeFile(temp, JSON.stringify({ settings, credentials: this.credentials }))
    await rename(temp, path)
    this.settings = settings
  }
  async setKey(name: ServiceName, rawKey: string) {
    const trimmed = rawKey.trim()
    if (!trimmed) {
      delete this.credentials[name]
      await this.save(this.settings)
      return
    }
    if (!safeStorage.isEncryptionAvailable()) throw Error('系统安全存储不可用')
    if (trimmed.length > 4096 || trimmed.includes('\n')) throw Error('密钥格式无效')
    this.credentials[name] = safeStorage.encryptString(trimmed).toString('base64')
    await this.save(this.settings)
  }
  async keyFile(window: BrowserWindow, name: ServiceName) {
    if (!safeStorage.isEncryptionAvailable()) throw Error('系统安全存储不可用')
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      message: name + ' 密钥',
      detail: '从本机文本文件读取单行密钥，并使用 Windows 安全存储加密。',
      buttons: ['选择文件', '移除密钥', '取消'],
      cancelId: 2,
    })
    if (response === 2) return
    if (response === 1) delete this.credentials[name]
    else {
      const selection = await dialog.showOpenDialog(window, {
        properties: ['openFile'],
        title: '选择密钥文件',
      })
      if (selection.canceled) return
      const text = (await readFile(selection.filePaths[0], 'utf8')).trim()
      if (!text || text.length > 4096 || text.includes('\n')) throw Error('请选择只含一行密钥的文件')
      this.credentials[name] = safeStorage.encryptString(text).toString('base64')
    }
    await this.save(this.settings)
  }
  async probe(
    provider: 'magpie' | 'ollama' | 'openai' | 'gemini' | 'anthropic',
    endpoint?: string,
    timeoutMs?: number,
  ) {
    const key = this.optionalKey(provider)
    const result = await probeProviderEndpoint(provider, endpoint, key, timeoutMs)
    if (result.ok && (result.discovered || result.imageModels)) {
      this.discoveredCatalog.set(provider, {
        endpoint: result.endpoint.replace(/\/+$/, ''),
        isMagpie: Boolean(result.isMagpie),
        models: result.discovered ?? [],
        imageModels: result.imageModels ?? [],
      })
    }
    return result
  }
  private sessionFor(scopeKey: string): string {
    let sid = this.sessionIds.get(scopeKey)
    if (!sid) {
      sid = randomUUID()
      this.sessionIds.set(scopeKey, sid)
    }
    return sid
  }
  private currentDiscoveredModel() {
    const entry = this.discoveredCatalog.get(this.settings.provider)
    const model = entry?.models.find((m) => m.id === this.settings.model)
    const currentEndpoint = this.settings.endpoint.trim().replace(/\/+$/, '')
    const sameEndpoint = !currentEndpoint || !entry?.endpoint || currentEndpoint === entry.endpoint
    const isMagpieGateway =
      this.settings.provider === 'magpie' ||
      Boolean(
        entry?.isMagpie &&
          sameEndpoint &&
          entry.models.length > 0 &&
          entry.models.every((m) => m.discoveredSource?.kind === 'magpie'),
      )
    return { model, isMagpieGateway }
  }
  async search(provider: string, q: string) {
    const key = this.key(provider)
    const query = encodeURIComponent(q)
    const headers: Record<string, string> = {}
    let endpoint = ''
    if (provider === 'freesound') {
      endpoint =
        'https://freesound.org/apiv2/search/text/?fields=id,name,username,url,license,previews&filter=license:%22Creative+Commons+0%22&query=' +
        query
      headers.Authorization = 'Token ' + key
    } else if (provider === 'pexels') {
      endpoint = 'https://api.pexels.com/videos/search?per_page=12&query=' + query
      headers.Authorization = key
    } else endpoint = 'https://pixabay.com/api/?per_page=12&key=' + encodeURIComponent(key) + '&q=' + query
    const response = await fetch(endpoint, {
      headers,
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
    }).catch(() => {
      throw Error('素材服务连接失败')
    })
    if (!response.ok) throw Error('素材服务返回 ' + response.status)
    const result = await response.json()
    const items: OnlineMedia[] = []
    const register = (
      title: string,
      author: string,
      license: string,
      url: string,
      media: string,
      ext: string,
    ) => {
      if (!httpsLink.safeParse(media).success) return
      const id = randomUUID()
      this.downloads.set(id, { url: media, ext, origin: { provider, author, license, url } })
      items.push({ id, title, author, license, url })
    }
    if (provider === 'freesound')
      for (const r of freesound.parse(result).results)
        register(r.name, r.username, r.license, r.url, r.previews['preview-hq-mp3'], 'mp3')
    if (provider === 'pixabay')
      for (const r of pixabay.parse(result).hits)
        register(r.tags, r.user, 'Pixabay Content License', r.pageURL, r.webformatURL, 'jpg')
    if (provider === 'pexels')
      for (const r of pexels.parse(result).videos) {
        const file = r.video_files
          .filter((f) => f.file_type === 'video/mp4' && f.width <= 1920)
          .sort((a, b) => b.width - a.width)[0]
        if (file) register(q + ' ' + r.id, r.user.name, 'Pexels License', r.url, file.link, 'mp4')
      }
    return items
  }
  async download(id: string, signal: AbortSignal) {
    const item = this.downloads.get(id)
    if (!item) throw Error('请重新搜索素材')
    const folder = join(this.root, 'assets-cache')
    await mkdir(folder, { recursive: true })
    const file = join(folder, id + '.' + item.ext)
    const response = await fetch(item.url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
      redirect: 'error',
    })
    if (!response.ok || !response.body) throw Error('素材下载失败')
    const temp = file + '.part'
    const handle = await open(temp, 'w')
    try {
      let size = 0
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length
        if (size > 200 * 1024 * 1024) throw Error('文件超过 200 MB')
        await handle.write(chunk)
      }
      await handle.close()
      await rename(temp, file)
    } finally {
      await handle.close().catch(() => {})
      await rm(temp, { force: true })
    }
    return file
  }

  async image(
    provider: 'openai' | 'gemini' | 'magpie',
    prompt: string,
    signal: AbortSignal,
    options?: { transparent?: boolean; model?: string; protocol?: ImageApiProtocol },
  ): Promise<Buffer> {
    const transparent = options?.transparent ?? this.settings.imageTransparent ?? true
    const configuredModel = options?.model?.trim() || this.settings.imageModel?.trim() || ''
    const chosenProtocol: ImageApiProtocol = options?.protocol ?? this.settings.imageProtocol ?? 'auto'
    const key = provider === 'magpie' ? this.optionalKey('magpie') : this.key(provider)
    const customBase = (this.settings.imageEndpoint?.trim() || this.settings.endpoint?.trim() || '').replace(/\/+$/, '')

    const resolveImageBase = async (target: 'openai' | 'gemini' | 'magpie'): Promise<string> => {
      if (target === 'magpie') return normalizeGatewayUrl(await detectMagpieEndpoint(customBase))
      if (target === 'gemini') {
        return link.parse(customBase || 'https://generativelanguage.googleapis.com').replace(/\/v1beta\/?$/i, '')
      }
      return link.parse(customBase || 'https://api.openai.com/v1')
    }

    const base = await resolveImageBase(provider)
    const sessionId = provider === 'magpie' ? this.sessionFor('image:' + (configuredModel || 'default')) : undefined

    const callGeminiImage = async (): Promise<Buffer> => {
      const model = configuredModel || 'gemini-2.5-flash-image'
      const endpoint = normalizeGatewayUrl(
        stripV1(base) + '/v1beta/models/' + encodeModelPath(model) + ':generateContent',
      )
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (key) {
        headers['x-goog-api-key'] = key
        if (provider === 'magpie') headers.Authorization = 'Bearer ' + key
      }
      if (sessionId) headers['x-session-affinity'] = sessionId

      const makeBody = (withNativeAlpha: boolean) => ({
        contents: [
          {
            parts: [
              {
                text: transparent
                  ? prompt + '\nIsolated graphic/sticker on a fully transparent alpha background (PNG).'
                  : prompt,
              },
            ],
          },
        ],
        generationConfig: {
          responseModalities: ['IMAGE'],
          ...(withNativeAlpha
            ? {
                responseMimeType: 'image/png',
                imageConfig: { background: 'TRANSPARENT' },
              }
            : {}),
        },
      })
      let response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(makeBody(transparent)),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
      })
      // Fallback gracefully if an older Gemini image model rejects imageConfig.background
      if (!response.ok && response.status === 400 && transparent) {
        response = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(makeBody(false)),
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
        })
      }
      if (!response.ok) throw Error('生成图片失败 ' + response.status)
      const json = (await response.json()) as {
        candidates?: { content?: { parts?: { inlineData?: { data?: string } }[] } }[]
      }
      const data = json.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data
      if (typeof data !== 'string' || !data.length || data.length > 40000000) throw Error('无效的图片响应')
      return validateImageBytes(Buffer.from(data, 'base64'))
    }

    const callOpenAiImages = async (): Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }> => {
      // OpenAI / GPT Image (gpt-image-1 / 1.5 / 2) / Magpie unified /v1/images/generations bridge
      const endpoint = normalizeGatewayUrl(ensureV1(base) + '/images/generations')
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (key) {
        headers.Authorization = 'Bearer ' + key
        if (provider === 'magpie') headers['x-api-key'] = key
      }
      if (sessionId) headers['x-session-affinity'] = sessionId
      const model = configuredModel || 'gpt-image-1'
      const makeBody = (withAlpha: boolean): Record<string, unknown> => ({
        model,
        size: '1024x1024',
        prompt,
        ...(withAlpha ? { background: 'transparent', output_format: 'png' } : {}),
      })
      let response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(makeBody(transparent)),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
      })
      // Some upstream Magpie drawing models (Flux/Seedream/DALL-E) reject background/output_format;
      // retry cleanly without them (local BiRefNet cutout handles alpha if needed).
      if (!response.ok && response.status === 400 && transparent) {
        response = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(makeBody(false)),
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
        })
      }
      if (!response.ok) return { ok: false, status: response.status }
      const json = (await response.json()) as {
        data?: { b64_json?: string; url?: string }[]
        candidates?: { content?: { parts?: { inlineData?: { data?: string } }[] } }[]
      }
      const first = json.data?.[0]
      let image: Buffer | undefined
      if (typeof first?.b64_json === 'string' && first.b64_json.length && first.b64_json.length <= 40000000) {
        image = Buffer.from(first.b64_json, 'base64')
      } else if (typeof first?.url === 'string' && link.safeParse(first.url).success) {
        const imgRes = await fetch(first.url, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
          redirect: 'error',
        })
        if (!imgRes.ok) throw Error('下载生成图片失败 ' + imgRes.status)
        image = Buffer.from(await imgRes.arrayBuffer())
      } else {
        const inline = json.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data
        if (typeof inline === 'string' && inline.length && inline.length <= 40000000) {
          image = Buffer.from(inline, 'base64')
        }
      }
      if (!image) throw Error('无效的图片响应')
      return { ok: true, bytes: validateImageBytes(image) }
    }

    if (chosenProtocol === 'gemini-v1beta' || (provider === 'gemini' && chosenProtocol === 'auto')) {
      return callGeminiImage()
    }
    if (chosenProtocol === 'images-generations' || provider === 'openai') {
      const res = await callOpenAiImages()
      if (!res.ok) throw Error('生成图片失败 ' + res.status)
      return res.bytes
    }

    // provider === 'magpie' && chosenProtocol === 'auto':
    // Prefer Magpie's unified /v1/images/generations bridge (maps GPT Image, Gemini Nano Banana, Flux, etc.);
    // fall back to /v1beta/models/<model>:generateContent if a Gemini model isn't routed on /v1/images/generations.
    const primary = await callOpenAiImages()
    if (primary.ok) return primary.bytes
    if (
      /gemini|banana|imagen/i.test(configuredModel) &&
      [400, 404, 405, 501].includes(primary.status)
    ) {
      return callGeminiImage()
    }
    throw Error('生成图片失败 ' + primary.status)
  }

  canUseRemoteLlm(): boolean {
    const { provider, model } = this.settings
    if (provider === 'local' || !model.trim()) return false
    if (provider === 'ollama' || provider === 'magpie') return true
    return Boolean(this.optionalKey(provider))
  }

  async complete(
    systemPrompt: string,
    userText: string,
    signal: AbortSignal,
    images?: string[],
  ): Promise<string> {
    const apiKey =
      this.settings.provider === 'ollama'
        ? undefined
        : this.settings.provider === 'magpie'
          ? this.optionalKey('magpie')
          : this.key(this.settings.provider)
    const { model: discoveredModel, isMagpieGateway } = this.currentDiscoveredModel()
    const result = await runAgentLoop({
      settings: this.settings,
      apiKey,
      systemPrompt,
      userText,
      images,
      tools: [],
      signal,
      maxSteps: 1,
      discoveredModel,
      isMagpieGateway,
      sessionId: this.sessionFor('complete:' + this.settings.model),
    })
    return result.answer
  }

  async generate(
    input: Extract<AiInput, { type: 'chat' | 'analyze' }>,
    signal: AbortSignal,
    mcp?: Mcp,
    publish?: (change: PatchProposal) => void,
    report?: (progress: number, stage: string, extra?: { trace?: string[]; partial?: string }) => void,
  ): Promise<AiJob['result']> {
    const { provider, model, shareTranscript } = this.settings
    if (input.type === 'analyze' && !shareTranscript)
      throw Error('请先在设置中允许发送逐字稿')
    if (!model.trim()) throw Error('请填写模型名称')
    const apiKey =
      provider === 'ollama'
        ? undefined
        : provider === 'magpie'
          ? this.optionalKey('magpie')
          : this.key(provider)

    if (input.type === 'analyze') {
      const answer = await this.complete(
        '请用中文总结以下逐字稿，返回 JSON {"summary":"摘要","tags":["关键词"],"chapters":[{"at":整数时间戳,"title":"标题"}]}。每行第一列是时间戳，请直接沿用。',
        input.text.slice(0, 60000),
        signal,
      )
      return annotation.parse({
        ...JSON.parse(answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1)),
        source: provider + ' / ' + model,
      })
    }

    const isWorkshop = input.scope === 'workshop'
    const includeSkill = !!this.settings.shareSkill
    if (isWorkshop && !includeSkill) throw Error('请先在 AI 设置中允许发送风格资料')
    if (input.image && !this.settings.shareFrames) throw Error('请先在 AI 设置中允许发送参考画面')
    const ctx = mcp?.summary(includeSkill, includeSkill ? input.workshop : undefined, shareTranscript)
    const allowed = (name: string) => {
      if (!shareTranscript && ['get_project_summary', 'read_transcript'].includes(name)) return false
      if (!includeSkill && ['get_skill_recipe', 'load_skill_evidences', 'search_sfx_semantic'].includes(name)) return false
      return true
    }
    const specs = mcp?.agentToolSpecs(isWorkshop ? 'workshop' : 'editor').filter((tool) => allowed(tool.name)) ?? []
    const accumulator = mcp?.project ? new ProposalAccumulator(mcp.project) : null

    const cachedImageModels =
      this.discoveredCatalog.get(this.settings.imageProvider ?? 'magpie')?.imageModels ??
      this.discoveredCatalog.get('magpie')?.imageModels ??
      []
    const imageHint =
      !isWorkshop && (cachedImageModels.length || this.settings.imageModel)
        ? '\n当前可用画图模型（调用 propose_generate_sticker 时可选用）：provider=' +
          (this.settings.imageProvider ?? 'gemini') +
          (this.settings.imageModel ? '，默认模型=' + this.settings.imageModel : '') +
          (cachedImageModels.length
            ? '，已发现模型=' + cachedImageModels.slice(0, 12).map((m) => m.id).join(', ')
            : '')
        : ''

    const systemPrompt = isWorkshop
      ? '你是 LumiaCut 风格技能坊 AI 助手。你可以用自然语言理解用户想从参考视频中学习哪些剪辑/转场/节奏/字幕/音效技巧。\n' +
        '你可以使用只读工具查看参考视频和已有凭证，也可以使用 learn_reference_segment（从当前参考视频截取 5-15 秒区间并保存为带结构化技巧标记的凭证）、annotate_evidence_technique（给凭证追加时间点技巧标注）、update_skill_guide（更新技能总纲规则）。\n' +
        'AI 学习与手动打标是平行关系：用户用自然语言描述目标片段或技巧时，请主动调用工具直接落盘凭证与结构化技巧标注，再用简洁中文汇报结果。\n' +
        (ctx ? '当前上下文：' + JSON.stringify(ctx) : '')
      : '你是 LumiaCut 专业智能剪辑助手。你可以先调用只读工具（load_skill_evidences / get_skill_recipe / read_transcript / search_sfx_semantic / list_builtin_sfx / search_fx_templates）查看挂载的博主风格配方和素材，再连续调用多个 propose_* 工具（分割、裁剪、转场、变速、滤镜、花字、关键帧、音效、透明贴纸生成等）编排完整剪辑方案。\n' +
        '所有 propose_* 修改都会合并为一个可审核提案供用户一键确认，切勿声称已直接改盘，而是说明生成了哪些修改提案以及引用了哪条风格凭证。' +
        imageHint +
        '\n' +
        (ctx ? '当前工程上下文：' + JSON.stringify(ctx) : '')

    const { model: discoveredModel, isMagpieGateway } = this.currentDiscoveredModel()
    const sessionKey = isWorkshop
      ? 'workshop:' + (input.workshop?.skillId ?? 'default') + ':' + this.settings.model
      : 'editor:' + (mcp?.project?.id ?? 'default') + ':' + this.settings.model
    let latestTrace: string[] = []
    let latestStage = '连接 AI Agent'
    let latestProgress = 0.1
    const result = await runAgentLoop({
      settings: this.settings,
      apiKey,
      systemPrompt,
      userText: input.text.slice(0, 60000),
      images: input.image ? [input.image] : undefined,
      tools: specs,
      signal,
      maxSteps: 8,
      discoveredModel,
      isMagpieGateway,
      sessionId: this.sessionFor(sessionKey),
      onStep: (step, stage, trace) => {
        latestStage = stage
        latestProgress = Math.min(0.92, 0.1 + step * 0.1)
        if (trace) latestTrace = trace.slice(-20)
        report?.(latestProgress, stage, { trace: latestTrace })
      },
      onDelta: (partialText) => {
        report?.(latestProgress, latestStage, { trace: latestTrace, partial: partialText.slice(0, 8000) })
      },
      executeTool: async (name, args) => {
        if (!mcp || !specs.some((tool) => tool.name === name)) throw Error('当前授权范围内没有此工具')
        if (includeSkill && !this.settings.shareSkill || shareTranscript && !this.settings.shareTranscript) throw Error('共享设置已变化，请重新发送')
        if (args.skillId && args.skillId !== (input.workshop?.skillId ?? mcp.studio?.skills.attached?.id))
          throw Error('仅可访问当前风格')
        const value = await mcp.call(name, args, accumulator?.working, input.workshop)
        if (name === 'load_skill_evidences' && Array.isArray(value)) {
          return value.flatMap((entry) => {
            if (!('annotations' in entry)) return []
            const { id, title, tags, notes, annotations, cuts, visualSummary } = entry
            return [{ id, title, tags, notes, annotations, cuts, visualSummary }]
          })
        }
        if (name.startsWith('propose_') && accumulator) {
          const prop = value as PatchProposal
          accumulator.addProposal(prop)
          return {
            queued: true,
            summary: prop.summary,
            operationCount: prop.operations.length,
            virtualRevision: accumulator.working.revision,
          }
        }
        return value
      },
    })

    const finalProposal = accumulator?.build()
    if (finalProposal && publish) publish(finalProposal)
    const answer =
      result.answer ||
      (finalProposal ? '已生成修改提案：' + finalProposal.summary : '已完成分析。')
    return { answer }
  }

  async translateSubtitles(lines: string[], targetLanguage: string, signal: AbortSignal): Promise<string[]> {
    if (!this.settings.shareTranscript) throw Error('请先在 AI 设置中允许发送逐字稿')
    if (!this.canUseRemoteLlm()) {
      throw Error('请先在 AI 设置中配置 Magpie / OpenAI / Gemini / Claude / Ollama 模型后再执行 AI 双语翻译')
    }
    const out: string[] = []
    const chunkSize = 35
    for (let i = 0; i < lines.length; i += chunkSize) {
      signal.throwIfAborted()
      const batch = lines.slice(i, i + chunkSize)
      const answer = await this.complete(
        `你是专业短视频字幕翻译助手。请将输入 JSON 字符串数组逐条自然、简练地翻译为「${targetLanguage}」，保持条目数量与顺序完全一致，只返回严格 JSON 字符串数组 ["译文1","译文2",...]，不要输出任何额外说明或 Markdown 代码块。`,
        JSON.stringify(batch),
        signal,
      )
      const startIdx = answer.indexOf('[')
      const endIdx = answer.lastIndexOf(']')
      if (startIdx < 0 || endIdx <= startIdx) throw Error('AI 翻译返回格式异常，请重试')
      const parsed = JSON.parse(answer.slice(startIdx, endIdx + 1))
      if (!Array.isArray(parsed)) throw Error('AI 翻译结果非数组')
      for (let j = 0; j < batch.length; j++) {
        out.push(typeof parsed[j] === 'string' && parsed[j].trim() ? parsed[j].trim() : batch[j])
      }
    }
    return out
  }

  async smartRoughCut(
    transcript: Transcript,
    signal: AbortSignal,
  ): Promise<{ removeIndices: number[]; summary: string }> {
    const segs = transcript.segments
    if (segs.length < 2) return { removeIndices: [], summary: '段落较少，无需粗剪' }

    // Deterministic offline rule fallback: pure filler words or repeated opening retakes
    const heuristic = () => {
      const remove: number[] = []
      const pureFiller = /^[嗯啊呃哦哎呀哈嘿那个就是说然后其实对吧嗯嗯啊啊，。！？、\s]+$/
      for (let i = 0; i < segs.length; i++) {
        const cur = segs[i].text.trim()
        if (!cur || pureFiller.test(cur)) {
          remove.push(i)
          continue
        }
        const next = segs[i + 1]?.text.trim()
        if (next && cur.length >= 4 && next.length >= cur.length) {
          const prefix = cur.replace(/[，。！？、\s]/g, '').slice(0, 6)
          const nextClean = next.replace(/[，。！？、\s]/g, '')
          if (prefix.length >= 4 && nextClean.startsWith(prefix)) {
            remove.push(i)
          }
        }
      }
      return {
        removeIndices: remove,
        summary: remove.length ? `智能粗剪：剔除 ${remove.length} 条重复/口头禅片段` : '未发现明显口误或重复句',
      }
    }

    if (!this.settings.shareTranscript || !this.canUseRemoteLlm()) return heuristic()
    try {
      const numbered = segs.map((s, i) => `[${i}] ${s.text}`).join('\n').slice(0, 45000)
      const answer = await this.complete(
        '你是短视频口播粗剪师。请从以下带编号的口播逐字稿中，找出应该剪掉的片段编号（仅包括：说瓢重录的前一次废句、纯语气词/口头禅“嗯/啊/那个”、明显卡壳废话；正常内容不要删）。只返回严格 JSON：{"removeIndices":[0,2],"summary":"简要中文说明"}。',
        numbered,
        signal,
      )
      const s = answer.indexOf('{')
      const e = answer.lastIndexOf('}')
      if (s < 0 || e <= s) return heuristic()
      const parsed = JSON.parse(answer.slice(s, e + 1)) as { removeIndices?: unknown; summary?: unknown }
      const indices = Array.isArray(parsed.removeIndices)
        ? [...new Set(parsed.removeIndices.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < segs.length))]
        : []
      return {
        removeIndices: indices,
        summary:
          typeof parsed.summary === 'string' && parsed.summary.trim()
            ? parsed.summary.trim().slice(0, 120)
            : `AI 粗剪：剔除 ${indices.length} 条废话/口误片段`,
      }
    } catch {
      return heuristic()
    }
  }

  async synthesizeSpeech(
    text: string,
    options: { provider: 'local' | 'magpie' | 'openai'; voice?: string; model?: string; speed?: number },
    outDir: string,
    signal: AbortSignal,
  ): Promise<{ file: string; label: string }> {
    await mkdir(outDir, { recursive: true })
    const speed = Math.max(0.5, Math.min(2, options.speed ?? 1))

    if (options.provider === 'local') {
      const wavPath = join(outDir, 'tts-' + randomUUID() + '.wav')
      const txtPath = join(outDir, 'tts-' + randomUUID() + '.txt')
      await writeFile(txtPath, text, 'utf8')
      const rate = Math.max(-6, Math.min(6, Math.round((speed - 1) * 5)))
      const script = [
        'Add-Type -AssemblyName System.Speech',
        '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
        `$s.Rate = ${rate}`,
        options.voice
          ? `$v = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Name -like '*${options.voice.replace(/'/g, '')}*' } | Select-Object -First 1; if ($v) { $s.SelectVoice($v.VoiceInfo.Name) }`
          : '$v = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like "zh*" } | Select-Object -First 1; if ($v) { $s.SelectVoice($v.VoiceInfo.Name) }',
        `$text = Get-Content -LiteralPath '${txtPath.replace(/'/g, "''")}' -Raw -Encoding UTF8`,
        `$s.SetOutputToWaveFile('${wavPath.replace(/'/g, "''")}')`,
        '$s.Speak($text)',
        '$s.Dispose()',
      ].join('; ')
      try {
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { windowsHide: true, timeout: 60000, signal },
        )
      } finally {
        await rm(txtPath, { force: true }).catch(() => {})
      }
      return { file: wavPath, label: '本地配音' }
    }

    // Magpie or OpenAI-compatible POST /v1/audio/speech
    const customBase = (this.settings.endpoint?.trim() || '').replace(/\/+$/, '')
    const base =
      options.provider === 'magpie'
        ? normalizeGatewayUrl(await detectMagpieEndpoint(customBase))
        : link.parse(customBase || 'https://api.openai.com/v1')
    const endpoint = normalizeGatewayUrl(ensureV1(base) + '/audio/speech')
    const key = options.provider === 'magpie' ? this.optionalKey('magpie') : this.key('openai')
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (key) {
      headers.Authorization = 'Bearer ' + key
      if (options.provider === 'magpie') headers['x-api-key'] = key
    }
    if (options.provider === 'magpie') {
      headers['x-session-affinity'] = this.sessionFor('tts:' + (options.voice ?? 'alloy'))
    }
    const model = options.model?.trim() || 'gpt-4o-mini-tts'
    const voice = options.voice?.trim() || 'alloy'
    let ext = 'wav'
    let response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, input: text, voice, speed, response_format: 'wav' }),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
    })
    if (!response.ok && response.status === 400) {
      ext = 'mp3'
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, input: text, voice, speed, response_format: 'mp3' }),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      })
    }
    if (!response.ok) throw Error('AI 语音合成失败 ' + response.status)
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.length < 128) throw Error('语音合成返回数据为空')
    const outPath = join(outDir, 'tts-' + randomUUID() + '.' + ext)
    await writeFile(outPath, buf)
    return { file: outPath, label: `${options.provider === 'magpie' ? 'Magpie' : 'OpenAI'} 配音 (${voice})` }
  }

  async generateStoryboard(
    script: string,
    styleHint: string | undefined,
    signal: AbortSignal,
  ): Promise<{
    scenes: {
      narration: string
      visualPrompt: string
      durationSeconds: number
      transition?: TransitionType
      filter?: FilterPreset
    }[]
  }> {
    const fallback = () => {
      const sentences = script
        .split(/[。！？!?\n]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 12)
      const transitions: TransitionType[] = ['crossfade', 'slide-left', 'zoom', 'fade-white']
      const list = (sentences.length ? sentences : [script.trim()]).map((narration, i) => ({
        narration: narration.slice(0, 180),
        visualPrompt: `高质量短视频插画分镜，主体清晰，画面表现：${narration.slice(0, 100)}`,
        durationSeconds: Math.max(2.5, Math.min(7, Number((narration.length / 4.8).toFixed(1)))),
        transition: i > 0 ? transitions[i % transitions.length] : ('crossfade' as TransitionType),
        filter: 'cinematic' as FilterPreset,
      }))
      return { scenes: list }
    }

    if (!this.canUseRemoteLlm()) return fallback()
    try {
      const answer = await this.complete(
        '你是专业短视频导演与分镜师。请将用户的主题或脚本文案拆解为 3 到 8 个节奏紧凑的视频分镜，只返回严格 JSON：{"scenes":[{"narration":"本镜口播旁白(中文10-35字)","visualPrompt":"用于生图模型的画面描述","durationSeconds":4,"transition":"crossfade|fade-black|fade-white|slide-left|zoom|glitch","filter":"none|cinematic|vivid|warm|cool|vintage|cyber"}]}。' +
          (styleHint && this.settings.shareSkill ? `\n请融合以下挂载风格要求：${styleHint.slice(0, 1200)}` : ''),
        script.slice(0, 5000),
        signal,
      )
      const s = answer.indexOf('{')
      const e = answer.lastIndexOf('}')
      if (s < 0 || e <= s) return fallback()
      const parsed = JSON.parse(answer.slice(s, e + 1)) as { scenes?: Record<string, unknown>[] }
      if (!Array.isArray(parsed.scenes) || !parsed.scenes.length) return fallback()
      const scenes = parsed.scenes.slice(0, 12).map((sc) => {
        const narration = String(sc.narration ?? '').trim().slice(0, 220)
        const visualPrompt = String(sc.visualPrompt ?? narration).trim().slice(0, 300)
        const dur = Number(sc.durationSeconds)
        const trParsed = transitionType.safeParse(sc.transition)
        const flParsed = filterPreset.safeParse(sc.filter)
        return {
          narration: narration || '精彩分镜',
          visualPrompt: visualPrompt || '电影感短视频分镜画面',
          durationSeconds: Number.isFinite(dur) ? Math.max(2, Math.min(12, dur)) : 4,
          transition: trParsed.success ? trParsed.data : 'crossfade',
          filter: flParsed.success ? flParsed.data : 'cinematic',
        }
      })
      return { scenes }
    } catch {
      return fallback()
    }
  }
}

function validateImageBytes(image: Buffer): Buffer {
  const png = image.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
  const jpeg = image.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
  const webp = image.toString('ascii', 0, 4) === 'RIFF' && image.toString('ascii', 8, 12) === 'WEBP'
  if (!png && !jpeg && !webp) throw Error('无法识别图片格式')
  return image
}
