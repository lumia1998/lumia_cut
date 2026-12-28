import { expect, test } from 'vitest'
import { allClips, clipMask, frame, initialTransform, keyframes, SECOND, videoEffect, type Keyframe } from '@lumia/core-schema'
import {
  apply, createProject, cut, drag, effectSeconds, effectStrength, expression, insert, insertEffect, patch,
  remapKeyframes, remapTimedKeys, removePropertyKey, replace, resolveMaskAt, setKey, setPropertyKey, sourceTick, transformAt, updateTransform,
} from './index'

const empty = createProject()
const base = apply(empty, patch(empty, '图形', insert(empty, 'shape', SECOND)))
const clip = allClips(base.tracks)[0]
const fxProject = apply(empty, patch(empty, '特效', insertEffect(empty, 'film', SECOND, 4 * SECOND)))
const fxClip = allClips(fxProject.tracks).find((item) => item.kind === 'effect')!
const animatedFx = {
  ...fxClip,
  fx: {
    ...fxClip.fx,
    intensityKeys: [{ at: 0, value: 0 }, { at: SECOND * 2, value: 1 }],
    speedKeys: [{ at: 0, value: 1 }, { at: SECOND * 2, value: 3 }],
  },
}

test('timeline-local mask and volume keys retain the sampled boundary after split, trim and reverse', () => {
  const mask = clipMask.parse({ shape: 'circle', radius: .2, keys: [
    { at: SECOND / 2, centerX: .1, centerY: .3, angle: -60, radius: .25, feather: .05, aspect: 1 },
    { at: SECOND * 1.5, centerX: .9, centerY: .7, angle: 60, radius: .75, feather: .15, aspect: 2 },
  ] })
  const volumeKeys = [{ at: 0, value: 0 }, { at: SECOND * 2, value: 1 }]
  const original = { ...clip, kind: 'video' as const, assetId: 'sample', mask, volumeKeys, reversed: true }
  const boundary = clip.start + SECOND
  const [left, right] = cut(original, boundary, 'split')
  if (left.type !== 'replace' || right.type !== 'insert' || left.clip.kind !== 'video' || right.clip.kind !== 'video')
    throw Error('missing split video')
  expect(cut(original, boundary, 'right')).toEqual([left])
  expect(cut(original, boundary, 'left')).toEqual([replace({ ...right.clip, id: original.id })])
  expect(left.clip.volumeKeys?.at(-1)).toEqual({ at: SECOND, value: .5 })
  expect(right.clip.volumeKeys?.[0]).toEqual({ at: 0, value: .5 })
  expect(left.clip.mask?.keys?.at(-1)).toMatchObject({ at: SECOND, centerX: .5, angle: 0, radius: .5, aspect: 1.5 })
  expect(right.clip.mask?.keys?.map((k) => k.at)).toEqual([0, SECOND / 2])
  for (const part of [left.clip, right.clip]) {
    for (const fraction of [0, .25, .5, 1]) {
      const local = Math.round((part.end - part.start) * fraction)
      const sampled = clipMask.parse(resolveMaskAt(part.mask, local))
      const expected = resolveMaskAt(mask, local + part.start - original.start)!
      for (const field of ['angle', 'centerX', 'centerY', 'radius', 'aspect', 'feather'] as const)
        expect(sampled[field]).toBeCloseTo(expected[field]!, 9)
    }
  }
  expect(mask.keys?.map((k) => k.at)).toEqual([SECOND / 2, SECOND * 1.5])
})

test('effect speed integrates from source zero while intensity interpolates independently', () => {
  expect(effectSeconds(fxClip, SECOND * 2)).toBe(1)
  expect(effectStrength(fxClip, SECOND * 2)).toBe(.65)
  expect(effectSeconds(animatedFx, SECOND)).toBe(0)
  expect(effectSeconds(animatedFx, SECOND * 2)).toBe(1.5)
  expect(effectSeconds(animatedFx, SECOND * 3)).toBe(4)
  expect(effectSeconds(animatedFx, SECOND * 4)).toBe(7)
  expect(effectStrength(animatedFx, SECOND * 2)).toBe(.5)
  expect(effectStrength(animatedFx, SECOND * 4)).toBe(1)
  const late = { ...fxClip, fx: { ...fxClip.fx, speedKeys: [{ at: SECOND, value: 2 }] } }
  expect(effectSeconds(late, SECOND * 1.5)).toBe(1)
  expect(effectSeconds(late, SECOND * 3)).toBe(4)
})

