import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  duration,
  frame,
  lanes,
  SECOND,
  type ExportOptions,
  type Project,
  type Still,
} from '@lumia/core-schema'
import { inputFile, progressReader, seconds, type Progress } from './media'
import type { MediaTools } from './tools'
import { renderEffects, type EffectPaths } from './effects'
import { expression } from '@lumia/editor-core'

export function exportGraph(p: Project, options: ExportOptions, folder: string, alpha = false) {
  const height = options.resolution
  const width = (height * 16) / 9
  const rate = options.fps.num + '/' + options.fps.den
  const step = frame(options.fps)
  const count = Math.ceil(duration(p.tracks) / step)
  if (!count) throw Error('当前场景没有片段')
  const length = count * step
  const inputs: string[] = []
  const graph = [
    'color=c=' +
      (alpha ? 'black@0.0' : 'black') +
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
      const span = seconds(clip.end - clip.start)
      if (still) inputs.push('-framerate', rate, '-loop', '1')
      else inputs.push('-ss', seconds(clip.in))
      inputs.push('-t', span, ...inputFile(file))
      if (clip.kind !== 'audio') {
        const label = '[v' + index + ']'
        const next = '[merged' + index + ']'
        const w = Math.max(2, Math.round(width * t.scale))
        const h = Math.max(2, Math.round(height * t.scale))
        const start = Math.ceil(clip.start / step)
        const filters = [
          'fps=' + rate,
          'scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease:reset_sar=1',
          'format=rgba',
        ]
        if (clip.keyframes?.length) {
          const offset = start * step - clip.start
          const clock = 'n*' + step + '+' + offset
          const scale = expression(clip, 'scale', clock)
          const rotation = expression(clip, 'rotation', clock)
          const opacity = expression(clip, 'opacity', 'N*' + step + '+' + offset)
          const diagonal = Math.ceil(Math.hypot(width, height) / 2) * 2
          filters[1] = 'scale=' + width + ':' + height + ':force_original_aspect_ratio=decrease:reset_sar=1'
          if (opacity !== '1')
            filters.push(
              "geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*(" + opacity + ")':interpolation=nearest",
            )
          if (rotation !== '0')
            filters.push(
              "rotate='(" + rotation + ")*PI/180':ow=" + diagonal + ':oh=' + diagonal + ':c=none',
            )
          if (scale !== '1')
            filters.push(
              "scale=w='max(2,round(iw*(" + scale + ")))':h='max(2,round(ih*(" + scale + ")))':eval=frame",
            )
        } else if (t.rotation) {
          const angle = t.rotation + '*PI/180'
          filters.push('rotate=' + angle + ':ow=rotw(' + angle + '):oh=roth(' + angle + '):c=none')
        }
        if (!clip.keyframes?.length && t.opacity !== 1) filters.push('colorchannelmixer=aa=' + t.opacity)
        filters.push('tpad=stop_mode=clone:stop_duration=0.1', 'setpts=PTS-STARTPTS+' + start)
        graph.push('[' + index + ':V:0]' + filters.join(',') + label)
        // Overlay's frame counter differs across FFmpeg versions. Use the presentation timestamp.
        const local = 'round(t*' + SECOND + ')-' + clip.start
        const x = clip.keyframes?.length
          ? "'" + width + '*(0.5+' + expression(clip, 'x', local) + ")'"
          : Math.round(width * (0.5 + t.x))
        const y = clip.keyframes?.length
          ? "'" + height + '*(0.5+' + expression(clip, 'y', local) + ")'"
          : Math.round(height * (0.5 + t.y))
        graph.push(
          picture +
            label +
            'overlay=x=' +
            x +
            '-w/2:y=' +
            y +
            "-h/2:format=auto:eof_action=pass:enable='between(round(t*" +
            SECOND +
            '),' +
            clip.start +
            ',' +
            (clip.end - 1) +
            ")'" +
            next,
        )
        picture = next
      }
      if (hasAudio) {
        const delay = Math.round((clip.start * 48000) / SECOND)
        const label = '[a' + index + ']'
        graph.push(
          '[' +
            index +
            ':a:0]aresample=48000,aformat=channel_layouts=stereo,atrim=duration=' +
            span +
            ',asetpts=PTS-STARTPTS,volume=' +
            t.volume +
            ',adelay=' +
            delay +
            'S:all=1' +
            label,
        )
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
  return { inputs, graph: graph.join(';\n'), length, count }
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
  const options: ExportOptions = {
    resolution: p.canvas.height,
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
    const { inputs, graph, length, count } = exportGraph(p, options, work)
    const file = join(work, 'output.mp4')
    await writeFile(join(work, 'filter.txt'), graph)
    report(0.01, '检查编码器')
    const warnings: string[] = []
    const codec=options.codec??'h264'
    const software=codec==='hevc'?'libx265':'libx264'
    let encoder = options.hardware ? await tools.hardware(signal,codec) : software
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
          ...(codec==='hevc'?['-tag:v','hvc1']:[]),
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
      video.codec_name !== codec || video.width!==options.resolution*16/9 ||
      video.height !== options.resolution ||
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
