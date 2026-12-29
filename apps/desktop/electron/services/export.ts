import { stat, statfs, writeFile } from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'
import { dirname, join, parse, resolve } from 'node:path'
import {
  duration,
  elapsedFraction,
  frame,
  karaokeStops,
  isGpuTransition,
  lanes,
  mouthRate,
  outputDimensions,
  SECOND,
  type BlendMode,
  type Clip,
  type ClipAudioFx,
  type ClipChromaKey,
  type ClipEnhance,
  type ClipFilter,
  type ClipMask,
  type ClipTransition,
  type ExportOptions,
  type PictureClip,
  type Project,
  type SpeedCurve,
  type Still,
} from '@lumia/core-schema'
import { inputFile, progressReader, seconds, type Progress } from './media'
import { encoderPixelFormat, softwareEncoders, type MediaTools } from './tools'
import { renderEffects, type EffectPaths } from './effects'
import { cubeChunks, readCube } from './lut'
import { ExportWork, outputVersion, publishExclusive, sameFile, type EncodedOutput } from './exportWork'
import { cropWindow, expression, visualLayers } from '@lumia/editor-core'
import { preparePictures, type RenderHost } from './gpu'
import { estimateExport } from '../../shared/exportEstimate'

function atempoChain(speed: number): string[] {
  const filters: string[] = []
  let remaining = speed
  while (remaining > 2) {
    filters.push('atempo=2')
    remaining /= 2
  }
  while (remaining < 0.5) {
    filters.push('atempo=0.5')
    remaining /= 0.5
  }
  if (remaining !== 1) filters.push('atempo=' + remaining.toFixed(8))
  return filters
}

function audioTempoFilters(speed: number, curve: SpeedCurve | undefined, source: number, samples: number, index: number): string[] {
  // Use the same 16 source intervals as speedCurveVideoExpr, coarsening
  // short edits to keep enough samples for pitch-preserving time stretch.
  const steps = Math.min(16, Math.floor(Math.min(source, samples) / 4800))
  if (!curve || steps < 2 || curve.speeds.every((value) => value === curve.speeds[0])) {
    const tempo = curve ? Math.max(0.1, Math.min(8, source / samples)) : speed
    const filters = atempoChain(tempo)
    // atempo can drop an entire short edit without a full analysis window.
    const window = Math.ceil(2048 * Math.max(1, tempo))
    if (filters.length && source < window) filters.unshift('apad=whole_len=' + window)
    return filters
  }

  const inputs: string[] = []
  const outputs: string[] = []
  const parts: string[] = []
  const overlap = 144 // 3 ms at 48 kHz
  let start = 0
  let elapsed = 0
  for (let i = 1; i <= steps; i++) {
    const end = Math.round(source * i / steps)
    const until = Math.round(samples * elapsedFraction(curve, i / steps))
    const length = until - elapsed
    const tempo = (end - start) / length
    // Read through the boundary for atempo's lookahead. Trim each part to
    // its own sample budget so rounding and filter latency never accumulate.
    const extra = Math.ceil(2880 * Math.max(1, tempo))
    const count = length + (i < steps ? overlap : 0)
    const filters = [
      `atrim=start_sample=${start}:end_sample=${end + extra}`, 'asetpts=N/SR/TB',
      'apad=whole_len=' + (end - start + extra), ...atempoChain(tempo),
      'apad=whole_len=' + count, 'atrim=end_sample=' + count, 'asetpts=N/SR/TB',
    ]
    const input = `[ramp${index}_${i}]`
    const output = `[tempo${index}_${i}]`
    inputs.push(input)
    outputs.push(output)
    parts.push(input + filters.join(',') + output)
    start = end
    elapsed = until
  }
  const split = 'asplit=' + steps + inputs.join('')
  const join = outputs.join('') + `acrossfade=n=${steps}:ns=${overlap}`
  return [[split, ...parts, join].join(';\n')]
}

function escapeFilterPath(filePath: string): string {
  // Escape the literal quote for both the filter graph and the filter option parser.
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'\\''")
}

function colorFilters(filter?: ClipFilter, lutFile = escapeFilterPath): string[] {
  if (!filter) return []
  const list: string[] = []
  if (filter.brightness !== 0 || filter.contrast !== 1 || filter.saturation !== 1) {
    list.push(
      'eq=brightness=' +
        filter.brightness.toFixed(3) +
        ':contrast=' +
        filter.contrast.toFixed(3) +
        ':saturation=' +
        filter.saturation.toFixed(3),
    )
  }
  if (Math.abs(filter.temperature) > 0.001) {
    const t = Math.max(-0.5, Math.min(0.5, filter.temperature))
    list.push('colorbalance=rs=' + t.toFixed(3) + ':bs=' + (-t).toFixed(3))
  }
  if (filter.tint && Math.abs(filter.tint) > 0.005) {
    list.push('hue=h=' + Math.round(filter.tint * 45))
  }
  const hi = filter.highlights ?? 0
  const sh = filter.shadows ?? 0
  const fade = filter.fade ?? 0
  if (Math.abs(hi) > 0.005 || Math.abs(sh) > 0.005 || fade > 0.005) {
    const blackOut = Math.min(0.28, Math.max(0, fade * 0.22)).toFixed(3)
    const shOut = Math.min(0.5, Math.max(0.05, 0.25 + sh * 0.18 + fade * 0.08)).toFixed(3)
    const hiOut = Math.min(0.98, Math.max(0.55, 0.75 + hi * 0.18)).toFixed(3)
    list.push(`curves=master='0/${blackOut} 0.25/${shOut} 0.75/${hiOut} 1/1'`)
  }
  if (filter.sharpen && filter.sharpen > 0.01) {
    const amt = (filter.sharpen * 1.6).toFixed(2)
    list.push(`unsharp=5:5:${amt}:5:5:0`)
  }
  if (filter.grain && filter.grain > 0.01) {
    const amt = Math.round(filter.grain * 28)
    list.push(`noise=alls=${amt}:allf=t+u`)
  }
  if (filter.curves) {
    const mapCurve = (pts: readonly number[]) =>
      pts.map((y, idx) => `${(idx / (pts.length - 1)).toFixed(2)}/${Math.max(0, Math.min(1, y)).toFixed(3)}`).join(' ')
    const parts: string[] = []
    if (filter.curves.master) parts.push(`master='${mapCurve(filter.curves.master)}'`)
    if (filter.curves.red) parts.push(`r='${mapCurve(filter.curves.red)}'`)
    if (filter.curves.green) parts.push(`g='${mapCurve(filter.curves.green)}'`)
    if (filter.curves.blue) parts.push(`b='${mapCurve(filter.curves.blue)}'`)
    if (parts.length) list.push('curves=' + parts.join(':'))
  }
  if (filter.hsl?.length) {
    const channelMap: Record<string, string> = {
      red: 'reds',
      yellow: 'yellows',
      green: 'greens',
      cyan: 'cyans',
      blue: 'blues',
      magenta: 'magentas',
    }
    const selective: string[] = []
    for (const band of filter.hsl) {
      if (Math.abs(band.hue) < 0.5 && Math.abs(band.saturation) < 0.01 && Math.abs(band.lightness) < 0.01) continue
      if (band.channel === 'all') {
        if (Math.abs(band.hue) >= 0.5 || Math.abs(band.saturation) >= 0.01 || Math.abs(band.lightness) >= 0.01) {
          list.push(`hue=h=${band.hue.toFixed(1)}:s=${Math.max(0, 1 + band.saturation).toFixed(3)}:b=${(band.lightness * 2).toFixed(3)}`)
        }
        continue
      }
      const key = channelMap[band.channel]
      if (!key) continue
      const c = Math.max(-1, Math.min(1, -band.hue / 180 - band.saturation * 0.35)).toFixed(3)
      const m = Math.max(-1, Math.min(1, band.hue / 240 + band.saturation * 0.25)).toFixed(3)
      const y = Math.max(-1, Math.min(1, band.saturation * 0.45)).toFixed(3)
      const k = Math.max(-1, Math.min(1, -band.lightness * 0.65)).toFixed(3)
      selective.push(`${key}=${c} ${m} ${y} ${k}`)
    }
    if (selective.length) list.push('selectivecolor=correction_method=relative:' + selective.join(':'))
  }
  if (filter.vignette > 0.001) {
    list.push('vignette=' + (0.9 * filter.vignette).toFixed(3))
  }
  if (filter.lutPath) {
    list.push(`lut3d=file='${lutFile(filter.lutPath)}'`)
  }
  return list
}

