import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  duration,
  frame,
  lanes,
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
  type Project,
  type Still,
} from '@lumia/core-schema'
import { inputFile, progressReader, seconds, type Progress } from './media'
import type { MediaTools } from './tools'
import { renderEffects, type EffectPaths } from './effects'
import { expression } from '@lumia/editor-core'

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
  if (Math.abs(remaining - 1) > 0.001) filters.push('atempo=' + remaining.toFixed(4))
  return filters
}

function escapeFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")
}

function colorFilters(filter?: ClipFilter): string[] {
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
  if (filter.vignette > 0.001) {
    list.push('vignette=' + (0.9 * filter.vignette).toFixed(3))
  }
  if (filter.lutPath) {
    list.push(`lut3d=file='${escapeFilterPath(filter.lutPath)}'`)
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

function audioFxFilters(fx?: ClipAudioFx): string[] {
  if (!fx) return []
  const list: string[] = []
  if (fx.channelFill === 'left') list.push('pan=stereo|c0=c0|c1=c0')
  else if (fx.channelFill === 'right') list.push('pan=stereo|c0=c1|c1=c1')
  else if (fx.channelFill === 'mono') list.push('pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1')

  if (fx.denoise) {
    const nr = Math.round(10 + (fx.denoiseStrength ?? 0.6) * 20)
    list.push(`highpass=f=80,afftdn=nr=${nr}:nf=-25`)
  }
  if (fx.voice && fx.voice !== 'none') {
    switch (fx.voice) {
      case 'enhance':
        list.push('highpass=f=85,equalizer=f=3000:t=q:w=1.2:g=4,acompressor=threshold=-18dB:ratio=3:attack=10:release=120')
        break
      case 'deep':
        list.push('asetrate=48000*0.78,aresample=48000,atempo=1.2821')
        break
      case 'chipmunk':
        list.push('asetrate=48000*1.38,aresample=48000,atempo=0.7246')
        break
      case 'robot':
        list.push('asetrate=48000*0.92,aresample=48000,atempo=1.0870,aecho=0.8:0.88:12:0.5')
        break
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
  if (fx.loudnorm) {
    list.push('loudnorm=I=-16:TP=-1.5:LRA=11')
  }
  return list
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

function maskFilter(mask?: ClipMask): string[] {
  if (!mask || mask.shape === 'none') return []
  const r = Math.max(0.05, Math.min(1, mask.radius)).toFixed(3)
  const f = Math.max(0.008, Math.min(0.5, mask.feather)).toFixed(3)
  let expr = '1'
  if (mask.shape === 'circle') {
    expr = `clip((${r}-hypot((X-W/2)/(W/2),(Y-H/2)/(H/2)))/${f},0,1)`
  } else if (mask.shape === 'rect') {
    expr = `clip((${r}-max(abs((X-W/2)/(W/2)),abs((Y-H/2)/(H/2))))/${f},0,1)`
  } else if (mask.shape === 'rounded') {
    expr = `clip((${r}-pow(pow(abs((X-W/2)/(W/2)),4)+pow(abs((Y-H/2)/(H/2)),4),0.25))/${f},0,1)`
  } else if (mask.shape === 'linear') {
    expr = `clip((${r}-Y/H)/${f},0,1)`
  }
  const factor = mask.invert ? `(1-${expr})` : expr
  return [`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*${factor}'`]
}

function transitionFilters(
  tr: ClipTransition | undefined,
  dir: 'in' | 'out',
  clipSeconds: number,
): string[] {
  if (!tr) return []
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
  // crossfade, wipe, slide, zoom all include smooth alpha ramp (slide/wipe also animate x in overlay)
  return ['fade=t=' + dir + ':st=' + st.toFixed(4) + ':d=' + d.toFixed(4) + ':alpha=1']
}

function transitionXExpr(clip: Clip, baseX: string, width: number): string {
  const tr = 'transitionIn' in clip ? clip.transitionIn : undefined
  if (!tr || (tr.type !== 'slide-left' && tr.type !== 'wipe-left' && tr.type !== 'wipe-right')) return baseX
  const d = Math.max(0.02, tr.durationTicks / SECOND)
  const startSec = clip.start / SECOND
  const dir = tr.type === 'wipe-right' ? -1 : 1
  const offset =
    'if(lt(t-' +
    startSec.toFixed(4) +
    ',' +
    d.toFixed(4) +
    '),' +
    dir * width +
    '*(1-(t-' +
    startSec.toFixed(4) +
    ')/' +
    d.toFixed(4) +
    '),0)'
  return '(' + baseX.replace(/^'|'$/g, '') + '+' + offset + ')'
}

export function exportGraph(p: Project, options: ExportOptions, folder: string, alpha = false) {
  const { width, height } = outputDimensions(p.canvas, options.resolution)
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
      (alpha ? ',format=rgba' : '') +
      '[base]',
  ]
  let picture = '[base]'
  let audio = ''
  let index = 0
  let audioCount = 0
  const sources = new Map(p.assets.map((a) => [a.id, a]))
  for (const track of lanes(p.tracks)) {
    if (track.hidden) continue
    for (const clip of track.clips) {
      const source = 'assetId' in clip ? sources.get(clip.assetId) : undefined
      const t = clip.transform
      const hasAudio = !!(options.audio && source?.hasAudio && !track.muted && t.volume > 0)
      if (clip.kind === 'audio' && !hasAudio) continue
      const animated = clip.kind === 'text' && clip.effect
      const file = source?.sourcePath ?? join(folder, clip.id + (animated ? '.mov' : '.png'))
      const still = !animated && clip.kind !== 'video' && clip.kind !== 'audio'
      const speed = 'speed' in clip && clip.speed ? clip.speed : 1
      const reversed = 'reversed' in clip && !!clip.reversed
      const clipSeconds = (clip.end - clip.start) / SECOND
      const span = seconds(clip.end - clip.start)
      const sourceSpan = seconds(clip.out - clip.in)
      if (still) {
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
        const filters: string[] = []
        if (reversed && clip.kind === 'video') filters.push('reverse')
        if (speed !== 1 && clip.kind === 'video') filters.push('setpts=(PTS-STARTPTS)/' + speed.toFixed(4))
        if ('enhance' in clip && clip.enhance) filters.push(...enhanceFilters(clip.enhance, speed, rate))
        filters.push('fps=' + rate)
        if ('flipH' in clip && clip.flipH) filters.push('hflip')
        if ('flipV' in clip && clip.flipV) filters.push('vflip')
        if ('crop' in clip && clip.crop) {
          const { top, right, bottom, left } = clip.crop
          if (top || right || bottom || left) {
            const cw = Math.max(0.05, 1 - left - right).toFixed(4)
            const ch = Math.max(0.05, 1 - top - bottom).toFixed(4)
            filters.push('crop=iw*' + cw + ':ih*' + ch + ':iw*' + left.toFixed(4) + ':ih*' + top.toFixed(4))
          }
        }
        if ('filter' in clip && clip.filter) filters.push(...colorFilters(clip.filter))
        const scaleIdx = filters.length
        filters.push('scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease:reset_sar=1')
        filters.push('format=rgba')
        if ('chromaKey' in clip && clip.chromaKey?.enabled) filters.push(...chromaKeyFilter(clip.chromaKey))
        if ('mask' in clip && clip.mask && clip.mask.shape !== 'none') filters.push(...maskFilter(clip.mask))

        let dynamicOpacityExpr: string | undefined
        const postFilters: string[] = []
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
        if (!clip.keyframes?.length && t.opacity !== 1) postFilters.push('colorchannelmixer=aa=' + t.opacity)
        if ('transitionIn' in clip) postFilters.push(...transitionFilters(clip.transitionIn, 'in', clipSeconds))
        if ('transitionOut' in clip) postFilters.push(...transitionFilters(clip.transitionOut, 'out', clipSeconds))

        if (dynamicOpacityExpr) {
          // Apply 2x2 scalar opacity mask while frame size is constant (BEFORE rotate / dynamic eval=frame scale)
          const pre = '[vp' + index + ']'
          const rgb = '[vrgb' + index + ']'
          const origA = '[voa' + index + ']'
          const extA = '[vea' + index + ']'
          const maskSmall = '[vms' + index + ']'
          const maskScaled = '[vm' + index + ']'
          const extRef = '[ver' + index + ']'
          const mulA = '[vam' + index + ']'
          const post = '[vpost' + index + ']'
          graph.push('[' + index + ':V:0]' + filters.join(',') + pre)
          graph.push(pre + 'split' + rgb + origA)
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
          graph.push(
            post +
              [...postFilters, 'tpad=stop_mode=clone:stop_duration=0.1', 'setpts=PTS-STARTPTS+' + start].join(',') +
              label,
          )
        } else {
          const allFilters = [
            ...filters,
            ...postFilters,
            'tpad=stop_mode=clone:stop_duration=0.1',
            'setpts=PTS-STARTPTS+' + start,
          ]
          graph.push('[' + index + ':V:0]' + allFilters.join(',') + label)
        }

        const local = 'round(t*' + SECOND + ')-' + clip.start
        const rawX = clip.keyframes?.length
          ? width + '*(0.5+' + expression(clip, 'x', local) + ')'
          : String(Math.round(width * (0.5 + t.x)))
        const xExpr = transitionXExpr(clip, rawX, width)
        const x = clip.keyframes?.length || xExpr !== rawX ? "'" + xExpr + "'" : xExpr
        const y = clip.keyframes?.length
          ? "'" + height + '*(0.5+' + expression(clip, 'y', local) + ")'"
          : Math.round(height * (0.5 + t.y))
        const enable = "between(round(t*" + SECOND + '),' + clip.start + ',' + (clip.end - 1) + ')'
        // Optional Gaussian blur canvas fill behind main-track visual clips (ideal for 16:9 -> 9:16 portrait!)
        if (!alpha && bg?.mode === 'blur' && track.id === p.tracks.main.id && (clip.kind === 'video' || clip.kind === 'image')) {
          const blurRadius = Math.max(5, Math.min(60, Math.round(bg.blur ?? 24)))
          const blurSrc = '[vblur_src' + index + ']'
          const fgSplit = '[vfg_src' + index + ']'
          const blurLayer = '[vblur' + index + ']'
          const withBlur = '[withblur' + index + ']'
          const lastFilterLine = graph.pop()!
          const renamed = lastFilterLine.slice(0, -label.length) + '[vsplit_in' + index + ']'
          graph.push(renamed)
          graph.push('[vsplit_in' + index + ']split' + blurSrc + fgSplit)
          graph.push(
            blurSrc +
              `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=${blurRadius}:2` +
              blurLayer,
          )
          graph.push(fgSplit + 'null' + label)
          graph.push(picture + blurLayer + `overlay=0:0:eof_action=pass:enable='${enable}'` + withBlur)
          picture = withBlur
        }
        const mode = 'blendMode' in clip && clip.blendMode && clip.blendMode !== 'normal' ? clip.blendMode : null
        if (mode && !alpha) {
          const ffMode = ffmpegBlendMap[mode]
          const bgCopy = '[bgc' + index + ']'
          const bgBlend = '[bgb' + index + ']'
          const fgPad = '[fgp' + index + ']'
          const blended = '[bld' + index + ']'
          graph.push(picture + 'split' + bgCopy + bgBlend)
          graph.push(
            'color=c=black:s=' +
              width +
              'x' +
              height +
              ':r=' +
              rate +
              ':d=' +
              seconds(length) +
              label +
              'overlay=x=' +
              x +
              '-w/2:y=' +
              y +
              "-h/2:format=auto:eof_action=pass:enable='" +
              enable +
              "'" +
              fgPad,
          )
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
          graph.push(bgCopy + blended + "overlay=0:0:enable='" + enable + "'" + next)
        } else {
          graph.push(
            picture +
              label +
              'overlay=x=' +
              x +
              '-w/2:y=' +
              y +
              "-h/2:format=auto:eof_action=pass:enable='" +
              enable +
              "'" +
              next,
          )
        }
        picture = next
      }
      if (hasAudio) {
        const delay = Math.round((clip.start * 48000) / SECOND)
        const label = '[a' + index + ']'
        const afilters = ['aresample=48000', 'aformat=channel_layouts=stereo']
        if (reversed) afilters.push('areverse')
        if (speed !== 1) afilters.push(...atempoChain(speed))
        if ('audioFx' in clip && clip.audioFx) afilters.push(...audioFxFilters(clip.audioFx))
        afilters.push('atrim=duration=' + span, 'asetpts=PTS-STARTPTS')
        if ('audioFade' in clip && clip.audioFade) {
          if (clip.audioFade.fadeIn > 0) {
            const d = Math.min(clipSeconds * 0.5, clip.audioFade.fadeIn / SECOND)
            afilters.push('afade=t=in:st=0:d=' + d.toFixed(4))
          }
          if (clip.audioFade.fadeOut > 0) {
            const d = Math.min(clipSeconds * 0.5, clip.audioFade.fadeOut / SECOND)
            afilters.push('afade=t=out:st=' + Math.max(0, clipSeconds - d).toFixed(4) + ':d=' + d.toFixed(4))
          }
        }
        afilters.push('volume=' + t.volume, 'adelay=' + delay + 'S:all=1')
        graph.push('[' + index + ':a:0]' + afilters.join(',') + label)
        audio += label
        audioCount++
      }
      index++
    }
  }
  graph.push(picture + 'trim=end_frame=' + count + ',format=' + (alpha ? 'rgba' : 'yuv420p') + '[out]')
  if (options.audio) {
    graph.push('anullsrc=r=48000:cl=stereo:d=' + seconds(length) + '[silent]')
    graph.push(
      '[silent]' + audio + 'amix=inputs=' + (audioCount + 1) + ':duration=first:normalize=0[audio]',
    )
  }
  return { inputs, graph: graph.join(';\n'), length, count, width, height }
}

export async function exportLayer(
  tools: MediaTools,
  p: Project,
  layer: Still,
  at: number,
  format: 'mov' | 'png',
  destination: string,
  signal: AbortSignal,
  report: Progress,
  paths: EffectPaths,
) {
  const track = p.tracks.overlay.find((l) => !l.hidden && l.clips.some((c) => c.id === layer.id))
  const clip = track?.clips.find((c) => c.id === layer.id)
  if (!track || clip?.kind !== 'text' || !clip.effect) throw Error('请选择可见的花字动效')
  if (format === 'png' && (at < clip.start || at >= clip.end)) throw Error('请将播放头移到动效范围内')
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
  const work = await mkdtemp(join(dirname(destination), '.lumia-'))
  try {
    await writeFile(join(work, clip.id + '.png'), layer.png)
    await renderEffects(tools, single, options, work, paths, signal, report)
    const { inputs, graph, count } = exportGraph(single, options, work, true)
    const index = Math.floor((at - clip.start) / frame(p.fps))
    const target = join(work, 'layer.' + format)
    const select =
      format === 'png' ? graph.replace(/\[out\]$/, ",select='eq(n," + index + ")'[out]") : graph
    await writeFile(join(work, 'filter.txt'), select)
    report(0.8, '保存透明图层')
    const codec =
      format === 'mov'
        ? ['-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le']
        : ['-frames:v', '1', '-c:v', 'png', '-pix_fmt', 'rgba']
    await tools.ffmpeg(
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
      { signal, cwd: work },
    )
    const [stream] = (await tools.probe(target, signal)).streams
    if (!stream?.pix_fmt?.includes('a') || (format === 'mov' && Number(stream.nb_frames) !== count))
      throw Error('透明图层校验失败')
    signal.throwIfAborted()
    await rename(target, destination)
    return { output: destination, encoder: format === 'mov' ? 'ProRes 4444' : 'PNG' }
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function exportVideo(
  tools: MediaTools,
  p: Project,
  options: ExportOptions,
  layers: Still[],
  destination: string,
  signal: AbortSignal,
  report: Progress,
  paths: EffectPaths,
) {
  const work = await mkdtemp(join(dirname(destination), '.lumia-'))
  try {
    for (const layer of layers) {
      if (!/^[a-zA-Z0-9_-]+$/.test(layer.id) || layer.png[0] !== 137 || layer.png[1] !== 80)
        throw Error('图层格式无效')
      await writeFile(join(work, layer.id + '.png'), layer.png)
    }
    await renderEffects(tools, p, options, work, paths, signal, report)
    const { inputs, graph, length, count, width, height } = exportGraph(p, options, work)
    const file = join(work, 'output.mp4')
    await writeFile(join(work, 'filter.txt'), graph)
    report(0.01, '检查编码器')
    const warnings: string[] = []
    const codec = options.codec ?? 'h264'
    const software = codec === 'hevc' ? 'libx265' : 'libx264'
    let encoder = options.hardware ? await tools.hardware(signal, codec) : software
    if (options.hardware && encoder === software) warnings.push('硬件编码不可用，已使用软件编码')
    const encode = () =>
      tools.ffmpeg(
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
          ...(encoder === software ? ['-preset', 'veryfast', '-threads', '6'] : []),
          ...(codec === 'hevc' ? ['-tag:v', 'hvc1'] : []),
          '-b:v',
          options.bitrate + 'M',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          '-t',
          seconds(length),
          '-progress',
          'pipe:1',
          file,
        ],
        {
          cwd: work,
          signal,
          timeout: 12 * 3600000,
          output: progressReader(length / SECOND, (v) => report(0.03 + v * 0.88, '编码 ' + encoder)),
        },
      )
    try {
      await encode()
    } catch (error) {
      if (encoder === software || signal.aborted) throw error
      warnings.push(encoder + ' 失败，改用软件编码。' + String(error).slice(-300))
      encoder = software
      await encode()
    }
    report(0.92, '检查画面与音频')
    const info = await tools.probe(file, signal)
    const video = info.streams.find((s) => s.codec_type === 'video')
    const audio = info.streams.find((s) => s.codec_type === 'audio')
    if (
      !video ||
      video.codec_name !== codec ||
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
        ...inputFile(file),
        '-vf',
        'blackdetect=d=0.5',
        ...(audio ? ['-af', 'volumedetect'] : []),
        '-f',
        'null',
        '-',
      ],
      { signal, cwd: work },
    )
    if (stderr.includes('black_start:')) warnings.push('检测到超过 0.5 秒的黑场')
    if (audio && stderr.includes('max_volume: 0.0 dB')) warnings.push('音量峰值达到 0 dB')
    signal.throwIfAborted()
    await rename(file, destination)
    return { output: destination, encoder, warnings }
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 3 })
  }
}
