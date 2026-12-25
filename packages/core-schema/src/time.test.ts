import { expect, test } from 'vitest'
import { frame, snapFrame, timecode, ticks, SECOND } from './index'

test.each([
  [24, 1, 5000],
  [25, 1, 4800],
  [30, 1, 4000],
  [60, 1, 2000],
  [24000, 1001, 5005],
  [30000, 1001, 4004],
  [60000, 1001, 2002],
])('exact %i/%i frame clock', (num, den, step) => {
  expect(SECOND).toBe(120000)
  expect(frame({ num, den })).toBe(step)
  expect(snapFrame(step * 99 + 2, { num, den })).toBe(step * 99)
  expect(timecode(step, { num, den })).toBe('00:00:00:01')
})
test('rejects fractional times and invalid frame durations', () => {
  expect(() => ticks.parse(0.1)).toThrow()
  expect(() => frame({ num: 29.97, den: 1 })).toThrow()
})