function enhanceFilters(enhance?: ClipEnhance, speed = 1, rate = '60/1'): string[] {
  if (!enhance) return []
  const list: string[] = []
  if (enhance.deflicker) list.push('deflicker=mode=am:size=7')
  if (enhance.delogo) {
    const { x, y, w, h } = enhance.delogo
    list.push(
      `delogo=x=iw*${x.toFixed(4)}:y=ih*${y.toFixed(4)}:w=max(4\\,iw*${w.toFixed(4)}):h=max(4\\,ih*${h.toFixed(4)})`,
    )
  }
  if (enhance.slowMoInterpolate && speed < 0.99) {
    list.push(`minterpolate=fps=${rate}:mi_mode=mci:mc_mode=aobmc:vsbmc=1`)
  }
  if (enhance.motionBlur) {
    list.push('tblend=all_mode=average,framestep=1')
  }
  return list
}

function audioFxFilters(fx: ClipAudioFx, samples: number): string[] {
  const list: string[] = []
  if (fx.channelFill === 'left') list.push('pan=stereo|c0=c0|c1=c0')
  else if (fx.channelFill === 'right') list.push('pan=stereo|c0=c1|c1=c1')
  else if (fx.channelFill === 'mono') list.push('pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1')

  if (fx.denoise) {
    const nr = Math.round(10 + (fx.denoiseStrength ?? 0.6) * 20)
    // afftdn buffers two 12.5 ms hops. Flush the tail before dropping its latency.
    list.push(`highpass=f=80,apad=pad_len=1200,afftdn=nr=${nr}:nf=-25,atrim=start_sample=1200,asetpts=N/SR/TB`)
  }
  if (fx.voice && fx.voice !== 'none') {
    switch (fx.voice) {
      case 'enhance':
        list.push('highpass=f=85,equalizer=f=3000:t=q:w=1.2:g=4,acompressor=threshold=-18dB:ratio=3:attack=10:release=120')
        break
      case 'deep':
      case 'chipmunk':
      case 'robot': {
        const ratio = { deep: 0.78, chipmunk: 1.38, robot: 0.92 }[fx.voice]
        // Give atempo a full analysis window even on a single frame.
        list.push(`asetrate=48000*${ratio},aresample=48000,apad=pad_len=2048,atempo=${1 / ratio}`)
        if (fx.voice === 'robot') list.push('aecho=0.8:0.88:12:0.5')
        break
      }
      case 'echo':
        list.push('aecho=0.8:0.75:180|320:0.45|0.25')
        break
      case 'telephone':
        list.push('highpass=f=350,lowpass=f=3200,acompressor=threshold=-20dB:ratio=4')
        break
      case 'radio':
        list.push('highpass=f=220,lowpass=f=4500,equalizer=f=1800:t=q:w=1.5:g=5,acompressor=threshold=-16dB:ratio=3.5')
        break
    }
  }
  if (fx.eq) {
    const [low, mid, high] = fx.eq
    if (Math.abs(low) > 0.1) list.push(`equalizer=f=120:t=q:w=1.0:g=${low.toFixed(2)}`)
    if (Math.abs(mid) > 0.1) list.push(`equalizer=f=1000:t=q:w=1.2:g=${mid.toFixed(2)}`)
    if (Math.abs(high) > 0.1) list.push(`equalizer=f=6000:t=q:w=1.0:g=${high.toFixed(2)}`)
  }
  if (fx.compression && fx.compression > 1.05) {
    list.push(`acompressor=threshold=-20dB:ratio=${fx.compression.toFixed(2)}:attack=10:release=140`)
  }
  if (fx.loudnorm) {
    // Give loudnorm a complete 3 s measurement window. Its short-input mode
    // can emit NaNs on silence or normalize sub-gate noise to the peak limit.
    // Repeat only for analysis, then cut back to the edit before gain and delay.
    const window = 3 * 48000
    list.push('atrim=end_sample=' + samples)
    if (samples < window) {
      list.push('apad=whole_len=' + samples, `aloop=loop=${Math.ceil(window / samples) - 1}:size=${samples}`)
    } else {
      list.push('apad=whole_len=' + window)
    }
    // Dynamic loudnorm outputs 192 kHz. adelay's S unit counts samples at its input rate.
    list.push('loudnorm=I=-16:TP=-1.5:LRA=11', 'aresample=48000', 'atrim=end_sample=' + samples)
  }
  if (fx.limiter !== undefined && fx.limiter < -0.1) {
    const linear = Math.max(0.0625, Math.min(1, 10 ** (fx.limiter / 20)))
    list.push(`alimiter=limit=${linear.toFixed(6)}:attack=5:release=50:level=false:latency=true`)
  }
  return list
}

function speedCurveVideoExpr(curve: SpeedCurve, sourceSec: number, outputSec: number): string {
  const steps = 16
  const sVar = `clip((PTS-STARTPTS)*TB/${Math.max(0.001, sourceSec).toFixed(5)},0,1)`
  let expr = outputSec.toFixed(5)
  for (let i = steps - 1; i >= 0; i--) {
    const s0 = i / steps
    const s1 = (i + 1) / steps
    const t0 = elapsedFraction(curve, s0) * outputSec
    const t1 = elapsedFraction(curve, s1) * outputSec
    const seg = `(${t0.toFixed(5)}+((${sVar}-${s0.toFixed(5)})/${(s1 - s0).toFixed(5)})*${(t1 - t0).toFixed(5)})`
    expr = `if(lt(${sVar},${s1.toFixed(5)}),${seg},${expr})`
  }
  return `setpts='(${expr})/TB'`
}

function volumeKeysExpr(keys: { at: number; value: number }[], gain: number): string {
  const sorted = [...keys].sort((a, b) => a.at - b.at)
  const tTicks = 't*' + SECOND
  // A linear chain of if() expressions exceeds FFmpeg's parser depth well
  // before the project's 512-key limit. A balanced tree needs at most 9 levels.
  function segment(lo: number, hi: number): string {
    const a = sorted[lo]
    const b = sorted[hi]
    if (lo === hi) return String(a.value)
    if (hi === lo + 1) {
      const fraction = `clip((${tTicks}-${a.at})/${Math.max(1, b.at - a.at)},0,1)`
      return `(${a.value}+(${b.value - a.value})*${fraction})`
    }
    const mid = Math.floor((lo + hi) / 2)
    return `if(lt(${tTicks},${sorted[mid].at}),${segment(lo, mid)},${segment(mid, hi)})`
  }
  return gain + '*' + segment(0, sorted.length - 1)
}

