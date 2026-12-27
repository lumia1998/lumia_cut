import {
  duration, lanes, outputDimensions, SECOND,
  type CanvasSize, type ExportOptions, type SceneTracks,
} from '@lumia/core-schema'

export function estimateExport(canvas: CanvasSize, scenes: SceneTracks[], options: ExportOptions) {
  const { width, height } = outputDimensions(canvas, options.resolution)
  const bytesPerSecond = options.bitrate * 125_000 + (options.audio ? 24_000 : 0)
  let outputBytes = 0
  let requiredBytes = 0
  for (const tracks of scenes) {
    const seconds = duration(tracks) / SECOND
    const size = Math.ceil(seconds * bytesPerSecond)
    const hasEffects = lanes(tracks).some((track) => !track.hidden && track.clips.some((clip) =>
      clip.kind === 'effect' || ('filter' in clip && clip.filter) || ('portrait' in clip && clip.portrait)
      || (clip.kind === 'text' && clip.effect),
    ))
    const temporary = hasEffects
      ? Math.ceil(Math.min(Math.max(1, seconds), 60) * width * height * 0.45)
      : Math.ceil(Math.max(size, bytesPerSecond) * 0.25)
    // Completed files stay on disk, but each job removes its own working directory.
    outputBytes += size
    requiredBytes = Math.max(requiredBytes, outputBytes + temporary + 16 * 1024 * 1024)
  }
  return { outputBytes, requiredBytes }
}
