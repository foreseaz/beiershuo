/**
 * Pure-frontend audiogram / lyric video studio engine with 6 art-directed themes:
 * - burgundy: velvet wine backdrop, dot grid, tilted show-cover card & depth-of-field blurred lyrics
 * - nebula:   midnight starfield & breathing topic-colored nebula clouds with synced serif lyrics
 * - forest:   botanical deep pine backdrop, dot grid, tilted show-cover card & sage-cream typography
 * - paper:    warm archival book-page paper with ink typography & vermilion seal
 * - cinema:   letterbox 2.35:1 film frame with ambient bokeh, timecode & spotlight center subtitles
 * - vinyl:    slowly spinning vinyl record with show-cover center label & voice-reactive halo
 *
 * Supports custom uploaded background images (cover-fit + blur + dim scrim + matte desaturation),
 * interactive drag-and-drop placement & scaling for podcast logo, title, lyrics, and waveform,
 * and offline MP4 encoding via WebCodecs + mp4-muxer (with MediaRecorder fallback).
 */

import { ArrayBufferTarget, Muxer } from 'mp4-muxer'
import { episodeLabel, shortTitle, timeLabel, type Episode } from './domain'
import type { LyricCue } from './transcripts'

export type VideoAspect = '3:4' | '9:16' | '1:1'
export type VideoStyle = 'burgundy' | 'nebula' | 'forest' | 'paper' | 'cinema' | 'vinyl'
export type VideoFont = 'mixed' | 'serif' | 'sans'
export type StudioLayerId = 'logo' | 'title' | 'lyrics' | 'wave'
export type LogoShape = 'auto' | 'card' | 'circle' | 'hidden'

export type StudioBgConfig = {
  image?: HTMLImageElement | null
  /** Gaussian blur in px (0..24). */
  blur: number
  /** Scrim darkness / veil strength (0..0.85). */
  dim: number
  /** Matte / desaturation softening (0..1). */
  matte: number
}

export type StudioLayout = {
  logo: { dx: number; dy: number; scale: number; shape: LogoShape }
  title: { dx: number; dy: number; scale: number; visible: boolean }
  lyrics: { dx: number; dy: number; scale: number }
  wave: { dx: number; dy: number; visible: boolean }
  showWatermark: boolean
}

export type LayerBox = { x: number; y: number; w: number; h: number }
export type SceneBoxes = Record<StudioLayerId, LayerBox | null>

export function defaultStudioBg(): StudioBgConfig {
  return { image: null, blur: 6, dim: 0.42, matte: 0.25 }
}

export function defaultStudioLayout(showWave = true): StudioLayout {
  return {
    logo: { dx: 0, dy: 0, scale: 1, shape: 'auto' },
    title: { dx: 0, dy: 0, scale: 1, visible: true },
    lyrics: { dx: 0, dy: 0, scale: 1 },
    wave: { dx: 0, dy: 0, visible: showWave },
    showWatermark: true,
  }
}

export const VIDEO_STYLES: { id: VideoStyle; label: string; desc: string; swatch: [string, string, string] }[] = [
  { id: 'burgundy', label: '酒红封面', desc: '倾斜封面 · 景深字幕', swatch: ['#4a121c', '#2a080f', '#f6e7d8'] },
  { id: 'nebula', label: '星云歌词', desc: '夜空星尘 · 星云呼吸', swatch: ['#11163a', '#080b1f', '#a7baff'] },
  { id: 'forest', label: '松林封面', desc: '静谧松绿 · 景深字幕', swatch: ['#112d26', '#081814', '#d9e8dc'] },
  { id: 'paper', label: '纸页书摘', desc: '米白书页 · 墨韵排版', swatch: ['#f5efe4', '#e8decb', '#b44838'] },
  { id: 'cinema', label: '电影字幕', desc: '宽银幕黑边 · 柔光焦外', swatch: ['#0b0c12', '#030408', '#e8c48d'] },
  { id: 'vinyl', label: '黑胶唱片', desc: '旋转唱片 · 暖金光晕', swatch: ['#1d1620', '#120d14', '#e0be8a'] },
]

export type QuoteVideoSpec = {
  episode: Episode
  cues: LyricCue[]
  tint: string
  aspect: VideoAspect
  style: VideoStyle
  font: VideoFont
  showWave: boolean
  chapterTitle?: string
  bg?: StudioBgConfig
  layout?: StudioLayout
}

export type VideoResult = {
  blob: Blob
  ext: 'mp4' | 'webm'
  mime: string
  durationSec: number
}

const SERIF = '"Beier Serif", "Source Han Serif SC", "Noto Serif SC", "Songti SC", serif'
const SANS = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
const FPS = 30

const audioCache = new Map<string, AudioBuffer>()
let coverPromise: Promise<HTMLImageElement | null> | null = null

function loadCover(): Promise<HTMLImageElement | null> {
  if (coverPromise) return coverPromise
  coverPromise = new Promise(resolve => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => resolve(null)
    img.src = '/brand/show-cover.png'
  })
  return coverPromise
}

export function videoDimensions(aspect: VideoAspect): { width: number; height: number } {
  if (aspect === '3:4') return { width: 720, height: 960 }
  if (aspect === '1:1') return { width: 720, height: 720 }
  return { width: 720, height: 1280 }
}

function lyricFontFamily(font: VideoFont): string {
  return font === 'serif' ? SERIF : SANS
}

function titleFontFamily(font: VideoFont): string {
  return font === 'sans' ? SANS : SERIF
}

function seeded(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 4294967296
  }
}

const NO_START = /[，。、；：！？）》」』”’,.;:!?)\]|｜]/
function wrapLine(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines = 4): string[] {
  const lines: string[] = []
  let line = ''
  for (const ch of text.trim()) {
    if (!line || ctx.measureText(line + ch).width <= maxWidth || NO_START.test(ch)) {
      line += ch
    } else {
      lines.push(line)
      line = ch
      if (lines.length === maxLines) break
    }
  }
  if (line && lines.length < maxLines) lines.push(line)
  return lines
}

function makeStars(seedId: string) {
  const rand = seeded([...seedId].reduce((acc, c) => acc * 31 + c.charCodeAt(0), 17) >>> 0)
  return Array.from({ length: 130 }, () => ({
    x: rand(),
    y: rand(),
    r: 0.6 + Math.pow(rand(), 3) * 2.1,
    speed: 0.004 + rand() * 0.012,
    phase: rand() * Math.PI * 2,
    warm: rand() > 0.72,
    alpha: 0.2 + rand() * 0.65,
  }))
}

function makeGrain(width: number, height: number, light: boolean): HTMLCanvasElement {
  const tile = document.createElement('canvas')
  tile.width = Math.min(240, width)
  tile.height = Math.min(240, height)
  const g = tile.getContext('2d')!
  const img = g.createImageData(tile.width, tile.height)
  const rand = seeded(light ? 9187 : 4099)
  for (let i = 0; i < img.data.length; i += 4) {
    const v = light ? (rand() > 0.5 ? 120 : 190) : (rand() > 0.5 ? 255 : 0)
    img.data[i] = v
    img.data[i + 1] = v
    img.data[i + 2] = v
    img.data[i + 3] = Math.floor(rand() * (light ? 12 : 14))
  }
  g.putImageData(img, 0, 0)
  return tile
}

/** Pre-render an uploaded background image with cover-fit, edge-bleed blur, matte desaturation & dim scrim. */
function buildPreparedBg(
  image: HTMLImageElement,
  width: number,
  height: number,
  bg: StudioBgConfig,
  style: VideoStyle,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')!

  const blurPx = Math.max(0, Math.min(28, bg.blur))
  const matte = clamp01(bg.matte)
  const dim = Math.max(0, Math.min(0.88, bg.dim))

  // Overscan bleed so Gaussian blur never pulls transparency into the frame edges
  const bleed = Math.ceil(blurPx * 2.2) + 4
  const drawW = width + bleed * 2
  const drawH = height + bleed * 2
  const imgRatio = image.naturalWidth / Math.max(1, image.naturalHeight)
  const boxRatio = drawW / drawH
  let sx = 0
  let sy = 0
  let sw = image.naturalWidth
  let sh = image.naturalHeight
  if (imgRatio > boxRatio) {
    sw = image.naturalHeight * boxRatio
    sx = (image.naturalWidth - sw) / 2
  } else {
    sh = image.naturalWidth / boxRatio
    sy = (image.naturalHeight - sh) / 2
  }

  ctx.save()
  const filters: string[] = []
  if (blurPx > 0.2) filters.push(`blur(${blurPx.toFixed(1)}px)`)
  if (matte > 0.01) {
    const sat = Math.max(0.12, 1 - matte * 0.78)
    const contrast = 1 - matte * 0.14
    filters.push(`saturate(${sat.toFixed(2)})`, `contrast(${contrast.toFixed(2)})`)
  }
  if (filters.length && 'filter' in ctx) ctx.filter = filters.join(' ')
  ctx.drawImage(image, sx, sy, sw, sh, -bleed, -bleed, drawW, drawH)
  ctx.restore()

  // Matte fog veil ("磨灰一点" — gives photographic uploads an editorial, calm film finish)
  if (matte > 0.01) {
    ctx.fillStyle = style === 'paper'
      ? `rgba(244, 236, 222, ${(matte * 0.34).toFixed(3)})`
      : `rgba(30, 32, 42, ${(matte * 0.26).toFixed(3)})`
    ctx.fillRect(0, 0, width, height)
  }

  // Dim / readability scrim tuned to theme polarity
  if (dim > 0.005) {
    const scrim = ctx.createLinearGradient(0, 0, 0, height)
    if (style === 'paper') {
      scrim.addColorStop(0, `rgba(246, 239, 227, ${(dim * 0.92).toFixed(3)})`)
      scrim.addColorStop(0.5, `rgba(242, 234, 220, ${(dim * 0.84).toFixed(3)})`)
      scrim.addColorStop(1, `rgba(236, 226, 208, ${(dim * 0.94).toFixed(3)})`)
    } else if (style === 'burgundy') {
      scrim.addColorStop(0, `rgba(38, 10, 16, ${(dim * 0.88).toFixed(3)})`)
      scrim.addColorStop(0.55, `rgba(28, 7, 12, ${(dim * 0.82).toFixed(3)})`)
      scrim.addColorStop(1, `rgba(20, 5, 9, ${Math.min(0.94, dim * 1.06).toFixed(3)})`)
    } else if (style === 'forest') {
      scrim.addColorStop(0, `rgba(10, 26, 22, ${(dim * 0.88).toFixed(3)})`)
      scrim.addColorStop(0.55, `rgba(8, 20, 17, ${(dim * 0.82).toFixed(3)})`)
      scrim.addColorStop(1, `rgba(6, 15, 13, ${Math.min(0.94, dim * 1.06).toFixed(3)})`)
    } else {
      scrim.addColorStop(0, `rgba(8, 10, 22, ${(dim * 0.88).toFixed(3)})`)
      scrim.addColorStop(0.55, `rgba(8, 10, 22, ${(dim * 0.8).toFixed(3)})`)
      scrim.addColorStop(1, `rgba(6, 8, 18, ${Math.min(0.94, dim * 1.08).toFixed(3)})`)
    }
    ctx.fillStyle = scrim
    ctx.fillRect(0, 0, width, height)
  }

  return canvas
}