test('effect keys keep their phase across a split and move, and copy independently to another duration', () => {
  const p = apply(fxProject, patch(fxProject, '切分', cut(animatedFx, 2 * SECOND, 'split')))
  const right = allClips(p.tracks).find((item) => item.start === 2 * SECOND)
  if (right?.kind !== 'effect') throw Error('missing split effect')
  const [moved] = drag(p, [right.id], right, 'move', SECOND, 0, 0)
  if (moved.kind !== 'effect') throw Error('missing moved effect')
  for (const offset of [0, SECOND / 2, SECOND]) {
    expect(effectStrength(moved, moved.start + offset)).toBe(effectStrength(animatedFx, right.start + offset))
    expect(effectSeconds(moved, moved.start + offset)).toBe(effectSeconds(animatedFx, right.start + offset))
  }
  const target = { ...fxClip, in: SECOND, out: 3 * SECOND, end: 3 * SECOND }
  const keys = remapTimedKeys(animatedFx.fx.speedKeys, animatedFx, target, p.fps)
  expect(keys).toEqual([{ at: SECOND, value: 1 }, { at: SECOND * 2, value: 3 }])
  expect(keys[0]).not.toBe(animatedFx.fx.speedKeys[0])
})

test('effect key validation limits count, order and parameter ranges', () => {
  const keys = Array.from({ length: 128 }, (_, at) => ({ at, value: 1 }))
  expect(videoEffect.safeParse({ ...fxClip.fx, intensityKeys: keys }).success).toBe(true)
  for (const invalid of [
    { speedKeys: [...keys, { at: 128, value: 1 }] },
    { speedKeys: [keys[0], keys[0]] },
    { intensityKeys: [keys[1], keys[0]] },
    { speedKeys: [{ at: 0, value: 0 }] },
    { intensityKeys: [{ at: 0, value: 1.01 }] },
  ]) expect(videoEffect.safeParse({ ...fxClip.fx, ...invalid }).success).toBe(false)
})

const start = { ...initialTransform, x: -0.25, opacity: 0.6 }
const end = { ...initialTransform, x: 0.25, rotation: 90, scale: 2 }
const cases: [Keyframe['easing'], number][] = [
  ['linear', 0.25],
  ['ease-in', 0.0625],
  ['ease-out', 0.4375],
  ['ease-in-out', 0.15625],
  ['hold', 0],
]
test.each(cases)('interpolates all properties with %s easing', (easing, t) => {
  const animated = setKey(setKey(clip, SECOND, start, easing), 2 * SECOND, end)
  const value = transformAt(animated, 1.25 * SECOND)
  expect(value.x).toBeCloseTo(-0.25 + 0.5 * t)
  expect(value.rotation).toBeCloseTo(90 * t)
  expect(value.scale).toBeCloseTo(1 + t)
  expect(value.opacity).toBeCloseTo(0.6 + 0.4 * t)
  expect(transformAt(animated, 2.5 * SECOND)).toEqual(end)
  expect(setKey(animated, SECOND, end).keyframes).toHaveLength(2)
})
test('split, trim, move and extend use the original source time', () => {
  const animated = setKey(setKey(clip, SECOND, start), 3 * SECOND, end)
  const p = apply(base, patch(base, '动画', [replace(animated)]))
  const split = apply(p, patch(p, '切分', cut(animated, 2 * SECOND, 'split')))
  const [left, right] = allClips(split.tracks)
  expect(transformAt(right, 2 * SECOND)).toEqual(transformAt(animated, 2 * SECOND))
  expect(transformAt(left, 2 * SECOND - frame(p.fps))).toEqual(
    transformAt(animated, 2 * SECOND - frame(p.fps)),
  )
  const [moved] = drag(split, [right.id], right, 'move', SECOND, 0, 0)
  expect(transformAt(moved, 3 * SECOND)).toEqual(transformAt(animated, 2 * SECOND))
  const [extended] = drag(split, [right.id], right, 'start', -SECOND, 0, 0)
  expect(transformAt(extended, SECOND)).toEqual(start)
})
test('rejects duplicate, fractional, out-of-range or unordered keyframes', () => {
  const point = setKey(clip, SECOND, start).keyframes![0]
  for (const invalid of [
    [point, point],
    [{ ...point, at: 1.5 }],
    [{ ...point, pose: { ...point.pose, opacity: 2 } }],
    [{ ...point, at: 6 }, point],
  ]) {
    expect(keyframes.safeParse(invalid).success).toBe(false)
  }
})

