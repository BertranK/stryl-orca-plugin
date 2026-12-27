import { assert, test } from 'orca/testing'
import {
  BitReader,
  MAX_VP8L_HUFFMAN_GROUPS,
  decodeWebpRgba,
  readWebpDimensions
} from './webpDecoder'

class BitWriter {
  private readonly bytes: number[] = []
  private buf = 0
  private bits = 0

  writeBits(value: number, n: number): void {
    let v = value >>> 0
    for (let i = 0; i < n; i++) {
      this.buf |= (v & 1) << this.bits
      this.bits++
      v >>>= 1
      if (this.bits === 8) {
        this.bytes.push(this.buf)
        this.buf = 0
        this.bits = 0
      }
    }
  }

  finish(): Uint8Array {
    if (this.bits > 0) {
      this.bytes.push(this.buf)
      this.buf = 0
      this.bits = 0
    }
    return Uint8Array.from(this.bytes)
  }
}

function reverseBits(code: number, len: number): number {
  let out = 0
  let v = code
  for (let i = 0; i < len; i++) {
    out = (out << 1) | (v & 1)
    v >>>= 1
  }
  return out
}

function writeAscii(target: Uint8Array, text: string, offset: number): void {
  for (let i = 0; i < text.length; i++) {
    target[offset + i] = text.charCodeAt(i)
  }
}

function makeChunk(tag: string, payload: Uint8Array): Buffer {
  const pad = payload.byteLength & 1
  const out = Buffer.alloc(8 + payload.byteLength + pad)
  writeAscii(out, tag, 0)
  out[4] = payload.byteLength & 0xff
  out[5] = (payload.byteLength >>> 8) & 0xff
  out[6] = (payload.byteLength >>> 16) & 0xff
  out[7] = (payload.byteLength >>> 24) & 0xff
  out.set(payload, 8)
  return out
}

function buildWebpRiff(chunks: Buffer[]): Buffer {
  const bodyLen = 4 + chunks.reduce((sum, c) => sum + c.byteLength, 0)
  const header = Buffer.alloc(12)
  writeAscii(header, 'RIFF', 0)
  header[4] = bodyLen & 0xff
  header[5] = (bodyLen >>> 8) & 0xff
  header[6] = (bodyLen >>> 16) & 0xff
  header[7] = (bodyLen >>> 24) & 0xff
  writeAscii(header, 'WEBP', 8)
  return Buffer.concat([header, ...chunks])
}

function writeChannelPrefixCode(
  bw: BitWriter,
  values: readonly number[]
): (value: number) => void {
  const unique = Array.from(new Set(values)).sort((a, b) => a - b)
  if (unique.length === 1) {
    bw.writeBits(1, 1) // simple code
    bw.writeBits(0, 1) // 1 symbol
    bw.writeBits(1, 1) // 8-bit symbol
    bw.writeBits(unique[0], 8)
    return () => {}
  }
  if (unique.length === 2) {
    const [s0, s1] = unique
    bw.writeBits(1, 1) // simple code
    bw.writeBits(1, 1) // 2 symbols
    bw.writeBits(1, 1) // first symbol is 8-bit
    bw.writeBits(s0, 8)
    bw.writeBits(s1, 8)
    return (v: number) => bw.writeBits(v === s0 ? 0 : 1, 1)
  }
  // Normal uniform 8-bit prefix code over symbols 0..255.
  bw.writeBits(0, 1) // normal code
  bw.writeBits(8, 4) // numCodeLengthCodes = 12 (reaches code length 8 at index 11)
  for (let i = 0; i < 11; i++) bw.writeBits(0, 3)
  bw.writeBits(1, 3) // code length 8 has symbol length 1 (singleSymbol = 8)
  bw.writeBits(1, 1) // useLength = 1
  bw.writeBits(3, 3) // lengthNBits = 8
  bw.writeBits(254, 8) // maxSymbol = 256
  return (v: number) => bw.writeBits(reverseBits(v, 8), 8)
}

