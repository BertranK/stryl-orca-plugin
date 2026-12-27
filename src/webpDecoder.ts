// Zero-dependency pure-TypeScript still-image WebP decoder (VP8, VP8L, VP8X + ALPH).
// Bounded in dimensions and pixel count so untrusted files can never exhaust memory or throw.
import {
  AC_QLOOKUP,
  COEFF_BANDS,
  COEFF_UPDATE_PROBS,
  DC_QLOOKUP,
  DCT_CAT_PROBS,
  DEFAULT_COEFF_PROBS,
  KF_BMODE_PROBS,
  KF_UV_MODE_PROBS,
  KF_YMODE_PROBS,
  VP8L_CODE_LENGTH_CODE_ORDER,
  VP8L_DISTANCE_MAP,
  ZIGZAG
} from './webpDecoderTables'

export const MAX_WEBP_DIMENSION = 4096
export const MAX_WEBP_PIXELS = 16_000_000
export const MAX_VP8L_HUFFMAN_GROUPS = 4096

export interface DecodedRgbaImage {
  width: number
  height: number
  rgba: Uint8Array
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  )
}

function fourCc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  )
}

function isValidDims(width: number, height: number): boolean {
  return (
    width >= 1 &&
    height >= 1 &&
    width <= MAX_WEBP_DIMENSION &&
    height <= MAX_WEBP_DIMENSION &&
    width * height <= MAX_WEBP_PIXELS
  )
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v
}