export type PreparedScene = {
  width: number
  height: number
  startSec: number
  durationSec: number
  cues: LyricCue[]
  tint: string
  style: VideoStyle
  font: VideoFont
  showWave: boolean
  episode: Episode
  chapterTitle?: string
  cover: HTMLImageElement | null
  stars: ReturnType<typeof makeStars>
  wrapped: string[][]
  fontSize: number
  lyricsLayer: HTMLCanvasElement
  grainTile: HTMLCanvasElement | null
  preparedBg: HTMLCanvasElement | null
  layout: StudioLayout
}

export async function prepareQuoteScene(spec: QuoteVideoSpec): Promise<PreparedScene> {
  const { width, height } = videoDimensions(spec.aspect)
  await Promise.all([
    document.fonts?.load(`600 44px "Beier Serif"`),
    document.fonts?.load(`400 24px "Beier Serif"`),
  ]).catch(() => undefined)
  const cover = await loadCover()
  const rawStart = Math.max(0, spec.cues[0].startSec - 0.15)
  const rawEnd = spec.cues[spec.cues.length - 1].endSec + 0.45
  const durationSec = Math.max(2, rawEnd - rawStart)

  const layout: StudioLayout = spec.layout
    ? {
        logo: { ...spec.layout.logo },
        title: { ...spec.layout.title },
        lyrics: { ...spec.layout.lyrics },
        wave: { ...spec.layout.wave },
        showWatermark: spec.layout.showWatermark,
      }
    : defaultStudioLayout(spec.showWave)

  const compact = spec.aspect === '1:1'
  const tall = spec.aspect === '9:16'
  const baseFontSize = spec.style === 'cinema'
    ? (tall ? 38 : compact ? 32 : 35)
    : spec.style === 'vinyl'
      ? (tall ? 32 : compact ? 26 : 29)
      : spec.style === 'burgundy' || spec.style === 'forest'
        ? (tall ? 36 : compact ? 28 : 32)
        : (tall ? 36 : compact ? 29 : 33)
  const fontSize = Math.round(baseFontSize * Math.max(0.72, Math.min(1.38, layout.lyrics.scale)))

  const maxTextW = spec.style === 'paper' ? width - 148 : width - 116
  const probe = document.createElement('canvas').getContext('2d')!
  probe.font = `600 ${fontSize}px ${lyricFontFamily(spec.font)}`
  const wrapped = spec.cues.map(cue => wrapLine(probe, cue.text, maxTextW, 4))

  const lyricsLayer = document.createElement('canvas')
  lyricsLayer.width = width
  lyricsLayer.height = height

  const grainTile = spec.style === 'paper' || spec.style === 'cinema' || Boolean(spec.bg?.image)
    ? makeGrain(width, height, spec.style === 'paper')
    : null

  const preparedBg = spec.bg?.image
    ? buildPreparedBg(spec.bg.image, width, height, spec.bg, spec.style)
    : null

  return {
    width,
    height,
    startSec: rawStart,
    durationSec,
    cues: spec.cues,
    tint: spec.tint,
    style: spec.style,
    font: spec.font,
    showWave: layout.wave.visible,
    episode: spec.episode,
    chapterTitle: spec.chapterTitle,
    cover,
    stars: makeStars(spec.episode.id),
    wrapped,
    fontSize,
    lyricsLayer,
    grainTile,
    preparedBg,
    layout,
  }
}