function writeVp8lImageStream(
  bw: BitWriter,
  argb: readonly number[],
  isTopLevel: boolean
): void {
  const gs = argb.map((p) => (p >>> 8) & 0xff)
  const rs = argb.map((p) => (p >>> 16) & 0xff)
  const bs = argb.map((p) => p & 0xff)
  const as = argb.map((p) => (p >>> 24) & 0xff)

  bw.writeBits(0, 1) // no color cache
  if (isTopLevel) bw.writeBits(0, 1) // no meta prefix codes

  const encG = writeChannelPrefixCode(bw, gs)
  const encR = writeChannelPrefixCode(bw, rs)
  const encB = writeChannelPrefixCode(bw, bs)
  const encA = writeChannelPrefixCode(bw, as)
  writeChannelPrefixCode(bw, [0]) // distance code (unused)

  for (let i = 0; i < argb.length; i++) {
    encG(gs[i])
    encR(rs[i])
    encB(bs[i])
    encA(as[i])
  }
}

function packArgb(r: number, g: number, b: number, a: number): number {
  return (((a & 0xff) << 24) | ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff)) >>> 0
}

function buildVp8lPayload(
  width: number,
  height: number,
  rgba: readonly number[],
  hasHeader = true,
  extra?: (bw: BitWriter) => readonly number[]
): Uint8Array {
  const bw = new BitWriter()
  if (hasHeader) {
    bw.writeBits(0x2f, 8)
    bw.writeBits(width - 1, 14)
    bw.writeBits(height - 1, 14)
    bw.writeBits(1, 1) // hasAlpha
    bw.writeBits(0, 3) // version
  }
  let argb: number[] = []
  for (let i = 0; i < width * height; i++) {
    argb.push(packArgb(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], rgba[i * 4 + 3]))
  }
  if (extra) {
    argb = Array.from(extra(bw))
  } else {
    bw.writeBits(0, 1) // no transforms
  }
  writeVp8lImageStream(bw, argb, true)
  return bw.finish()
}

function buildVp8xChunk(width: number, height: number, flags: number): Buffer {
  const p = Buffer.alloc(10)
  p[0] = flags
  const wm1 = width - 1
  const hm1 = height - 1
  p[4] = wm1 & 0xff
  p[5] = (wm1 >>> 8) & 0xff
  p[6] = (wm1 >>> 16) & 0xff
  p[7] = hm1 & 0xff
  p[8] = (hm1 >>> 8) & 0xff
  p[9] = (hm1 >>> 16) & 0xff
  return makeChunk('VP8X', p)
}

/** Valid all-B_DC_PRED, all-EOB VP8 keyframe whose BT.601 output is uniform RGB (130, 130, 130). */
function buildMinimalGrayVp8Chunk(width: number, height: number): Buffer {
  const part0Size = 256
  const tokenSize = 64
  const payload = Buffer.alloc(10 + part0Size + tokenSize)
  const tag = (part0Size << 5) | 0 // keyframe bit = 0, version = 0, showFrame = 0
  payload[0] = tag & 0xff
  payload[1] = (tag >>> 8) & 0xff
  payload[2] = (tag >>> 16) & 0xff
  payload[3] = 0x9d
  payload[4] = 0x01
  payload[5] = 0x2a
  payload[6] = width & 0xff
  payload[7] = (width >>> 8) & 0x3f
  payload[8] = height & 0xff
  payload[9] = (height >>> 8) & 0x3f
  return makeChunk('VP8 ', payload)
}

function applyAlphaFilter(alpha: Uint8Array, width: number, height: number, filtering: number): Uint8Array {
  if (filtering === 0) return Uint8Array.from(alpha)
  const out = new Uint8Array(alpha.length)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      let pred = 0
      if (filtering === 1) {
        if (x > 0) pred = alpha[i - 1]
        else if (y > 0) pred = alpha[i - width]
      } else if (filtering === 2) {
        if (y > 0) pred = alpha[i - width]
        else if (x > 0) pred = alpha[i - 1]
      } else if (filtering === 3) {
        if (y === 0) pred = x > 0 ? alpha[i - 1] : 0
        else if (x === 0) pred = alpha[i - width]
        else {
          const sum = alpha[i - 1] + alpha[i - width] - alpha[i - width - 1]
          pred = sum < 0 ? 0 : sum > 255 ? 255 : sum
        }
      }
      out[i] = (alpha[i] - pred) & 0xff
    }
  }
  return out
}

