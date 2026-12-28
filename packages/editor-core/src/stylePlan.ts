import {
  SECOND,
  allClips,
  averageSpeed,
  bubbleTemplate,
  defaultStyleTuning,
  filterCatalog,
  frame,
  fxTemplate,
  initialTransform,
  isSubtitle,
  lanes,
  snapFrame,
  styleTriggerLabels,
  videoEffects,
  type Clip,
  type PatchProposal,
  type Project,
  type SkillManifest,
  type StyleDecision,
  type StyleRule,
  type StyleTrigger,
  type StyleTuning,
  type TextClip,
  type TimelineOperation,
  type Transcript,
} from '@lumia/core-schema'
import { apply, bubbleStyle, makeTrack, patch, replace, uid } from './index'
import { captions, splitClipAtSourceTicks } from './assistant'
import { builtinStyleArchetypes, describeAction } from './distill'
import { setKey, sourceTick, timelineTick, transformAt } from './motion'
import { cameraMotion, cameraMoves, insertEffect } from './visual'

type Picture = Extract<Clip, { kind: 'video' | 'image' }>
type Markers = Record<StyleTrigger, number[]> & {
  pauseWindows: { start: number; end: number }[]
  keywordTexts: Map<number, string>
}

function markers(project: Project, clip: Picture, transcript?: Transcript): Markers {
  const result: Markers = {
    opening: [clip.start],
    shot: [],
    emphasis: [],
    sentence: [],
    interval: [],
    topic_shift: [],
    punchline_pause: [],
    jargon_dense: [],
    keyword_number: [],
    action_end: [],
    beat_peak: [],
    pauseWindows: [],
    keywordTexts: new Map(),
  }
  const segs = (transcript?.segments ?? []).filter((part) => part.end > clip.in && part.start < clip.out)
  for (let i = 0; i < segs.length; i++) {
    const part = segs[i]
    const prev = segs[i - 1]
    const atStart = timelineTick(clip, clip.kind === 'video' && clip.reversed ? part.end : part.start)
    const atEnd = timelineTick(clip, clip.kind === 'video' && clip.reversed ? part.start : part.end)
    result.sentence.push(atStart)
    result.action_end.push(atEnd)

    const gapFromPrev = prev ? (part.start - prev.end) / SECOND : 0
    if (gapFromPrev >= 0.45) {
      result.pauseWindows.push({
        start: timelineTick(clip, prev.end),
        end: atStart,
      })
    }

    const txt = part.text
    if (/[!！?？]|关键|重点|注意|但是|结果|其实|核心|千万|一定/.test(txt)) {
      result.emphasis.push(atStart)
    }
    if (/第一|第二|第三|接下来|另一方面|总结|但是|不过|突然|转折|其实|然后我们/.test(txt) || gapFromPrev >= 0.8) {
      result.topic_shift.push(atStart)
    }
    if (/反转|没想到|笑死|竟然|结果却|万万没想到|哈哈|居然/.test(txt)) {
      result.punchline_pause.push(atStart)
    }
    if (txt.length >= 20 || /[A-Za-z]{3,}|原理|机制|架构|参数|算法|概念|模型|协议/.test(txt)) {
      result.jargon_dense.push(atStart)
    }
    if (/\d+|%|倍|万|亿|关键|核心|第一|重点|必看|绝了|震撼|离谱/.test(txt)) {
      result.keyword_number.push(atStart)
      result.keywordTexts.set(atStart, txt.slice(0, 48))
    }
  }

  const asset = project.assets.find((media) => media.id === clip.assetId)
  const peaks = asset?.waveform
  if (asset && peaks?.length) {
    const mean = peaks.reduce((sum, value) => sum + value, 0) / peaks.length
    const threshold = mean * 1.35
    for (let index = 1; index < peaks.length - 1; index++) {
      if (peaks[index] < threshold || peaks[index] <= peaks[index - 1] || peaks[index] < peaks[index + 1]) continue
      const tick = (index / peaks.length) * asset.durationTicks
      if (tick > clip.in && tick < clip.out) {
        const tl = timelineTick(clip, tick)
        result.emphasis.push(tl)
        result.beat_peak.push(tl)
      }
    }
  }

  for (const book of project.bookmarks) {
    if (book.at >= clip.start && book.at < clip.end) {
      result.shot.push(book.at)
      if (/节拍|卡点|beat/i.test(book.note)) result.beat_peak.push(book.at)
    }
  }
  return result
}

function isInsideNaturalPause(tick: number, pauseWindows: { start: number; end: number }[]): boolean {
  return pauseWindows.some((w) => tick > w.start + 0.08 * SECOND && tick < w.end - 0.08 * SECOND)
}