/** Smooth continuous focus index (e.g. 2.0 → 3.0 across a silky 0.56s ease window around each cue change). */
function continuousFocus(cues: LyricCue[], absSec: number): number {
  if (cues.length <= 1) return 0
  let idx = 0
  for (let i = 0; i < cues.length; i += 1) {
    if (absSec >= cues[i].startSec - 0.24) idx = i
  }
  if (idx > 0) {
    const transStart = cues[idx].startSec - 0.24
    const transDur = 0.56
    if (absSec < transStart + transDur) {
      const t = Math.min(1, Math.max(0, (absSec - transStart) / transDur))
      const ease = t * t * t * (t * (t * 6 - 15) + 10)
      return (idx - 1) + ease
    }
  }
  return idx
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

/**
 * Compute interactive bounding boxes for each layer in canvas pixel coordinates (0..W, 0..H),
 * matching `drawQuoteVideoFrame` so pointer hit-testing, hover frames & drag guides align accurately.
 */
export function computeSceneBoxes(scene: PreparedScene, layoutOverride?: StudioLayout): SceneBoxes {
  const L = layoutOverride ?? scene.layout
  const W = scene.width
  const H = scene.height
  const compact = H <= 760
  const tall = H > 1050
  const pad = scene.style === 'paper' ? 64 : scene.style === 'cinema' ? 48 : 54

  const logoScale = Math.max(0.45, Math.min(1.65, L.logo.scale))
  const logoDx = L.logo.dx * W
  const logoDy = L.logo.dy * H
  const titleDx = L.title.dx * W
  const titleDy = L.title.dy * H
  const lyrDx = L.lyrics.dx * W
  const lyrDy = L.lyrics.dy * H
  const waveDx = L.wave.dx * W
  const waveDy = L.wave.dy * H

  if (scene.style === 'burgundy' || scene.style === 'forest') {
    const coverSize = (tall ? 404 : compact ? 210 : 300) * logoScale
    const coverCx = (compact ? pad + 105 + 6 : W * 0.46) + logoDx
    const coverCy = (tall ? 290 : compact ? 156 : 216) + logoDy
    const logoBox: LayerBox | null = L.logo.shape === 'hidden'
      ? null
      : { x: coverCx - coverSize / 2, y: coverCy - coverSize / 2, w: coverSize, h: coverSize }

    const baseCoverBottom = (tall ? 290 : compact ? 156 : 216) + (tall ? 202 : compact ? 105 : 150)
    const titleY = compact ? 86 : baseCoverBottom + (tall ? 48 : 28)
    const titleX = compact ? pad + 246 : pad
    const titleW = compact ? W - titleX - pad : W - pad * 2
    const titleH = compact ? 148 : (tall ? 132 : 110)
    const titleBox: LayerBox | null = L.title.visible
      ? { x: titleX + titleDx, y: titleY + titleDy, w: titleW, h: titleH }
      : null

    const stageTop = (compact ? 314 : baseCoverBottom + (tall ? 194 : 150)) + lyrDy
    const stageBottom = H - (L.wave.visible ? 124 : 76) + lyrDy
    const lyricsBox: LayerBox = { x: pad - 10 + lyrDx, y: stageTop, w: W - pad * 2 + 20, h: Math.max(120, stageBottom - stageTop) }

    const waveBox: LayerBox | null = L.wave.visible
      ? { x: W * 0.22 + waveDx, y: H - 108 + waveDy, w: W * 0.56, h: 52 }
      : null

    return { logo: logoBox, title: titleBox, lyrics: lyricsBox, wave: waveBox }
  }

  if (scene.style === 'vinyl') {
    const discR = (tall ? 195 : compact ? 132 : 165) * logoScale
    const cx = W / 2 + logoDx
    const cy = (tall ? 370 : compact ? 226 : 285) + logoDy
    const logoBox: LayerBox | null = L.logo.shape === 'hidden'
      ? null
      : { x: cx - discR, y: cy - discR, w: discR * 2, h: discR * 2 }
    const titleBox: LayerBox | null = L.title.visible
      ? { x: pad + titleDx, y: (tall ? 78 : compact ? 30 : 48) + titleDy, w: W - pad * 2, h: 42 }
      : null
    const baseDiscBottom = (tall ? 370 + 195 : compact ? 226 + 132 : 285 + 165)
    const stageTop = baseDiscBottom + 28 + lyrDy
    const stageBottom = H - (tall ? 184 : 148) + lyrDy
    const lyricsBox: LayerBox = { x: pad + lyrDx, y: stageTop, w: W - pad * 2, h: Math.max(120, stageBottom - stageTop) }
    const waveBox: LayerBox | null = L.wave.visible
      ? { x: pad + waveDx, y: H - 118 + waveDy, w: W - pad * 2, h: 32 }
      : null
    return { logo: logoBox, title: titleBox, lyrics: lyricsBox, wave: waveBox }
  }

  if (scene.style === 'cinema') {
    const barH = tall ? 118 : compact ? 72 : 84
    const logoSize = 44 * logoScale
    const logoX = pad + logoDx
    const logoY = (barH - logoSize) / 2 + logoDy
    const logoBox: LayerBox | null = L.logo.shape === 'hidden'
      ? null
      : { x: logoX, y: logoY, w: logoSize, h: logoSize }
    const titleBox: LayerBox | null = L.title.visible
      ? { x: pad + 56 + titleDx, y: barH / 2 - 20 + titleDy, w: W - pad * 2 - 64, h: 40 }
      : null
    const midY = H * 0.51 + lyrDy
    const lyricsBox: LayerBox = { x: pad + lyrDx, y: midY - 120, w: W - pad * 2, h: 240 }
    const waveBox: LayerBox | null = L.wave.visible
      ? { x: W * 0.3 + waveDx, y: midY + 95 + waveDy, w: W * 0.4, h: 36 }
      : null
    return { logo: logoBox, title: titleBox, lyrics: lyricsBox, wave: waveBox }
  }

  if (scene.style === 'paper') {
    const pad = 58
    const headerTop = tall ? 86 : compact ? 54 : 68
    const baseLogo = tall ? 136 : compact ? 92 : 114
    const logoSize = baseLogo * logoScale
    const logoX = pad + logoDx
    const logoY = headerTop + logoDy
    const logoBox: LayerBox | null = L.logo.shape === 'hidden'
      ? null
      : { x: logoX, y: logoY, w: logoSize, h: logoSize }
    const titleX = pad + (L.logo.shape === 'hidden' ? 0 : baseLogo + 24)
    const titleBox: LayerBox | null = L.title.visible
      ? { x: titleX + titleDx, y: headerTop + titleDy, w: W - titleX - pad, h: baseLogo }
      : null
    const dividerY = headerTop + baseLogo + (tall ? 30 : 22)
    const stageTop = dividerY + 18 + lyrDy
    const stageBottom = H - (L.wave.visible ? 148 : 96) + lyrDy
    const lyricsBox: LayerBox = { x: pad + lyrDx, y: stageTop, w: W - pad * 2, h: Math.max(120, stageBottom - stageTop) }
    const waveBox: LayerBox | null = L.wave.visible
      ? { x: W * 0.22 + waveDx, y: H - 122 + waveDy, w: W * 0.56, h: 46 }
      : null
    return { logo: logoBox, title: titleBox, lyrics: lyricsBox, wave: waveBox }
  }

  // nebula (default)
  const topY = tall ? 92 : compact ? 48 : 66
  const logoSize = 64 * logoScale
  const logoX = 56 + logoDx
  const logoY = topY + logoDy
  const logoBox: LayerBox | null = L.logo.shape === 'hidden'
    ? null
    : { x: logoX, y: logoY, w: logoSize, h: logoSize }
  const titleBox: LayerBox | null = L.title.visible
    ? { x: 56 + 78 + titleDx, y: topY + 4 + titleDy, w: W - 190, h: 56 }
    : null
  const stageTop = topY + 86 + lyrDy
  const stageBottom = H - (L.wave.visible ? (tall ? 236 : 196) : 148) + lyrDy
  const lyricsBox: LayerBox = { x: 56 + lyrDx, y: stageTop, w: W - 112, h: Math.max(120, stageBottom - stageTop) }
  const waveBox: LayerBox | null = L.wave.visible
    ? { x: W * 0.22 + waveDx, y: stageBottom + 14 + waveDy, w: W * 0.56, h: 46 }
    : null
  return { logo: logoBox, title: titleBox, lyrics: lyricsBox, wave: waveBox }
}

/**
 * Draw cinema-grade scrolling lyrics onto an isolated offscreen canvas with continuous floating-point
 * focus interpolation: sub-pixel ctx.scale(), silky opacity/blur/glow transitions with zero discrete
 * jumps, and seamless `destination-in` alpha feathering against any background.
 */
function paintScrollingLyrics(
  targetCtx: CanvasRenderingContext2D,
  scene: PreparedScene,
  absSec: number,
  opts: {
    stageTop: number
    stageBottom: number
    x: number
    align?: CanvasTextAlign
    focusRatio?: number
    blurDistant?: boolean
    activeColor: string
    pastAlpha?: number
    futureAlpha?: number
    farAlpha?: number
    activeShadow?: string
    activeBarColor?: string
  },
) {
  const { width: W, height: H, cues, wrapped, fontSize, font, lyricsLayer } = scene
  const {
    stageTop, stageBottom, x, align = 'left', focusRatio = 0.46, blurDistant = false,
    pastAlpha = 0.34, futureAlpha = 0.48, farAlpha = 0.2,
  } = opts
  const stageH = Math.max(40, stageBottom - stageTop)
  const stageMid = stageTop + stageH * focusRatio
  const lineH = Math.round(fontSize * 1.56)
  const blockGap = Math.round(fontSize * 0.84)
  const family = lyricFontFamily(font)

  const focusPos = continuousFocus(cues, absSec)
  const blockHeights = wrapped.map(lines => lines.length * lineH + blockGap)
  const blockCenters: number[] = []
  let accY = 0
  for (let i = 0; i < blockHeights.length; i += 1) {
    blockCenters.push(accY + (blockHeights[i] - blockGap) / 2)
    accY += blockHeights[i]
  }

  const lo = Math.max(0, Math.min(cues.length - 1, Math.floor(focusPos)))
  const hi = Math.max(0, Math.min(cues.length - 1, Math.ceil(focusPos)))
  const frac = focusPos - lo
  const focusY = blockCenters[lo] + (blockCenters[hi] - blockCenters[lo]) * frac

  const lctx = lyricsLayer.getContext('2d')!
  lctx.clearRect(0, 0, W, H)
  lctx.textBaseline = 'alphabetic'
  lctx.textAlign = align

  let cursorY = stageMid - focusY
  for (let i = 0; i < cues.length; i += 1) {
    const lines = wrapped[i]
    const blockH = lines.length * lineH
    if (cursorY + blockH >= stageTop - 60 && cursorY <= stageBottom + 60) {
      const signedD = i - focusPos
      const absD = Math.abs(signedD)
      const activeStrength = 1 - smoothstep(0, 1.0, absD)
      const scale = 0.90 + 0.10 * (1 - smoothstep(0, 1.25, absD))

      let alpha: number
      if (signedD < 0) {
        const nearPast = 1 - (1 - pastAlpha) * smoothstep(0, 1.0, absD)
        alpha = nearPast * (1 - 0.65 * smoothstep(1.1, 2.5, absD))
      } else {
        const nearFuture = 1 - (1 - futureAlpha) * smoothstep(0, 1.0, absD)
        const farMix = smoothstep(1.0, 2.2, absD)
        alpha = nearFuture * (1 - farMix) + farAlpha * farMix
      }

      const blurPx = blurDistant ? smoothstep(0.55, 2.4, absD) * 3.8 : 0
      const centerAnchorY = cursorY + blockH / 2

      lctx.save()
      lctx.globalAlpha = clamp01(alpha)
      lctx.translate(x, centerAnchorY)
      lctx.scale(scale, scale)
      lctx.font = `600 ${fontSize}px ${family}`
      lctx.fillStyle = opts.activeColor
      if (opts.activeShadow && activeStrength > 0.04) {
        lctx.shadowColor = opts.activeShadow
        lctx.shadowBlur = 24 * activeStrength
      }
      if (blurPx > 0.15 && 'filter' in lctx) {
        lctx.filter = `blur(${blurPx.toFixed(2)}px)`
      }
      if (opts.activeBarColor && align === 'left' && activeStrength > 0.04) {
        lctx.save()
        lctx.shadowBlur = 0
        lctx.filter = 'none'
        lctx.globalAlpha = clamp01(activeStrength)
        lctx.fillStyle = opts.activeBarColor
        const barH = Math.max(8, (blockH - 12) * (0.4 + 0.6 * activeStrength))
        lctx.beginPath()
        lctx.roundRect(-20, -barH / 2, 4, barH, 2)
        lctx.fill()
        lctx.restore()
      }
      const startLocalY = -blockH / 2 + fontSize
      lines.forEach((line, lIdx) => {
        lctx.fillText(line, 0, startLocalY + lIdx * lineH)
      })
      lctx.restore()
    }
    cursorY += blockHeights[i]
  }

  lctx.save()
  lctx.globalCompositeOperation = 'destination-in'
  const mask = lctx.createLinearGradient(0, stageTop, 0, stageBottom)
  const topFeather = focusRatio < 0.35 ? 0.07 : Math.min(0.22, 88 / stageH)
  const botFeather = Math.min(0.28, 114 / stageH)
  mask.addColorStop(0, 'rgba(0,0,0,0)')
  mask.addColorStop(topFeather, 'rgba(0,0,0,1)')
  mask.addColorStop(1 - botFeather, 'rgba(0,0,0,1)')
  mask.addColorStop(1, 'rgba(0,0,0,0)')
  lctx.fillStyle = mask
  lctx.fillRect(0, stageTop, W, stageH)
  lctx.restore()

  targetCtx.drawImage(lyricsLayer, 0, 0)
}

function drawWaveform(
  ctx: CanvasRenderingContext2D,
  centerX: number,
  waveY: number,
  elapsed: number,
  level: number,
  progress: number,
  activeColor: string,
  idleColor: string,
  bars = 28,
) {
  const barGap = 8
  const barW = 4
  const totalWaveW = bars * barW + (bars - 1) * barGap
  const waveX = centerX - totalWaveW / 2
  for (let i = 0; i < bars; i += 1) {
    const centerWeight = 1 - Math.abs((i / (bars - 1)) * 2 - 1) * 0.72
    const ripple = 0.45 + 0.55 * Math.abs(Math.sin(elapsed * 5.2 + i * 0.55))
    const h = Math.max(4, (4 + level * 36 * ripple) * centerWeight)
    ctx.fillStyle = i / bars <= progress ? activeColor : idleColor
    ctx.beginPath()
    ctx.roundRect(waveX + i * (barW + barGap), waveY - h / 2, barW, h, 2)
    ctx.fill()
  }
}

function drawPodcastLogo(
  ctx: CanvasRenderingContext2D,
  cover: HTMLImageElement | null,
  cx: number,
  cy: number,
  size: number,
  shape: 'card' | 'circle',
  opts: { tilt?: number; ringColor?: string; cardBg?: string },
) {
  if (!cover) return
  if (shape === 'circle') {
    const r = size / 2
    ctx.save()
    ctx.shadowColor = 'rgba(0, 0, 0, 0.34)'
    ctx.shadowBlur = Math.min(28, size * 0.25)
    ctx.shadowOffsetY = Math.min(10, size * 0.08)
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fillStyle = opts.cardBg ?? '#14172b'
    ctx.fill()
    ctx.shadowColor = 'transparent'
    ctx.clip()
    ctx.drawImage(cover, cx - r, cy - r, size, size)
    ctx.restore()
    ctx.strokeStyle = opts.ringColor ?? 'rgba(248, 242, 230, 0.38)'
    ctx.lineWidth = Math.max(1.5, size * 0.025)
    ctx.beginPath()
    ctx.arc(cx, cy, r + 1, 0, Math.PI * 2)
    ctx.stroke()
    return
  }

  // Rounded card (optionally tilted)
  ctx.save()
  ctx.translate(cx, cy)
  if (opts.tilt) ctx.rotate(opts.tilt)
  ctx.shadowColor = 'rgba(0, 0, 0, 0.46)'
  ctx.shadowBlur = Math.min(44, size * 0.16)
  ctx.shadowOffsetY = Math.min(18, size * 0.07)
  const r = Math.max(10, size * 0.075)
  ctx.beginPath()
  ctx.roundRect(-size / 2, -size / 2, size, size, r)
  ctx.fillStyle = opts.cardBg ?? '#14172b'
  ctx.fill()
  ctx.shadowColor = 'transparent'
  ctx.clip()
  ctx.drawImage(cover, -size / 2, -size / 2, size, size)
  ctx.strokeStyle = opts.ringColor ?? 'rgba(255, 255, 255, 0.16)'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.roundRect(-size / 2 + 1, -size / 2 + 1, size - 2, size - 2, r)
  ctx.stroke()
  ctx.restore()
}

function drawEditorialCover(
  ctx: CanvasRenderingContext2D,
  scene: PreparedScene,
  L: StudioLayout,
  elapsed: number,
  level: number,
  palette: { bgTop: string; bgMid: string; bgBot: string; dot: string; accent: string; title: string; active: string; muted: string; far: string },
) {
  const { width: W, height: H, startSec, durationSec } = scene
  const absSec = startSec + elapsed
  const progress = Math.min(1, Math.max(0, elapsed / Math.max(0.1, durationSec)))
  const pad = 54
  const compact = H <= 760
  const tall = H > 1050

  // 1. Custom uploaded photo or velvet gradient backdrop
  if (scene.preparedBg) {
    ctx.drawImage(scene.preparedBg, 0, 0)
  } else {
    const bg = ctx.createLinearGradient(0, 0, 0, H)
    bg.addColorStop(0, palette.bgTop)
    bg.addColorStop(0.5, palette.bgMid)
    bg.addColorStop(1, palette.bgBot)
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, W, H)
  }

  const logoScale = Math.max(0.45, Math.min(1.65, L.logo.scale))
  const coverSize = (tall ? 404 : compact ? 210 : 300) * logoScale
  const coverCx = (compact ? pad + 105 + 6 : W * 0.46) + L.logo.dx * W
  const coverCy = (tall ? 290 : compact ? 156 : 216) + L.logo.dy * H

  if (!scene.preparedBg) {
    const aura = ctx.createRadialGradient(coverCx, coverCy, coverSize * 0.2, coverCx, coverCy, coverSize * (1.1 + level * 0.14))
    aura.addColorStop(0, `${palette.accent}24`)
    aura.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = aura
    ctx.fillRect(0, 0, W, H * 0.65)

    ctx.fillStyle = palette.dot
    const dotStep = 28
    const dotLimitY = compact ? 290 : (tall ? 290 : 216) + (tall ? 404 : 300) * 0.56
    for (let y = 24; y < dotLimitY; y += dotStep) {
      for (let x = 24; x < W - 20; x += dotStep) {
        ctx.beginPath()
        ctx.arc(x, y, 2, 0, Math.PI * 2)
        ctx.fill()
      }
    }
  }

  // 2. Podcast Logo / Cover card (draggable + shape/scale customizable)
  if (L.logo.shape !== 'hidden') {
    const tilt = -0.058 + Math.sin(elapsed * 0.45) * 0.008
    drawPodcastLogo(ctx, scene.cover, coverCx, coverCy, coverSize, L.logo.shape === 'circle' ? 'circle' : 'card', {
      tilt: L.logo.shape === 'circle' ? 0 : tilt,
      cardBg: palette.bgBot,
      ringColor: 'rgba(255, 255, 255, 0.18)',
    })
  }

  // 3. Episode title + live running timecode (draggable + scalable)
  const baseCoverBottom = (tall ? 290 : compact ? 156 : 216) + (tall ? 202 : compact ? 105 : 150)
  const titleDx = L.title.dx * W
  const titleDy = L.title.dy * H
  const titleScale = Math.max(0.7, Math.min(1.4, L.title.scale))

  if (L.title.visible) {
    ctx.save()
    ctx.textBaseline = 'alphabetic'
    ctx.textAlign = 'left'
    const titleFont = titleFontFamily(scene.font)
    let timeY: number
    let timeX: number
    if (compact) {
      const tx = pad + 246 + titleDx
      const tw = W - (pad + 246) - pad
      const fs = Math.round(26 * titleScale)
      ctx.font = `600 ${fs}px ${titleFont}`
      ctx.fillStyle = palette.title
      const epTitleLines = wrapLine(ctx, `${shortTitle(scene.episode)}`, tw, 3)
      epTitleLines.forEach((line, idx) => ctx.fillText(line, tx, 114 + titleDy + idx * Math.round(fs * 1.44)))
      ctx.font = `400 ${Math.round(18 * titleScale)}px ${SERIF}`
      ctx.fillStyle = palette.muted
      ctx.fillText(`次要人生 · ${episodeLabel(scene.episode)}`, tx, 114 + titleDy + epTitleLines.length * Math.round(fs * 1.44) + 8)
      timeX = pad + titleDx
      timeY = 296 + titleDy
    } else {
      const fs = Math.round((tall ? 30 : 26) * titleScale)
      const lh = Math.round(fs * 1.46)
      const titleY = baseCoverBottom + (tall ? 78 : 54) + titleDy
      ctx.font = `600 ${fs}px ${titleFont}`
      ctx.fillStyle = palette.title
      const fullTitle = `${episodeLabel(scene.episode)} · ${shortTitle(scene.episode)}`
      const titleLines = wrapLine(ctx, fullTitle, W - pad * 2, 2)
      titleLines.forEach((line, idx) => ctx.fillText(line, pad + titleDx, titleY + idx * lh))
      timeX = pad + titleDx
      timeY = titleY + titleLines.length * lh + (tall ? 28 : 18)
    }

    const curText = timeLabel(absSec)
    const totalText = ` / ${timeLabel(scene.episode.durationSec)}`
    ctx.font = `600 ${Math.round(20 * titleScale)}px ${SANS}`
    ctx.fillStyle = palette.title
    ctx.fillText(curText, timeX, timeY)
    const curW = ctx.measureText(curText).width
    ctx.font = `400 ${Math.round(19 * titleScale)}px ${SANS}`
    ctx.fillStyle = palette.muted
    ctx.fillText(totalText, timeX + curW, timeY)
    ctx.restore()
  }

  // 4. Scrolling lyrics (draggable)
  const lyrDx = L.lyrics.dx * W
  const lyrDy = L.lyrics.dy * H
  const stageTop = (compact ? 314 : baseCoverBottom + (tall ? 194 : 150)) + lyrDy
  const stageBottom = H - (L.wave.visible ? 124 : 76) + lyrDy
  paintScrollingLyrics(ctx, scene, absSec, {
    stageTop,
    stageBottom,
    x: pad + lyrDx,
    focusRatio: 0.24,
    blurDistant: true,
    activeColor: palette.active,
    pastAlpha: 0.32,
    futureAlpha: 0.46,
    farAlpha: 0.2,
  })

  // 5. Optional waveform + progress bar + watermark
  if (L.wave.visible) {
    drawWaveform(ctx, W / 2 + L.wave.dx * W, H - 82 + L.wave.dy * H, elapsed, level, progress, palette.accent, `${palette.accent}33`, 26)
  }
  ctx.fillStyle = `${palette.accent}24`
  ctx.fillRect(pad, H - 42, W - pad * 2, 2)
  ctx.fillStyle = palette.accent
  ctx.fillRect(pad, H - 42, (W - pad * 2) * progress, 2)

  if (L.showWatermark) {
    ctx.font = `400 13.5px ${SANS}`
    ctx.fillStyle = palette.muted
    ctx.textAlign = 'right'
    ctx.fillText('贝儿说 · beiershuo.chenxi.dev', W - pad, H - 18)
    ctx.textAlign = 'left'
  }
}