function buildAlphChunk(
  width: number,
  height: number,
  alpha: Uint8Array,
  compression: 0 | 1,
  filtering: 0 | 1 | 2 | 3
): Buffer {
  const filtered = applyAlphaFilter(alpha, width, height, filtering)
  const hdr = Uint8Array.of(compression | (filtering << 2))
  if (compression === 0) {
    return makeChunk('ALPH', Buffer.concat([hdr, filtered]))
  }
  const rgba = new Array<number>(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4 + 1] = filtered[i]
  }
  const stream = buildVp8lPayload(width, height, rgba, false)
  return makeChunk('ALPH', Buffer.concat([hdr, stream]))
}

test('decodeWebpRgba decodes VP8L RGBA with simple and normal prefix codes', () => {
  const rgba = [
    255, 0, 0, 255,
    0, 200, 50, 128,
    10, 20, 240, 255,
    255, 255, 0, 0
  ]
  const webp = buildWebpRiff([makeChunk('VP8L', buildVp8lPayload(2, 2, rgba))])
  assert.deepEqual(readWebpDimensions(webp), { width: 2, height: 2 })
  const decoded = decodeWebpRgba(webp)
  assert.ok(decoded !== null)
  assert.equal(decoded!.width, 2)
  assert.equal(decoded!.height, 2)
  assert.deepEqual(Array.from(decoded!.rgba), rgba)
})

test('decodeWebpRgba decodes VP8L subtract-green and packed palette transforms', () => {
  const targetRgba = [
    120, 50, 200, 255,
    10, 180, 90, 200,
    255, 30, 60, 255,
    0, 0, 0, 0
  ]
  // Subtract-green transform (kind = 2): store r' = r - g, b' = b - g.
  const subtractGreenWebp = buildWebpRiff([
    makeChunk(
      'VP8L',
      buildVp8lPayload(2, 2, targetRgba, true, (bw) => {
        bw.writeBits(1, 1) // transform present
        bw.writeBits(2, 2) // SUBTRACT_GREEN
        bw.writeBits(0, 1) // no more transforms
        const transformed: number[] = []
        for (let i = 0; i < 4; i++) {
          const r = targetRgba[i * 4]
          const g = targetRgba[i * 4 + 1]
          const b = targetRgba[i * 4 + 2]
          const a = targetRgba[i * 4 + 3]
          transformed.push(packArgb((r - g) & 0xff, g, (b - g) & 0xff, a))
        }
        return transformed
      })
    )
  ])
  const sgDecoded = decodeWebpRgba(subtractGreenWebp)
  assert.ok(sgDecoded !== null)
  assert.deepEqual(Array.from(sgDecoded!.rgba), targetRgba)

  // Color-indexing transform (kind = 3) with 2 colors packed at 1 bit per pixel (8 pixels per word).
  const c0 = packArgb(250, 100, 40, 255)
  const c1 = packArgb(20, 190, 220, 180)
  const palDelta1 = packArgb(
    (((c1 >>> 16) & 0xff) - ((c0 >>> 16) & 0xff)) & 0xff,
    (((c1 >>> 8) & 0xff) - ((c0 >>> 8) & 0xff)) & 0xff,
    ((c1 & 0xff) - (c0 & 0xff)) & 0xff,
    (((c1 >>> 24) & 0xff) - ((c0 >>> 24) & 0xff)) & 0xff
  )
  // Row 0 indices: [0, 1, 1, 0] -> packed byte 0b0110 = 6.
  const palBw = new BitWriter()
  palBw.writeBits(0x2f, 8)
  palBw.writeBits(4 - 1, 14)
  palBw.writeBits(1 - 1, 14)
  palBw.writeBits(1, 1)
  palBw.writeBits(0, 3)
  palBw.writeBits(1, 1) // transform present
  palBw.writeBits(3, 2) // COLOR_INDEXING
  palBw.writeBits(1, 8) // 2 colors
  writeVp8lImageStream(palBw, [c0, palDelta1], false)
  palBw.writeBits(0, 1) // no more transforms
  writeVp8lImageStream(palBw, [packArgb(0, 0b0110, 0, 255)], true)
  const palWebp = buildWebpRiff([makeChunk('VP8L', palBw.finish())])

  const palDecoded = decodeWebpRgba(palWebp)
  assert.ok(palDecoded !== null)
  assert.equal(palDecoded!.width, 4)
  assert.equal(palDecoded!.height, 1)
  assert.deepEqual(Array.from(palDecoded!.rgba), [
    250, 100, 40, 255,
    20, 190, 220, 180,
    20, 190, 220, 180,
    250, 100, 40, 255
  ])
})

