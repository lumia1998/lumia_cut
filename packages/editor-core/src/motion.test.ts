import { expect, test } from 'vitest'
import { allClips, frame, initialTransform, keyframes, SECOND, type Keyframe } from '@lumia/core-schema'
import { apply, createProject, cut, drag, insert, patch, replace, setKey, transformAt, updateTransform } from './index'

const empty = createProject()
const base = apply(empty, patch(empty, '图形', insert(empty, 'shape', SECOND)))
const clip = allClips(base.tracks)[0]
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
