import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  type ApiProtocol,
  type AssistantSettings,
  type DiscoveredModel,
  type DiscoveredModelSource,
  type PatchProposal,
  type Project,
  type ProviderProbe,
  type TimelineOperation,
} from '@lumia/core-schema'
import { apply, patch } from '@lumia/editor-core'

export interface AgentToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  readOnly: boolean
}

export interface AgentToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

export interface AgentTurnOutput {
  text: string
  toolCalls: AgentToolCall[]
  rawAssistant?: unknown
}

export interface InlineMedia {
  mimeType: string
  data: string
}

export interface AgentCallOptions {
  settings: AssistantSettings
  apiKey?: string
  systemPrompt: string
  userText: string
  priorHistory?: { role: 'user' | 'assistant'; text: string }[]
  images?: string[]
  media?: InlineMedia[]
  tools?: AgentToolSpec[]
  signal: AbortSignal
  maxSteps?: number
  sessionId?: string
  discoveredModel?: DiscoveredModel
  isMagpieGateway?: boolean
  onStep?: (step: number, stage: string, trace?: string[]) => void
  onDelta?: (partialText: string) => void
  assertCurrent?: () => void
  executeTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>
}

const TOOL_LABELS: Record<string, string> = {
  get_project_summary: '查看当前工程与轨道概览',
  get_timeline_selection: '查看当前选区与播放头位置',
  get_clips_bounds: '测量画面图层包围框与遮挡',
  preview_frame: '截取时间点合成预览帧自检',
  memory_recall: '从 Hindsight 记忆库召回偏好与经验',
  memory_retain: '记录事实/偏好到 Hindsight 记忆库',
  memory_reflect: '整理并校准创作者长期偏好',
  read_transcript: '读取素材逐字稿与时间戳',
  load_skill_evidences: '查阅博主风格凭证库',
  get_skill_recipe: '读取风格配方 (YAML/JSON)',
  search_sfx_semantic: '语义检索匹配音效',
  list_builtin_sfx: '查看内置音效库',
  search_fx_templates: '查看动效与滤镜模板',
  inspect_reference_video: '查看参考视频信息与高光',
  learn_reference_segment: '截取参考视频保存为凭证',
  annotate_evidence_technique: '为凭证写入技巧标注',
  update_skill_guide: '更新风格技能总纲',
  propose_add_clip: '编排导入素材到时间线',
  propose_move: '调整片段时间与轨道位置',
  propose_add_track: '新增时间线轨道',
  propose_add_shape: '编排图形与 2D 数字人图层',
  propose_video_effect: '编排独立画面特效轨',
  propose_camera_move: '编排镜头运镜关键帧',
  propose_chroma_key: '编排绿幕/色度键抠像',
  propose_volume_envelope: '编排音量包络关键帧',
  propose_mask_keyframes: '编排蒙版动画关键帧',
  propose_bookmark: '添加时间线书签标记',
  propose_apply_style: '按风格技能编排剪辑提案',
  evaluate_style_fidelity: '量化评估成片与风格配方还原度',
  propose_smart_packaging: '编排智能包装（贴纸/光效/音效/高亮）',
  propose_multicam: '编排多机位同步剪辑场景',
  list_templates: '查看本机已保存的场景模板库',
  propose_apply_template: '按模板套用生成新可编辑场景',
  propose_batch_scenes: '按文案列表批量生成独立成片场景',
  propose_face_beauty: '调整画面人像美颜参数',
  propose_cut: '编排镜头分割',
  propose_split: '编排镜头分割',
  propose_trim: '编排片段裁剪',
  propose_delete: '编排片段删除',
  propose_magnetic_delete: '编排主轨磁吸联动删除',
  propose_magnetic_settings: '调整主轨磁吸与联动模式',
  propose_add_text: '编排文字与字幕',
  propose_hyperframe_fx: '编排透明花字动效',
  propose_transform_keyframes: '编排运镜关键帧',
  propose_property_keyframe: '编排分属性独立关键帧',
  propose_generate_sticker: '提议 AI 绘制透明贴纸/特效',
  propose_transition: '编排画面转场效果',
  propose_speed: '编排变速与倒放节奏',
  propose_speed_ramp: '编排曲线变速节奏',
  propose_filter: '编排滤镜与调色',
  propose_hsl_curves: '编排 HSL 与 RGB 曲线调色',
  propose_adjustment_layer: '编排全局调节图层',
  propose_mask: '编排画面蒙版',
  propose_audio_fade: '编排音频淡入淡出',
  propose_audio_fx: '编排音频效果与降噪',
  propose_crop_blend: '编排裁剪与混合模式',
  propose_batch_subtitle_style: '批量统一字幕样式',
  propose_attach_sfx: '编排插入音效',
  propose_auto_duck: '编排人声避让 BGM 闪避',
  propose_beat_sync: '编排音乐卡点切镜',
  propose_auto_sfx: '编排自动匹配音效',
  propose_slip_roll: '编排滑移/滚动精细剪辑',
}

function friendlyToolLabel(name: string): string {
  return TOOL_LABELS[name] ?? `调用工具 ${name}`
}

const DEFAULT_MAGPIE_URL = 'http://127.0.0.1:3425'
const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434'

export function cleanSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanSchema)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (k === '$schema' || k === 'additionalProperties') continue
    out[k] = cleanSchema(v)
  }
  return out
}

function nonEmptyText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : undefined
}

export function magpieRoutePreferenceKey(modelId: string): string {
  return JSON.stringify(['magpie-route', modelId])
}

export function modelsEndpointUrl(baseUrl: string, kind?: string): string {
  const url = new URL(baseUrl)
  const pathname = url.pathname.replace(/\/+$/, '') || '/'
  url.pathname = /(?:\/v\d+|\/backend-api\/codex)$/i.test(pathname)
    ? `${pathname}/models`
    : `${pathname === '/' ? '' : pathname}/v1/models`
  if (kind) url.searchParams.set('kind', kind)
  return url.toString()
}

export function discoveredMagpieSource(
  record: Record<string, unknown>,
): DiscoveredModelSource | undefined {
  const label = nonEmptyText(record.magpie_label, 4096)
  const providerId = nonEmptyText(record.owned_by, 256)
  if (!label || !providerId) return undefined
  const discoveredName = nonEmptyText(record.display_name, 1024)
  return {
    kind: 'magpie',
    providerId,
    label,
    ...(discoveredName ? { discoveredName } : {}),
  }
}