test('decodeWebpRgba decodes VP8 keyframe with raw and VP8L ALPH across filters 0..3', () => {
  const width = 4
  const height = 4
  const alpha = Uint8Array.from([
    0, 40, 120, 255,
    10, 80, 160, 200,
    20, 100, 180, 220,
    5, 255, 130, 90
  ])
  const vp8 = buildMinimalGrayVp8Chunk(width, height)

  for (const compression of [0, 1] as const) {
    for (const filtering of [0, 1, 2, 3] as const) {
      const webp = buildWebpRiff([
        buildVp8xChunk(width, height, 0x10),
        buildAlphChunk(width, height, alpha, compression, filtering),
        vp8
      ])
      assert.deepEqual(readWebpDimensions(webp), { width, height })
      const decoded = decodeWebpRgba(webp)
      assert.ok(decoded !== null, `decode failed for comp=${compression} filt=${filtering}`)
      for (let i = 0; i < width * height; i++) {
        assert.equal(decoded!.rgba[i * 4], 130)
        assert.equal(decoded!.rgba[i * 4 + 1], 130)
        assert.equal(decoded!.rgba[i * 4 + 2], 130)
        assert.equal(
          decoded!.rgba[i * 4 + 3],
          alpha[i],
          `alpha mismatch at pixel ${i} for comp=${compression} filt=${filtering}`
        )
      }
    }
  }
})

test('decodeWebpRgba and readWebpDimensions reject malformed, truncated, animated, and oversized inputs', () => {
  assert.equal(readWebpDimensions(Buffer.alloc(0)), null)
  assert.equal(decodeWebpRgba(Buffer.from('not-a-webp')), null)

  // Truncated VP8L chunk.
  const valid = buildWebpRiff([makeChunk('VP8L', buildVp8lPayload(1, 1, [10, 20, 30, 255]))])
  assert.equal(decodeWebpRgba(valid.subarray(0, valid.byteLength - 4)), null)

  // Animated flag in VP8X.
  const animFlag = buildWebpRiff([
    buildVp8xChunk(2, 2, 0x02),
    makeChunk('VP8L', buildVp8lPayload(2, 2, new Array<number>(16).fill(255)))
  ])
  assert.equal(readWebpDimensions(animFlag), null)
  assert.equal(decodeWebpRgba(animFlag), null)

  // ANIM chunk present without VP8X flag.
  const animChunk = buildWebpRiff([
    buildVp8xChunk(2, 2, 0x00),
    makeChunk('ANIM', Buffer.alloc(6)),
    makeChunk('VP8L', buildVp8lPayload(2, 2, new Array<number>(16).fill(255)))
  ])
  assert.equal(readWebpDimensions(animChunk), null)
  assert.equal(decodeWebpRgba(animChunk), null)

  // Oversized dimension (> 4096).
  const oversized = buildWebpRiff([buildVp8xChunk(4097, 1, 0x00)])
  assert.equal(readWebpDimensions(oversized), null)
  assert.equal(decodeWebpRgba(oversized), null)
})

function buildVp8lHeader(width: number, height: number, version: number, hasAlpha = 1): Uint8Array {
  const bw = new BitWriter()
  bw.writeBits(0x2f, 8)
  bw.writeBits(width - 1, 14)
  bw.writeBits(height - 1, 14)
  bw.writeBits(hasAlpha, 1)
  bw.writeBits(version, 3)
  return bw.finish()
}

