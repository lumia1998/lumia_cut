import { expect, test } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SECOND, proposal, allClips, readManifest, type MediaAsset, type StoredTemplate } from '@lumia/core-schema'
import { apply, createProject, insert, patch, replace, saveSceneTemplate, uid } from '@lumia/editor-core'
import { Mcp } from './mcp'
import { HindsightMemory } from './memory'
import { fitColorFingerprint } from './styleScan'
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

test('unified editor API supports spatial bounds, preview_frame, Hindsight memory, and full v9 multi-track proposals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-mcp-v9-'))
  try {
    const mcp = new Mcp(root, () => {})
    mcp.memory = new HindsightMemory(root)
    mcp.privacy = () => ({ shareTranscript: true, shareSkill: true, shareFrames: true })
    mcp.captureFrame = async (at) => ({
      at,
      width: 640,
      height: 360,
      mimeType: 'image/jpeg',
      base64: 'ZmFrZQ==',
      dataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
    })

    const video: MediaAsset = {
      id: uid(),
      name: 'intro.mp4',
      kind: 'video',
      hasAudio: true,
      hash: 'a'.repeat(64),
      sourcePath: 'intro.mp4',
      width: 1920,
      height: 1080,
      durationTicks: 6 * SECOND,
    }
    const base = createProject('API 完整能力测试')
    let p = apply(base, patch(base, '加素材', [{ type: 'addAsset', asset: video }]))
    mcp.project = p

    // 1. Add video clip + shape + 2D presenter + text + GPU video effect + camera move + chroma key + volume envelope + mask animation + bookmark
    p = apply(p, proposal.parse(mcp.call('propose_add_clip', { assetId: video.id, at: 0, durationTicks: 2 * SECOND }, p)))
    p = apply(p, proposal.parse(mcp.call('propose_add_clip', { assetId: video.id, at: 2 * SECOND, durationTicks: 2 * SECOND }, p)))
    const [clipA, clipB] = p.tracks.main.clips
    // Move two adjacent clips forward together without splitting into extra tracks
    p = apply(p, proposal.parse(mcp.call('propose_move', { clipIds: [clipA.id, clipB.id], deltaTicks: SECOND }, p)))
    expect(p.tracks.main.clips.map((c) => [c.start, c.end])).toEqual([
      [SECOND, 3 * SECOND],
      [3 * SECOND, 5 * SECOND],
    ])

    p = apply(p, proposal.parse(mcp.call('propose_add_track', { kind: 'video' }, p)))
    expect(p.tracks.overlay.some((t) => t.kind === 'video' && t.keepEmpty)).toBe(true)

    p = apply(p, proposal.parse(mcp.call('propose_video_effect', { type: 'bloom', at: SECOND, durationTicks: 2 * SECOND, intensity: 0.75 }, p)))
    expect(allClips(p.tracks).some((c) => c.kind === 'effect' && c.fx.type === 'bloom' && c.fx.intensity === 0.75)).toBe(true)

    p = apply(p, proposal.parse(mcp.call('propose_camera_move', { clipId: clipA.id, move: 'push', strength: 1 }, p)))
    expect(allClips(p.tracks).find((c) => c.id === clipA.id)?.keyframes?.length).toBeGreaterThanOrEqual(2)

    p = apply(p, proposal.parse(mcp.call('propose_chroma_key', {
      clipId: clipA.id,
      chromaKey: { enabled: true, color: '#00b140', similarity: 0.25, blend: 0.08 },
    }, p)))
    p = apply(p, proposal.parse(mcp.call('propose_volume_envelope', {
      clipId: clipA.id,
      volumeKeys: [{ at: 0, value: 1 }, { at: SECOND, value: 0.25 }],
    }, p)))
    p = apply(p, proposal.parse(mcp.call('propose_mask', {
      clipId: clipA.id,
      mask: { shape: 'circle', radius: 0.6, feather: 0.05 },
    }, p)))
    p = apply(p, proposal.parse(mcp.call('propose_mask_keyframes', {
      clipId: clipA.id,
      keys: [
        { at: 0, centerX: 0.3, centerY: 0.5, angle: 0, radius: 0.5, feather: 0.05, aspect: 1 },
        { at: SECOND, centerX: 0.7, centerY: 0.5, angle: 0, radius: 0.6, feather: 0.05, aspect: 1 },
      ],
    }, p)))
    p = apply(p, proposal.parse(mcp.call('propose_add_shape', {
      at: SECOND,
      durationTicks: 2 * SECOND,
      x: 0.3,
      y: 0.2,
      scale: 0.6,
      presenter: { style: 'cat', expression: 'happy' },
    }, p)))
    p = apply(p, proposal.parse(mcp.call('propose_add_text', { at: SECOND, text: '标题叠放检测' }, p)))
    p = apply(p, proposal.parse(mcp.call('propose_bookmark', { at: 2 * SECOND, note: '高光切点', color: 'green' }, p)))
    expect(p.bookmarks.some((b) => b.note === '高光切点')).toBe(true)

    // 2. Spatial bounds inspection detects active layers and coordinates accurately
    const bounds = mcp.call('get_clips_bounds', { at: Math.round(1.5 * SECOND) }, p) as {
      layers: { clipId: string; kind: string; outOfCanvas: boolean }[]
    }
    expect(bounds.layers.map((l) => l.kind)).toEqual(expect.arrayContaining(['video', 'shape', 'text']))

    // 3. preview_frame respects shareFrames privacy toggle
    const frame = await mcp.call('preview_frame', { at: SECOND }, p) as { dataUrl: string; width: number }
    expect(frame.dataUrl).toBe('data:image/jpeg;base64,ZmFrZQ==')
    mcp.privacy = () => ({ shareTranscript: true, shareSkill: true, shareFrames: false })
    expect(() => mcp.call('preview_frame', { at: SECOND }, p)).toThrow(/画面共享/)

    // 4. Hindsight memory tools work end-to-end through the same unified API
    await mcp.call('memory_retain', {
      network: 'opinion',
      topic: 'subtitle',
      polarity: 'prefer',
      content: '字幕统一放在底部并保持简洁白字',
    }, p)
    const recalled = await mcp.call('memory_recall', { query: '字幕 位置 白字' }, p) as { content: string }[]
    expect(recalled.some((m) => m.content.includes('简洁白字'))).toBe(true)
    const reflection = await mcp.call('memory_reflect', { topic: 'subtitle' }, p) as { activeOpinions: unknown[] }
    expect(reflection.activeOpinions.length).toBeGreaterThanOrEqual(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('current and saved templates rotate eligible media, respect explicit mapping and protect multi-column text', async () => {
  const mcp = new Mcp('.', () => {})
  const [a, short, b, c] = ['a', '0', 'b', 'c'].map((id): MediaAsset => ({
    kind: 'video', id, hash: id.repeat(64), name: id + '.mp4', sourcePath: id + '.mp4',
    durationTicks: (id === '0' ? 1 : 6) * SECOND, width: 1280, height: 720, hasAudio: true,
  }))
  let p = createProject('多列成片')
  p = apply(p, patch(p, '导入', [a, short, b, c].map((asset) => ({ type: 'addAsset', asset }))))
  p = apply(p, patch(p, '视频', insert(p, a, 0, undefined, 4 * SECOND)))
  p = apply(p, patch(p, '标题', insert(p, 'text', 0, undefined, SECOND)))
  p = apply(p, patch(p, '副标题', insert(p, 'text', SECOND, undefined, SECOND)))
  const template = saveSceneTemplate(p, '文案模板')
  mcp.loadTemplates = async () => [{ id: 'tpl', savedAt: new Date().toISOString(), template }]
  const slots = allClips(template.scene.tracks).filter((clip) => clip.kind === 'text')
  mcp.privacy = () => ({ shareTranscript: false, shareSkill: false, shareFrames: false })
  const list = async () => await mcp.call('list_templates', {}, p) as { textSlots: { id: string; text?: string }[] }[]
  const [privateItem] = await list()
  expect(privateItem.textSlots).toEqual(slots.map(({ id }) => ({ id })))
  expect(privateItem).not.toHaveProperty('name')
  expect(privateItem).toHaveProperty('sources', [{ id: a.id, kind: 'video' }])
  await expect(mcp.call('propose_apply_template', { templateId: 'tpl', replacements: { [a.id]: short.id } }, p))
    .rejects.toThrow(/^0 时长不足/)
  mcp.privacy = () => ({ shareTranscript: true, shareSkill: false, shareFrames: false })
  const [shared] = await list()
  expect(shared.textSlots).toEqual(slots.map(({ id, text }) => ({ id, text })))
  expect(shared).toMatchObject({ name: template.scene.name, sources: template.sources })
  for (const templateId of [undefined, 'tpl']) {
    const result = await mcp.call('propose_batch_scenes', { templateId, copies: ['A\t甲', 'B', 'C\t'] }, p)
    const scenes = apply(p, proposal.parse(result)).otherScenes
    expect(scenes.map((s) => s.tracks.main.clips[0])).toMatchObject([a, b, c].map(({ id }) => ({ assetId: id })))
    const text = scenes.map((s) => allClips(s.tracks).filter((clip) => clip.kind === 'text').map((clip) => clip.text))
    expect(text).toEqual([['A', '甲'], ['B', slots[1].text], ['C', '']])
    await expect(mcp.call('propose_batch_scenes', { templateId, copies: ['A\tB\tC'] }, p)).rejects.toThrow('文字变量')
    await expect(mcp.call('propose_batch_scenes', { templateId, copies: ['A'.repeat(501)] }, p)).rejects.toThrow('500')
  }
  const explicit = await mcp.call('propose_apply_template', { templateId: 'tpl', replacements: { [a.id]: c.id } }, p)
  expect(apply(p, proposal.parse(explicit)).otherScenes[0].tracks.main.clips[0]).toMatchObject({ assetId: c.id })
  await expect(mcp.call('propose_apply_template', { templateId: 'tpl', replacements: { [a.id]: short.id } }, p)).rejects.toThrow('时长不足')
})

test('fidelity excludes music and inaudible effects, and reports an unscored profile explicitly', async () => {
  const mcp = new Mcp('.', () => {})
  const manifest = readManifest({
    schemaVersion: 1, id: 'empty_skill', name: '未设目标', version: '1.0.0',
    summary: '', revision: 1, evidenceIds: [], defaults: { fontFamily: 'OPPO Sans' },
  })
  mcp.studio = {
    skills: { attached: manifest, load: async () => ({ manifest, markdown: '', index: [] }) },
  } as unknown as Studio
  const video: MediaAsset = {
    kind: 'video', id: uid(), name: '镜头', hash: '1'.repeat(64), sourcePath: 'shot.mp4',
    hasAudio: false, width: 1280, height: 720, durationTicks: 5 * SECOND,
  }
  const music: MediaAsset = {
    kind: 'audio', id: uid(), name: '背景音乐', hash: '2'.repeat(64), sourcePath: 'music.wav',
    hasAudio: true, durationTicks: 30 * SECOND,
  }
  const effect: MediaAsset = { ...music, id: uid(), name: '短音效', hash: '3'.repeat(64), sourcePath: 'hit.wav', durationTicks: SECOND }
  const base = createProject('试听')
  const p = apply(base, patch(base, '素材与配乐', [
    { type: 'addAsset', asset: video }, { type: 'addAsset', asset: music }, { type: 'addAsset', asset: effect },
    ...insert(base, video, 0), ...insert(base, music, 0),
  ]))
  const score = (project: typeof p) => mcp.call('evaluate_style_fidelity', {}, project)
  expect(await score(p)).toMatchObject({
    overallScore: null, scoredDimensions: 0, metrics: { actualMeanShotSeconds: 5, sfxClips: 0 },
  })
  const attached = proposal.parse(mcp.call('propose_attach_sfx', { assetId: effect.id, at: SECOND }, p))
  const mixed = apply(p, attached)
  expect(await score(mixed)).toMatchObject({ metrics: { sfxClips: 1 } })
  for (const override of [{ muted: true }, { hidden: true }, { gain: 0 }]) {
    const changed = structuredClone(mixed)
    const track = changed.tracks.audio.find((t) => t.clips.some((c) => c.kind === 'audio' && c.sfx))!
    Object.assign(track, override)
    expect(await score(changed)).toMatchObject({ metrics: { sfxClips: 0 } })
  }
  const soloMusic = structuredClone(mixed)
  const musicTrack = soloMusic.tracks.audio.find((t) => t.clips.some((c) => c.kind === 'audio' && c.assetId === music.id))!
  musicTrack.solo = true
  expect(await score(soloMusic)).toMatchObject({ metrics: { sfxClips: 0 } })
  const silent = structuredClone(mixed)
  const sfx = allClips(silent.tracks).find((c) => c.kind === 'audio' && c.sfx)!
  sfx.transform.volume = 0
  expect(await score(silent)).toMatchObject({ metrics: { sfxClips: 0 } })
})

test('pixel color fingerprint fitting and v9 production/style unified API tools work end-to-end', async () => {
  expect(fitColorFingerprint({ meanLum: 0.48, stdLum: 0.28, meanSat: 0.02, warmth: 0, greenBias: 0, edgeDrop: 0.15 }).preset).toBe('bw')
  const warmFp = fitColorFingerprint({ meanLum: 0.56, stdLum: 0.25, meanSat: 0.42, warmth: 24, greenBias: -4, edgeDrop: 0.04 })
  expect(warmFp.preset).toBe('warm')
  expect(warmFp.temperature).toBeGreaterThan(0.14)

  const mcp = new Mcp('.', () => {})
  const cam1: MediaAsset = {
    id: uid(), name: 'cam1.mp4', kind: 'video', hasAudio: true, hash: '1'.repeat(64),
    sourcePath: 'cam1.mp4', width: 1920, height: 1080, durationTicks: 5 * SECOND,
  }
  const cam2: MediaAsset = {
    id: uid(), name: 'cam2.mp4', kind: 'video', hasAudio: true, hash: '2'.repeat(64),
    sourcePath: 'cam2.mp4', width: 1920, height: 1080, durationTicks: 5 * SECOND,
  }
  const base = createProject('工作台统一API')
  let p = apply(base, patch(base, '导入', [
    { type: 'addAsset', asset: cam1 },
    { type: 'addAsset', asset: cam2 },
    ...insert(base, cam1, 0),
    ...insert(base, 'text', 0),
  ]))
  const vClip = p.tracks.main.clips[0]
  if (vClip.kind !== 'video') throw Error('video expected')
  p = apply(p, patch(p, '人脸轨迹', [
    replace({ ...vClip, portrait: { smooth: 0.1, light: 0.1, slim: 0, points: [{ at: 0, x: 0.5, y: 0.4, w: 0.2, h: 0.3, confidence: 0.95 }] } }),
  ]))
  mcp.project = p

  // Face beauty API
  const beautified = apply(p, proposal.parse(mcp.call('propose_face_beauty', { clipId: vClip.id, smooth: 0.65, light: 0.35, slim: 0.25 }, p)))
  const bClip = beautified.tracks.main.clips[0]
  expect(bClip.kind === 'video' ? bClip.portrait?.smooth : 0).toBe(0.65)

  // Smart packaging API
  const packaged = proposal.parse(mcp.call('propose_smart_packaging', { limit: 2, source: 'emoji', sound: false, light: true, words: false }, p))
  const withPack = apply(p, packaged)
  expect(allClips(withPack.tracks).some((c) => c.kind === 'effect')).toBe(true)

  // Multicam API
  const multi = proposal.parse(mcp.call('propose_multicam', {
    assetIds: [cam1.id, cam2.id],
    autoSync: false,
    switches: [{ at: 2 * SECOND, assetId: cam2.id }],
  }, p))
  const withMulti = apply(p, multi)
  expect(withMulti.otherScenes.at(-1)?.tracks.main.clips).toHaveLength(2)

  // Template listing, instantiation & batch scene production APIs
  const savedTpl: StoredTemplate = {
    id: 'tpl_1',
    savedAt: new Date().toISOString(),
    template: saveSceneTemplate(p, '标准口播模板'),
  }
  const selections: unknown[] = []
  mcp.loadTemplates = async (selection) => {
    selections.push(selection)
    return [savedTpl]
  }
  const list = await mcp.call('list_templates', {}, p) as { id: string; textSlots: { id: string }[] }[]
  expect(list).toHaveLength(1)
  const appliedTpl = proposal.parse(await mcp.call('propose_apply_template', {
    templateId: 'tpl_1',
    sceneName: '新套用场景',
    texts: { [list[0].textSlots[0].id]: '新文案标题' },
  }, p))
  expect(apply(p, appliedTpl).otherScenes.at(-1)?.name).toBe('新套用场景')

  const batched = proposal.parse(await mcp.call('propose_batch_scenes', {
    templateId: 'tpl_1',
    copies: ['文案A', '文案B', '文案C'],
    namePrefix: '批量',
  }, p))
  expect(apply(p, batched).otherScenes).toHaveLength(3)
  const expected = { templateId: savedTpl.id, projectId: p.id }
  expect(selections).toEqual([undefined, expected, expected])

  // Style apply + fidelity evaluation APIs
  const manifest = readManifest({
    schemaVersion: 1,
    id: 'skill_test',
    name: '暖调风格',
    version: '1.0.0',
    summary: '',
    revision: 1,
    evidenceIds: [],
    defaults: { fontFamily: 'OPPO Sans' },
    profile: {
      sources: 1, samples: 1, seconds: 10, cutsPerMinute: 20, meanShot: 2.5, manualCount: 0,
      rules: [{
        id: 'color-warm', name: '暖调', trigger: 'shot', action: { type: 'color', preset: 'warm', temperature: 0.2 },
        evidenceIds: [], confidence: 0.9, cooldownMs: 0, maxPerMinute: 90, enabled: true,
      }],
    },
  })
  mcp.studio = {
    skills: { attached: manifest, load: async () => ({ manifest, markdown: '', index: [] }) },
  } as unknown as Studio
  const beforeScore = await mcp.call('evaluate_style_fidelity', {}, p) as { overallScore: number; gaps: string[] }
  expect(beforeScore.overallScore).toBeLessThan(80)
  const styleProp = proposal.parse(await mcp.call('propose_apply_style', { strength: 1 }, p))
  const styledProj = apply(p, styleProp)
  const afterScore = await mcp.call('evaluate_style_fidelity', {}, styledProj) as { overallScore: number }
  expect(afterScore.overallScore).toBeGreaterThan(beforeScore.overallScore)
})

test('modular MCP registry exposes Phase 3 magnetic, per-property keyframe, pen keyframe and multi-mask APIs', () => {
  const mcp = new Mcp(tmpdir(), () => {})
  const specs = mcp.toolSpecs()
  expect(specs.length).toBeGreaterThanOrEqual(65)
  const names = new Set(specs.map((s) => s.name))
  expect(names.has('propose_magnetic_settings')).toBe(true)
  expect(names.has('propose_magnetic_delete')).toBe(true)
  expect(names.has('propose_property_keyframe')).toBe(true)

  const base = createProject('阶段三 API')
  const vAsset: MediaAsset = {
    id: 'vid_p3',
    name: 'clip.mp4',
    kind: 'video',
    sourcePath: 'clip.mp4',
    durationTicks: 8 * SECOND,
    width: 1920,
    height: 1080,
    hash: 'd'.repeat(64),
    hasAudio: true,
  }
  let p = apply(base, patch(base, '初始化', [{ type: 'addAsset', asset: vAsset }]))
  p = apply(p, patch(p, '主轨1', insert(p, vAsset, 0, undefined, 3 * SECOND)))
  p = apply(p, patch(p, '主轨2', insert(p, vAsset, 3 * SECOND, undefined, 3 * SECOND)))
  p = apply(p, patch(p, '字幕1', insert(p, 'text', SECOND / 2, undefined, SECOND)))
  p = apply(p, patch(p, '字幕2', insert(p, 'text', 3 * SECOND + SECOND / 2, undefined, SECOND)))
  const [m1, m2] = p.tracks.main.clips
  const [t1, t2] = p.tracks.overlay.flatMap((l) => l.clips)

  // Magnetic settings + unlinked toggle
  const magCfg = proposal.parse(mcp.call('propose_magnetic_settings', { magnetic: true, unlinkClipIds: [t1.id] }, p))
  p = apply(p, magCfg)
  expect(p.settings.magnetic).toBe(true)
  expect(allClips(p.tracks).find((c) => c.id === t1.id)?.unlinked).toBe(true)

  const move = { clipIds: [m1.id, m2.id], deltaTicks: SECOND }
  const moved = apply(p, proposal.parse(mcp.call('propose_move', move, p)))
  expect(moved.tracks.main.clips.map((c) => c.start)).toEqual([SECOND, 4 * SECOND])
  expect(moved.tracks.overlay[0].clips.map((c) => c.start)).toEqual([SECOND / 2, 4.5 * SECOND])
  const locked = structuredClone(p)
  locked.tracks.overlay[0].locked = true
  const lockedMove = apply(locked, proposal.parse(mcp.call('propose_move', move, locked)))
  expect(lockedMove.tracks.overlay[0].clips).toEqual(locked.tracks.overlay[0].clips)
  const linked = structuredClone(moved)
  linked.settings.magnetic = false
  linked.tracks.main.clips[0].linkId = linked.tracks.overlay[0].clips[0].linkId = 'common'
  const shift = { clipIds: [m1.id], start: 0, newTrack: true }
  const linkedMove = apply(linked, proposal.parse(mcp.call('propose_move', shift, linked)))
  expect(allClips(linkedMove.tracks).find((c) => c.id === t1.id)).toMatchObject({ start: 0, trackId: t1.trackId })
  expect(allClips(linkedMove.tracks).find((c) => c.id === m1.id)?.start).toBe(SECOND / 2)
  expect(() => mcp.call('propose_move', { clipIds: [m2.id, 'missing'], start: 0 }, p)).toThrow('未找到')
  const lifted = apply(p, proposal.parse(mcp.call('propose_move', { ...move, newTrack: true }, p)))
  const videoTracks = lifted.tracks.overlay.filter((lane) => lane.kind === 'video')
  expect(videoTracks).toHaveLength(1)
  expect(videoTracks[0].clips.map((c) => [c.id, c.start])).toEqual([[m1.id, SECOND], [m2.id, 4 * SECOND]])
  expect(lifted.tracks.overlay.find((lane) => lane.id === t2.trackId)?.clips[1].start).toBe(4.5 * SECOND)
  const returned = apply(lifted, proposal.parse(mcp.call('propose_move', { ...move, trackId: p.tracks.main.id }, lifted)))
  expect(returned.tracks.main.clips.map((clip) => clip.id)).toEqual([m1.id, m2.id])
  expect(() => mcp.call('propose_move', { ...move, trackId: 'missing' }, p)).toThrow('未找到目标轨道')
  expect(() => mcp.call('propose_move', { ...move, trackId: t1.trackId }, p)).toThrow('类型不匹配')
  expect(() => mcp.call('propose_move', { ...move, trackId: t1.trackId }, locked)).toThrow('目标轨道已锁定')

  // Magnetic delete respects unlinked t1 and pulls t2 + m2 left
  const magDel = proposal.parse(mcp.call('propose_magnetic_delete', { clipIds: [m1.id] }, p))
  const afterMag = apply(p, magDel)
  expect(allClips(afterMag.tracks).some((c) => c.id === t1.id)).toBe(true)
  expect(allClips(afterMag.tracks).find((c) => c.id === t2.id)?.start).toBe(SECOND / 2)
  expect(afterMag.tracks.main.clips[0].id).toBe(m2.id)

  // Per-property independent keyframes API
  const kf1 = proposal.parse(mcp.call('propose_property_keyframe', {
    clipId: m2.id,
    at: 0,
    channels: ['opacity'],
    values: { opacity: 0.2 },
    easing: 'bezier',
    handles: [0.1, 0.9],
  }, p))
  const withKf1 = apply(p, kf1)
  const kf2 = proposal.parse(mcp.call('propose_property_keyframe', {
    clipId: m2.id,
    at: SECOND,
    channels: ['scale'],
    values: { scale: 1.5 },
  }, withKf1))
  const withKf2 = apply(withKf1, kf2)
  const m2After = withKf2.tracks.main.clips.find((c) => c.id === m2.id)!
  expect(m2After.keyframes?.map((k) => k.channels)).toEqual([['opacity'], ['scale']])

  // Multi-mask boolean + pen path keyframes API
  const maskProp = proposal.parse(mcp.call('propose_mask', {
    clipId: m2.id,
    mask: {
      shape: 'pen',
      radius: 0.85,
      feather: 0.05,
      points: [[0.1, 0.1], [0.8, 0.1], [0.8, 0.8]],
      layers: [{ shape: 'circle', combine: 'subtract', centerX: 0.5, centerY: 0.5, radius: 0.2, feather: 0.04 }],
    },
  }, p))
  const withMask = apply(p, maskProp)
  const penKfProp = proposal.parse(mcp.call('propose_mask_keyframes', {
    clipId: m2.id,
    keys: [
      { at: 0, points: [[0.1, 0.1], [0.8, 0.1], [0.8, 0.8]] },
      { at: SECOND, points: [[0.2, 0.2], [0.9, 0.2], [0.9, 0.9]] },
    ],
  }, withMask))
  const withPenKf = apply(withMask, penKfProp)
  const m2Masked = withPenKf.tracks.main.clips.find((c) => c.id === m2.id)!
  expect(m2Masked.kind === 'video' ? m2Masked.mask?.keys?.length : 0).toBe(2)
  expect(m2Masked.kind === 'video' ? m2Masked.mask?.layers?.length : 0).toBe(1)
})