export function recommendProtocolForModel(
  modelId: string,
  ownedBy?: string,
  provider: AssistantSettings['provider'] = 'magpie',
): Exclude<ApiProtocol, 'auto'> {
  const owner = (ownedBy ?? '').toLowerCase()
  const lower = modelId.toLowerCase()
  // Extract tail segment after channel prefix (e.g. "channel-a/claude-sonnet" -> "claude-sonnet") for heuristics only;
  // NEVER mutate the actual opaque modelId sent over the wire!
  const tail = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower

  if (provider === 'anthropic' || owner.includes('anthropic') || tail.includes('claude')) {
    return 'messages'
  }
  if (provider === 'gemini' || owner.includes('google') || owner.includes('gemini') || tail.includes('gemini')) {
    return 'gemini-v1beta'
  }
  if (provider === 'ollama') return 'chat-completions'
  if (/^(gpt-5|o1|o3|o4|codex)/.test(tail) || tail.includes('codex')) {
    return 'responses'
  }
  return 'chat-completions'
}

function parseModelKind(
  rawKind: unknown,
  outputModalities?: string[],
  defaultKind?: DiscoveredModel['kind'],
): DiscoveredModel['kind'] | undefined {
  if (typeof rawKind === 'string') {
    const k = rawKind.trim().toLowerCase()
    if (k === 'chat' || k === 'image' || k === 'video' || k === 'audio' || k === 'embedding' || k === 'other') {
      return k
    }
  }
  if (defaultKind) return defaultKind
  if (outputModalities?.includes('image')) return 'image'
  return undefined
}

function parseOutputModalities(record: Record<string, unknown>): string[] | undefined {
  const raw =
    (record.modalities && typeof record.modalities === 'object'
      ? (record.modalities as Record<string, unknown>).output
      : undefined) ?? record.output_modalities
  if (!Array.isArray(raw)) return undefined
  const out = raw
    .map((v) => nonEmptyText(v, 40)?.toLowerCase())
    .filter((v): v is string => Boolean(v))
    .slice(0, 16)
  return out.length ? out : undefined
}

export function looksLikeImageModel(model: DiscoveredModel): boolean {
  if (model.kind === 'image') return true
  if (model.outputModalities?.includes('image')) return true
  const lower = model.id.toLowerCase()
  return /(?:gpt-image|dall-e|imagen|nano-banana|banana|flash-image|image-gen|flux|seedream|recraft|ideogram|midjourney|kolors|wanx|cogview|sdxl|stable-diffusion)/i.test(
    lower,
  )
}

export function parseDiscoveredModels(
  rawList: unknown[],
  provider: AssistantSettings['provider'] = 'magpie',
  defaultKind?: DiscoveredModel['kind'],
): { models: DiscoveredModel[]; magpieCatalog: boolean } {
  const magpieCatalog = rawList.some(
    (item) =>
      !!item &&
      typeof item === 'object' &&
      !!discoveredMagpieSource(item as Record<string, unknown>),
  )
  const out: DiscoveredModel[] = []
  const seenExactIds = new Set<string>()

  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const id = nonEmptyText(record.id, 512)
    // Preserve exact opaque IDs across channels (e.g. "chatgpt/foo", "foo", "xai/foo" NEVER collapse!)
    if (!id || seenExactIds.has(id)) continue
    seenExactIds.add(id)

    const discoveredSource = discoveredMagpieSource(record)
    const displayName = nonEmptyText(record.display_name, 1024)
    const ownedBy = nonEmptyText(record.owned_by, 256)
    const magpieLabel = nonEmptyText(record.magpie_label, 4096)
    const outputModalities = parseOutputModalities(record)
    const kind = parseModelKind(record.kind, outputModalities, defaultKind)

    let pricing: DiscoveredModel['pricing']
    if (record.pricing && typeof record.pricing === 'object') {
      const p = record.pricing as Record<string, unknown>
      const prompt = p.prompt !== undefined ? String(p.prompt).slice(0, 64) : undefined
      const completion = p.completion !== undefined ? String(p.completion).slice(0, 64) : undefined
      if (prompt || completion) pricing = { ...(prompt ? { prompt } : {}), ...(completion ? { completion } : {}) }
    }

    const supportedReasoningLevels = Array.isArray(record.supported_reasoning_levels)
      ? record.supported_reasoning_levels
          .map((v) => nonEmptyText(v, 40))
          .filter((v): v is string => Boolean(v))
          .slice(0, 16)
      : undefined
    const defaultReasoningLevel = nonEmptyText(record.default_reasoning_level, 40)

    out.push({
      id,
      ...(displayName ? { displayName } : {}),
      ...(ownedBy ? { ownedBy } : {}),
      ...(magpieLabel ? { magpieLabel } : {}),
      ...(discoveredSource ? { discoveredSource } : {}),
      ...(magpieCatalog ? { opaqueModelId: true as const } : {}),
      ...(kind ? { kind } : {}),
      ...(outputModalities ? { outputModalities } : {}),
      ...(pricing ? { pricing } : {}),
      ...(supportedReasoningLevels?.length ? { supportedReasoningLevels } : {}),
      ...(defaultReasoningLevel ? { defaultReasoningLevel } : {}),
      recommendedProtocol: recommendProtocolForModel(id, ownedBy, magpieCatalog ? 'magpie' : provider),
    })
  }

  return { models: out, magpieCatalog }
}

async function readLimitedBody(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return (await response.text()).slice(0, maxBytes)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        chunks.push(value.subarray(0, value.byteLength - (total - maxBytes)))
        break
      }
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function checkMagpieHello(
  endpoint: string,
  headers: Record<string, string>,
  timeoutMs = 5000,
): Promise<{ isMagpie: boolean; name?: string }> {
  try {
    const helloUrl = new URL('/api/hello', endpoint).toString()
    const hello = await fetch(helloUrl, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!hello.ok) return { isMagpie: false }
    const text = await readLimitedBody(hello, 16 * 1024)
    const identity = JSON.parse(text) as { name?: string; error?: unknown }
    if (identity?.name === 'magpie' && !identity.error) {
      return { isMagpie: true, name: identity.name }
    }
  } catch {
    // Ignore hello probe failure
  }
  return { isMagpie: false }
}

export async function detectMagpieEndpoint(configured?: string): Promise<string> {
  if (configured?.trim()) return configured.trim().replace(/\/+$/, '')
  const candidates = [
    join(homedir(), '.config', 'magpie', 'settings.json'),
    join(process.env.APPDATA ?? '', 'magpie', 'settings.json'),
    join(process.env.XDG_CONFIG_HOME ?? '', 'magpie', 'settings.json'),
  ].filter(Boolean)
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as { port?: number; host?: string }
      if (parsed.port && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port < 65536) {
        const host = parsed.host && parsed.host !== '0.0.0.0' ? parsed.host : '127.0.0.1'
        return `http://${host}:${parsed.port}`
      }
    } catch {
      // Ignore missing or unreadable config files
    }
  }
  return DEFAULT_MAGPIE_URL
}