function clampInt(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function toSigned8(v: number): number {
  return (v << 24) >> 24
}

interface ParsedWebpChunks {
  width: number
  height: number
  vp8?: { offset: number; end: number }
  vp8l?: { offset: number; end: number }
  alph?: { offset: number; end: number }
  hasAnimation: boolean
}

function parseWebpChunks(bytes: Uint8Array): ParsedWebpChunks | null {
  if (bytes.byteLength < 20) return null
  if (fourCc(bytes, 0) !== 'RIFF' || fourCc(bytes, 8) !== 'WEBP') return null

  const riffSize = readU32LE(bytes, 4)
  const fileEnd = Math.min(bytes.byteLength, riffSize + 8)
  if (fileEnd < 20) return null

  let pos = 12
  let width = 0
  let height = 0
  let vp8: { offset: number; end: number } | undefined
  let vp8l: { offset: number; end: number } | undefined
  let alph: { offset: number; end: number } | undefined
  let hasAnimation = false

  while (pos + 8 <= fileEnd) {
    const tag = fourCc(bytes, pos)
    const size = readU32LE(bytes, pos + 4)
    const dataStart = pos + 8
    const dataEnd = dataStart + size
    if (dataEnd > fileEnd) return null

    if (tag === 'VP8X') {
      if (size < 10) return null
      const flags = bytes[dataStart]
      if ((flags & 0x02) !== 0) hasAnimation = true
      width = 1 + readU24LE(bytes, dataStart + 4)
      height = 1 + readU24LE(bytes, dataStart + 7)
    } else if (tag === 'ANIM' || tag === 'ANMF') {
      hasAnimation = true
    } else if (tag === 'ALPH') {
      if (!alph) alph = { offset: dataStart, end: dataEnd }
    } else if (tag === 'VP8 ') {
      if (size < 10) return null
      if ((bytes[dataStart] & 1) !== 0) return null
      if (
        bytes[dataStart + 3] !== 0x9d ||
        bytes[dataStart + 4] !== 0x01 ||
        bytes[dataStart + 5] !== 0x2a
      ) {
        return null
      }
      const vp8Width = readU16LE(bytes, dataStart + 6) & 0x3fff
      const vp8Height = readU16LE(bytes, dataStart + 8) & 0x3fff
      if (width === 0) {
        width = vp8Width
        height = vp8Height
      } else if (vp8Width !== width || vp8Height !== height) {
        return null
      }
      if (!vp8) vp8 = { offset: dataStart, end: dataEnd }
    } else if (tag === 'VP8L') {
      if (size < 5 || bytes[dataStart] !== 0x2f) return null
      const bits = readU32LE(bytes, dataStart + 1)
      const vp8lWidth = 1 + (bits & 0x3fff)
      const vp8lHeight = 1 + ((bits >>> 14) & 0x3fff)
      const version = (bits >>> 29) & 7
      if (version !== 0) return null
      if (width === 0) {
        width = vp8lWidth
        height = vp8lHeight
      } else if (vp8lWidth !== width || vp8lHeight !== height) {
        return null
      }
      if (!vp8l) vp8l = { offset: dataStart, end: dataEnd }
    }

    pos = dataEnd + (size & 1)
  }

  if (!isValidDims(width, height)) return null
  return { width, height, vp8, vp8l, alph, hasAnimation }
}

/** Reads dimensions from a WebP header without decoding pixel data. */
export function readWebpDimensions(
  bytes: Uint8Array
): { width: number; height: number } | null {
  const parsed = parseWebpChunks(bytes)
  if (!parsed || parsed.hasAnimation) return null
  return { width: parsed.width, height: parsed.height }
}

// ===========================================================================
// VP8L (Lossless WebP, RFC 9649 §3)
// ===========================================================================

export class BitReader {
  private pos: number
  private readonly end: number
  private buf = 0
  private bits = 0

  constructor(private readonly data: Uint8Array, offset: number, end: number) {
    this.pos = offset
    this.end = end
  }

  private fill(needed: number): void {
    while (this.bits < needed && this.pos < this.end) {
      this.buf = (this.buf | (this.data[this.pos++] << this.bits)) >>> 0
      this.bits += 8
    }
  }

  readBits(n: number): number {
    if (n === 0) return 0
    if (n > 24) {
      const lo = this.readBits(16)
      if (lo < 0) return -1
      const hi = this.readBits(n - 16)
      if (hi < 0) return -1
      return (lo | (hi << 16)) >>> 0
    }
    this.fill(n)
    if (this.bits < n) return -1
    const mask = (1 << n) - 1
    const out = this.buf & mask
    this.buf >>>= n
    this.bits -= n
    return out
  }

  peekBits(n: number): number {
    this.fill(n)
    return this.buf & ((1 << n) - 1)
  }

  dropBits(n: number): void {
    if (this.bits < n) {
      this.bits = -1
      return
    }
    this.buf >>>= n
    this.bits -= n
  }

  get overflow(): boolean {
    return this.bits < 0
  }
}

interface HuffmanTree {
  singleSymbol: number
  pairSym0: number
  pairSym1: number
  maxLen: number
  // Packed lookup: (symbol << 5) | bitLength, or -1 if unused.
  // Used for codes up to TABLE_BITS; longer codes fall back to linear/branch table.
  fast: Int32Array | null
  slowCodes: Uint32Array | null
  slowLens: Uint8Array | null
  slowSyms: Uint16Array | null
}

const HUFF_FAST_BITS = 9
const HUFF_FAST_SIZE = 1 << HUFF_FAST_BITS
const HUFF_MAX_LEN = 15

function reverseBits(code: number, len: number): number {
  let out = 0
  let v = code
  for (let i = 0; i < len; i++) {
    out = (out << 1) | (v & 1)
    v >>>= 1
  }
  return out
}

function buildHuffmanTree(codeLengths: Int32Array, numSymbols: number): HuffmanTree | null {
  const counts = new Int32Array(HUFF_MAX_LEN + 1)
  let nonZero = 0
  let singleSym = 0
  let firstSym = -1
  let secondSym = -1
  let maxLen = 0

  for (let s = 0; s < numSymbols; s++) {
    const len = codeLengths[s]
    if (len < 0 || len > HUFF_MAX_LEN) return null
    if (len > 0) {
      counts[len]++
      nonZero++
      singleSym = s
      if (firstSym < 0) firstSym = s
      else if (secondSym < 0) secondSym = s
      if (len > maxLen) maxLen = len
    }
  }

  if (nonZero === 0) return null
  if (nonZero === 1) {
    return {
      singleSymbol: singleSym,
      pairSym0: -1,
      pairSym1: -1,
      maxLen: 0,
      fast: null,
      slowCodes: null,
      slowLens: null,
      slowSyms: null
    }
  }

  // Validate canonical Kraft sum.
  let left = 1
  for (let len = 1; len <= HUFF_MAX_LEN; len++) {
    left <<= 1
    left -= counts[len]
    if (left < 0) return null
  }
  if (left !== 0) return null

  if (nonZero === 2 && counts[1] === 2) {
    return {
      singleSymbol: -1,
      pairSym0: firstSym,
      pairSym1: secondSym,
      maxLen: 1,
      fast: null,
      slowCodes: null,
      slowLens: null,
      slowSyms: null
    }
  }

  const nextCode = new Int32Array(HUFF_MAX_LEN + 1)
  let code = 0
  for (let bits = 1; bits <= HUFF_MAX_LEN; bits++) {
    code = (code + counts[bits - 1]) << 1
    nextCode[bits] = code
  }

  const fast = new Int32Array(HUFF_FAST_SIZE)
  fast.fill(-1)
  const slowC: number[] = []
  const slowL: number[] = []
  const slowS: number[] = []

  for (let s = 0; s < numSymbols; s++) {
    const len = codeLengths[s]
    if (len === 0) continue
    const canonical = nextCode[len]++
    const rev = reverseBits(canonical, len)
    if (len <= HUFF_FAST_BITS) {
      const packed = (s << 5) | len
      const step = 1 << len
      for (let idx = rev; idx < HUFF_FAST_SIZE; idx += step) {
        fast[idx] = packed
      }
    } else {
      slowC.push(rev)
      slowL.push(len)
      slowS.push(s)
    }
  }

  return {
    singleSymbol: -1,
    pairSym0: -1,
    pairSym1: -1,
    maxLen,
    fast,
    slowCodes: slowC.length > 0 ? Uint32Array.from(slowC) : null,
    slowLens: slowL.length > 0 ? Uint8Array.from(slowL) : null,
    slowSyms: slowS.length > 0 ? Uint16Array.from(slowS) : null
  }
}

function readSymbol(br: BitReader, tree: HuffmanTree): number {
  if (tree.singleSymbol >= 0) return tree.singleSymbol
  if (tree.pairSym0 >= 0) {
    const bit = br.readBits(1)
    return bit < 0 ? -1 : bit === 0 ? tree.pairSym0 : tree.pairSym1
  }
  const fast = tree.fast
  if (!fast) return -1
  const peek = br.peekBits(HUFF_FAST_BITS)
  const entry = fast[peek]
  if (entry !== -1) {
    const len = entry & 31
    br.dropBits(len)
    return br.overflow ? -1 : entry >>> 5
  }
  const slowC = tree.slowCodes
  const slowL = tree.slowLens
  const slowS = tree.slowSyms
  if (!slowC || !slowL || !slowS) return -1
  const full = br.peekBits(tree.maxLen)
  for (let i = 0; i < slowC.length; i++) {
    const len = slowL[i]
    if ((full & ((1 << len) - 1)) === slowC[i]) {
      br.dropBits(len)
      return br.overflow ? -1 : slowS[i]
    }
  }
  return -1
}

function readCodeLengths(
  br: BitReader,
  clTree: HuffmanTree,
  alphabetSize: number,
  maxSymbol: number
): Int32Array | null {
  const lengths = new Int32Array(alphabetSize)
  let symbol = 0
  let prevCodeLen = 8
  let remaining = maxSymbol
  while (symbol < alphabetSize) {
    if (remaining-- === 0) break
    const codeLen = readSymbol(br, clTree)
    if (codeLen < 0) return null
    if (codeLen < 16) {
      lengths[symbol++] = codeLen
      if (codeLen !== 0) prevCodeLen = codeLen
    } else {
      let repeat = 0
      let fillVal = 0
      if (codeLen === 16) {
        const extra = br.readBits(2)
        if (extra < 0) return null
        repeat = 3 + extra
        fillVal = prevCodeLen
      } else if (codeLen === 17) {
        const extra = br.readBits(3)
        if (extra < 0) return null
        repeat = 3 + extra
      } else if (codeLen === 18) {
        const extra = br.readBits(7)
        if (extra < 0) return null
        repeat = 11 + extra
      } else {
        return null
      }
      if (symbol + repeat > alphabetSize) return null
      for (let i = 0; i < repeat; i++) {
        lengths[symbol++] = fillVal
      }
    }
  }
  return lengths
}

function readPrefixCode(br: BitReader, alphabetSize: number): HuffmanTree | null {
  const simple = br.readBits(1)
  if (simple < 0) return null
  if (simple === 1) {
    const numSymbols = br.readBits(1) + 1
    const isFirst8Bits = br.readBits(1)
    if (numSymbols < 1 || isFirst8Bits < 0) return null
    const sym0 = br.readBits(isFirst8Bits ? 8 : 1)
    if (sym0 < 0 || sym0 >= alphabetSize) return null
    if (numSymbols === 1) {
      return {
        singleSymbol: sym0,
        pairSym0: -1,
        pairSym1: -1,
        maxLen: 0,
        fast: null,
        slowCodes: null,
        slowLens: null,
        slowSyms: null
      }
    }
    const sym1 = br.readBits(8)
    if (sym1 < 0 || sym1 >= alphabetSize) return null
    return {
      singleSymbol: -1,
      pairSym0: sym0,
      pairSym1: sym1,
      maxLen: 1,
      fast: null,
      slowCodes: null,
      slowLens: null,
      slowSyms: null
    }
  }

  const numCodeLengthCodes = br.readBits(4) + 4
  if (numCodeLengthCodes < 4 || numCodeLengthCodes > 19) return null
  const clLengths = new Int32Array(19)
  for (let i = 0; i < numCodeLengthCodes; i++) {
    const v = br.readBits(3)
    if (v < 0) return null
    clLengths[VP8L_CODE_LENGTH_CODE_ORDER[i]] = v
  }
  const clTree = buildHuffmanTree(clLengths, 19)
  if (!clTree) return null

  const useLength = br.readBits(1)
  if (useLength < 0) return null
  let maxSymbol = alphabetSize
  if (useLength === 1) {
    const nBitsRaw = br.readBits(3)
    if (nBitsRaw < 0) return null
    const lengthNBits = 2 + 2 * nBitsRaw
    const maxRaw = br.readBits(lengthNBits)
    if (maxRaw < 0) return null
    maxSymbol = 2 + maxRaw
    if (maxSymbol > alphabetSize) return null
  }

  const codeLengths = readCodeLengths(br, clTree, alphabetSize, maxSymbol)
  if (!codeLengths) return null
  return buildHuffmanTree(codeLengths, alphabetSize)
}

function readLz77Value(br: BitReader, prefixCode: number): number {
  if (prefixCode < 4) return prefixCode + 1
  const extraBits = (prefixCode - 2) >> 1
  if (extraBits > 24) return -1
  const offset = (2 + (prefixCode & 1)) << extraBits
  const extra = br.readBits(extraBits)
  if (extra < 0) return -1
  return offset + extra + 1
}

function vp8lDistanceToScanline(distCode: number, xsize: number): number {
  if (distCode <= 0) return 1
  if (distCode > 120) return distCode - 120
  const idx = (distCode - 1) * 2
  const xi = VP8L_DISTANCE_MAP[idx]
  const yi = VP8L_DISTANCE_MAP[idx + 1]
  const dist = xi + yi * xsize
  return dist < 1 ? 1 : dist
}

function addPixels(a: number, b: number): number {
  const aa = (((a >>> 24) & 0xff) + ((b >>> 24) & 0xff)) & 0xff
  const rr = (((a >>> 16) & 0xff) + ((b >>> 16) & 0xff)) & 0xff
  const gg = (((a >>> 8) & 0xff) + ((b >>> 8) & 0xff)) & 0xff
  const bb = ((a & 0xff) + (b & 0xff)) & 0xff
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0
}

function avg2Pixels(a: number, b: number): number {
  return ((((a ^ b) & 0xfefefefe) >>> 1) + (a & b)) >>> 0
}

function clampAddSubtractFull(a: number, b: number, c: number): number {
  const aa = clampByte(((a >>> 24) & 0xff) + ((b >>> 24) & 0xff) - ((c >>> 24) & 0xff))
  const rr = clampByte(((a >>> 16) & 0xff) + ((b >>> 16) & 0xff) - ((c >>> 16) & 0xff))
  const gg = clampByte(((a >>> 8) & 0xff) + ((b >>> 8) & 0xff) - ((c >>> 8) & 0xff))
  const bb = clampByte((a & 0xff) + (b & 0xff) - (c & 0xff))
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0
}

function clampAddSubtractHalf(a: number, b: number): number {
  const aa = clampByte(
    ((a >>> 24) & 0xff) + Math.trunc((((a >>> 24) & 0xff) - ((b >>> 24) & 0xff)) / 2)
  )
  const rr = clampByte(
    ((a >>> 16) & 0xff) + Math.trunc((((a >>> 16) & 0xff) - ((b >>> 16) & 0xff)) / 2)
  )
  const gg = clampByte(
    ((a >>> 8) & 0xff) + Math.trunc((((a >>> 8) & 0xff) - ((b >>> 8) & 0xff)) / 2)
  )
  const bb = clampByte((a & 0xff) + Math.trunc(((a & 0xff) - (b & 0xff)) / 2))
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0
}

function predictorPixel(
  mode: number,
  left: number,
  top: number,
  topLeft: number,
  topRight: number
): number {
  switch (mode) {
    case 0:
      return 0xff000000
    case 1:
      return left
    case 2:
      return top
    case 3:
      return topRight
    case 4:
      return topLeft
    case 5:
      return avg2Pixels(avg2Pixels(left, topRight), top)
    case 6:
      return avg2Pixels(left, topLeft)
    case 7:
      return avg2Pixels(left, top)
    case 8:
      return avg2Pixels(topLeft, top)
    case 9:
      return avg2Pixels(top, topRight)
    case 10:
      return avg2Pixels(avg2Pixels(left, topLeft), avg2Pixels(top, topRight))
    case 11: {
      const pA = ((left >>> 24) & 0xff) + ((top >>> 24) & 0xff) - ((topLeft >>> 24) & 0xff)
      const pR = ((left >>> 16) & 0xff) + ((top >>> 16) & 0xff) - ((topLeft >>> 16) & 0xff)
      const pG = ((left >>> 8) & 0xff) + ((top >>> 8) & 0xff) - ((topLeft >>> 8) & 0xff)
      const pB = (left & 0xff) + (top & 0xff) - (topLeft & 0xff)
      const pLeft =
        Math.abs(pA - ((left >>> 24) & 0xff)) +
        Math.abs(pR - ((left >>> 16) & 0xff)) +
        Math.abs(pG - ((left >>> 8) & 0xff)) +
        Math.abs(pB - (left & 0xff))
      const pTop =
        Math.abs(pA - ((top >>> 24) & 0xff)) +
        Math.abs(pR - ((top >>> 16) & 0xff)) +
        Math.abs(pG - ((top >>> 8) & 0xff)) +
        Math.abs(pB - (top & 0xff))
      return pLeft < pTop ? left : top
    }
    case 12:
      return clampAddSubtractFull(left, top, topLeft)
    case 13:
      return clampAddSubtractHalf(avg2Pixels(left, top), topLeft)
    default:
      return 0xff000000
  }
}

function colorTransformDelta(t: number, c: number): number {
  return (Math.imul(toSigned8(t), toSigned8(c)) >> 5) & 0xff
}

interface Vp8lTransform {
  kind: number
  bits: number
  xsize: number
  ysize: number
  data: Uint32Array
  origWidth: number
  paletteSize: number
}

function subSampleSize(size: number, samplingBits: number): number {
  return (size + (1 << samplingBits) - 1) >> samplingBits
}

function decodeVp8lStream(
  br: BitReader,
  xsize: number,
  ysize: number,
  isTopLevel: boolean
): Uint32Array | null {
  const totalPixels = xsize * ysize
  if (totalPixels <= 0 || totalPixels > MAX_WEBP_PIXELS) return null

  const useCache = br.readBits(1)
  if (useCache < 0) return null
  let cacheBits = 0
  let cache: Uint32Array | null = null
  if (useCache === 1) {
    cacheBits = br.readBits(4)
    if (cacheBits < 1 || cacheBits > 11) return null
    cache = new Uint32Array(1 << cacheBits)
  }

  let huffXsize = xsize
  let huffBits = 0
  let huffImage: Uint32Array | null = null
  let numCodeGroups = 1

  if (isTopLevel) {
    const useMeta = br.readBits(1)
    if (useMeta < 0) return null
    if (useMeta === 1) {
      const bitsRaw = br.readBits(3)
      if (bitsRaw < 0) return null
      huffBits = bitsRaw + 2
      huffXsize = subSampleSize(xsize, huffBits)
      const huffYsize = subSampleSize(ysize, huffBits)
      huffImage = decodeVp8lStream(br, huffXsize, huffYsize, false)
      if (!huffImage) return null
      let maxGroup = 0
      for (let i = 0; i < huffImage.length; i++) {
        const g = (huffImage[i] >>> 8) & 0xffff
        if (g > maxGroup) maxGroup = g
      }
      numCodeGroups = maxGroup + 1
      if (numCodeGroups > MAX_VP8L_HUFFMAN_GROUPS) return null
    }
  }

  const greenAlphabet = 256 + 24 + (cacheBits > 0 ? 1 << cacheBits : 0)
  const groups: Array<[HuffmanTree, HuffmanTree, HuffmanTree, HuffmanTree, HuffmanTree]> = []
  for (let g = 0; g < numCodeGroups; g++) {
    const hG = readPrefixCode(br, greenAlphabet)
    const hR = readPrefixCode(br, 256)
    const hB = readPrefixCode(br, 256)
    const hA = readPrefixCode(br, 256)
    const hD = readPrefixCode(br, 40)
    if (!hG || !hR || !hB || !hA || !hD) return null
    groups.push([hG, hR, hB, hA, hD])
  }

  const pixels = new Uint32Array(totalPixels)
  const cacheShift = 32 - cacheBits
  let huffMask = (1 << huffBits) - 1
  if (huffBits === 0) huffMask = 0

  let x = 0
  let y = 0
  let idx = 0
  let group = groups[0]
  let updateGroup = huffImage !== null

  while (idx < totalPixels) {
    if (huffImage && (updateGroup || (x & huffMask) === 0)) {
      const hOff = (y >> huffBits) * huffXsize + (x >> huffBits)
      group = groups[(huffImage[hOff] >>> 8) & 0xffff]
      if (!group) return null
      updateGroup = false
    }

    const sym = readSymbol(br, group[0])
    if (sym < 0) return null

    if (sym < 256) {
      const r = readSymbol(br, group[1])
      const b = readSymbol(br, group[2])
      const a = readSymbol(br, group[3])
      if (r < 0 || b < 0 || a < 0) return null
      const argb = ((a << 24) | (r << 16) | (sym << 8) | b) >>> 0
      pixels[idx++] = argb
      if (cache) cache[Math.imul(0x1e35a7bd, argb) >>> cacheShift] = argb
      if (++x === xsize) {
        x = 0
        y++
      }
    } else if (sym < 256 + 24) {
      const length = readLz77Value(br, sym - 256)
      if (length <= 0 || idx + length > totalPixels) return null
      const distSym = readSymbol(br, group[4])
      if (distSym < 0) return null
      const distCode = readLz77Value(br, distSym)
      if (distCode <= 0) return null
      const dist = vp8lDistanceToScanline(distCode, xsize)
      if (dist > idx) return null
      for (let i = 0; i < length; i++) {
        const argb = pixels[idx - dist]
        pixels[idx++] = argb
        if (cache) cache[Math.imul(0x1e35a7bd, argb) >>> cacheShift] = argb
        if (++x === xsize) {
          x = 0
          y++
        }
      }
      if (huffImage) updateGroup = true
    } else {
      if (!cache) return null
      const cIdx = sym - (256 + 24)
      if (cIdx >= cache.length) return null
      const argb = cache[cIdx]
      pixels[idx++] = argb
      if (++x === xsize) {
        x = 0
        y++
      }
    }
  }

  return pixels
}

function decodeVp8lPixels(
  bytes: Uint8Array,
  offset: number,
  end: number,
  width: number,
  height: number,
  hasHeader: boolean
): Uint32Array | null {
  let start = offset
  if (hasHeader) {
    if (end - start < 5 || bytes[start] !== 0x2f) return null
    const bits = readU32LE(bytes, start + 1)
    const vp8lWidth = 1 + (bits & 0x3fff)
    const vp8lHeight = 1 + ((bits >>> 14) & 0x3fff)
    const version = (bits >>> 29) & 7
    if (version !== 0 || vp8lWidth !== width || vp8lHeight !== height) return null
    start += 5
  }
  const br = new BitReader(bytes, start, end)
  const transforms: Vp8lTransform[] = []
  let seenMask = 0
  let workW = width
  const workH = height

  for (;;) {
    const hasTransform = br.readBits(1)
    if (hasTransform < 0) return null
    if (hasTransform === 0) break

    const kind = br.readBits(2)
    if (kind < 0 || kind > 3) return null
    if ((seenMask & (1 << kind)) !== 0) return null
    seenMask |= 1 << kind

    if (kind === 0 || kind === 1) {
      const bitsRaw = br.readBits(3)
      if (bitsRaw < 0) return null
      const bits = bitsRaw + 2
      const tx = subSampleSize(workW, bits)
      const ty = subSampleSize(workH, bits)
      const data = decodeVp8lStream(br, tx, ty, false)
      if (!data) return null
      transforms.push({ kind, bits, xsize: tx, ysize: ty, data, origWidth: workW, paletteSize: 0 })
    } else if (kind === 2) {
      transforms.push({
        kind,
        bits: 0,
        xsize: workW,
        ysize: workH,
        data: new Uint32Array(0),
        origWidth: workW,
        paletteSize: 0
      })
    } else {
      const sizeRaw = br.readBits(8)
      if (sizeRaw < 0) return null
      const paletteSize = sizeRaw + 1
      const palette = decodeVp8lStream(br, paletteSize, 1, false)
      if (!palette) return null
      for (let i = 1; i < paletteSize; i++) {
        palette[i] = addPixels(palette[i], palette[i - 1])
      }
      let bits = 0
      if (paletteSize <= 2) bits = 3
      else if (paletteSize <= 4) bits = 2
      else if (paletteSize <= 16) bits = 1
      const origWidth = workW
      workW = subSampleSize(workW, bits)
      transforms.push({
        kind,
        bits,
        xsize: workW,
        ysize: workH,
        data: palette,
        origWidth,
        paletteSize
      })
    }
  }

  let pixels = decodeVp8lStream(br, workW, workH, true)
  if (!pixels) return null

  for (let t = transforms.length - 1; t >= 0; t--) {
    const tr = transforms[t]
    if (tr.kind === 2) {
      for (let i = 0; i < pixels.length; i++) {
        const p = pixels[i]
        const g = (p >>> 8) & 0xff
        const r = (((p >>> 16) & 0xff) + g) & 0xff
        const b = ((p & 0xff) + g) & 0xff
        pixels[i] = ((p & 0xff00ff00) | (r << 16) | b) >>> 0
      }
    } else if (tr.kind === 1) {
      const w = tr.origWidth
      const bits = tr.bits
      for (let y = 0; y < workH; y++) {
        const rowOff = y * w
        const trRow = (y >> bits) * tr.xsize
        for (let x = 0; x < w; x++) {
          const p = pixels[rowOff + x]
          const c = tr.data[trRow + (x >> bits)]
          const gToR = c & 0xff
          const gToB = (c >>> 8) & 0xff
          const rToB = (c >>> 16) & 0xff
          const g = (p >>> 8) & 0xff
          const r = (((p >>> 16) & 0xff) + colorTransformDelta(gToR, g)) & 0xff
          let b = ((p & 0xff) + colorTransformDelta(gToB, g)) & 0xff
          b = (b + colorTransformDelta(rToB, r)) & 0xff
          pixels[rowOff + x] = ((p & 0xff00ff00) | (r << 16) | b) >>> 0
        }
      }
    } else if (tr.kind === 0) {
      const w = tr.origWidth
      const bits = tr.bits
      for (let y = 0; y < workH; y++) {
        const rowOff = y * w
        const trRow = (y >> bits) * tr.xsize
        for (let x = 0; x < w; x++) {
          let pred: number
          if (y === 0) {
            pred = x === 0 ? 0xff000000 : pixels[rowOff + x - 1]
          } else if (x === 0) {
            pred = pixels[rowOff - w]
          } else {
            const mode = (tr.data[trRow + (x >> bits)] >>> 8) & 0xff
            const left = pixels[rowOff + x - 1]
            const top = pixels[rowOff - w + x]
            const topLeft = pixels[rowOff - w + x - 1]
            const topRight = pixels[rowOff - w + x + 1]
            pred = predictorPixel(mode, left, top, topLeft, topRight)
          }
          pixels[rowOff + x] = addPixels(pixels[rowOff + x], pred)
        }
      }
    } else {
      const out = new Uint32Array(tr.origWidth * workH)
      const w = tr.origWidth
      const palette = tr.data
      const palLen = tr.paletteSize
      if (tr.bits === 0) {
        for (let i = 0; i < pixels.length; i++) {
          const k = (pixels[i] >>> 8) & 0xff
          out[i] = k < palLen ? palette[k] : 0
        }
      } else {
        const pixelsPerPacked = 1 << tr.bits
        const bitsPerPixel = 8 >> tr.bits
        const mask = (1 << bitsPerPixel) - 1
        for (let y = 0; y < workH; y++) {
          const inRow = y * tr.xsize
          const outRow = y * w
          for (let x = 0; x < w; x++) {
            const packed = (pixels[inRow + (x >> tr.bits)] >>> 8) & 0xff
            const k = (packed >>> ((x & (pixelsPerPacked - 1)) * bitsPerPixel)) & mask
            out[outRow + x] = k < palLen ? palette[k] : 0
          }
        }
      }
      pixels = out
      workW = w
    }
  }

  return pixels.length === width * height ? pixels : null
}

function argbToRgba(pixels: Uint32Array, width: number, height: number): DecodedRgbaImage {
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < pixels.length; i++) {
    const p = pixels[i]
    const off = i * 4
    rgba[off] = (p >>> 16) & 0xff
    rgba[off + 1] = (p >>> 8) & 0xff
    rgba[off + 2] = p & 0xff
    rgba[off + 3] = (p >>> 24) & 0xff
  }
  return { width, height, rgba }
}

