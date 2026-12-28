import { expect, test } from 'vitest'
import { mkdir, mkdtemp, open, writeFile, rm, readFile, rename, unlink, stat } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { ZipFile } from 'yazl'
import { readEvidence, readManifest, sourceUrl, studioCommand, SECOND, skillPath } from '@lumia/core-schema'
import { Skills, archiveEntry } from './skills'
import { section, Links, danmakuHeat, linkFailure } from './links'
import { highlights } from './studioMedia'

const clip = Buffer.from('fixture')
const contentHash = createHash('sha256').update(clip).digest('hex')
const sample = (index: number) =>
  readEvidence({
    schemaVersion: 0,
    id: 'clip' + index,
    title: '片段 ' + index,
    source: { platform: '本地', startTicks: 0, endTicks: SECOND * 5 },
    notes: {
      userNote: index === 17 ? '气球爆裂' : '转场',
      aiObservation: '镜头',
      updatedAt: new Date().toISOString(),
    },
    previewClipPath: 'clips/clip' + index + '.mp4',
    analysisPath: 'evidences/clip' + index + '.md',
    contentHash,
  })
const signal = new AbortController().signal

test('restart rolls back a partial commit and isolates a broken manifest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-recovery-'))
  try {
    const s = new Skills(root)
    await s.init()
    const {
      manifest: { id },
    } = await s.create('保留')
    const other = await s.create('损坏')
    await writeFile(join(s.dir(other.manifest.id), 'skill.json'), '{')
    const temp = await mkdtemp(join(root, 'skills', '.update-'))
    await mkdir(join(temp, 'previous'))
    await rename(join(s.dir(id), 'index.json'), join(temp, 'previous', 'index.json'))
    await writeFile(join(s.dir(id), 'index.json'), '[{}]')
    await writeFile(join(s.dir(id), 'clips', 'new.mp4'), clip)
    await writeFile(
      join(temp, 'pending.json'),
      JSON.stringify({
        id,
        files: [
          { path: 'index.json', existed: true },
          { path: 'clips/new.mp4', existed: false },
        ],
      }),
    )
    const restart = new Skills(root)
    await restart.init()
    expect((await restart.list()).map((m) => m.id)).toEqual([id])
    expect((await restart.load(id)).index).toEqual([])
    await expect(stat(join(s.dir(id), 'clips', 'new.mp4'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('30 entries read only matching records and analysis, keep references, and survive ZIP reimport', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-skill-'))
  try {
    const s = new Skills(root)
    await s.init()
    const { manifest } = await s.create('风格')
    const id = manifest.id
    await s.update(
      id,
      1,
      async (items, temp) => {
        for (let i = 0; i < 30; i++) {
          const item = sample(i)
          await writeFile(join(temp, item.previewClipPath!), clip)
          items.push(item)
        }
      },
      '# 自定义总纲',
    )
    const dir = s.dir(id)
    await unlink(join(dir, 'index.json'))
    await s.attach(id)
    await rename(join(dir, 'index.json'), join(dir, 'offline.json'))
    const other = join(dir, 'evidences/clip0.json')
    await rename(other, other + '.offline')
    await rename(join(dir, 'evidences/clip0.md'), other + '.analysis')
    const context = await s.context(id, '气球爆裂')
    expect(context.matches.map((m) => m.id)).toEqual(['clip17'])
    expect(context.citations).toEqual(['[18] 片段 17'])
    expect(context.guide).toContain('自定义总纲')
    expect(context.guide).toContain('气球爆裂')
    await rename(join(dir, 'offline.json'), join(dir, 'index.json'))
    expect((await s.load(id)).index).toHaveLength(30)
    await rename(other + '.offline', other)
    await rename(other + '.analysis', join(dir, 'evidences/clip0.md'))
    await s.attach(id)
    const zip = join(root, 'backup.zip')
    await s.pack(id, zip, signal)
    const copy = await s.unpack(zip, signal)
    expect(copy.manifest.id).not.toBe(id)
    expect(copy.index).toHaveLength(30)
    expect(await readFile(join(s.dir(copy.manifest.id), 'clips/clip0.mp4'))).toEqual(clip)
    const restarted = new Skills(root)
    await restarted.init()
    expect(restarted.attached?.id).toBe(id)
    const results = await Promise.allSettled([
      s.update(id, 2, async () => {}, '一'),
      s.update(id, 2, async () => {}, '二'),
    ])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    await expect(
      s.update(id, 3, async () => {
        throw Error('取消')
      }),
    ).rejects.toThrow(/取消/)
    expect((await s.load(id)).markdown).toBe('一')
    expect((await s.context(id, '气球爆裂')).guide).toContain('一')
    const handle = await open(join(dir, 'clips/clip0.mp4'), 'r')
    try {
      const locked = await s.update(
        id,
        3,
        async (items) => {
          items[0].notes.userNote = '句柄打开时更新'
        },
        '二',
      )
      expect(locked.markdown).toBe('二')
      expect(locked.index[0].note).toBe('句柄打开时更新')
    } finally {
      await handle.close()
    }
    await unlink(zip)
    await rename(dir, join(root, 'skills', '.backup-' + id))
    await restarted.init()
    expect((await restarted.load(id)).index).toHaveLength(30)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

test('skill migrations, bounds and safe paths', () => {
  expect(readManifest({ schemaVersion: 0, id: 'abc', name: '迁移' }).schemaVersion).toBe(1)
  expect(sample(0).schemaVersion).toBe(1)
  expect(() =>
    readManifest({ schemaVersion: 0, id: 'abc', name: '迁移', evidenceIds: ['A', 'a'] }),
  ).toThrow()
  expect(() => readEvidence({ ...sample(0), schemaVersion: 2 })).toThrow()
  expect(() =>
    readEvidence({ ...sample(0), source: { platform: '本地', startTicks: 0, endTicks: SECOND * 16 } }),
  ).toThrow()
  for (const name of [
    '../file',
    'C:/media/a',
    '/absolute',
    'sfx/../x.wav',
    'sfx/CON.wav',
    'sfx/../../item.wav',
    'media.js',
    'sfx\\file.wav',
  ]) {
    expect(skillPath.safeParse(name).success).toBe(false)
    expect(() => archiveEntry('box', name)).toThrow()
  }
  expect(
    studioCommand.safeParse({
      action: 'importRange',
      url: 'file:///x',
      startTicks: 0,
      endTicks: SECOND * 10,
      cookies: false,
    }).success,
  ).toBe(false)
})

test('ZIP import rejects duplicate file names and invalid documents atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-archive-'))
  try {
    const skills = new Skills(root)
    await skills.init()
    const path = join(root, 'bad.zip')
    const zip = new ZipFile()
    zip.addBuffer(clip, 'clips/example.mp4')
    zip.addBuffer(clip, 'clips/Example.mp4')
    const done = pipeline(zip.outputStream, createWriteStream(path))
    zip.end()
    await done
    await expect(skills.unpack(path, signal)).rejects.toThrow(/重复/)
    await writeFile(path, 'invalid')
    await expect(skills.unpack(path, signal)).rejects.toThrow()
    expect(await skills.list()).toEqual([])
    expect((await stat(path)).isFile()).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('link errors use the final reason without leaking raw URLs or confusing cookie hints with login', () => {
  const messages = [
    ['Sign in to confirm you’re not a bot. Use --cookies', '人机验证'],
    ['No supported JavaScript runtime could be found', 'JavaScript 运行环境'],
    ['Sign in to confirm your age', '需要登录'],
    ['private video. Sign in if you have been granted access', '权限限制'],
    ['Video unavailable in your country', '地区不可用'],
    ['cookies.txt does not look like a Netscape format cookies file', '文件格式'],
    ['HTTP Error 429: Too Many Requests', '请求过于频繁'],
    ['HTTP Error 403: Forbidden', '拒绝访问'],
    ['The read operation timed out', '超时'],
    ['Unsupported URL', '提取失败'],
  ]
  for (const [cause, expected] of messages) {
    const message = linkFailure('WARNING: try --cookies\nERROR: ' + cause + ' https://example.org/?privateValue\n')
    expect(message).toContain(expected)
    expect(message).not.toContain('privateValue')
  }
})

test('URL and buffered range stay bounded and unavailable downloader reports the failure', async () => {
  expect(sourceUrl.safeParse('https://www.bilibili.com/video/abc').success).toBe(true)
  expect(sourceUrl.safeParse('javascript:alert(1)').success).toBe(false)
  expect(section(SECOND, SECOND * 8, SECOND * 9)).toMatchObject({
    from: 0,
    until: 9 * SECOND,
    trim: SECOND,
  })
  expect(section(10 * SECOND, 15 * SECOND, 20 * SECOND)).toMatchObject({
    from: 8 * SECOND,
    until: 17 * SECOND,
    trim: 2 * SECOND,
  })
  const links = new Links(() => join(tmpdir(), 'lumia-missing-python.exe'), '.')
  await expect(links.metadata(tmpdir(), 'https://example.invalid', undefined, signal)).rejects.toThrow(
    /本地导入/,
  )
})

test('recommendations combine viewer heat, actual speech and shot boundaries', () => {
  const comments = danmakuHeat('<d p="3.4,1">a</d><d p="4,2">b</d><d p="6.1,1">c</d><d p="88,1">d</d>', 15)
  expect(comments.map((s) => s.value)).toEqual([1, 0.5])
  expect(highlights(15 * SECOND, comments, [])[0]).toEqual({ at: SECOND, reason: '弹幕热度' })
  expect(highlights(30 * SECOND, [], [], undefined, [0, 1], 10 * SECOND, 6 * SECOND)[0].at).toBe(
    11 * SECOND,
  )
  const result = highlights(SECOND * 15, [{ start_time: 4, end_time: 5, value: 0.92 }], [4 * SECOND], {
    assetId: 'a',
    source: 'test',
    language: 'zh',
    segments: [{ start: 4 * SECOND, end: 6 * SECOND, text: '哈哈！', words: [] }],
  })
  expect(result[0]).toEqual({ at: 2 * SECOND, reason: '观看热度 / 语音峰值 / 镜头切换' })
  expect(highlights(6 * SECOND, [], [5 * SECOND])[0].at).toBe(SECOND)
})

test('YAML/JSON copyright-clean recipe round-trip, technique annotations, rename and delete skill', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-recipe-'))
  try {
    const s = new Skills(root)
    await s.init()
    const created = await s.create('目标博主风格')
    const id = created.manifest.id
    await s.update(
      id,
      created.manifest.revision,
      async (items, temp) => {
        const item = sample(1)
        item.annotations = [
          {
            id: 'ann1',
            atTicks: Math.round(2.5 * SECOND),
            category: 'transition',
            technique: 'fade-white',
            note: '重音闪白卡点',
            source: 'manual',
          },
        ]
        await writeFile(join(temp, item.previewClipPath!), clip)
        items.push(item)
      },
      '# 博主剪辑规范\n\n- 每 2 秒切一次镜头并配 Whoosh 音效',
    )
    const renamed = await s.rename(id, 2, '极速快切风')
    expect(renamed.manifest.name).toBe('极速快切风')
    const matched = await s.search(id, 'fade-white', 5)
    expect(matched).toHaveLength(1)

    const yamlText = await s.exportRecipe(id, 'yaml')
    expect(yamlText).toContain('kind: lumia-style-recipe')
    expect(yamlText).toContain('fade-white')
    expect(yamlText).not.toContain('clips/clip1.mp4')

    const importedYaml = await s.importRecipe(yamlText, 'yaml')
    expect(importedYaml.manifest.name).toBe('极速快切风')
    expect(importedYaml.index).toHaveLength(1)
    expect(importedYaml.index[0].previewClipPath).toBeUndefined()
    expect(importedYaml.index[0].annotations[0].technique).toBe('fade-white')

    const jsonText = await s.exportRecipe(importedYaml.manifest.id, 'json')
    const importedJson = await s.importRecipe(jsonText, 'json')
    expect(importedJson.index[0].annotations[0].note).toBe('重音闪白卡点')

    await s.remove(importedJson.manifest.id)
    expect((await s.list()).some((m) => m.id === importedJson.manifest.id)).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
