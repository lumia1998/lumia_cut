import {
  SECOND,
  bubbleTemplate,
  defaultStyleTuning,
  filterCatalog,
  filterPreset,
  fxTemplate,
  styleTriggerLabels,
  transitionCatalog,
  transitionType,
  videoEffects,
  videoEffectType,
  type Evidence,
  type LearningQuality,
  type RuleConflict,
  type SkillManifest,
  type StyleAction,
  type StyleProfile,
  type StyleRule,
  type StyleTrigger,
  type StyleTuning,
  type TechniqueAnnotation,
} from '@lumia/core-schema'
import { cameraMoves, type CameraMove } from './visual'

const transitions = {
  'fade-white': /闪白|白场|白闪|fade-white/i,
  'fade-black': /黑场|黑幕|淡黑|fade-black/i,
  glitch: /故障|glitch/i,
  'wipe-left': /左擦|wipe-left/i,
  'wipe-right': /右擦|wipe-right/i,
  'slide-left': /推拉|滑入|滑动|slide-left/i,
  zoom: /缩放(冲击|转场)|^zoom$|zoom transition/i,
  crossfade: /叠化|交叉淡化|crossfade/i,
  iris: /圆形开幕|iris/i,
  diagonal: /斜切擦除|diagonal/i,
  whip: /甩镜横移|甩镜|whip/i,
  'spin-zoom': /旋转拉近|spin-zoom/i,
  pixelate: /像素溶解|pixelate/i,
  'flash-blur': /虚焦闪光|flash-blur/i,
  blinds: /百叶窗|blinds/i,
  wave: /波纹转场|wave/i,
}
const effectPatterns: Record<keyof typeof videoEffects, RegExp> = {
  bloom: /柔光|辉映|bloom/i,
  prism: /棱镜|色差|rgb分离|prism/i,
  leak: /漏光|暖光漏光|light\s*leak/i,
  sparkle: /星芒|微尘|闪星|sparkle/i,
  snow: /雪花|下雪|snow/i,
  rain: /斜雨|下雨|rain/i,
  film: /老电影|胶片划痕|film/i,
  scan: /模拟电视|扫描线|crt|scan/i,
  mosaic: /马赛克|像素化|mosaic/i,
  mirror: /万花筒|镜像万花筒|mirror/i,
  ripple: /水波折射|水波|ripple/i,
  swirl: /旋涡|漩涡|swirl/i,
  shake: /手持抖动|画面抖动|震动|shake/i,
  impact: /节奏冲击|重拍冲击|impact/i,
  radial: /径向拉焦|径向模糊|radial/i,
  split: /四格分屏|分屏|split/i,
}
const cameraMovePatterns: Record<CameraMove, RegExp> = {
  push: /缓慢推进|镜头推进|push/i,
  pull: /缓慢拉远|镜头拉远|pull/i,
  left: /向左横移|左移运镜/i,
  right: /向右横移|右移运镜/i,
  up: /向上摇镜|上摇/i,
  down: /向下摇镜|下摇/i,
  punch: /冲击回弹|回弹运镜|punch/i,
  tilt: /倾斜回正|旋转回正|tilt/i,
}
const hexPattern = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/
const filters = {
  bw: /黑白|\bbw\b/i,
  cyber: /霓虹|赛博|cyber/i,
  cinematic: /电影|青橙|cinematic/i,
  warm: /暖[色调阳]|warm/i,
  cool: /冷[色调]|cool/i,
  vivid: /鲜艳|通透|vivid/i,
  vintage: /复古|胶片|vintage/i,
}
const sounds = {
  'boom-impact': /重击|撞击|爆炸|boom/i,
  'glitch-zap': /电流|电音|glitch-zap/i,
  'ding-chime': /叮|提示音|铃声|ding/i,
  'camera-shutter': /快门|shutter/i,
  'pop-bubble': /气泡|啵|pop/i,
  'click-type': /打字|键盘|click/i,
  'whoosh-deep': /低沉|whoosh-deep/i,
  'swipe-card': /翻页|swipe/i,
  'riser-build': /上升音|riser/i,
  'whoosh-fast': /呼啸|嗖|whoosh|音效/i,
}

function matching<Key extends string>(patterns: Record<Key, RegExp>, text: string) {
  return (Object.keys(patterns) as Key[]).find((key) => patterns[key].test(text))
}
function bounded(value: unknown, fallback: number, min: number, max: number) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback
}

function inferTrigger(action: StyleAction, text: string): { trigger: StyleTrigger; context: string } {
  if (/开场|片头|黄金3秒|前3秒/.test(text)) return { trigger: 'opening', context: '视频开场前3秒建立节奏' }
  if (/时间跳跃|段落变化|情绪爆发|章节|转折/.test(text)) {
    return { trigger: 'topic_shift', context: '段落切换、时间跳跃或情绪爆发处' }
  }
  if (/反转前|笑点后|冷场|留白|静音停顿/.test(text)) {
    return { trigger: 'punchline_pause', context: '反转之前或笑点之后制造留白' }
  }
  if (/专业概念|信息过密|术语|补充画面|b-?roll|空镜/i.test(text)) {
    return { trigger: 'jargon_dense', context: '解释专业概念或口播信息过密时插入' }
  }
  if (/关键词|数字|数据|情绪词|重点词/.test(text)) {
    return { trigger: 'keyword_number', context: '出现关键词、数字或情绪词时强调' }
  }
  if (/动作结束|句子结束|句尾|说话结束|硬切/.test(text)) {
    return { trigger: 'action_end', context: '句子结束或动作收尾瞬间硬切' }
  }
  if (/卡点|节拍|重拍|鼓点|踩点/.test(text)) {
    return { trigger: 'beat_peak', context: '音乐重拍或声音能量峰值处' }
  }
  if (/重音|表情|观点|强调/.test(text)) {
    return { trigger: 'emphasis', context: '重音、表情变化或核心观点出现时' }
  }
  switch (action.type) {
    case 'zoom':
      return { trigger: 'emphasis', context: '核心观点、重音或表情强调瞬间' }
    case 'cameraMove':
      return { trigger: 'shot', context: `镜头应用「${cameraMoves[action.move]}」运镜轨迹` }
    case 'videoEffect':
      return { trigger: 'emphasis', context: `高光或氛围段叠加「${videoEffects[action.effect].label}」画面特效` }
    case 'speedRamp':
      return { trigger: 'beat_peak', context: '节拍或情绪转折处施加曲线变速节奏' }
    case 'transition':
      return {
        trigger: action.preset === 'fade-white' || action.preset === 'glitch' ? 'topic_shift' : 'shot',
        context: action.preset === 'fade-white' ? '段落变化或情绪爆发转场' : '镜头切换处自然衔接',
      }
    case 'pause':
      return {
        trigger: 'punchline_pause',
        context: action.mode === 'after_punchline' ? '笑点之后停顿留给观众反应' : '反转之前短暂停顿拉满预期',
      }
    case 'broll':
      return { trigger: 'jargon_dense', context: '专业概念解释或口播密集段落补充画面' }
    case 'caption':
      return { trigger: 'keyword_number', context: '关键词、数字或情绪词放大高亮' }
    case 'sound':
      return { trigger: 'emphasis', context: `相对视觉事件偏移 ${action.offsetMs}ms 触发音效` }
    case 'hold':
      return { trigger: 'sentence', context: '信息量大的结论句停留留给观众消化' }
    case 'cut':
      return {
        trigger: action.snapToBoundary ? 'action_end' : 'interval',
        context: action.snapToBoundary ? '优先对齐句子或动作结束处硬切' : '按稳定镜长节奏切镜',
      }
    case 'color':
      return { trigger: 'shot', context: '全片统一色彩风格基调' }
  }
}

