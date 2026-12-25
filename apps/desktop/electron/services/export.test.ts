import { test, expect } from 'vitest'
import { SECOND, request, type MediaAsset } from '@lumia/core-schema'
import { apply, createProject, insert, patch, uid } from '@lumia/editor-core'
import { exportGraph } from './export'
import { progressReader } from './media'

const asset: MediaAsset = {
  id: uid(),
  name: 'A',
  kind: 'video',
  hasAudio: true,
  hash: 'a'.repeat(64),
  sourcePath: 'source.mp4',
  proxyPath: 'proxy.mp4',
  durationTicks: SECOND * 2,
}
const empty = createProject()
const options = { resolution: 1080 as const, fps: empty.fps, bitrate: 12, audio: true, hardware: false }

test('export uses source media and exact delayed samples', () => {
  const ops = insert(empty, asset, SECOND)
  const p = apply(empty, patch(empty, '添加', [{ type: 'addAsset', asset }, ...ops]))
  const { inputs, graph, count } = exportGraph(p, options, '.')
  expect(count).toBe(180)
  expect(inputs).toContain('source.mp4')
  expect(inputs).not.toContain('proxy.mp4')
  expect(graph).toContain('adelay=48000S')
  expect(() => exportGraph(empty, options, '.')).toThrow()
  const clip = p.tracks.main.clips[0]
  expect(() =>
    apply(p, patch(p, '越界', [{ type: 'replace', clip: { ...clip, in: 1, out: clip.out + 1 } }])),
  ).toThrow(/源范围/)
})
test('IPC rejects malformed payloads and unrecognized options', () => {
  expect(request.importMedia.safeParse([['test'], 2160]).success).toBe(false)
  expect(request.exportVideo.safeParse([empty, { ...options, cmd: 'flag' }, []]).success).toBe(false)
  expect(request.cancel.safeParse(['../name']).success).toBe(false)
})
test('ffmpeg progress handles split records', () => {
  const seen: number[] = []
  const reader = progressReader(2, (v) => seen.push(v))
  reader(Buffer.from('out_time_'))
  reader(Buffer.from('us=1000000\r\nout_time_us=N/A\n'))
  expect(seen).toEqual([0.5])
})
test('export skips muted or disabled audio-only clips', () => {
  const bgm: MediaAsset = {
    id: uid(),
    name: 'bgm.wav',
    kind: 'audio',
    hasAudio: true,
    hash: 'b'.repeat(64),
    sourcePath: 'bgm.wav',
    proxyPath: 'bgm.m4a',
    durationTicks: SECOND * 2,
  }
  let p = apply(empty, patch(empty, '视频', [{ type: 'addAsset', asset }, ...insert(empty, asset, 0)]))
  p = apply(p, patch(p, '音频', [{ type: 'addAsset', asset: bgm }, ...insert(p, bgm, 0)]))
  expect(exportGraph(p, options, '.').inputs).toContain('bgm.wav')
  expect(exportGraph(p, { ...options, audio: false }, '.').inputs).not.toContain('bgm.wav')
  const muted = apply(
    p,
    patch(p, '静音', [{ type: 'track', id: p.tracks.audio[0].id, field: 'muted', value: true }]),
  )
  expect(exportGraph(muted, options, '.').inputs).not.toContain('bgm.wav')
})
