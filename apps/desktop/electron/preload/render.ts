import { ipcRenderer } from 'electron'
import { pictureRenderer, type PicturePlan } from '../../shared/picture'

// Keep frame bytes in the isolated preload world, outside the renderer's public API.
type Setup = { width: number; height: number; plan: PicturePlan }
let current: { session: string; setup: Setup; renderer: ReturnType<typeof pictureRenderer> } | undefined
function initialize(setup: Setup) {
  const canvas = document.createElement('canvas')
  canvas.width = setup.width
  canvas.height = setup.height
  return pictureRenderer(canvas)
}
ipcRenderer.on('lumia:renderFrame', (_, session: string, sequence: number, tick: number, bytes: Uint8Array,
  setup?: Setup) => {
  try {
    if (setup) {
      current?.renderer.dispose(true)
      current = { session, setup, renderer: initialize(setup) }
    }
    if (!current || current.session !== session) throw Error('渲染上下文已过期')
    const frame = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (current.renderer.isLost()) current.renderer = initialize(current.setup)
    current.renderer.draw(frame, current.setup.plan, tick)
    ipcRenderer.send('lumia:renderedFrame', session, sequence, frame)
  } catch (error) {
    ipcRenderer.send('lumia:renderedFrame', session, sequence, null, String(error))
  }
})
ipcRenderer.on('lumia:releaseRenderer', (_, session) => {
  if (session !== current?.session) return
  current?.renderer.dispose(true)
  current = undefined
})