// ===========================================================================
// ALPH chunk (RFC 9649 §2.7.1)
// ===========================================================================

function decodeAlphChunk(
  bytes: Uint8Array,
  offset: number,
  end: number,
  width: number,
  height: number
): Uint8Array | null {
  if (end <= offset) return null
  const header = bytes[offset]
  const compression = header & 3
  const filtering = (header >>> 2) & 3
  const total = width * height

  let alpha: Uint8Array
  if (compression === 0) {
    if (end - (offset + 1) < total) return null
    alpha = bytes.slice(offset + 1, offset + 1 + total)
  } else if (compression === 1) {
    const pixels = decodeVp8lPixels(bytes, offset + 1, end, width, height, false)
    if (!pixels) return null
    alpha = new Uint8Array(total)
    for (let i = 0; i < total; i++) {
      alpha[i] = (pixels[i] >>> 8) & 0xff
    }
  } else {
    return null
  }

  if (filtering === 1) {
    for (let y = 0; y < height; y++) {
      const row = y * width
      if (y > 0) alpha[row] = (alpha[row] + alpha[row - width]) & 0xff
      for (let x = 1; x < width; x++) {
        alpha[row + x] = (alpha[row + x] + alpha[row + x - 1]) & 0xff
      }
    }
  } else if (filtering === 2) {
    for (let x = 1; x < width; x++) {
      alpha[x] = (alpha[x] + alpha[x - 1]) & 0xff
    }
    for (let y = 1; y < height; y++) {
      const row = y * width
      for (let x = 0; x < width; x++) {
        alpha[row + x] = (alpha[row + x] + alpha[row - width + x]) & 0xff
      }
    }
  } else if (filtering === 3) {
    for (let x = 1; x < width; x++) {
      alpha[x] = (alpha[x] + alpha[x - 1]) & 0xff
    }
    for (let y = 1; y < height; y++) {
      const row = y * width
      alpha[row] = (alpha[row] + alpha[row - width]) & 0xff
      for (let x = 1; x < width; x++) {
        const pred = clampByte(
          alpha[row + x - 1] + alpha[row - width + x] - alpha[row - width + x - 1]
        )
        alpha[row + x] = (alpha[row + x] + pred) & 0xff
      }
    }
  }

  return alpha
}

