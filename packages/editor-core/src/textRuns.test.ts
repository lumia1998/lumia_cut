import { expect, test } from 'vitest'
import {
  SECOND, clip, migrateProject, selectedTextRange, textBoundaries, textStyle, truncateText,
  type MediaAsset, type TextClip, type Transcript,
} from '@lumia/core-schema'
import {
  History, apply, batchSubtitleStyle, buildProportionalKaraokeWords, captions, changeTextContent, copyCaptionStyle,
  createProject, editText, editableTexts, importSubtitlesOps, insert, instantiateTemplate, parseBatchCopy, patch,
  removeTranscriptOccurrence, replace, saveSceneTemplate, splitShortCaptions, styleTextRange, subtitleFile,
  subtitleStyle, timedCaption, transcriptCues, uid,
} from './index'

function subtitles(...lines: string[]) {
  const p = createProject()
  const entries = lines.map((text, i) => ({ text, start: i * 3 * SECOND, end: (i + 1) * 3 * SECOND }))
  return apply(p, patch(p, '字幕', importSubtitlesOps(p, entries)))
}

function line(text: string) {
  return editableTexts(subtitles(text))[0]
}

test('overlapping selections preserve independent overrides, merge equal neighbors and clear just the selection', () => {
  const original = line('甲乙丙丁戊')
  const red = styleTextRange(original, { from: 0, to: 3 }, { hexColor: '#dd0022' })
  const sized = styleTextRange(red, { from: 1, to: 4 }, { fontSize: 90, bold: false })
  const both = styleTextRange(sized, { from: 3, to: 5 }, { hexColor: '#dd0022' })
  expect(original.textRuns).toBeUndefined()
  expect(red.textRuns).toEqual([{ from: 0, to: 3, hexColor: '#dd0022' }])
  expect(both.textRuns).toEqual([
    { from: 0, to: 1, hexColor: '#dd0022' },
    { from: 1, to: 4, hexColor: '#dd0022', fontSize: 90, bold: false },
    { from: 4, to: 5, hexColor: '#dd0022' },
  ])
  const cleared = styleTextRange(both, { from: 2, to: 5 })
  expect(cleared.textRuns).toEqual([
    { from: 0, to: 1, hexColor: '#dd0022' },
    { from: 1, to: 2, hexColor: '#dd0022', fontSize: 90, bold: false },
  ])
  expect(styleTextRange(cleared, { from: 0, to: 2 })).toEqual(original)
  expect(styleTextRange(red, { from: 3, to: 3 })).toBe(red)
  expect(styleTextRange(red, { from: -1, to: 15 })).toBe(red)
  expect(styleTextRange(red, { from: 2, to: 5 }, {})).toEqual(red)
  expect(styleTextRange(red, { from: NaN, to: 3 }, { bold: true })).toBe(red)
})

test('partial DOM selections expand to whole graphemes, schema rejects stale or malformed runs', () => {
  const text = 'A👩🏽‍💻e\u0301🇨🇳\r\n文'
  const source = line(text)
  expect(textBoundaries(text)).toEqual([0, 1, 8, 10, 14, 16, 17])
  expect(selectedTextRange(text, 2, 9)).toEqual({ from: 1, to: 10 })
  const styled = styleTextRange(source, { from: 3, to: 6 }, { fontFamily: 'Noto Serif CJK SC', bold: false })
  expect(styled.textRuns).toEqual([{ from: 1, to: 8, fontFamily: 'Noto Serif CJK SC', bold: false }])
  expect(clip.parse(styled)).toEqual(styled)
  expect(clip.parse(source)).toEqual(source)
  for (const textRuns of [
    [{ from: 1, to: 1, bold: true }], [{ from: 1, to: 7, bold: true }], [{ from: 9, to: 10, bold: false }],
    [{ from: 0, to: 18, bold: true }], [{ from: 0, to: 1 }], [{ from: 0, to: 1, fontSize: 241 }],
    [{ from: 0, to: 1, hexColor: 'blue' }], [{ from: 0, to: 1, bold: false, letterSpacing: 1 }],
    [{ from: 0, to: 8, bold: false }, { from: 1, to: 10, fontSize: 16 }],
    [{ from: 8, to: 10, bold: true }, { from: 0, to: 1, fontSize: 16 }],
  ]) {
    expect(clip.safeParse({ ...source, textRuns }).success).toBe(false)
  }
  expect(truncateText('A'.repeat(497) + '👩🏽‍💻')).toBe('A'.repeat(497))
})