function splitForStyle(
  project: Project,
  clip: Picture,
  interval: number,
  points: Markers,
  tuning: StyleTuning,
  holdRule?: StyleRule,
  timingRule?: StyleRule,
): Picture[] {
  if (clip.kind !== 'video') return [clip]
  const cuts: number[] = []
  const minPiece = Math.max(0.45, holdRule?.action.type === 'hold' ? holdRule.action.durationMs / 1000 * 0.65 : 0.45) * SECOND

  if (timingRule && timingRule.trigger !== 'opening') {
    const positions = points[timingRule.trigger] ?? []
    const relative = timingRule.relativeAt
    const moments = positions.length
      ? positions
      : !interval && relative !== undefined
        ? [clip.start + (clip.end - clip.start) * relative]
        : []
    let previous = -Infinity
    for (const tick of moments.slice().sort((left, right) => left - right)) {
      const boundary = snapFrame(tick, project.fps)
      if (tuning.preserveNaturalPauses && isInsideNaturalPause(boundary, points.pauseWindows)) continue
      if (boundary - previous < Math.max(minPiece, Math.max(timingRule.cooldownMs / 1000, 60 / timingRule.maxPerMinute) * SECOND)) continue
      if (boundary - clip.start < minPiece || clip.end - boundary < minPiece) continue
      cuts.push(sourceTick(clip, boundary))
      previous = boundary
      if (cuts.length >= 120) break
    }
  }

  const timing = [...points.action_end, ...points.shot, ...points.sentence, ...points.emphasis]
  const gap = Math.max(minPiece, interval * SECOND)
  for (let at = clip.start + gap; interval && at < clip.end - gap * 0.45 && cuts.length < 120; at += gap) {
    let closest = at
    let distance = gap * 0.35
    for (const tick of timing) {
      if (Math.abs(tick - at) < distance) {
        closest = tick
        distance = Math.abs(tick - at)
      }
    }
    if (tuning.preserveNaturalPauses && isInsideNaturalPause(closest, points.pauseWindows)) continue
    const source = sourceTick(clip, snapFrame(closest, project.fps))
    if (
      Math.min(source - clip.in, clip.out - source) > 0.35 * SECOND &&
      !cuts.some((cut) => Math.abs(source - cut) < SECOND * 0.35)
    ) {
      cuts.push(source)
    }
  }
  if (!cuts.some((cut) => Math.min(cut - clip.in, clip.out - cut) > SECOND * 0.35)) return [clip]
  return splitClipAtSourceTicks(project, clip, cuts).flatMap((op) =>
    (op.type === 'insert' || op.type === 'replace') && op.clip.kind === 'video' ? [op.clip] : [],
  )
}

function punchIn(
  clip: Picture,
  at: number,
  scaleFrom: number,
  scaleTo: number,
  durationMs: number,
  easing: 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' = 'ease-out',
): Picture {
  const range = Math.min((clip.end - at - 1) / 2, (durationMs * SECOND) / 1000)
  if (range < SECOND / 30 || (clip.keyframes?.length ?? 0) > 124) return clip
  const peak = Math.round(at + range)
  const end = Math.round(at + 2 * range)
  const pose = transformAt(clip, peak)
  const beginPose = transformAt(clip, at)
  const begin = setKey(clip, at, { ...beginPose, scale: Math.min(4, beginPose.scale * scaleFrom) }, easing)
  const zoomed = setKey(begin, peak, { ...pose, scale: Math.min(4, pose.scale * scaleTo) }, easing)
  return setKey(zoomed, end, transformAt(clip, end), 'ease-out') as Picture
}

function resolveTuning(skill: SkillManifest, strength: number, override?: Partial<StyleTuning>): StyleTuning {
  const base: StyleTuning = {
    ...defaultStyleTuning,
    ...(skill.tuning ?? {}),
    ...(override ?? {}),
  }
  if (!override && strength !== 1) {
    base.intensity = Math.max(20, Math.min(100, Math.round(base.intensity * strength)))
    base.zoomAmplitude = Math.max(1.03, Math.min(1.4, Number((1 + (base.zoomAmplitude - 1) * strength).toFixed(2))))
  }
  return base
}

