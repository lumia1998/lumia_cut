import { test, expect } from 'vitest'
import { mkdtemp, writeFile, rm, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allClips, SECOND, fxTemplate, type Clip } from '@lumia/core-schema'
import { apply, createProject, insert, patch, cut } from '@lumia/editor-core'
import { composition, effectPaths, renderEffects } from './effects'
import { exportVideo } from './export'
import { MediaTools } from './tools'

const base = createProject()
const p = apply(base, patch(base, '文字', insert(base, 'text', 0)))
const original = allClips(p.tracks)[0]
if (original.kind !== 'text') throw Error('需要文字')
const layer: Extract<Clip, { kind: 'text' }> = {
  ...original,
  effect: { template: 'slide', seed: 1, version: 1 },
  text: '</script><img src="https://example.org">',
}
const project = { ...p, tracks: { ...p.tracks, overlay: [{ ...p.tracks.overlay[0], clips: [layer] }] } }
const options = { resolution: 720 as const, fps: p.fps, bitrate: 12, audio: true, hardware: false }
const tools = new MediaTools('vendor/bin')
const paths = effectPaths('apps/desktop', false)
const ignore = () => {}

test('each preset is deterministic, accepts only bitmap sources and preserves animation time when split', () => {
  for (const template of fxTemplate.options) {
    const item = { ...layer, effect: { template, version: 1 as const, seed: 1 } }
    const doc = composition(item, false, 'layer.png')
    expect(doc).not.toContain(item.text)
    expect(doc).not.toMatch(/Date\.now|Math\.random|requestAnimationFrame|https?:/)
    expect(composition(item, false, 'layer.png')).toBe(doc)
    const halves = apply(project, patch(project, '分割', cut(item, SECOND, 'split')))
    for (const c of allClips(halves.tracks))
      if (c.kind === 'text') expect(composition(c, false, 'layer.png')).toBe(doc)
  }
  expect(() => composition(layer, true, 'file:///test')).toThrow(/图层来源/)
  expect(() => composition({ ...layer, out: SECOND * 61 }, false, 'layer.png')).toThrow(/60/)
})

test('virtual resources are bounded and aborted jobs start no renderer', async () => {
  const signal = new AbortController()
  const tooMany = {
    ...project,
    tracks: {
      ...project.tracks,
      overlay: [{ ...project.tracks.overlay[0], clips: Array(41).fill(layer) }],
    },
  }
  await expect(renderEffects(tools, tooMany, options, '.', paths, signal.signal, ignore)).rejects.toThrow(
    /40/,
  )
  signal.abort()
  await expect(renderEffects(tools, project, options, '.', paths, signal.signal, ignore)).rejects.toThrow()
})

test('a failed render preserves an existing movie and removes temporary files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lumia-render-'))
  try {
    const dest = join(dir, 'previous.mp4')
    await writeFile(dest, 'previous')
    await expect(
      exportVideo(tools, project, options, [], dest, new AbortController().signal, ignore, {
        ...paths,
        browser: undefined,
      }),
    ).rejects.toThrow(/Chrome/)
    expect(await readFile(dest, 'utf8')).toBe('previous')
    expect(await readdir(dir)).toEqual(['previous.mp4'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a stalled child is terminated at the rendering deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lumia-deadline-'))
  try {
    const cli = join(dir, 'offline.mjs')
    await writeFile(cli, 'setInterval(()=>{},5000)')
    await writeFile(join(dir, layer.id + '.png'), 'fixture')
    const local = { ...paths, cli, browser: process.execPath, node: process.execPath, gsap: cli }
    await expect(
      renderEffects(tools, project, options, dir, local, new AbortController().signal, ignore, 180),
    ).rejects.toThrow(/超时/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
