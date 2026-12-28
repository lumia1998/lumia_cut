import { afterEach, expect, test, vi } from 'vitest'
import { allClips, SECOND, type AssistantSettings, type MediaAsset, type PatchProposal } from '@lumia/core-schema'
import { apply, createProject, insert, patch, uid } from '@lumia/editor-core'
import {
  discoveredMagpieSource,
  magpieRoutePreferenceKey,
  modelsEndpointUrl,
  normalizeGatewayUrl,
  parseDiscoveredModels,
  probeProviderEndpoint,
  ProposalAccumulator,
  resolveProtocol,
  runAgentLoop,
} from './agent'
import { Online } from './online'
import { Mcp } from './mcp'
import type { Studio } from './studio'

vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  dialog: {},
}))
afterEach(() => vi.unstubAllGlobals())

const baseSettings: AssistantSettings = {
  provider: 'magpie',
  protocol: 'auto',
  model: 'gpt-5-codex',
  endpoint: 'http://127.0.0.1:3425',
  shareTranscript: true,
  shareSkill: true,
  mcp: false,
  hotkey: 'F8',
  maxSeconds: 25,
}

test('modelsEndpointUrl normalizes base URLs with or without /v1, /backend-api/codex, and ?kind=image', () => {
  expect(modelsEndpointUrl('http://127.0.0.1:3425')).toBe('http://127.0.0.1:3425/v1/models')
  expect(modelsEndpointUrl('http://127.0.0.1:3425/')).toBe('http://127.0.0.1:3425/v1/models')
  expect(modelsEndpointUrl('http://127.0.0.1:3425/v1')).toBe('http://127.0.0.1:3425/v1/models')
  expect(modelsEndpointUrl('http://127.0.0.1:3425/v1/')).toBe('http://127.0.0.1:3425/v1/models')
  expect(modelsEndpointUrl('http://192.168.1.50:3425', 'image')).toBe(
    'http://192.168.1.50:3425/v1/models?kind=image',
  )
  expect(modelsEndpointUrl('http://127.0.0.1:8080/proxy')).toBe('http://127.0.0.1:8080/proxy/v1/models')
  expect(modelsEndpointUrl('http://127.0.0.1:3425/backend-api/codex')).toBe(
    'http://127.0.0.1:3425/backend-api/codex/models',
  )
  // Arbitrary LAN IP and HTTPS gateway URLs are allowed; non-HTTP(S) schemes are blocked
  expect(normalizeGatewayUrl('http://192.168.1.50:3425/v1/models')).toBe('http://192.168.1.50:3425/v1/models')
  expect(normalizeGatewayUrl('http://100.64.0.9:3425/v1/responses')).toBe('http://100.64.0.9:3425/v1/responses')
  expect(normalizeGatewayUrl('https://magpie.example.com/v1/models')).toBe('https://magpie.example.com/v1/models')
  expect(() => normalizeGatewayUrl('file:///etc/passwd')).toThrow(/HTTP/)
})

test('discoveredMagpieSource and parseDiscoveredModels keep opaque multi-channel IDs distinct', () => {
  expect(discoveredMagpieSource({ id: 'foo', owned_by: 'openai' })).toBeUndefined()
  expect(
    discoveredMagpieSource({
      id: 'channel-a/claude-sonnet',
      display_name: 'Claude Sonnet',
      owned_by: 'anthropic',
      magpie_label: 'Claude Sonnet · Channel A',
    }),
  ).toEqual({
    kind: 'magpie',
    providerId: 'anthropic',
    label: 'Claude Sonnet · Channel A',
    discoveredName: 'Claude Sonnet',
  })

  const { models, magpieCatalog } = parseDiscoveredModels([
    {
      id: 'chatgpt/foo',
      display_name: 'Foo',
      owned_by: 'chatgpt',
      magpie_label: 'Foo · ChatGPT',
      pricing: { prompt: '0.000003', completion: '0.000015' },
      supported_reasoning_levels: ['low', 'medium', 'high'],
      default_reasoning_level: 'medium',
    },
    {
      id: 'foo',
      display_name: 'Foo',
      owned_by: 'direct',
      magpie_label: 'Foo · Direct',
    },
    {
      id: 'xai/foo',
      display_name: 'Foo',
      owned_by: 'xai',
      magpie_label: 'Foo · xAI',
    },
  ])

  expect(magpieCatalog).toBe(true)
  expect(models.map((m) => m.id)).toEqual(['chatgpt/foo', 'foo', 'xai/foo'])
  expect(models.every((m) => m.opaqueModelId === true)).toBe(true)
  expect(models[0].pricing).toEqual({ prompt: '0.000003', completion: '0.000015' })
  expect(models[0].supportedReasoningLevels).toEqual(['low', 'medium', 'high'])
  expect(models[0].defaultReasoningLevel).toBe('medium')
})

