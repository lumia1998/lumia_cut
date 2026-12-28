import { describe, expect, test } from 'vitest'
import {
  SECOND,
  allClips,
  buildStyleRecipe,
  defaultStyleTuning,
  readEvidence,
  readManifest,
  serializeStyleRecipe,
  type Evidence,
  type MediaAsset,
  type Transcript,
} from '@lumia/core-schema'
import {
  History,
  addAdjustmentLayer,
  apply,
  autoCutToBeats,
  autoDuckBgm,
  autoMatchSfx,
  autoSelectBestTakes,
  calibrateStyleFromFeedback,
  createProject,
  distillStyle,
  drag,
  evaluateStyleFidelity,
  generateCutdownVersions,
  insert,
  linkClips,
  patch,
  planStyle,
  planStyleCompare,
  proposeInsertBroll,
  rippleRemove,
  rollEdit,
  slipEdit,
  subtitleFile,
  uid,
  unlinkClips,
} from './index'

function makeVideoAsset(name: string, seconds: number, hasWaveform = true): MediaAsset {
  return {
    id: uid(),
    name,
    kind: 'video',
    hasAudio: true,
    hash: 'a'.repeat(64),
    sourcePath: `C:/media/${name}.mp4`,
    durationTicks: seconds * SECOND,
    width: 1920,
    height: 1080,
    waveform: hasWaveform
      ? Array.from({ length: 120 }, (_, i) => (i % 10 === 0 ? 0.92 : 0.25))
      : undefined,
  }
}

function makeAudioAsset(name: string, seconds: number): MediaAsset {
  return {
    id: uid(),
    name,
    kind: 'audio',
    hasAudio: true,
    hash: 'b'.repeat(64),
    sourcePath: `C:/media/${name}.wav`,
    durationTicks: seconds * SECOND,
    waveform: Array.from({ length: 120 }, (_, i) => (i % 8 === 0 ? 0.95 : 0.2)),
  }
}

function make10ReferenceEvidences(): Evidence[] {
  const now = new Date().toISOString()
  const items: Evidence[] = []
  for (let i = 1; i <= 10; i++) {
    const id = `ev_${String(i).padStart(3, '0')}`
    const anns: Evidence['annotations'] = [
      {
        id: `ann_zoom_${i}`,
        atTicks: Math.round(2.0 * SECOND),
        endTicks: Math.round(2.24 * SECOND),
        category: 'motion',
        technique: '重音快速推近 116%',
        note: '观点强调重音处提前60ms推近',
        source: i <= 3 ? 'manual' : 'ai',
      },
      {
        id: `ann_tr_${i}`,
        atTicks: Math.round(4.0 * SECOND),
        category: 'transition',
        technique: '闪白转场',
        note: '段落变化和情绪爆发时使用闪白转场',
        source: 'ai',
      },
      {
        id: `ann_sfx_${i}`,
        atTicks: Math.round(1.94 * SECOND),
        category: 'sfx',
        technique: '呼啸音效',
        note: '相对画面提前60ms触发呼啸音效',
        source: 'ai',
      },
      {
        id: `ann_cap_${i}`,
        atTicks: Math.round(1.0 * SECOND),
        category: 'text',
        technique: '关键词数字高亮放大字幕',
        note: '出现数字或核心词时放大高亮',
        source: 'ai',
      },
    ]
    // Inject ONE accidental one-off glitch effect ONLY in video #7 to test noise rejection!
    if (i === 7) {
      anns.push({
        id: 'ann_oneoff_7',
        atTicks: Math.round(6.0 * SECOND),
        category: 'color',
        technique: '赛博霓虹',
        note: '偶发单次彩蛋调色',
        source: 'ai',
      })
    }
    items.push(
      readEvidence({
        schemaVersion: 1,
        id,
        title: `授权参考片 #${i}`,
        tags: ['口播', '快节奏'],
        sourceGroup: `ref_video_${i}`,
        source: {
          platform: '本地授权',
          localPath: `clips/${id}.mp4`,
          startTicks: 0,
          endTicks: 10 * SECOND,
        },
        previewClipPath: `clips/${id}.mp4`,
        analysisPath: `evidences/${id}.md`,
        notes: {
          userNote: i % 2 === 0 ? '句子结束硬切，反转前静音留白' : '重音推近配合呼啸音效',
          aiObservation: '检测到稳定镜头切点与音量重音',
          updatedAt: now,
        },
        extractedAssets: { sfx: [`sfx/${id}-original.wav`], fx: [], stickers: [] },
        cuts: [Math.round(2.5 * SECOND), Math.round(5.2 * SECOND), Math.round(7.8 * SECOND)],
        transitions: [Math.round(4.0 * SECOND)],
        speech: `参考片 ${i} 的完整原始逐字稿不应出现在公开分享配方中`,
        visualSummary: '节奏明快，重音推近与段落闪白稳定复现',
        annotations: anns,
      }),
    )
  }
  return items
}