test('pasting visible keys maps playback position across trims, reversal and a shorter target', () => {
  const source = {
    ...clip, kind: 'video' as const, assetId: 'video', speed: 2, reversed: true,
    start: SECOND, end: 3 * SECOND, in: SECOND, out: 5 * SECOND,
  }
  const animated = setKey(setKey(source, SECOND, start), 2 * SECOND, end)
  const keys = animated.keyframes!
  const trimmed = { ...animated, keyframes: [{ ...keys[0], at: 0 }, ...keys] }
  expect(remapKeyframes(trimmed, source, base.fps)).toEqual(keys)
  const target = { ...clip, start: 0, end: SECOND, in: 2 * SECOND, out: 3 * SECOND }
  const pasted = remapKeyframes(trimmed, target, base.fps)
  expect(pasted.map((key) => key.at)).toEqual([target.in, sourceTick(target, SECOND / 2)])
  expect(pasted.map((key) => key.pose.x)).toEqual([start.x, end.x])
  expect(pasted[0].pose).not.toBe(keys[1].pose)
})
test('volume-only updateTransform preserves keyframes without inserting new keys', () => {
  const animated = setKey(clip, SECOND, start)
  const unchanged = updateTransform(animated, 2 * SECOND, { ...transformAt(animated, 2 * SECOND), volume: 0.5 })
  expect(unchanged.transform.volume).toBe(0.5)
  expect(unchanged.keyframes).toEqual(animated.keyframes)
  const changed = updateTransform(unchanged, 2 * SECOND, { ...transformAt(unchanged, 2 * SECOND), scale: 1.5 })
  expect(changed.keyframes).toHaveLength(2)
  expect(changed.transform.volume).toBe(0.5)
})
test('clamps HyperFrames motion clip right-edge drag to 60 seconds', () => {
  const withText = apply(empty, patch(empty, '动效', insert(empty, 'text', 0)))
  const textClip = allClips(withText.tracks)[0]
  if (textClip.kind !== 'text') throw new Error('expected text clip')
  const fx = apply(
    withText,
    patch(withText, '开启动效', [replace({ ...textClip, effect: { version: 1, template: 'pop', seed: 1 } })]),
  )
  const motion = allClips(fx.tracks)[0]
  const [extended] = drag(fx, [motion.id], motion, 'end', 120 * SECOND, 0, 0)
  expect(extended.out).toBe(60 * SECOND)
  expect(() => apply(fx, patch(fx, '拉长', [replace(extended)]))).not.toThrow()
  const ntsc = apply(
    fx,
    patch(fx, '23.976', [{ type: 'format', canvas: fx.canvas, fps: { num: 24000, den: 1001 } }]),
  )
  const [ntscExtended] = drag(ntsc, [motion.id], allClips(ntsc.tracks)[0], 'end', 120 * SECOND, 0, 0)
  expect(ntscExtended.out).toBeLessThanOrEqual(60 * SECOND)
  expect(() => apply(ntsc, patch(ntsc, '拉长', [replace(ntscExtended)]))).not.toThrow()
})

