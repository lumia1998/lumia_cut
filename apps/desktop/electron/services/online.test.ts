import {afterEach,expect,test,vi} from 'vitest'
import {Online} from './online'

vi.mock('electron',()=>({safeStorage:{decryptString:()=> 'test-only'},dialog:{}}))
afterEach(()=>vi.unstubAllGlobals())
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='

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
