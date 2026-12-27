// Composites Orca mascot bitmaps with tile background color, dark-tile rim,
// and outfit/accessory sprite sheets into a bounded opaque RGB PNG data URL.
import { deflateSync } from 'node:zlib'
import * as path from 'node:path'
import { decodeWebpRgba, readWebpDimensions, type DecodedRgbaImage } from './webpDecoder'

export const DEFAULT_BOT_AVATAR_COLOR = '#b3dbf4'
export const OUTFIT_TILE_UNITS = 128
export const OUTFIT_MANIFEST_MAX_BYTES = 256 * 1024
export const OUTFIT_SHEET_MAX_BYTES = 2 * 1024 * 1024

const MAX_OUTFIT_DIMENSION = 4096
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i
const OUTFIT_ID_PATTERN = /^[a-z0-9-]{1,40}$/
const OUTPUT_SIZES = [512, 384, 256, 192] as const

export type RectTuple = readonly [number, number, number, number]

export interface MascotOutfitAssets {
  sheetBytes: Buffer
  rect: RectTuple
  at: RectTuple
  faceRect: RectTuple | null
}

interface OutfitManifestLayer {
  rect: RectTuple
  at?: RectTuple
  faceRect: RectTuple | null
}

interface OutfitManifest {
  sheetWidth: number
  sheetHeight: number
  layer: OutfitManifestLayer
}

export function normalizeBotAvatarColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!HEX_COLOR_PATTERN.test(trimmed)) return null
  return trimmed.toLowerCase()
}

export function normalizeBotAvatarOutfit(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!OUTFIT_ID_PATTERN.test(trimmed)) return null
  return trimmed
}

function srgbToLinear(byte: number): number {
  const c = byte / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

export function parseHexRgb(hex: string): readonly [number, number, number] {
  const r = Number.parseInt(hex.slice(1, 3), 16)
  const g = Number.parseInt(hex.slice(3, 5), 16)
  const b = Number.parseInt(hex.slice(5, 7), 16)
  return [r, g, b]
}

/** Matches Orca's luminance threshold (< 0.18) for applying the light rim layer. */
export function isDarkBotAvatarColor(hex: string): boolean {
  const normalized = normalizeBotAvatarColor(hex)
  if (!normalized) return false
  const [r, g, b] = parseHexRgb(normalized)
  return (
    0.2126 * srgbToLinear(r) +
      0.7152 * srgbToLinear(g) +
      0.0722 * srgbToLinear(b) <
    0.18
  )
}

function isRectTuple(value: unknown): value is RectTuple {
  if (!Array.isArray(value) || value.length !== 4) return false
  return value.every((n) => typeof n === 'number' && Number.isFinite(n))
}

function isPositiveIntInRange(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= max
}

function isRectInsideSheet(rect: RectTuple, sheetW: number, sheetH: number): boolean {
  const [x, y, w, h] = rect
  return (
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    Number.isInteger(w) &&
    Number.isInteger(h) &&
    x >= 0 &&
    y >= 0 &&
    w > 0 &&
    h > 0 &&
    x + w <= sheetW &&
    y + h <= sheetH
  )
}

function isValidAtTuple(at: RectTuple): boolean {
  const [, , w, h] = at
  return w > 0 && h > 0 && w <= OUTFIT_TILE_UNITS * 2 && h <= OUTFIT_TILE_UNITS * 2
}

function parseOutfitManifestForMascot(
  rawText: string,
  mascotId: string
): OutfitManifest | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const rec = parsed as Record<string, unknown>
  if (!Array.isArray(rec.sheet) || rec.sheet.length !== 2) return null
  const [sheetW, sheetH] = rec.sheet as unknown[]
  if (
    typeof sheetW !== 'number' ||
    typeof sheetH !== 'number' ||
    !isPositiveIntInRange(sheetW, MAX_OUTFIT_DIMENSION) ||
    !isPositiveIntInRange(sheetH, MAX_OUTFIT_DIMENSION)
  ) {
    return null
  }
  if (!rec.layers || typeof rec.layers !== 'object' || Array.isArray(rec.layers)) {
    return null
  }
  const layerRaw = (rec.layers as Record<string, unknown>)[mascotId]
  if (!layerRaw || typeof layerRaw !== 'object' || Array.isArray(layerRaw)) {
    return null
  }
  const layerRec = layerRaw as Record<string, unknown>
  if (!isRectTuple(layerRec.rect) || !isRectInsideSheet(layerRec.rect, sheetW, sheetH)) {
    return null
  }
  let at: RectTuple | undefined
  if (layerRec.at !== undefined) {
    if (!isRectTuple(layerRec.at) || !isValidAtTuple(layerRec.at)) return null
    at = layerRec.at
  }
  let faceRect: RectTuple | null = null
  if (layerRec.faceRect !== undefined) {
    if (!isRectTuple(layerRec.faceRect) || !isRectInsideSheet(layerRec.faceRect, sheetW, sheetH)) {
      return null
    }
    faceRect = layerRec.faceRect
  }
  return {
    sheetWidth: sheetW,
    sheetHeight: sheetH,
    layer: { rect: layerRec.rect, at, faceRect }
  }
}