// ===========================================================================
// VP8 Keyframe Decoder (RFC 6386)
// ===========================================================================

class BoolDecoder {
  private pos: number
  private readonly end: number
  private readonly empty: boolean
  private usedWhenEmpty = false
  private overreadBytes = 0
  private range = 255
  private value: number
  private bitsLeft = 0
  private pendingByte = 0

  constructor(private readonly data: Uint8Array, offset: number, end: number) {
    this.pos = offset
    this.end = end
    this.empty = offset >= end
    let b0 = 0
    if (this.pos < this.end) b0 = this.data[this.pos++]
    else this.overreadBytes++
    let b1 = 0
    if (this.pos < this.end) b1 = this.data[this.pos++]
    else this.overreadBytes++
    this.value = (b0 << 8) | b1
  }

  get eof(): boolean {
    return this.usedWhenEmpty || this.overreadBytes > 2
  }

  readBool(prob: number): number {
    if (this.empty) this.usedWhenEmpty = true
    const split = 1 + (((this.range - 1) * prob) >>> 8)
    const bigSplit = split << 8
    let bit: number
    if (this.value >= bigSplit) {
      this.range -= split
      this.value -= bigSplit
      bit = 1
    } else {
      this.range = split
      bit = 0
    }
    while (this.range < 128) {
      this.range <<= 1
      if (this.bitsLeft === 0) {
        let nextByte = 0
        if (this.pos < this.end) nextByte = this.data[this.pos++]
        else this.overreadBytes++
        this.value = ((this.value << 1) | (nextByte >>> 7)) & 0xffff
        this.pendingByte = (nextByte << 1) & 0xff
        this.bitsLeft = 7
      } else {
        this.value = ((this.value << 1) | (this.pendingByte >>> 7)) & 0xffff
        this.pendingByte = (this.pendingByte << 1) & 0xff
        this.bitsLeft--
      }
    }
    return bit
  }

  readLiteral(n: number): number {
    let v = 0
    for (let i = 0; i < n; i++) {
      v = (v << 1) | this.readBool(128)
    }
    return v
  }

  readSignedLiteral(n: number): number {
    const v = this.readLiteral(n)
    return this.readBool(128) ? -v : v
  }
}

const DC_PRED = 0
const V_PRED = 1
const H_PRED = 2
const TM_PRED = 3
const B_PRED = 4

const B_DC_PRED = 0
const B_TM_PRED = 1
const B_VE_PRED = 2
const B_HE_PRED = 3
const B_LD_PRED = 4
const B_RD_PRED = 5
const B_VR_PRED = 6
const B_VL_PRED = 7
const B_HD_PRED = 8
const B_HU_PRED = 9

function readKfYMode(bd: BoolDecoder): number {
  if (!bd.readBool(KF_YMODE_PROBS[0])) return B_PRED
  if (!bd.readBool(KF_YMODE_PROBS[1])) {
    return bd.readBool(KF_YMODE_PROBS[2]) ? V_PRED : DC_PRED
  }
  return bd.readBool(KF_YMODE_PROBS[3]) ? TM_PRED : H_PRED
}

function readKfUvMode(bd: BoolDecoder): number {
  if (!bd.readBool(KF_UV_MODE_PROBS[0])) return DC_PRED
  if (!bd.readBool(KF_UV_MODE_PROBS[1])) return V_PRED
  return bd.readBool(KF_UV_MODE_PROBS[2]) ? TM_PRED : H_PRED
}

function readKfBMode(bd: BoolDecoder, above: number, left: number): number {
  const base = (above * 10 + left) * 9
  if (!bd.readBool(KF_BMODE_PROBS[base + 0])) return B_DC_PRED
  if (!bd.readBool(KF_BMODE_PROBS[base + 1])) return B_TM_PRED
  if (!bd.readBool(KF_BMODE_PROBS[base + 2])) return B_VE_PRED
  if (!bd.readBool(KF_BMODE_PROBS[base + 3])) {
    if (!bd.readBool(KF_BMODE_PROBS[base + 4])) return B_HE_PRED
    return bd.readBool(KF_BMODE_PROBS[base + 5]) ? B_VR_PRED : B_RD_PRED
  }
  if (!bd.readBool(KF_BMODE_PROBS[base + 6])) return B_LD_PRED
  if (!bd.readBool(KF_BMODE_PROBS[base + 7])) return B_VL_PRED
  return bd.readBool(KF_BMODE_PROBS[base + 8]) ? B_HU_PRED : B_HD_PRED
}

function readExtraBits(bd: BoolDecoder, catIdx: number): number {
  const probs = DCT_CAT_PROBS[catIdx]
  let val = 0
  for (let i = 0; i < probs.length; i++) {
    val = (val << 1) | bd.readBool(probs[i])
  }
  return val
}

function iwht4x4(input: Int32Array, output: Int32Array): void {
  const tmp = new Int32Array(16)
  for (let i = 0; i < 4; i++) {
    const a1 = input[i] + input[12 + i]
    const b1 = input[4 + i] + input[8 + i]
    const c1 = input[4 + i] - input[8 + i]
    const d1 = input[i] - input[12 + i]
    tmp[i] = a1 + b1
    tmp[4 + i] = c1 + d1
    tmp[8 + i] = a1 - b1
    tmp[12 + i] = d1 - c1
  }
  for (let i = 0; i < 4; i++) {
    const r = i * 4
    const a1 = tmp[r] + tmp[r + 3]
    const b1 = tmp[r + 1] + tmp[r + 2]
    const c1 = tmp[r + 1] - tmp[r + 2]
    const d1 = tmp[r] - tmp[r + 3]
    const a2 = a1 + b1
    const b2 = c1 + d1
    const c2 = a1 - b1
    const d2 = d1 - c1
    output[r] = (a2 + 3) >> 3
    output[r + 1] = (b2 + 3) >> 3
    output[r + 2] = (c2 + 3) >> 3
    output[r + 3] = (d2 + 3) >> 3
  }
}

const COS_PI8_SQRT2_M1 = 20091
const SIN_PI8_SQRT2 = 35468

function idct4x4(input: Int32Array, dst: Uint8Array, dstOff: number, stride: number): void {
  const tmp = new Int32Array(16)
  for (let i = 0; i < 4; i++) {
    const i0 = input[i]
    const i1 = input[4 + i]
    const i2 = input[8 + i]
    const i3 = input[12 + i]
    const a1 = i0 + i2
    const b1 = i0 - i2
    const c1 = ((i1 * SIN_PI8_SQRT2) >> 16) - (i3 + ((i3 * COS_PI8_SQRT2_M1) >> 16))
    const d1 = i1 + ((i1 * COS_PI8_SQRT2_M1) >> 16) + ((i3 * SIN_PI8_SQRT2) >> 16)
    tmp[i] = a1 + d1
    tmp[12 + i] = a1 - d1
    tmp[4 + i] = b1 + c1
    tmp[8 + i] = b1 - c1
  }
  for (let i = 0; i < 4; i++) {
    const r = i * 4
    const i0 = tmp[r]
    const i1 = tmp[r + 1]
    const i2 = tmp[r + 2]
    const i3 = tmp[r + 3]
    const a1 = i0 + i2
    const b1 = i0 - i2
    const c1 = ((i1 * SIN_PI8_SQRT2) >> 16) - (i3 + ((i3 * COS_PI8_SQRT2_M1) >> 16))
    const d1 = i1 + ((i1 * COS_PI8_SQRT2_M1) >> 16) + ((i3 * SIN_PI8_SQRT2) >> 16)
    const o = dstOff + i * stride
    dst[o] = clampByte(dst[o] + ((a1 + d1 + 4) >> 3))
    dst[o + 1] = clampByte(dst[o + 1] + ((b1 + c1 + 4) >> 3))
    dst[o + 2] = clampByte(dst[o + 2] + ((b1 - c1 + 4) >> 3))
    dst[o + 3] = clampByte(dst[o + 3] + ((a1 - d1 + 4) >> 3))
  }
}