export function resolveProtocol(
  provider: AssistantSettings['provider'],
  configured: ApiProtocol | undefined,
  model: string,
  ownedBy?: string,
  routeProtocols?: Record<string, ApiProtocol>,
): Exclude<ApiProtocol, 'auto'> {
  const perRoute = routeProtocols?.[magpieRoutePreferenceKey(model)]
  if (perRoute && perRoute !== 'auto') return perRoute
  if (configured && configured !== 'auto') return configured
  return recommendProtocolForModel(model, ownedBy, provider)
}

export async function resolveBaseUrl(settings: AssistantSettings): Promise<string> {
  const custom = settings.endpoint.trim().replace(/\/+$/, '')
  if (settings.provider === 'magpie') return detectMagpieEndpoint(custom)
  if (settings.provider === 'ollama') return custom || DEFAULT_OLLAMA_URL
  if (settings.provider === 'anthropic') return custom || 'https://api.anthropic.com'
  if (settings.provider === 'gemini') return custom || 'https://generativelanguage.googleapis.com'
  return custom || 'https://api.openai.com/v1'
}

export function normalizeGatewayUrl(url: string): string {
  const parsed = new URL(url)
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return url
  throw Error('仅支持 HTTP 或 HTTPS 接口地址')
}

function splitDataUrl(dataUrl: string): { mimeType: string; data: string } {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
  if (!match) return { mimeType: 'image/jpeg', data: dataUrl }
  return { mimeType: match[1], data: match[2] }
}

export function stripV1(base: string): string {
  return base.replace(/\/v1\/?$/i, '').replace(/\/+$/, '')
}

export function ensureV1(base: string): string {
  const trimmed = base.replace(/\/+$/, '')
  return /\/v1$/i.test(trimmed) ? trimmed : trimmed + '/v1'
}

