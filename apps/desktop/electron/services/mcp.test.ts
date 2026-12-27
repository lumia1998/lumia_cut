import { expect, test } from 'vitest'
import { SECOND,proposal,allClips } from '@lumia/core-schema'
import { apply, createProject, insert, patch } from '@lumia/editor-core'
import { Mcp } from './mcp'
import type { Studio } from './studio'

test('mounted evidence and semantic tools use read-only context',async()=>{
  const mcp=new Mcp('.',()=>{})
  mcp.project=createProject()
  mcp.studio={
    skills:{attached:{id:'workshop',name:'风格'},search:async(id:string,query:string,limit:number)=>[{id,query,limit}]},
    search:async(query:string)=>[{name:query}]
  } as unknown as Studio
  expect(mcp.summary(false)?.skill).toBeUndefined()
  expect(mcp.summary()?.skill).toBe('风格')
  expect(await mcp.call('load_skill_evidences',{query:'镜头'})).toEqual([{id:'workshop',query:'镜头',limit:3}])
  expect(await mcp.call('search_sfx_semantic',{query:'掌声'})).toEqual([{name:'掌声'}])
  expect(mcp.call('search_fx_templates',{query:'花字'})).toHaveLength(14)
  expect(mcp.call('search_fx_templates',{query:'气泡'})).toHaveLength(18)
  const command = { text: '明天出发', at: SECOND, bubble: { template: 'comic' }, keywords: { terms: ['出发'], color: '#ff8022' } }
  const added = apply(mcp.project, proposal.parse(mcp.call('propose_add_text', command)))
  expect(added.tracks.overlay[0].clips[0]).toMatchObject({ bubble: command.bubble, keywords: command.keywords })
  expect(() => mcp.call('propose_add_text', { ...command, bubble: { template: '<script>' } })).toThrow()
  expect(()=>mcp.call('load_skill_evidences',{query:'',limit:100})).toThrow()
  expect(mcp.toolSpecs(true).some(t=>t.name.startsWith('search_'))).toBe(false)
})

test('MCP exposes proposal tools and builds validated text/trim proposals', () => {
  const mcp = new Mcp('.', () => {})
  const base = createProject()
  const p = apply(base, patch(base, '文字', insert(base, 'text', 0)))
  mcp.project = p
  mcp.selection = { selected: [p.tracks.overlay[0].clips[0].id], tick: SECOND }

  const names = mcp.toolSpecs(true).map((t) => t.name)
  expect(names).toContain('propose_add_text')
  expect(names).toContain('propose_trim')
  expect(mcp.summary()?.clips).toHaveLength(1)

  const added = mcp.call('propose_add_text', { text: '经典毒奶', at: SECOND, color: 'red' }) as {
    actor: string
    summary: string
    operations: { type: string }[]
  }
  expect(added.actor).toBe('agent')
  expect(added.operations.some((op) => op.type === 'insert')).toBe(true)

  const clipId = p.tracks.overlay[0].clips[0].id
  const trimmed = mcp.call('propose_trim', { clipId, at: SECOND, side: 'right' }) as {
    actor: string
    summary: string
  }
  expect(trimmed.actor).toBe('agent')
  expect(trimmed.summary).toBe('裁掉右侧')
})

test('FX, sticker generation and keyframes are proposals until accepted',()=>{
  const mcp=new Mcp('.',()=>{})
  const base=createProject()
  const p=apply(base,patch(base,'图形',insert(base,'shape',0)))
  mcp.project=p
  const clipId=allClips(p.tracks)[0].id
  const fx=proposal.parse(mcp.call('propose_hyperframe_fx',{at:SECOND,duration:2*SECOND,text:'测试',template:'spin'}))
  const edited=apply(p,fx)
  expect(allClips(edited.tracks).find(c=>c.kind==='text')?.effect?.template).toBe('spin')
  const sticker=proposal.parse(mcp.call('propose_generate_sticker',{at:0,prompt:'橙色星形',provider:'gemini'}))
  expect(sticker.operations[0].type).toBe('generateSticker')
  expect(()=>apply(p,sticker)).toThrow(/先生成/)
  const key={at:SECOND,pose:{x:0,y:0,opacity:1,scale:1.5,rotation:45},easing:'ease-out'}
  const keys=proposal.parse(mcp.call('propose_transform_keyframes',{clipId,keyframes:[key]}))
  expect(allClips(apply(p,keys).tracks)[0].keyframes).toEqual([key])
  expect(()=>mcp.call('propose_transform_keyframes',{clipId,keyframes:[{...key,at:4*SECOND}]})).toThrow(/范围/)
  expect(mcp.project.revision).toBe(1)
  expect(allClips(p.tracks)[0].keyframes).toBeUndefined()
})

test('propose_hyperframe_fx allocates track for actual duration and clamps 60s max on NTSC fps', () => {
  const mcp = new Mcp('.', () => {})
  const base = createProject()
  const p = apply(base, patch(base, '文字', insert(base, 'text', 4 * SECOND)))
  mcp.project = p
  const fx = proposal.parse(
    mcp.call('propose_hyperframe_fx', { at: 0, duration: 5 * SECOND, text: '长花字', template: 'pop' }),
  )
  const applied = apply(p, fx)
  expect(applied.tracks.overlay).toHaveLength(2)
  const created = allClips(applied.tracks).find((c) => c.kind === 'text' && c.effect?.template === 'pop')
  expect(created?.start).toBe(0)
  expect(created?.end).toBe(5 * SECOND)

  const ntsc = apply(
    base,
    patch(base, '23.976', [{ type: 'format', canvas: base.canvas, fps: { num: 24000, den: 1001 } }]),
  )
  mcp.project = ntsc
  const maxFx = proposal.parse(
    mcp.call('propose_hyperframe_fx', { at: 0, duration: 7200000, text: '最长花字', template: 'slide' }),
  )
  const maxApplied = apply(ntsc, maxFx)
  const clip = allClips(maxApplied.tracks)[0]
  expect(clip.out).toBeLessThanOrEqual(7200000)
})