function predictBlockPlane(
  plane: Uint8Array,
  stride: number,
  x: number,
  y: number,
  size: number,
  mode: number
): void {
  const dstOff = y * stride + x
  if (mode === V_PRED) {
    for (let r = 0; r < size; r++) {
      const o = dstOff + r * stride
      for (let c = 0; c < size; c++) {
        plane[o + c] = y > 0 ? plane[dstOff - stride + c] : 127
      }
    }
  } else if (mode === H_PRED) {
    for (let r = 0; r < size; r++) {
      const o = dstOff + r * stride
      const left = x > 0 ? plane[o - 1] : 129
      plane.fill(left, o, o + size)
    }
  } else if (mode === TM_PRED) {
    const topLeft = x > 0 && y > 0 ? plane[dstOff - stride - 1] : y === 0 ? 127 : 129
    for (let r = 0; r < size; r++) {
      const o = dstOff + r * stride
      const left = x > 0 ? plane[o - 1] : 129
      for (let c = 0; c < size; c++) {
        const above = y > 0 ? plane[dstOff - stride + c] : 127
        plane[o + c] = clampByte(left + above - topLeft)
      }
    }
  } else {
    // DC_PRED
    let dc = 128
    if (x > 0 && y > 0) {
      let sum = 0
      for (let i = 0; i < size; i++) {
        sum += plane[dstOff - stride + i] + plane[dstOff + i * stride - 1]
      }
      dc = (sum + size) >> (size === 16 ? 5 : 4)
    } else if (x > 0) {
      let sum = 0
      for (let i = 0; i < size; i++) sum += plane[dstOff + i * stride - 1]
      dc = (sum + (size >> 1)) >> (size === 16 ? 4 : 3)
    } else if (y > 0) {
      let sum = 0
      for (let i = 0; i < size; i++) sum += plane[dstOff - stride + i]
      dc = (sum + (size >> 1)) >> (size === 16 ? 4 : 3)
    }
    for (let r = 0; r < size; r++) {
      plane.fill(dc, dstOff + r * stride, dstOff + r * stride + size)
    }
  }
}

function avg2(a: number, b: number): number {
  return (a + b + 1) >> 1
}

function avg3(a: number, b: number, c: number): number {
  return (a + 2 * b + c + 2) >> 2
}

function predictB4x4(
  yPlane: Uint8Array,
  stride: number,
  x: number,
  y: number,
  mode: number,
  aboveRight: Uint8Array
): void {
  const o = y * stride + x
  const A = new Uint8Array(8)
  const L = new Uint8Array(4)
  for (let i = 0; i < 4; i++) {
    A[i] = y > 0 ? yPlane[o - stride + i] : 127
    A[4 + i] = aboveRight[i]
    L[i] = x > 0 ? yPlane[o + i * stride - 1] : 129
  }
  const P = x > 0 && y > 0 ? yPlane[o - stride - 1] : y === 0 ? 127 : 129
  const write = (r: number, c: number, v: number) => {
    yPlane[o + r * stride + c] = v
  }

  switch (mode) {
    case B_DC_PRED: {
      const dc =
        (A[0] + A[1] + A[2] + A[3] + L[0] + L[1] + L[2] + L[3] + 4) >> 3
      for (let r = 0; r < 4; r++) yPlane.fill(dc, o + r * stride, o + r * stride + 4)
      break
    }
    case B_TM_PRED:
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          write(r, c, clampByte(L[r] + A[c] - P))
        }
      }
      break
    case B_VE_PRED: {
      const v0 = avg3(P, A[0], A[1])
      const v1 = avg3(A[0], A[1], A[2])
      const v2 = avg3(A[1], A[2], A[3])
      const v3 = avg3(A[2], A[3], A[4])
      for (let r = 0; r < 4; r++) {
        write(r, 0, v0)
        write(r, 1, v1)
        write(r, 2, v2)
        write(r, 3, v3)
      }
      break
    }
    case B_HE_PRED: {
      const h0 = avg3(P, L[0], L[1])
      const h1 = avg3(L[0], L[1], L[2])
      const h2 = avg3(L[1], L[2], L[3])
      const h3 = avg3(L[2], L[3], L[3])
      yPlane.fill(h0, o, o + 4)
      yPlane.fill(h1, o + stride, o + stride + 4)
      yPlane.fill(h2, o + 2 * stride, o + 2 * stride + 4)
      yPlane.fill(h3, o + 3 * stride, o + 3 * stride + 4)
      break
    }
    case B_LD_PRED:
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          write(
            r,
            c,
            r === 3 && c === 3
              ? avg3(A[6], A[7], A[7])
              : avg3(A[r + c], A[r + c + 1], A[r + c + 2])
          )
        }
      }
      break
    case B_RD_PRED: {
      const pp = [L[3], L[2], L[1], L[0], P, A[0], A[1], A[2], A[3]]
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          const k = 4 + c - r
          write(r, c, avg3(pp[k - 1], pp[k], pp[k + 1]))
        }
      }
      break
    }
    case B_VR_PRED: {
      const pp = [L[3], L[2], L[1], L[0], P, A[0], A[1], A[2], A[3]]
      write(0, 0, avg2(pp[4], pp[5]))
      write(0, 1, avg2(pp[5], pp[6]))
      write(0, 2, avg2(pp[6], pp[7]))
      write(0, 3, avg2(pp[7], pp[8]))
      write(1, 0, avg3(pp[3], pp[4], pp[5]))
      write(1, 1, avg3(pp[4], pp[5], pp[6]))
      write(1, 2, avg3(pp[5], pp[6], pp[7]))
      write(1, 3, avg3(pp[6], pp[7], pp[8]))
      write(2, 0, avg3(pp[2], pp[3], pp[4]))
      write(2, 1, avg2(pp[4], pp[5]))
      write(2, 2, avg2(pp[5], pp[6]))
      write(2, 3, avg2(pp[6], pp[7]))
      write(3, 0, avg3(pp[1], pp[2], pp[3]))
      write(3, 1, avg3(pp[3], pp[4], pp[5]))
      write(3, 2, avg3(pp[4], pp[5], pp[6]))
      write(3, 3, avg3(pp[5], pp[6], pp[7]))
      break
    }
    case B_VL_PRED:
      write(0, 0, avg2(A[0], A[1]))
      write(0, 1, avg2(A[1], A[2]))
      write(0, 2, avg2(A[2], A[3]))
      write(0, 3, avg2(A[3], A[4]))
      write(1, 0, avg3(A[0], A[1], A[2]))
      write(1, 1, avg3(A[1], A[2], A[3]))
      write(1, 2, avg3(A[2], A[3], A[4]))
      write(1, 3, avg3(A[3], A[4], A[5]))
      write(2, 0, avg2(A[1], A[2]))
      write(2, 1, avg2(A[2], A[3]))
      write(2, 2, avg2(A[3], A[4]))
      write(2, 3, avg3(A[4], A[5], A[6]))
      write(3, 0, avg3(A[1], A[2], A[3]))
      write(3, 1, avg3(A[2], A[3], A[4]))
      write(3, 2, avg3(A[3], A[4], A[5]))
      write(3, 3, avg3(A[5], A[6], A[7]))
      break
    case B_HD_PRED: {
      const pp = [L[3], L[2], L[1], L[0], P, A[0], A[1], A[2], A[3]]
      write(0, 0, avg2(pp[3], pp[4]))
      write(0, 1, avg3(pp[3], pp[4], pp[5]))
      write(0, 2, avg3(pp[4], pp[5], pp[6]))
      write(0, 3, avg3(pp[5], pp[6], pp[7]))
      write(1, 0, avg2(pp[2], pp[3]))
      write(1, 1, avg3(pp[2], pp[3], pp[4]))
      write(1, 2, avg2(pp[3], pp[4]))
      write(1, 3, avg3(pp[3], pp[4], pp[5]))
      write(2, 0, avg2(pp[1], pp[2]))
      write(2, 1, avg3(pp[1], pp[2], pp[3]))
      write(2, 2, avg2(pp[2], pp[3]))
      write(2, 3, avg3(pp[2], pp[3], pp[4]))
      write(3, 0, avg2(pp[0], pp[1]))
      write(3, 1, avg3(pp[0], pp[1], pp[2]))
      write(3, 2, avg2(pp[1], pp[2]))
      write(3, 3, avg3(pp[1], pp[2], pp[3]))
      break
    }
    case B_HU_PRED:
      write(0, 0, avg2(L[0], L[1]))
      write(0, 1, avg3(L[0], L[1], L[2]))
      write(0, 2, avg2(L[1], L[2]))
      write(0, 3, avg3(L[1], L[2], L[3]))
      write(1, 0, avg2(L[1], L[2]))
      write(1, 1, avg3(L[1], L[2], L[3]))
      write(1, 2, avg2(L[2], L[3]))
      write(1, 3, avg3(L[2], L[3], L[3]))
      write(2, 0, avg2(L[2], L[3]))
      write(2, 1, avg3(L[2], L[3], L[3]))
      write(2, 2, L[3])
      write(2, 3, L[3])
      write(3, 0, L[3])
      write(3, 1, L[3])
      write(3, 2, L[3])
      write(3, 3, L[3])
      break
  }
}