test('resolveProtocol routes Magpie models and respects per-route protocol preferences', () => {
  expect(resolveProtocol('magpie', 'auto', 'gpt-5-codex')).toBe('responses')
  expect(resolveProtocol('magpie', 'auto', 'channel-a/claude-sonnet', 'anthropic')).toBe('messages')
  expect(resolveProtocol('magpie', 'auto', 'google/gemini-2.5-pro', 'google')).toBe('gemini-v1beta')
  expect(resolveProtocol('magpie', 'auto', 'deepseek-chat')).toBe('chat-completions')
  expect(resolveProtocol('magpie', 'responses', 'claude-sonnet-4-6')).toBe('responses')
  expect(resolveProtocol('openai', 'responses', 'gpt-4.1')).toBe('responses')
  expect(resolveProtocol('gemini', 'auto', 'gemini-2.5-flash')).toBe('gemini-v1beta')
  expect(resolveProtocol('anthropic', 'auto', 'claude-sonnet-4-6')).toBe('messages')

  const routeProtocols = {
    [magpieRoutePreferenceKey('chatgpt/foo')]: 'responses' as const,
    [magpieRoutePreferenceKey('xai/foo')]: 'chat-completions' as const,
    [magpieRoutePreferenceKey('channel-b/claude-sonnet')]: 'chat-completions' as const,
  }
  expect(resolveProtocol('magpie', 'auto', 'chatgpt/foo', 'chatgpt', routeProtocols)).toBe('responses')
  expect(resolveProtocol('magpie', 'auto', 'xai/foo', 'xai', routeProtocols)).toBe('chat-completions')
  expect(resolveProtocol('magpie', 'auto', 'channel-b/claude-sonnet', 'channel-b', routeProtocols)).toBe(
    'chat-completions',
  )
  expect(resolveProtocol('magpie', 'auto', 'channel-a/claude-sonnet', 'anthropic', routeProtocols)).toBe(
    'messages',
  )
})