function drawNebula(ctx: CanvasRenderingContext2D, scene: PreparedScene, L: StudioLayout, elapsed: number, level: number) {
  const { width: W, height: H, tint, startSec, durationSec } = scene
  const absSec = startSec + elapsed
  const progress = Math.min(1, Math.max(0, elapsed / Math.max(0.1, durationSec)))

  if (scene.preparedBg) {
    ctx.drawImage(scene.preparedBg, 0, 0)
  } else {
    const sky = ctx.createLinearGradient(0, 0, 0, H)
    sky.addColorStop(0, '#080b1f')
    sky.addColorStop(0.52, '#101536')
    sky.addColorStop(1, '#141a3f')
    ctx.fillStyle = sky
    ctx.fillRect(0, 0, W, H)

    const breath = 1 + Math.sin(elapsed * 0.9) * 0.06 + level * 0.14
    const gx1 = W * (0.76 + Math.sin(elapsed * 0.25) * 0.05)
    const gy1 = H * (0.2 + Math.cos(elapsed * 0.22) * 0.04)
    const g1 = ctx.createRadialGradient(gx1, gy1, 0, gx1, gy1, W * 0.7 * breath)
    g1.addColorStop(0, `${tint}46`)
    g1.addColorStop(0.5, `${tint}16`)
    g1.addColorStop(1, `${tint}00`)
    ctx.fillStyle = g1
    ctx.fillRect(0, 0, W, H)

    const gx2 = W * (0.22 + Math.cos(elapsed * 0.2) * 0.05)
    const gy2 = H * (0.74 + Math.sin(elapsed * 0.18) * 0.04)
    const g2 = ctx.createRadialGradient(gx2, gy2, 0, gx2, gy2, W * 0.64 * breath)
    g2.addColorStop(0, `${tint}2c`)
    g2.addColorStop(0.55, 'rgba(74, 90, 166, 0.14)')
    g2.addColorStop(1, 'rgba(74, 90, 166, 0)')
    ctx.fillStyle = g2
    ctx.fillRect(0, 0, W, H)
  }

  for (const star of scene.stars) {
    const sx = ((star.x + elapsed * star.speed * 0.28) % 1) * W
    const sy = ((star.y - elapsed * star.speed * 0.18 + 10) % 1) * H
    const twinkle = 0.55 + 0.45 * Math.sin(elapsed * 1.9 + star.phase)
    const starAlpha = star.alpha * twinkle * (scene.preparedBg ? 0.45 : 1)
    ctx.fillStyle = star.warm
      ? `rgba(255, 220, 178, ${starAlpha.toFixed(3)})`
      : `rgba(205, 214, 255, ${starAlpha.toFixed(3)})`
    ctx.beginPath()
    ctx.arc(sx, sy, star.r, 0, Math.PI * 2)
    ctx.fill()
  }

  const pad = 56
  const topY = H > 1000 ? 92 : H <= 760 ? 48 : 66
  const logoSize = 64 * Math.max(0.45, Math.min(1.65, L.logo.scale))
  if (L.logo.shape !== 'hidden') {
    const lx = pad + L.logo.dx * W + logoSize / 2
    const ly = topY + L.logo.dy * H + logoSize / 2
    drawPodcastLogo(ctx, scene.cover, lx, ly, logoSize, L.logo.shape === 'card' ? 'card' : 'circle', {
      ringColor: 'rgba(248, 242, 230, 0.38)',
    })
  }

  if (L.title.visible) {
    const tScale = Math.max(0.7, Math.min(1.4, L.title.scale))
    const tx = pad + 78 + L.title.dx * W
    const ty = topY + 4 + L.title.dy * H
    ctx.textBaseline = 'alphabetic'
    ctx.textAlign = 'left'
    ctx.font = `600 ${Math.round(23 * tScale)}px ${titleFontFamily(scene.font)}`
    ctx.fillStyle = '#f8f2e6'
    ctx.fillText('次要人生 · 贝儿说', tx, ty + Math.round(24 * tScale))
    ctx.font = `400 ${Math.round(16 * tScale)}px ${SANS}`
    ctx.fillStyle = 'rgba(217, 205, 184, 0.72)'
    ctx.fillText(`${episodeLabel(scene.episode)} · ${timeLabel(absSec)}`, tx, ty + Math.round(48 * tScale))
  }

  const stageTop = topY + 86 + L.lyrics.dy * H
  const stageBottom = H - (L.wave.visible ? (H > 1000 ? 236 : 196) : 148) + L.lyrics.dy * H
  paintScrollingLyrics(ctx, scene, absSec, {
    stageTop,
    stageBottom,
    x: pad + 8 + L.lyrics.dx * W,
    blurDistant: true,
    activeColor: '#f8f2e6',
    pastAlpha: 0.32,
    futureAlpha: 0.5,
    farAlpha: 0.22,
    activeShadow: `${tint}88`,
  })

  if (L.wave.visible) {
    drawWaveform(ctx, W / 2 + L.wave.dx * W, stageBottom + 36 + L.wave.dy * H, elapsed, level, progress, tint, 'rgba(241, 227, 200, 0.26)')
  }

  const footY = H - 86
  ctx.fillStyle = 'rgba(241, 227, 200, 0.14)'
  ctx.fillRect(pad, footY - 30, W - pad * 2, 2.5)
  ctx.fillStyle = '#f8f2e6'
  ctx.fillRect(pad, footY - 30, (W - pad * 2) * progress, 2.5)

  ctx.font = `600 21px ${titleFontFamily(scene.font)}`
  ctx.fillStyle = 'rgba(248, 242, 230, 0.88)'
  ctx.fillText(wrapLine(ctx, `${episodeLabel(scene.episode)} · ${shortTitle(scene.episode)}`, W - pad * 2, 1)[0] ?? '', pad, footY)

  if (L.showWatermark) {
    ctx.font = `400 15px ${SANS}`
    ctx.fillStyle = 'rgba(217, 205, 184, 0.54)'
    const sub = scene.chapterTitle ? `${scene.chapterTitle}  ·  beiershuo.chenxi.dev` : 'beiershuo.chenxi.dev'
    ctx.fillText(wrapLine(ctx, sub, W - pad * 2, 1)[0] ?? '', pad, footY + 26)
  }
}