export function encodeModelPath(model: string): string {
  return model
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

export async function probeProviderEndpoint(
  provider: 'magpie' | 'ollama' | 'openai' | 'gemini' | 'anthropic',
  endpoint?: string,
  apiKey?: string,
  timeoutMs = 6000,
): Promise<ProviderProbe> {
  const base =
    provider === 'magpie'
      ? await detectMagpieEndpoint(endpoint)
      : endpoint?.trim().replace(/\/+$/, '') ||
        (provider === 'ollama'
          ? DEFAULT_OLLAMA_URL
          : provider === 'gemini'
            ? 'https://generativelanguage.googleapis.com'
            : provider === 'anthropic'
              ? 'https://api.anthropic.com'
              : 'https://api.openai.com/v1')
  try {
    normalizeGatewayUrl(base)
    const headers: Record<string, string> = {}
    if (apiKey) {
      if (provider === 'anthropic') {
        headers['x-api-key'] = apiKey
        headers['anthropic-version'] = '2023-06-01'
      } else if (provider === 'gemini') {
        headers['x-goog-api-key'] = apiKey
      } else if (provider === 'magpie') {
        headers.Authorization = 'Bearer ' + apiKey
        headers['x-api-key'] = apiKey
        headers['anthropic-version'] = '2023-06-01'
      } else {
        headers.Authorization = 'Bearer ' + apiKey
      }
    } else if (provider === 'magpie') {
      headers['anthropic-version'] = '2023-06-01'
    }

    if (provider === 'ollama') {
      const res = await fetch(base + '/api/tags', {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      })
      if (!res.ok) return { ok: false, endpoint: base, models: [], message: 'Ollama 返回 ' + res.status }
      const json = (await res.json()) as { models?: { name?: string }[] }
      const names = (json.models ?? []).map((m) => m.name).filter((id): id is string => Boolean(id))
      const discovered: DiscoveredModel[] = names.map((id) => ({
        id,
        recommendedProtocol: 'chat-completions',
      }))
      return { ok: true, name: 'ollama', endpoint: base, models: names, discovered }
    }

    if (provider === 'gemini') {
      const res = await fetch(stripV1(base) + '/v1beta/models', {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      })
      if (!res.ok) return { ok: false, endpoint: base, models: [], message: 'Gemini 返回 ' + res.status }
      const json = (await res.json()) as { models?: { name?: string; displayName?: string }[] }
      const discovered: DiscoveredModel[] = (json.models ?? [])
        .map((m) => {
          const id = m.name?.replace(/^models\//, '')
          if (!id) return null
          return {
            id,
            ...(m.displayName ? { displayName: m.displayName } : {}),
            ownedBy: 'google',
            recommendedProtocol: 'gemini-v1beta' as const,
          }
        })
        .filter((m): m is NonNullable<typeof m> => m !== null)
      const imageModels = discovered.filter(looksLikeImageModel).map((m) => ({ ...m, kind: 'image' as const }))
      return {
        ok: true,
        name: 'gemini',
        endpoint: base,
        models: discovered.map((m) => m.id),
        discovered,
        ...(imageModels.length ? { imageModels } : {}),
      }
    }

    // Magpie, OpenAI-compatible, or Anthropic (all support /v1/models with unified normalization)
    const modelsUrl = modelsEndpointUrl(base)
    const modelsRes = await fetch(modelsUrl, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    })

    if (!modelsRes.ok) {
      if (provider === 'magpie') {
        const hello = await checkMagpieHello(base, headers, Math.min(timeoutMs, 3000))
        if (hello.isMagpie) {
          return {
            ok: false,
            name: 'magpie',
            isMagpie: true,
            endpoint: base,
            models: [],
            discovered: [],
            imageModels: [],
            message:
              modelsRes.status === 401 || modelsRes.status === 403
                ? '已检测到 Magpie 网关，但访问被拒绝（401/403），请配置 Magpie API Key'
                : '已检测到 Magpie 网关，但拉取模型列表返回 ' + modelsRes.status,
          }
        }
      }
      return {
        ok: false,
        endpoint: base,
        models: [],
        message:
          provider === 'magpie'
            ? '未检测到运行中的 Magpie 网关（' + base + '），请确认已启动并检查网关地址'
            : '接口返回 ' + modelsRes.status,
      }
    }

    const json = (await modelsRes.json()) as { data?: unknown[]; models?: unknown[] }
    const rawList = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : []
    const { models: discovered, magpieCatalog } = parseDiscoveredModels(rawList, provider)
    let speechModels: DiscoveredModel[] | undefined
    let speechError: string | undefined
    const discoverSpeech = async () => {
      try {
        const response = await fetch(modelsEndpointUrl(base, 'speech'), {
          headers, signal: AbortSignal.timeout(Math.min(timeoutMs, 4000)), redirect: 'error',
        })
        if (!response.ok) throw Error(String(response.status))
        const body = await response.json() as { data?: unknown[]; models?: unknown[] }
        const list = body.data ?? body.models
        if (!Array.isArray(list)) throw Error('invalid catalog')
        // Older gateways may ignore kind and return the unfiltered chat catalog.
        const voices = list.filter((row) => {
          if (!row || typeof row !== 'object' || !('id' in row)) return false
          if ('kind' in row) return row.kind === 'speech' || row.kind === 'tts' || row.kind === 'audio'
          return !discovered.some((model) => model.id === row.id)
        })
        speechModels = parseDiscoveredModels(voices, 'magpie').models.map((m) => ({ ...m, kind: 'audio' }))
      } catch {
        speechError = '语音模型目录暂时无法读取'
      }
    }

    // Query Magpie's dedicated image model catalog (`GET /v1/models?kind=image`) when probing Magpie
    // or when custom-URL models carry Magpie metadata (magpie_label + owned_by).
    let rawImageModels: DiscoveredModel[] = []
    let imageMagpieCatalog = false
    let imageError: string | undefined
    const discoverImages = async () => {
      try {
        const imgRes = await fetch(modelsEndpointUrl(base, 'image'), {
          headers,
          signal: AbortSignal.timeout(Math.min(timeoutMs, 4000)),
          redirect: 'error',
        })
        if (imgRes.ok) {
          const imgJson = (await imgRes.json()) as { data?: unknown[]; models?: unknown[] }
          const imgRaw = Array.isArray(imgJson.data)
            ? imgJson.data
            : Array.isArray(imgJson.models)
              ? imgJson.models
              : []
          const parsedImgs = parseDiscoveredModels(imgRaw, 'magpie', 'image')
          rawImageModels = parsedImgs.models
          imageMagpieCatalog = parsedImgs.magpieCatalog
        } else if (imgRes.status !== 404 && imgRes.status !== 405) {
          imageError = '获取绘图模型失败（HTTP ' + imgRes.status + '）'
        }
      } catch {
        imageError = '绘图模型列表暂时无法加载'
      }
    }

    if (provider === 'magpie' || magpieCatalog) {
      await Promise.all([discoverImages(), discoverSpeech()])
    }

    // Merge image-capable entries from both ?kind=image and the main /v1/models response without collapsing channels
    const imageMap = new Map<string, DiscoveredModel>()
    for (const m of rawImageModels) imageMap.set(m.id, { ...m, kind: 'image' })
    for (const m of discovered) {
      if (looksLikeImageModel(m) && !imageMap.has(m.id)) {
        imageMap.set(m.id, { ...m, kind: 'image' })
      }
    }
    const imageModels = [...imageMap.values()]
    if (imageModels.length) imageError = undefined

    // Empty catalog recognition (reference section 七.1): verify GET /api/hello for Magpie identity
    if (discovered.length === 0 && imageModels.length === 0 && !speechModels?.length) {
      const hello = await checkMagpieHello(base, headers, Math.min(timeoutMs, 4000))
      if (hello.isMagpie) {
        return {
          ok: true,
          name: 'magpie',
          isMagpie: true,
          magpieEmpty: true,
          speechModels,
          speechError,
          imageError,
          endpoint: base,
          models: [],
          discovered: [],
          imageModels: [],
          message: '已连接 Magpie 网关，当前模型目录为空；请先在 Magpie 中添加上游渠道/订阅后刷新',
        }
      }
      return {
        ok: true,
        name: provider,
        isMagpie: false,
        endpoint: base,
        models: [],
        discovered: [],
        imageModels: [],
        message: '接口可连通，但未返回任何模型',
        speechModels,
        speechError,
        imageError,
      }
    }

    let isMagpie = magpieCatalog || imageMagpieCatalog
    if (!isMagpie && provider === 'magpie') {
      const hello = await checkMagpieHello(base, headers, Math.min(timeoutMs, 3000))
      isMagpie = hello.isMagpie
    }

    const markOpaque = (list: DiscoveredModel[]): DiscoveredModel[] =>
      isMagpie ? list.map((m) => ({ ...m, opaqueModelId: true as const })) : list

    return {
      ok: true,
      name: isMagpie ? 'magpie' : provider,
      isMagpie,
      magpieEmpty: false,
      endpoint: base,
      models: discovered.map((m) => m.id),
      discovered: markOpaque(discovered),
      imageModels: markOpaque(imageModels),
      speechModels: speechModels && markOpaque(speechModels),
      speechError,
      imageError,
    }
  } catch (error) {
    return {
      ok: false,
      endpoint: base,
      models: [],
      message:
        provider === 'magpie'
          ? '无法连接 Magpie 网关（' + base + '），请检查地址与服务状态'
          : error instanceof Error
            ? error.message
            : String(error),
    }
  }
}

function safeJsonParse(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw !== 'string') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

interface ConversationMessage {
  role: 'user' | 'assistant' | 'tool'
  text?: string
  images?: string[]
  media?: InlineMedia[]
  toolCalls?: AgentToolCall[]
  toolCallId?: string
  toolName?: string
  toolResult?: string
}

async function readSseStream(
  response: Response,
  protocol: Exclude<ApiProtocol, 'auto'>,
  onDelta?: (partialText: string) => void,
): Promise<AgentTurnOutput> {
  const reader = response.body?.getReader()
  if (!reader) return { text: '', toolCalls: [] }
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  let lastEmit = 0
  const emitDelta = () => {
    if (!onDelta) return
    const now = Date.now()
    if (now - lastEmit >= 45) {
      lastEmit = now
      onDelta(text)
    }
  }

  // Track partial tool calls across streaming chunks
  const chatToolAcc = new Map<number, { id: string; name: string; args: string }>()
  const respToolAcc = new Map<string, { id: string; name: string; args: string }>()
  const msgToolAcc = new Map<number, { id: string; name: string; args: string }>()
  const finalizedRespCalls: AgentToolCall[] = []

  const processEvent = (payload: string) => {
    const trimmed = payload.trim()
    if (!trimmed || trimmed === '[DONE]') return
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      return
    }
    if (protocol === 'chat-completions') {
      const delta = (obj.choices as { delta?: Record<string, unknown> }[] | undefined)?.[0]?.delta
      if (!delta) return
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content
        emitDelta()
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls as {
          index?: number
          id?: string
          function?: { name?: string; arguments?: string }
        }[]) {
          const idx = tc.index ?? 0
          const cur = chatToolAcc.get(idx) ?? { id: tc.id || 'call_' + idx, name: '', args: '' }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.name += tc.function.name
          if (tc.function?.arguments) cur.args += tc.function.arguments
          chatToolAcc.set(idx, cur)
        }
      }
    } else if (protocol === 'responses') {
      const evType = typeof obj.type === 'string' ? obj.type : ''
      if (evType === 'response.output_text.delta' && typeof obj.delta === 'string') {
        text += obj.delta
        emitDelta()
      } else if (evType === 'response.output_item.added') {
        const item = obj.item as Record<string, unknown> | undefined
        if (item?.type === 'function_call' && typeof item.name === 'string') {
          const key = String(item.id ?? item.call_id ?? respToolAcc.size)
          respToolAcc.set(key, {
            id: String(item.call_id ?? item.id ?? 'call_' + respToolAcc.size),
            name: item.name,
            args: typeof item.arguments === 'string' ? item.arguments : '',
          })
        }
      } else if (evType === 'response.function_call_arguments.delta') {
        const key = String(obj.item_id ?? '')
        const cur = respToolAcc.get(key)
        if (cur && typeof obj.delta === 'string') cur.args += obj.delta
      } else if (evType === 'response.output_item.done') {
        const item = obj.item as Record<string, unknown> | undefined
        if (item?.type === 'function_call' && typeof item.name === 'string') {
          const key = String(item.id ?? item.call_id ?? '')
          respToolAcc.delete(key)
          finalizedRespCalls.push({
            id: String(item.call_id ?? item.id ?? 'call_' + finalizedRespCalls.length),
            name: item.name,
            args: safeJsonParse(item.arguments),
          })
        }
      } else if (evType === 'response.completed') {
        const resp = obj.response as Record<string, unknown> | undefined
        if (!text && typeof resp?.output_text === 'string') text = resp.output_text
      }
    } else if (protocol === 'messages') {
      const evType = typeof obj.type === 'string' ? obj.type : ''
      if (evType === 'content_block_start') {
        const idx = Number(obj.index ?? 0)
        const block = obj.content_block as Record<string, unknown> | undefined
        if (block?.type === 'tool_use' && typeof block.name === 'string') {
          msgToolAcc.set(idx, {
            id: String(block.id ?? 'tu_' + idx),
            name: block.name,
            args: '',
          })
        }
      } else if (evType === 'content_block_delta') {
        const idx = Number(obj.index ?? 0)
        const delta = obj.delta as Record<string, unknown> | undefined
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          text += delta.text
          emitDelta()
        } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const cur = msgToolAcc.get(idx)
          if (cur) cur.args += delta.partial_json
        }
      }
    }
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.startsWith('data:')) processEvent(line.slice(5))
      }
    }
    if (buffer.startsWith('data:')) processEvent(buffer.slice(5))
  } finally {
    reader.releaseLock()
  }

  if (text && onDelta) onDelta(text)

  const toolCalls: AgentToolCall[] = []
  if (protocol === 'chat-completions') {
    for (const [, v] of [...chatToolAcc.entries()].sort((a, b) => a[0] - b[0])) {
      if (v.name) toolCalls.push({ id: v.id, name: v.name, args: safeJsonParse(v.args) })
    }
  } else if (protocol === 'responses') {
    toolCalls.push(...finalizedRespCalls)
    for (const v of respToolAcc.values()) {
      if (v.name) toolCalls.push({ id: v.id, name: v.name, args: safeJsonParse(v.args) })
    }
  } else if (protocol === 'messages') {
    for (const [, v] of [...msgToolAcc.entries()].sort((a, b) => a[0] - b[0])) {
      if (v.name) toolCalls.push({ id: v.id, name: v.name, args: safeJsonParse(v.args) })
    }
  }
  return { text: text.trim(), toolCalls }
}