test('probeProviderEndpoint queries /v1/models and ?kind=image, works on LAN IPs, and detects custom ports', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  send.mockResolvedValueOnce(
    Response.json({
      object: 'list',
      data: [
        {
          id: 'channel-a/claude-sonnet',
          display_name: 'Claude Sonnet',
          owned_by: 'anthropic',
          magpie_label: 'Claude Sonnet · Channel A',
          pricing: { prompt: '0.000003', completion: '0.000015' },
        },
        {
          id: 'channel-b/claude-sonnet',
          display_name: 'Claude Sonnet',
          owned_by: 'channel-b',
          magpie_label: 'Claude Sonnet · Channel B',
        },
        {
          id: 'openai/gpt-5-codex',
          owned_by: 'openai',
          magpie_label: 'GPT-5 Codex',
          supported_reasoning_levels: ['low', 'high'],
          default_reasoning_level: 'high',
        },
      ],
    }),
  )
  // Second call: Magpie image model discovery (`GET /v1/models?kind=image`)
  send.mockResolvedValueOnce(
    Response.json({
      object: 'list',
      data: [
        {
          id: 'google/gemini-2.5-flash-image',
          display_name: 'Nano Banana',
          owned_by: 'google',
          magpie_label: 'Nano Banana · Google',
          kind: 'image',
          modalities: { output: ['image'] },
        },
        {
          id: 'openai/gpt-image-2',
          display_name: 'GPT Image 2',
          owned_by: 'openai',
          magpie_label: 'GPT Image 2 · OpenAI',
          kind: 'image',
        },
      ],
    }),
  )
  send.mockResolvedValueOnce(Response.json({ data: [{ id: 'channel/voice', kind: 'speech' }] }))
  const probe = await probeProviderEndpoint('magpie', 'http://192.168.1.50:3425/v1', 'magpie-secret')
  expect(probe.ok).toBe(true)
  expect(probe.isMagpie).toBe(true)
  expect(probe.magpieEmpty).toBe(false)
  expect(probe.name).toBe('magpie')
  expect(probe.models).toEqual(['channel-a/claude-sonnet', 'channel-b/claude-sonnet', 'openai/gpt-5-codex'])
  expect(probe.discovered?.[0].opaqueModelId).toBe(true)
  expect(probe.discovered?.[0].magpieLabel).toBe('Claude Sonnet · Channel A')
  expect(probe.discovered?.[0].recommendedProtocol).toBe('messages')
  expect(probe.discovered?.[2].recommendedProtocol).toBe('responses')
  expect(probe.imageModels?.map((m) => m.id)).toEqual(['google/gemini-2.5-flash-image', 'openai/gpt-image-2'])
  expect(probe.imageModels?.every((m) => m.kind === 'image' && m.opaqueModelId === true)).toBe(true)
  expect(probe.speechModels).toMatchObject([{ id: 'channel/voice', kind: 'audio', opaqueModelId: true }])
  expect(send).toHaveBeenCalledTimes(3)
  expect(send.mock.calls[0][0]).toBe('http://192.168.1.50:3425/v1/models')
  expect(send.mock.calls[1][0]).toBe('http://192.168.1.50:3425/v1/models?kind=image')
  expect(send.mock.calls[2][0]).toBe('http://192.168.1.50:3425/v1/models?kind=speech')
  expect(send.mock.calls[0][1].headers).toMatchObject({
    Authorization: 'Bearer magpie-secret',
    'x-api-key': 'magpie-secret',
    'anthropic-version': '2023-06-01',
  })

  // Custom LAN URL via generic openai provider still identifies Magpie from magpie_label + owned_by
  send.mockResolvedValueOnce(
    Response.json({
      object: 'list',
      data: [{ id: 'chatgpt/foo', owned_by: 'chatgpt', magpie_label: 'Foo · Custom Port' }],
    }),
  )
  send.mockResolvedValueOnce(Response.json({ object: 'list', data: [] }))
  send.mockResolvedValueOnce(Response.json({ data: [{ id: 'chatgpt/foo' }] }))
  const custom = await probeProviderEndpoint('openai', 'http://10.0.0.8:4425')
  expect(custom.ok).toBe(true)
  expect(custom.speechModels).toEqual([])
  expect(custom.isMagpie).toBe(true)
  expect(custom.name).toBe('magpie')
  expect(custom.discovered?.[0].opaqueModelId).toBe(true)
})

test('probeProviderEndpoint recognizes empty Magpie catalog via GET /api/hello', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  send.mockResolvedValueOnce(Response.json({ object: 'list', data: [] }))
  send.mockResolvedValueOnce(Response.json({ object: 'list', data: [] }))
  send.mockResolvedValueOnce(Response.json({ object: 'list', data: [] }))
  send.mockResolvedValueOnce(Response.json({ name: 'magpie', version: '0.10.0' }))

  const probe = await probeProviderEndpoint('magpie', 'http://192.168.1.50:3425')
  expect(probe.ok).toBe(true)
  expect(probe.isMagpie).toBe(true)
  expect(probe.magpieEmpty).toBe(true)
  expect(probe.models).toEqual([])
  expect(send.mock.calls[0][0]).toBe('http://192.168.1.50:3425/v1/models')
  expect(send.mock.calls[1][0]).toBe('http://192.168.1.50:3425/v1/models?kind=image')
  expect(probe.speechModels).toEqual([])
  expect(send.mock.calls[3][0]).toBe('http://192.168.1.50:3425/api/hello')

  // Non-Magpie empty endpoint is NOT marked as magpieEmpty
  send.mockResolvedValueOnce(Response.json({ object: 'list', data: [] }))
  send.mockResolvedValueOnce(new Response('not found', { status: 404 }))
  const other = await probeProviderEndpoint('openai', 'http://192.168.1.99:9999')
  expect(other.ok).toBe(true)
  expect(other.isMagpie).toBe(false)
  expect(other.magpieEmpty).toBeUndefined()
})