function signedClamp8(v: number): number {
  return v < -128 ? -128 : v > 127 ? 127 : v
}

function commonAdjust(
  plane: Uint8Array,
  idx: number,
  step: number,
  useOuterTaps: boolean
): void {
  const p1 = plane[idx - 2 * step]
  const p0 = plane[idx - step]
  const q0 = plane[idx]
  const q1 = plane[idx + step]
  let a = signedClamp8(
    (useOuterTaps ? signedClamp8(p1 - q1) : 0) + 3 * (q0 - p0)
  )
  const b = (signedClamp8(a + 3) >> 3)
  a = (signedClamp8(a + 4) >> 3)
  plane[idx] = clampByte(q0 - a)
  plane[idx - step] = clampByte(p0 + b)
}

function simpleSegment(plane: Uint8Array, idx: number, step: number, flimit: number): boolean {
  const p1 = plane[idx - 2 * step]
  const p0 = plane[idx - step]
  const q0 = plane[idx]
  const q1 = plane[idx + step]
  return 2 * Math.abs(p0 - q0) + (Math.abs(p1 - q1) >> 1) <= flimit
}

function filterThreshold(
  plane: Uint8Array,
  idx: number,
  step: number,
  interiorLimit: number,
  edgeLimit: number
): boolean {
  const p3 = plane[idx - 4 * step]
  const p2 = plane[idx - 3 * step]
  const p1 = plane[idx - 2 * step]
  const p0 = plane[idx - step]
  const q0 = plane[idx]
  const q1 = plane[idx + step]
  const q2 = plane[idx + 2 * step]
  const q3 = plane[idx + 3 * step]
  return (
    2 * Math.abs(p0 - q0) + (Math.abs(p1 - q1) >> 1) <= edgeLimit &&
    Math.abs(p3 - p2) <= interiorLimit &&
    Math.abs(p2 - p1) <= interiorLimit &&
    Math.abs(p1 - p0) <= interiorLimit &&
    Math.abs(q3 - q2) <= interiorLimit &&
    Math.abs(q2 - q1) <= interiorLimit &&
    Math.abs(q1 - q0) <= interiorLimit
  )
}

function isHev(plane: Uint8Array, idx: number, step: number, thresh: number): boolean {
  return (
    Math.abs(plane[idx - 2 * step] - plane[idx - step]) > thresh ||
    Math.abs(plane[idx + step] - plane[idx]) > thresh
  )
}

function filterMbEdge(
  plane: Uint8Array,
  idx: number,
  step: number,
  interiorLimit: number,
  edgeLimit: number,
  hevThresh: number
): void {
  if (!filterThreshold(plane, idx, step, interiorLimit, edgeLimit)) return
  if (isHev(plane, idx, step, hevThresh)) {
    commonAdjust(plane, idx, step, true)
    return
  }
  const p2 = plane[idx - 3 * step]
  const p1 = plane[idx - 2 * step]
  const p0 = plane[idx - step]
  const q0 = plane[idx]
  const q1 = plane[idx + step]
  const q2 = plane[idx + 2 * step]
  const w = signedClamp8(signedClamp8(p1 - q1) + 3 * (q0 - p0))
  let a = (27 * w + 63) >> 7
  plane[idx] = clampByte(q0 - a)
  plane[idx - step] = clampByte(p0 + a)
  a = (18 * w + 63) >> 7
  plane[idx + step] = clampByte(q1 - a)
  plane[idx - 2 * step] = clampByte(p1 + a)
  a = (9 * w + 63) >> 7
  plane[idx + 2 * step] = clampByte(q2 - a)
  plane[idx - 3 * step] = clampByte(p2 + a)
}

function filterSubEdge(
  plane: Uint8Array,
  idx: number,
  step: number,
  interiorLimit: number,
  edgeLimit: number,
  hevThresh: number
): void {
  if (!filterThreshold(plane, idx, step, interiorLimit, edgeLimit)) return
  const hev = isHev(plane, idx, step, hevThresh)
  const p1 = plane[idx - 2 * step]
  const p0 = plane[idx - step]
  const q0 = plane[idx]
  const q1 = plane[idx + step]
  let a = signedClamp8((hev ? signedClamp8(p1 - q1) : 0) + 3 * (q0 - p0))
  const a1 = signedClamp8(a + 4) >> 3
  const a2 = signedClamp8(a + 3) >> 3
  plane[idx] = clampByte(q0 - a1)
  plane[idx - step] = clampByte(p0 + a2)
  if (!hev) {
    a = (a1 + 1) >> 1
    plane[idx + step] = clampByte(q1 - a)
    plane[idx - 2 * step] = clampByte(p1 + a)
  }
}

interface SegmentParams {
  yDc: number
  yAc: number
  y2Dc: number
  y2Ac: number
  uvDc: number
  uvAc: number
  filterLevel: number
  bFilterLevel: number
}