const ffmpegBlendMap: Record<Exclude<BlendMode, 'normal'>, string> = {
  screen: 'screen',
  multiply: 'multiply',
  overlay: 'overlay',
  lighten: 'lighten',
  darken: 'darken',
  'hard-light': 'hardlight',
  'soft-light': 'softlight',
  'color-dodge': 'dodge',
  difference: 'difference',
}

function chromaKeyFilter(ck?: ClipChromaKey): string[] {
  if (!ck || !ck.enabled) return []
  const hex = ck.color.replace(/^#/, '').slice(0, 6).toLowerCase()
  return [`colorkey=0x${hex}:${ck.similarity.toFixed(3)}:${ck.blend.toFixed(3)}`]
}

function maskKeyExpr(keys: NonNullable<ClipMask['keys']>, field: 'centerX' | 'centerY' | 'angle' | 'radius' | 'feather' | 'aspect'): string {
  const sorted = [...keys].sort((a, b) => a.at - b.at)
  const tTicks = 'T*' + SECOND
  let expr = String(sorted[sorted.length - 1][field])
  for (let i = sorted.length - 2; i >= 0; i--) {
    const a = sorted[i]
    const b = sorted[i + 1]
    const span = Math.max(1, b.at - a.at)
    const seg = `(${a[field]}+(${b[field] - a[field]})*(${tTicks}-${a.at})/${span})`
    expr = `if(lt(${tTicks},${b.at}),${seg},${expr})`
  }
  return `if(lt(${tTicks},${sorted[0].at}),${sorted[0][field]},${expr})`
}

function maskPointExpr(keys: NonNullable<ClipMask['keys']>, vertexIndex: number, axis: 0 | 1): string {
  const sorted = [...keys].sort((a, b) => a.at - b.at)
  const tTicks = 'T*' + SECOND
  const val = (k: NonNullable<ClipMask['keys']>[number]) => k.points![vertexIndex][axis]
  let expr = val(sorted[sorted.length - 1]).toFixed(5)
  for (let i = sorted.length - 2; i >= 0; i--) {
    const a = sorted[i]
    const b = sorted[i + 1]
    const span = Math.max(1, b.at - a.at)
    const va = val(a)
    const vb = val(b)
    const seg = Math.abs(vb - va) < 1e-6 ? va.toFixed(5) : `(${va.toFixed(5)}+(${(vb - va).toFixed(5)})*(${tTicks}-${a.at})/${span})`
    expr = `if(lt(${tTicks},${b.at}),${seg},${expr})`
  }
  return `if(lt(${tTicks},${sorted[0].at}),${val(sorted[0]).toFixed(5)},${expr})`
}

function singleMaskFactorExpr(
  mask: Pick<ClipMask, 'shape' | 'points' | 'keys' | 'radius' | 'feather' | 'invert' | 'centerX' | 'centerY' | 'angle' | 'aspect'>,
  start: number,
): string | null {
  if (mask.shape === 'none') return null
  // Adjustment masks run on the scene clock. Move their local keys onto that clock once.
  const keys = start ? mask.keys?.map((key) => ({ ...key, at: key.at + start })) : mask.keys
  if (mask.shape === 'pen') {
    const basePts = mask.points && mask.points.length >= 3
      ? mask.points
      : [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]]
    const penKeys = keys?.length && keys.every((k) => k.points && k.points.length === basePts.length)
      ? keys
      : undefined
    const crossings: string[] = []
    for (let i = 0; i < basePts.length; i++) {
      const next = (i + 1) % basePts.length
      if (penKeys) {
        const x1 = maskPointExpr(penKeys, i, 0)
        const y1 = maskPointExpr(penKeys, i, 1)
        const x2 = maskPointExpr(penKeys, next, 0)
        const y2 = maskPointExpr(penKeys, next, 1)
        const dy = `(${y2}-${y1})`
        crossings.push(`(gt(abs(${dy}),0.00001)*gte(Y/H,min(${y1},${y2}))*lt(Y/H,max(${y1},${y2}))*lt(X/W,${x1}+(Y/H-${y1})*(${x2}-${x1})/if(gt(abs(${dy}),0.00001),${dy},1)))`)
      } else {
        const [x1, y1] = basePts[i]
        const [x2, y2] = basePts[next]
        if (Math.abs(y2 - y1) < 1e-6) continue
        const yMin = Math.min(y1, y2).toFixed(5)
        const yMax = Math.max(y1, y2).toFixed(5)
        const slope = ((x2 - x1) / (y2 - y1)).toFixed(6)
        crossings.push(`(gte(Y/H,${yMin})*lt(Y/H,${yMax})*lt(X/W,${x1.toFixed(5)}+(Y/H-${y1.toFixed(5)})*(${slope})))`)
      }
    }
    const inside = crossings.length ? `mod(${crossings.join('+')},2)` : '1'
    return mask.invert ? `(1-${inside})` : inside
  }
  const animated = !!keys?.length
  const r = animated ? `clip(${maskKeyExpr(keys, 'radius')},0.05,1)` : Math.max(0.05, Math.min(1, mask.radius)).toFixed(3)
  const feather = animated ? `max(0.001,${maskKeyExpr(keys, 'feather')})` : String(Math.max(0.001, mask.feather))
  const angleExpr = animated ? `((${maskKeyExpr(keys, 'angle')})*PI/180)` : ''
  const radians = (mask.angle ?? 0) * Math.PI / 180
  const cosine = animated ? `cos(${angleExpr})` : Math.cos(radians).toFixed(6)
  const sine = animated ? `sin(${angleExpr})` : Math.sin(radians).toFixed(6)
  const cx = animated ? maskKeyExpr(keys, 'centerX') : String(mask.centerX ?? 0.5)
  const cy = animated ? maskKeyExpr(keys, 'centerY') : String(mask.centerY ?? 0.5)
  const aspect = animated ? `max(0.1,${maskKeyExpr(keys, 'aspect')})` : String(mask.aspect ?? 1)
  const horizontal = `(X/W-${cx})`
  const vertical = `(Y/H-${cy})`
  const across = `(2*(${horizontal}*${cosine}+${vertical}*${sine})/${aspect})`
  const down = `(2*(${vertical}*${cosine}-${horizontal}*${sine}))`
  const distance = {
    circle: `hypot(${across},${down})`,
    rect: `max(abs(${across}),abs(${down}))`,
    rounded: `pow(pow(abs(${across}),4)+pow(abs(${down}),4),0.25)`,
    linear: `(0.5+${down}/2)`,
    diamond: `(abs(${across})+abs(${down}))`,
    mirror: `abs(${down})`,
  }[mask.shape]
  const expr = `clip((${r}-${distance})/${feather},0,1)`
  return mask.invert ? `(1-${expr})` : expr
}

function maskFilter(mask?: ClipMask, start = 0): string[] {
  if (!mask || mask.shape === 'none') return []
  let factor = singleMaskFactorExpr(mask, start)
  if (!factor) return []
  const layers = (mask.layers ?? []).filter((layer) => layer.shape !== 'none')
  for (const layer of layers) {
    const next = singleMaskFactorExpr(layer, start)
    if (!next) continue
    if (layer.combine === 'subtract') factor = `(${factor}*(1-${next}))`
    else if (layer.combine === 'intersect') factor = `min(${factor},${next})`
    else factor = `max(${factor},${next})`
  }
  const finalFactor = layers.length ? `clip(${factor},0,1)` : factor
  return [`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*${finalFactor}'`]
}