export function planStyle(
  project: Project,
  skill: SkillManifest,
  selected: string[] = [],
  strength = 1,
  hints: number[] = [],
  tuningOverride?: Partial<StyleTuning>,
): PatchProposal {
  const tuning = resolveTuning(skill, strength, tuningOverride)
  const intensityFactor = Math.max(0.25, tuning.intensity / 75) * (tuningOverride ? 1 : strength)
  const pacingMult = tuning.pacing === 'tight' ? 0.68 : tuning.pacing === 'relaxed' ? 1.45 : 1

  const rules = (skill.profile?.rules ?? []).filter((rule) => rule.enabled)
  if (!rules.length) throw Error('请先分析参考片段，或在总纲中写明转场、镜头节奏等技巧')
  const main = project.tracks.main
  if (main.locked || main.hidden) throw Error('请先显示并解锁主轨')
  const pictures = main.clips.filter((clip): clip is Picture => clip.kind === 'video' || clip.kind === 'image')
  const subset = pictures.filter((clip) => selected.includes(clip.id))
  const targets = subset.length ? subset : pictures
  if (!targets.length) throw Error('请先在主轨添加图片或视频')

  const ops: TimelineOperation[] = []
  const used = new Set<string>()
  const decisions: StyleDecision[] = []
  const lastTimes = new Map<StyleRule, number>()
  const minute = new Map<StyleRule, number[]>()
  const cutting = rules.find((rule) => rule.action.type === 'cut')
  const holdRule = rules.find((rule) => rule.action.type === 'hold')
  const rawInterval =
    cutting?.action.type === 'cut'
      ? Math.max((cutting.action.intervalSeconds * pacingMult) / Math.max(0.5, intensityFactor), 60 / cutting.maxPerMinute, cutting.cooldownMs / 1000)
      : 0
  const interval = holdRule?.action.type === 'hold' && tuning.pacing === 'relaxed'
    ? Math.max(rawInterval, holdRule.action.durationMs / 1000)
    : rawInterval

  const transition = tuning.transitionFreq > 0 ? rules.find((rule) => rule.action.type === 'transition') : undefined
  const captionRule = rules.find((rule) => rule.action.type === 'caption')
  const caption = captionRule?.action.type === 'caption' ? captionRule.action : undefined
  const tracks = new Map<string, string[]>()
  const secondaryVisuals = project.assets.filter(
    (a) => (a.kind === 'video' || a.kind === 'image') && !targets.some((t) => t.assetId === a.id),
  )
  let brollLaneId: string | undefined
  let effectProject = project
  let shots = 0
  let soundCount = 0
  let zoomCount = 0
  let effectCount = 0
  let transitionCount = 0
  const step = frame(project.fps)

  const recordDecision = (rule: StyleRule, at: number, summary: string, reason: string, clipId?: string) => {
    if (decisions.length >= 480) return
    decisions.push({
      id: uid(),
      at: Math.max(0, Math.round(at)),
      ruleId: rule.id ?? rule.action.type,
      ruleName: rule.name ?? describeAction(rule.action),
      actionType: rule.action.type,
      summary: summary.slice(0, 240),
      reason: reason.slice(0, 300),
      evidenceIds: rule.evidenceIds.slice(0, 32),
      ...(clipId ? { clipId } : {}),
    })
  }

  for (const original of targets) {
    const transcript = project.transcripts.find((entry) => entry.assetId === original.assetId)
    const points = markers(project, original, transcript)
    const localHints = hints.filter((tick) => tick >= original.start && tick < original.end)
    if (localHints.length) {
      points.emphasis = [...localHints, ...points.emphasis]
      points.shot = [...localHints, ...points.shot]
    }
    const parts = splitForStyle(project, original, interval, points, tuning, holdRule, transition)
    if (parts.length > 1 && cutting) {
      recordDecision(
        cutting,
        parts[1].start,
        `按 ${interval.toFixed(1)}s 节奏切分为 ${parts.length} 个镜头`,
        cutting.triggerContext ?? styleTriggerLabels[cutting.trigger],
        parts[0].id,
      )
    }

    let previousHadTransition = false
    for (const piece of parts) {
      let next = piece
      let zoomedThisPiece = false
      let appliedTransitionThisPiece = false
      const pieceSec = (piece.end - piece.start) / SECOND

      for (const rule of rules) {
        const { action, trigger } = rule
        if (action.type === 'caption' || action.type === 'cut') continue
        if (action.type === 'color' && tuning.preserveOriginalColor) continue
        if ((action.type === 'zoom' || action.type === 'cameraMove') && !tuning.cameraZoom) continue
        if (action.type === 'transition' && tuning.transitionFreq <= 0) continue
        if (action.type === 'sound' && tuning.sfxDensity <= 0) continue
        if (trigger === 'opening' && shots > 0) continue

        // Exclusion conditions enforcement
        const excludes = new Set(rule.exclude ?? [])
        if (excludes.has('short_shot') && pieceSec < 1.1) continue
        if (excludes.has('already_zoomed') && zoomedThisPiece) continue
        if (excludes.has('consecutive_transition') && previousHadTransition && action.type === 'transition') continue
        if (excludes.has('opening_hook') && shots === 0) continue

        const anchors =
          trigger === 'shot' || trigger === 'interval' || trigger === 'opening'
            ? []
            : (points[trigger] ?? [])
        const inside = anchors
          .filter((at) => at >= piece.start && at < piece.end)
          .sort((left, right) => left - right)
        if (anchors.length && !inside.length) continue
        if (action.type === 'transition' && rule.relativeAt && parts.length > 1 && piece.start === original.start && trigger !== 'opening') continue

        const anchor =
          action.type === 'transition'
            ? piece.start
            : piece.start + (piece.end - piece.start) * (rule.relativeAt ?? 0.15)
        const timingOffsetTicks = Math.round(((rule.timing?.offsetMs ?? 0) * SECOND) / 1000)
        const baseAt = inside[0] ?? anchor
        const at = Math.min(piece.end - step, Math.max(piece.start, snapFrame(baseAt + (action.type === 'sound' ? 0 : timingOffsetTicks), project.fps)))

        // Frequency scaling via user tuning controls
        const densityScale =
          action.type === 'transition'
            ? Math.max(0.15, tuning.transitionFreq / 60)
            : action.type === 'sound'
              ? Math.max(0.15, tuning.sfxDensity / 55)
              : intensityFactor
        const effectiveMaxPerMin = Math.max(1, Math.round(rule.maxPerMinute * densityScale))
        const effectiveCooldownTicks = ((rule.cooldownMs * SECOND) / 1000) / Math.max(0.35, densityScale)

        const recent = (minute.get(rule) ?? []).filter((time) => time > at - 60 * SECOND)
        if (recent.length >= effectiveMaxPerMin || at - (lastTimes.get(rule) ?? -Infinity) < effectiveCooldownTicks) continue

        if (action.type === 'transition') {
          const length = Math.min(Math.floor((piece.end - piece.start) * 0.48), Math.round((action.durationMs * SECOND) / 1000))
          if (length < step) continue
          next = { ...next, transitionIn: { type: action.preset, durationTicks: length } }
          appliedTransitionThisPiece = true
          transitionCount++
          recordDecision(rule, piece.start, `添加 ${describeAction(action)}`, rule.triggerContext ?? styleTriggerLabels[trigger], next.id)
        } else if (action.type === 'color') {
          const baseColor = filterCatalog[action.preset]
          next = {
            ...next,
            filter: {
              preset: action.preset,
              brightness: action.brightness ?? baseColor.brightness,
              contrast: action.contrast ?? baseColor.contrast,
              saturation: action.saturation ?? baseColor.saturation,
              temperature: action.temperature ?? baseColor.temperature,
              vignette: action.vignette ?? baseColor.vignette,
              ...(action.tint !== undefined ? { tint: action.tint } : {}),
            },
          }
          if (shots === 0) {
            recordDecision(rule, piece.start, `统一调色 ${baseColor.label}`, rule.triggerContext ?? '全片统一色彩风格', next.id)
          }
        } else if (action.type === 'cameraMove') {
          const dur = next.end - next.start
          if (dur >= step * 2) {
            try {
              const movedOp = cameraMotion(project, next, action.move, Math.min(2, Math.max(0.2, action.strength * Math.min(1.25, intensityFactor))))
              if (movedOp.type === 'replace' && (movedOp.clip.kind === 'video' || movedOp.clip.kind === 'image')) {
                next = movedOp.clip
                zoomedThisPiece = true
                zoomCount++
                recordDecision(rule, at, `应用运镜 ${cameraMoves[action.move]}`, rule.triggerContext ?? styleTriggerLabels[trigger], next.id)
              }
            } catch {
              // skip too-short source spans
            }
          }
        } else if (action.type === 'videoEffect') {
          const fxDur = Math.min(piece.end - at, snapFrame((action.durationMs * SECOND) / 1000, project.fps))
          if (fxDur >= step * 4) {
            const edits = insertEffect(effectProject, action.effect, at, fxDur)
            const inserted = edits.at(-1)
            if (inserted?.type === 'insert' && inserted.clip.kind === 'effect') {
              inserted.clip.fx.intensity = Number(Math.min(1, Math.max(0.05, action.intensity * Math.min(1.2, intensityFactor))).toFixed(2))
              inserted.clip.fx.speed = action.speed
              inserted.clip.fx.fade = Math.min(18000, Math.floor(fxDur / 3))
              effectProject = apply(effectProject, patch(effectProject, '预排特效', edits))
              ops.push(...edits)
              effectCount++
              recordDecision(
                rule,
                at,
                `叠加画面特效 ${videoEffects[action.effect].label}`,
                rule.triggerContext ?? styleTriggerLabels[trigger],
                inserted.clip.id,
              )
            }
          }
        } else if (action.type === 'speedRamp' && next.kind === 'video' && !next.speedCurve && (!next.speed || next.speed === 1)) {
          const span = next.out - next.in
          if (span >= step * 8) {
            const rawAvg = averageSpeed({ speeds: action.speeds, from: 0, to: 1 })
            const normalized = action.speeds.map((s) => Math.max(0.25, Math.min(6, Number((s / rawAvg).toFixed(3)))))
            const curve = { speeds: normalized, from: 0, to: 1 }
            const expectedSpan = Math.round(span / averageSpeed(curve))
            if (Math.abs((next.end - next.start) - expectedSpan) <= step) {
              next = { ...next, speedCurve: curve }
              recordDecision(rule, at, `应用曲线变速 [${normalized.join('x→')}x]`, rule.triggerContext ?? styleTriggerLabels[trigger], next.id)
            }
          }
        } else if (action.type === 'zoom') {
          const targetScale = tuningOverride
            ? tuning.zoomAmplitude
            : 1 + (Math.max(action.scale, tuning.zoomAmplitude) - 1) * Math.min(1.35, intensityFactor)
          const clampedScale = Math.max(1.03, Math.min(1.6, Number(targetScale.toFixed(3))))
          next = punchIn(next, at, action.scaleFrom ?? 1, clampedScale, action.durationMs, action.easing ?? 'ease-out')
          zoomedThisPiece = true
          zoomCount++
          recordDecision(
            rule,
            at,
            `镜头推近至 ${Math.round(clampedScale * 100)}%`,
            `${styleTriggerLabels[trigger]}触发（偏移 ${rule.timing?.offsetMs ?? -60}ms）`,
            next.id,
          )
        } else if (action.type === 'sound') {
          const soundAt = Math.max(0, Math.round(baseAt + (action.offsetMs * SECOND) / 1000))
          ops.push({
            type: 'builtinSound',
            at: soundAt,
            soundId: action.asset,
            gainDb: action.gainDb,
          })
          soundCount++
          recordDecision(
            rule,
            soundAt,
            `插入音效 ${action.asset}`,
            `${styleTriggerLabels[trigger]}，相对画面偏移 ${action.offsetMs}ms`,
          )
        } else if (action.type === 'pause' && next.kind === 'video') {
          // Subtle dramatic mute dip on clip volumeKeys before twist / after punchline
          const durTicks = Math.min(Math.floor((next.end - at) * 0.6), Math.round((action.durationMs * SECOND) / 1000))
          if (durTicks > step * 3) {
            const localStart = Math.max(0, at - next.start)
            const localEnd = Math.min(next.end - next.start - step, localStart + durTicks)
            const existingKeys = next.volumeKeys ?? []
            const dipKeys = [
              ...existingKeys.filter((k) => k.at < localStart - step || k.at > localEnd + step),
              { at: Math.max(0, localStart - step), value: 1 },
              { at: localStart, value: action.muteAudio ? 0.08 : 0.35 },
              { at: localEnd, value: action.muteAudio ? 0.08 : 0.35 },
              { at: Math.min(next.end - next.start, localEnd + step * 2), value: 1 },
            ].sort((a, b) => a.at - b.at)
            const dedup = dipKeys.filter((k, i, arr) => i === 0 || k.at > arr[i - 1].at)
            next = { ...next, volumeKeys: dedup }
            recordDecision(
              rule,
              at,
              `${action.mode === 'after_punchline' ? '笑点后' : '反转前'}制造 ${Math.round(action.durationMs)}ms 静音留白`,
              rule.triggerContext ?? styleTriggerLabels[trigger],
              next.id,
            )
          }
        } else if (action.type === 'broll') {
          const durTicks = Math.min(piece.end - at, snapFrame((action.durationMs * SECOND) / 1000, project.fps))
          if (durTicks >= step * 10) {
            if (!brollLaneId) {
              const lane = makeTrack(secondaryVisuals.length ? 'video' : 'text')
              brollLaneId = lane.id
              ops.push({ type: 'addTrack', track: lane })
            }
            const brollAsset = secondaryVisuals[shots % Math.max(1, secondaryVisuals.length)]
            if (brollAsset) {
              const srcSpan = brollAsset.kind === 'video' ? Math.min(durTicks, brollAsset.durationTicks) : durTicks
              const clipId = uid()
              ops.push({
                type: 'insert',
                clip: {
                  id: clipId,
                  kind: brollAsset.kind === 'video' ? 'video' : 'image',
                  assetId: brollAsset.id,
                  trackId: brollLaneId,
                  start: at,
                  end: at + srcSpan,
                  in: 0,
                  out: srcSpan,
                  transform: { ...initialTransform, scale: 0.42, x: 0.25, y: -0.18, volume: 0 },
                  transitionIn: { type: 'crossfade', durationTicks: Math.round(0.2 * SECOND) },
                },
              })
              recordDecision(rule, at, `插入补充画面「${brollAsset.name}」`, action.reason ?? '口播信息密集处补充画面', clipId)
            } else {
              const label = points.keywordTexts.get(baseAt) ?? '要点示意'
              const clipId = uid()
              ops.push({
                type: 'insert',
                clip: {
                  id: clipId,
                  kind: 'text',
                  version: 1,
                  trackId: brollLaneId,
                  start: at,
                  end: at + durTicks,
                  in: 0,
                  out: durTicks,
                  transform: { ...initialTransform, y: -0.26 },
                  text: `📌 ${label.slice(0, 18)}`,
                  fontFamily: skill.defaults.fontFamily ?? 'OPPO Sans',
                  fontSize: 44,
                  bold: true,
                  color: 'amber',
                  hexColor: '#FFE600',
                  backgroundColor: '#111827cc',
                  align: 'center',
                  effect: { version: 1, template: 'pop', seed: 1 },
                },
              })
              recordDecision(rule, at, `插入要点图示提示卡`, action.reason ?? '解释专业概念或口播密集段落', clipId)
            }
          }
        } else if (action.type === 'hold') {
          ops.push({
            type: 'bookmark',
            bookmark: { id: uid(), at, note: `镜头停留消化 (${Math.round(action.durationMs / 1000)}s)`, color: 'green' },
          })
          recordDecision(rule, at, `保留 ${Math.round(action.durationMs / 1000)}s 消化镜头停留`, action.reason ?? '留给观众消化核心信息', next.id)
        }

        lastTimes.set(rule, at)
        minute.set(rule, [...recent, at])
        rule.evidenceIds.forEach((key) => used.add(key))
      }

      previousHadTransition = appliedTransitionThisPiece
      if (piece.id !== original.id) ops.push({ type: 'insert', clip: next })
      else if (next !== original) ops.push(replace(next))
      shots++
    }
    if (transcript && caption) tracks.set(original.assetId, [...(tracks.get(original.assetId) ?? []), original.id])
  }

  if (caption) {
    const emphasisBoost = tuning.subtitleEmphasis ? Math.round((tuning.subtitleIntensity / 100) * 14) : 0
    const useHighlight = tuning.subtitleEmphasis && caption.highlight
    const learnedBubble =
      caption.bubble && bubbleTemplate.safeParse(caption.bubble).success
        ? bubbleStyle({ template: bubbleTemplate.parse(caption.bubble) })
        : undefined
    const learnedFx =
      caption.fxTemplate && fxTemplate.safeParse(caption.fxTemplate).success
        ? fxTemplate.parse(caption.fxTemplate)
        : undefined
    const styleTextClip = (clip: TextClip): TextClip => {
      const isKeyword = /\d+|%|关键|核心|重点|第一|必看|[!！?？]/.test(clip.text)
      const keywordColor = caption.keywordColor ?? '#FFE600'
      const styled: TextClip = {
        ...clip,
        ...(learnedBubble ?? {}),
        fontFamily: skill.defaults.fontFamily ?? 'OPPO Sans',
        fontSize: Math.min(240, caption.size + (isKeyword ? emphasisBoost : 0)),
        ...(caption.hexColor ? { hexColor: caption.hexColor } : {}),
        ...(caption.strokeColor ? { strokeColor: caption.strokeColor } : {}),
        ...(caption.strokeWidth !== undefined ? { strokeWidth: caption.strokeWidth } : {}),
        ...(caption.backgroundColor ? { backgroundColor: caption.backgroundColor } : {}),
        ...(caption.y !== undefined ? { transform: { ...clip.transform, y: caption.y } } : {}),
        ...(learnedFx && !clip.effect ? { effect: { version: 1, template: learnedFx, seed: 1 } } : {}),
        ...(clip.karaoke ? { karaoke: { ...clip.karaoke, enabled: useHighlight, highlightColor: keywordColor } } : {}),
      }
      if (isKeyword && tuning.subtitleEmphasis && !learnedBubble) {
        styled.hexColor = keywordColor
        styled.strokeColor = caption.strokeColor ?? '#000000'
        styled.strokeWidth = caption.strokeWidth ?? 4
      }
      return styled
    }
    const captionsOnTimeline = allClips(project.tracks).filter((clip) => clip.kind === 'text' && clip.caption)
    for (const existing of captionsOnTimeline) {
      if (existing.kind !== 'text' || !existing.caption || !tracks.has(existing.caption.assetId)) continue
      if (!targets.some((clip) => clip.assetId === existing.caption?.assetId && clip.start < existing.end && clip.end > existing.start)) continue
      ops.push(replace(styleTextClip(existing)))
    }
    for (const [assetId, ids] of tracks) {
      if (captionsOnTimeline.some((clip) => clip.kind === 'text' && clip.caption?.assetId === assetId)) continue
      const record = project.transcripts.find((entry) => entry.assetId === assetId)!
      if (!record.segments.some((seg) => targets.some((clip) => ids.includes(clip.id) && seg.start < clip.out && seg.end > clip.in))) continue
      for (const op of captions(project, record, ids, { karaoke: useHighlight })) {
        if (op.type === 'insert' && op.clip.kind === 'text') {
          op.clip = styleTextClip(op.clip)
        }
        ops.push(op)
      }
    }
    if (captionRule && tracks.size) {
      recordDecision(
        captionRule,
        targets[0].start,
        `统一 ${skill.defaults.fontFamily ?? 'OPPO Sans'} ${caption.size}px 字幕${learnedBubble ? ' + 气泡模板' : ''}${useHighlight ? ' + 关键词高亮' : ''}`,
        captionRule.triggerContext ?? '依据口播逐字稿与参考字幕指纹自动排版',
      )
    }
  }

  if (!ops.length) throw Error('选区没有满足规则的位置。字幕规则需要先转写口播，或请调高风格强度')
  for (const rule of rules) {
    if ((rule.action.type === 'cut' && shots > targets.length) || (rule.action.type === 'caption' && tracks.size))
      rule.evidenceIds.forEach((key) => used.add(key))
  }
  const summary = `${skill.name.slice(0, 80)} / ${shots}镜 · ${zoomCount}运镜 · ${effectCount ? effectCount + '特效 · ' : ''}${transitionCount}转场 · ${soundCount}音效`
  const result: PatchProposal = {
    ...patch(project, summary, ops),
    atomic: true,
    actor: 'agent',
    projectId: project.id,
    citations: [...used],
    decisions,
  }
  const edits = ops.filter((op) => op.type !== 'builtinSound')
  if (edits.length) apply(project, { ...result, operations: edits })
  return result
}