test('editing preserves matching prefix and suffix, leaves new graphemes unstyled and retimes words', () => {
  const text = '好👩🏽‍💻e\u0301中'
  const source = timedCaption(styleTextRange(line(text), { from: 0, to: text.length }, { bold: false }), 'type', '#123456')
  expect(source.karaoke?.words.map((w) => w.text)).toEqual(['好', '👩🏽‍💻', 'e\u0301', '中'])
  const edited = editText(source, '好🙂e\u0301中')
  expect(edited.textRuns).toEqual([{ from: 0, to: 1, bold: false }, { from: 3, to: 6, bold: false }])
  expect(edited.karaoke?.words.map((w) => w.text)).toEqual(['好', '🙂', 'e\u0301', '中'])
  expect(editText(edited, '好e\u0301中').textRuns).toEqual([{ from: 0, to: 4, bold: false }])
  expect(editText(edited, '其他内容').textRuns).toBeUndefined()
  expect(editText(edited, '').textRuns).toBeUndefined()
  expect(editText(source, text)).toEqual(source)
  const repeated = styleTextRange(line('哈哈哈'), { from: 1, to: 2 }, { fontSize: 88 })
  expect(changeTextContent(repeated, '哈哈', 0).textRuns).toEqual([{ from: 0, to: 1, fontSize: 88 }])
  expect(changeTextContent(repeated, '哈哈哈哈', 2).textRuns).toEqual([{ from: 2, to: 3, fontSize: 88 }])
  const long = '👩🏽‍💻甲乙丙丁戊己庚辛壬癸'.repeat(29)
  const words = buildProportionalKaraokeWords(long, SECOND)
  expect(words.map((w) => w.text).join('')).toBe(long)
  expect(words.length).toBeLessThanOrEqual(160)
  expect(words.every((w) => w.text.length <= 80 && !w.text.endsWith('\u200d'))).toBe(true)
  expect(buildProportionalKaraokeWords('字'.repeat(200), SECOND)).toHaveLength(100)
})

test('textarea normalization preserves styled words across legacy CRLF line endings', () => {
  const original = styleTextRange(line('甲\r\n乙\r\n丙'), { from: 3, to: 4 }, { bold: false })
  const appended = changeTextContent(original, '甲\n乙\n丙丁', 6)
  expect(appended.textRuns).toEqual([{ from: 2, to: 3, bold: false }])
  expect(editText(original, '新甲\n乙\n丙').textRuns).toEqual([{ from: 3, to: 4, bold: false }])
  expect(original.textRuns).toEqual([{ from: 3, to: 4, bold: false }])
  expect(clip.parse(appended)).toEqual(appended)
})

test('revising a multiline subtitle preserves styled graphemes across LF and CRLF changes', () => {
  const original = styleTextRange(line('甲\nA👩🏽‍💻\n乙'), { from: 2, to: 10 }, { bold: false })
  const revised = editText(original, '甲\r\nA👩🏽‍💻\r\n乙！')
  expect(revised.text).toBe('甲\r\nA👩🏽‍💻\r\n乙！')
  expect(revised.textRuns).toEqual([{ from: 3, to: 11, bold: false }])
  const inserted = changeTextContent(revised, '甲\nAA👩🏽‍💻\n乙！', 3)
  expect(inserted.textRuns).toEqual([{ from: 3, to: 11, bold: false }])
  const removed = changeTextContent(inserted, '甲\nA👩🏽‍💻\n乙！', 2)
  expect(removed.textRuns).toEqual(original.textRuns)
  expect(clip.parse(removed)).toEqual(removed)
})

