import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BuiltinSfxItem } from '@lumia/core-schema'

const SAMPLE_RATE = 48000

interface SfxDefinition extends BuiltinSfxItem {
  render: (t: number, duration: number, noise: number) => number
}

function lcg(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return (s / 0xffffffff) * 2 - 1
  }
}

const catalog: SfxDefinition[] = [
  {
    id: 'whoosh-fast',
    name: '快速呼啸 Whoosh',
    category: '转场',
    durationSeconds: 0.45,
    license: 'CC0-1.0',
    render: (t, d, n) => {
      const p = t / d
      const env = Math.sin(Math.PI * p) ** 1.6
      const freq = 180 + 1400 * Math.sin(Math.PI * p)
      return env * (0.55 * n + 0.45 * Math.sin(2 * Math.PI * freq * t)) * 0.72
    },
  },
  {
    id: 'whoosh-deep',
    name: '低沉重音转场',
    category: '转场',
    durationSeconds: 0.7,
    license: 'CC0-1.0',
    render: (t, d, n) => {
      const p = t / d
      const env = Math.sin(Math.PI * p) ** 1.3
      const freq = 65 + 260 * (1 - p) * Math.sin(Math.PI * p)
      return env * (0.4 * n + 0.6 * Math.sin(2 * Math.PI * freq * t)) * 0.8
    },
  },
  {
    id: 'pop-bubble',
    name: '气泡弹出 Pop',
    category: '花字',
    durationSeconds: 0.22,
    license: 'CC0-1.0',
    render: (t, d) => {
      const p = t / d
      const env = Math.exp(-12 * p) * Math.min(1, p * 40)
      const freq = 240 + 680 * p
      return env * Math.sin(2 * Math.PI * freq * t) * 0.85
    },
  },
  {
    id: 'ding-chime',
    name: '重点提示叮 Ding',
    category: '提示',
    durationSeconds: 0.9,
    license: 'CC0-1.0',
    render: (t, d) => {
      const p = t / d
      const env = Math.exp(-5.2 * p) * Math.min(1, p * 90)
      return (
        env *
        (0.65 * Math.sin(2 * Math.PI * 1046.5 * t) +
          0.25 * Math.sin(2 * Math.PI * 2093 * t) +
          0.1 * Math.sin(2 * Math.PI * 3136 * t)) *
        0.75
      )
    },
  },
  {
    id: 'boom-impact',
    name: '重低音冲击 Boom',
    category: '卡点',
    durationSeconds: 0.95,
    license: 'CC0-1.0',
    render: (t, d, n) => {
      const p = t / d
      const env = Math.exp(-4.5 * p) * Math.min(1, p * 120)
      const freq = 135 * Math.exp(-5.5 * p) + 38
      const punch = Math.exp(-32 * p) * n * 0.55
      return (env * Math.sin(2 * Math.PI * freq * t) + punch) * 0.88
    },
  },
  {
    id: 'glitch-zap',
    name: '故障电流 Glitch',
    category: '特效',
    durationSeconds: 0.35,
    license: 'CC0-1.0',
    render: (t, d, n) => {
      const p = t / d
      const gate = Math.sin(2 * Math.PI * 34 * t) > -0.2 ? 1 : 0.15
      const env = Math.sin(Math.PI * p) * gate
      const sq = Math.sign(Math.sin(2 * Math.PI * (320 + 900 * ((t * 17) % 1)) * t))
      return env * (0.45 * sq + 0.55 * n) * 0.6
    },
  },
  {
    id: 'click-type',
    name: '清脆按键 Click',
    category: '交互',
    durationSeconds: 0.09,
    license: 'CC0-1.0',
    render: (t, d, n) => {
      const p = t / d
      const env = Math.exp(-26 * p)
      return env * (0.5 * Math.sin(2 * Math.PI * 1850 * t) + 0.5 * n) * 0.85
    },
  },
  {
    id: 'riser-build',
    name: '能量上升 Riser',
    category: '转场',
    durationSeconds: 1.5,
    license: 'CC0-1.0',
    render: (t, d, n) => {
      const p = t / d
      const env = p ** 1.8 * (p > 0.95 ? (1 - p) / 0.05 : 1)
      const freq = 110 * 2 ** (3.2 * p)
      return env * (0.55 * Math.sin(2 * Math.PI * freq * t) + 0.45 * n) * 0.72
    },
  },
  {
    id: 'swipe-card',
    name: '卡片滑入 Swipe',
    category: '花字',
    durationSeconds: 0.28,
    license: 'CC0-1.0',
    render: (t, d, n) => {
      const p = t / d
      const env = Math.sin(Math.PI * p) ** 1.4
      const freq = 420 + 920 * p
      return env * (0.35 * n + 0.65 * Math.sin(2 * Math.PI * freq * t)) * 0.68
    },
  },
  {
    id: 'camera-shutter',
    name: '定格快门 Shutter',
    category: '卡点',
    durationSeconds: 0.18,
    license: 'CC0-1.0',
    render: (t, d, n) => {
      const p = t / d
      const click1 = Math.exp(-65 * p)
      const click2 = p > 0.35 ? Math.exp(-55 * (p - 0.35)) : 0
      return (click1 + 0.75 * click2) * (0.7 * n + 0.3 * Math.sin(2 * Math.PI * 2400 * t)) * 0.85
    },
  },
]

export function listBuiltinSfx(): BuiltinSfxItem[] {
  return catalog.map(({ id, name, category, durationSeconds, license }) => ({
    id,
    name,
    category,
    durationSeconds,
    license,
  }))
}

export function synthesizeSfxWav(sfxId: string): { item: BuiltinSfxItem; wav: Buffer } {
  const def = catalog.find((item) => item.id === sfxId)
  if (!def) throw Error('找不到内置音效 ' + sfxId)
  const frames = Math.max(1, Math.round(def.durationSeconds * SAMPLE_RATE))
  const channels = 2
  const dataSize = frames * channels * 2
  const buffer = Buffer.alloc(44 + dataSize)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write('WAVE', 8)
  buffer.write('fmt ', 12)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(SAMPLE_RATE, 24)
  buffer.writeUInt32LE(SAMPLE_RATE * channels * 2, 28)
  buffer.writeUInt16LE(channels * 2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(dataSize, 40)

  const rand = lcg(sfxId.split('').reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 7))
  let lp = 0
  let offset = 44
  for (let i = 0; i < frames; i++) {
    const t = i / SAMPLE_RATE
    const rawNoise = rand()
    lp = lp * 0.72 + rawNoise * 0.28
    const sample = Math.max(-1, Math.min(1, def.render(t, def.durationSeconds, lp)))
    const pcm = Math.round(sample * 32767)
    buffer.writeInt16LE(pcm, offset)
    buffer.writeInt16LE(pcm, offset + 2)
    offset += 4
  }
  const { id, name, category, durationSeconds, license } = def
  return { item: { id, name, category, durationSeconds, license }, wav: buffer }
}

export async function writeBuiltinSfx(sfxId: string, folder: string) {
  const { item, wav } = synthesizeSfxWav(sfxId)
  await mkdir(folder, { recursive: true })
  const file = join(folder, 'cc0-' + item.id + '.wav')
  await writeFile(file, wav)
  return { item, file }
}