function drawPaper(ctx: CanvasRenderingContext2D, scene: PreparedScene, L: StudioLayout, elapsed: number, level: number) {
  const { width: W, height: H, startSec, durationSec } = scene
  const absSec = startSec + elapsed
  const progress = Math.min(1, Math.max(0, elapsed / Math.max(0.1, durationSec)))
  const accent = '#a64132'
  const compact = H <= 760
  const tall = H > 1050

  if (scene.preparedBg) {
    ctx.drawImage(scene.preparedBg, 0, 0)
  } else {
    const bg = ctx.createLinearGradient(0, 0, W, H)
    bg.addColorStop(0, '#f7f1e5')
    bg.addColorStop(0.55, '#f2eadc')
    bg.addColorStop(1, '#eae0ce')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, W, H)
  }

  if (scene.grainTile) {
    const pat = ctx.createPattern(scene.grainTile, 'repeat')
    if (pat) {
      ctx.fillStyle = pat
      ctx.fillRect(0, 0, W, H)
    }
  }

  const inset = 30
  ctx.strokeStyle = 'rgba(38, 33, 27, 0.13)'
  ctx.lineWidth = 1
  ctx.strokeRect(inset, inset, W - inset * 2, H - inset * 2)

  const pad = 58
  const headerTop = tall ? 86 : compact ? 54 : 68
  const baseLogo = tall ? 136 : compact ? 92 : 114
  const logoSize = baseLogo * Math.max(0.45, Math.min(1.65, L.logo.scale))

  // Well-proportioned archival cover card (default card, draggable & scalable)
  if (L.logo.shape !== 'hidden') {
    const lx = pad + L.logo.dx * W + logoSize / 2
    const ly = headerTop + L.logo.dy * H + logoSize / 2
    drawPodcastLogo(ctx, scene.cover, lx, ly, logoSize, L.logo.shape === 'circle' ? 'circle' : 'card', {
      ringColor: 'rgba(38, 33, 27, 0.18)',
      cardBg: '#efe6d6',
    })
  }

  // Editorial book-page header block beside cover
  if (L.title.visible) {
    const tScale = Math.max(0.72, Math.min(1.38, L.title.scale))
    const tx = pad + (L.logo.shape === 'hidden' ? 0 : baseLogo + 24) + L.title.dx * W
    const tw = W - (pad + (L.logo.shape === 'hidden' ? 0 : baseLogo + 24)) - pad
    const ty = headerTop + L.title.dy * H

    ctx.textBaseline = 'alphabetic'
    ctx.textAlign = 'left'
    ctx.font = `500 ${Math.round(15 * tScale)}px ${SANS}`
    ctx.fillStyle = 'rgba(38, 33, 27, 0.52)'
    ctx.fillText(`次要人生 · ${episodeLabel(scene.episode)}`, tx, ty + Math.round(18 * tScale))

    const titleFs = Math.round((compact ? 21 : 25) * tScale)
    const titleLh = Math.round(titleFs * 1.42)
    ctx.font = `600 ${titleFs}px ${titleFontFamily(scene.font)}`
    ctx.fillStyle = '#1f1a15'
    const titleLines = wrapLine(ctx, shortTitle(scene.episode), tw, 2)
    titleLines.forEach((line, idx) => ctx.fillText(line, tx, ty + Math.round(24 * tScale) + titleFs + idx * titleLh))

    const timeY = ty + baseLogo - 4
    const curText = timeLabel(absSec)
    ctx.font = `600 ${Math.round(16 * tScale)}px ${SANS}`
    ctx.fillStyle = accent
    ctx.fillText(curText, tx, timeY)
    const curW = ctx.measureText(curText).width
    ctx.font = `400 ${Math.round(15 * tScale)}px ${SANS}`
    ctx.fillStyle = 'rgba(38, 33, 27, 0.45)'
    ctx.fillText(` / ${timeLabel(scene.episode.durationSec)}`, tx + curW, timeY)
  }

  const dividerY = headerTop + baseLogo + (tall ? 30 : 22)
  ctx.fillStyle = 'rgba(38, 33, 27, 0.14)'
  ctx.fillRect(pad, dividerY, W - pad * 2, 1)

  const stageTop = dividerY + 18 + L.lyrics.dy * H
  const stageBottom = H - (L.wave.visible ? 148 : 96) + L.lyrics.dy * H
  paintScrollingLyrics(ctx, scene, absSec, {
    stageTop,
    stageBottom,
    x: pad + 18 + L.lyrics.dx * W,
    focusRatio: 0.26,
    activeColor: '#1d1915',
    pastAlpha: 0.26,
    futureAlpha: 0.44,
    farAlpha: 0.18,
    activeBarColor: accent,
  })

  if (L.wave.visible) {
    drawWaveform(ctx, W / 2 + L.wave.dx * W, H - 102 + L.wave.dy * H, elapsed, level, progress, accent, 'rgba(38, 33, 27, 0.16)', 26)
  }

  ctx.fillStyle = 'rgba(38, 33, 27, 0.12)'
  ctx.fillRect(pad, H - 62, W - pad * 2, 1.5)
  ctx.fillStyle = accent
  ctx.fillRect(pad, H - 62, (W - pad * 2) * progress, 1.5)

  if (L.showWatermark) {
    ctx.font = `400 14px ${SANS}`
    ctx.fillStyle = 'rgba(38, 33, 27, 0.48)'
    ctx.textAlign = 'left'
    if (scene.chapterTitle) {
      ctx.fillText(wrapLine(ctx, scene.chapterTitle, W - pad * 2 - 210, 1)[0] ?? '', pad, H - 36)
    }
    ctx.textAlign = 'right'
    ctx.fillText('贝儿说 · beiershuo.chenxi.dev', W - pad, H - 36)
    ctx.textAlign = 'left'
  }
}

