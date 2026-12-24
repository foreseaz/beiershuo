/**
 * Pure-frontend audiogram / starry lyric video generator.
 *
 * Slices the exact audio clip directly from Xiaoyuzhou's CORS-enabled audio CDN, computes per-frame
 * voice amplitude for a living starlight waveform, draws drifting nebula & synced Songti serif lyrics
 * onto a Canvas, and encodes an MP4 offline via WebCodecs + mp4-muxer (with MediaRecorder fallback).
 */

import { ArrayBufferTarget, Muxer } from 'mp4-muxer'
import { episodeLabel, shortTitle, timeLabel, type Episode } from './domain'
import type { LyricCue } from './transcripts'

export type VideoAspect = '3:4' | '9:16'

export type QuoteVideoSpec = {
  episode: Episode
  cues: LyricCue[]
  tint: string
  aspect: VideoAspect
  chapterTitle?: string
}

export type VideoResult = {
  blob: Blob
  ext: 'mp4' | 'webm'
  mime: string
  durationSec: number
}

const SERIF = '"Beier Serif", "Source Han Serif SC", "Noto Serif SC", "Songti SC", serif'
const SANS = '-apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
const FPS = 30
const MAX_CLIP_SEC = 60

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
  return aspect === '3:4' ? { width: 720, height: 960 } : { width: 720, height: 1280 }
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

export type PreparedScene = {
  width: number
  height: number
  startSec: number
  durationSec: number
  cues: LyricCue[]
  tint: string
  episode: Episode
  chapterTitle?: string
  cover: HTMLImageElement | null
  stars: ReturnType<typeof makeStars>
  wrapped: string[][]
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
  const durationSec = Math.max(2, Math.min(MAX_CLIP_SEC, rawEnd - rawStart))

  const probe = document.createElement('canvas').getContext('2d')!
  const fontSize = spec.aspect === '9:16' ? 36 : 34
  probe.font = `600 ${fontSize}px ${SERIF}`
  const wrapped = spec.cues.map(cue => wrapLine(probe, cue.text, width - 128, 4))

  return {
    width,
    height,
    startSec: rawStart,
    durationSec,
    cues: spec.cues,
    tint: spec.tint,
    episode: spec.episode,
    chapterTitle: spec.chapterTitle,
    cover,
    stars: makeStars(spec.episode.id),
    wrapped,
  }
}