async function sendTurn(
  protocol: Exclude<ApiProtocol, 'auto'>,
  provider: AssistantSettings['provider'],
  baseUrl: string,
  model: string,
  apiKey: string | undefined,
  systemPrompt: string,
  history: ConversationMessage[],
  tools: AgentToolSpec[],
  signal: AbortSignal,
  extra?: {
    isMagpie?: boolean
    sessionId?: string
    reasoningLevel?: string
    onDelta?: (partialText: string) => void
  },
): Promise<AgentTurnOutput> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const useMagpieAffinity =
    (provider === 'magpie' || !!extra?.isMagpie) &&
    (protocol === 'chat-completions' || protocol === 'messages' || protocol === 'responses')
  if (useMagpieAffinity && extra?.sessionId) {
    headers['x-session-affinity'] = extra.sessionId
  }

  let url = ''
  let body: Record<string, unknown> = {}

  if (provider === 'ollama' && protocol === 'chat-completions') {
    url = normalizeGatewayUrl(baseUrl + '/api/chat')
    const messages: Record<string, unknown>[] = [{ role: 'system', content: systemPrompt }]
    for (const msg of history) {
      if (msg.role === 'user') {
        const imgs = (msg.images ?? []).map((i) => splitDataUrl(i).data)
        messages.push({ role: 'user', content: msg.text ?? '', ...(imgs.length ? { images: imgs } : {}) })
      } else if (msg.role === 'assistant') {
        messages.push({
          role: 'assistant',
          content: msg.text ?? '',
          ...(msg.toolCalls?.length
            ? {
                tool_calls: msg.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: tc.args },
                })),
              }
            : {}),
        })
      } else if (msg.role === 'tool') {
        messages.push({ role: 'tool', content: msg.toolResult ?? '' })
      }
    }
    body = {
      model,
      stream: Boolean(extra?.onDelta),
      messages,
      ...(tools.length
        ? {
            tools: tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.inputSchema },
            })),
          }
        : {}),
    }
  } else if (protocol === 'responses') {
    url = normalizeGatewayUrl(ensureV1(baseUrl) + '/responses')
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey
    const input: Record<string, unknown>[] = []
    for (const msg of history) {
      if (msg.role === 'user') {
        const content: Record<string, unknown>[] = []
        if (msg.text) content.push({ type: 'input_text', text: msg.text })
        for (const img of msg.images ?? []) content.push({ type: 'input_image', image_url: img })
        input.push({ role: 'user', content })
      } else if (msg.role === 'assistant') {
        if (msg.text) {
          input.push({ role: 'assistant', content: [{ type: 'output_text', text: msg.text }] })
        }
        for (const tc of msg.toolCalls ?? []) {
          input.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.name,
            arguments: JSON.stringify(tc.args),
          })
        }
      } else if (msg.role === 'tool') {
        input.push({
          type: 'function_call_output',
          call_id: msg.toolCallId,
          output: msg.toolResult ?? '',
        })
      }
    }
    body = {
      model,
      instructions: systemPrompt,
      input,
      ...(extra?.onDelta ? { stream: true } : {}),
      ...(extra?.reasoningLevel ? { reasoning: { effort: extra.reasoningLevel } } : {}),
      ...(tools.length
        ? {
            tools: tools.map((t) => ({
              type: 'function',
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            })),
          }
        : {}),
    }
  } else if (protocol === 'messages') {
    url = normalizeGatewayUrl(ensureV1(baseUrl) + '/messages')
    headers['anthropic-version'] = '2023-06-01'
    if (apiKey) {
      headers['x-api-key'] = apiKey
      if (provider === 'magpie' || extra?.isMagpie) headers.Authorization = 'Bearer ' + apiKey
    }
    const messages: Record<string, unknown>[] = []
    for (const msg of history) {
      if (msg.role === 'user') {
        const blocks: Record<string, unknown>[] = []
        for (const img of msg.images ?? []) {
          const { mimeType, data } = splitDataUrl(img)
          blocks.push({ type: 'image', source: { type: 'base64', media_type: mimeType, data } })
        }
        if (msg.text) blocks.push({ type: 'text', text: msg.text })
        messages.push({ role: 'user', content: blocks.length === 1 && !msg.images?.length ? msg.text : blocks })
      } else if (msg.role === 'assistant') {
        const blocks: Record<string, unknown>[] = []
        if (msg.text) blocks.push({ type: 'text', text: msg.text })
        for (const tc of msg.toolCalls ?? []) {
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args })
        }
        messages.push({ role: 'assistant', content: blocks })
      } else if (msg.role === 'tool') {
        const content: unknown = msg.images?.length
          ? [
              { type: 'text', text: msg.toolResult ?? '' },
              ...msg.images.map((img) => {
                const { mimeType, data } = splitDataUrl(img)
                return { type: 'image', source: { type: 'base64', media_type: mimeType, data } }
              }),
            ]
          : (msg.toolResult ?? '')
        const block = { type: 'tool_result', tool_use_id: msg.toolCallId, content }
        const prev = messages.at(-1)
        if (prev?.role === 'user' && Array.isArray(prev.content)) {
          prev.content.push(block)
        } else {
          messages.push({ role: 'user', content: [block] })
        }
      }
    }
    body = {
      model,
      max_tokens: 2400,
      system: systemPrompt,
      messages,
      ...(extra?.onDelta ? { stream: true } : {}),
      ...(tools.length
        ? {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.inputSchema,
            })),
          }
        : {}),
    }
  } else if (protocol === 'gemini-v1beta') {
    const encodedModel = encodeModelPath(model)
    url = normalizeGatewayUrl(stripV1(baseUrl) + '/v1beta/models/' + encodedModel + ':generateContent')
    if (apiKey) {
      headers['x-goog-api-key'] = apiKey
      if (provider === 'magpie' || extra?.isMagpie) headers.Authorization = 'Bearer ' + apiKey
    }
    const contents: Record<string, unknown>[] = []
    for (const msg of history) {
      if (msg.role === 'user') {
        const parts: Record<string, unknown>[] = []
        for (const item of msg.media ?? []) {
          parts.push({ inlineData: { mimeType: item.mimeType, data: item.data } })
        }
        for (const img of msg.images ?? []) {
          const { mimeType, data } = splitDataUrl(img)
          parts.push({ inlineData: { mimeType, data } })
        }
        if (msg.text) parts.push({ text: msg.text })
        contents.push({ role: 'user', parts })
      } else if (msg.role === 'assistant') {
        const parts: Record<string, unknown>[] = []
        if (msg.text) parts.push({ text: msg.text })
        for (const tc of msg.toolCalls ?? []) {
          parts.push({ functionCall: { name: tc.name, args: tc.args } })
        }
        contents.push({ role: 'model', parts })
      } else if (msg.role === 'tool') {
        let parsedResp: Record<string, unknown> = { result: msg.toolResult ?? '' }
        try {
          const raw = JSON.parse(msg.toolResult ?? '')
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsedResp = raw
          else parsedResp = { result: raw }
        } catch {
          // keep wrapped text
        }
        const part = { functionResponse: { name: msg.toolName ?? 'tool', response: parsedResp } }
        const prev = contents.at(-1)
        if (prev?.role === 'user' && Array.isArray(prev.parts)) {
          prev.parts.push(part)
        } else {
          contents.push({ role: 'user', parts: [part] })
        }
      }
    }
    body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      ...(tools.length
        ? {
            tools: [
              {
                functionDeclarations: tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: cleanSchema(t.inputSchema),
                })),
              },
            ],
          }
        : {}),
    }
  } else {
    // OpenAI Chat Completions
    url = normalizeGatewayUrl(ensureV1(baseUrl) + '/chat/completions')
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey
    const messages: Record<string, unknown>[] = [{ role: 'system', content: systemPrompt }]
    for (const msg of history) {
      if (msg.role === 'user') {
        if (msg.images?.length) {
          const parts: Record<string, unknown>[] = []
          if (msg.text) parts.push({ type: 'text', text: msg.text })
          for (const img of msg.images) parts.push({ type: 'image_url', image_url: { url: img } })
          messages.push({ role: 'user', content: parts })
        } else {
          messages.push({ role: 'user', content: msg.text ?? '' })
        }
      } else if (msg.role === 'assistant') {
        messages.push({
          role: 'assistant',
          content: msg.text ?? null,
          ...(msg.toolCalls?.length
            ? {
                tool_calls: msg.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                })),
              }
            : {}),
        })
      } else if (msg.role === 'tool') {
        messages.push({ role: 'tool', tool_call_id: msg.toolCallId, content: msg.toolResult ?? '' })
      }
    }
    body = {
      model,
      stream: Boolean(extra?.onDelta),
      messages,
      ...(extra?.reasoningLevel ? { reasoning_effort: extra.reasoningLevel } : {}),
      ...(tools.length
        ? {
            tools: tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.inputSchema },
            })),
          }
        : {}),
    }
  }

  const hasMedia = history.some((m) => (m.media?.length ?? 0) > 0)
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(hasMedia ? 180000 : 120000)]),
  })
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 240)
    throw Error(`${provider}(${protocol}) 请求失败 ${response.status}${detail ? ': ' + detail : ''}`)
  }
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('text/event-stream')) {
    return readSseStream(response, protocol, extra?.onDelta)
  }
  const data = (await response.json()) as Record<string, unknown>

  if (protocol === 'responses') {
    const output = Array.isArray(data.output) ? (data.output as Record<string, unknown>[]) : []
    const toolCalls: AgentToolCall[] = []
    const textParts: string[] = []
    if (typeof data.output_text === 'string' && data.output_text) textParts.push(data.output_text)
    for (const item of output) {
      if (item.type === 'function_call' && typeof item.name === 'string') {
        toolCalls.push({
          id: String(item.call_id ?? item.id ?? 'call_' + toolCalls.length),
          name: item.name,
          args: safeJsonParse(item.arguments),
        })
      } else if (item.type === 'message' && Array.isArray(item.content)) {
        for (const block of item.content as Record<string, unknown>[]) {
          if ((block.type === 'output_text' || block.type === 'text') && typeof block.text === 'string') {
            if (!textParts.includes(block.text)) textParts.push(block.text)
          }
        }
      }
    }
    return { text: textParts.join('\n').trim(), toolCalls, rawAssistant: data }
  }

  if (protocol === 'messages') {
    const content = Array.isArray(data.content) ? (data.content as Record<string, unknown>[]) : []
    const toolCalls: AgentToolCall[] = []
    const textParts: string[] = []
    for (const block of content) {
      if (block.type === 'tool_use' && typeof block.name === 'string') {
        toolCalls.push({
          id: String(block.id ?? 'tu_' + toolCalls.length),
          name: block.name,
          args: safeJsonParse(block.input),
        })
      } else if (block.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text)
      }
    }
    return { text: textParts.join('\n').trim(), toolCalls, rawAssistant: data }
  }

  if (protocol === 'gemini-v1beta') {
    const candidates = Array.isArray(data.candidates) ? (data.candidates as Record<string, unknown>[]) : []
    const content = candidates[0]?.content as { parts?: Record<string, unknown>[] } | undefined
    const parts = Array.isArray(content?.parts) ? content.parts : []
    const toolCalls: AgentToolCall[] = []
    const textParts: string[] = []
    for (const part of parts) {
      const fc = part.functionCall as { name?: string; args?: Record<string, unknown> } | undefined
      if (fc?.name) {
        toolCalls.push({
          id: 'gfc_' + toolCalls.length + '_' + fc.name,
          name: fc.name,
          args: safeJsonParse(fc.args),
        })
      } else if (typeof part.text === 'string') {
        textParts.push(part.text)
      }
    }
    return { text: textParts.join('\n').trim(), toolCalls, rawAssistant: data }
  }

  const choiceMsg =
    ((data.choices as { message?: Record<string, unknown> }[] | undefined)?.[0]?.message ??
      (data.message as Record<string, unknown> | undefined)) ??
    {}
  const rawCalls = Array.isArray(choiceMsg.tool_calls)
    ? (choiceMsg.tool_calls as { id?: string; function?: { name?: string; arguments?: unknown } }[])
    : []
  const toolCalls: AgentToolCall[] = rawCalls
    .filter((c) => typeof c.function?.name === 'string')
    .map((c, idx) => ({
      id: c.id ?? 'call_' + idx,
      name: c.function!.name!,
      args: safeJsonParse(c.function!.arguments),
    }))
  const text = typeof choiceMsg.content === 'string' ? choiceMsg.content.trim() : ''
  return { text, toolCalls, rawAssistant: data }
}