export interface ResolveMascotOutfitAssetsOptions {
  assetsDir: string
  entries: readonly string[]
  mascotId: string
  outfit: string
  readFileLimited: (filePath: string, maxBytes: number) => Promise<Buffer | null>
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export async function resolveMascotOutfitAssets(
  options: ResolveMascotOutfitAssetsOptions
): Promise<MascotOutfitAssets | null> {
  const safeOutfit = normalizeBotAvatarOutfit(options.outfit)
  if (!safeOutfit) return null
  const prefix = escapeRegExp(safeOutfit)
  const jsonPattern = new RegExp(`^${prefix}-[A-Za-z0-9_-]+\\.json$`)
  const webpPattern = new RegExp(`^${prefix}-[A-Za-z0-9_-]+\\.webp$`)

  const jsonFiles = options.entries.filter((name) => jsonPattern.test(name)).sort()
  const webpFiles = options.entries.filter((name) => webpPattern.test(name)).sort()
  if (jsonFiles.length === 0 || webpFiles.length === 0) return null

  const manifests: OutfitManifest[] = []
  for (const name of jsonFiles) {
    const buf = await options.readFileLimited(
      path.join(options.assetsDir, name),
      OUTFIT_MANIFEST_MAX_BYTES
    )
    if (!buf) continue
    const manifest = parseOutfitManifestForMascot(buf.toString('utf8'), options.mascotId)
    if (manifest) manifests.push(manifest)
  }

  const baseCandidates = manifests
    .filter((m) => m.layer.at !== undefined)
    .sort((a, b) => a.sheetWidth * a.sheetHeight - b.sheetWidth * b.sheetHeight)
  const baseManifest = baseCandidates[0]
  if (!baseManifest || !baseManifest.layer.at) return null

  const baseArea = baseManifest.sheetWidth * baseManifest.sheetHeight
  const largeCandidates = manifests
    .filter((m) => m !== baseManifest && m.sheetWidth * m.sheetHeight > baseArea)
    .sort((a, b) => b.sheetWidth * b.sheetHeight - a.sheetWidth * a.sheetHeight)

  const orderedManifests = [...largeCandidates, baseManifest]

  const webpCandidates: Array<{ buf: Buffer; width: number; height: number }> = []
  for (const name of webpFiles) {
    const buf = await options.readFileLimited(
      path.join(options.assetsDir, name),
      OUTFIT_SHEET_MAX_BYTES
    )
    if (!buf) continue
    const dims = readWebpDimensions(buf)
    if (!dims) continue
    webpCandidates.push({ buf, width: dims.width, height: dims.height })
  }

  for (const manifest of orderedManifests) {
    const matched = webpCandidates.find(
      (w) => w.width === manifest.sheetWidth && w.height === manifest.sheetHeight
    )
    if (matched) {
      return {
        sheetBytes: matched.buf,
        rect: manifest.layer.rect,
        at: baseManifest.layer.at,
        faceRect: manifest.layer.faceRect
      }
    }
  }

  return null
}

function clampCoord(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

/**
 * Composites a sub-rectangle of `src` onto `dst` using premultiplied-alpha area/bilinear
 * resampling and Porter-Duff `source-over`. Clamps destination bounds safely.
 */
export function compositeRgbaSubrect(
  dst: Uint8Array,
  dstW: number,
  dstH: number,
  src: Uint8Array,
  srcW: number,
  srcH: number,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  dx: number,
  dy: number,
  dw: number,
  dh: number
): void {
  if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) return
  if (sx < 0 || sy < 0 || sx + sw > srcW || sy + sh > srcH) return

  const x0 = Math.max(0, Math.floor(dx))
  const y0 = Math.max(0, Math.floor(dy))
  const x1 = Math.min(dstW, Math.ceil(dx + dw))
  const y1 = Math.min(dstH, Math.ceil(dy + dh))
  if (x0 >= x1 || y0 >= y1) return

  const scaleX = sw / dw
  const scaleY = sh / dh
  const maxSx = sx + sw - 1
  const maxSy = sy + sh - 1
  const downsample = scaleX > 1.5 || scaleY > 1.5

  for (let py = y0; py < y1; py++) {
    let prSum = 0
    let pgSum = 0
    let pbSum = 0
    let aSum = 0
    for (let px = x0; px < x1; px++) {
      let srcR = 0
      let srcG = 0
      let srcB = 0
      let srcA = 0

      if (downsample) {
        const fx0 = sx + (px - dx) * scaleX
        const fx1 = sx + (px + 1 - dx) * scaleX
        const fy0 = sy + (py - dy) * scaleY
        const fy1 = sy + (py + 1 - dy) * scaleY
        const ix0 = Math.max(sx, Math.floor(fx0))
        const ix1 = Math.min(sx + sw, Math.ceil(fx1))
        const iy0 = Math.max(sy, Math.floor(fy0))
        const iy1 = Math.min(sy + sh, Math.ceil(fy1))
        let wTotal = 0
        prSum = 0
        pgSum = 0
        pbSum = 0
        aSum = 0
        for (let iy = iy0; iy < iy1; iy++) {
          const wy = Math.min(fy1, iy + 1) - Math.max(fy0, iy)
          if (wy <= 0) continue
          const rowOff = iy * srcW
          for (let ix = ix0; ix < ix1; ix++) {
            const wx = Math.min(fx1, ix + 1) - Math.max(fx0, ix)
            if (wx <= 0) continue
            const w = wx * wy
            const off = (rowOff + ix) * 4
            const a = src[off + 3] / 255
            const wa = w * a
            prSum += src[off] * wa
            pgSum += src[off + 1] * wa
            pbSum += src[off + 2] * wa
            aSum += wa
            wTotal += w
          }
        }
        if (wTotal <= 0 || aSum <= 0) continue
        srcA = aSum / wTotal
        srcR = prSum / aSum
        srcG = pgSum / aSum
        srcB = pbSum / aSum
      } else {
        const u = clampCoord(sx + (px + 0.5 - dx) * scaleX - 0.5, sx, maxSx)
        const v = clampCoord(sy + (py + 0.5 - dy) * scaleY - 0.5, sy, maxSy)
        const xL = Math.floor(u)
        const yT = Math.floor(v)
        const xR = Math.min(xL + 1, maxSx)
        const yB = Math.min(yT + 1, maxSy)
        const tx = u - xL
        const ty = v - yT

        const i00 = (yT * srcW + xL) * 4
        const i10 = (yT * srcW + xR) * 4
        const i01 = (yB * srcW + xL) * 4
        const i11 = (yB * srcW + xR) * 4

        const w00 = (1 - tx) * (1 - ty)
        const w10 = tx * (1 - ty)
        const w01 = (1 - tx) * ty
        const w11 = tx * ty

        const a00 = (src[i00 + 3] / 255) * w00
        const a10 = (src[i10 + 3] / 255) * w10
        const a01 = (src[i01 + 3] / 255) * w01
        const a11 = (src[i11 + 3] / 255) * w11
        srcA = a00 + a10 + a01 + a11
        if (srcA <= 0) continue
        srcR = (src[i00] * a00 + src[i10] * a10 + src[i01] * a01 + src[i11] * a11) / srcA
        srcG = (src[i00 + 1] * a00 + src[i10 + 1] * a10 + src[i01 + 1] * a01 + src[i11 + 1] * a11) / srcA
        srcB = (src[i00 + 2] * a00 + src[i10 + 2] * a10 + src[i01 + 2] * a01 + src[i11 + 2] * a11) / srcA
      }

      const dOff = (py * dstW + px) * 4
      const dstA = dst[dOff + 3] / 255
      const outA = srcA + dstA * (1 - srcA)
      if (outA <= 0) continue
      const invOutA = 1 / outA
      dst[dOff] = Math.min(255, Math.max(0, Math.round((srcR * srcA + dst[dOff] * dstA * (1 - srcA)) * invOutA)))
      dst[dOff + 1] = Math.min(255, Math.max(0, Math.round((srcG * srcA + dst[dOff + 1] * dstA * (1 - srcA)) * invOutA)))
      dst[dOff + 2] = Math.min(255, Math.max(0, Math.round((srcB * srcA + dst[dOff + 2] * dstA * (1 - srcA)) * invOutA)))
      dst[dOff + 3] = Math.min(255, Math.max(0, Math.round(outA * 255)))
    }
  }
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.byteLength; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function writeU32BE(out: Uint8Array, offset: number, value: number): void {
  out[offset] = (value >>> 24) & 0xff
  out[offset + 1] = (value >>> 16) & 0xff
  out[offset + 2] = (value >>> 8) & 0xff
  out[offset + 3] = value & 0xff
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength)
  writeU32BE(chunk, 0, data.byteLength)
  chunk[4] = type.charCodeAt(0)
  chunk[5] = type.charCodeAt(1)
  chunk[6] = type.charCodeAt(2)
  chunk[7] = type.charCodeAt(3)
  chunk.set(data, 8)
  writeU32BE(chunk, 8 + data.byteLength, crc32(chunk.subarray(4, 8 + data.byteLength)))
  return chunk
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** Encodes an opaque RGBA buffer as an 8-bit truecolor RGB PNG with adaptive row filtering. */
export function encodePngRgb(width: number, height: number, rgba: Uint8Array): Buffer {
  const rowBytes = width * 3
  const stride = rowBytes + 1
  const filtered = new Uint8Array(stride * height)
  const prevRow = new Uint8Array(rowBytes)
  const currRow = new Uint8Array(rowBytes)
  const candidate = new Uint8Array(rowBytes)
  const bestRow = new Uint8Array(rowBytes)

  for (let y = 0; y < height; y++) {
    const srcOff = y * width * 4
    for (let x = 0; x < width; x++) {
      const i = srcOff + x * 4
      const j = x * 3
      currRow[j] = rgba[i]
      currRow[j + 1] = rgba[i + 1]
      currRow[j + 2] = rgba[i + 2]
    }

    let bestFilter = 0
    let bestScore = Infinity

    for (let filter = 0; filter < 5; filter++) {
      let score = 0
      for (let i = 0; i < rowBytes; i++) {
        const x = currRow[i]
        const a = i >= 3 ? currRow[i - 3] : 0
        const b = prevRow[i]
        const c = i >= 3 ? prevRow[i - 3] : 0
        let pred = 0
        if (filter === 1) pred = a
        else if (filter === 2) pred = b
        else if (filter === 3) pred = (a + b) >>> 1
        else if (filter === 4) pred = paethPredictor(a, b, c)
        const val = (x - pred) & 0xff
        candidate[i] = val
        score += val < 128 ? val : 256 - val
      }
      if (score < bestScore) {
        bestScore = score
        bestFilter = filter
        bestRow.set(candidate)
      }
    }

    const dstOff = y * stride
    filtered[dstOff] = bestFilter
    filtered.set(bestRow, dstOff + 1)
    prevRow.set(currRow)
  }

  const ihdr = new Uint8Array(13)
  writeU32BE(ihdr, 0, width)
  writeU32BE(ihdr, 4, height)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: RGB
  ihdr[10] = 0 // compression: deflate
  ihdr[11] = 0 // filter: adaptive
  ihdr[12] = 0 // interlace: none

  const idat = deflateSync(filtered, { level: 9 })
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', new Uint8Array(0))
  ])
}