function decodeVp8Keyframe(
  bytes: Uint8Array,
  offset: number,
  end: number,
  expectedWidth: number,
  expectedHeight: number
): DecodedRgbaImage | null {
  if (end - offset < 10) return null
  const tag = readU24LE(bytes, offset)
  if ((tag & 1) !== 0) return null // must be keyframe
  const firstPartSize = tag >>> 5
  if (
    bytes[offset + 3] !== 0x9d ||
    bytes[offset + 4] !== 0x01 ||
    bytes[offset + 5] !== 0x2a
  ) {
    return null
  }
  const width = readU16LE(bytes, offset + 6) & 0x3fff
  const height = readU16LE(bytes, offset + 8) & 0x3fff
  if (width !== expectedWidth || height !== expectedHeight || !isValidDims(width, height)) {
    return null
  }

  const part0Start = offset + 10
  const part0End = part0Start + firstPartSize
  if (part0End > end) return null

  const bd = new BoolDecoder(bytes, part0Start, part0End)
  bd.readLiteral(1) // colorSpace
  bd.readLiteral(1) // clampType

  // Segmentation
  const segEnabled = bd.readBool(128)
  let segUpdateMap = 0
  let segAbsDelta = 0
  const segQuant = [0, 0, 0, 0]
  const segFilter = [0, 0, 0, 0]
  const segProbs = [255, 255, 255]
  if (segEnabled) {
    segUpdateMap = bd.readBool(128)
    const segUpdateData = bd.readBool(128)
    if (segUpdateData) {
      segAbsDelta = bd.readBool(128)
      for (let i = 0; i < 4; i++) {
        if (bd.readBool(128)) segQuant[i] = bd.readSignedLiteral(7)
      }
      for (let i = 0; i < 4; i++) {
        if (bd.readBool(128)) segFilter[i] = bd.readSignedLiteral(6)
      }
    }
    if (segUpdateMap) {
      for (let i = 0; i < 3; i++) {
        segProbs[i] = bd.readBool(128) ? bd.readLiteral(8) : 255
      }
    }
  }

  // Loop filter
  const filterType = bd.readBool(128)
  const baseFilterLevel = bd.readLiteral(6)
  const sharpnessLevel = bd.readLiteral(3)
  const loopFilterDeltaEnabled = bd.readBool(128)
  let refDelta0 = 0
  let modeDelta0 = 0
  if (loopFilterDeltaEnabled && bd.readBool(128)) {
    for (let i = 0; i < 4; i++) {
      if (bd.readBool(128)) {
        const d = bd.readSignedLiteral(6)
        if (i === 0) refDelta0 = d
      }
    }
    for (let i = 0; i < 4; i++) {
      if (bd.readBool(128)) {
        const d = bd.readSignedLiteral(6)
        if (i === 0) modeDelta0 = d
      }
    }
  }

  // Token partitions
  const log2Partitions = bd.readLiteral(2)
  const numPartitions = 1 << log2Partitions
  const tokenDecoders: BoolDecoder[] = []
  let tokCursor = part0End
  if (numPartitions > 1) {
    const sizesLen = (numPartitions - 1) * 3
    if (tokCursor + sizesLen > end) return null
    let pStart = tokCursor + sizesLen
    for (let i = 0; i < numPartitions - 1; i++) {
      const pSize = readU24LE(bytes, tokCursor + i * 3)
      if (pStart + pSize > end) return null
      tokenDecoders.push(new BoolDecoder(bytes, pStart, pStart + pSize))
      pStart += pSize
    }
    tokenDecoders.push(new BoolDecoder(bytes, pStart, end))
  } else {
    tokenDecoders.push(new BoolDecoder(bytes, tokCursor, end))
  }

  // Quantizer indices
  const yAcQi = bd.readLiteral(7)
  const yDcDelta = bd.readBool(128) ? bd.readSignedLiteral(4) : 0
  const y2DcDelta = bd.readBool(128) ? bd.readSignedLiteral(4) : 0
  const y2AcDelta = bd.readBool(128) ? bd.readSignedLiteral(4) : 0
  const uvDcDelta = bd.readBool(128) ? bd.readSignedLiteral(4) : 0
  const uvAcDelta = bd.readBool(128) ? bd.readSignedLiteral(4) : 0
  bd.readBool(128) // refreshEntropyProbs

  const segParams: SegmentParams[] = []
  for (let s = 0; s < 4; s++) {
    let q = yAcQi
    let fl = baseFilterLevel
    if (segEnabled) {
      q = segAbsDelta ? segQuant[s] : yAcQi + segQuant[s]
      fl = segAbsDelta ? segFilter[s] : baseFilterLevel + segFilter[s]
    }
    q = clampInt(q, 0, 127)
    fl = clampInt(fl, 0, 63)
    const flInt = loopFilterDeltaEnabled ? clampInt(fl + refDelta0, 0, 63) : fl
    const flB = loopFilterDeltaEnabled ? clampInt(fl + refDelta0 + modeDelta0, 0, 63) : fl
    const y2AcRaw = Math.floor((AC_QLOOKUP[clampInt(q + y2AcDelta, 0, 127)] * 155) / 100)
    segParams.push({
      yDc: DC_QLOOKUP[clampInt(q + yDcDelta, 0, 127)],
      yAc: AC_QLOOKUP[q],
      y2Dc: DC_QLOOKUP[clampInt(q + y2DcDelta, 0, 127)] * 2,
      y2Ac: y2AcRaw < 8 ? 8 : y2AcRaw,
      uvDc: Math.min(132, DC_QLOOKUP[clampInt(q + uvDcDelta, 0, 127)]),
      uvAc: AC_QLOOKUP[clampInt(q + uvAcDelta, 0, 127)],
      filterLevel: flInt,
      bFilterLevel: flB
    })
  }

  // Coefficient probabilities
  const coefProbs = Uint8Array.from(DEFAULT_COEFF_PROBS)
  for (let i = 0; i < coefProbs.length; i++) {
    if (bd.readBool(COEFF_UPDATE_PROBS[i])) {
      coefProbs[i] = bd.readLiteral(8)
    }
  }

  const mbNoCoeffSkip = bd.readBool(128)
  const probSkipFalse = mbNoCoeffSkip ? bd.readLiteral(8) : 0
  if (bd.eof) return null

  const mbW = (width + 15) >> 4
  const mbH = (height + 15) >> 4
  const yStride = mbW * 16
  const uvStride = mbW * 8
  const yPlane = new Uint8Array(yStride * mbH * 16)
  const uPlane = new Uint8Array(uvStride * mbH * 8)
  const vPlane = new Uint8Array(uvStride * mbH * 8)

  const aboveBModes = new Uint8Array(mbW * 4)
  const aboveNzY = new Uint8Array(mbW * 4)
  const aboveNzU = new Uint8Array(mbW * 2)
  const aboveNzV = new Uint8Array(mbW * 2)
  const aboveNzY2 = new Uint8Array(mbW)

  const mbSeg = new Uint8Array(mbW * mbH)
  const mbSkip = new Uint8Array(mbW * mbH)
  const mbYMode = new Uint8Array(mbW * mbH)

  const block = new Int32Array(16)
  const y2Out = new Int32Array(16)
  const leftBModes = new Uint8Array(4)
  const leftNzY = new Uint8Array(4)
  const leftNzU = new Uint8Array(2)
  const leftNzV = new Uint8Array(2)
  const bModes = new Uint8Array(16)
  const aboveRight = new Uint8Array(4)
  const loadAboveRight = (pxY: number, pyY: number, bx: number, by: number, mbX: number) => {
    const sy = pyY + by * 4
    const sx = pxY + bx * 4
    if (pyY === 0 && by === 0) {
      aboveRight.fill(127)
    } else if (bx < 3) {
      for (let k = 0; k < 4; k++) {
        aboveRight[k] = yPlane[(sy - 1) * yStride + sx + 4 + k]
      }
    } else if (pyY === 0) {
      aboveRight.fill(127)
    } else if (mbX + 1 < mbW) {
      for (let k = 0; k < 4; k++) {
        aboveRight[k] = yPlane[(pyY - 1) * yStride + pxY + 16 + k]
      }
    } else {
      aboveRight.fill(yPlane[(pyY - 1) * yStride + pxY + 15])
    }
  }

  const decodeCoeffBlock = (
    td: BoolDecoder,
    planeType: number,
    firstCoeff: number,
    initCtx: number,
    dcQ: number,
    acQ: number,
    out: Int32Array
  ): number => {
    out.fill(0)
    let ctx = initCtx
    let node = 0
    let hasNz = 0
    const baseType = planeType * 264 // 8 * 3 * 11

    for (let i = firstCoeff; i < 16; i++) {
      const bandBase = baseType + COEFF_BANDS[i] * 33 + ctx * 11
      if (node === 0) {
        if (!td.readBool(coefProbs[bandBase + 0])) break // EOB
      }
      if (!td.readBool(coefProbs[bandBase + 1])) {
        ctx = 0
        node = 2
        continue
      }
      let absVal: number
      if (!td.readBool(coefProbs[bandBase + 2])) {
        absVal = 1
        ctx = 1
      } else {
        ctx = 2
        if (!td.readBool(coefProbs[bandBase + 3])) {
          if (!td.readBool(coefProbs[bandBase + 4])) {
            absVal = 2
          } else {
            absVal = td.readBool(coefProbs[bandBase + 5]) ? 4 : 3
          }
        } else if (!td.readBool(coefProbs[bandBase + 6])) {
          absVal = td.readBool(coefProbs[bandBase + 7])
            ? 7 + readExtraBits(td, 1)
            : 5 + readExtraBits(td, 0)
        } else if (!td.readBool(coefProbs[bandBase + 8])) {
          absVal = td.readBool(coefProbs[bandBase + 9])
            ? 19 + readExtraBits(td, 3)
            : 11 + readExtraBits(td, 2)
        } else {
          absVal = td.readBool(coefProbs[bandBase + 10])
            ? 67 + readExtraBits(td, 5)
            : 35 + readExtraBits(td, 4)
        }
      }
      const sign = td.readBool(128)
      const q = i === 0 ? dcQ : acQ
      out[ZIGZAG[i]] = (sign ? -absVal : absVal) * q
      hasNz = 1
      node = 0
    }
    return hasNz
  }

  for (let mbY = 0; mbY < mbH; mbY++) {
    leftBModes.fill(0)
    leftNzY.fill(0)
    leftNzU.fill(0)
    leftNzV.fill(0)
    let leftNzY2 = 0
    const td = tokenDecoders[mbY & (numPartitions - 1)]

    for (let mbX = 0; mbX < mbW; mbX++) {
      const mbIdx = mbY * mbW + mbX
      let seg = 0
      if (segEnabled && segUpdateMap) {
        if (!bd.readBool(segProbs[0])) {
          seg = bd.readBool(segProbs[1]) ? 1 : 0
        } else {
          seg = bd.readBool(segProbs[2]) ? 3 : 2
        }
      }
      mbSeg[mbIdx] = seg
      const sp = segParams[seg]

      const skip = mbNoCoeffSkip ? bd.readBool(probSkipFalse) : 0
      mbSkip[mbIdx] = skip

      const yMode = readKfYMode(bd)
      mbYMode[mbIdx] = yMode
      if (yMode === B_PRED) {
        for (let by = 0; by < 4; by++) {
          for (let bx = 0; bx < 4; bx++) {
            const aboveM = by === 0 ? aboveBModes[mbX * 4 + bx] : bModes[(by - 1) * 4 + bx]
            const leftM = bx === 0 ? leftBModes[by] : bModes[by * 4 + bx - 1]
            const mode = readKfBMode(bd, aboveM, leftM)
            bModes[by * 4 + bx] = mode
            if (by === 3) aboveBModes[mbX * 4 + bx] = mode
            if (bx === 3) leftBModes[by] = mode
          }
        }
      } else {
        const mapped =
          yMode === DC_PRED
            ? B_DC_PRED
            : yMode === V_PRED
              ? B_VE_PRED
              : yMode === H_PRED
                ? B_HE_PRED
                : B_TM_PRED
        for (let i = 0; i < 4; i++) {
          aboveBModes[mbX * 4 + i] = mapped
          leftBModes[i] = mapped
        }
      }
      const uvMode = readKfUvMode(bd)
      if (bd.eof) return null

      // Prediction
      const pxY = mbX * 16
      const pyY = mbY * 16
      const pxU = mbX * 8
      const pyU = mbY * 8

      if (yMode !== B_PRED) {
        predictBlockPlane(yPlane, yStride, pxY, pyY, 16, yMode)
      }
      predictBlockPlane(uPlane, uvStride, pxU, pyU, 8, uvMode)
      predictBlockPlane(vPlane, uvStride, pxU, pyU, 8, uvMode)

      // Residuals
      if (skip) {
        if (yMode === B_PRED) {
          for (let by = 0; by < 4; by++) {
            for (let bx = 0; bx < 4; bx++) {
              loadAboveRight(pxY, pyY, bx, by, mbX)
              predictB4x4(
                yPlane,
                yStride,
                pxY + bx * 4,
                pyY + by * 4,
                bModes[by * 4 + bx],
                aboveRight
              )
            }
          }
        } else {
          aboveNzY2[mbX] = 0
          leftNzY2 = 0
        }
        for (let i = 0; i < 4; i++) {
          aboveNzY[mbX * 4 + i] = 0
          leftNzY[i] = 0
        }
        for (let i = 0; i < 2; i++) {
          aboveNzU[mbX * 2 + i] = 0
          leftNzU[i] = 0
          aboveNzV[mbX * 2 + i] = 0
          leftNzV[i] = 0
        }
      } else {
        let hasY2 = false
        if (yMode !== B_PRED) {
          const ctx = aboveNzY2[mbX] + leftNzY2
          const nz = decodeCoeffBlock(td, 1, 0, ctx, sp.y2Dc, sp.y2Ac, block)
          aboveNzY2[mbX] = nz
          leftNzY2 = nz
          if (nz) {
            iwht4x4(block, y2Out)
            hasY2 = true
          } else {
            y2Out.fill(0)
          }
        }

        const firstY = yMode === B_PRED ? 0 : 1
        const planeTypeY = yMode === B_PRED ? 3 : 0
        for (let by = 0; by < 4; by++) {
          for (let bx = 0; bx < 4; bx++) {
            const sx = pxY + bx * 4
            const sy = pyY + by * 4
            if (yMode === B_PRED) {
              loadAboveRight(pxY, pyY, bx, by, mbX)
              predictB4x4(yPlane, yStride, sx, sy, bModes[by * 4 + bx], aboveRight)
            }
            const ctx = aboveNzY[mbX * 4 + bx] + leftNzY[by]
            const nz = decodeCoeffBlock(td, planeTypeY, firstY, ctx, sp.yDc, sp.yAc, block)
            aboveNzY[mbX * 4 + bx] = nz
            leftNzY[by] = nz
            if (yMode !== B_PRED && hasY2) {
              block[0] = y2Out[by * 4 + bx]
            }
            if (nz || (yMode !== B_PRED && block[0] !== 0)) {
              idct4x4(block, yPlane, sy * yStride + sx, yStride)
            }
          }
        }

        for (let by = 0; by < 2; by++) {
          for (let bx = 0; bx < 2; bx++) {
            const ctx = aboveNzU[mbX * 2 + bx] + leftNzU[by]
            const nz = decodeCoeffBlock(td, 2, 0, ctx, sp.uvDc, sp.uvAc, block)
            aboveNzU[mbX * 2 + bx] = nz
            leftNzU[by] = nz
            if (nz) {
              idct4x4(block, uPlane, (pyU + by * 4) * uvStride + pxU + bx * 4, uvStride)
            }
          }
        }

        for (let by = 0; by < 2; by++) {
          for (let bx = 0; bx < 2; bx++) {
            const ctx = aboveNzV[mbX * 2 + bx] + leftNzV[by]
            const nz = decodeCoeffBlock(td, 2, 0, ctx, sp.uvDc, sp.uvAc, block)
            aboveNzV[mbX * 2 + bx] = nz
            leftNzV[by] = nz
            if (nz) {
              idct4x4(block, vPlane, (pyU + by * 4) * uvStride + pxU + bx * 4, uvStride)
            }
          }
        }
        if (td.eof) return null
      }
    }
  }

  // Loop filter (RFC 6386 §15)
  if (baseFilterLevel > 0 || segEnabled) {
    for (let mbY = 0; mbY < mbH; mbY++) {
      for (let mbX = 0; mbX < mbW; mbX++) {
        const mbIdx = mbY * mbW + mbX
        const sp = segParams[mbSeg[mbIdx]]
        const level = mbYMode[mbIdx] === B_PRED ? sp.bFilterLevel : sp.filterLevel
        if (level === 0) continue

        let interiorLimit = level
        if (sharpnessLevel > 0) {
          interiorLimit >>= sharpnessLevel > 4 ? 2 : 1
          const cap = 9 - sharpnessLevel
          if (interiorLimit > cap) interiorLimit = cap
        }
        if (interiorLimit === 0) interiorLimit = 1
        const mbEdgeLimit = (level + 2) * 2 + interiorLimit
        const subEdgeLimit = level * 2 + interiorLimit
        const hevThresh = level >= 40 ? 2 : level >= 15 ? 1 : 0
        const filterSub = !(mbSkip[mbIdx] && mbYMode[mbIdx] !== B_PRED)

        const pxY = mbX * 16
        const pyY = mbY * 16
        const pxU = mbX * 8
        const pyU = mbY * 8

        if (filterType === 1) {
          // Simple filter (luma only)
          if (mbX > 0) {
            const flimit = (level + 2) * 2 + interiorLimit
            for (let r = 0; r < 16; r++) {
              const idx = (pyY + r) * yStride + pxY
              if (simpleSegment(yPlane, idx, 1, flimit)) commonAdjust(yPlane, idx, 1, false)
            }
          }
          if (filterSub) {
            const flimit = level * 2 + interiorLimit
            for (let bx = 4; bx < 16; bx += 4) {
              for (let r = 0; r < 16; r++) {
                const idx = (pyY + r) * yStride + pxY + bx
                if (simpleSegment(yPlane, idx, 1, flimit)) commonAdjust(yPlane, idx, 1, false)
              }
            }
          }
          if (mbY > 0) {
            const flimit = (level + 2) * 2 + interiorLimit
            for (let c = 0; c < 16; c++) {
              const idx = pyY * yStride + pxY + c
              if (simpleSegment(yPlane, idx, yStride, flimit)) {
                commonAdjust(yPlane, idx, yStride, false)
              }
            }
          }
          if (filterSub) {
            const flimit = level * 2 + interiorLimit
            for (let by = 4; by < 16; by += 4) {
              for (let c = 0; c < 16; c++) {
                const idx = (pyY + by) * yStride + pxY + c
                if (simpleSegment(yPlane, idx, yStride, flimit)) {
                  commonAdjust(yPlane, idx, yStride, false)
                }
              }
            }
          }
        } else {
          // Normal filter
          if (mbX > 0) {
            for (let r = 0; r < 16; r++) {
              filterMbEdge(yPlane, (pyY + r) * yStride + pxY, 1, interiorLimit, mbEdgeLimit, hevThresh)
            }
            for (let r = 0; r < 8; r++) {
              const o = (pyU + r) * uvStride + pxU
              filterMbEdge(uPlane, o, 1, interiorLimit, mbEdgeLimit, hevThresh)
              filterMbEdge(vPlane, o, 1, interiorLimit, mbEdgeLimit, hevThresh)
            }
          }
          if (filterSub) {
            for (let bx = 4; bx < 16; bx += 4) {
              for (let r = 0; r < 16; r++) {
                filterSubEdge(yPlane, (pyY + r) * yStride + pxY + bx, 1, interiorLimit, subEdgeLimit, hevThresh)
              }
            }
            for (let r = 0; r < 8; r++) {
              const o = (pyU + r) * uvStride + pxU + 4
              filterSubEdge(uPlane, o, 1, interiorLimit, subEdgeLimit, hevThresh)
              filterSubEdge(vPlane, o, 1, interiorLimit, subEdgeLimit, hevThresh)
            }
          }
          if (mbY > 0) {
            for (let c = 0; c < 16; c++) {
              filterMbEdge(yPlane, pyY * yStride + pxY + c, yStride, interiorLimit, mbEdgeLimit, hevThresh)
            }
            for (let c = 0; c < 8; c++) {
              const o = pyU * uvStride + pxU + c
              filterMbEdge(uPlane, o, uvStride, interiorLimit, mbEdgeLimit, hevThresh)
              filterMbEdge(vPlane, o, uvStride, interiorLimit, mbEdgeLimit, hevThresh)
            }
          }
          if (filterSub) {
            for (let by = 4; by < 16; by += 4) {
              for (let c = 0; c < 16; c++) {
                filterSubEdge(yPlane, (pyY + by) * yStride + pxY + c, yStride, interiorLimit, subEdgeLimit, hevThresh)
              }
            }
            for (let c = 0; c < 8; c++) {
              const o = (pyU + 4) * uvStride + pxU + c
              filterSubEdge(uPlane, o, uvStride, interiorLimit, subEdgeLimit, hevThresh)
              filterSubEdge(vPlane, o, uvStride, interiorLimit, subEdgeLimit, hevThresh)
            }
          }
        }
      }
    }
  }

  // YUV 4:2:0 -> RGBA (BT.601 studio swing, bilinear chroma upsampling)
  const rgba = new Uint8Array(width * height * 4)
  const uvMaxX = ((width + 1) >> 1) - 1
  const uvMaxY = ((height + 1) >> 1) - 1

  for (let y = 0; y < height; y++) {
    const uyF = (y - 0.5) * 0.5
    const uy0 = clampInt(Math.floor(uyF), 0, uvMaxY)
    const uy1 = Math.min(uy0 + 1, uvMaxY)
    const ty = uyF < 0 ? 0 : uyF > uvMaxY ? 0 : uyF - uy0
    const rowY = y * yStride
    const rowU0 = uy0 * uvStride
    const rowU1 = uy1 * uvStride

    for (let x = 0; x < width; x++) {
      const uxF = (x - 0.5) * 0.5
      const ux0 = clampInt(Math.floor(uxF), 0, uvMaxX)
      const ux1 = Math.min(ux0 + 1, uvMaxX)
      const tx = uxF < 0 ? 0 : uxF > uvMaxX ? 0 : uxF - ux0

      const w00 = (1 - tx) * (1 - ty)
      const w10 = tx * (1 - ty)
      const w01 = (1 - tx) * ty
      const w11 = tx * ty

      const u =
        uPlane[rowU0 + ux0] * w00 +
        uPlane[rowU0 + ux1] * w10 +
        uPlane[rowU1 + ux0] * w01 +
        uPlane[rowU1 + ux1] * w11 -
        128
      const v =
        vPlane[rowU0 + ux0] * w00 +
        vPlane[rowU0 + ux1] * w10 +
        vPlane[rowU1 + ux0] * w01 +
        vPlane[rowU1 + ux1] * w11 -
        128
      const c = yPlane[rowY + x] - 16
      const yScaled = 298 * c

      const off = (y * width + x) * 4
      rgba[off] = clampByte((yScaled + 409 * v + 128) >> 8)
      rgba[off + 1] = clampByte((yScaled - 100 * u - 208 * v + 128) >> 8)
      rgba[off + 2] = clampByte((yScaled + 516 * u + 128) >> 8)
      rgba[off + 3] = 255
    }
  }

  return { width, height, rgba }
}

