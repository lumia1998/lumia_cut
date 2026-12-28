import { expect, test } from 'vitest'
import { initialTransform, SECOND, type CanvasSize, type Clip } from '@lumia/core-schema'
import { clipsBoundsAt, createProject, makeTrack } from './index'

function shapeProject(canvas?: CanvasSize) {
  const project = createProject('bounds', canvas)
  const track = makeTrack('shape')
  const clip: Extract<Clip, { kind: 'shape' }> = {
    id: 'shape', trackId: track.id, kind: 'shape', version: 1, shape: 'rectangle', color: 'blue',
    start: 0, end: 3 * SECOND, in: 0, out: 3 * SECOND,
    transform: { ...initialTransform, x: 0.125, y: -0.125, rotation: 90 },
    stretch: { x: 0.5, y: 1, locked: false },
  }
  track.clips.push(clip)
  project.tracks.overlay.push(track)
  return { project, clip }
}

test('portrait bounds scale local axes before rotating in pixels and normalizing each canvas axis', () => {
  const { project, clip } = shapeProject({ width: 1080, height: 1920 })
  clip.transform.scale = 2
  clip.stretch = { x: 0.25, y: 1, locked: false }
  expect(clipsBoundsAt(project, 0).layers[0]).toMatchObject({
    center: { x: 0.625, y: 0.375 },
    size: { width: 0.2778, height: 0.3542 },
    box: { left: 0.3102, top: 0.2969, right: 0.9398, bottom: 0.4531 },
    pixels: { left: 335, top: 570, right: 1015, bottom: 870, width: 680, height: 300 },
  })
})

test('a rotated presenter uses the preview layer height as its horizontal extent', () => {
  const { project, clip } = shapeProject()
  clip.presenter = { style: 'host', mouths: '0' }
  clip.transform.x = 0.35
  expect(clipsBoundsAt(project, 0).layers[0]).toMatchObject({
    pixels: { width: 640, height: 260, right: 1952 },
    box: { right: 1.0167 },
    outOfCanvas: true,
  })
})

test('a picture with incomplete dimensions falls back to the whole preview canvas before rotation', () => {
  const project = createProject()
  project.assets.push({
    id: 'photo', kind: 'image', name: 'photo', sourcePath: 'photo.png', width: 640,
    durationTicks: SECOND, hash: 'a'.repeat(64), hasAudio: false,
  })
  project.tracks.main.clips.push({
    id: 'picture', trackId: project.tracks.main.id, kind: 'image', assetId: 'photo',
    start: 0, end: SECOND, in: 0, out: SECOND,
    transform: { ...initialTransform, y: -0.125, rotation: -90 },
    stretch: { x: 0.5, y: 1, locked: false },
  })
  expect(clipsBoundsAt(project, 0).layers[0]).toMatchObject({
    size: { width: 0.5, height: 1 },
    pixels: { width: 1080, height: 960, top: -75 },
    outOfCanvas: true,
  })
})

test('preview zoom scales both stretched axes and slide moves the rotated layer in canvas units', () => {
  const { project, clip } = shapeProject()
  clip.transform.x = 0.405
  clip.transitionIn = { type: 'zoom', durationTicks: SECOND }
  clip.transitionOut = { type: 'slide-left', durationTicks: SECOND }
  expect(clipsBoundsAt(project, SECOND / 2).layers[0]).toMatchObject({
    pixels: { width: 400, height: 353 }, scale: 1.175, opacity: 0.5, outOfCanvas: true,
  })
  expect(clipsBoundsAt(project, SECOND).layers[0]).toMatchObject({
    pixels: { width: 340, height: 300 }, outOfCanvas: false,
  })
  expect(clipsBoundsAt(project, 2.5 * SECOND).layers[0]).toMatchObject({
    center: { x: 1.405, y: 0.375 }, pixels: { left: 2528 }, outOfCanvas: true,
  })
})

test('glitch horizontal offset is a percentage of canvas width after rotation', () => {
  const { project, clip } = shapeProject()
  clip.transform.rotation = 45
  clip.transitionIn = { type: 'glitch', durationTicks: SECOND }
  expect(clipsBoundsAt(project, SECOND / 2).layers[0]).toMatchObject({
    center: { x: 0.6375, y: 0.375 }, opacity: 0.5,
    pixels: { left: 998, top: 179, right: 1450, bottom: 631 },
  })
})
