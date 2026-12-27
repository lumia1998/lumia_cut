import {afterEach,expect,test,vi} from 'vitest'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {Online, speechPoses} from './online'
import { SECOND } from '@lumia/core-schema'

test('speech poses align SAPI clocks, retain bilabial closure and defer missing intervals to PCM', () => {
  const expected = '0004444400000..2222200000'
  expect(speechPoses('800,200,0\n120,200,2\n0,120,0\n600,200,6\n320,200,21', SECOND)).toBe(expected)
  expect(speechPoses('0,120,0\n165,200,2\n441,200,21\n827,200,6\n1103,200,0', SECOND)).toBe(expected)
  expect(speechPoses('0,100,2\n0,100,2\n500,100,0', SECOND)).toBeUndefined()
  expect(speechPoses('0,1000,0', SECOND)).toBeUndefined()
})

vi.mock('electron',()=>({safeStorage:{decryptString:()=> 'test-only'},dialog:{}}))
afterEach(()=>vi.unstubAllGlobals())
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='

test('Magpie respects the speech catalog and never replays a failed synthesis', async () => {
  const adapter = new Online('.')
  adapter.settings.provider = 'magpie'
  const endpoint = 'http://127.0.0.1:3425/v1'
  adapter.settings.endpoint = endpoint
  const requests: string[] = []
  let enabled = false
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      requests.push(JSON.parse(String(init.body)).model)
      return new Response(null, { status: 404 })
    }
    const kind = new URL(url).searchParams.get('kind')
    if (kind === 'speech') return Response.json({ data: enabled ? [{ id: 'local/studio-voice', kind: 'speech' }] : [] })
    return Response.json({ data: [{ id: 'local/test', owned_by: 'local' }] })
  })
  const speak = () => adapter.synthesizeSpeech('测试', { provider: 'magpie' }, tmpdir(), new AbortController().signal)
  await adapter.probe('magpie', endpoint)
  await expect(speak()).rejects.toThrow('未启用语音合成')
  expect(requests).toEqual([])
  enabled = true
  await adapter.probe('magpie', endpoint)
  await expect(speak()).rejects.toThrow('404')
  expect(requests).toEqual(['local/studio-voice'])
})

test.each(['openai','gemini'] as const)('image adapter %s checks key, request and returned image',async provider=>{
  const adapter=new Online('.')
  const signal=new AbortController().signal
  const send=vi.fn()
  vi.stubGlobal('fetch',send)
  await expect(adapter.image(provider,'指示箭头',signal)).rejects.toThrow(/配置/)
  expect(send).not.toHaveBeenCalled()
  Object.assign(adapter,{credentials:{[provider]:'fixture'}})
  const data=provider==='openai'?{data:[{b64_json:png}]}:{candidates:[{content:{parts:[{inlineData:{data:png}}]}}]}
  send.mockResolvedValueOnce(Response.json(data))
  const bytes=await adapter.image(provider,'指示箭头',signal)
  expect(bytes.toString('base64')).toBe(png)
  const [url,options]=send.mock.calls[0]
  expect(url).toContain(provider==='openai'?'/images/generations':':generateContent')
  expect(options.body).toContain('指示箭头')
  expect(options.body).not.toContain('test-only')
  send.mockResolvedValueOnce(Response.json({}))
  await expect(adapter.image(provider,'指示箭头',signal)).rejects.toThrow(/图片响应/)
})

test('a timed out drawing request is not replayed and the next manual request can succeed', async () => {
  const adapter = new Online('.')
  adapter.settings.imageProvider = 'magpie'
  adapter.settings.imageEndpoint = 'http://127.0.0.1:3425'
  const send = vi.fn().mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
    .mockResolvedValueOnce(Response.json({ data: [{ b64_json: png }] }))
  vi.stubGlobal('fetch', send)
  const draw = () => adapter.image('magpie', '气泡', new AbortController().signal, { model: 'test/banana' })
  await expect(draw()).rejects.toThrow(/绘图结果超时/)
  expect(send).toHaveBeenCalledTimes(1)
  expect((await draw()).toString('base64')).toBe(png)
  expect(send).toHaveBeenCalledTimes(2)
})

test('downloading the same search hit twice preserves the first project original', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-download-'))
  try {
    const directory = join(root, 'project')
    await mkdir(join(directory, 'media'), { recursive: true })
    const adapter = new Online(root)
    Object.assign(adapter, { credentials: { pixabay: 'fixture' } })
    const url = 'https://example.test/fixture.jpg'
    const send = vi.fn()
      .mockResolvedValueOnce(Response.json({ hits: [{ id: 1, user: 'fixture', pageURL: url, webformatURL: url, tags: 'image' }] }))
      .mockResolvedValueOnce(new Response('original'))
      .mockResolvedValueOnce(new Response('updated'))
    vi.stubGlobal('fetch', send)
    const [hit] = await adapter.search('pixabay', 'image')
    const { signal } = new AbortController()
    const first = await adapter.download(hit.id, directory, signal)
    const second = await adapter.download(hit.id, directory, signal)
    expect(first).not.toBe(second)
    expect(await readFile(first, 'utf8')).toBe('original')
    expect(await readFile(second, 'utf8')).toBe('updated')
    expect(await readdir(join(directory, 'media'))).toHaveLength(2)
    expect(await readdir(join(root, 'assets-cache'))).toEqual([])
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})