function defaultRuleMeta(action: StyleAction, trigger: StyleTrigger): {
  id: string
  name: string
  exclude: string[]
  timing: { offsetMs: number; durationMs: number }
} {
  switch (action.type) {
    case 'zoom':
      return {
        id: `${trigger}-zoom`,
        name: trigger === 'opening' ? '开场推近' : '重音推近',
        exclude: ['short_shot', 'already_zoomed'],
        timing: { offsetMs: -60, durationMs: Math.round(action.durationMs) },
      }
    case 'cameraMove':
      return {
        id: `${trigger}-cam-${action.move}`,
        name: `运镜 ${cameraMoves[action.move]}`,
        exclude: ['short_shot', 'already_zoomed'],
        timing: { offsetMs: 0, durationMs: 1200 },
      }
    case 'videoEffect':
      return {
        id: `${trigger}-vfx-${action.effect}`,
        name: `画面特效 ${videoEffects[action.effect].label}`,
        exclude: ['short_shot'],
        timing: { offsetMs: 0, durationMs: Math.round(action.durationMs) },
      }
    case 'speedRamp':
      return {
        id: `${trigger}-speed-ramp`,
        name: '曲线变速卡点',
        exclude: ['short_shot'],
        timing: { offsetMs: 0, durationMs: 1500 },
      }
    case 'transition':
      return {
        id: `${trigger}-tr-${action.preset}`,
        name: `${styleTriggerLabels[trigger].split('/')[0]}${transitionCatalog[action.preset].label}`,
        exclude: ['short_shot', 'consecutive_transition'],
        timing: { offsetMs: 0, durationMs: Math.round(action.durationMs) },
      }
    case 'pause':
      return {
        id: `pause-${action.mode}`,
        name: action.mode === 'after_punchline' ? '笑点后静音留白' : '反转前静音停顿',
        exclude: ['mid_word', 'opening_hook'],
        timing: { offsetMs: 0, durationMs: Math.round(action.durationMs) },
      }
    case 'broll':
      return {
        id: 'jargon-broll',
        name: '概念补充画面',
        exclude: ['short_shot', 'already_has_overlay'],
        timing: { offsetMs: 0, durationMs: Math.round(action.durationMs) },
      }
    case 'caption':
      return {
        id: action.highlight ? 'keyword-caption-highlight' : 'caption-style',
        name: action.highlight ? '关键词放大高亮字幕' : '统一风格字幕',
        exclude: ['no_transcript'],
        timing: { offsetMs: 0, durationMs: 300 },
      }
    case 'sound':
      return {
        id: `${trigger}-sfx-${action.asset}`,
        name: `音效 ${action.asset}`,
        exclude: ['silent_pause_zone'],
        timing: { offsetMs: Math.round(action.offsetMs), durationMs: 320 },
      }
    case 'hold':
      return {
        id: 'digest-hold',
        name: '消化镜头停留',
        exclude: ['fast_montage'],
        timing: { offsetMs: 0, durationMs: Math.round(action.durationMs) },
      }
    case 'cut':
      return {
        id: action.snapToBoundary ? 'boundary-hard-cut' : 'rhythm-cut',
        name: action.snapToBoundary ? '句尾/动作尾硬切' : '节奏切镜',
        exclude: ['preserve_natural_pause', 'digest_hold'],
        timing: { offsetMs: 0, durationMs: Math.round(Math.min(10000, action.intervalSeconds * 1000)) },
      }
    case 'color':
      return {
        id: `color-${action.preset}`,
        name: `调色 ${filterCatalog[action.preset].label}`,
        exclude: ['preserve_original_color'],
        timing: { offsetMs: 0, durationMs: 240 },
      }
  }
}