function drawCinema(ctx: CanvasRenderingContext2D, scene: PreparedScene, L: StudioLayout, elapsed: number, level: number) {
  const { width: W, height: H, tint, cues, wrapped, fontSize, font, startSec, durationSec } = scene
  const absSec = startSec + elapsed
  const progress = Math.min(1, Math.max(0, elapsed / Math.max(0.1, durationSec)))

  if (scene.preparedBg) {
    ctx.drawImage(scene.preparedBg, 0, 0)
  } else {
    ctx.fillStyle = '#07080d'
    ctx.fillRect(0, 0, W, H)

    const breath = 1 + Math.sin(elapsed * 0.7) * 0.08 + level * 0.18
    const bx = W * (0.5 + Math.sin(elapsed * 0.28) * 0.14)
    const by = H * (0.42 + Math.cos(elapsed * 0.22) * 0.06)
    const bokeh = ctx.createRadialGradient(bx, by, 0, bx, by, W * 0.56 * breath)
    bokeh.addColorStop(0, `${tint}38`)
    bokeh.addColorStop(0.45, 'rgba(232, 196, 141, 0.10)')
    bokeh.addColorStop(1, 'rgba(7, 8, 13, 0)')
    ctx.fillStyle = bokeh
    ctx.fillRect(0, 0, W, H)
  }

  if (scene.grainTile) {
    const pat = ctx.createPattern(scene.grainTile, 'repeat')
    if (pat) {
      ctx.fillStyle = pat
      ctx.fillRect(0, 0, W, H)
    }
  }

  const barH = H > 1000 ? 118 : H <= 760 ? 72 : 84
  ctx.fillStyle = '#030408'
  ctx.fillRect(0, 0, W, barH)
  ctx.fillRect(0, H - barH, W, barH)
  ctx.fillStyle = 'rgba(232, 196, 141, 0.16)'
  ctx.fillRect(0, barH, W, 1)
  ctx.fillRect(0, H - barH, W, 1)

  const pad = 48
  const logoSize = 44 * Math.max(0.45, Math.min(1.65, L.logo.scale))
  if (L.logo.shape !== 'hidden') {
    const lx = pad + L.logo.dx * W + logoSize / 2
    const ly = (barH - logoSize) / 2 + L.logo.dy * H + logoSize / 2
    drawPodcastLogo(ctx, scene.cover, lx, ly, logoSize, L.logo.shape === 'card' ? 'card' : 'circle', {
      ringColor: 'rgba(232, 196, 141, 0.42)',
    })
  }

  if (L.title.visible) {
    const tScale = Math.max(0.7, Math.min(1.4, L.title.scale))
    const tx = pad + (L.logo.shape === 'hidden' ? 0 : 56) + L.title.dx * W
    const ty = barH / 2 + L.title.dy * H
    ctx.textBaseline = 'middle'
    ctx.font = `400 ${Math.round(16 * tScale)}px ${SERIF}`
    ctx.fillStyle = 'rgba(241, 227, 200, 0.8)'
    ctx.textAlign = 'left'
    ctx.fillText(`次要人生 · ${episodeLabel(scene.episode)}`, tx, ty)

    ctx.font = `400 ${Math.round(15 * tScale)}px ${SANS}`
    ctx.fillStyle = 'rgba(232, 196, 141, 0.78)'
    ctx.textAlign = 'right'
    ctx.fillText(`●  ${timeLabel(absSec)}`, W - pad + L.title.dx * W, ty)
  }

  const focusPos = continuousFocus(cues, absSec)
  const lineH = Math.round(fontSize * 1.62)
  const midX = W / 2 + L.lyrics.dx * W
  const midY = H * 0.51 + L.lyrics.dy * H
  const family = lyricFontFamily(font)

  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'

  const lo = Math.max(0, Math.min(cues.length - 1, Math.floor(focusPos)))
  const hi = Math.max(0, Math.min(cues.length - 1, Math.ceil(focusPos)))
  const indices = lo === hi ? [lo] : [lo, hi]

  for (const idx of indices) {
    const signedD = idx - focusPos
    const absD = Math.abs(signedD)
    const alpha = 1 - smoothstep(0, 1, absD)
    if (alpha <= 0.02) continue
    const lines = wrapped[idx] ?? []
    const totalH = lines.length * lineH
    const driftY = signedD * 28
    const blurPx = smoothstep(0.15, 1, absD) * 4.5

    ctx.save()
    ctx.globalAlpha = clamp01(alpha)
    ctx.font = `600 ${fontSize}px ${family}`
    ctx.fillStyle = '#faf4e8'
    ctx.shadowColor = 'rgba(232, 196, 141, 0.34)'
    ctx.shadowBlur = 24 * alpha
    if (blurPx > 0.15 && 'filter' in ctx) ctx.filter = `blur(${blurPx.toFixed(2)}px)`
    const startY = midY - totalH / 2 + fontSize + driftY
    lines.forEach((line, lIdx) => {
      ctx.fillText(line, midX, startY + lIdx * lineH)
    })
    ctx.restore()
  }

  const settledIdx = Math.round(focusPos)
  if (settledIdx > 0) {
    const settleAlpha = (1 - Math.abs(settledIdx - focusPos) * 2) * 0.24
    if (settleAlpha > 0.02) {
      const prevLines = wrapped[settledIdx - 1]
      const curH = (wrapped[settledIdx]?.length ?? 1) * lineH
      ctx.save()
      ctx.globalAlpha = clamp01(settleAlpha)
      ctx.font = `400 ${Math.round(fontSize * 0.6)}px ${family}`
      ctx.fillStyle = '#d9cdb8'
      ctx.fillText(prevLines[prevLines.length - 1], midX, midY - curH / 2 - 42)
      ctx.restore()
    }
  }

  if (L.wave.visible) {
    const curH = (wrapped[settledIdx]?.length ?? 1) * lineH
    const pulseW = 48 + level * 110
    ctx.fillStyle = 'rgba(232, 196, 141, 0.62)'
    ctx.fillRect(W / 2 + L.wave.dx * W - pulseW / 2, midY + curH / 2 + 42 + L.wave.dy * H, pulseW, 2.5)
  }

  ctx.fillStyle = 'rgba(241, 227, 200, 0.14)'
  ctx.fillRect(0, H - barH, W, 2.5)
  ctx.fillStyle = '#e8c48d'
  ctx.fillRect(0, H - barH, W * progress, 2.5)

  ctx.textBaseline = 'middle'
  ctx.textAlign = 'center'
  ctx.font = `400 18px ${titleFontFamily(scene.font)}`
  ctx.fillStyle = 'rgba(241, 227, 200, 0.78)'
  ctx.fillText(wrapLine(ctx, shortTitle(scene.episode), W - pad * 2, 1)[0] ?? '', W / 2, H - barH / 2 - (L.showWatermark ? 9 : 0))
  if (L.showWatermark) {
    ctx.font = `400 13px ${SANS}`
    ctx.fillStyle = 'rgba(217, 205, 184, 0.44)'
    ctx.fillText('贝儿说 · beiershuo.chenxi.dev', W / 2, H - barH / 2 + 16)
  }
  ctx.textAlign = 'left'
}