export async function runAgentLoop(options: AgentCallOptions): Promise<{
  answer: string
  protocol: Exclude<ApiProtocol, 'auto'>
  toolHistory: { name: string; ok: boolean }[]
}> {
  const {
    settings,
    apiKey,
    systemPrompt,
    userText,
    priorHistory,
    images,
    media,
    tools = [],
    signal,
    onStep,
    onDelta,
    executeTool,
    discoveredModel,
    isMagpieGateway,
  } = options
  if (!settings.model.trim()) throw Error('请先在 AI 设置中填写或选择模型名称')
  const baseUrl = await resolveBaseUrl(settings)
  const protocol = resolveProtocol(
    settings.provider,
    settings.protocol,
    settings.model,
    discoveredModel?.ownedBy,
    settings.routeProtocols,
  )
  const isMagpie =
    settings.provider === 'magpie' ||
    !!isMagpieGateway ||
    discoveredModel?.discoveredSource?.kind === 'magpie'
  const sessionId = options.sessionId || randomUUID()
  const reasoningLevel = settings.reasoningLevel?.trim() || discoveredModel?.defaultReasoningLevel
  const history: ConversationMessage[] = [
    ...(priorHistory ?? [])
      .filter((turn) => turn.text.trim().length > 0)
      .slice(-16)
      .map((turn) => ({ role: turn.role, text: turn.text.slice(0, 4000) })),
    { role: 'user', text: userText, images, media },
  ]
  const toolHistory: { name: string; ok: boolean }[] = []
  const trace: string[] = []
  const maxSteps = options.maxSteps ?? 12
  const assertCurrent = () => {
    signal.throwIfAborted()
    options.assertCurrent?.()
  }

  for (let step = 0; step < maxSteps; step++) {
    const stageLabel = step === 0 ? `连接模型 (${protocol})` : `第 ${step + 1} 步推理`
    onStep?.(step, stageLabel, [...trace])
    assertCurrent()
    const turn = await sendTurn(
      protocol,
      settings.provider,
      baseUrl,
      settings.model,
      apiKey,
      systemPrompt,
      history,
      tools,
      signal,
      { isMagpie, sessionId, reasoningLevel, onDelta },
    )
    assertCurrent()
    if (!turn.toolCalls.length || !executeTool) {
      return {
        answer: turn.text || (toolHistory.length ? '已完成工具编排并生成提案。' : ''),
        protocol,
        toolHistory,
      }
    }
    history.push({ role: 'assistant', text: turn.text, toolCalls: turn.toolCalls })
    const stepImages: string[] = []
    for (const call of turn.toolCalls) {
      signal.throwIfAborted()
      const label = friendlyToolLabel(call.name)
      trace.push(`⏳ ${label}`)
      onStep?.(step, label, [...trace])
      assertCurrent()
      try {
        const result = await executeTool(call.name, call.args)
        assertCurrent()
        toolHistory.push({ name: call.name, ok: true })
        trace[trace.length - 1] = `✓ ${label}`
        onStep?.(step, label, [...trace])
        let toolImages: string[] | undefined
        let payload: unknown = result
        if (result && typeof result === 'object' && !Array.isArray(result) && '__images' in result) {
          const { __images, ...rest } = result as Record<string, unknown>
          if (Array.isArray(__images)) {
            toolImages = __images.filter((item): item is string => typeof item === 'string' && item.startsWith('data:image/'))
            if (toolImages.length && protocol !== 'messages') stepImages.push(...toolImages)
          }
          payload = rest
        }
        history.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          toolResult: JSON.stringify(payload).slice(0, 16000),
          ...(protocol === 'messages' && toolImages?.length ? { images: toolImages } : {}),
        })
      } catch (error) {
        assertCurrent()
        toolHistory.push({ name: call.name, ok: false })
        trace[trace.length - 1] = `✗ ${label}`
        onStep?.(step, label, [...trace])
        history.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          toolResult: JSON.stringify({
            error: settings.shareTranscript && settings.shareSkill && settings.shareFrames
              ? (error instanceof Error ? error.message : String(error))
              : '工具执行失败，请检查参数和共享设置',
          }),
        })
      }
    }
    // Non-Anthropic protocols don't accept images inside tool-output messages; deliver frames cleanly in a multimodal user turn.
    if (stepImages.length) {
      history.push({
        role: 'user',
        text: '以上为 preview_frame 捕获的真实合成画面。请结合画面检查构图、文字位置、遮挡与色彩后再继续编排或给出答复。',
        images: stepImages.slice(0, 4),
      })
    }
  }
  assertCurrent()
  const finalTurn = await sendTurn(
    protocol,
    settings.provider,
    baseUrl,
    settings.model,
    apiKey,
    systemPrompt,
    history,
    [],
    signal,
    { isMagpie, sessionId, reasoningLevel },
  )
  assertCurrent()
  return {
    answer: finalTurn.text || '已完成多步分析与操作提案。',
    protocol,
    toolHistory,
  }
}