function interpret(text: string, annotation?: TechniqueAnnotation): { action: StyleAction; trigger: StyleTrigger; context: string; offsetMs?: number }[] {
  const results: { action: StyleAction; trigger: StyleTrigger; context: string; offsetMs?: number }[] = []
  const params = annotation?.params ?? {}
  const duration = annotation?.endTicks ? ((annotation.endTicks - annotation.atTicks) * 1000) / SECOND : undefined
  const push = (action: StyleAction, explicitOffset?: number) => {
    const inferred = inferTrigger(action, text)
    results.push({ action, trigger: inferred.trigger, context: inferred.context, offsetMs: explicitOffset })
  }

  const structuredTransition =
    typeof params.preset === 'string' && annotation?.category === 'transition' && transitionType.safeParse(params.preset).success
      ? (params.preset as keyof typeof transitions)
      : undefined
  const transition = structuredTransition ?? matching(transitions, text)
  if (transition) {
    push({
      type: 'transition',
      preset: transition,
      durationMs: bounded(
        params.durationMs ?? duration,
        (transitionCatalog[transition].defaultDuration / SECOND) * 1000,
        50,
        3000,
      ),
      context: /段落|时间|章节/.test(text) ? '段落/时间跳跃' : /爆发|高潮|情绪/.test(text) ? '情绪爆发' : undefined,
    })
  }

  const structuredEffectRaw = typeof params.effectType === 'string' ? params.effectType : typeof params.effect === 'string' ? params.effect : undefined
  const structuredEffect = structuredEffectRaw && videoEffectType.safeParse(structuredEffectRaw).success
    ? videoEffectType.parse(structuredEffectRaw)
    : undefined
  const matchedEffect = structuredEffect ?? matching(effectPatterns, text)
  if (matchedEffect && annotation?.category !== 'transition') {
    push({
      type: 'videoEffect',
      effect: matchedEffect,
      intensity: bounded(params.intensity, 0.55, 0.05, 1),
      speed: bounded(params.speed, 1, 0.1, 4),
      durationMs: bounded(params.durationMs ?? duration, 1600, 200, 10000),
    })
  }

  const structuredColorPreset =
    typeof params.preset === 'string' && annotation?.category === 'color' && filterPreset.safeParse(params.preset).success
      ? filterPreset.parse(params.preset)
      : undefined
  const hasContinuousColor =
    annotation?.category === 'color' &&
    ['brightness', 'contrast', 'saturation', 'temperature', 'tint', 'vignette'].some((k) => params[k] !== undefined)
  const filter = structuredColorPreset ?? matching(filters, text) ?? (hasContinuousColor ? 'none' : undefined)
  if (filter) {
    push({
      type: 'color',
      preset: filter,
      ...(params.brightness !== undefined ? { brightness: bounded(params.brightness, 0, -0.5, 0.5) } : {}),
      ...(params.contrast !== undefined ? { contrast: bounded(params.contrast, 1, 0.2, 2.5) } : {}),
      ...(params.saturation !== undefined ? { saturation: bounded(params.saturation, 1, 0, 2.5) } : {}),
      ...(params.temperature !== undefined ? { temperature: bounded(params.temperature, 0, -0.5, 0.5) } : {}),
      ...(params.tint !== undefined ? { tint: bounded(params.tint, 0, -0.5, 0.5) } : {}),
      ...(params.vignette !== undefined ? { vignette: bounded(params.vignette, 0, 0, 1) } : {}),
    })
  }

  const offsetMatch = text.match(/(提前|延后)\s*(\d{1,4})\s*(?:ms|毫秒)/i)
  const parsedOffset = offsetMatch
    ? (offsetMatch[1] === '提前' ? -1 : 1) * Number(offsetMatch[2])
    : undefined
  const sound = matching(sounds, text)
  if (sound || annotation?.category === 'sfx') {
    const offsetMs = bounded(params.offsetMs ?? parsedOffset, -60, -1500, 1500)
    push(
      {
        type: 'sound',
        asset: sound ?? 'whoosh-fast',
        offsetMs,
        gainDb: bounded(params.gainDb, -14, -48, 0),
      },
      offsetMs,
    )
  }

  const structuredMoveRaw = typeof params.cameraMove === 'string' ? params.cameraMove : typeof params.move === 'string' ? params.move : undefined
  const structuredMove = structuredMoveRaw && structuredMoveRaw in cameraMoves ? (structuredMoveRaw as CameraMove) : undefined
  const matchedMove = structuredMove ?? (annotation?.category === 'motion' || !/推进/.test(text) ? matching(cameraMovePatterns, text) : undefined)
  if (matchedMove) {
    push({
      type: 'cameraMove',
      move: matchedMove,
      strength: bounded(params.strength, 0.85, 0.1, 2),
    })
  } else if (annotation?.category === 'motion' || /推近|放大|推进|缩放卡点|zoom-in/i.test(text)) {
    const percent = text.match(/(\d{3})\s*%/)
    push({
      type: 'zoom',
      scaleFrom: bounded(params.scaleFrom, 1, 0.8, 2),
      scale: bounded(params.scale, percent ? bounded(Number(percent[1]) / 100, 1.16, 1, 2) : 1.16, 1, 2),
      durationMs: bounded(params.durationMs ?? duration, 240, 80, 3000),
      easing: 'ease-out',
    }, bounded(params.offsetMs, -60, -1500, 1500))
  }

  const rawSpeeds = typeof params.speeds === 'string'
    ? params.speeds.split(/[,，\s]+/).map(Number).filter((n) => Number.isFinite(n) && n >= 0.25 && n <= 6)
    : []
  if (rawSpeeds.length >= 2 || /变速曲线|先快后慢|先慢后快|速度曲线|speed.?ramp/i.test(text)) {
    const speeds = rawSpeeds.length >= 2
      ? rawSpeeds.slice(0, 8)
      : /先慢后快/.test(text)
        ? [0.65, 1.0, 2.2, 1.0]
        : [1.0, 2.2, 0.7, 1.0]
    push({ type: 'speedRamp', speeds })
  }

  if (annotation?.category === 'text' || /字幕|花字|逐字|开场白|关键词/.test(text)) {
    const hexColor = typeof params.hexColor === 'string' && hexPattern.test(params.hexColor) ? params.hexColor : undefined
    const keywordColor = typeof params.keywordColor === 'string' && hexPattern.test(params.keywordColor) ? params.keywordColor : undefined
    const strokeColor = typeof params.strokeColor === 'string' && hexPattern.test(params.strokeColor) ? params.strokeColor : undefined
    const backgroundColor = typeof params.backgroundColor === 'string' && hexPattern.test(params.backgroundColor) ? params.backgroundColor : undefined
    const bubble = typeof params.bubble === 'string' && bubbleTemplate.safeParse(params.bubble).success ? params.bubble : undefined
    const fx = typeof params.fxTemplate === 'string' && fxTemplate.safeParse(params.fxTemplate).success ? params.fxTemplate : undefined
    push({
      type: 'caption',
      size: Math.round(bounded(params.size, /大字幕|放大/.test(text) ? 72 : 60, 12, 240)),
      highlight: typeof params.highlight === 'boolean' ? params.highlight : /逐字|高亮|卡拉|关键词|放大|情绪词|数字/.test(text),
      emphasisScale: /放大|关键词|数字|情绪词/.test(text) ? 1.22 : 1.1,
      ...(hexColor ? { hexColor } : {}),
      ...(keywordColor ? { keywordColor } : {}),
      ...(strokeColor ? { strokeColor } : {}),
      ...(params.strokeWidth !== undefined ? { strokeWidth: bounded(params.strokeWidth, 4, 0, 24) } : {}),
      ...(backgroundColor ? { backgroundColor } : {}),
      ...(params.y !== undefined ? { y: bounded(params.y, 0.34, -0.5, 0.5) } : {}),
      ...(bubble ? { bubble } : {}),
      ...(fx ? { fxTemplate: fx } : {}),
    })
  }

  if (/静音|留白|反转前|笑点后|突然安静/.test(text)) {
    push({
      type: 'pause',
      mode: /笑点后|搞笑后/.test(text) ? 'after_punchline' : 'before_twist',
      durationMs: bounded(params.durationMs ?? duration, 420, 120, 2500),
      muteAudio: true,
    })
  }

  if (/补充画面|b-?roll|空镜|示意画面|插画|专业概念|信息过密/i.test(text)) {
    push({
      type: 'broll',
      durationMs: bounded(params.durationMs ?? duration, 2400, 600, 8000),
      reason: /专业概念/.test(text) ? '解释专业概念' : '口播信息过密时插入补充画面',
    })
  }

  if (/镜头停留|停留消化|留给观众|慢节奏停留|长镜停留/.test(text)) {
    push({
      type: 'hold',
      durationMs: bounded(params.durationMs ?? duration, 3200, 800, 10000),
      reason: '关键结论留给观众消化',
    })
  }

  const pace = text.match(/(?:每|间隔|平均)\s*([\d.]+)\s*[s秒]/i)
  if (pace || /快切|快速切换|快节奏|长镜头|硬切|动作结束|句子结束/.test(text) || params.intervalSeconds) {
    push({
      type: 'cut',
      intervalSeconds: bounded(params.intervalSeconds ?? pace?.[1], /长镜头/.test(text) ? 7 : 2.2, 0.4, 120),
      snapToBoundary: /句子结束|动作结束|句尾|硬切/.test(text),
    })
  }
  return results
}