/**
 * Decodes a still-image WebP (`VP8 `, `VP8L`, or `VP8X` + optional `ALPH`) into RGBA bytes.
 * Returns `null` for unsupported (animated), malformed, or out-of-bounds inputs.
 */
export function decodeWebpRgba(bytes: Uint8Array): DecodedRgbaImage | null {
  try {
    const parsed = parseWebpChunks(bytes)
    if (!parsed || parsed.hasAnimation) return null

    if (parsed.vp8l) {
      const pixels = decodeVp8lPixels(
        bytes,
        parsed.vp8l.offset,
        parsed.vp8l.end,
        parsed.width,
        parsed.height,
        true
      )
      return pixels ? argbToRgba(pixels, parsed.width, parsed.height) : null
    }

    if (parsed.vp8) {
      const image = decodeVp8Keyframe(
        bytes,
        parsed.vp8.offset,
        parsed.vp8.end,
        parsed.width,
        parsed.height
      )
      if (!image) return null
      if (parsed.alph) {
        const alpha = decodeAlphChunk(
          bytes,
          parsed.alph.offset,
          parsed.alph.end,
          parsed.width,
          parsed.height
        )
        if (!alpha) return null
        for (let i = 0; i < alpha.length; i++) {
          image.rgba[i * 4 + 3] = alpha[i]
        }
      }
      return image
    }

    return null
  } catch {
    return null
  }
}