function transitionFilters(
  tr: ClipTransition | undefined,
  dir: 'in' | 'out',
  clipSeconds: number,
): string[] {
  if (!tr || isGpuTransition(tr.type)) return []
  const d = Math.min(clipSeconds * 0.48, tr.durationTicks / SECOND)
  if (d <= 0.01) return []
  const st = dir === 'in' ? 0 : Math.max(0, clipSeconds - d)
  if (tr.type === 'fade-black') return ['fade=t=' + dir + ':st=' + st.toFixed(4) + ':d=' + d.toFixed(4) + ':color=black']
  if (tr.type === 'fade-white') return ['fade=t=' + dir + ':st=' + st.toFixed(4) + ':d=' + d.toFixed(4) + ':color=white']
  if (tr.type === 'glitch') {
    const active = dir === 'in' ? 'lt(t,' + d.toFixed(4) + ')' : 'gt(t,' + st.toFixed(4) + ')'
    return [
      "rgbashift=rh=12:bh=-12:enable='" + active + "'",
      'fade=t=' + dir + ':st=' + st.toFixed(4) + ':d=' + d.toFixed(4) + ':alpha=1',
    ]
  }
  if (tr.type === 'wipe-left' || tr.type === 'wipe-right') {
    const progress = dir === 'in' ? 'T/' + d : '(' + clipSeconds + '-T)/' + d
    const position = tr.type === 'wipe-left' ? '(W-X)/W' : 'X/W'
    return [`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*lte(${position},${progress})'`]
  }
  if (tr.type === 'zoom') {
    const progress = dir === 'in' ? 't/' + d : '(' + clipSeconds + '-t)/' + d
    const scale = `(1+0.35*(1-clip(${progress},0,1)))`
    return [
      `fade=t=${dir}:st=${st}:d=${d}:alpha=1`,
      `scale=w='round(iw*${scale})':h='round(ih*${scale})':eval=frame`,
    ]
  }
  return ['fade=t=' + dir + ':st=' + st.toFixed(4) + ':d=' + d.toFixed(4) + ':alpha=1']
}

function transitionXExpr(clip: Clip, baseX: string, width: number): string {
  if (clip.kind === 'audio' || clip.kind === 'effect') return baseX
  const offsets: string[] = []
  for (const edge of ['in', 'out'] as const) {
    const transition = edge === 'in' ? clip.transitionIn : clip.transitionOut
    if (transition?.type !== 'slide-left' && transition?.type !== 'glitch') continue
    const seconds = Math.min(transition.durationTicks, (clip.end - clip.start) * 0.48) / SECOND
    const elapsed = edge === 'in' ? '(t-' + clip.start / SECOND + ')' : '(' + clip.end / SECOND + '-t)'
    const progress = `clip(${elapsed}/${seconds},0,1)`
    const displacement = `${width}*(1-${progress})`
    offsets.push(transition.type === 'glitch'
      ? `${displacement}*0.03*sin(42*${progress})`
      : displacement)
  }
  return offsets.length ? '(' + baseX + '+' + offsets.join('+') + ')' : baseX
}

function timingFilters(clip: PictureClip, rate: string) {
  const filters: string[] = []
  if (clip.kind === 'video') {
    if (clip.reversed) filters.push('reverse')
    if (clip.speedCurve) {
      filters.push(speedCurveVideoExpr(clip.speedCurve, (clip.out - clip.in) / SECOND, (clip.end - clip.start) / SECOND))
    } else if (clip.speed && clip.speed !== 1) filters.push('setpts=(PTS-STARTPTS)/' + clip.speed.toFixed(4))
  }
  if (clip.enhance) filters.push(...enhanceFilters(clip.enhance, clip.kind === 'video' ? clip.speed : 1, rate))
  filters.push('fps=' + rate)
  return filters
}