test('runAgentLoop sends x-session-affinity, opaque model ID, and reasoning effort for Magpie', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)

  // 1. OpenAI Responses with opaque ID + reasoning.effort + x-session-affinity
  send.mockResolvedValueOnce(Response.json({ output_text: 'ok responses' }))
  await runAgentLoop({
    settings: { ...baseSettings, model: 'channel-a/gpt-5-codex', protocol: 'responses', reasoningLevel: 'high' },
    apiKey: 'mp-key',
    systemPrompt: 'sys',
    userText: 'hi',
    signal: new AbortController().signal,
    sessionId: 'sess-123',
    isMagpieGateway: true,
  })
  expect(send.mock.calls[0][0]).toBe('http://127.0.0.1:3425/v1/responses')
  expect(send.mock.calls[0][1].headers['x-session-affinity']).toBe('sess-123')
  const respBody = JSON.parse(String(send.mock.calls[0][1].body))
  expect(respBody.model).toBe('channel-a/gpt-5-codex')
  expect(respBody.reasoning).toEqual({ effort: 'high' })

  // 2. Anthropic Messages with opaque ID + x-session-affinity + Bearer & x-api-key
  send.mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: 'ok messages' }] }))
  await runAgentLoop({
    settings: { ...baseSettings, model: 'channel-b/claude-sonnet', protocol: 'messages' },
    apiKey: 'mp-key',
    systemPrompt: 'sys',
    userText: 'hi',
    signal: new AbortController().signal,
    sessionId: 'sess-456',
    isMagpieGateway: true,
  })
  expect(send.mock.calls[1][0]).toBe('http://127.0.0.1:3425/v1/messages')
  expect(send.mock.calls[1][1].headers).toMatchObject({
    'x-session-affinity': 'sess-456',
    'x-api-key': 'mp-key',
    Authorization: 'Bearer mp-key',
    'anthropic-version': '2023-06-01',
  })
  expect(JSON.parse(String(send.mock.calls[1][1].body)).model).toBe('channel-b/claude-sonnet')

  // 3. OpenAI Chat Completions with reasoning_effort + x-session-affinity
  send.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok chat' } }] }))
  await runAgentLoop({
    settings: { ...baseSettings, model: 'xai/foo', protocol: 'chat-completions', reasoningLevel: 'medium' },
    systemPrompt: 'sys',
    userText: 'hi',
    signal: new AbortController().signal,
    sessionId: 'sess-789',
    isMagpieGateway: true,
  })
  expect(send.mock.calls[2][0]).toBe('http://127.0.0.1:3425/v1/chat/completions')
  expect(send.mock.calls[2][1].headers['x-session-affinity']).toBe('sess-789')
  const chatBody = JSON.parse(String(send.mock.calls[2][1].body))
  expect(chatBody.model).toBe('xai/foo')
  expect(chatBody.reasoning_effort).toBe('medium')
})