export interface ComposeMascotAvatarOptions {
  baseWebp: Uint8Array
  rimWebp?: Uint8Array | null
  avatarColor?: string | null
  outfitAssets?: MascotOutfitAssets | null
  maxBytes: number
  maxDataUrlLength: number
}

export function composeMascotAvatarPngDataUrl(
  options: ComposeMascotAvatarOptions
): string | null {
  const tileColor = normalizeBotAvatarColor(options.avatarColor) ?? DEFAULT_BOT_AVATAR_COLOR
  const [bgR, bgG, bgB] = parseHexRgb(tileColor)
  const outfit = options.outfitAssets ?? null

  let outfitSheet: DecodedRgbaImage | null = null
  if (outfit) {
    outfitSheet = decodeWebpRgba(outfit.sheetBytes)
    if (!outfitSheet) return null
  }

  let baseMascot: DecodedRgbaImage | null = null
  if (!outfit?.faceRect) {
    baseMascot = decodeWebpRgba(options.baseWebp)
    if (!baseMascot) return null
  }

  let rim: DecodedRgbaImage | null = null
  if (isDarkBotAvatarColor(tileColor) && options.rimWebp) {
    rim = decodeWebpRgba(options.rimWebp)
  }

  for (const size of OUTPUT_SIZES) {
    const canvas = new Uint8Array(size * size * 4)
    for (let i = 0; i < canvas.byteLength; i += 4) {
      canvas[i] = bgR
      canvas[i + 1] = bgG
      canvas[i + 2] = bgB
      canvas[i + 3] = 255
    }

    if (rim) {
      compositeRgbaSubrect(
        canvas,
        size,
        size,
        rim.rgba,
        rim.width,
        rim.height,
        0,
        0,
        rim.width,
        rim.height,
        0,
        0,
        size,
        size
      )
    }

    if (outfit?.faceRect && outfitSheet) {
      const [fx, fy, fw, fh] = outfit.faceRect
      compositeRgbaSubrect(
        canvas,
        size,
        size,
        outfitSheet.rgba,
        outfitSheet.width,
        outfitSheet.height,
        fx,
        fy,
        fw,
        fh,
        0,
        0,
        size,
        size
      )
    } else if (baseMascot) {
      compositeRgbaSubrect(
        canvas,
        size,
        size,
        baseMascot.rgba,
        baseMascot.width,
        baseMascot.height,
        0,
        0,
        baseMascot.width,
        baseMascot.height,
        0,
        0,
        size,
        size
      )
    }

    if (outfit && outfitSheet) {
      const [sx, sy, sw, sh] = outfit.rect
      const scale = size / OUTFIT_TILE_UNITS
      compositeRgbaSubrect(
        canvas,
        size,
        size,
        outfitSheet.rgba,
        outfitSheet.width,
        outfitSheet.height,
        sx,
        sy,
        sw,
        sh,
        outfit.at[0] * scale,
        outfit.at[1] * scale,
        outfit.at[2] * scale,
        outfit.at[3] * scale
      )
    }

    const png = encodePngRgb(size, size, canvas)
    if (png.byteLength <= options.maxBytes) {
      const dataUrl = `data:image/png;base64,${png.toString('base64')}`
      if (dataUrl.length <= options.maxDataUrlLength) {
        return dataUrl
      }
    }
  }

  return null
}