export function exportGraph(
  p: Project,
  options: ExportOptions,
  folder: string,
  alpha = false,
  rendered = new Map<string, string>(),
  adjustmentLut = escapeFilterPath,
) {
  const { width, height } = outputDimensions(p.canvas, options.resolution)
  const tenBit = !alpha && options.bitDepth === 10
  const compositeFormat = tenBit ? 'yuv444p10' : 'auto'
  const rate = options.fps.num + '/' + options.fps.den
  const step = frame(options.fps)
  const count = Math.ceil(duration(p.tracks) / step)
  if (!count) throw Error('当前场景没有片段')
  const length = count * step
  const inputs: string[] = []
  const bg = p.settings.background
  const baseColor =
    alpha
      ? 'black@0.0'
      : bg?.mode === 'color' && bg.color
        ? '0x' + bg.color.replace(/^#/, '').slice(0, 6).toLowerCase()
        : 'black'
  const graph = [
    'color=c=' +
      baseColor +
      ':s=' +
      width +
      'x' +
      height +
      ':r=' +
      rate +
      ':d=' +
      seconds(length) +
      (alpha ? ',format=rgba' : tenBit ? ',format=yuv444p10le' : '') +
      '[base]',
  ]
  let picture = '[base]'
  let audio = ''
  let index = 0
  let inputIndex = 0
  let audioCount = 0
  const sources = new Map(p.assets.map((a) => [a.id, a]))
  const allLanes = lanes(p.tracks)
  const anySolo = allLanes.some((lane) => lane.solo)
  for (const track of allLanes) {
    if (track.hidden) continue
    const trackMuted = track.muted || (anySolo && !track.solo)
    const trackGain = track.gain ?? 1
    const trackPan = track.pan ?? 0
    for (const { clip, hold } of visualLayers(track)) {
      if (clip.kind === 'effect') continue
      // Adjustment layer grades the current composite picture directly without requiring a separate input
      if (clip.kind === 'shape' && clip.adjustment && !alpha) {
        const gradeFilters = colorFilters(clip.filter, adjustmentLut)
        if (gradeFilters.length) {
          const enable = "between(round(t*" + SECOND + '),' + clip.start + ',' + (clip.end - 1) + ')'
          const adjBase = '[adjb' + index + ']'
          const adjSrc = '[adjs' + index + ']'
          const adjGraded = '[adjg' + index + ']'
          const next = '[merged' + index + ']'
          graph.push(picture + 'split' + adjBase + adjSrc)
          const masked = clip.mask && clip.mask.shape !== 'none' ? ['format=rgba', ...maskFilter(clip.mask, clip.start)] : []
          graph.push(adjSrc + [...gradeFilters, ...masked].join(',') + adjGraded)
          const format = tenBit ? ':format=yuv444p10' : ''
          graph.push(adjBase + adjGraded + `overlay=0:0${format}:eof_action=pass:enable='${enable}'` + next)
          picture = next
          index++
        }
        continue
      }
      const source = 'assetId' in clip ? sources.get(clip.assetId) : undefined
      const t = clip.transform
      const hasAudio = !!(options.audio && source?.hasAudio && !trackMuted && trackGain > 0 && (t.volume > 0 || ('volumeKeys' in clip && clip.volumeKeys?.length)))
      if (clip.kind === 'audio' && !hasAudio) continue
      const animated = clip.kind === 'text' && clip.effect
      const file = source?.sourcePath ?? join(folder, clip.id + (animated ? '.mov' : '.png'))
      const still = !animated && clip.kind !== 'video' && clip.kind !== 'audio'
      const speedCurveVal = 'speedCurve' in clip ? clip.speedCurve : undefined
      const speed = 'speed' in clip && clip.speed ? clip.speed : 1
      const reversed = 'reversed' in clip && !!clip.reversed
      const clipSeconds = (clip.end - clip.start) / SECOND
      const span = seconds(clip.end - clip.start)
      const sourceSpan = seconds(clip.out - clip.in)
      const sourceSpanSec = (clip.out - clip.in) / SECOND
      const baked = rendered.get(clip.id)
      const bakedStill = !!baked && baked.endsWith('.png')
      const sequence = (clip.kind === 'text' && !animated && clip.karaoke?.enabled && clip.karaoke.words.length) ||
        (clip.kind === 'shape' && clip.presenter?.mouths.length)
      const staticGraphic = !baked && !sequence && still && (clip.kind === 'text' || clip.kind === 'shape')
      // Text and shape bitmaps already include their color grade, before motion and compositing.
      const graded = baked || clip.kind === 'text' || clip.kind === 'shape'
      const videoInput = inputIndex++
      let audioInput = videoInput
      if (bakedStill) {
        inputs.push('-framerate', rate, '-loop', '1', '-t', span, ...inputFile(baked))
        if (hasAudio) {
          audioInput = inputIndex++
          inputs.push('-ss', seconds(clip.in), '-t', sourceSpan, ...inputFile(file))
        }
      } else if (baked) {
        inputs.push(...inputFile(baked))
        if (hasAudio) {
          audioInput = inputIndex++
          inputs.push('-ss', seconds(clip.in), '-t', sourceSpan, ...inputFile(file))
        }
      } else if (sequence) {
        inputs.push('-f', 'concat', '-safe', '0', '-t', span, ...inputFile(join(folder, clip.id + '.ffconcat')))
      } else if (staticGraphic) {
        inputs.push('-framerate', rate, ...inputFile(file))
      } else if (still) {
        inputs.push('-framerate', rate, '-loop', '1', '-t', span, ...inputFile(file))
      } else {
        inputs.push('-ss', seconds(clip.in), '-t', sourceSpan, ...inputFile(file))
      }
      if (clip.kind !== 'audio') {
        const label = '[v' + index + ']'
        const next = '[merged' + index + ']'
        const w = Math.max(2, Math.round(width * t.scale))
        const h = Math.max(2, Math.round(height * t.scale))
        const start = Math.ceil(clip.start / step)
        const filters = !baked && (clip.kind === 'video' || clip.kind === 'image')
          ? timingFilters(clip, rate) : ['fps=' + rate]
        if ('flipH' in clip && clip.flipH) filters.push('hflip')
        if ('flipV' in clip && clip.flipV) filters.push('vflip')
        if ('crop' in clip && clip.crop) {
          const region = cropWindow(clip.crop)
          if (region.width < 1 || region.height < 1)
            filters.push(`crop=iw*${region.width.toFixed(8)}:ih*${region.height.toFixed(8)}:iw*${region.left.toFixed(8)}:ih*${region.top.toFixed(8)}:exact=1`)
        }
        const isLocalGrade = Boolean(clip.localGrade && clip.mask && clip.mask.shape !== 'none')
        if (!graded && !isLocalGrade && clip.filter) filters.push(...colorFilters(clip.filter))
        const scaleIdx = filters.length
        filters.push('scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease:reset_sar=1')
        // Keep source precision on ordinary video layers. Masks, shader output and
        // bitmap titles still use their existing RGBA processing.
        const highPrecision = tenBit && clip.kind === 'video' && !baked &&
          !clip.chromaKey?.enabled && (!clip.mask || clip.mask.shape === 'none') &&
          !clip.transitionIn && !clip.transitionOut && !clip.keyframes?.length &&
          !t.rotation && t.opacity === 1 && (!clip.blendMode || clip.blendMode === 'normal')
        filters.push(highPrecision ? 'format=yuva444p10le' : 'format=rgba')
        if (!graded && clip.chromaKey?.enabled) filters.push(...chromaKeyFilter(clip.chromaKey))
        if (staticGraphic) {
          // Decode and resize once, then evaluate masks, motion and transitions per frame.
          const frames = Math.max(1, Math.ceil(clip.end / step) - start)
          filters.push('tpad=stop_mode=clone:stop=' + (frames - 1))
        }
        if (!baked && !isLocalGrade && clip.mask && clip.mask.shape !== 'none') filters.push(...maskFilter(clip.mask))

        let dynamicOpacityExpr: string | undefined
        const postFilters: string[] = []
        // Stretch in source axes, before any rotation. The longer axis keeps its fitted resolution.
        if (clip.stretch && clip.stretch.x !== clip.stretch.y) {
          const { x, y } = clip.stretch
          postFilters.push(`scale=w='max(2,round(iw*${x}))':h='max(2,round(ih*${y}))':reset_sar=1`)
        }
        const padding = 'tpad=stop_mode=clone:stop_duration=' + (.1 + hold / SECOND)
        if (clip.keyframes?.length) {
          const offset = start * step - clip.start
          const clock = 'n*' + step + '+' + offset
          const scale = expression(clip, 'scale', clock)
          const rotation = expression(clip, 'rotation', clock)
          const opacity = expression(clip, 'opacity', 'N*' + step + '+' + offset)
          const diagonal = Math.ceil(Math.hypot(width, height) / 2) * 2
          filters[scaleIdx] = 'scale=' + width + ':' + height + ':force_original_aspect_ratio=decrease:reset_sar=1'
          if (opacity !== '1') dynamicOpacityExpr = opacity
          if (rotation !== '0')
            postFilters.push("rotate='(" + rotation + ")*PI/180':ow=" + diagonal + ':oh=' + diagonal + ':c=none')
          if (scale !== '1')
            postFilters.push(
              "scale=w='max(2,round(iw*(" + scale + ")))':h='max(2,round(ih*(" + scale + ")))':eval=frame",
            )
        } else if (t.rotation) {
          const angle = t.rotation + '*PI/180'
          postFilters.push('rotate=' + angle + ':ow=rotw(' + angle + '):oh=roth(' + angle + '):c=none')
        }
        let stream = '[' + videoInput + ':V:0]' + filters.join(',') + ','
        if (!graded && isLocalGrade && clip.filter) {
          const lgBase = '[lgb' + index + ']'
          const lgCopy = '[lgc' + index + ']'
          const lgGraded = '[lgg' + index + ']'
          const lgComp = '[lgm' + index + ']'
          graph.push(stream + 'split' + lgBase + lgCopy)
          graph.push(lgCopy + [...colorFilters(clip.filter), 'format=rgba', ...maskFilter(clip.mask)].join(',') + lgGraded)
          graph.push(lgBase + lgGraded + 'overlay=0:0:format=auto' + lgComp)
          stream = lgComp + 'format=rgba,'
        }
        if (dynamicOpacityExpr) {
          // Apply 2x2 scalar opacity mask while frame size is constant (BEFORE rotate / dynamic eval=frame scale)
          const rgb = '[vrgb' + index + ']'
          const origA = '[voa' + index + ']'
          const extA = '[vea' + index + ']'
          const maskSmall = '[vms' + index + ']'
          const maskScaled = '[vm' + index + ']'
          const extRef = '[ver' + index + ']'
          const mulA = '[vam' + index + ']'
          const post = '[vpost' + index + ']'
          graph.push(stream + 'split' + rgb + origA)
          graph.push(origA + 'alphaextract' + extA)
          graph.push(
            'color=c=black:s=2x2:r=' +
              rate +
              ':d=' +
              seconds(clip.end - clip.start + Math.round(0.2 * SECOND)) +
              ',format=gray,geq=lum=\'clip(round(255*(' +
              dynamicOpacityExpr +
              ')),0,255)\'' +
              maskSmall,
          )
          graph.push(maskSmall + extA + 'scale2ref=flags=neighbor' + maskScaled + extRef)
          graph.push(extRef + maskScaled + 'blend=all_mode=multiply' + mulA)
          graph.push(rgb + mulA + 'alphamerge' + post)
          stream = post
        } else if (!clip.keyframes?.length && t.opacity !== 1) {
          stream += 'colorchannelmixer=aa=' + t.opacity + ','
        }
        const finishFilters = [
          ...transitionFilters(clip.transitionIn, 'in', clipSeconds),
          ...transitionFilters(clip.transitionOut, 'out', clipSeconds),
          padding,
          'setpts=PTS-STARTPTS+' + start,
        ]

        const local = 'round(t*' + SECOND + ')-' + clip.start
        const rawX = clip.keyframes?.length
          ? width + '*(0.5+' + expression(clip, 'x', local) + ')'
          : String(Math.round(width * (0.5 + t.x)))
        const xExpr = transitionXExpr(clip, rawX, width)
        const x = clip.keyframes?.length || xExpr !== rawX ? "'" + xExpr + "'" : xExpr
        const y = clip.keyframes?.length
          ? "'" + height + '*(0.5+' + expression(clip, 'y', local) + ")'"
          : Math.round(height * (0.5 + t.y))
        const enable = "between(round(t*" + SECOND + '),' + clip.start + ',' + (clip.end + hold - 1) + ')'
        // Optional Gaussian blur or smart edge-extend canvas fill behind main-track visual clips
        if (!alpha && (bg?.mode === 'blur' || bg?.mode === 'extend') && track.id === p.tracks.main.id && (clip.kind === 'video' || clip.kind === 'image')) {
          const blurRadius = bg.mode === 'extend' ? 14 : Math.max(5, Math.min(60, Math.round(bg.blur ?? 24)))
          const blurSrc = '[vblur_src' + index + ']'
          const fgSplit = '[vfg_src' + index + ']'
          const blurLayer = '[vblur' + index + ']'
          const withBlur = '[withblur' + index + ']'
          graph.push(stream + 'split' + blurSrc + fgSplit)
          stream = fgSplit
          const bgFilter =
            bg.mode === 'extend'
              ? `scale=${width}:${height}:flags=bicubic,boxblur=${blurRadius}:2,eq=saturation=0.92:brightness=-0.04`
              : `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=${blurRadius}:2`
          // Keep the canvas full-sized throughout zoom, slide and transform animations.
          const bgFinish = finishFilters.filter((filter) => !filter.startsWith('scale='))
          graph.push(blurSrc + [bgFilter, ...bgFinish].join(',') + blurLayer)
          const format = tenBit ? ':format=yuv444p10' : ''
          graph.push(picture + blurLayer + `overlay=0:0${format}:eof_action=pass:enable='${enable}'` + withBlur)
          picture = withBlur
        }
        graph.push(stream + [...postFilters, ...finishFilters].join(',') + label)
        const mode = 'blendMode' in clip && clip.blendMode && clip.blendMode !== 'normal' ? clip.blendMode : null
        if (mode && !alpha) {
          const ffMode = ffmpegBlendMap[mode]
          const bgCopy = '[bgc' + index + ']'
          const bgBlend = '[bgb' + index + ']'
          const fgPad = '[fgp' + index + ']'
          const blended = '[bld' + index + ']'
          const pad = '[pad' + index + ']'
          const alphaInput = '[inAlpha' + index + ']'
          const opacity = '[alpha' + index + ']'
          const combined = '[mix' + index + ']'
          graph.push(picture + 'format=gbrp,split' + bgCopy + bgBlend)
          graph.push('color=c=black@0:s=' + width + 'x' + height + ':r=' + rate + ':d=' +
            seconds(length) + ',format=rgba' + pad)
          graph.push(
            pad +
              label +
              'overlay=x=' +
              x +
              '-w/2:y=' +
              y +
              "-h/2:format=auto:eof_action=pass:enable='" +
              enable +
              "',format=rgba,split" + fgPad + alphaInput,
          )
          graph.push(alphaInput + 'alphaextract' + opacity)
          graph.push(
            bgBlend +
              fgPad +
              'blend=all_mode=' +
              ffMode +
              ":enable='" +
              enable +
              "'" +
              blended,
          )
          graph.push(blended + opacity + 'alphamerge' + combined)
          graph.push(bgCopy + combined + "overlay=0:0:format=auto:enable='" + enable + "'" + next)
        } else {
          graph.push(
            picture +
              label +
              'overlay=x=' +
              x +
              '-w/2:y=' +
              y +
              "-h/2:format=" + compositeFormat + ":eof_action=pass:enable='" +
              enable +
              "'" +
              next,
          )
        }
        picture = next
      }
      if (hasAudio) {
        const delay = Math.round((clip.start * 48000) / SECOND)
        const samples = Math.max(1, Math.round(clipSeconds * 48000))
        const label = '[a' + index + ']'
        const afilters = ['aresample=48000', 'aformat=channel_layouts=stereo:sample_fmts=fltp']
        if (reversed) afilters.push('areverse')
        afilters.push(...audioTempoFilters(speed, speedCurveVal, Math.round(sourceSpanSec * 48000), samples, index))
        if ('audioFx' in clip && clip.audioFx) afilters.push(...audioFxFilters(clip.audioFx, samples))
        afilters.push('atrim=end_sample=' + samples, 'asetpts=N/SR/TB')
        let gain = t.volume * trackGain
        if ('audioFade' in clip && clip.audioFade) {
          const fadeIn = Math.round(clip.audioFade.fadeIn * 48000 / SECOND)
          const fadeOut = Math.round(clip.audioFade.fadeOut * 48000 / SECOND)
          if (fadeIn > 0) afilters.push('afade=t=in:ss=0:ns=' + fadeIn)
          if (fadeOut > 0) {
            // Fades may overlap or extend past the edit. Match the preview's
            // product of the two ramps even when the fade starts before zero.
            const count = Math.min(samples, fadeOut)
            gain *= count / fadeOut
            afilters.push(`afade=t=out:ss=${samples - count}:ns=${count}`)
          }
        }
        const volKeys = 'volumeKeys' in clip && clip.volumeKeys?.length ? clip.volumeKeys : undefined
        if (volKeys) {
          // Decoders and loudnorm can emit the whole clip in one frame.
          afilters.push('asetnsamples=n=48:p=0', `volume='${volumeKeysExpr(volKeys, gain)}':eval=frame`)
        } else {
          afilters.push('volume=' + gain)
        }
        if (Math.abs(trackPan) > 0.01) {
          const leftG = Math.min(1, 1 - trackPan).toFixed(3)
          const rightG = Math.min(1, 1 + trackPan).toFixed(3)
          afilters.push(`pan=stereo|c0=${leftG}*c0|c1=${rightG}*c1`)
        }
        afilters.push('adelay=' + delay + 'S:all=1')
        graph.push('[' + audioInput + ':a:0]' + afilters.join(',') + label)
        audio += label
        audioCount++
      }
      index++
    }
  }
  const outputFormat = alpha ? 'rgba' : encoderPixelFormat(options.bitDepth, false)
  graph.push(picture + 'trim=end_frame=' + count + ',format=' + outputFormat + '[out]')
  if (options.audio) {
    graph.push('anullsrc=r=48000:cl=stereo:d=' + seconds(length) + '[silent]')
    graph.push(
      '[silent]' + audio + 'amix=inputs=' + (audioCount + 1) + ':duration=first:normalize=0[audio]',
    )
  }
  return { inputs, graph: graph.join(';\n'), length, count, width, height }
}

async function writeGraphic(work: ExportWork, layer: Still, clip: Clip | undefined, signal: AbortSignal) {
  if (!/^[a-zA-Z0-9_-]+$/.test(layer.id) || layer.png[0] !== 137 || layer.png[1] !== 80)
    throw Error('图层格式无效')
  signal.throwIfAborted()
  await work.write(layer.id + '.png', layer.png)
  if (clip?.kind === 'shape' && clip.presenter?.mouths.length) {
    const poseFiles = new Map<number, string>([[0, layer.id + '.png']])
    for (const state of layer.states ?? []) {
      signal.throwIfAborted()
      const idx = Math.max(1, Math.min(4, state.at))
      const name = `${layer.id}.m${idx}.png`
      await work.write(name, state.png)
      poseFiles.set(idx, name)
    }
    const mouths = clip.presenter.mouths
    const startIdx = Math.max(0, Math.floor((clip.in * mouthRate) / SECOND))
    const totalTicks = clip.end - clip.start
    const stepTicks = Math.round(SECOND / mouthRate)
    const count = Math.max(1, Math.ceil(totalTicks / stepTicks))
    const runs: { pose: number; ticks: number }[] = []
    for (let i = 0; i < count; i++) {
      const ch = mouths[startIdx + i] ?? '0'
      const pose = Number(ch) >= 0 && Number(ch) <= 4 ? Number(ch) : 0
      const span = Math.min(stepTicks, totalTicks - i * stepTicks)
      if (span <= 0) break
      const prev = runs[runs.length - 1]
      if (prev && prev.pose === pose) prev.ticks += span
      else runs.push({ pose, ticks: span })
    }
    const lines = ['ffconcat version 1.0']
    for (const [i, run] of runs.entries()) {
      const file = poseFiles.get(run.pose) ?? layer.id + '.png'
      lines.push('file ' + file, 'option framerate ' + mouthRate, 'duration ' + seconds(run.ticks))
      if (i === runs.length - 1) lines.push('file ' + file, 'option framerate ' + mouthRate)
    }
    await work.write(layer.id + '.ffconcat', lines.join('\n') + '\n')
    return
  }
  if (clip?.kind !== 'text' || !clip.karaoke?.enabled || !clip.karaoke.words.length) return
  const stops = karaokeStops(clip)
  if (stops.length !== (layer.states?.length ?? 0)) throw Error('逐字高亮帧数不匹配')
  const lines = ['ffconcat version 1.0']
  const states = [{ at: 0, png: layer.png }, ...(layer.states ?? [])]
  for (const [index, state] of states.entries()) {
    signal.throwIfAborted()
    if (index && state.at !== stops[index - 1] - clip.in) throw Error('字幕高亮时间无效')
    const until = states[index + 1]?.at ?? clip.end - clip.start
    const name = index ? `${layer.id}.${index}.png` : layer.id + '.png'
    if (index) await work.write(name, state.png)
    lines.push('file ' + name, 'option framerate ' + SECOND, 'duration ' + seconds(until - state.at))
    if (index === states.length - 1) lines.push('file ' + name, 'option framerate ' + SECOND)
  }
  if (!clip.effect) await work.write(layer.id + '.ffconcat', lines.join('\n') + '\n')
}

export function estimateExportBytes(p: Project, options: ExportOptions) {
  return estimateExport(p.canvas, [p.tracks], options).requiredBytes
}

type OutputTarget = { file: string; version: BigIntStats | undefined }

export async function captureOutputTarget(file: string): Promise<OutputTarget> {
  return { file, version: await outputVersion(file) }
}

async function manualOutputVersion(target: string | OutputTarget, p: Project) {
  // An absent file at confirmation time must still be published exclusively.
  const original = typeof target === 'string' ? await outputVersion(target) : target.version
  if (!original) return
  // Junctions and short Windows filenames can make two different paths point to the same original.
  const sources = new Set(p.assets.flatMap((item) => [item.sourcePath, item.proxyPath, item.thumbnail]))
  await Promise.all(Array.from(sources, async (path) => {
    if (!path) return
    const source = await stat(path, { bigint: true }).catch((error) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      return undefined
    })
    if (source && sameFile(source, original)) throw Error('导出路径与素材冲突')
  }))
  return original
}