test.each(['responses', 'chat-completions', 'messages', 'gemini-v1beta'] as const)(
  'multi-step agent loop executes tools and finishes cleanly on protocol %s',
  async (protocol) => {
    const send = vi.fn()
    vi.stubGlobal('fetch', send)
    if (protocol === 'responses') {
      send.mockResolvedValueOnce(
        Response.json({
          output: [{ type: 'function_call', call_id: 'c1', name: 'list_builtin_sfx', arguments: '{}' }],
        }),
      )
      send.mockResolvedValueOnce(Response.json({ output_text: '已查到 10 条内置 CC0 音效。' }))
    } else if (protocol === 'messages') {
      send.mockResolvedValueOnce(
        Response.json({
          content: [{ type: 'tool_use', id: 'tu1', name: 'list_builtin_sfx', input: {} }],
        }),
      )
      send.mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: '已查到 10 条内置 CC0 音效。' }] }))
    } else if (protocol === 'gemini-v1beta') {
      send.mockResolvedValueOnce(
        Response.json({
          candidates: [{ content: { parts: [{ functionCall: { name: 'list_builtin_sfx', args: {} } }] } }],
        }),
      )
      send.mockResolvedValueOnce(
        Response.json({
          candidates: [{ content: { parts: [{ text: '已查到 10 条内置 CC0 音效。' }] } }],
        }),
      )
    } else {
      send.mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              message: {
                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'list_builtin_sfx', arguments: '{}' } }],
              },
            },
          ],
        }),
      )
      send.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '已查到 10 条内置 CC0 音效。' } }] }))
    }

    const executed: string[] = []
    const res = await runAgentLoop({
      settings: { ...baseSettings, protocol },
      systemPrompt: '你是测试助手',
      userText: '列出内置音效',
      tools: [{ name: 'list_builtin_sfx', description: '列出音效', inputSchema: { type: 'object' }, readOnly: true }],
      signal: new AbortController().signal,
      executeTool: async (name) => {
        executed.push(name)
        return [{ id: 'whoosh-fast' }]
      },
    })
    expect(executed).toEqual(['list_builtin_sfx'])
    expect(res.protocol).toBe(protocol)
    expect(res.answer).toContain('CC0')
    expect(send).toHaveBeenCalledTimes(2)
    const firstUrl = String(send.mock.calls[0][0])
    if (protocol === 'responses') expect(firstUrl).toContain('/v1/responses')
    if (protocol === 'messages') expect(firstUrl).toContain('/v1/messages')
    if (protocol === 'gemini-v1beta') expect(firstUrl).toContain('/v1beta/models/')
    if (protocol === 'chat-completions') expect(firstUrl).toContain('/v1/chat/completions')
  },
)

test('ProposalAccumulator merges multiple propose_* edits across virtual project steps', () => {
  const video: MediaAsset = {
    id: uid(),
    name: 'demo.mp4',
    kind: 'video',
    sourcePath: 'demo.mp4',
    durationTicks: 6 * SECOND,
    hasAudio: true,
    hash: 'a'.repeat(64),
  }
  const base = createProject('竖屏项目', { width: 1080, height: 1920 })
  const p = apply(base, patch(base, '导入', [{ type: 'addAsset', asset: video }, ...insert(base, video, 0)]))
  const mcp = new Mcp('.', () => {})
  mcp.project = p
  const clipId = allClips(p.tracks)[0].id
  const acc = new ProposalAccumulator(p)

  acc.addProposal(mcp.call('propose_speed', { clipId, speed: 2 }, acc.working) as PatchProposal)
  acc.addProposal(mcp.call('propose_filter', { clipId, preset: 'cinematic' }, acc.working) as PatchProposal)
  acc.addProposal(
    mcp.call('propose_transition', { clipId, side: 'in', type: 'fade-white' }, acc.working) as PatchProposal,
  )
  acc.addProposal(
    mcp.call(
      'propose_hyperframe_fx',
      { at: SECOND, duration: 2 * SECOND, text: '高能卡点', template: 'pop', hexColor: '#ffaa00' },
      acc.working,
    ) as PatchProposal,
  )

  const combined = acc.build()!
  expect(combined.operations.length).toBeGreaterThanOrEqual(4)
  const applied = apply(p, combined)
  const editedVideo = applied.tracks.main.clips[0]
  expect(editedVideo.kind).toBe('video')
  if (editedVideo.kind === 'video') {
    expect(editedVideo.speed).toBe(2)
    expect(editedVideo.end - editedVideo.start).toBe(3 * SECOND)
    expect(editedVideo.filter?.preset).toBe('cinematic')
    expect(editedVideo.transitionIn?.type).toBe('fade-white')
  }
  expect(allClips(applied.tracks).some((c) => c.kind === 'text' && c.hexColor === '#ffaa00')).toBe(true)
})

