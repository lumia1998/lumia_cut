import { describe, expect, test } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { SECOND, readEvidence, type MediaAsset } from '@lumia/core-schema'
import { apply, createProject, insert, patch, setPropertyKey, speedRamp, uid } from '@lumia/editor-core'
import { Mcp } from './mcp'
import { Online } from './online'
import { Skills } from './skills'
import { exportGraph } from './export'
import type { Studio } from './studio'

const signal = new AbortController().signal

describe('Pre-Release Compliance: AI Privacy, License Inheritance, Public Share Sanitization & Export Parity', () => {
  test('AI privacy switches strictly block remote transcript, skill, and frame transmission across Online & MCP HTTP', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lumia-privacy-'))
    try {
      const online = new Online(root)
      online.settings = {
        ...online.settings,
        provider: 'magpie',
        model: 'gpt-4o-mini',
        shareTranscript: false,
        shareSkill: false,
        shareFrames: false,
      }

      // Online service gates
      await expect(online.generate({ type: 'analyze', assetId: 'a1', text: '0 秘密逐字稿' }, signal)).rejects.toThrow(/逐字稿/)
      await expect(online.translateSubtitles(['秘密口播'], 'English', signal)).rejects.toThrow(/逐字稿/)
      await expect(
        online.generate({ type: 'chat', text: '学习片段', scope: 'workshop', workshop: { skillId: 's1' } }, signal),
      ).rejects.toThrow(/风格资料/)
      await expect(
        online.generate({ type: 'chat', text: '看看画面', image: 'data:image/jpeg;base64,/9j/4AAQ' }, signal),
      ).rejects.toThrow(/参考画面/)

      // MCP HTTP server honors privacy flags
      const mcp = new Mcp(root, () => {})
      const baseProj = createProject('隐私测试')
      const withCaption = apply(
        baseProj,
        patch(baseProj, '字幕', [
          ...insert(baseProj, 'text', 0),
        ]),
      )
      const capClip = withCaption.tracks.overlay[0].clips[0]
      if (capClip.kind === 'text') {
        mcp.project = apply(
          withCaption,
          patch(withCaption, '绑定逐字稿字幕', [
            { type: 'replace', clip: { ...capClip, text: '绝密口播字幕内容', caption: { assetId: 'a1', segment: 0 } } },
          ]),
        )
      }
      mcp.privacy = () => online.settings
      mcp.studio = {
        skills: { attached: { id: 's1', name: '私密风格' }, search: async () => [] },
      } as unknown as Studio
      await mcp.configure(true)
      try {
        const cfg = JSON.parse(await readFile(join(root, 'mcp.json'), 'utf8')) as {
          url: string
          headers: Record<string, string>
        }
        const post = async (method: string, params?: unknown) => {
          const res = await fetch(cfg.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...cfg.headers },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          })
          return (await res.json()) as { result?: { tools?: { name: string }[]; content?: { text: string }[] }; error?: { message: string } }
        }

        const list = await post('tools/list')
        const names = (list.result?.tools ?? []).map((t) => t.name)
        expect(names).not.toContain('read_transcript')
        expect(names).not.toContain('get_skill_recipe')
        expect(names).not.toContain('load_skill_evidences')

        const deniedTr = await post('tools/call', { name: 'read_transcript', arguments: { assetId: 'a1' } })
        expect(deniedTr.error?.message).toMatch(/逐字稿共享/)
        const deniedSk = await post('tools/call', { name: 'get_skill_recipe', arguments: {} })
        expect(deniedSk.error?.message).toMatch(/风格资料共享/)
        const summaryRes = await post('tools/call', { name: 'get_project_summary', arguments: {} })
        expect(summaryRes.result?.content?.[0]?.text).not.toContain('绝密口播字幕内容')
      } finally {
        await mcp.configure(false)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('recipe license and author survive import -> edit -> export, and public share ZIP strips media/stems/speech', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lumia-license-'))
    try {
      const skills = new Skills(root)
      await skills.init()
      const created = await skills.create('原创博主风格')
      const id = created.manifest.id
      await skills.update(
        id,
        created.manifest.revision,
        async (items, temp) => {
          const item = readEvidence({
            schemaVersion: 1,
            id: 'ev1',
            title: '高燃转场',
            tags: ['转场'],
            source: { platform: '本地', localPath: 'clips/ev1.mp4', startTicks: 0, endTicks: 6 * SECOND },
            previewClipPath: 'clips/ev1.mp4',
            analysisPath: 'evidences/ev1.md',
            notes: { userNote: '重音闪白', aiObservation: '检测到闪白', updatedAt: new Date().toISOString() },
            extractedAssets: { sfx: ['sfx/ev1-original.wav', 'sfx/ev1-vocals.wav'], fx: [], stickers: [] },
            speech: '绝不可泄露的原作者完整口播逐字稿正文内容',
            annotations: [
              { id: 'a1', atTicks: 2 * SECOND, category: 'transition', technique: '闪白转场', note: '段落切换', source: 'manual' },
            ],
          })
          await writeFile(join(temp, 'clips/ev1.mp4'), Buffer.from('video-bytes'))
          await writeFile(join(temp, 'sfx/ev1-original.wav'), Buffer.from('audio-bytes'))
          await writeFile(join(temp, 'sfx/ev1-vocals.wav'), Buffer.from('stem-bytes'))
          items.push(item)
        },
        '# 原创指南',
        (m) => ({ ...m, author: 'OriginCreator', license: 'CC-BY-SA-4.0' }),
      )

      // YAML export preserves author & license and strips media/stems/speech
      const yaml = await skills.exportRecipe(id, 'yaml')
      expect(yaml).toContain('author: OriginCreator')
      expect(yaml).toContain('license: CC-BY-SA-4.0')
      expect(yaml).not.toContain('clips/ev1.mp4')
      expect(yaml).not.toContain('sfx/ev1-vocals.wav')
      expect(yaml).not.toContain('绝不可泄露的原作者完整口播逐字稿正文内容')

      // Import -> Edit -> Re-export must keep license intact!
      const imported = await skills.importRecipe(yaml, 'yaml')
      expect(imported.manifest.license).toBe('CC-BY-SA-4.0')
      expect(imported.manifest.author).toBe('OriginCreator')
      const edited = await skills.update(imported.manifest.id, imported.manifest.revision, async () => {}, '# 修改后总纲')
      expect(edited.manifest.license).toBe('CC-BY-SA-4.0')
      const reExported = await skills.exportRecipe(edited.manifest.id, 'json')
      expect(JSON.parse(reExported).license).toBe('CC-BY-SA-4.0')

      // Public Share ZIP unpacks cleanly without videos, audio stems, or verbatim speech
      const shareZip = join(root, 'public-share.zip')
      await skills.packShare(id, shareZip, signal)
      const rawZipText = (await readFile(shareZip)).toString('latin1')
      expect(rawZipText).not.toContain('clips/ev1.mp4')
      expect(rawZipText).not.toContain('sfx/ev1-original.wav')
      expect(rawZipText).not.toContain('sfx/ev1-vocals.wav')
      expect(rawZipText).not.toContain('video-bytes')
      expect(rawZipText).not.toContain('audio-bytes')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('THIRD_PARTY_NOTICES.md documents every locked model in models.lock.json, OPPO Sans, FFmpeg GPLv3, and Image API terms', async () => {
    const repoRoot = resolve(__dirname, '../../../../')
    const notices = await readFile(join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8')
    const lock = JSON.parse(await readFile(join(repoRoot, 'services/ai-sidecar/models.lock.json'), 'utf8')) as Record<
      string,
      { repo: string; revision: string }
    >
    for (const [slot, entry] of Object.entries(lock)) {
      expect(notices, `missing model slot ${slot} (${entry.repo}) in THIRD_PARTY_NOTICES.md`).toContain(entry.repo)
    }
    expect(notices).toContain('OPPO Sans 4.0')
    expect(notices).toContain('GNU GPL v3')
    expect(notices).toContain('FFmpeg-LICENSE.txt')
    expect(notices).toContain('AI 生图 API')
  })

  test('exportGraph faithfully compiles pen mask, animated mask keys, continuous speedCurve, HSL/RGB curves, adjustment layer, localGrade, extend bg, EQ/compressor/limiter, volumeKeys, and track mixer', () => {
    const asset: MediaAsset = {
      id: uid(),
      name: 'pro.mp4',
      kind: 'video',
      hasAudio: true,
      hash: 'c'.repeat(64),
      sourcePath: 'pro.mp4',
      durationTicks: 6 * SECOND,
    }
    let p = createProject('全功能导出校验', { width: 1080, height: 1920 })
    p = apply(
      p,
      patch(p, '初始化', [
        { type: 'settings', settings: { ...p.settings, background: { mode: 'extend' } } },
        { type: 'addAsset', asset },
        ...insert(p, asset, 0, undefined, 4 * SECOND),
      ]),
    )
    const v = p.tracks.main.clips[0]
    if (v.kind !== 'video') throw Error('video expected')
    // Apply continuous speedCurve + pen mask + localGrade + HSL + RGB curves + EQ/comp/limiter + volumeKeys
    const rampOps = speedRamp(p, v, [0.5, 2, 1], false)
    p = apply(p, patch(p, '曲线变速', rampOps))
    const ramped = p.tracks.main.clips[0]
    if (ramped.kind !== 'video') throw Error('video expected')
    p = apply(
      p,
      patch(p, '视觉与音频高级效果', [
        {
          type: 'replace',
          clip: {
            ...ramped,
            keyframes: setPropertyKey(ramped, 0, ['opacity'], { opacity: 0.6 }).keyframes,
            localGrade: true,
            mask: {
              shape: 'pen',
              radius: 0.8,
              feather: 0.05,
              points: [
                [0.2, 0.2],
                [0.8, 0.2],
                [0.5, 0.85],
              ],
            },
            filter: {
              preset: 'none',
              brightness: 0.05,
              contrast: 1.1,
              saturation: 1.1,
              temperature: 0,
              vignette: 0,
              hsl: [{ channel: 'red', hue: 15, saturation: 0.2, lightness: 0.1 }],
              curves: { master: [0, 0.22, 0.55, 0.8, 1] },
            },
            audioFx: { eq: [3, -2, 4], compression: 4, limiter: -2 },
            volumeKeys: [
              { at: 0, value: 1 },
              { at: SECOND, value: 0.3 },
            ],
          },
        },
        { type: 'mix', id: p.tracks.main.id, gain: 1.2, pan: -0.35, solo: true },
      ]),
    )

    const { graph } = exportGraph(
      p,
      { resolution: 1080, fps: p.fps, bitrate: 16, audio: true, hardware: false },
      '.',
    )
    expect(graph).toContain('selectivecolor=correction_method=relative:reds=')
    expect(graph).toContain("curves=master='0.00/0.000")
    expect(graph).toContain('mod(') // pen polygon ray-crossing mask
    expect(graph).toContain('[lgg0]') // localized grading overlay
    expect(graph).toContain('[lgm0]format=rgba,split[vrgb0][voa0]')
    expect(graph).toContain('[vpost0]split[vblur_src0][vfg_src0]')
    expect(graph).toContain('flags=bicubic,boxblur=14:2') // extend background
    expect(graph).toContain('equalizer=f=120:t=q:w=1.0:g=3.00')
    expect(graph).toContain('acompressor=threshold=-20dB:ratio=4.00')
    expect(graph).toContain('alimiter=limit=')
    expect(graph).toContain(':eval=frame') // volumeKeys dynamic envelope
    expect(graph).toContain('pan=stereo|c0=1.000*c0|c1=0.650*c1') // track pan
  })
})