export interface StyleCompareVariant {
  code: 'A' | 'B' | 'C'
  id: string
  name: string
  tagline: string
  bullets: string[]
  manifest: SkillManifest
  proposal: PatchProposal
  previewProject: Project
  stats: {
    shots: number
    zooms: number
    transitions: number
    sounds: number
    captions: number
    decisions: number
    colorPreset: string
  }
}

/**
 * Generates 3 contrasting style comparison previews (Scheme A / B / C) on the user's timeline
 * so everyday users can visually preview and compare before applying a full edit.
 */
export function planStyleCompare(
  project: Project,
  customPrimary?: SkillManifest | null,
): StyleCompareVariant[] {
  const candidates: { code: 'A' | 'B' | 'C'; id: string; name: string; tagline: string; bullets: string[]; manifest: SkillManifest }[] =
    customPrimary && (customPrimary.profile?.rules.some((r) => r.enabled) ?? false)
      ? [
          {
            code: 'A',
            id: customPrimary.id,
            name: customPrimary.name + '（已学风格）',
            tagline: customPrimary.summary.slice(0, 48) || '基于参考视频蒸馏的专属风格',
            bullets: (customPrimary.profile?.rules ?? [])
              .filter((r) => r.enabled)
              .slice(0, 3)
              .map((r) => `${r.name ?? describeAction(r.action)}（${styleTriggerLabels[r.trigger]}）`),
            manifest: customPrimary,
          },
          { ...builtinStyleArchetypes[1], code: 'B' },
          { ...builtinStyleArchetypes[2], code: 'C' },
        ]
      : builtinStyleArchetypes.map((a) => ({ ...a }))

  const variants: StyleCompareVariant[] = []
  for (const item of candidates) {
    const prop = planStyle(project, item.manifest, [], 1, [], item.manifest.tuning)
    const visualOps = prop.operations.filter((op) => op.type !== 'builtinSound')
    const previewProject = visualOps.length ? apply(project, { ...prop, operations: visualOps }) : project
    const mainClips = previewProject.tracks.main.clips
    const zooms = (prop.decisions ?? []).filter((d) => d.actionType === 'zoom').length
    const transitions = (prop.decisions ?? []).filter((d) => d.actionType === 'transition').length
    const sounds = prop.operations.filter((op) => op.type === 'builtinSound').length
    const captionClips = allClips(previewProject.tracks).filter((c) => c.kind === 'text').length
    const colorRule = item.manifest.profile?.rules.find((r) => r.enabled && r.action.type === 'color')
    const colorPreset =
      colorRule?.action.type === 'color' ? filterCatalog[colorRule.action.preset].label : '原色'
    variants.push({
      ...item,
      proposal: prop,
      previewProject,
      stats: {
        shots: mainClips.length,
        zooms,
        transitions,
        sounds,
        captions: captionClips,
        decisions: prop.decisions?.length ?? 0,
        colorPreset,
      },
    })
  }
  return variants
}