test('Gemini Nano Banana & GPT Image 2 request native transparent PNG', async () => {
  // 1x1 RGBA PNG (colorType=6 at byte 25)
  const rgbaPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )

  const adapter = new Online('.')
  Object.assign(adapter, { credentials: { gemini: 'key', openai: 'key' } })
  const send = vi.fn()
  vi.stubGlobal('fetch', send)

  // Gemini with custom Nano Banana model & native transparent config
  send.mockResolvedValueOnce(
    Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: rgbaPng.toString('base64') } }] } }] }),
  )
  const gBytes = await adapter.image('gemini', '火焰光效贴纸', new AbortController().signal, {
    model: 'gemini-nano-banana-3',
    transparent: true,
  })
  expect(gBytes.equals(rgbaPng)).toBe(true)
  expect(send.mock.calls[0][0]).toContain('gemini-nano-banana-3:generateContent')
  expect(String(send.mock.calls[0][1].body)).toContain('"TRANSPARENT"')

  // GPT Image 2 returning URL instead of b64_json
  send.mockResolvedValueOnce(Response.json({ data: [{ url: 'https://cdn.example.com/fx.png' }] }))
  send.mockResolvedValueOnce(new Response(rgbaPng, { status: 200 }))
  const oBytes = await adapter.image('openai', '漫画爆炸气泡', new AbortController().signal, {
    model: 'gpt-image-2',
    transparent: true,
  })
  expect(oBytes.equals(rgbaPng)).toBe(true)
  expect(String(send.mock.calls[1][1].body)).toContain('"gpt-image-2"')
  expect(String(send.mock.calls[1][1].body)).toContain('"output_format":"png"')
})

test('Magpie LAN image generation sends one POST per explicit request, including after 400 and 404', async () => {
  const rgbaPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  const adapter = new Online('.')
  adapter.settings = {
    ...adapter.settings,
    provider: 'magpie',
    endpoint: 'http://192.168.1.50:3425/v1',
    imageProvider: 'magpie',
    imageProtocol: 'auto',
    imageModel: 'openai/gpt-image-2',
  }
  Object.assign(adapter, { credentials: { magpie: Buffer.from('mp-lan-key').toString('base64') } })

  const send = vi.fn()
  vi.stubGlobal('fetch', send)

  // 1. Unified Magpie /v1/images/generations on LAN IP without duplicating /v1/v1, returning LAN HTTP image URL
  send.mockResolvedValueOnce(Response.json({ data: [{ url: 'http://192.168.1.50:3425/files/out.png' }] }))
  send.mockResolvedValueOnce(new Response(rgbaPng, { status: 200 }))
  const bytes1 = await adapter.image('magpie', '赛博故障光效', new AbortController().signal, {
    model: 'openai/gpt-image-2',
    transparent: true,
  })
  expect(bytes1.equals(rgbaPng)).toBe(true)
  expect(send.mock.calls[0][0]).toBe('http://192.168.1.50:3425/v1/images/generations')
  expect(send.mock.calls[0][1].headers['x-session-affinity']).toBeTruthy()
  expect(send.mock.calls[0][1].headers.Authorization).toBe('Bearer mp-lan-key')
  expect(JSON.parse(String(send.mock.calls[0][1].body)).model).toBe('openai/gpt-image-2')

  // The user must explicitly choose a different background mode after a rejection.
  send.mockClear()
  send.mockResolvedValueOnce(new Response('unsupported param', { status: 400 }))
  await expect(adapter.image('magpie', '炫彩粒子', new AbortController().signal, {
    model: 'flux/flux-pro',
    transparent: true,
  })).rejects.toThrow(/400.*生成后去背景/)
  expect(send).toHaveBeenCalledTimes(1)
  expect(String(send.mock.calls[0][1].body)).toContain('"background":"transparent"')
  send.mockResolvedValueOnce(Response.json({ data: [{ b64_json: rgbaPng.toString('base64') }] }))
  const bytes2 = await adapter.image('magpie', '炫彩粒子', new AbortController().signal, {
    model: 'flux/flux-pro',
    transparent: false,
  })
  expect(bytes2.equals(rgbaPng)).toBe(true)
  expect(send).toHaveBeenCalledTimes(2)
  expect(String(send.mock.calls[1][1].body)).not.toContain('"background"')

  // A protocol change is also a new, explicit request.
  send.mockClear()
  send.mockResolvedValueOnce(new Response('not found', { status: 404 }))
  await expect(adapter.image('magpie', '卡通星星贴纸', new AbortController().signal, {
    model: 'google/gemini-2.5-flash-image',
  })).rejects.toThrow(/404/)
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0][0]).toBe('http://192.168.1.50:3425/v1/images/generations')
  send.mockResolvedValueOnce(
    Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: rgbaPng.toString('base64') } }] } }] }),
  )
  const bytes3 = await adapter.image('magpie', '卡通星星贴纸', new AbortController().signal, {
    model: 'google/gemini-2.5-flash-image',
    transparent: true,
    protocol: 'gemini-v1beta',
  })
  expect(bytes3.equals(rgbaPng)).toBe(true)
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[1][0]).toBe(
    'http://192.168.1.50:3425/v1beta/models/google/gemini-2.5-flash-image:generateContent',
  )
})