function familyKey(action: StyleAction, trigger: StyleTrigger) {
  const variant =
    'preset' in action
      ? action.preset
      : 'effect' in action
        ? action.effect
        : 'move' in action
          ? action.move
          : 'asset' in action
            ? action.asset
            : 'mode' in action
              ? action.mode
              : ''
  return [action.type, trigger, variant].join('/')
}

function collectEvidenceKeys(item: Evidence): Set<string> {
  const keys = new Set<string>()
  for (const ann of item.annotations) {
    for (const entry of interpret(ann.technique + ' ' + ann.note, ann)) {
      keys.add(familyKey(entry.action, entry.trigger))
    }
  }
  for (const entry of interpret(item.notes.userNote)) {
    keys.add(familyKey(entry.action, entry.trigger))
  }
  if (item.cuts.length) keys.add('cut/interval/')
  return keys
}

/**
 * Deterministic leave-one-video-out (LOOV) holdout validation across distinct reference videos.
 * Computes real empirical stability & per-rule cross-video validation agreement (never LLM-invented).
 */
function evaluateHoldout(items: Evidence[]): {
  holdoutValidated: boolean
  stabilityScore: number
  perKeyRecall: Map<string, number>
} {
  const byVideo = new Map<string, Set<string>>()
  for (const item of items) {
    const group = item.sourceGroup ?? item.id
    const bucket = byVideo.get(group) ?? new Set<string>()
    for (const key of collectEvidenceKeys(item)) bucket.add(key)
    byVideo.set(group, bucket)
  }
  const videos = [...byVideo.entries()]
  if (videos.length < 2) {
    return { holdoutValidated: false, stabilityScore: videos.length === 1 ? 0.35 : 0, perKeyRecall: new Map() }
  }
  const keyHits = new Map<string, { hit: number; total: number }>()
  let foldPrecisionSum = 0
  let validFolds = 0

  for (let i = 0; i < videos.length; i++) {
    const [, holdoutKeys] = videos[i]
    const trainCounts = new Map<string, number>()
    for (let j = 0; j < videos.length; j++) {
      if (i === j) continue
      for (const k of videos[j][1]) trainCounts.set(k, (trainCounts.get(k) ?? 0) + 1)
    }
    const minSupport = videos.length >= 3 ? 2 : 1
    const recurringTrain = [...trainCounts.entries()]
      .filter(([, count]) => count >= minSupport)
      .map(([k]) => k)
    if (!recurringTrain.length) continue
    let matched = 0
    for (const k of recurringTrain) {
      const stat = keyHits.get(k) ?? { hit: 0, total: 0 }
      stat.total++
      if (holdoutKeys.has(k)) {
        stat.hit++
        matched++
      }
      keyHits.set(k, stat)
    }
    foldPrecisionSum += matched / recurringTrain.length
    validFolds++
  }

  const perKeyRecall = new Map<string, number>()
  for (const [k, stat] of keyHits) {
    perKeyRecall.set(k, stat.total ? stat.hit / stat.total : 0)
  }
  const stabilityScore = validFolds ? Number((foldPrecisionSum / validFolds).toFixed(3)) : 0.25
  return { holdoutValidated: validFolds > 0, stabilityScore, perKeyRecall }
}

function detectConflicts(rules: StyleRule[], allVotes: { rule: StyleRule; sources: Set<string> }[]): RuleConflict[] {
  const conflicts: RuleConflict[] = []
  const fastCut = rules.find((r) => r.enabled && r.action.type === 'cut' && r.action.intervalSeconds <= 2.4)
  const longHold = rules.find(
    (r) =>
      r.enabled &&
      ((r.action.type === 'hold' && r.action.durationMs >= 3500) ||
        (r.action.type === 'cut' && r.action.intervalSeconds >= 5.5)),
  )
  if (fastCut && longHold && fastCut !== longHold) {
    conflicts.push({
      ruleA: fastCut.name ?? describeAction(fastCut.action),
      ruleB: longHold.name ?? describeAction(longHold.action),
      reason: '高频快切与长镜头停留节奏冲突，建议在调参区明确主节奏或在规则中禁用其一',
    })
  }
  const colors = allVotes.filter((v) => v.rule.action.type === 'color' && v.sources.size >= 1)
  if (colors.length >= 2) {
    const [a, b] = colors.sort((x, y) => y.sources.size - x.sources.size)
    if (a.sources.size > 0 && b.sources.size >= Math.max(1, Math.floor(a.sources.size * 0.6))) {
      conflicts.push({
        ruleA: a.rule.name ?? describeAction(a.rule.action),
        ruleB: b.rule.name ?? describeAction(b.rule.action),
        reason: '不同参考视频存在竞争性调色预设，已优先采用覆盖率更高的一项',
      })
    }
  }
  const seenTrigger = new Map<string, StyleRule>()
  for (const rule of rules) {
    if (!rule.enabled) continue
    if (rule.action.type === 'transition') {
      const prev = seenTrigger.get('tr:' + rule.trigger)
      if (prev && prev.action.type === 'transition' && prev.action.preset !== rule.action.preset) {
        conflicts.push({
          ruleA: prev.name ?? describeAction(prev.action),
          ruleB: rule.name ?? describeAction(rule.action),
          reason: `同一触发场景「${styleTriggerLabels[rule.trigger]}」绑定了两种不同转场`,
        })
      }
      seenTrigger.set('tr:' + rule.trigger, rule)
    }
  }
  return conflicts.slice(0, 32)
}

type Vote = {
  key: string
  rule: StyleRule
  weight: number
  priority: number
  sources: Set<string>
  positions: number[]
}