export async function exportLayer(
  tools: MediaTools,
  p: Project,
  layer: Still,
  at: number,
  format: 'mov' | 'png',
  target: string | OutputTarget,
  signal: AbortSignal,
  report: Progress,
  paths: EffectPaths,
) {
  const track = p.tracks.overlay.find((l) => !l.hidden && l.clips.some((c) => c.id === layer.id))
  const clip = track?.clips.find((c) => c.id === layer.id)
  if (!track || clip?.kind !== 'text') throw Error('请选择可见的文字图层')
  if (format === 'png' && (at < clip.start || at >= clip.end)) throw Error('请将播放头移到文字片段内')
  const only = { ...clip, start: 0, end: clip.end - clip.start }
  const single: Project = {
    ...p,
    tracks: { main: { ...p.tracks.main, clips: [] }, audio: [], overlay: [{ ...track, clips: [only] }] },
  }
  const shortSide = Math.min(p.canvas.width, p.canvas.height)
  const resolution = shortSide >= 2160 ? 2160 : shortSide >= 1080 ? 1080 : 720
  const options: ExportOptions = {
    resolution,
    fps: p.fps,
    bitrate: 16,
    audio: false,
    hardware: false,
  }
  const destination = typeof target === 'string' ? target : target.file
  const original = await manualOutputVersion(target, p)
  signal.throwIfAborted()
  const work = await ExportWork.create(destination)
  const warnings: string[] = []
  try {
    await writeGraphic(work, layer, clip, signal)
    await renderEffects(tools, single, options, work, paths, signal, report)
    const { inputs, graph, count } = exportGraph(single, options, work.dir, true)
    const index = Math.floor((at - clip.start) / frame(p.fps))
    const select =
      format === 'png' ? graph.replace(/\[out\]$/, ",select='eq(n," + index + ")'[out]") : graph
    await work.write('filter.txt', select)
    report(0.8, '保存透明图层')
    const codec =
      format === 'mov'
        ? ['-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le']
        : ['-frames:v', '1', '-c:v', 'png', '-pix_fmt', 'rgba']
    const output = await work.encode('layer.output.' + format, (target) => tools.ffmpeg(
      [
        '-v',
        'error',
        '-filter_complex_threads',
        '4',
        ...inputs,
        '-/filter_complex',
        'filter.txt',
        '-map',
        '[out]',
        '-an',
        ...codec,
        target,
      ],
      { signal, cwd: work.dir },
    ))
    const [stream] = (await tools.probe(output.file, signal)).streams
    if (!stream?.pix_fmt?.includes('a') || (format === 'mov' && Number(stream.nb_frames) !== count))
      throw Error('透明图层校验失败')
    signal.throwIfAborted()
    await work.checkDirectory()
    await work.publishManual(output, destination, original, signal)
    return { output: destination, encoder: format === 'mov' ? 'ProRes 4444' : 'PNG', warnings }
  } finally {
    await work.cleanup(warnings)
  }
}

