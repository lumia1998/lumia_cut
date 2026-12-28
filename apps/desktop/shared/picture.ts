import {
  SECOND, gpuTransitions, videoEffectType, type Clip, type CubeLut, type EffectClip, type PictureClip,
} from '@lumia/core-schema'
import { cropWindow, effectSeconds, effectStrength, faceAt, resolveMaskAt, sourceTick } from '@lumia/editor-core'
import { fragmentShader, maxMaskLayers, maxPenPoints, vertexShader } from './shader'

type VisualClip = Exclude<Clip, { kind: 'audio' | 'effect' }>
export interface PicturePlan<T extends VisualClip = PictureClip> {
  clip: T
  effects: EffectClip[]
  lut?: CubeLut
  compositeBackground?: string
}

function rgbComponents(hex: string) {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
}

function programFor(gl: WebGL2RenderingContext) {
  const program = gl.createProgram()!
  for (const [type, text] of [[gl.VERTEX_SHADER, vertexShader], [gl.FRAGMENT_SHADER, fragmentShader]] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, text)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader) ?? '着色器编译失败')
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program) ?? '着色器链接失败')
  gl.useProgram(program)
  return program
}

const defaultCurve = [0, .25, .5, .75, 1]
const channels = ['master', 'red', 'green', 'blue'] as const
const colors = ['all', 'red', 'yellow', 'green', 'cyan', 'blue', 'magenta']
const masks = ['none', 'circle', 'rounded', 'diamond', 'linear', 'mirror', 'pen', 'rect']
const combines = ['add', 'subtract', 'intersect']
const defaultPoly: [number, number][] = [[.25, .25], [.75, .25], [.75, .75], [.25, .75]]