/** Paint a single video frame at local clip time `elapsed` (0 .. scene.durationSec) with voice amplitude `level` (0..1). */
export function drawQuoteVideoFrame(
  ctx: CanvasRenderingContext2D,
  scene: PreparedScene,
  elapsed: number,
  level = 0.25,
) {
  const { width: W, height: H, tint, cues, wrapped, startSec, durationSec } = scene
  const absSec = startSec + elapsed
  const progress = Math.min(1, Math.max(0, elapsed / Math.max(0.1, durationSec)))

  // 1. Night sky gradient
  const sky = ctx.createLinearGradient(0, 0, 0, H)
  sky.addColorStop(0, '#080b1f')
  sky.addColorStop(0.52, '#101536')
  sky.addColorStop(1, '#141a3f')
  ctx.fillStyle = sky
  ctx.fillRect(0, 0, W, H)

  // 2. Breathing nebula glows tinted with the episode's primary topic color
  const breath = 1 + Math.sin(elapsed * 0.9) * 0.06 + level * 0.14
  const gx1 = W * (0.76 + Math.sin(elapsed * 0.25) * 0.05)
  const gy1 = H * (0.2 + Math.cos(elapsed * 0.22) * 0.04)
  const g1 = ctx.createRadialGradient(gx1, gy1, 0, gx1, gy1, W * 0.68 * breath)
  g1.addColorStop(0, `${tint}44`)
  g1.addColorStop(0.5, `${tint}16`)
  g1.addColorStop(1, `${tint}00`)
  ctx.fillStyle = g1
  ctx.fillRect(0, 0, W, H)

  const gx2 = W * (0.22 + Math.cos(elapsed * 0.2) * 0.05)
  const gy2 = H * (0.74 + Math.sin(elapsed * 0.18) * 0.04)
  const g2 = ctx.createRadialGradient(gx2, gy2, 0, gx2, gy2, W * 0.62 * breath)
  g2.addColorStop(0, `${tint}2a`)
  g2.addColorStop(0.55, 'rgba(74, 90, 166, 0.14)')
  g2.addColorStop(1, 'rgba(74, 90, 166, 0)')
  ctx.fillStyle = g2
  ctx.fillRect(0, 0, W, H)

  // 3. Drifting twinkling starfield
  for (const star of scene.stars) {
    const sx = ((star.x + elapsed * star.speed * 0.28) % 1) * W
    const sy = ((star.y - elapsed * star.speed * 0.18 + 10) % 1) * H
    const twinkle = 0.55 + 0.45 * Math.sin(elapsed * 1.9 + star.phase)
    ctx.fillStyle = star.warm
      ? `rgba(255, 220, 178, ${(star.alpha * twinkle).toFixed(3)})`
      : `rgba(205, 214, 255, ${(star.alpha * twinkle).toFixed(3)})`
    ctx.beginPath()
    ctx.arc(sx, sy, star.r, 0, Math.PI * 2)
    ctx.fill()
  }

  // 4. Top header
  const pad = 56
  const topY = H > 1000 ? 92 : 68
  if (scene.cover) {
    const cs = 48
    ctx.save()
    ctx.beginPath()
    ctx.arc(pad + cs / 2, topY + cs / 2, cs / 2, 0, Math.PI * 2)
    ctx.clip()
    ctx.drawImage(scene.cover, pad, topY, cs, cs)
    ctx.restore()
    ctx.strokeStyle = 'rgba(248, 242, 230, 0.35)'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.arc(pad + cs / 2, topY + cs / 2, cs / 2 + 1, 0, Math.PI * 2)
    ctx.stroke()
  }
  ctx.textBaseline = 'alphabetic'
  ctx.font = `600 22px ${SERIF}`
  ctx.fillStyle = '#f8f2e6'
  ctx.fillText('次要人生 · 贝儿说', pad + 64, topY + 22)
  ctx.font = `400 16px ${SANS}`
  ctx.fillStyle = 'rgba(217, 205, 184, 0.68)'
  ctx.fillText(`${episodeLabel(scene.episode)} · ${timeLabel(absSec)}`, pad + 64, topY + 44)

  // 5. Synced karaoke lyrics stage (clipped softly to center region)
  const stageTop = topY + 96
  const stageBottom = H - (H > 1000 ? 250 : 210)
  const stageMid = (stageTop + stageBottom) / 2
  const fontSize = H > 1000 ? 36 : 34
  const lineH = Math.round(fontSize * 1.58)
  const blockGap = 28

  // Find active cue index & fractional scroll center
  let activeIdx = 0
  for (let i = 0; i < cues.length; i += 1) {
    if (absSec >= cues[i].startSec - 0.1) activeIdx = i
  }
  const blockHeights = wrapped.map(lines => lines.length * lineH + blockGap)
  const blockCenters: number[] = []
  let accY = 0
  for (let i = 0; i < blockHeights.length; i += 1) {
    blockCenters.push(accY + (blockHeights[i] - blockGap) / 2)
    accY += blockHeights[i]
  }
  // Smooth ease between active cue and the next cue right before transition
  let focusY = blockCenters[activeIdx] ?? 0
  if (activeIdx + 1 < cues.length) {
    const nextStart = cues[activeIdx + 1].startSec
    const lead = 0.35
    if (absSec > nextStart - lead) {
      const t = Math.min(1, Math.max(0, (absSec - (nextStart - lead)) / lead))
      const ease = t * t * (3 - 2 * t)
      focusY = blockCenters[activeIdx] + (blockCenters[activeIdx + 1] - blockCenters[activeIdx]) * ease
    }
  }

  ctx.save()
  ctx.beginPath()
  ctx.rect(0, stageTop, W, stageBottom - stageTop)
  ctx.clip()

  const originY = stageMid - focusY
  let cursorY = originY
  for (let i = 0; i < cues.length; i += 1) {
    const lines = wrapped[i]
    const isActive = i === activeIdx
    const isPast = i < activeIdx
    const center = cursorY + (lines.length * lineH) / 2
    const dist = Math.abs(center - stageMid) / ((stageBottom - stageTop) * 0.54)
    const edgeFade = Math.max(0, Math.min(1, 1 - Math.max(0, dist - 0.55) / 0.48))

    if (edgeFade > 0.02) {
      ctx.save()
      ctx.font = `${isActive ? 600 : 400} ${fontSize}px ${SERIF}`
      const alpha = (isActive ? 1 : isPast ? 0.36 : 0.54) * edgeFade
      ctx.fillStyle = isActive
        ? `rgba(248, 242, 230, ${alpha.toFixed(3)})`
        : `rgba(228, 216, 195, ${alpha.toFixed(3)})`
      if (isActive) {
        ctx.shadowColor = `${tint}77`
        ctx.shadowBlur = 24
      }
      lines.forEach((line, lIdx) => {
        ctx.fillText(line, pad + 8, cursorY + fontSize + lIdx * lineH)
      })
      ctx.restore()
    }
    cursorY += blockHeights[i]
  }
  ctx.restore()

  // Soft vertical edge masks over lyrics stage
  const topMask = ctx.createLinearGradient(0, stageTop, 0, stageTop + 72)
  topMask.addColorStop(0, 'rgba(10, 14, 36, 0.92)')
  topMask.addColorStop(1, 'rgba(10, 14, 36, 0)')
  ctx.fillStyle = topMask
  ctx.fillRect(0, stageTop, W, 72)

  const botMask = ctx.createLinearGradient(0, stageBottom - 72, 0, stageBottom)
  botMask.addColorStop(0, 'rgba(16, 21, 54, 0)')
  botMask.addColorStop(1, 'rgba(16, 21, 54, 0.94)')
  ctx.fillStyle = botMask
  ctx.fillRect(0, stageBottom - 72, W, 72)

  // 6. Voice-reactive starlight waveform
  const waveY = stageBottom + 44
  const bars = 28
  const barGap = 8
  const barW = 4
  const totalWaveW = bars * barW + (bars - 1) * barGap
  const waveX = (W - totalWaveW) / 2
  for (let i = 0; i < bars; i += 1) {
    const centerWeight = 1 - Math.abs((i / (bars - 1)) * 2 - 1) * 0.72
    const ripple = 0.45 + 0.55 * Math.abs(Math.sin(elapsed * 5.2 + i * 0.55))
    const h = Math.max(4, (4 + level * 42 * ripple) * centerWeight)
    ctx.fillStyle = i / bars <= progress ? tint : 'rgba(241, 227, 200, 0.28)'
    ctx.beginPath()
    ctx.roundRect(waveX + i * (barW + barGap), waveY - h / 2, barW, h, 2)
    ctx.fill()
  }

  // 7. Footer: episode title + progress bar
  const footY = H - 104
  ctx.fillStyle = 'rgba(241, 227, 200, 0.14)'
  ctx.fillRect(pad, footY - 34, W - pad * 2, 2.5)
  ctx.fillStyle = '#f8f2e6'
  ctx.fillRect(pad, footY - 34, (W - pad * 2) * progress, 2.5)

  ctx.font = `600 21px ${SERIF}`
  ctx.fillStyle = 'rgba(248, 242, 230, 0.88)'
  const epTitle = wrapLine(ctx, `${episodeLabel(scene.episode)} · ${shortTitle(scene.episode)}`, W - pad * 2, 1)[0] ?? ''
  ctx.fillText(epTitle, pad, footY)

  ctx.font = `400 15px ${SANS}`
  ctx.fillStyle = 'rgba(217, 205, 184, 0.54)'
  const sub = scene.chapterTitle ? `${scene.chapterTitle}  ·  beiershuo.chenxi.dev` : 'beiershuo.chenxi.dev'
  ctx.fillText(wrapLine(ctx, sub, W - pad * 2, 1)[0] ?? '', pad, footY + 28)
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
  const response = await fetch(episode.audioUrl, { signal, mode: 'cors' })
  if (!response.ok) throw new Error('音频获取失败，请稍后再试')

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

  // Per-frame RMS levels (0..1) for the voice-reactive waveform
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

/** Export a starry lyric clip video with real podcast audio (offline WebCodecs MP4, or MediaRecorder fallback). */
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
  onProgress(48, '正在编码原声与星空画面…')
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

  // 1. Encode audio in 1-second planar chunks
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

  // 2. Render & encode video frames offline (faster than real time)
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
      onProgress(pct, `正在合成星空视频 (${Math.min(Math.ceil(elapsed), Math.ceil(scene.durationSec))}/${Math.ceil(scene.durationSec)} 秒)…`)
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