// Publish the verified file exclusively, including when another process creates the name during encoding.
async function publishQueuedVideo(output: EncodedOutput, destination: string, reserved: ReadonlySet<string>, signal: AbortSignal) {
  const { dir, name, ext } = parse(destination)
  for (let index = 1; ; index++) {
    signal.throwIfAborted()
    const suffix = index === 1 ? '' : ' (' + index + ')'
    const target = join(dir, name + suffix + ext)
    if (reserved.has(resolve(target).toLowerCase())) continue
    try {
      await publishExclusive(output, target, signal)
      return target
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

export async function exportVideo(
  tools: MediaTools,
  p: Project,
  options: ExportOptions,
  layers: Still[],
  target: string | OutputTarget,
  signal: AbortSignal,
  report: Progress,
  paths: EffectPaths,
  renderer?: RenderHost,
  reservedPaths?: ReadonlySet<string>,
  onDelivered?: (output: string) => Promise<void>,
) {
  const destination = typeof target === 'string' ? target : target.file
  const original = reservedPaths ? undefined : await manualOutputVersion(target, p)
  const requiredBytes = estimateExportBytes(p, options)
  const fsInfo = await statfs(dirname(destination)).catch(() => null)
  if (fsInfo) {
    const freeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize)
    if (Number.isFinite(freeBytes) && freeBytes < requiredBytes) {
      const needMb = Math.ceil(requiredBytes / (1024 * 1024))
      const freeMb = Math.floor(freeBytes / (1024 * 1024))
      throw Error(`目标磁盘空间不足：本次导出预计需要约 ${needMb} MB 临时与输出空间，当前仅剩 ${freeMb} MB`)
    }
  }
  const work = await ExportWork.create(destination)
  const warnings: string[] = []
  try {
    const clips = new Map(lanes(p.tracks).flatMap((track) => track.clips).map((clip) => [clip.id, clip]))
    for (const layer of layers) await writeGraphic(work, layer, clips.get(layer.id), signal)
    await renderEffects(tools, p, options, work, paths, signal, report)
    const rendered = await preparePictures(tools, p, options, work, signal, report, renderer, timingFilters)
    for (const path of rendered.values()) await work.checkRendered(path)
    // Collect only LUTs used by visible adjustment layers. FFmpeg runs in work.dir.
    const luts = new Map<string, string>()
    const { inputs, graph, length, count, width, height } = exportGraph(p, options, work.dir, false, rendered, (path) => {
      if (!luts.has(path)) luts.set(path, 'lut-' + luts.size + '.cube')
      return luts.get(path)!
    })
    for (const [path, name] of luts) {
      signal.throwIfAborted()
      if (!renderer?.directory) throw Error('缺少当前工程的 LUT 目录')
      const cube = await readCube(path, renderer.directory, signal)
      await work.encode(name, (file) => writeFile(file, cubeChunks(cube), { signal }))
    }
    await work.write('filter.txt', graph)
    const startProgress = rendered.size ? .5 : .03
    report(startProgress, '检查编码器')
    const codec = options.codec ?? 'h264'
    const software = softwareEncoders[codec]
    const softwareArgs = codec === 'av1' ? ['-preset', '8', '-svtav1-params', 'lp=6'] : ['-preset', 'veryfast', '-threads', '6']
    let encoder = options.hardware ? await tools.hardware(signal, codec, options.bitDepth) : software
    if (options.hardware && encoder === software) warnings.push('硬件编码不可用，已使用软件编码')
    const encode = async () => {
      const encoded = await work.encode('output.mp4', (file) => tools.ffmpeg(
        [
          '-v',
          'error',
          '-filter_complex_threads',
          '4',
          ...inputs,
          '-/filter_complex',
          'filter.txt',
          '-map',
          '[out]',
          ...(options.audio ? ['-map', '[audio]', '-c:a', 'aac', '-b:a', '192k'] : ['-an']),
          '-c:v',
          encoder,
          ...(encoder === software ? softwareArgs : []),
          ...(codec === 'hevc' ? ['-tag:v', 'hvc1'] : []),
          '-b:v',
          options.bitrate + 'M',
          '-pix_fmt',
          encoderPixelFormat(options.bitDepth, encoder !== software),
          '-movflags',
          '+faststart',
          '-t',
          seconds(length),
          '-progress',
          'pipe:1',
          file,
        ],
        {
          cwd: work.dir,
          signal,
          timeout: 12 * 3600000,
          output: progressReader(length / SECOND, (v) => report(startProgress + v * (.91 - startProgress), '编码 ' + encoder)),
        },
      ))
      report(0.92, '检查画面与音频')
      const info = await tools.probe(encoded.file, signal)
      const video = info.streams.find((s) => s.codec_type === 'video')
      const expectedFormat = encoderPixelFormat(options.bitDepth, false)
      if (video?.codec_name !== codec || video.pix_fmt !== expectedFormat)
        throw Error('导出编码或位深错误，预期 ' + codec + ' / ' + expectedFormat)
      return { video, audio: info.streams.find((s) => s.codec_type === 'audio'), encoded }
    }
    let streams
    try {
      streams = await encode()
    } catch (error) {
      if (encoder === software || signal.aborted) throw error
      tools.invalidateHardware(codec, encoder, options.bitDepth)
      warnings.push(encoder + ' 失败，改用软件编码。' + String(error).slice(-300))
      encoder = software
      streams = await encode()
    }
    const { video, audio, encoded } = streams
    if (
      video.width !== width ||
      video.height !== height ||
      Number(video.nb_frames) !== count
    ) {
      throw Error('导出视频的编码、分辨率或帧数错误')
    }
    if (options.audio && audio?.codec_name !== 'aac') throw Error('音轨缺失')
    if (
      audio &&
      Math.abs(Number(video.duration) - Number(audio.duration)) > frame(options.fps) / SECOND + 0.00001
    ) {
      throw Error('音画时长偏差超出一帧')
    }
    const { stderr } = await tools.ffmpeg(
      [
        '-v',
        'info',
        ...inputFile(encoded.file),
        '-vf',
        'blackdetect=d=0.5',
        ...(audio ? ['-af', 'volumedetect'] : []),
        '-f',
        'null',
        '-',
      ],
      { signal, cwd: work.dir },
    )
    if (stderr.includes('black_start:')) warnings.push('检测到超过 0.5 秒的黑场')
    if (audio && stderr.includes('max_volume: 0.0 dB')) warnings.push('音量峰值达到 0 dB')
    signal.throwIfAborted()
    await work.checkDirectory()
    if (reservedPaths) {
      const output = await publishQueuedVideo(encoded, destination, reservedPaths, signal)
      try {
        await onDelivered?.(output)
      } catch (error) {
        warnings.push('成片已保存，队列写入失败 ' + String(error))
      }
      return { output, encoder, warnings }
    }
    await work.publishManual(encoded, destination, original, signal)
    return { output: destination, encoder, warnings }
  } finally {
    await work.cleanup(warnings)
  }
}