test('batch copy keeps an intact caption styled when a new label repeats its first letter', () => {
  const p = subtitles('A👩🏽‍💻中文', 'AI')
  const [a, b] = editableTexts(p)
  const styled = styleTextRange(a, { from: 0, to: 8 }, { hexColor: '#ff0000' })
  const acronym = styleTextRange(b, { from: 0, to: 2 }, { bold: false })
  let current = apply(p, patch(p, '选区', [replace(styled), replace(acronym)]))
  for (const { value, fontSize } of [
    { value: 'A组｜A👩🏽‍💻中文（上）', fontSize: 72 },
    { value: 'B组｜A👩🏽‍💻中文（下）', fontSize: 84 },
  ]) {
    const template = saveSceneTemplate(current, '模板')
    const { texts } = parseBatchCopy(editableTexts(current), value + '\tTRAIN')
    const scene = instantiateTemplate(current, template, {}, texts, '批量')
    current = apply(current, patch(current, '套用', [{ type: 'importScene', scene }]))
    current = apply(current, patch(current, '字幕样式', batchSubtitleStyle(current, { fontSize })))
    const [first, second] = editableTexts(current)
    expect(first.text).toBe(value)
    expect([first.fontSize, second.fontSize]).toEqual([fontSize, fontSize])
    expect(first.textRuns, value).toEqual([{ from: 3, to: 11, hexColor: '#ff0000' }])
    expect(second.textRuns).toBeUndefined()
    expect(editText(first, a.text).textRuns).toEqual(styled.textRuns)
  }
  const labelled = editText(acronym, 'AIR｜AI（上）')
  expect(labelled.textRuns).toEqual([{ from: 4, to: 6, bold: false }])
  expect(editText(labelled, 'AI').textRuns).toEqual(acronym.textRuns)
  expect(editText(acronym, '【AI 和 AI】').textRuns).toBeUndefined()
  const partial = styleTextRange(line('💻中文'), { from: 0, to: 2 }, { bold: false })
  expect(editText(partial, '【👩🏽‍💻中文】').textRuns).toBeUndefined()
})

test('changing two labels drops their overrides independently of the styled caption between them', () => {
  const label = styleTextRange(line('A组｜A👩🏽‍💻中文（上）'), { from: 0, to: 1 }, { bold: false })
  const title = styleTextRange(label, { from: 3, to: 11 }, { hexColor: '#ff0000' })
  const styled = styleTextRange(title, { from: 14, to: 15 }, { fontSize: 88 })
  const revised = editText(styled, '第二组｜A👩🏽‍💻中文（下）')
  expect(revised.textRuns).toEqual([{ from: 4, to: 12, hexColor: '#ff0000' }])
  expect(clip.parse(revised)).toEqual(revised)
})

test('the caret identifies an insertion even when it creates another match for the original caption', () => {
  const source = styleTextRange(line('A👩🏽‍💻中文'), { from: 0, to: 8 }, { bold: false })
  const inserted = changeTextContent(source, 'A组｜A👩🏽‍💻中文', 4)
  expect(inserted.textRuns).toEqual([{ from: 0, to: 1, bold: false }, { from: 4, to: 11, bold: false }])
  const replaced = changeTextContent(inserted, 'A组｜A🙂中文', 6)
  expect(replaced.textRuns).toEqual([{ from: 0, to: 1, bold: false }])
})

test('inserting and deleting equal characters can move a style while restoring the same text', () => {
  const source = styleTextRange(line('哈哈'), { from: 0, to: 1 }, { bold: false })
  const inserted = changeTextContent(source, '哈哈哈', 1)
  const shifted = changeTextContent(inserted, '哈哈', 2)
  expect(shifted.text).toBe(source.text)
  expect(shifted.textRuns).toEqual([{ from: 1, to: 2, bold: false }])
  expect(source.textRuns).toEqual([{ from: 0, to: 1, bold: false }])
})

test('saved project, undo, templates and batch copy preserve only ranges belonging to each clip', () => {
  const p = subtitles('原本的字幕', '第二行')
  const [a, b] = editableTexts(p)
  const styled: TextClip = {
    ...styleTextRange(a, { from: 3, to: 5 }, { fontSize: 112, fontFamily: 'LXGW WenKai', hexColor: '#ff0000' }),
    effect: { template: 'pop', version: 1, seed: 1 },
  }
  const history = new History(p)
  const saved = history.commit(patch(p, '选区', [replace(styled)]))
  expect(editableTexts(history.undo())[0].textRuns).toBeUndefined()
  expect(editableTexts(migrateProject(JSON.parse(JSON.stringify(history.redo()))))[0]).toEqual(styled)
  expect(textStyle.parse(subtitleStyle(styled))).not.toHaveProperty('textRuns')
  const copied = apply(saved, patch(saved, '应用样式', copyCaptionStyle(saved, styled, false)))
  expect(editableTexts(copied)[1].textRuns).toBeUndefined()
  const template = saveSceneTemplate(saved, '模板')
  for (const value of ['新字幕', '短', '原本的字幕']) {
    const { texts } = parseBatchCopy([a, b], value + '\t替换')
    const scene = instantiateTemplate(saved, template, {}, texts, '批量')
    const [first, second] = editableTexts({ ...saved, tracks: scene.tracks })
    expect(first.text).toBe(value)
    expect(first.effect).toEqual(styled.effect)
    expect(first.textRuns?.map((r) => value.slice(r.from, r.to))).toEqual(value === '短' ? undefined : ['字幕'])
    expect(second.textRuns).toBeUndefined()
    expect(clip.parse(first)).toEqual(first)
  }
})