describe('Section 5 Core E2E Acceptance: 10 Reference Videos -> Distill -> New Unseen Video -> Full Editable Traceable Edit', () => {
  test('satisfies all 10 acceptance criteria end-to-end', () => {
    // 1. Import 10 authorized reference videos & distill context-aware style profile
    const evidences = make10ReferenceEvidences()
    const baseManifest = readManifest({
      schemaVersion: 1,
      id: 'creator_style_01',
      name: '科技快节奏口播风格',
      version: '1.0.0',
      summary: '',
      author: 'AuthorizedCreator',
      license: 'CC-BY-4.0',
      evidenceIds: evidences.map((e) => e.id),
      defaults: { fontFamily: 'OPPO Sans', aspectRatio: '9:16' },
    })

    const profile = distillStyle(baseManifest, '# 科技快节奏口播风格', evidences)
    const manifest = readManifest({ ...baseManifest, profile })

    // Criterion 1 & 2: Accurate timestamped evidences + cross-video recurring patterns discovered
    expect(profile.quality).toBeDefined()
    expect(profile.quality!.analyzedVideos).toBe(10)
    expect(profile.quality!.effectiveSeconds).toBe(100)
    expect(profile.quality!.crossVideoRecurring).toBeGreaterThanOrEqual(4)
    expect(profile.quality!.holdoutValidated).toBe(true)
    expect(profile.quality!.stabilityScore).toBeGreaterThanOrEqual(0.75)
    expect(profile.quality!.executableRatio).toBeGreaterThan(0.5)

    // Criterion 3: Distinguish accidental one-off effect (cyber color in video #7) from stable recurring rules
    const zoomRule = profile.rules.find((r) => r.action.type === 'zoom')
    const oneOffCyber = profile.rules.find((r) => r.action.type === 'color' && r.action.preset === 'cyber')
    expect(zoomRule?.stability).toBe('stable')
    expect(zoomRule?.sourceCount).toBe(10)
    expect(zoomRule?.confidence).toBeGreaterThanOrEqual(0.8)
    expect(oneOffCyber?.stability).toBe('weak')
    expect(oneOffCyber?.enabled).toBe(false) // auto-suppressed single-video accident!
    expect(profile.quality!.weakEvidenceRules.length).toBeGreaterThanOrEqual(1)

    // Criterion 4 & 7: Apply to a brand-new unseen raw video with transcript -> context-aware placements + full provenance
    const rawVideo = makeVideoAsset('unseen_raw_vlog', 24)
    let proj = createProject('未参与学习的新素材', { width: 1080, height: 1920 })
    const transcript: Transcript = {
      assetId: rawVideo.id,
      language: 'zh',
      source: 'WhisperX',
      segments: [
        { start: 0, end: 4 * SECOND, text: '今天揭秘三个核心指标，第一点太关键了！', words: [] },
        { start: 4.9 * SECOND, end: 9 * SECOND, text: '但是接下来你会看到一个彻底反转的结果。', words: [] },
        { start: 9.2 * SECOND, end: 15 * SECOND, text: '这个原理机制涉及到 95% 用户都忽略的算法参数。', words: [] },
        { start: 15.8 * SECOND, end: 23 * SECOND, text: '最后总结一下，千万记得收藏这条视频！', words: [] },
      ],
    }
    proj = apply(
      proj,
      patch(proj, '导入新素材与逐字稿', [
        { type: 'addAsset', asset: rawVideo },
        ...insert(proj, rawVideo, 0),
        { type: 'transcript', record: transcript },
      ]),
    )

    const plan = planStyle(proj, manifest, [], 1, [], {
      ...defaultStyleTuning,
      intensity: 85,
      pacing: 'tight',
      cameraZoom: true,
      zoomAmplitude: 1.18,
      subtitleEmphasis: true,
      preserveNaturalPauses: true,
    })

    // Criterion 7: Every AI editing decision is traceable to rule + reason + source evidence IDs
    expect(plan.decisions && plan.decisions.length).toBeGreaterThan(0)
    expect(plan.decisions!.some((d) => d.actionType === 'zoom' && d.evidenceIds.length >= 2)).toBe(true)
    expect(plan.decisions!.some((d) => d.actionType === 'transition' && d.ruleName.length > 0)).toBe(true)
    expect(plan.citations && plan.citations.length).toBeGreaterThan(0)

    // Criterion 6: Previewable, undoable, and further editable via History
    const history = new History(proj)
    const visualOnlyOps = plan.operations.filter((op) => op.type !== 'builtinSound')
    const afterApply = history.commit({ ...plan, operations: visualOnlyOps })
    expect(afterApply.tracks.main.clips.length).toBeGreaterThan(1)
    expect(history.canUndo).toBe(true)
    const afterUndo = history.undo()
    expect(afterUndo.tracks.main.clips).toHaveLength(1)

    // Criterion 5: 3-Way Style Comparison produces measurably distinct edits for Scheme A vs B vs C
    const variants = planStyleCompare(proj, manifest)
    expect(variants).toHaveLength(3)
    const [varA, varB, varC] = variants
    expect(varA.stats.decisions).toBeGreaterThan(0)
    expect(varB.stats.shots).toBeGreaterThan(varC.stats.shots) // Fast commentary cuts much more than immersive story!
    expect(varB.stats.sounds).toBeGreaterThan(varC.stats.sounds)
    expect(varC.stats.colorPreset).toBe('电影青橙')

    // Criterion 9: Public share recipe carries ZERO reference video, original audio, stems, or verbatim speech,
    // while strictly preserving author & license!
    const recipe = buildStyleRecipe(manifest, '# 科技快节奏口播风格', evidences)
    const yaml = serializeStyleRecipe(recipe, 'yaml')
    expect(yaml).toContain('author: AuthorizedCreator')
    expect(yaml).toContain('license: CC-BY-4.0')
    expect(yaml).not.toContain('clips/ev_001.mp4')
    expect(yaml).not.toContain('sfx/ev_001-original.wav')
    expect(yaml).not.toContain('完整原始逐字稿不应出现在公开分享配方中')

    // Criterion 10: Feedback calibration tunes personal style without touching YAML
    const calibrated = calibrateStyleFromFeedback(manifest, {
      ruleId: zoomRule!.id!,
      actionType: 'zoom',
      verdict: 'less',
    })
    const updatedZoom = calibrated.rules.find((r) => r.id === zoomRule!.id)
    expect(updatedZoom!.cooldownMs).toBeGreaterThan(zoomRule!.cooldownMs)
    expect(calibrated.tuning.zoomAmplitude).toBeLessThan(defaultStyleTuning.zoomAmplitude)
  })
})