function buildMinimalGrayVp8ChunkWithSizes(
  width: number,
  height: number,
  part0Size: number,
  tokenSize: number
): Buffer {
  const payload = Buffer.alloc(10 + part0Size + tokenSize)
  const tag = (part0Size << 5) | 0
  payload[0] = tag & 0xff
  payload[1] = (tag >>> 8) & 0xff
  payload[2] = (tag >>> 16) & 0xff
  payload[3] = 0x9d
  payload[4] = 0x01
  payload[5] = 0x2a
  payload[6] = width & 0xff
  payload[7] = (width >>> 8) & 0x3f
  payload[8] = height & 0xff
  payload[9] = (height >>> 8) & 0x3f
  return makeChunk('VP8 ', payload)
}

test('decodeWebpRgba rejects VP8L meta prefix group counts above MAX_VP8L_HUFFMAN_GROUPS', () => {
  const bw = new BitWriter()
  bw.writeBits(0x2f, 8)
  bw.writeBits(4 - 1, 14)
  bw.writeBits(4 - 1, 14)
  bw.writeBits(1, 1)
  bw.writeBits(0, 3)
  bw.writeBits(0, 1) // no transforms
  bw.writeBits(0, 1) // no color cache
  bw.writeBits(1, 1) // use meta prefix codes
  bw.writeBits(0, 3) // huffBits = 2 -> 1x1 entropy image for 4x4 image
  // Meta group value is (r << 8) | g = (16 << 8) | 0 = 4096 -> numCodeGroups = 4097.
  assert.equal((16 << 8) + 1, MAX_VP8L_HUFFMAN_GROUPS + 1)
  writeVp8lImageStream(bw, [packArgb(16, 0, 0, 255)], false)
  const webp = buildWebpRiff([makeChunk('VP8L', bw.finish())])
  assert.equal(decodeWebpRgba(webp), null)
})

test('decodeWebpRgba decodes lightweight 2-symbol simple prefix codes including isFirst8Bits=0 and sym0 > sym1', () => {
  const bw = new BitWriter()
  bw.writeBits(0x2f, 8)
  bw.writeBits(2 - 1, 14)
  bw.writeBits(1 - 1, 14)
  bw.writeBits(1, 1)
  bw.writeBits(0, 3)
  bw.writeBits(0, 1) // no transforms
  bw.writeBits(0, 1) // no color cache
  bw.writeBits(0, 1) // no meta prefix codes

  // Green: simple 2-symbol with isFirst8Bits=0 -> sym0=1 (bit 0), sym1=200 (bit 1).
  bw.writeBits(1, 1)
  bw.writeBits(1, 1)
  bw.writeBits(0, 1)
  bw.writeBits(1, 1)
  bw.writeBits(200, 8)
  // Red: simple 2-symbol with sym0 > sym1 -> sym0=240 (bit 0), sym1=10 (bit 1).
  bw.writeBits(1, 1)
  bw.writeBits(1, 1)
  bw.writeBits(1, 1)
  bw.writeBits(240, 8)
  bw.writeBits(10, 8)
  // Blue: single symbol 30.
  writeChannelPrefixCode(bw, [30])
  // Alpha: single symbol 255.
  writeChannelPrefixCode(bw, [255])
  // Distance: single symbol 0.
  writeChannelPrefixCode(bw, [0])

  // Pixel 0: g=bit0(1), r=bit0(240).
  bw.writeBits(0, 1)
  bw.writeBits(0, 1)
  // Pixel 1: g=bit1(200), r=bit1(10).
  bw.writeBits(1, 1)
  bw.writeBits(1, 1)

  const payload = bw.finish()
  const webp = buildWebpRiff([makeChunk('VP8L', payload)])
  const decoded = decodeWebpRgba(webp)
  assert.ok(decoded !== null)
  assert.deepEqual(Array.from(decoded!.rgba), [
    240, 1, 30, 255,
    10, 200, 30, 255
  ])

  // Truncating the last pixel byte must return null on 2-symbol EOF.
  const truncated = buildWebpRiff([makeChunk('VP8L', payload.subarray(0, payload.byteLength - 1))])
  assert.equal(decodeWebpRgba(truncated), null)
})

