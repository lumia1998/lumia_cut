import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import type { CubeLut } from '@lumia/core-schema'

const maxCubeBytes = 128 * 1024 ** 2

export function parseCube(text: string | Buffer): CubeLut {
  const cube: CubeLut = { size: 0, min: [0, 0, 0], max: [1, 1, 1], data: new Float32Array() }
  let offset = 0
  // A 128³ LUT has over two million rows. Decode only the current row, even for a BOM-prefixed file.
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf('\n', start)
    const end = newline < 0 ? text.length : newline
    const raw = typeof text === 'string' ? text.slice(start, end) : text.toString('utf8', start, end)
    start = end + 1
    const line = raw.split('#', 1)[0].trim()
    if (!line || /^TITLE\b/.test(line)) continue
    // Four fields cover a domain declaration, a fifth detects excess data on malformed rows.
    const fields = line.split(/\s+/, 5)
    if (fields[0] === 'LUT_3D_SIZE') {
      const size = Number(fields[1])
      if (cube.size || !Number.isInteger(size) || size < 2 || size > 128) throw Error('3D LUT 尺寸须在 2 到 128 之间')
      cube.size = size
      cube.data = new Float32Array(size ** 3 * 3)
      continue
    }
    const domain = fields[0] === 'DOMAIN_MIN' || fields[0] === 'DOMAIN_MAX'
    const values = fields.slice(domain ? 1 : 0).map(Number)
    if (values.length !== 3 || !values.every(Number.isFinite)) throw Error('请导入标准 RGB 3D .cube 文件')
    if (domain) {
      if (fields[0] === 'DOMAIN_MIN') cube.min = values
      else cube.max = values
    } else {
      if (offset >= cube.data.length) throw Error('3D LUT 数据超出尺寸')
      cube.data.set(values, offset)
      offset += 3
    }
  }
  if (!cube.size || offset !== cube.data.length || cube.min.some((lo, i) => lo >= cube.max[i]))
    throw Error('3D LUT 数据不完整或输入范围无效')
  return cube
}

export async function readCube(path: string, directory: string, signal?: AbortSignal) {
  if (resolve(dirname(path)) !== resolve(join(directory, 'luts')) || extname(path).toLowerCase() !== '.cube')
    throw Error('请在当前工程重新导入 LUT')
  if ((await stat(path)).size > maxCubeBytes) throw Error('3D LUT 文件过大')
  const bytes = await readFile(path, { signal })
  if (bytes.length > maxCubeBytes) throw Error('3D LUT 文件过大')
  return parseCube(bytes)
}

// Nine significant digits round-trip Float32 samples. Even a 128³ table stays below 128 MiB.
export function* cubeChunks({ size, min, max, data }: CubeLut) {
  yield 'LUT_3D_SIZE ' + size + '\nDOMAIN_MIN ' + min.join(' ') + '\nDOMAIN_MAX ' + max.join(' ') + '\n'
  let chunk = ''
  for (let i = 0; i < data.length; i += 3) {
    chunk += data[i].toPrecision(9) + ' ' + data[i + 1].toPrecision(9) + ' ' + data[i + 2].toPrecision(9) + '\n'
    if (chunk.length >= 64 * 1024) {
      yield chunk
      chunk = ''
    }
  }
  if (chunk) yield chunk
}