describe('Priority 1–4 Pro Timeline, Audio, and AI Filmmaking Operations', () => {
  test('supports slipEdit, rollEdit, rippleRemove, linkClips/unlinkClips, and adjustment layer', () => {
    const a = makeVideoAsset('clipA', 20)
    let p = createProject('高级时间线测试')
    p = apply(p, patch(p, '导入', [{ type: 'addAsset', asset: a }, ...insert(p, a, 0, undefined, 6 * SECOND)]))
    const first = p.tracks.main.clips[0]
    // Place second clip immediately adjacent at 6s..12s with in=4s..10s
    const secondOps = insert(p, a, 6 * SECOND, { trackId: p.tracks.main.id }, 6 * SECOND)
    p = apply(p, patch(p, '第二段', secondOps))
    const second = p.tracks.main.clips[1]
    p = apply(p, patch(p, '偏置入点', [{ type: 'replace', clip: { ...second, in: 4 * SECOND, out: 10 * SECOND } }]))

    // Slip edit moves source window without moving timeline start/end
    const slipped = apply(p, patch(p, '滑移', slipEdit(p, p.tracks.main.clips[1], SECOND)))
    expect(slipped.tracks.main.clips[1].start).toBe(6 * SECOND)
    expect(slipped.tracks.main.clips[1].end).toBe(12 * SECOND)
    expect(slipped.tracks.main.clips[1].in).toBe(5 * SECOND)
    expect(slipped.tracks.main.clips[1].out).toBe(11 * SECOND)

    // Roll edit moves seam +1s keeping total duration 12s unchanged
    const rolled = apply(
      slipped,
      patch(slipped, '滚动', rollEdit(slipped, slipped.tracks.main.clips[0], slipped.tracks.main.clips[1], SECOND)),
    )
    expect(rolled.tracks.main.clips[0].end).toBe(7 * SECOND)
    expect(rolled.tracks.main.clips[1].start).toBe(7 * SECOND)
    expect(rolled.tracks.main.clips[1].end).toBe(12 * SECOND)

    // Link clips across tracks -> moving one moves linked partner magnetically
    const withText = apply(rolled, patch(rolled, '加文字', insert(rolled, 'text', 0)))
    const textClip = withText.tracks.overlay[0].clips[0]
    const linked = apply(withText, patch(withText, '联动', linkClips(withText, [first.id, textClip.id])))
    const moved = drag(linked, [first.id], linked.tracks.main.clips[0], 'move', SECOND, 0, 0)
    expect(moved).toHaveLength(2)
    expect(moved.every((c) => c.start === SECOND)).toBe(true)

    const unlinked = apply(linked, patch(linked, '解除联动', unlinkClips(linked, [first.id])))
    expect(unlinked.tracks.main.clips[0].linkId).toBeUndefined()

    // Ripple remove closes gap automatically
    const rippled = apply(unlinked, patch(unlinked, '波纹删', rippleRemove(unlinked, [unlinked.tracks.main.clips[0].id])))
    expect(rippled.tracks.main.clips).toHaveLength(1)
    expect(rippled.tracks.main.clips[0].start).toBe(0)

    // Adjustment layer inserts a shape clip with adjustment=true
    const withAdj = apply(rippled, patch(rippled, '调节图层', addAdjustmentLayer(rippled, 0, 4 * SECOND)))
    expect(allClips(withAdj.tracks).some((c) => c.kind === 'shape' && c.adjustment)).toBe(true)
  })

  test('supports autoDuckBgm, autoCutToBeats, autoMatchSfx, autoSelectBestTakes, B-roll, and multi-duration cutdowns', () => {
    const main = makeVideoAsset('talk', 40)
    const broll = makeVideoAsset('broll_city', 10)
    const bgm = makeAudioAsset('bgm', 40)
    let p = createProject('全能成片测试')
    const transcript: Transcript = {
      assetId: main.id,
      language: 'zh',
      source: 'WhisperX',
      segments: [
        { start: 0, end: 2 * SECOND, text: '嗯那个', words: [] },
        { start: 2.2 * SECOND, end: 5 * SECOND, text: '今天给大家分享一个核心原理', words: [] },
        { start: 5.2 * SECOND, end: 11 * SECOND, text: '今天给大家分享一个核心原理，这套机制能省 80% 剪辑时间！', words: [] },
        { start: 12 * SECOND, end: 20 * SECOND, text: '这个算法参数原理非常适合新手快速上手并直接出片。', words: [] },
        { start: 21 * SECOND, end: 36 * SECOND, text: '最后总结一下今天的三个关键要点，记得点赞收藏！', words: [] },
      ],
    }
    p = apply(
      p,
      patch(p, '初始化素材', [
        { type: 'addAsset', asset: main },
        { type: 'addAsset', asset: broll },
        { type: 'addAsset', asset: bgm },
        ...insert(p, main, 0),
        ...insert(p, bgm, 0),
        { type: 'transcript', record: transcript },
      ]),
    )

    // Auto duck BGM
    const duckProp = autoDuckBgm(p, 0.22)
    const ducked = apply(p, duckProp)
    const bgmClip = ducked.tracks.audio[0].clips[0]
    expect(bgmClip.kind === 'audio' && bgmClip.volumeKeys?.some((k) => k.value === 0.22)).toBe(true)

    // Auto beat cut
    const beatProp = autoCutToBeats(p)
    const beatCut = apply(p, beatProp)
    expect(beatCut.tracks.main.clips.length).toBeGreaterThan(1)

    // Auto SFX matching (when a transition exists)
    const withTr = apply(
      beatCut,
      patch(beatCut, '加转场', [
        {
          type: 'replace',
          clip: { ...beatCut.tracks.main.clips[1], transitionIn: { type: 'fade-white', durationTicks: Math.round(0.3 * SECOND) } } as typeof beatCut.tracks.main.clips[1],
        },
      ]),
    )
    const sfxProp = autoMatchSfx(withTr)
    expect(sfxProp.operations.some((op) => op.type === 'builtinSound' && op.soundId === 'boom-impact')).toBe(true)

    // Best-take retake screening & bad clip removal (removes filler [0] and inferior retake [1], keeps better [2]!)
    const best = autoSelectBestTakes(p, transcript)
    expect(best.removeIndices).toEqual([0, 1])
    expect(best.keptBestCount).toBe(1)
    expect(apply(p, best.proposal).tracks.main.clips.length).toBeGreaterThanOrEqual(1)

    // Smart B-roll insertion
    const brollProp = proposeInsertBroll(p)
    const withBroll = apply(p, brollProp)
    expect(withBroll.tracks.overlay.some((lane) => lane.clips.some((c) => 'assetId' in c && c.assetId === broll.id))).toBe(true)

    // Multi-duration cutdown versions (15s / 30s)
    const cutdowns = generateCutdownVersions(p, [15, 30])
    const withVersions = apply(p, cutdowns)
    expect(withVersions.otherScenes.map((s) => s.name)).toEqual(['15秒精剪版', '30秒精剪版'])

    // Commercial font whitelist enforced in ASS subtitle export
    const ass = subtitleFile(p, main.id, 'ass', 'Microsoft YaHei')
    expect(ass).toContain('Style: Default,OPPO Sans,')
    expect(ass).not.toContain('Microsoft YaHei')
  })

  test('structured VLM/pixel style distillation extracts continuous color, custom caption typography, GPU effects, cameraMove, speedRamp and scores style fidelity', () => {
    const ev: Evidence = readEvidence({
      schemaVersion: 1,
      id: 'ev_vlm_structured',
      title: '结构化视觉蒸馏样片',
      tags: ['柔光', '暖调', '漫画气泡'],
      sourceGroup: 'vid_structured_1',
      source: { platform: '本地', startTicks: 0, endTicks: 10 * SECOND },
      notes: { userNote: '', aiObservation: '', updatedAt: new Date().toISOString() },
      analysisPath: 'evidences/ev_vlm_structured.md',
      extractedAssets: { sfx: [], fx: [], stickers: [] },
      cuts: [2.5 * SECOND, 5 * SECOND, 7.5 * SECOND],
      transitions: [2.5 * SECOND],
      annotations: [
        {
          id: 'a_color',
          atTicks: 0,
          category: 'color',
          technique: '视觉实测调色',
          params: { preset: 'warm', brightness: 0.08, contrast: 1.18, saturation: 1.12, temperature: 0.21, tint: -0.05, vignette: 0.22 },
          note: '像素拟合暖色电影感',
          source: 'ai',
        },
        {
          id: 'a_cap',
          atTicks: 0,
          category: 'text',
          technique: '视觉实测字幕样式',
          params: { size: 68, hexColor: '#f8fafc', keywordColor: '#38bdf8', strokeColor: '#0f172a', strokeWidth: 3, y: 0.36, bubble: 'comic', highlight: true },
          note: '漫画气泡配蓝色高亮关键词',
          source: 'ai',
        },
        {
          id: 'a_vfx',
          atTicks: 2 * SECOND,
          category: 'other',
          technique: '柔光氛围',
          params: { effectType: 'bloom', intensity: 0.72, speed: 1.2, durationMs: 1800 },
          note: '高光段叠加柔光',
          source: 'ai',
        },
        {
          id: 'a_cam',
          atTicks: 3 * SECOND,
          category: 'motion',
          technique: '缓慢推进',
          params: { cameraMove: 'push', strength: 0.9 },
          note: '推进运镜',
          source: 'ai',
        },
        {
          id: 'a_ramp',
          atTicks: 5 * SECOND,
          category: 'pacing',
          technique: '变速卡点',
          params: { speeds: '1,2,0.5,1' },
          note: '音乐节拍曲线变速',
          source: 'ai',
        },
      ],
    })
    const baseManifest = readManifest({
      schemaVersion: 1,
      id: 'structured_style',
      name: '结构化视觉风格',
      version: '1.0.0',
      summary: '',
      revision: 1,
      evidenceIds: [ev.id],
      defaults: { fontFamily: 'OPPO Sans', aspectRatio: '9:16' },
    })
    const prof = distillStyle(baseManifest, '# 结构化视觉风格', [ev])
    const manifest = readManifest({ ...baseManifest, profile: prof })
    expect(prof.rules.some((r) => r.action.type === 'color' && r.action.temperature === 0.21 && r.action.vignette === 0.22)).toBe(true)
    expect(prof.rules.some((r) => r.action.type === 'caption' && r.action.bubble === 'comic' && r.action.keywordColor === '#38bdf8')).toBe(true)
    expect(prof.rules.some((r) => r.action.type === 'videoEffect' && r.action.effect === 'bloom')).toBe(true)
    expect(prof.rules.some((r) => r.action.type === 'cameraMove' && r.action.move === 'push')).toBe(true)
    expect(prof.rules.some((r) => r.action.type === 'speedRamp')).toBe(true)

    const raw = makeVideoAsset('unseen_structured', 16)
    let proj = createProject('结构化风格测试', { width: 1080, height: 1920 })
    const tr: Transcript = {
      assetId: raw.id,
      language: 'zh',
      source: 'WhisperX',
      segments: [
        { start: 0, end: 4 * SECOND, text: '重点来了！这是第一条关键结论！', words: [] },
        { start: 4.2 * SECOND, end: 9 * SECOND, text: '其实核心原理非常重要，注意看细节！', words: [] },
        { start: 9.5 * SECOND, end: 15 * SECOND, text: '最后总结一下核心要点！', words: [] },
      ],
    }
    proj = apply(
      proj,
      patch(proj, '导入', [
        { type: 'addAsset', asset: raw },
        ...insert(proj, raw, 0),
        { type: 'transcript', record: tr },
      ]),
    )

    const beforeFidelity = evaluateStyleFidelity(proj, manifest)
    if (beforeFidelity.overallScore === null) throw Error('预期有可评分的风格规则')
    expect(beforeFidelity.overallScore).toBeLessThan(50)
    expect(beforeFidelity.gaps.length).toBeGreaterThanOrEqual(2)

    const plan = planStyle(proj, manifest)
    const applied = apply(proj, { ...plan, operations: plan.operations.filter((op) => op.type !== 'builtinSound') })
    const all = allClips(applied.tracks)
    expect(all.some((c) => c.kind === 'effect' && c.fx.type === 'bloom')).toBe(true)
    const gradedMain = applied.tracks.main.clips.find((c) => c.kind === 'video' && c.filter)
    expect(gradedMain && gradedMain.kind === 'video' ? gradedMain.filter?.temperature : undefined).toBe(0.21)
    expect(gradedMain && gradedMain.kind === 'video' ? gradedMain.filter?.vignette : undefined).toBe(0.22)
    const styledText = all.find((c) => c.kind === 'text')
    expect(styledText && styledText.kind === 'text' ? styledText.bubble?.template : undefined).toBe('comic')
    expect(styledText && styledText.kind === 'text' ? styledText.transform.y : undefined).toBe(0.36)

    const afterFidelity = evaluateStyleFidelity(applied, manifest)
    expect(afterFidelity.overallScore).toBeGreaterThan(beforeFidelity.overallScore + 25)
    expect(afterFidelity.dimensions.color).toBe(100)
    expect(afterFidelity.dimensions.caption).toBe(100)
  })
})