function drawVinyl(ctx: CanvasRenderingContext2D, scene: PreparedScene, L: StudioLayout, elapsed: number, level: number) {
  const { width: W, height: H, tint, startSec, durationSec } = scene
  const absSec = startSec + elapsed
  const progress = Math.min(1, Math.max(0, elapsed / Math.max(0.1, durationSec)))
  const gold = '#e0be8a'

  if (scene.preparedBg) {
    ctx.drawImage(scene.preparedBg, 0, 0)
  } else {
    const bg = ctx.createLinearGradient(0, 0, 0, H)
    bg.addColorStop(0, '#140f15')
    bg.addColorStop(0.5, '#1d1620')
    bg.addColorStop(1, '#120e15')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, W, H)
  }

  const logoScale = Math.max(0.45, Math.min(1.65, L.logo.scale))
  const cx = W / 2 + L.logo.dx * W
  const cy = (H > 1000 ? 370 : H <= 760 ? 226 : 285) + L.logo.dy * H
  const discR = (H > 1000 ? 195 : H <= 760 ? 132 : 165) * logoScale

  if (L.logo.shape !== 'hidden') {
    if (L.logo.shape === 'card') {
      drawPodcastLogo(ctx, scene.cover, cx, cy, discR * 1.68, 'card', {
        tilt: -0.04 + Math.sin(elapsed * 0.45) * 0.008,
        ringColor: 'rgba(224, 190, 138, 0.35)',
      })
    } else {
      const halo = ctx.createRadialGradient(cx, cy, discR * 0.7, cx, cy, discR * (1.42 + level * 0.22))
      halo.addColorStop(0, `${tint}42`)
      halo.addColorStop(0.55, 'rgba(224, 190, 138, 0.14)')
      halo.addColorStop(1, 'rgba(20, 15, 21, 0)')
      ctx.fillStyle = halo
      ctx.fillRect(0, 0, W, H)

      ctx.save()
      ctx.translate(cx, cy)
      ctx.rotate(elapsed * 0.55)

      const discGrad = ctx.createRadialGradient(0, 0, discR * 0.25, 0, 0, discR)
      discGrad.addColorStop(0, '#1e1b22')
      discGrad.addColorStop(0.7, '#0f0d12')
      discGrad.addColorStop(1, '#1b1820')
      ctx.fillStyle = discGrad
      ctx.beginPath()
      ctx.arc(0, 0, discR, 0, Math.PI * 2)
      ctx.fill()

      ctx.lineWidth = 1
      for (let r = discR * 0.42; r < discR - 8; r += 8) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.055)'
        ctx.beginPath()
        ctx.arc(0, 0, r, 0, Math.PI * 2)
        ctx.stroke()
      }

      const sheen = ctx.createLinearGradient(-discR, -discR, discR, discR)
      sheen.addColorStop(0, 'rgba(255, 245, 230, 0)')
      sheen.addColorStop(0.46, 'rgba(255, 245, 230, 0.08)')
      sheen.addColorStop(0.54, 'rgba(255, 245, 230, 0)')
      ctx.fillStyle = sheen
      ctx.beginPath()
      ctx.arc(0, 0, discR, 0, Math.PI * 2)
      ctx.fill()

      const labelR = discR * 0.36
      if (scene.cover) {
        ctx.save()
        ctx.beginPath()
        ctx.arc(0, 0, labelR, 0, Math.PI * 2)
        ctx.clip()
        ctx.drawImage(scene.cover, -labelR, -labelR, labelR * 2, labelR * 2)
        ctx.restore()
      }
      ctx.strokeStyle = gold
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.arc(0, 0, labelR, 0, Math.PI * 2)
      ctx.stroke()

      ctx.fillStyle = '#140f15'
      ctx.beginPath()
      ctx.arc(0, 0, 8, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()

      ctx.strokeStyle = 'rgba(224, 190, 138, 0.25)'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.arc(cx, cy, discR + 1, 0, Math.PI * 2)
      ctx.stroke()
    }
  }

  if (L.title.visible) {
    const tScale = Math.max(0.7, Math.min(1.4, L.title.scale))
    ctx.textBaseline = 'alphabetic'
    ctx.textAlign = 'center'
    ctx.font = `400 ${Math.round(16 * tScale)}px ${SERIF}`
    ctx.fillStyle = 'rgba(224, 190, 138, 0.82)'
    ctx.fillText(
      `次要人生 · ${episodeLabel(scene.episode)} · ${timeLabel(absSec)}`,
      W / 2 + L.title.dx * W,
      (H > 1000 ? 104 : H <= 760 ? 54 : 74) + L.title.dy * H,
    )
  }

  const baseDiscBottom = H > 1000 ? 370 + 195 : H <= 760 ? 226 + 132 : 285 + 165
  const stageTop = baseDiscBottom + 28 + L.lyrics.dy * H
  const stageBottom = H - (H > 1000 ? 184 : 148) + L.lyrics.dy * H
  paintScrollingLyrics(ctx, scene, absSec, {
    stageTop,
    stageBottom,
    x: W / 2 + L.lyrics.dx * W,
    align: 'center',
    blurDistant: true,
    activeColor: '#faf2e6',
    pastAlpha: 0.28,
    futureAlpha: 0.48,
    farAlpha: 0.2,
    activeShadow: 'rgba(224, 190, 138, 0.45)',
  })

  const pad = 56
  const footY = H - 78
  if (L.wave.visible) {
    drawWaveform(ctx, W / 2 + L.wave.dx * W, footY - 46 + L.wave.dy * H, elapsed, level, progress, gold, 'rgba(224, 190, 138, 0.22)', 24)
  }
  ctx.fillStyle = 'rgba(224, 190, 138, 0.16)'
  ctx.fillRect(pad, footY - 22, W - pad * 2, 2)
  ctx.fillStyle = gold
  ctx.fillRect(pad, footY - 22, (W - pad * 2) * progress, 2)

  ctx.textAlign = 'center'
  ctx.font = `600 19px ${titleFontFamily(scene.font)}`
  ctx.fillStyle = 'rgba(248, 240, 228, 0.88)'
  ctx.fillText(wrapLine(ctx, shortTitle(scene.episode), W - pad * 2, 1)[0] ?? '', W / 2, footY + 4)
  if (L.showWatermark) {
    ctx.font = `400 13.5px ${SANS}`
    ctx.fillStyle = 'rgba(217, 205, 184, 0.5)'
    ctx.fillText('贝儿说 · beiershuo.chenxi.dev', W / 2, footY + 26)
  }
  ctx.textAlign = 'left'
}

/** Paint a single video frame at local clip time `elapsed` (0 .. scene.durationSec) with voice amplitude `level` (0..1). */
export function drawQuoteVideoFrame(
  ctx: CanvasRenderingContext2D,
  scene: PreparedScene,
  elapsed: number,
  level = 0.25,
  layoutOverride?: StudioLayout,
) {
  const L = layoutOverride ?? scene.layout
  if (scene.style === 'burgundy') {
    drawEditorialCover(ctx, scene, L, elapsed, level, {
      bgTop: '#4e141f', bgMid: '#3f0e17', bgBot: '#2d0910',
      dot: 'rgba(255, 224, 212, 0.08)', accent: '#f0cbb0',
      title: 'rgba(248, 236, 224, 0.92)', active: '#ffffff',
      muted: 'rgba(235, 204, 196, 0.48)', far: 'rgba(235, 204, 196, 0.24)',
    })
  } else if (scene.style === 'forest') {
    drawEditorialCover(ctx, scene, L, elapsed, level, {
      bgTop: '#133028', bgMid: '#0e251f', bgBot: '#081814',
      dot: 'rgba(214, 242, 226, 0.07)', accent: '#bfe9cf',
      title: 'rgba(236, 244, 238, 0.92)', active: '#f7fbf8',
      muted: 'rgba(196, 220, 208, 0.46)', far: 'rgba(196, 220, 208, 0.22)',
    })
  } else if (scene.style === 'paper') {
    drawPaper(ctx, scene, L, elapsed, level)
  } else if (scene.style === 'cinema') {
    drawCinema(ctx, scene, L, elapsed, level)
  } else if (scene.style === 'vinyl') {
    drawVinyl(ctx, scene, L, elapsed, level)
  } else {
    drawNebula(ctx, scene, L, elapsed, level)
  }
}

/** Export a crisp still PNG of the current style & frame (handy as a Xiaohongshu video cover!). */
export async function renderStyleCoverPng(spec: QuoteVideoSpec, elapsed = 0.6): Promise<Blob> {
  const scene = await prepareQuoteScene(spec)
  const canvas = document.createElement('canvas')
  canvas.width = scene.width
  canvas.height = scene.height
  drawQuoteVideoFrame(canvas.getContext('2d')!, scene, elapsed, 0.35)
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('封面生成失败'))), 'image/png'),
  )
}

async function fetchEpisodeAudio(
  episode: Episode,
  onProgress: (pct: number, label: string) => void,
  signal?: AbortSignal,
): Promise<AudioBuffer> {
  const cached = audioCache.get(episode.id)
  if (cached) return cached
  if (!episode.audioUrl) throw new Error('这一期暂无公开音频源')

  onProgress(4, '正在获取原声音频…')
  const response = await fetch(`/api/audio/${encodeURIComponent(episode.id)}`, { signal, credentials: 'same-origin' })
  if (!response.ok) throw new Error(`音频获取失败（HTTP ${response.status}），请稍后再试`)

  const total = Number(response.headers.get('content-length') || 0)
  const reader = response.body?.getReader()
  let arrayBuffer: ArrayBuffer
  if (reader && total > 0) {
    const chunks: Uint8Array[] = []
    let received = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        received += value.length
        const pct = Math.min(38, 4 + Math.round((received / total) * 34))
        onProgress(pct, `正在下载原声 (${Math.round((received / total) * 100)}%)…`)
      }
    }
    const merged = new Uint8Array(received)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.length
    }
    arrayBuffer = merged.buffer
  } else {
    arrayBuffer = await response.arrayBuffer()
  }

  onProgress(42, '正在解码原声波形…')
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  const ctx = new AudioCtx()
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer)
    if (audioCache.size >= 2) {
      const oldest = audioCache.keys().next().value
      if (oldest) audioCache.delete(oldest)
    }
    audioCache.set(episode.id, decoded)
    return decoded
  } finally {
    await ctx.close().catch(() => {})
  }
}