export class ProposalAccumulator {
  working: Project
  operations: TimelineOperation[] = []
  intents: string[] = []
  deferred: TimelineOperation[] = []
  private hasAtomicSubProposal = false

  constructor(private readonly baseProject: Project) {
    this.working = baseProject
  }

  addProposal(p: PatchProposal) {
    if (p.atomic || p.intent === '分割片段') this.hasAtomicSubProposal = true
    const changes = p.operations.filter((op) => op.type !== 'generateSticker' && op.type !== 'builtinSound')
    if (changes.length) {
      this.working = apply(this.working, { ...p, operations: changes, baseRevision: this.working.revision })
      this.operations.push(...changes)
    }
    this.deferred.push(...p.operations.filter((op) => op.type === 'generateSticker' || op.type === 'builtinSound'))
    if (!this.intents.includes(p.summary)) this.intents.push(p.summary)
  }

  // Allow selective per-group acceptance when accumulated operations don't share newly created tracks or clips.
  private isIndependent(ops: TimelineOperation[]): boolean {
    if (this.hasAtomicSubProposal || (this.deferred.length > 0 && ops.length > 0)) return false
    if (ops.some((op) => op.type === 'remove' || op.type === 'addScene' || op.type === 'addAsset' || op.type === 'settings')) return false
    const touchedClips = new Set<string>()
    const createdTracks = new Set<string>()
    let currentNewTracks = new Set<string>()
    for (const op of ops) {
      if (op.type === 'addTrack') {
        createdTracks.add(op.track.id)
        currentNewTracks.add(op.track.id)
        continue
      }
      if (op.type === 'insert' || op.type === 'replace') {
        if (touchedClips.has(op.clip.id)) return false
        touchedClips.add(op.clip.id)
        if (createdTracks.has(op.clip.trackId) && !currentNewTracks.has(op.clip.trackId)) return false
      }
      currentNewTracks = new Set()
    }
    return true
  }