test('readWebpDimensions and decodeWebpRgba reject VP8X header mismatches and non-zero VP8L versions', () => {
  // Forged VP8X(4096x3900) + VP8L(1x1).
  const forgedVp8l = buildWebpRiff([
    buildVp8xChunk(4096, 3900, 0x10),
    makeChunk('VP8L', buildVp8lPayload(1, 1, [10, 20, 30, 255]))
  ])
  assert.equal(readWebpDimensions(forgedVp8l), null)
  assert.equal(decodeWebpRgba(forgedVp8l), null)

  // Standalone VP8L with non-zero version = 1.
  const badVerStream = Buffer.concat([
    buildVp8lHeader(1, 1, 1),
    buildVp8lPayload(1, 1, [10, 20, 30, 255], false)
  ])
  const badVerStandalone = buildWebpRiff([makeChunk('VP8L', badVerStream)])
  assert.equal(readWebpDimensions(badVerStandalone), null)
  assert.equal(decodeWebpRgba(badVerStandalone), null)

  // VP8X(2x2) + VP8L(2x2, version = 3).
  const badVerExtStream = Buffer.concat([
    buildVp8lHeader(2, 2, 3),
    buildVp8lPayload(2, 2, new Array<number>(16).fill(255), false)
  ])
  const badVerExt = buildWebpRiff([
    buildVp8xChunk(2, 2, 0x10),
    makeChunk('VP8L', badVerExtStream)
  ])
  assert.equal(readWebpDimensions(badVerExt), null)
  assert.equal(decodeWebpRgba(badVerExt), null)

  // Forged VP8X(64x64) + VP8 (4x4).
  const forgedVp8 = buildWebpRiff([
    buildVp8xChunk(64, 64, 0x00),
    buildMinimalGrayVp8Chunk(4, 4)
  ])
  assert.equal(readWebpDimensions(forgedVp8), null)
  assert.equal(decodeWebpRgba(forgedVp8), null)
})

test('BitReader.readBits handles n > 24 and returns -1 on EOF in either low or high half', () => {
  const fourBytes = Uint8Array.from([0x78, 0x56, 0x34, 0x12])
  assert.equal(new BitReader(fourBytes, 0, fourBytes.length).readBits(32), 0x12345678)

  const sample25 = Uint8Array.from([0xff, 0x00, 0xaa, 0x01])
  assert.equal(new BitReader(sample25, 0, sample25.length).readBits(25), 0x01aa00ff)

  // 1 byte: lo (16 bits) hits EOF.
  const oneByte = Uint8Array.from([0xaa])
  assert.equal(new BitReader(oneByte, 0, oneByte.length).readBits(25), -1)

  // 2 bytes: lo succeeds, hi (9 bits) hits EOF.
  const twoBytes = Uint8Array.from([0xaa, 0xbb])
  assert.equal(new BitReader(twoBytes, 0, twoBytes.length).readBits(25), -1)

  // 3 bytes: lo succeeds, hi (9 bits / 16 bits) hits EOF.
  const threeBytes = Uint8Array.from([0xaa, 0xbb, 0xcc])
  assert.equal(new BitReader(threeBytes, 0, threeBytes.length).readBits(25), -1)
  assert.equal(new BitReader(threeBytes, 0, threeBytes.length).readBits(32), -1)
})

test('decodeWebpRgba rejects truncated VP8 partition 0 and token partitions via BoolDecoder EOF', () => {
  // Empty token partition (tokenSize = 0) on 4x4 frame.
  const emptyToken = buildWebpRiff([buildMinimalGrayVp8ChunkWithSizes(4, 4, 256, 0)])
  assert.equal(decodeWebpRgba(emptyToken), null)

  // Truncated token partition (tokenSize = 2) on 64x64 multi-MB frame.
  const shortToken = buildWebpRiff([buildMinimalGrayVp8ChunkWithSizes(64, 64, 256, 2)])
  assert.equal(decodeWebpRgba(shortToken), null)

  // Truncated partition 0 (part0Size = 4, too short to finish frame header and coefProbs).
  const shortPart0 = buildWebpRiff([buildMinimalGrayVp8ChunkWithSizes(4, 4, 4, 64)])
  assert.equal(decodeWebpRgba(shortPart0), null)
})
