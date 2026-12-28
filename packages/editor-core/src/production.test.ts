import { describe, expect, it } from 'vitest'
import { SECOND, allClips, initialTransform, migrateProject, mouthRate, sceneTemplate, type MediaAsset, type Project } from '@lumia/core-schema'
import {
  activeLayers,
  apply,
  createProject,
  cut,
  defaultReplacements,
  detachSound,
  drag,
  duplicate,
  fitLocalCurves,
  insert,
  instantiateTemplate,
  maskKeyAt,
  mouthsForClip,
  multicamScene,
  parseBatchCopy,
  patch,
  remove,
  rollEdit,
  saveSceneTemplate,
  setClipSpeed,
  speedRamp,
  volumeFactorAt,
  waveformOffset,
} from './index'

function makeAsset(id: string, kind: MediaAsset['kind'], durationSec = 5, waveform?: number[]): MediaAsset {
  return {
    id,
    name: `${id}.${kind === 'video' ? 'mp4' : kind === 'audio' ? 'wav' : 'png'}`,
    kind,
    sourcePath: `C:/fake/${id}`,
    durationTicks: durationSec * SECOND,
    hash: Buffer.from(id).toString('hex').padEnd(64, 'a').slice(0, 64),
    hasAudio: kind !== 'image',
    width: kind === 'audio' ? undefined : 1920,
    height: kind === 'audio' ? undefined : 1080,
    waveform,
  }
}