test('Workshop natural-language learning tools capture segment and append annotations via Agent', async () => {
  const captured: unknown[] = []
  const annotated: unknown[] = []
  const mcp = new Mcp('.', () => {})
  mcp.studio = {
    skills: { attached: { id: 'sk1', name: '博主风' } },
    media: {
      getReference: (id: string) => ({
        id,
        name: 'ref.mp4',
        duration: 20 * SECOND,
        offset: 0,
        candidates: [{ at: 4 * SECOND, reason: '镜头切换' }],
      }),
    },
    captureFromAgent: async (params: unknown) => {
      captured.push(params)
      return { evidenceId: 'ev1', title: '开场卡点', revision: 2 }
    },
    appendAnnotationFromAgent: async (s: string, e: string, ann: unknown) => {
      annotated.push({ s, e, ann })
      return { evidenceId: e, annotationId: 'a1', totalAnnotations: 1 }
    },
  } as unknown as Studio

  const info = mcp.call('inspect_reference_video', {}, undefined, { skillId: 'sk1', referenceId: 'ref1' })
  expect(info).toMatchObject({ id: 'ref1', durationSeconds: 20 })

  const capRes = await mcp.call(
    'learn_reference_segment',
    {
      startSeconds: 2,
      endSeconds: 9,
      title: '开场卡点',
      tags: ['闪白', '快切'],
      note: '自然语言描述学习',
      techniques: [{ atSeconds: 2.5, category: 'transition', technique: 'fade-white', note: '重音闪白' }],
    },
    undefined,
    { skillId: 'sk1', referenceId: 'ref1' },
  )
  expect(capRes).toMatchObject({ evidenceId: 'ev1' })
  expect(captured).toHaveLength(1)

  const annRes = await mcp.call(
    'annotate_evidence_technique',
    { evidenceId: 'ev1', atSeconds: 3.1, category: 'sfx', technique: 'whoosh-fast', note: '转场呼啸' },
    undefined,
    { skillId: 'sk1' },
  )
  expect(annRes).toMatchObject({ evidenceId: 'ev1', totalAnnotations: 1 })
  expect(annotated).toHaveLength(1)
})