export function distillStyle(manifest: SkillManifest, markdown: string, items: Evidence[]): StyleProfile {
  const groups = new Set<string>()
  const votes = new Map<string, Vote>()
  let seconds = 0
  let cuts = 0
  let manualCount = 0
  let totalAnnotationCount = 0
  let interpretableAnnotationCount = 0

  function record(
    action: StyleAction,
    weight: number,
    item?: Evidence,
    trigger?: StyleTrigger,
    context?: string,
    position?: number,
    offsetMs?: number,
  ) {
    const resolvedTrigger =
      trigger ??
      (action.type === 'sound' || action.type === 'zoom' || action.type === 'videoEffect'
        ? 'emphasis'
        : action.type === 'speedRamp'
          ? 'beat_peak'
          : action.type === 'cut'
            ? 'interval'
            : action.type === 'caption'
              ? 'keyword_number'
              : action.type === 'pause'
                ? 'punchline_pause'
                : action.type === 'broll'
                  ? 'jargon_dense'
                  : action.type === 'hold'
                    ? 'sentence'
                    : 'shot')
    const key = familyKey(action, resolvedTrigger)
    const meta = defaultRuleMeta(action, resolvedTrigger)
    const localized = ['sound', 'zoom', 'cameraMove', 'videoEffect', 'speedRamp', 'pause', 'broll', 'hold'].includes(action.type)
    const rule: StyleRule = {
      id: meta.id,
      name: meta.name,
      trigger: resolvedTrigger,
      triggerContext: context ?? styleTriggerLabels[resolvedTrigger],
      action,
      timing: {
        offsetMs: offsetMs ?? meta.timing.offsetMs,
        durationMs: meta.timing.durationMs,
      },
      exclude: meta.exclude,
      confidence: 0,
      sourceCount: 0,
      stability: 'weak',
      evidenceIds: [],
      cooldownMs: localized ? 3000 : action.type === 'transition' ? 1800 : 0,
      maxPerMinute: action.type === 'zoom' ? 5 : localized ? 8 : 90,
      enabled: true,
    }
    const vote: Vote = votes.get(key) ?? {
      key,
      rule,
      weight: 0,
      priority: 0,
      sources: new Set<string>(),
      positions: [],
    }
    if (item) {
      if (!vote.rule.evidenceIds.includes(item.id)) vote.rule.evidenceIds.push(item.id)
      const group = item.sourceGroup ?? item.id
      if (!vote.sources.has(group)) vote.weight += 2
      vote.sources.add(group)
    }
    if (weight >= vote.priority) {
      if (weight > vote.priority && position !== undefined) vote.positions = []
      if (position !== undefined) vote.positions.push(position)
      vote.rule = { ...rule, evidenceIds: vote.rule.evidenceIds }
      vote.priority = weight
    }
    vote.weight += weight
    votes.set(key, vote)
  }

  for (const item of items) {
    groups.add(item.sourceGroup ?? item.id)
    seconds += (item.source.endTicks - item.source.startTicks) / SECOND
    cuts += item.cuts.length
    for (const ann of item.annotations) {
      totalAnnotationCount++
      const text = ann.technique + ' ' + ann.note
      if (ann.source === 'manual') manualCount++
      const parsed = interpret(text, ann)
      if (parsed.length) interpretableAnnotationCount++
      for (const entry of parsed) {
        const timed = ['zoom', 'cameraMove', 'videoEffect', 'speedRamp', 'sound', 'transition', 'pause', 'broll'].includes(entry.action.type)
        const relative = timed ? ann.atTicks / (item.source.endTicks - item.source.startTicks) : undefined
        record(
          entry.action,
          ann.source === 'manual' ? 6 : ann.source === 'agent' ? 4 : 2,
          item,
          entry.trigger,
          entry.context,
          relative,
          entry.offsetMs,
        )
      }
    }
    for (const entry of interpret(item.notes.userNote)) {
      record(entry.action, 3, item, entry.trigger, entry.context, undefined, entry.offsetMs)
    }
  }

  const meanShot = seconds / Math.max(1, cuts + items.length)
  if (cuts) {
    const action: StyleAction = {
      type: 'cut',
      intervalSeconds: bounded(meanShot.toFixed(2), 2.2, 0.4, 120),
      snapToBoundary: true,
    }
    for (const item of items.filter((entry) => entry.cuts.length)) {
      record(action, 2, item, 'interval', '基于实测镜头切点统计的平均镜长')
    }
  }

  const defaults = manifest.defaults
  const text = [
    markdown.replace(/^# .*/m, ''),
    ...(manifest.rules ?? []),
    defaults.motionStyle,
    defaults.pacing,
    defaults.transitionType,
    defaults.filterPreset,
  ].join('\n')
  for (const line of text.split(/[\n，。；]/)) {
    if (/不要|不用|禁用|避免|不加|不使用/.test(line)) continue
    for (const entry of interpret(line)) {
      record(entry.action, 4, undefined, entry.trigger, entry.context, undefined, entry.offsetMs)
    }
  }

  const holdout = evaluateHoldout(items)
  const videoCount = Math.max(1, groups.size)
  const ranked = [...votes.values()].sort(
    (left, right) =>
      right.sources.size - left.sources.size ||
      Number(right.priority === 6) - Number(left.priority === 6) ||
      right.weight - left.weight,
  )

  const validIds = new Set(items.map((entry) => entry.id))
  const rules: StyleRule[] = (manifest.importedRules ?? []).map((rule) => ({
    ...rule,
    id: rule.id ?? defaultRuleMeta(rule.action, rule.trigger).id,
    name: rule.name ?? defaultRuleMeta(rule.action, rule.trigger).name,
    evidenceIds: rule.evidenceIds.filter((id) => validIds.has(id)),
  }))

  const occupiedSlots = new Set(rules.map((r) => `${r.action.type}:${r.trigger}`))
  let crossVideoRecurring = 0
  const weakEvidenceRules: string[] = []

  for (const { key, rule, sources, positions, priority } of ranked) {
    if (rules.length === 64) break
    // Allow at most 1 color rule & 1 cut rule, and distinct triggers for other actions
    const slotKey =
      rule.action.type === 'color' || rule.action.type === 'cut' || rule.action.type === 'caption'
        ? rule.action.type
        : `${rule.action.type}:${rule.trigger}`
    if (occupiedSlots.has(slotKey)) continue
    occupiedSlots.add(slotKey)

    const sourceRatio = groups.size ? sources.size / videoCount : 0
    const evidenceSaturation = Math.min(1, rule.evidenceIds.length / 3)
    const recall = holdout.perKeyRecall.get(key)
    // Purely statistical confidence: combines cross-video support, sample coverage, and holdout recall
    const rawConfidence =
      sources.size === 0
        ? 0.45 // explicitly specified in style guide without video evidence yet
        : recall !== undefined
          ? 0.5 * sourceRatio + 0.3 * recall + 0.2 * evidenceSaturation
          : 0.65 * sourceRatio + 0.35 * evidenceSaturation
    rule.confidence = Number(Math.max(0.05, Math.min(1, rawConfidence)).toFixed(2))
    rule.sourceCount = sources.size

    // Distinguish accidental one-off effects from stable recurring style rules
    const isCrossVideo = sources.size >= 2
    if (isCrossVideo) crossVideoRecurring++
    if ((isCrossVideo && rule.confidence >= 0.45) || (groups.size === 1 && rule.evidenceIds.length >= 2 && priority >= 6)) {
      rule.stability = 'stable'
    } else if (isCrossVideo || rule.evidenceIds.length >= 2 || priority >= 4) {
      rule.stability = 'emerging'
    } else {
      rule.stability = 'weak'
      weakEvidenceRules.push(rule.name ?? describeAction(rule.action))
      // Accidental single-video effect when learning from >= 4 videos: keep visible as weak & auto-disable by default!
      if (groups.size >= 4 && sources.size <= 1 && priority < 6) {
        rule.enabled = false
      }
    }

    if (positions.length) {
      positions.sort((left, right) => left - right)
      rule.relativeAt = Number(positions[Math.floor(positions.length / 2)].toFixed(3))
    }
    const preference = manifest.ruleSettings?.[rule.id ?? ''] ?? manifest.ruleSettings?.[rule.action.type]
    if (preference) Object.assign(rule, preference)
    rules.push(rule)
  }

  const conflictingRules = detectConflicts(rules, ranked)
  const executableCount = rules.filter((r) => r.enabled).length
  const totalTechniques = Math.max(rules.length, totalAnnotationCount > 0 ? rules.length + (totalAnnotationCount - interpretableAnnotationCount) : rules.length)
  const executableRatio = totalTechniques ? Number(Math.min(1, rules.length / totalTechniques).toFixed(2)) : 0

  const quality: LearningQuality = {
    analyzedVideos: groups.size,
    effectiveSeconds: Number(seconds.toFixed(1)),
    confirmedTechniques: rules.filter((r) => r.stability !== 'weak' || r.evidenceIds.length >= 2 || r.enabled).length,
    crossVideoRecurring,
    weakEvidenceRules: weakEvidenceRules.slice(0, 64),
    conflictingRules,
    stabilityScore: holdout.holdoutValidated
      ? holdout.stabilityScore
      : Number((executableCount ? Math.min(0.6, crossVideoRecurring / Math.max(1, rules.length) + 0.25) : 0).toFixed(2)),
    executableRatio,
    holdoutValidated: holdout.holdoutValidated,
  }

  return {
    sources: groups.size,
    samples: items.length,
    seconds: Number(seconds.toFixed(2)),
    meanShot: Number(meanShot.toFixed(2)),
    cutsPerMinute: seconds ? Math.round((60 * cuts) / seconds) : 0,
    manualCount,
    rules,
    quality,
  }
}

export function describeAction(action: StyleAction): string {
  switch (action.type) {
    case 'transition':
      return transitionCatalog[action.preset].label + ' ' + Math.round(action.durationMs) + ' ms'
    case 'color':
      return filterCatalog[action.preset].label
    case 'sound':
      return `音效 ${action.asset} (${action.offsetMs >= 0 ? '+' : ''}${Math.round(action.offsetMs)}ms / ${action.gainDb}dB)`
    case 'zoom':
      return `推近 ${Math.round(action.scale * 100)}% (${Math.round(action.durationMs)}ms)`
    case 'cameraMove':
      return `运镜 ${cameraMoves[action.move]} (强度 ${action.strength})`
    case 'videoEffect':
      return `画面特效 ${videoEffects[action.effect].label} (${Math.round(action.intensity * 100)}%)`
    case 'speedRamp':
      return `曲线变速 [${action.speeds.map((s) => s + 'x').join(' → ')}]`
    case 'cut':
      return (action.snapToBoundary ? '句尾硬切 ' : '平均镜长 ') + action.intervalSeconds + ' 秒'
    case 'caption':
      return (action.highlight ? '关键词高亮字幕 ' : '字幕 ') + action.size + ' px'
    case 'pause':
      return (action.mode === 'after_punchline' ? '笑点后静音 ' : '反转前静音 ') + Math.round(action.durationMs) + ' ms'
    case 'broll':
      return `补充画面 ${Math.round(action.durationMs)} ms`
    case 'hold':
      return `镜头停留 ${Math.round(action.durationMs)} ms`
  }
}

/**
 * Built-in 3 starter style archetypes for instant 3-way comparison previews
 * (Scheme A: Knowledge Talking Head, Scheme B: Fast Commentary, Scheme C: Immersive Storytelling)
 */
export interface BuiltinStyleArchetype {
  id: string
  code: 'A' | 'B' | 'C'
  name: string
  tagline: string
  bullets: string[]
  manifest: SkillManifest
}

export const builtinStyleArchetypes: BuiltinStyleArchetype[] = [
  {
    id: 'archetype-knowledge-talk',
    code: 'A',
    name: '知识口播',
    tagline: '稳定镜头 · 关键词字幕 · 少量音效',
    bullets: ['稳定镜头节奏（句尾柔和切换）', '关键词与数字高亮放大字幕', '少量清脆提示音，保留自然停顿'],
    manifest: {
      schemaVersion: 1,
      id: 'archetype-knowledge-talk',
      name: '知识口播',
      version: '1.0.0',
      summary: '稳定镜头、关键词字幕、少量提示音',
      author: 'LumiaCut 内置模板',
      license: 'CC0-1.0',
      evidenceIds: [],
      defaults: { fontFamily: 'OPPO Sans', pacing: '适中', transitionType: 'crossfade', filterPreset: 'vivid' },
      revision: 1,
      tuning: {
        ...defaultStyleTuning,
        intensity: 65,
        pacing: 'balanced',
        transitionFreq: 35,
        sfxDensity: 30,
        subtitleEmphasis: true,
        subtitleIntensity: 80,
        cameraZoom: true,
        zoomAmplitude: 1.09,
        preserveNaturalPauses: true,
        preserveOriginalColor: false,
      },
      profile: {
        sources: 1,
        samples: 3,
        seconds: 30,
        cutsPerMinute: 12,
        meanShot: 5.0,
        manualCount: 0,
        rules: [
          {
            id: 'boundary-hard-cut',
            name: '句尾稳定切镜',
            trigger: 'action_end',
            triggerContext: '句子结束处平稳切换',
            action: { type: 'cut', intervalSeconds: 5.0, snapToBoundary: true },
            timing: { offsetMs: 0, durationMs: 5000 },
            exclude: ['preserve_natural_pause'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.9,
            stability: 'stable',
            cooldownMs: 3200,
            maxPerMinute: 14,
            enabled: true,
          },
          {
            id: 'emphasis-zoom',
            name: '观点轻微推近',
            trigger: 'emphasis',
            triggerContext: '核心观点出现时轻微推近',
            action: { type: 'zoom', scaleFrom: 1, scale: 1.09, durationMs: 320, easing: 'ease-out' },
            timing: { offsetMs: -40, durationMs: 320 },
            exclude: ['short_shot'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.85,
            stability: 'stable',
            cooldownMs: 6000,
            maxPerMinute: 5,
            enabled: true,
          },
          {
            id: 'keyword-caption-highlight',
            name: '关键词高亮字幕',
            trigger: 'keyword_number',
            triggerContext: '关键词与数字出现时高亮放大',
            action: { type: 'caption', size: 60, highlight: true, emphasisScale: 1.18 },
            timing: { offsetMs: 0, durationMs: 300 },
            exclude: ['no_transcript'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.92,
            stability: 'stable',
            cooldownMs: 0,
            maxPerMinute: 60,
            enabled: true,
          },
          {
            id: 'keyword-sfx-ding',
            name: '要点提示音',
            trigger: 'keyword_number',
            triggerContext: '抛出关键数字或结论前 50ms 轻提示',
            action: { type: 'sound', asset: 'ding-chime', gainDb: -18, offsetMs: -50 },
            timing: { offsetMs: -50, durationMs: 280 },
            exclude: ['silent_pause_zone'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.82,
            stability: 'stable',
            cooldownMs: 7000,
            maxPerMinute: 4,
            enabled: true,
          },
          {
            id: 'topic-crossfade',
            name: '段落叠化转场',
            trigger: 'topic_shift',
            triggerContext: '话题切换时轻柔叠化',
            action: { type: 'transition', preset: 'crossfade', durationMs: 320 },
            timing: { offsetMs: 0, durationMs: 320 },
            exclude: ['short_shot'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.84,
            stability: 'stable',
            cooldownMs: 5000,
            maxPerMinute: 6,
            enabled: true,
          },
        ],
      },
    },
  },
  {
    id: 'archetype-fast-commentary',
    code: 'B',
    name: '高节奏解说',
    tagline: '高频切镜 · 动态大字幕 · 丰富音效',
    bullets: ['高频节奏切镜 + 重音快速推近', '段落闪白转场 + 反转前静音留白', '动态卡拉 OK 大字幕 + 丰富呼啸/重击音效'],
    manifest: {
      schemaVersion: 1,
      id: 'archetype-fast-commentary',
      name: '高节奏解说',
      version: '1.0.0',
      summary: '高频切镜、重音推近、闪白转场、动态大字幕与丰富音效',
      author: 'LumiaCut 内置模板',
      license: 'CC0-1.0',
      evidenceIds: [],
      defaults: { fontFamily: 'OPPO Sans', pacing: '紧凑', transitionType: 'fade-white', filterPreset: 'vivid' },
      revision: 1,
      tuning: {
        ...defaultStyleTuning,
        intensity: 90,
        pacing: 'tight',
        transitionFreq: 85,
        sfxDensity: 85,
        subtitleEmphasis: true,
        subtitleIntensity: 95,
        cameraZoom: true,
        zoomAmplitude: 1.2,
        preserveNaturalPauses: false,
        preserveOriginalColor: false,
      },
      profile: {
        sources: 1,
        samples: 3,
        seconds: 30,
        cutsPerMinute: 32,
        meanShot: 1.9,
        manualCount: 0,
        rules: [
          {
            id: 'rhythm-cut',
            name: '高频节奏快切',
            trigger: 'interval',
            triggerContext: '每 1.9 秒保持画面跳动节奏',
            action: { type: 'cut', intervalSeconds: 1.9, snapToBoundary: true },
            timing: { offsetMs: 0, durationMs: 1900 },
            exclude: ['digest_hold'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.92,
            stability: 'stable',
            cooldownMs: 1200,
            maxPerMinute: 35,
            enabled: true,
          },
          {
            id: 'emphasis-zoom',
            name: '重音快速推近',
            trigger: 'emphasis',
            triggerContext: '语气重音或情绪爆点快速推近',
            action: { type: 'zoom', scaleFrom: 1, scale: 1.2, durationMs: 220, easing: 'ease-out' },
            timing: { offsetMs: -60, durationMs: 220 },
            exclude: ['short_shot'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.9,
            stability: 'stable',
            cooldownMs: 2600,
            maxPerMinute: 12,
            enabled: true,
          },
          {
            id: 'topic-tr-fade-white',
            name: '段落闪白转场',
            trigger: 'topic_shift',
            triggerContext: '话题切换或情绪高潮处闪白',
            action: { type: 'transition', preset: 'fade-white', durationMs: 240 },
            timing: { offsetMs: 0, durationMs: 240 },
            exclude: ['consecutive_transition'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.88,
            stability: 'stable',
            cooldownMs: 2200,
            maxPerMinute: 14,
            enabled: true,
          },
          {
            id: 'emphasis-sfx-whoosh',
            name: '前置呼啸音效',
            trigger: 'emphasis',
            triggerContext: '画面切换/推近前 70ms 触发呼啸音',
            action: { type: 'sound', asset: 'whoosh-fast', gainDb: -12, offsetMs: -70 },
            timing: { offsetMs: -70, durationMs: 260 },
            exclude: ['silent_pause_zone'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.88,
            stability: 'stable',
            cooldownMs: 2200,
            maxPerMinute: 14,
            enabled: true,
          },
          {
            id: 'pause-before-twist',
            name: '反转前短静音',
            trigger: 'punchline_pause',
            triggerContext: '反转句之前瞬时压低背景音',
            action: { type: 'pause', mode: 'before_twist', durationMs: 360, muteAudio: true },
            timing: { offsetMs: 0, durationMs: 360 },
            exclude: ['opening_hook'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.8,
            stability: 'stable',
            cooldownMs: 5000,
            maxPerMinute: 5,
            enabled: true,
          },
          {
            id: 'keyword-caption-highlight',
            name: '动态大字卡拉 OK',
            trigger: 'keyword_number',
            triggerContext: '全程大字号逐字高亮 + 关键词强调',
            action: { type: 'caption', size: 74, highlight: true, emphasisScale: 1.25 },
            timing: { offsetMs: 0, durationMs: 250 },
            exclude: ['no_transcript'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.94,
            stability: 'stable',
            cooldownMs: 0,
            maxPerMinute: 90,
            enabled: true,
          },
          {
            id: 'color-vivid',
            name: '鲜艳通透调色',
            trigger: 'shot',
            triggerContext: '增强画面饱和与通透度',
            action: { type: 'color', preset: 'vivid' },
            timing: { offsetMs: 0, durationMs: 240 },
            exclude: ['preserve_original_color'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.82,
            stability: 'stable',
            cooldownMs: 0,
            maxPerMinute: 90,
            enabled: true,
          },
        ],
      },
    },
  },
  {
    id: 'archetype-immersive-story',
    code: 'C',
    name: '沉浸式叙事',
    tagline: '长镜头 · 简洁字幕 · 环境原声',
    bullets: ['电影青橙质感调色 + 舒缓长镜头停留', '柔和叠化转场，不打断故事氛围', '克制简洁字幕，保留完整环境原声'],
    manifest: {
      schemaVersion: 1,
      id: 'archetype-immersive-story',
      name: '沉浸式叙事',
      version: '1.0.0',
      summary: '长镜头、电影调色、柔和叠化、简洁字幕、保留环境原声',
      author: 'LumiaCut 内置模板',
      license: 'CC0-1.0',
      evidenceIds: [],
      defaults: { fontFamily: 'OPPO Sans', pacing: '舒缓', transitionType: 'crossfade', filterPreset: 'cinematic' },
      revision: 1,
      tuning: {
        ...defaultStyleTuning,
        intensity: 55,
        pacing: 'relaxed',
        transitionFreq: 40,
        sfxDensity: 0,
        subtitleEmphasis: false,
        subtitleIntensity: 35,
        cameraZoom: false,
        zoomAmplitude: 1.05,
        preserveNaturalPauses: true,
        preserveOriginalColor: false,
      },
      profile: {
        sources: 1,
        samples: 3,
        seconds: 30,
        cutsPerMinute: 6,
        meanShot: 7.5,
        manualCount: 0,
        rules: [
          {
            id: 'digest-hold',
            name: '情绪消化长镜头',
            trigger: 'sentence',
            triggerContext: '给关键叙述画面留足消化时间',
            action: { type: 'hold', durationMs: 4200, reason: '留给观众情绪消化' },
            timing: { offsetMs: 0, durationMs: 4200 },
            exclude: ['fast_montage'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.88,
            stability: 'stable',
            cooldownMs: 6000,
            maxPerMinute: 6,
            enabled: true,
          },
          {
            id: 'rhythm-cut',
            name: '长镜头舒缓切换',
            trigger: 'interval',
            triggerContext: '平均 7.5 秒长镜头保持沉浸感',
            action: { type: 'cut', intervalSeconds: 7.5, snapToBoundary: true },
            timing: { offsetMs: 0, durationMs: 7500 },
            exclude: ['preserve_natural_pause'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.86,
            stability: 'stable',
            cooldownMs: 5000,
            maxPerMinute: 8,
            enabled: true,
          },
          {
            id: 'shot-tr-crossfade',
            name: '电影叠化转场',
            trigger: 'shot',
            triggerContext: '场景过渡使用 600ms 柔缓叠化',
            action: { type: 'transition', preset: 'crossfade', durationMs: 600 },
            timing: { offsetMs: 0, durationMs: 600 },
            exclude: ['short_shot'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.9,
            stability: 'stable',
            cooldownMs: 4000,
            maxPerMinute: 10,
            enabled: true,
          },
          {
            id: 'color-cinematic',
            name: '电影青橙质感',
            trigger: 'shot',
            triggerContext: '统一电影感青橙色调与轻微暗角',
            action: { type: 'color', preset: 'cinematic' },
            timing: { offsetMs: 0, durationMs: 240 },
            exclude: ['preserve_original_color'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.91,
            stability: 'stable',
            cooldownMs: 0,
            maxPerMinute: 90,
            enabled: true,
          },
          {
            id: 'caption-style',
            name: '克制简洁字幕',
            trigger: 'sentence',
            triggerContext: '底部小字号干净字幕，不做花哨缩放',
            action: { type: 'caption', size: 48, highlight: false, emphasisScale: 1 },
            timing: { offsetMs: 0, durationMs: 300 },
            exclude: ['no_transcript'],
            evidenceIds: [],
            sourceCount: 1,
            confidence: 0.9,
            stability: 'stable',
            cooldownMs: 0,
            maxPerMinute: 60,
            enabled: true,
          },
        ],
      },
    },
  },
]

/**
 * Continuous personal style calibration from user edits/feedback ("根据用户修改持续优化个人风格").
 */
export function calibrateStyleFromFeedback(
  manifest: SkillManifest,
  feedback: { ruleId: string; actionType: string; verdict: 'less' | 'disable' | 'more' },
): { rules: StyleRule[]; tuning: StyleTuning } {
  const baseTuning: StyleTuning = { ...defaultStyleTuning, ...(manifest.tuning ?? {}) }
  const rules = (manifest.profile?.rules ?? []).map((rule) => {
    const match = (rule.id && rule.id === feedback.ruleId) || rule.action.type === feedback.actionType
    if (!match) return rule
    if (feedback.verdict === 'disable') {
      return { ...rule, enabled: false }
    }
    if (feedback.verdict === 'less') {
      return {
        ...rule,
        cooldownMs: Math.min(120000, Math.round(Math.max(1500, rule.cooldownMs) * 1.45)),
        maxPerMinute: Math.max(1, Math.floor(rule.maxPerMinute * 0.7)),
      }
    }
    return {
      ...rule,
      enabled: true,
      cooldownMs: Math.max(400, Math.round(rule.cooldownMs * 0.75)),
      maxPerMinute: Math.min(150, Math.ceil(rule.maxPerMinute * 1.3)),
    }
  })

  if (feedback.actionType === 'zoom') {
    if (feedback.verdict === 'disable') baseTuning.cameraZoom = false
    else if (feedback.verdict === 'less') baseTuning.zoomAmplitude = Math.max(1.04, Number((baseTuning.zoomAmplitude - 0.04).toFixed(2)))
    else baseTuning.zoomAmplitude = Math.min(1.4, Number((baseTuning.zoomAmplitude + 0.04).toFixed(2)))
  } else if (feedback.actionType === 'sound') {
    if (feedback.verdict === 'disable') baseTuning.sfxDensity = 0
    else if (feedback.verdict === 'less') baseTuning.sfxDensity = Math.max(0, baseTuning.sfxDensity - 20)
    else baseTuning.sfxDensity = Math.min(100, baseTuning.sfxDensity + 15)
  } else if (feedback.actionType === 'transition') {
    if (feedback.verdict === 'disable') baseTuning.transitionFreq = 0
    else if (feedback.verdict === 'less') baseTuning.transitionFreq = Math.max(0, baseTuning.transitionFreq - 20)
    else baseTuning.transitionFreq = Math.min(100, baseTuning.transitionFreq + 15)
  } else if (feedback.actionType === 'color' && feedback.verdict === 'disable') {
    baseTuning.preserveOriginalColor = true
  }

  return { rules, tuning: baseTuning }
}