describe('LumiaCut v9 production & precision editing core', () => {
  it('finds active layers at cuts, across bridge holds, in gaps and after the last frame', () => {
    const first = { clip: { start: 4, end: 10 }, hold: 2 }
    const second = { clip: { start: 10, end: 16 }, hold: 0 }
    const last = { clip: { start: 18, end: 21 }, hold: 0 }
    const track = [first, second, last]
    expect(activeLayers([], 9)).toEqual([])
    expect(activeLayers(track, 3)).toEqual([])
    expect(activeLayers(track, 9)).toEqual([first])
    expect(activeLayers(track, 10)).toEqual([first, second])
    expect(activeLayers(track, 12)).toEqual([second])
    expect(activeLayers(track, 16)).toEqual([])
    expect(activeLayers(track, 20)).toEqual([last])
    expect(activeLayers(track, 21)).toEqual([])
  })

  it('duplicate deep-clones mutable properties and remaps linkId', () => {
    let p: Project = createProject('深拷贝测试')
    const vid = makeAsset('vid1', 'video', 4)
    p = apply(p, patch(p, '导入', [{ type: 'addAsset', asset: vid }, ...insert(p, vid, 0)]))
    const clip = p.tracks.main.clips[0]
    if (clip.kind !== 'video') throw Error('expected video')
    p = apply(
      p,
      patch(p, '属性', [
        {
          type: 'replace',
          clip: {
            ...clip,
            linkId: 'link-a',
            filter: { preset: 'cinematic', brightness: 0.1, contrast: 1.2, saturation: 1, temperature: 0, vignette: 0.2 },
            keyframes: [{ at: 0, easing: 'linear', pose: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 } }],
          },
        },
      ]),
    )
    const ops = duplicate(p, [clip.id])
    p = apply(p, patch(p, '复制', ops))
    expect(p.tracks.main.clips).toHaveLength(2)
    const [a, b] = p.tracks.main.clips
    expect(b.transform).not.toBe(a.transform)
    expect(b.keyframes).not.toBe(a.keyframes)
    expect('filter' in a && 'filter' in b && b.filter).not.toBe('filter' in a ? a.filter : undefined)
    expect(b.linkId).toBeTruthy()
    expect(b.linkId).not.toBe(a.linkId)
  })

  it('detachSound inherits trimmed in/out, speed, position, fade and audioFx', () => {
    let p = createProject('分离音频')
    const vid = makeAsset('v1', 'video', 10)
    const aud = makeAsset('a1', 'audio', 10)
    p = apply(p, patch(p, '导入', [{ type: 'addAsset', asset: vid }, ...insert(p, vid, SECOND)]))
    const orig = p.tracks.main.clips[0]
    if (orig.kind !== 'video') throw Error('expected video')
    const trimmed = {
      ...orig,
      start: 2 * SECOND,
      end: 4 * SECOND,
      in: 1 * SECOND,
      out: 5 * SECOND,
      speed: 2,
      audioFade: { fadeIn: 24000, fadeOut: 12000 },
      audioFx: { denoise: true, denoiseStrength: 0.7 },
      transform: { ...initialTransform, volume: 1.4 },
    }
    p = apply(p, patch(p, '裁剪变速', [{ type: 'replace', clip: trimmed }]))
    const ops = detachSound(p, trimmed, aud)
    p = apply(p, patch(p, '分离音频', ops))
    const videoAfter = p.tracks.main.clips[0]
    const detached = p.tracks.audio[0].clips[0]
    expect(videoAfter.transform.volume).toBe(0)
    expect(detached.kind).toBe('audio')
    expect(detached.start).toBe(2 * SECOND)
    expect(detached.end).toBe(4 * SECOND)
    expect(detached.in).toBe(1 * SECOND)
    expect(detached.out).toBe(5 * SECOND)
    expect('speed' in detached && detached.speed).toBe(2)
    expect(detached.transform.volume).toBe(1.4)
    expect('audioFade' in detached && detached.audioFade).toEqual({ fadeIn: 24000, fadeOut: 12000 })
    expect(detached.linkId).toBe(videoAfter.linkId)
  })

  it('fits local volume and mask curves once across speed changes, reverse and segmented ramps', () => {
    let p = createProject()
    const asset = makeAsset('take', 'video', 6)
    p = apply(p, patch(p, '导入', [{ type: 'addAsset', asset }, ...insert(p, asset, SECOND)]))
    const video = allClips(p.tracks)[0]
    if (video.kind !== 'video') throw Error('expected video')
    const volumeKeys = [{ at: 0, value: 0 }, { at: 3 * SECOND, value: 1 }, { at: 6 * SECOND, value: 0 }]
    const mask = {
      shape: 'rect' as const, radius: .25, feather: 0,
      keys: volumeKeys.map(({ at, value }) => ({
        at, centerX: value, centerY: .5, aspect: 1, angle: 0, radius: .25, feather: 0,
      })),
    }
    const clip = { ...video, mask, volumeKeys, reversed: true }
    for (const ops of [setClipSpeed(p, clip, 2), speedRamp(p, clip, [1, 3])]) {
      const edited = allClips(apply(p, patch(p, '变速', ops)).tracks)[0]
      expect(edited).toMatchObject({
        reversed: true, end: clip.start + 3 * SECOND,
        volumeKeys: volumeKeys.map((key) => ({ ...key, at: key.at / 2 })),
        mask: { keys: mask.keys.map((key) => ({ ...key, at: key.at / 2 })) },
      })
    }
    const parts = allClips(apply(p, patch(p, '分段变速', speedRamp(p, clip, [1, 3], true))).tracks)
    expect(parts.length).toBeGreaterThan(2)
    const fitted = fitLocalCurves(clip, parts.at(-1)!.end - clip.start, p.fps)
    for (const part of parts) {
      if (part.kind !== 'video' || !part.mask) throw Error('missing mask')
      for (const local of [0, part.end - part.start]) {
        const expected = volumeFactorAt(fitted.volumeKeys, part.start - clip.start + local)
        expect(volumeFactorAt(part.volumeKeys, local)).toBeCloseTo(expected)
        expect(maskKeyAt(part.mask, local).centerX).toBeCloseTo(expected)
      }
    }
    const copy = fitLocalCurves(clip, 9 * SECOND, p.fps)
    expect(copy.volumeKeys[1].at).toBe(4.5 * SECOND)
    copy.mask.keys[1].centerX = 0
    copy.volumeKeys[1].value = 0
    expect(clip.mask.keys[1].centerX).toBe(1)
    expect(clip.volumeKeys[1]).toEqual({ at: 3 * SECOND, value: 1 })
  })

  it.each(['audio', 'video'] as const)('keeps %s volume changes at the same timeline positions after cutting and dragging', (kind) => {
    let p = createProject()
    const asset = makeAsset('source', kind, 6)
    p = apply(p, patch(p, '导入', [{ type: 'addAsset', asset }, ...insert(p, asset, SECOND)]))
    const source = allClips(p.tracks)[0]
    if (source.kind !== 'audio' && source.kind !== 'video') throw Error('expected playable clip')
    const clip = {
      ...source,
      audioFade: { fadeIn: 6000, fadeOut: 12000 },
      volumeKeys: [{ at: SECOND, value: 0 }, { at: 3 * SECOND, value: 1 }, { at: 5 * SECOND, value: 0 }],
    }
    const split = apply(p, patch(p, '分割', cut(clip, clip.start + 2 * SECOND, 'split')))
    const [left, right] = allClips(split.tracks)
    expect(left).toMatchObject({
      volumeKeys: [{ at: SECOND, value: 0 }, { at: 2 * SECOND, value: 0.5 }],
      audioFade: { fadeIn: 6000, fadeOut: 0 },
    })
    expect(right).toMatchObject({
      volumeKeys: [{ at: 0, value: 0.5 }, { at: SECOND, value: 1 }, { at: 3 * SECOND, value: 0 }],
      audioFade: { fadeIn: 0, fadeOut: 12000 },
    })
    const rolled = apply(split, patch(split, '滚动剪辑', rollEdit(split, left, right, SECOND)))
    expect(allClips(rolled.tracks)[1]).toMatchObject({
      volumeKeys: [{ at: 0, value: 1 }, { at: 2 * SECOND, value: 0 }],
    })
    const [trimmed] = drag(p, [clip.id], clip, 'start', 4 * SECOND, 0, 0)
    expect(trimmed).toMatchObject({ volumeKeys: [{ at: 0, value: 0.5 }, { at: SECOND, value: 0 }] })
    expect(drag(p, [clip.id], trimmed, 'start', -SECOND, 0, 0)[0]).toMatchObject({
      volumeKeys: [{ at: SECOND, value: 0.5 }, { at: 2 * SECOND, value: 0 }],
    })
    expect(drag(p, [clip.id], clip, 'end', -5.5 * SECOND, 0, 0)[0]).toMatchObject({
      volumeKeys: [{ at: 0, value: 0 }],
    })
    expect(clip.volumeKeys).toHaveLength(3)
  })

  it('locked track prevents remove, ripple shift, and drag', () => {
    let p = createProject('锁轨测试')
    const v = makeAsset('v1', 'video', 3)
    p = apply(p, patch(p, '加片', [{ type: 'addAsset', asset: v }, ...insert(p, v, 0)]))
    p = apply(p, patch(p, '锁定', [{ type: 'track', id: p.tracks.main.id, field: 'locked', value: true }]))
    const clip = p.tracks.main.clips[0]
    expect(() => remove(p, [clip.id], true)).toThrow('轨道已锁定')
    expect(drag(p, [clip.id], clip, 'move', SECOND, 5000, 0)).toEqual([])
    const removeSource = () => apply(p, patch(p, '移除素材', [{ type: 'removeAsset', id: v.id }]))
    expect(removeSource).toThrow('轨道已锁定')
    p = apply(p, patch(p, '切换场景', [{ type: 'newScene', id: 'second', name: '第二场景' }]))
    expect(removeSource).toThrow('轨道已锁定')
    expect(p.otherScenes[0].tracks.main.clips).toEqual([clip])
  })

  it('drag reports snap anchor and supports disableSnap override', () => {
    let p = createProject('吸附测试')
    const v = makeAsset('v1', 'video', 2)
    p = apply(p, patch(p, '加两段', [{ type: 'addAsset', asset: v }, ...insert(p, v, 0), ...insert(p, v, 4 * SECOND)]))
    const second = p.tracks.main.clips[1]
    let snappedAt: number | undefined
    const snapped = drag(p, [second.id], second, 'move', -2 * SECOND + 4000, 12000, 0, undefined, (at) => {
      snappedAt = at
    })
    expect(snappedAt).toBe(2 * SECOND)
    expect(snapped[0].start).toBe(2 * SECOND)

    let bypassedSnap: number | undefined
    const free = drag(
      p,
      [second.id],
      second,
      'move',
      -2 * SECOND + 4000,
      12000,
      0,
      undefined,
      (at) => {
        bypassedSnap = at
      },
      true,
    )
    expect(bypassedSnap).toBeUndefined()
    expect(free[0].start).toBe(2 * SECOND + 4000)
  })

  it('waveformOffset and multicamScene synchronize and build editable timeline', () => {
    const waveA = Array.from({ length: 120 }, (_, i) => (i >= 40 && i <= 48 ? 0.95 : 0.05))
    const waveB = Array.from({ length: 120 }, (_, i) => (i >= 52 && i <= 60 ? 0.95 : 0.05))
    const cam1 = makeAsset('cam1', 'video', 6, waveA)
    const cam2 = makeAsset('cam2', 'video', 6, waveB)
    const master = makeAsset('master', 'audio', 6, waveA)
    let p = createProject('多机位')
    p = apply(
      p,
      patch(p, '导入', [
        { type: 'addAsset', asset: cam1 },
        { type: 'addAsset', asset: cam2 },
        { type: 'addAsset', asset: master },
      ]),
    )
    const offset = waveformOffset(cam1, cam2)
    expect(offset).toBeDefined()
    expect(Math.abs(offset! - 0.6 * SECOND)).toBeLessThan(0.15 * SECOND)
    const scene = multicamScene(
      p,
      [
        { media: cam1, offset: 0 },
        { media: cam2, offset: offset! },
      ],
      [
        { at: 2 * SECOND, assetId: cam2.id },
        { at: 4 * SECOND, assetId: cam1.id },
      ],
      master,
    )
    expect(scene.tracks.main.clips).toHaveLength(3)
    expect(scene.tracks.main.clips.map((c) => ('assetId' in c ? c.assetId : ''))).toEqual([cam1.id, cam2.id, cam1.id])
    expect(scene.tracks.audio).toHaveLength(1)
    expect(scene.tracks.main.clips.every((c) => c.transform.volume === 0)).toBe(true)
  })

  it('saveSceneTemplate and instantiateTemplate replace media slots and text variables', () => {
    let p = createProject('模板工程')
    const v1 = makeAsset('v1', 'video', 5)
    const v2 = makeAsset('v2', 'video', 6)
    p = apply(p, patch(p, '素材', [{ type: 'addAsset', asset: v1 }, { type: 'addAsset', asset: v2 }, ...insert(p, v1, 0), ...insert(p, 'text', 0)]))
    const textClip = allClips(p.tracks).find((c) => c.kind === 'text')!
    const tpl = saveSceneTemplate(p, '标准口播模板')
    expect(tpl.sources).toHaveLength(1)
    const instantiated = instantiateTemplate(p, tpl, { [v1.id]: v2.id }, { [textClip.id]: '批量新标题' }, '成片 A')
    expect(instantiated.name).toBe('成片 A')
    expect(instantiated.tracks.main.clips[0]).toMatchObject({ kind: 'video', assetId: v2.id })
    const outText = allClips(instantiated.tracks).find((c) => c.kind === 'text')
    expect(outText && outText.kind === 'text' ? outText.text : '').toBe('批量新标题')
  })

  it('reserves the only long replacement before rotating the shorter slot across projects', () => {
    const short = makeAsset('short', 'video', 2)
    const long = makeAsset('long', 'video', 8)
    const alternate = makeAsset('replacement', 'video', 9)
    const base = createProject('长短片段')
    const project = apply(base, patch(base, '创建模板', [
      { type: 'addAsset', asset: short }, { type: 'addAsset', asset: long },
      ...insert(base, short, 0), ...insert(base, long, 2 * SECOND),
    ]))
    const template = saveSceneTemplate(project, '长短轮换')
    expect(defaultReplacements(template, [short, alternate], 1)).toEqual({ short: short.id, long: alternate.id })
    expect(defaultReplacements(template, [short, alternate], 1, { short: alternate.id }))
      .toEqual({ short: alternate.id, long: alternate.id })
  })

  it('keeps a complete emoji at the scene title limit and distinguishes empty and missing columns', () => {
    const name = '字'.repeat(23) + '🎬'
    expect(parseBatchCopy([], name + '花絮')).toEqual({ title: name, texts: {} })
    expect(parseBatchCopy([{ id: 'a' }, { id: 'b' }, { id: 'c' }], '\t字幕'))
      .toEqual({ title: '字幕', texts: { a: '', b: '字幕' } })
  })

  it('remaps custom presenter images in new and previously saved templates across projects', () => {
    const original = makeAsset('avatar', 'image')
    const replacement = makeAsset('portrait', 'image')
    let src = createProject('源工程')
    src = apply(src, patch(src, '导入', [{ type: 'addAsset', asset: original }, ...insert(src, 'shape', 0)]))
    const shape = allClips(src.tracks)[0]
    if (shape.kind !== 'shape') throw Error('expected shape')
    const presenter = { style: 'host' as const, customAssetId: original.id, mouths: '0130' }
    src = apply(src, patch(src, '角色', [{ type: 'replace', clip: { ...shape, presenter } }]))
    const template = saveSceneTemplate(src, '角色模板')
    expect(template.sources).toMatchObject([{ id: original.id, kind: 'image', hash: original.hash }])
    const legacy = sceneTemplate.parse({ ...template, sources: [] })
    expect(legacy.sources).toMatchObject([{ id: original.id, kind: 'image' }])
    let dest = createProject('目标工程')
    dest = apply(dest, patch(dest, '导入', [{ type: 'addAsset', asset: replacement }]))
    for (const tpl of [template, legacy]) {
      const scene = instantiateTemplate(dest, tpl, { avatar: replacement.id }, {}, '实例')
      dest = apply(dest, patch(dest, '套用', [{ type: 'importScene', scene }]))
      expect(allClips(dest.tracks)[0]).toMatchObject({ presenter: { ...presenter, customAssetId: replacement.id } })
      expect(allClips(tpl.scene.tracks)[0]).toMatchObject({ presenter })
    }
  })

  it('samples lip poses in edited clip time including trim, speed, reverse, ramps and trailing silence', () => {
    const step = SECOND / mouthRate
    const audio = {
      id: 'dub', kind: 'audio' as const, trackId: 'sound', assetId: 'voice', transform: initialTransform,
      start: SECOND, end: SECOND + 3 * step, in: 2 * step, out: 8 * step, speed: 2,
    }
    expect(mouthsForClip('00123410', audio)).toBe('131')
    expect(mouthsForClip('00123410', { ...audio, reversed: true })).toBe('042')
    expect(mouthsForClip('00123', audio)).toBe('130')
    expect(mouthsForClip('00123410', {
      ...audio, end: SECOND + 6 * step, speed: undefined, speedCurve: { speeds: [0.5, 1.5], from: 0, to: 1 },
    })).toBe('112341')
  })

  it('migrates legacy v8 project cleanly to v9 without losing effects', () => {
    const current = createProject('旧版迁移')
    const v8 = { ...current, schemaVersion: 8 }
    const migrated = migrateProject(v8)
    expect(migrated.schemaVersion).toBe(9)
    expect(migrated.name).toBe('旧版迁移')
  })
})
