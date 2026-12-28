import {
  duration, isGpuTransition, lanes, outputDimensions, SECOND,
  type CanvasSize, type ExportOptions, type SceneTracks,
} from '@lumia/core-schema'

export function estimateExport(canvas: CanvasSize, scenes: SceneTracks[], options: ExportOptions) {
  const { width, height } = outputDimensions(canvas, options.resolution)
  const fps = options.fps.num / options.fps.den
  const bytesPerSecond = options.bitrate * 125_000 + (options.audio ? 24_000 : 0)
  let outputBytes = 0
  let requiredBytes = 0
  for (const tracks of scenes) {
    const seconds = duration(tracks) / SECOND
    const size = Math.ceil(seconds * bytesPerSecond)
    const visible = lanes(tracks).filter((track) => !track.hidden)
    let shaderSeconds = 0
    let motionSeconds = 0
    for (const [layer, track] of visible.entries()) {
      const upperEffects = visible
        .slice(layer + 1)
        .filter((candidate) => candidate.kind === 'effect')
        .flatMap((candidate) => candidate.clips)
      for (const clip of track.clips) {
        const clipSeconds = Math.max(0, (clip.end - clip.start) / SECOND)
        if (clip.kind === 'text' && clip.effect) {
          motionSeconds += Math.min(clipSeconds, 60)
          continue
        }
        if (clip.kind !== 'video' && clip.kind !== 'image') continue
        const coveredByEffect = upperEffects.some((fx) => fx.start < clip.end && fx.end > clip.start)
        const usesShader = Boolean(
          coveredByEffect ||
          clip.portrait ||
          clip.filter ||
          clip.chromaKey?.enabled ||
          (clip.mask && clip.mask.shape !== 'none') ||
          isGpuTransition(clip.transitionIn?.type) ||
          isGpuTransition(clip.transitionOut?.type),
        )
        if (usesShader) shaderSeconds += clipSeconds
      }
    }
    const baseTemporary = Math.ceil(Math.max(size, bytesPerSecond) * 0.25)
    // Shader clips bake lossless FFV1 MKV per clip duration; HyperFrames titles render ProRes 4444 (max 60s each).
    const shaderTemporary = shaderSeconds > 0
      ? Math.ceil(shaderSeconds * width * height * Math.max(0.45, fps * 0.15))
      : 0
    const motionTemporary = motionSeconds > 0
      ? Math.ceil(motionSeconds * width * height * 0.45)
      : 0
    const temporary = shaderSeconds > 0 || motionSeconds > 0
      ? Math.max(baseTemporary, shaderTemporary + motionTemporary)
      : baseTemporary
    // Completed files stay on disk, but each job removes its own working directory.
    outputBytes += size
    requiredBytes = Math.max(requiredBytes, outputBytes + temporary + 16 * 1024 * 1024)
  }
  return { outputBytes, requiredBytes }
}
