// Минимальное чтение таблицы leveldb (*.ldb) со snappy-сжатием: все записи «ключ+значение» как latin1-текст.
// Хватает, чтобы найти localStorage-ключ браузера; фильтры, мета-блоки и crc не проверяем.

function varint(b: Uint8Array, i: number): [number, number] {
  let v = 0
  for (let s = 0; ; s += 7) {
    const x = b[i++]!
    v += (x & 127) * 2 ** s
    if (x < 128) return [v, i]
  }
}

export function snappy(b: Uint8Array): Uint8Array {
  let [n, i] = varint(b, 0)
  const out = new Uint8Array(n)
  let o = 0
  while (i < b.length) {
    const tag = b[i++]!
    let len: number
    let off: number
    if ((tag & 3) === 0) {
      len = tag >> 2
      if (len >= 60) {
        const k = len - 59
        len = 0
        for (let j = 0; j < k; j++) len |= b[i++]! << (8 * j)
      }
      len++
      out.set(b.subarray(i, i + len), o)
      i += len
      o += len
      continue
    }
    if ((tag & 3) === 1) {
      len = ((tag >> 2) & 7) + 4
      off = ((tag >> 5) << 8) | b[i++]!
    } else if ((tag & 3) === 2) {
      len = (tag >> 2) + 1
      off = b[i]! | (b[i + 1]! << 8)
      i += 2
    } else {
      len = (tag >> 2) + 1
      off = (b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24)) >>> 0
      i += 4
    }
    for (let j = 0; j < len; j++, o++) out[o] = out[o - off]! // копии могут перекрываться — побайтно
  }
  return out
}

function block(b: Uint8Array, off: number, size: number): Uint8Array {
  const raw = b.subarray(off, off + size)
  return b[off + size] === 1 ? snappy(raw) : raw
}

function entries(blk: Uint8Array): { key: Uint8Array; value: Uint8Array }[] {
  const nRestarts = new DataView(blk.buffer, blk.byteOffset, blk.length).getUint32(blk.length - 4, true)
  const end = blk.length - 4 - 4 * nRestarts
  const res: { key: Uint8Array; value: Uint8Array }[] = []
  let key = new Uint8Array(0)
  for (let i = 0; i < end; ) {
    let shared, nonShared, vlen
    ;[shared, i] = varint(blk, i)
    ;[nonShared, i] = varint(blk, i)
    ;[vlen, i] = varint(blk, i)
    const k = new Uint8Array(shared + nonShared)
    k.set(key.subarray(0, shared))
    k.set(blk.subarray(i, i + nonShared), shared)
    key = k
    i += nonShared
    res.push({ key, value: blk.subarray(i, i + vlen) })
    i += vlen
  }
  return res
}

const latin1 = (b: Uint8Array) => {
  let s = ''
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192))
  return s
}

// Записи таблицы по порядку (для одного ключа — сначала самая новая версия), одна на строку.
export function ldbText(b: Uint8Array): string {
  let [, i] = varint(b, b.length - 48) // metaindex
  i = varint(b, i)[1]
  const [ioff, i2] = varint(b, i)
  const [isize] = varint(b, i2)
  return entries(block(b, ioff, isize))
    .flatMap(({ value }) => {
      const [off, j] = varint(value, 0)
      const [size] = varint(value, j)
      return entries(block(b, off, size)).map(e => latin1(e.key) + latin1(e.value))
    })
    .join('\n')
}