test('runAgentLoop parses SSE text/event-stream deltas and streamed tool calls cleanly', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  const sseBody = (events: unknown[]) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })

  // Turn 1: streamed tool call
  send.mockResolvedValueOnce(
    sseBody([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'list_builtin_sfx', arguments: '' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] },
    ]),
  )
  // Turn 2: streamed Chinese answer chunks
  send.mockResolvedValueOnce(
    sseBody([
      { choices: [{ delta: { content: '已为你' } }] },
      { choices: [{ delta: { content: '匹配音效。' } }] },
    ]),
  )

  const partials: string[] = []
  const traces: string[][] = []
  const res = await runAgentLoop({
    settings: { ...baseSettings, protocol: 'chat-completions' },
    systemPrompt: 'sys',
    userText: '找音效',
    tools: [{ name: 'list_builtin_sfx', description: '列出音效', inputSchema: { type: 'object' }, readOnly: true }],
    signal: new AbortController().signal,
    onStep: (_s, _st, tr) => {
      if (tr) traces.push(tr)
    },
    onDelta: (txt) => partials.push(txt),
    executeTool: async () => [{ id: 'whoosh-fast' }],
  })
  expect(res.answer).toBe('已为你匹配音效。')
  expect(partials.at(-1)).toBe('已为你匹配音效。')
  expect(traces.some((t) => t.some((line) => line.includes('✓ 查看内置 CC0 音效库')))).toBe(true)
})

test('runAgentLoop threads priorHistory and feeds preview_frame images back into multimodal tool turns', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  const sampleImage = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='

  // OpenAI chat-completions path: turn 1 calls preview_frame, turn 2 receives multimodal image feedback
  send.mockResolvedValueOnce(
    Response.json({
      choices: [{
        message: {
          content: '',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'preview_frame', arguments: '{"at":120000}' } }],
        },
      }],
    }),
  )
  send.mockResolvedValueOnce(
    Response.json({
      choices: [{ message: { content: '已检查画面，文字居中且无遮挡。' } }],
    }),
  )

  const res = await runAgentLoop({
    settings: { ...baseSettings, protocol: 'chat-completions' },
    systemPrompt: 'sys',
    priorHistory: [
      { role: 'user', text: '开头加个标题' },
      { role: 'assistant', text: '已生成标题提案。' },
    ],
    userText: '帮我看下第 1 秒画面有没有遮挡',
    tools: [{ name: 'preview_frame', description: '截帧', inputSchema: { type: 'object' }, readOnly: true }],
    signal: new AbortController().signal,
    executeTool: async () => ({ at: 120000, width: 640, height: 360, __images: [sampleImage] }),
  })
  expect(res.answer).toBe('已检查画面，文字居中且无遮挡。')
  const turn1Body = JSON.parse(String(send.mock.calls[0][1].body))
  expect(turn1Body.messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
  const turn2Body = JSON.parse(String(send.mock.calls[1][1].body))
  const multimodalMsg = turn2Body.messages.at(-1)
  expect(multimodalMsg.role).toBe('user')
  expect(multimodalMsg.content.some((part: { type: string; image_url?: { url: string } }) =>
    part.type === 'image_url' && part.image_url?.url === sampleImage)).toBe(true)

  // Anthropic messages path: embeds image directly inside tool_result content block
  send.mockReset()
  send.mockResolvedValueOnce(
    Response.json({
      content: [{ type: 'tool_use', id: 'tu_1', name: 'preview_frame', input: { at: 0 } }],
    }),
  )
  send.mockResolvedValueOnce(
    Response.json({
      content: [{ type: 'text', text: '已确认构图正常。' }],
    }),
  )
  const claude = await runAgentLoop({
    settings: { ...baseSettings, provider: 'anthropic', protocol: 'messages', model: 'claude-sonnet-4-6' },
    apiKey: 'sk-test',
    systemPrompt: 'sys',
    userText: '检查首帧',
    tools: [{ name: 'preview_frame', description: '截帧', inputSchema: { type: 'object' }, readOnly: true }],
    signal: new AbortController().signal,
    executeTool: async () => ({ at: 0, width: 640, height: 360, __images: [sampleImage] }),
  })
  expect(claude.answer).toBe('已确认构图正常。')
  const claudeTurn2 = JSON.parse(String(send.mock.calls[1][1].body))
  const toolResultBlock = claudeTurn2.messages.at(-1).content[0]
  expect(toolResultBlock.type).toBe('tool_result')
  expect(Array.isArray(toolResultBlock.content)).toBe(true)
  expect(toolResultBlock.content.some((b: { type: string }) => b.type === 'image')).toBe(true)
})