export function pictureRenderer(canvas: HTMLCanvasElement) {
  const context = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: false, antialias: false, preserveDrawingBuffer: true })
  if (!context) throw Error('WebGL 2 初始化失败，请检查图形驱动')
  const gl = context
  const program = programFor(gl)
  const maskInfo = new Int32Array(maxMaskLayers * 3)
  const maskBoxes = new Float32Array(maxMaskLayers * 4)
  const maskEdges = new Float32Array(maxMaskLayers * 3)
  // Each std140 vec4 holds both endpoints of one edge. All five paths fit
  // in a 5 KiB uniform block without consuming the fragment uniform array budget.
  const penSegments = new Float32Array(maxMaskLayers * maxPenPoints * 4)
  const penBuffer = gl.createBuffer()
  if (!penBuffer) {
    gl.deleteProgram(program)
    throw Error('无法创建钢笔蒙版缓冲区')
  }
  gl.bindBuffer(gl.UNIFORM_BUFFER, penBuffer)
  gl.bufferData(gl.UNIFORM_BUFFER, penSegments.byteLength, gl.DYNAMIC_DRAW)
  gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, 'PenPaths'), 0)
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, penBuffer)
  const locations = new Map<string, WebGLUniformLocation | null>()
  const loc = (name: string) => {
    if (!locations.has(name)) locations.set(name, gl.getUniformLocation(program, name))
    return locations.get(name)!
  }
  const frame = gl.createFramebuffer()
  const texture = (target: number) => {
    const tex = gl.createTexture()!
    gl.bindTexture(target, tex)
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return tex
  }
  const textures = [texture(gl.TEXTURE_2D), texture(gl.TEXTURE_2D)]
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  gl.activeTexture(gl.TEXTURE1)
  const cube = texture(gl.TEXTURE_3D)
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE)
  gl.uniform1i(loc('cube'), 1)
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, 1, 1, 1, 0, gl.RGB, gl.UNSIGNED_BYTE, null)
  gl.activeTexture(gl.TEXTURE0)
  let lastLut: CubeLut | undefined
  let lastWidth = 0
  let lastHeight = 0

  function writePenPath(layer: number, points: [number, number][]) {
    if (points.length > maxPenPoints) throw Error('钢笔蒙版顶点数量超出范围')
    let previous = points[points.length - 1]
    let [minX, minY] = previous
    let [maxX, maxY] = previous
    let offset = layer * maxPenPoints * 4
    for (const point of points) {
      penSegments[offset++] = previous[0]
      penSegments[offset++] = previous[1]
      penSegments[offset++] = point[0]
      penSegments[offset++] = point[1]
      minX = Math.min(minX, point[0])
      minY = Math.min(minY, point[1])
      maxX = Math.max(maxX, point[0])
      maxY = Math.max(maxY, point[1])
      previous = point
    }
    // Pen feathering extends inward only, so pixels outside can skip the edge loop.
    maskBoxes.set([minX, minY, maxX, maxY], layer * 4)
    return offset
  }

  function configure({ clip, lut, compositeBackground }: PicturePlan<VisualClip>, tick: number) {
    if (compositeBackground) {
      gl.uniform4fv(loc('compositeBackground'), [...rgbComponents(compositeBackground), 1])
    } else gl.uniform4f(loc('compositeBackground'), 0, 0, 0, 0)
    const color = clip.filter
    gl.uniform4f(loc('balance'), color?.brightness ?? 0, color?.contrast ?? 1, color?.saturation ?? 1, color?.temperature ?? 0)
    gl.uniform4f(loc('tone'), color?.highlights ?? 0, color?.shadows ?? 0, color?.tint ?? 0, color?.fade ?? 0)
    gl.uniform4f(loc('detail'), color?.sharpen ?? 0, color?.vignette ?? 0, color?.grain ?? 0, color ? 1 : 0)
    gl.uniform4fv(loc('curves[0]'), defaultCurve.flatMap((v, i) => channels.map((ch) => color?.curves?.[ch]?.[i] ?? v)))
    gl.uniform3fv(loc('bands[0]'), colors.flatMap((ch) => {
      const band = color?.hsl?.find((band) => band.channel === ch)
      return band ? [band.hue, band.saturation, band.lightness] : [0, 0, 0]
    }))
    gl.uniform1f(loc('cubeSize'), lut?.size ?? 0)
    if (lut && lastLut !== lut) {
      gl.activeTexture(gl.TEXTURE1)
      const bytes = Uint8Array.from(lut.data, (v) => Math.round(Math.min(1, Math.max(0, v)) * 255))
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, lut.size, lut.size, lut.size, 0, gl.RGB, gl.UNSIGNED_BYTE, bytes)
      gl.uniform3fv(loc('domainMin'), lut.min)
      gl.uniform3fv(loc('domainMax'), lut.max)
      lastLut = lut
      gl.activeTexture(gl.TEXTURE0)
    }
    const picture = clip.kind === 'image' || clip.kind === 'video'
    const localGrade = !!(clip.localGrade && clip.mask && clip.mask.shape !== 'none')
    const mask = picture || localGrade ? resolveMaskAt(clip.mask, tick - clip.start) : undefined
    gl.uniform1i(loc('localGrade'), localGrade ? 1 : 0)
    if (mask) {
      // The shader runs on the full source before crop and flip. Mask positions
      // are expressed relative to the visible rectangle after both operations.
      const region = cropWindow(clip.crop)
      gl.uniform4f(loc('maskTransform'),
        (clip.flipH ? -1 : 1) / region.width, (clip.flipV ? -1 : 1) / region.height,
        ((clip.flipH ? 1 : 0) - region.left) / region.width,
        ((clip.flipV ? 1 : 0) - region.top) / region.height)
      const layers = [{ ...mask, combine: 'add' }, ...(mask.layers ?? [])]
      if (layers.length > maxMaskLayers) throw Error('蒙版图层数量超出范围')
      let usedFloats = 0
      for (const [i, layer] of layers.entries()) {
        let count = 0
        if (layer.shape === 'pen') {
          const points = layer.points && layer.points.length >= 3 ? layer.points : defaultPoly
          usedFloats = writePenPath(i, points)
          count = points.length
        } else {
          maskBoxes.set([layer.centerX ?? .5, layer.centerY ?? .5, layer.radius, layer.aspect ?? 1], i * 4)
        }
        maskInfo.set([masks.indexOf(layer.shape), combines.indexOf(layer.combine), count], i * 3)
        maskEdges.set([(layer.angle ?? 0) * Math.PI / 180, layer.feather, layer.invert ? 1 : 0], i * 3)
      }
      if (usedFloats) gl.bufferSubData(gl.UNIFORM_BUFFER, 0, penSegments, 0, usedFloats)
      gl.uniform1i(loc('maskLayerCount'), layers.length)
      gl.uniform3iv(loc('maskInfo[0]'), maskInfo)
      gl.uniform4fv(loc('maskBox[0]'), maskBoxes)
      gl.uniform3fv(loc('maskEdge[0]'), maskEdges)
    } else {
      gl.uniform1i(loc('maskLayerCount'), 0)
    }
    const portrait = 'portrait' in clip ? clip.portrait : undefined
    const face = portrait && faceAt(portrait.points, sourceTick(clip, tick))
    if (face?.confidence && portrait) {
      gl.uniform4f(loc('face'), face.x, face.y, face.w, face.h)
      gl.uniform3f(loc('beauty'), portrait.smooth, portrait.light, portrait.slim)
    } else gl.uniform4f(loc('face'), 0, 0, 0, 0)
    const key = clip.chromaKey
    if (key?.enabled) {
      gl.uniform3fv(loc('keyColor'), rgbComponents(key.color))
      gl.uniform2f(loc('keyRange'), key.similarity * Math.sqrt(3), key.blend * Math.sqrt(3))
    } else gl.uniform2f(loc('keyRange'), 0, 0)
    return !!mask && !localGrade
  }

  function draw(source: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement | Uint8Array, plan: PicturePlan<VisualClip>, tick: number) {
    const { width, height } = canvas
    const { clip, effects } = plan
    const raw = source instanceof Uint8Array
    if (gl.isContextLost()) throw Error('WebGL 上下文已丢失，请重试')
    if (lastWidth !== width || lastHeight !== height) {
      lastWidth = width
      lastHeight = height
      gl.viewport(0, 0, width, height)
      gl.uniform2f(loc('size'), width, height)
      for (const tex of textures) {
        gl.bindTexture(gl.TEXTURE_2D, tex)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      }
    }
    gl.bindTexture(gl.TEXTURE_2D, textures[0])
    if (raw) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, source)
    else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source)
    const cutout = configure(plan, tick)
    const passes = [{ mode: 0, strength: 1, time: tick / SECOND }]
    for (const fx of effects) {
      if (tick < fx.start || tick >= fx.end) continue
      const strength = effectStrength(fx, tick)
      if (strength > 0) passes.push({
        mode: videoEffectType.options.indexOf(fx.fx.type) + 1, strength, time: effectSeconds(fx, tick),
      })
    }
    for (const side of ['transitionIn', 'transitionOut'] as const) {
      if (clip.kind !== 'video' && clip.kind !== 'image') break
      const transition = clip[side]
      if (!transition) continue
      const index = gpuTransitions.findIndex((t) => t === transition.type)
      if (index < 0) continue
      const elapsed = side === 'transitionIn' ? tick - clip.start : clip.end - tick
      const duration = Math.min(transition.durationTicks, (clip.end - clip.start) * .48)
      if (elapsed < duration) passes.push({ mode: 19 + index, strength: (1 - elapsed / duration) ** 2, time: elapsed / SECOND })
    }
    for (const [i, pass] of passes.entries()) {
      const final = i === passes.length - 1
      gl.bindFramebuffer(gl.FRAMEBUFFER, final ? null : frame)
      if (!final) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, textures[(i + 1) % 2], 0)
      gl.bindTexture(gl.TEXTURE_2D, textures[i % 2])
      gl.uniform1i(loc('screen'), final && !raw ? 1 : 0)
      gl.uniform1i(loc('cutoutMask'), final && cutout ? 1 : 0)
      gl.uniform1i(loc('mode'), pass.mode)
      gl.uniform1f(loc('time'), pass.time)
      gl.uniform1f(loc('strength'), pass.strength)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }
    if (raw) {
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, source)
      if (gl.getError() !== gl.NO_ERROR) throw Error('导出着色器处理失败')
    }
  }
  const releaseContext = () => gl.getExtension('WEBGL_lose_context')?.loseContext()
  return {
    draw,
    isLost: () => gl.isContextLost(),
    releaseContext,
    dispose(discardCanvas = false) {
      gl.deleteBuffer(penBuffer)
      for (const tex of [...textures, cube]) gl.deleteTexture(tex)
      gl.deleteFramebuffer(frame)
      gl.deleteProgram(program)
      if (discardCanvas) releaseContext()
    },
  }
}