export interface StyleFidelityReport {
  skillId: string
  skillName: string
  overallScore: number | null
  scoredDimensions: number
  metrics: {
    actualMeanShotSeconds: number
    targetMeanShotSeconds?: number
    actualCutsPerMinute: number
    targetCutsPerMinute?: number
    motionAndFxClips: number
    transitionClips: number
    sfxClips: number
    gradedClips: number
    styledCaptions: number
  }
  dimensions: {
    pacing?: number
    motionAndFx?: number
    transitionAndSfx?: number
    color?: number
    caption?: number
  }
  gaps: string[]
}

/**
 * Quantitatively evaluates how closely the current timeline reproduces a distilled Style Skill.
 * Only scores dimensions explicitly present in the skill's enabled rules.
 */
export function evaluateStyleFidelity(project: Project, skill: SkillManifest): StyleFidelityReport {
  const rules = (skill.profile?.rules ?? []).filter((r) => r.enabled)
  const main = project.tracks.main
  const mainPictures = main.hidden ? [] : main.clips.filter((c): c is Picture => c.kind === 'video' || c.kind === 'image')
  const totalSec = mainPictures.reduce((sum, clip) => sum + clip.end - clip.start, 0) / SECOND
  const minutes = Math.max(1 / 60, totalSec / 60)
  const actualMeanShot = mainPictures.length ? totalSec / mainPictures.length : 0
  const actualCpm = mainPictures.length > 1 ? Math.round(((mainPictures.length - 1) / minutes) * 10) / 10 : 0

  const tracks = lanes(project.tracks)
  const all = tracks.filter((t) => !t.hidden).flatMap((t) => t.clips)
  const motionAndFxClips =
    mainPictures.filter((c) => (c.keyframes?.length ?? 0) >= 2 || (c.kind === 'video' && !!c.speedCurve)).length +
    all.filter((c) => c.kind === 'effect').length
  const transitionClips = mainPictures.filter((c) => c.transitionIn || c.transitionOut).length
  const solo = tracks.some((track) => track.solo)
  const builtins = new Set(project.assets.filter((asset) => asset.origin?.provider === 'LumiaCut').map((asset) => asset.id))
  const sfxClips = project.tracks.audio
    .filter((track) => !track.hidden && !track.muted && track.gain !== 0 && (!solo || track.solo))
    .flatMap((track) => track.clips)
    .filter((clip) => clip.kind === 'audio' && (clip.sfx ?? builtins.has(clip.assetId)) &&
      clip.transform.volume > 0 && (!clip.volumeKeys?.length || clip.volumeKeys.some((key) => key.value > 0))).length
  const gradedClips = mainPictures.filter((c) => !!c.filter).length
  const captionClips = all.filter((c): c is TextClip => c.kind === 'text' && (isSubtitle(c) || !!c.caption))

  const dimensions: StyleFidelityReport['dimensions'] = {}
  const gaps: string[] = []
  const scores: number[] = []

  const cutRule = rules.find((r) => r.action.type === 'cut')
  const targetMeanShot =
    cutRule?.action.type === 'cut' ? cutRule.action.intervalSeconds : skill.profile?.meanShot || undefined
  if (targetMeanShot && targetMeanShot > 0 && mainPictures.length) {
    const ratio = Math.min(actualMeanShot, targetMeanShot) / Math.max(actualMeanShot, targetMeanShot)
    const score = Math.round(ratio * 100)
    dimensions.pacing = score
    scores.push(score)
    if (score < 70) {
      gaps.push(
        actualMeanShot > targetMeanShot
          ? `镜头节奏偏慢：当前平均镜长 ${actualMeanShot.toFixed(1)}s，参考风格为 ${targetMeanShot.toFixed(1)}s，建议增加切点`
          : `镜头切分偏密：当前平均镜长 ${actualMeanShot.toFixed(1)}s，参考风格为 ${targetMeanShot.toFixed(1)}s`,
      )
    }
  }

  const wantsMotionOrFx = rules.some((r) => ['zoom', 'cameraMove', 'videoEffect', 'speedRamp'].includes(r.action.type))
  if (wantsMotionOrFx && mainPictures.length) {
    const expected = Math.max(1, Math.round(minutes * 3))
    const score = Math.min(100, Math.round((motionAndFxClips / expected) * 100))
    dimensions.motionAndFx = score
    scores.push(score)
    if (score < 65) gaps.push(`运镜/画面特效偏少（当前 ${motionAndFxClips} 处），可按风格补充推近、运镜或 GPU 画面特效`)
  }

  const wantsTransition = rules.some((r) => r.action.type === 'transition')
  const wantsSfx = rules.some((r) => r.action.type === 'sound')
  if ((wantsTransition || wantsSfx) && mainPictures.length) {
    const parts: number[] = []
    if (wantsTransition) {
      const expectedTr = Math.max(1, Math.floor(mainPictures.length * 0.45))
      const trScore = Math.min(100, Math.round((transitionClips / expectedTr) * 100))
      parts.push(trScore)
      if (trScore < 60) gaps.push(`转场覆盖不足（当前 ${transitionClips} 处），建议在段落切点补充风格转场`)
    }
    if (wantsSfx) {
      const expectedSfx = Math.max(1, Math.round(minutes * 3))
      const sfxScore = Math.min(100, Math.round((sfxClips / expectedSfx) * 100))
      parts.push(sfxScore)
      if (sfxScore < 60) gaps.push(`音效点缀不足（当前 ${sfxClips} 条音轨片段），建议在切点/重音处补配音效`)
    }
    const score = Math.round(parts.reduce((a, b) => a + b, 0) / parts.length)
    dimensions.transitionAndSfx = score
    scores.push(score)
  }

  const colorRule = rules.find((r) => r.action.type === 'color')
  if (colorRule?.action.type === 'color' && mainPictures.length) {
    const coverage = gradedClips / mainPictures.length
    const matching = mainPictures.filter((c) => {
      if (!c.filter) return false
      if (colorRule.action.type !== 'color') return false
      if (c.filter.preset === colorRule.action.preset) return true
      if (colorRule.action.temperature !== undefined) {
        return Math.abs(c.filter.temperature - colorRule.action.temperature) < 0.15
      }
      return false
    }).length
    const score = Math.round((coverage * 0.5 + (matching / mainPictures.length) * 0.5) * 100)
    dimensions.color = score
    scores.push(score)
    if (score < 70) gaps.push(`画面色彩未与参考调色统一（仅 ${gradedClips}/${mainPictures.length} 段应用调色）`)
  }

  const captionRule = rules.find((r) => r.action.type === 'caption')
  if (captionRule?.action.type === 'caption') {
    if (!captionClips.length) {
      dimensions.caption = 0
      scores.push(0)
      gaps.push('参考风格包含字幕排版规则，但当前时间线暂无字幕片段')
    } else {
      const targetCap = captionRule.action
      let matches = 0
      for (const cap of captionClips) {
        let hit = 0
        let checks = 1
        if (Math.abs(cap.fontSize - targetCap.size) <= 18) hit++
        if (targetCap.bubble) {
          checks++
          if (cap.bubble?.template === targetCap.bubble) hit++
        }
        if (targetCap.hexColor) {
          checks++
          if (cap.hexColor?.toLowerCase() === targetCap.hexColor.toLowerCase()) hit++
        }
        if (targetCap.highlight) {
          checks++
          if (cap.karaoke?.enabled || cap.keywords?.terms.length || cap.hexColor) hit++
        }
        matches += hit / checks
      }
      const score = Math.round((matches / captionClips.length) * 100)
      dimensions.caption = score
      scores.push(score)
      if (score < 70) gaps.push('字幕字号、配色或气泡样式与参考风格存在偏差，可批量统一样式')
    }
  }

  const overallScore = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null
  if (overallScore === null) {
    gaps.push(mainPictures.length ? '风格中暂无可评分的目标，请启用风格规则或设置镜头节奏' : '暂无可评分的内容，请检查主轨画面和风格规则')
  }
  return {
    skillId: skill.id,
    skillName: skill.name,
    overallScore,
    scoredDimensions: scores.length,
    metrics: {
      actualMeanShotSeconds: Number(actualMeanShot.toFixed(2)),
      ...(targetMeanShot ? { targetMeanShotSeconds: Number(targetMeanShot.toFixed(2)) } : {}),
      actualCutsPerMinute: actualCpm,
      ...(skill.profile?.cutsPerMinute ? { targetCutsPerMinute: skill.profile.cutsPerMinute } : {}),
      motionAndFxClips,
      transitionClips,
      sfxClips,
      gradedClips,
      styledCaptions: captionClips.length,
    },
    dimensions,
    gaps,
  }
}