test('per-property independent keyframes interpolate channels separately and emit channel-specific FFmpeg expressions', () => {
  // Opacity ramps 0 -> 1 across [1s, 3s] while scale pulses 1 -> 2 at 2s independently
  let animated = setPropertyKey(clip, SECOND, ['opacity'], { opacity: 0 }, 'linear')
  animated = setPropertyKey(animated, 3 * SECOND, ['opacity'], { opacity: 1 }, 'linear')
  animated = setPropertyKey(animated, SECOND, ['scale'], { scale: 1 }, 'linear')
  animated = setPropertyKey(animated, 2 * SECOND, ['scale'], { scale: 2 }, 'linear')

  // At 2s: opacity must still be mid-way (0.5) — not pinned by the scale keyframe!
  const mid = transformAt(animated, 2 * SECOND)
  expect(mid.scale).toBeCloseTo(2, 6)
  expect(mid.opacity).toBeCloseTo(0.5, 6)
  expect(mid.x).toBe(0)

  // Updating x via updateTransform at 1.5s only keys x without pinning opacity or scale
  const movedX = updateTransform(animated, 1.5 * SECOND, { ...transformAt(animated, 1.5 * SECOND), x: 0.4 })
  expect(transformAt(movedX, 2 * SECOND).opacity).toBeCloseTo(0.5, 6)
  expect(transformAt(movedX, 2 * SECOND).scale).toBeCloseTo(2, 6)
  expect(transformAt(movedX, 1.5 * SECOND).x).toBeCloseTo(0.4, 6)

  // FFmpeg expression for x is constant 0.4 while opacity has only its 2 keys
  expect(expression(movedX, 'x', 't')).toBe('0.4')
  expect(expression(animated, 'opacity', 't')).toContain('if(lt(')
  expect(expression(animated, 'rotation', 't')).toBe('0')

  // Removing scale channel at 2s leaves other channels intact
  const cleaned = removePropertyKey(animated, 2 * SECOND, ['scale'])
  expect(transformAt(cleaned, 2 * SECOND).scale).toBeCloseTo(1, 6)
  expect(transformAt(cleaned, 2 * SECOND).opacity).toBeCloseTo(0.5, 6)
})

test('pen mask keyframes interpolate polygon vertices and multi-mask boolean layers survive split', () => {
  const mask = clipMask.parse({
    shape: 'pen',
    feather: 0.04,
    points: [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5], [0.1, 0.5]],
    keys: [
      { at: 0, centerX: 0.5, centerY: 0.5, angle: 0, radius: 0.85, feather: 0.02, aspect: 1, points: [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5], [0.1, 0.5]] },
      { at: 2 * SECOND, centerX: 0.5, centerY: 0.5, angle: 0, radius: 0.85, feather: 0.1, aspect: 1, points: [[0.5, 0.5], [0.9, 0.5], [0.9, 0.9], [0.5, 0.9]] },
    ],
    layers: [
      {
        shape: 'circle',
        combine: 'subtract',
        centerX: 0.5,
        centerY: 0.5,
        radius: 0.2,
        feather: 0.04,
        keys: [
          { at: 0, centerX: 0.3, centerY: 0.5, angle: 0, radius: 0.2, feather: 0.04, aspect: 1 },
          { at: 2 * SECOND, centerX: 0.7, centerY: 0.5, angle: 0, radius: 0.4, feather: 0.04, aspect: 1 },
        ],
      },
    ],
  })
  const mid = resolveMaskAt(mask, SECOND)!
  expect(mid.feather).toBeCloseTo(0.06, 6)
  expect(mid.points?.[0][0]).toBeCloseTo(0.3, 6)
  expect(mid.points?.[0][1]).toBeCloseTo(0.3, 6)
  expect(mid.layers?.[0].centerX).toBeCloseTo(0.5, 6)
  expect(mid.layers?.[0].radius).toBeCloseTo(0.3, 6)

  const original = { ...clip, kind: 'video' as const, assetId: 'sample', mask }
  const [left, right] = cut(original, clip.start + SECOND, 'split')
  if (left.type !== 'replace' || right.type !== 'insert' || left.clip.kind !== 'video' || right.clip.kind !== 'video') {
    throw Error('missing split video')
  }
  expect(right.clip.mask?.keys?.[0].points?.[0][0]).toBeCloseTo(0.3, 6)
  expect(right.clip.mask?.layers?.[0].keys?.[0].centerX).toBeCloseTo(0.5, 6)
})