test('splitting repeated and emoji subtitles slices styles by source position', () => {
  const p = subtitles('同同同同 👨‍👧e\u0301')
  const styled = styleTextRange(editableTexts(p)[0], { from: 2, to: 6 }, { hexColor: '#ff2222' })
  const source = apply(p, patch(p, '选区', [replace(styled)]))
  const chunks = editableTexts(apply(source, patch(source, '拆句', splitShortCaptions(source, 2))))
  expect(chunks.map((c) => c.text)).toEqual(['同同', '同同', '👨‍👧e\u0301'])
  expect(chunks.map((c) => c.textRuns)).toEqual([
    undefined, [{ from: 0, to: 2, hexColor: '#ff2222' }], [{ from: 0, to: 5, hexColor: '#ff2222' }],
  ])
})

function spokenLine(parts: string[]) {
  const media: MediaAsset = {
    id: uid(), name: '录音', sourcePath: 'test.wav', kind: 'audio', durationTicks: parts.length * SECOND,
    hash: '0'.repeat(64), hasAudio: true,
  }
  const record: Transcript = {
    assetId: media.id, source: 'WhisperX', language: 'zh',
    segments: [{
      start: 0, end: media.durationTicks, text: parts.join(''),
      words: parts.map((text, i) => ({ text, start: i * SECOND, end: (i + 1) * SECOND })),
    }],
  }
  const base = { ...createProject(), assets: [media] }
  const p = apply(base, patch(base, '录音', [...insert(base, media, 0), { type: 'transcript', record }]))
  return { project: apply(p, patch(p, '字幕', captions(p, record, [], { karaoke: true }))), record }
}

test('cutting multiple repeated words retains the exact styled source occurrences', () => {
  const { project, record } = spokenLine(['同', '同', '同', '同'])
  const first = styleTextRange(editableTexts(project)[0], { from: 1, to: 2 }, { hexColor: '#ff0000' })
  const last = styleTextRange(first, { from: 3, to: 4 }, { bold: false })
  const styled = apply(project, patch(project, '样式', [replace(last)]))
  const cut = removeTranscriptOccurrence(styled, transcriptCues(styled, record, []), [0, 2])
  const [remaining] = editableTexts(apply(styled, cut))
  expect(remaining.text).toBe('同同')
  expect(remaining.textRuns).toEqual([{ from: 0, to: 1, hexColor: '#ff0000' }, { from: 1, to: 2, bold: false }])
})

test('ASS restores the base style after a local override and keeps one timing tag per spoken word', () => {
  const { project, record } = spokenLine(['甲', 'ABC', '乙'])
  const original = editableTexts(project)[0]
  const styled = styleTextRange(original, { from: 2, to: 4 }, {
    fontFamily: 'LXGW WenKai', bold: false, fontSize: 82, hexColor: '#ff9900',
  })
  const withTiming = apply(project, patch(project, '选区', [replace(styled)]))
  const ass = subtitleFile(withTiming, record.assetId, 'ass', 'OPPO Sans')
  expect(ass.match(/\\kf100/g)).toHaveLength(3)
  expect(ass).toContain('A{\\fs82\\b0\\fnLXGW WenKai\\2c&H0099ff&}BC')
  expect(ass).toContain('{\\fs' + original.fontSize + '\\b1\\fnOPPO Sans\\2c}乙')
  const flat = apply(withTiming, patch(withTiming, '关闭逐字', [replace({ ...styled, karaoke: undefined })]))
  expect(subtitleFile(flat, record.assetId, 'ass', 'OPPO Sans')).toContain('\\1c&H0099ff&}BC')
  expect(subtitleFile(flat, record.assetId, 'srt', 'OPPO Sans')).toContain('甲ABC乙')
})