  build(): PatchProposal | null {
    if (this.operations.length || this.deferred.length) {
      const summary = this.intents.slice(0, 4).join(' + ') || 'AI 批量剪辑提案'
      const allOps = [...this.operations, ...this.deferred]
      const atomic = !this.isIndependent(this.operations)
      const combined: PatchProposal = {
        ...patch(this.baseProject, summary, allOps),
        projectId: this.baseProject.id,
        ...(atomic ? { atomic: true } : {}),
        actor: 'agent',
      }
      if (this.operations.length) apply(this.baseProject, { ...combined, operations: this.operations })
      return combined
    }
    return null
  }
}

const vlmParamValue = z.union([z.string().max(120), z.number(), z.boolean()])
const vlmHex = z.string().regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/)

export const vlmAnalysisResult = z.object({
  visualSummary: z.string().max(12000),
  tags: z.array(z.string().max(80)).max(20).default([]),
  colorGrade: z
    .object({
      preset: z.enum(['none', 'cinematic', 'vivid', 'warm', 'cool', 'bw', 'vintage', 'cyber']).optional(),
      brightness: z.number().min(-0.5).max(0.5).optional(),
      contrast: z.number().min(0.2).max(2.5).optional(),
      saturation: z.number().min(0).max(2.5).optional(),
      temperature: z.number().min(-0.5).max(0.5).optional(),
      tint: z.number().min(-0.5).max(0.5).optional(),
      vignette: z.number().min(0).max(1).optional(),
    })
    .optional(),
  captionStyle: z
    .object({
      size: z.number().int().min(12).max(240).optional(),
      hexColor: vlmHex.optional(),
      keywordColor: vlmHex.optional(),
      strokeColor: vlmHex.optional(),
      strokeWidth: z.number().min(0).max(24).optional(),
      backgroundColor: vlmHex.optional(),
      y: z.number().min(-0.5).max(0.5).optional(),
      bubble: z.string().max(40).optional(),
      fxTemplate: z.string().max(40).optional(),
      highlight: z.boolean().optional(),
    })
    .optional(),
  techniques: z
    .array(
      z.object({
        atSeconds: z.number().min(0).max(600),
        endSeconds: z.number().min(0).max(600).optional(),
        category: z.enum(['cut', 'transition', 'motion', 'text', 'sfx', 'color', 'pacing', 'other']),
        technique: z.string().min(1).max(120),
        params: z.record(z.string(), vlmParamValue).optional(),
        note: z.string().max(500).default(''),
      }),
    )
    .max(30)
    .default([]),
})