function sliceAudio(buffer: AudioBuffer, startSec: number, durationSec: number) {
  const sr = buffer.sampleRate
  const channels = Math.min(2, buffer.numberOfChannels)
  const startSample = Math.max(0, Math.floor(startSec * sr))
  const length = Math.min(buffer.length - startSample, Math.floor(durationSec * sr))
  if (length <= 0) throw new Error('音频片段超出本集时长')

  const fadeIn = Math.min(Math.floor(sr * 0.2), Math.floor(length / 6))
  const fadeOut = Math.min(Math.floor(sr * 0.55), Math.floor(length / 4))
  const planes: Float32Array<ArrayBuffer>[] = []
  for (let ch = 0; ch < channels; ch += 1) {
    const src = buffer.getChannelData(ch)
    const out = new Float32Array(length)
    for (let i = 0; i < length; i += 1) {
      let gain = 1
      if (i < fadeIn) gain = i / fadeIn
      else if (i > length - fadeOut) gain = Math.max(0, (length - i) / fadeOut)
      out[i] = src[startSample + i] * gain
    }
    planes.push(out)
  }

  const totalFrames = Math.ceil((length / sr) * FPS)
  const samplesPerFrame = Math.max(1, Math.floor(sr / FPS))
  const levels = new Float32Array(totalFrames)
  const mono = planes[0]
  let peak = 0.05
  for (let f = 0; f < totalFrames; f += 1) {
    const from = f * samplesPerFrame
    const to = Math.min(length, from + samplesPerFrame)
    let sum = 0
    for (let i = from; i < to; i += 4) sum += mono[i] * mono[i]
    const rms = Math.sqrt(sum / Math.max(1, (to - from) / 4))
    levels[f] = rms
    if (rms > peak) peak = rms
  }
  for (let f = 0; f < totalFrames; f += 1) {
    levels[f] = Math.min(1, levels[f] / peak)
  }

  return { sampleRate: sr, channels, length, planes, levels }
}

async function canUseWebCodecs(width: number, height: number, sampleRate: number, channels: number): Promise<string | null> {
  if (typeof VideoEncoder === 'undefined' || typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    return null
  }
  try {
    const audioSupport = await AudioEncoder.isConfigSupported({
      codec: 'mp4a.40.2',
      sampleRate,
      numberOfChannels: channels,
      bitrate: 128_000,
    })
    if (!audioSupport.supported) return null
    for (const codec of ['avc1.42001f', 'avc1.640028', 'avc1.4d001f']) {
      const videoSupport = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate: 2_600_000,
        framerate: FPS,
      })
      if (videoSupport.supported) return codec
    }
  } catch {
    return null
  }
  return null
}

/** Export a lyric clip video with real podcast audio (offline WebCodecs MP4, or MediaRecorder fallback). */
export async function renderQuoteVideo(
  spec: QuoteVideoSpec,
  onProgress: (pct: number, label: string) => void,
  signal?: AbortSignal,
): Promise<VideoResult> {
  const scene = await prepareQuoteScene(spec)
  const audioBuffer = await fetchEpisodeAudio(spec.episode, onProgress, signal)
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError')

  const sliced = sliceAudio(audioBuffer, scene.startSec, scene.durationSec)
  const actualDuration = sliced.length / sliced.sampleRate
  scene.durationSec = actualDuration

  const videoCodec = await canUseWebCodecs(scene.width, scene.height, sliced.sampleRate, sliced.channels)
  if (videoCodec) {
    return encodeWebCodecsMp4(scene, sliced, videoCodec, onProgress, signal)
  }
  return encodeMediaRecorderFallback(scene, sliced, onProgress, signal)
}

async function encodeWebCodecsMp4(
  scene: PreparedScene,
  sliced: ReturnType<typeof sliceAudio>,
  videoCodec: string,
  onProgress: (pct: number, label: string) => void,
  signal?: AbortSignal,
): Promise<VideoResult> {
  onProgress(48, '正在编码原声与画面…')
  const target = new ArrayBufferTarget()
  const muxer = new Muxer({
    target,
    video: { codec: 'avc', width: scene.width, height: scene.height },
    audio: { codec: 'aac', numberOfChannels: sliced.channels, sampleRate: sliced.sampleRate },
    fastStart: 'in-memory',
  })

  let encodeError: Error | null = null
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: err => { encodeError = err },
  })
  videoEncoder.configure({
    codec: videoCodec,
    width: scene.width,
    height: scene.height,
    bitrate: 2_600_000,
    framerate: FPS,
  })

  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
    error: err => { encodeError = err },
  })
  audioEncoder.configure({
    codec: 'mp4a.40.2',
    numberOfChannels: sliced.channels,
    sampleRate: sliced.sampleRate,
    bitrate: 128_000,
  })

  const chunkFrames = sliced.sampleRate
  for (let offset = 0; offset < sliced.length; offset += chunkFrames) {
    if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
    if (encodeError) throw encodeError
    const count = Math.min(chunkFrames, sliced.length - offset)
    const planar = new Float32Array(count * sliced.channels)
    for (let ch = 0; ch < sliced.channels; ch += 1) {
      planar.set(sliced.planes[ch].subarray(offset, offset + count), ch * count)
    }
    const audioData = new AudioData({
      format: 'f32-planar',
      sampleRate: sliced.sampleRate,
      numberOfFrames: count,
      numberOfChannels: sliced.channels,
      timestamp: Math.round((offset / sliced.sampleRate) * 1_000_000),
      data: planar,
    })
    audioEncoder.encode(audioData)
    audioData.close()
  }

  const canvas = document.createElement('canvas')
  canvas.width = scene.width
  canvas.height = scene.height
  const ctx = canvas.getContext('2d')!
  const totalFrames = Math.ceil(scene.durationSec * FPS)
  const frameDurationUs = Math.round(1_000_000 / FPS)

  for (let frame = 0; frame < totalFrames; frame += 1) {
    if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
    if (encodeError) throw encodeError
    while (videoEncoder.encodeQueueSize > 8) {
      await new Promise(resolve => setTimeout(resolve, 8))
    }
    const elapsed = frame / FPS
    const level = sliced.levels[Math.min(frame, sliced.levels.length - 1)] ?? 0
    drawQuoteVideoFrame(ctx, scene, elapsed, level)
    const vf = new VideoFrame(canvas, {
      timestamp: Math.round(elapsed * 1_000_000),
      duration: frameDurationUs,
    })
    videoEncoder.encode(vf, { keyFrame: frame % (FPS * 2) === 0 })
    vf.close()

    if (frame % 10 === 0 || frame === totalFrames - 1) {
      const pct = 50 + Math.round(((frame + 1) / totalFrames) * 46)
      onProgress(pct, `正在合成视频 (${Math.min(Math.ceil(elapsed), Math.ceil(scene.durationSec))}/${Math.ceil(scene.durationSec)} 秒)…`)
      await new Promise(resolve => setTimeout(resolve, 0))
    }
  }

  onProgress(98, '正在封装 MP4…')
  await Promise.all([videoEncoder.flush(), audioEncoder.flush()])
  videoEncoder.close()
  audioEncoder.close()
  if (encodeError) throw encodeError

  muxer.finalize()
  return {
    blob: new Blob([target.buffer], { type: 'video/mp4' }),
    ext: 'mp4',
    mime: 'video/mp4',
    durationSec: scene.durationSec,
  }
}

async function encodeMediaRecorderFallback(
  scene: PreparedScene,
  sliced: ReturnType<typeof sliceAudio>,
  onProgress: (pct: number, label: string) => void,
  signal?: AbortSignal,
): Promise<VideoResult> {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('当前浏览器暂不支持视频导出，请使用 Chrome、Edge 或 Safari')
  }
  const mime = ['video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    .find(type => MediaRecorder.isTypeSupported(type)) ?? 'video/webm'
  const ext: 'mp4' | 'webm' = mime.startsWith('video/mp4') ? 'mp4' : 'webm'

  const canvas = document.createElement('canvas')
  canvas.width = scene.width
  canvas.height = scene.height
  const ctx = canvas.getContext('2d')!
  const stream = canvas.captureStream(FPS)

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  const audioCtx = new AudioCtx({ sampleRate: sliced.sampleRate })
  const dest = audioCtx.createMediaStreamDestination()
  const clipBuf = audioCtx.createBuffer(sliced.channels, sliced.length, sliced.sampleRate)
  for (let ch = 0; ch < sliced.channels; ch += 1) clipBuf.copyToChannel(sliced.planes[ch], ch)
  const source = audioCtx.createBufferSource()
  source.buffer = clipBuf
  source.connect(dest)
  for (const track of dest.stream.getAudioTracks()) stream.addTrack(track)

  const chunks: BlobPart[] = []
  const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_600_000 })
  recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data) }

  return new Promise<VideoResult>((resolve, reject) => {
    const startMs = performance.now()
    let raf = 0
    const finish = () => {
      cancelAnimationFrame(raf)
      try { source.stop() } catch { /* ended */ }
      void audioCtx.close().catch(() => {})
    }
    if (signal) {
      signal.addEventListener('abort', () => {
        finish()
        if (recorder.state !== 'inactive') recorder.stop()
        reject(new DOMException('已取消', 'AbortError'))
      }, { once: true })
    }
    recorder.onerror = () => { finish(); reject(new Error('视频录制失败')) }
    recorder.onstop = () => {
      finish()
      resolve({ blob: new Blob(chunks, { type: mime }), ext, mime, durationSec: scene.durationSec })
    }

    recorder.start(250)
    source.start()
    const step = () => {
      const elapsed = (performance.now() - startMs) / 1000
      const frameIdx = Math.min(sliced.levels.length - 1, Math.floor(elapsed * FPS))
      drawQuoteVideoFrame(ctx, scene, Math.min(elapsed, scene.durationSec), sliced.levels[frameIdx] ?? 0)
      onProgress(50 + Math.min(48, Math.round((elapsed / scene.durationSec) * 48)), `正在实时录制视频 (${Math.min(Math.ceil(elapsed), Math.ceil(scene.durationSec))}/${Math.ceil(scene.durationSec)} 秒)…`)
      if (elapsed >= scene.durationSec) {
        if (recorder.state !== 'inactive') recorder.stop()
        return
      }
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
  })
}
