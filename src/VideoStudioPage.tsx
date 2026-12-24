import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import {
  ArrowLeft, Check, Download, Eye, EyeOff, Film, Image as ImageIcon, Layers, Minus, Move, Pause, Play, Plus,
  RotateCcw, Search, Share2, SlidersHorizontal, Sparkles, Trash2, Type, Upload, Volume2, X,
} from 'lucide-react'
import { episodeLabel, shortTitle, timeLabel, type Atlas, type Episode } from './domain'
import { track } from './analytics'
import { getMemory, updateUserPrefs } from './history'
import { getEpisodeLyrics, getLoadedBundle, loadTranscriptBundle, type LyricCue, type TranscriptBundle } from './transcripts'
import {
  computeSceneBoxes, defaultStudioBg, defaultStudioLayout, drawQuoteVideoFrame, prepareQuoteScene, renderQuoteVideo,
  renderStyleCoverPng, VIDEO_STYLES, videoDimensions,
  type LayerBox, type LogoShape, type PreparedScene, type StudioBgConfig, type StudioLayerId, type StudioLayout,
  type VideoAspect, type VideoFont, type VideoResult, type VideoStyle,
} from './quoteVideo'

type Props = {
  atlas: Atlas
  onBackToMap: () => void
}

type StudioDraft = {
  episodeId?: string
  range?: [number, number]
  style?: VideoStyle
  aspect?: VideoAspect
  font?: VideoFont
  layout?: StudioLayout
  bg?: { blur: number; dim: number; matte: number; dataUrl?: string }
}

const DRAFT_KEY = 'beiershuo.studio.draft.v1'

const ASPECTS: { id: VideoAspect; label: string; hint: string }[] = [
  { id: '9:16', label: '9:16', hint: '竖屏短视频' },
  { id: '3:4', label: '3:4', hint: '小红书' },
  { id: '1:1', label: '1:1', hint: '方形封面' },
]

const FONTS: { id: VideoFont; label: string }[] = [
  { id: 'mixed', label: '标题宋·字幕黑' },
  { id: 'serif', label: '全宋体' },
  { id: 'sans', label: '全黑体' },
]

const LOGO_SHAPES: { id: LogoShape; label: string }[] = [
  { id: 'auto', label: '主题默认' },
  { id: 'card', label: '圆角卡片' },
  { id: 'circle', label: '圆形徽标' },
  { id: 'hidden', label: '隐藏' },
]

const BG_PRESETS: { id: string; label: string; blur: number; dim: number; matte: number }[] = [
  { id: 'clear', label: '清晰原图', blur: 0, dim: 0.28, matte: 0 },
  { id: 'frost', label: '轻柔磨砂', blur: 9, dim: 0.38, matte: 0.2 },
  { id: 'matte', label: '暗调磨灰', blur: 4, dim: 0.46, matte: 0.68 },
  { id: 'moody', label: '深邃氛围', blur: 16, dim: 0.58, matte: 0.42 },
]

const LAYER_LABELS: Record<StudioLayerId, string> = {
  logo: '播客 Logo',
  title: '标题与时间',
  lyrics: '同步字幕',
  wave: '声波动画',
}

function readDraft(): StudioDraft {
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY)
    if (!raw) return {}
    return JSON.parse(raw) as StudioDraft
  } catch {
    return {}
  }
}

function writeDraft(draft: StudioDraft) {
  try {
    window.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft))
  } catch {
    // Quota exceeded (usually large custom image) — save without image dataUrl so settings still persist
    try {
      const slim: StudioDraft = { ...draft, bg: draft.bg ? { blur: draft.bg.blur, dim: draft.bg.dim, matte: draft.bg.matte } : undefined }
      window.localStorage.setItem(DRAFT_KEY, JSON.stringify(slim))
    } catch { /* private mode */ }
  }
}

function loadImageFromSrc(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('图片读取失败'))
    img.src = src
  })
}

/** Downscale an uploaded image so canvas processing and localStorage draft persistence stay fast and light. */
async function compressUploadedImage(file: File): Promise<{ img: HTMLImageElement; dataUrl: string }> {
  const objectUrl = URL.createObjectURL(file)
  try {
    const raw = await loadImageFromSrc(objectUrl)
    const maxEdge = 1440
    const scale = Math.min(1, maxEdge / Math.max(raw.naturalWidth, raw.naturalHeight, 1))
    const w = Math.max(1, Math.round(raw.naturalWidth * scale))
    const h = Math.max(1, Math.round(raw.naturalHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    canvas.getContext('2d')!.drawImage(raw, 0, 0, w, h)
    const dataUrl = canvas.toDataURL('image/jpeg', 0.84)
    const img = await loadImageFromSrc(dataUrl)
    return { img, dataUrl }
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

function readStudioQuery() {
  const params = new URLSearchParams(window.location.search)
  const episode = params.get('episode') ?? ''
  const rawFrom = params.get('from')
  const rawTo = params.get('to')
  const rawT = params.get('t')
  const from = rawFrom !== null && /^\d+$/.test(rawFrom) ? Number(rawFrom) : null
  const to = rawTo !== null && /^\d+$/.test(rawTo) ? Number(rawTo) : null
  const t = rawT !== null && /^\d+$/.test(rawT) ? Number(rawT) : null
  return { episode, from, to, t }
}

function defaultRangeForCues(cues: LyricCue[], targetSec: number | null): [number, number] {
  if (!cues.length) return [0, 0]
  let startIdx = 0
  if (targetSec !== null) {
    for (let i = 0; i < cues.length; i += 1) {
      if (cues[i].startSec <= targetSec + 0.5) startIdx = i
      else break
    }
  } else {
    // Pick a clean speaking passage a little past intro music if available
    const afterIntro = cues.findIndex(c => c.startSec >= 30 && c.text.length >= 12)
    startIdx = afterIntro >= 0 ? afterIntro : 0
  }
  let endIdx = startIdx
  while (endIdx + 1 < cues.length && endIdx - startIdx < 5 && (cues[endIdx + 1].endSec - cues[startIdx].startSec) <= 32) {
    endIdx += 1
  }
  return [startIdx, endIdx]
}

export function VideoStudioPage({ atlas, onBackToMap }: Props) {
  const query = useMemo(() => readStudioQuery(), [])
  const initialDraft = useMemo(() => readDraft(), [])
  const timeline = useMemo(
    () => [...atlas.episodes].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)),
    [atlas.episodes],
  )
  const episodesById = useMemo(() => new Map(atlas.episodes.map(e => [e.id, e])), [atlas.episodes])
  const topicsById = useMemo(() => new Map(atlas.topics.map(t => [t.id, t])), [atlas.topics])

  const [episodeId, setEpisodeId] = useState<string>(() => {
    if (query.episode && episodesById.has(query.episode)) return query.episode
    if (initialDraft.episodeId && episodesById.has(initialDraft.episodeId)) return initialDraft.episodeId
    return timeline[0]?.id ?? ''
  })
  const episode: Episode = episodesById.get(episodeId) ?? timeline[0]

  const [bundle, setBundle] = useState<TranscriptBundle | null>(() => getLoadedBundle())
  const [loadingBundle, setLoadingBundle] = useState(() => !getLoadedBundle())
  const [bundleError, setBundleError] = useState('')

  useEffect(() => {
    if (bundle) return
    let live = true
    setLoadingBundle(true)
    loadTranscriptBundle()
      .then(loaded => { if (live) { setBundle(loaded); setLoadingBundle(false) } })
      .catch(err => { if (live) { setBundleError((err as Error).message || '逐字稿加载失败'); setLoadingBundle(false) } })
    return () => { live = false }
  }, [bundle])

  const allCues = useMemo(
    () => (bundle && episode ? getEpisodeLyrics(bundle, episode.id, episode.title).cues : []),
    [bundle, episode],
  )

  const [range, setRange] = useState<[number, number] | null>(() => {
    if (query.from !== null && query.to !== null) return [Math.min(query.from, query.to), Math.max(query.from, query.to)]
    if (!query.episode && initialDraft.range) return initialDraft.range
    return null
  })

  // Clamp or initialize range once episode cues load
  useEffect(() => {
    if (!allCues.length) return
    setRange(prev => {
      if (prev && prev[0] >= 0 && prev[1] < allCues.length && prev[0] <= prev[1]) return prev
      const targetSec = query.episode === episode.id ? query.t : null
      return defaultRangeForCues(allCues, targetSec)
    })
  }, [allCues, episode.id, query.episode, query.t])

  const safeRange: [number, number] = useMemo(() => {
    if (!allCues.length) return [0, 0]
    if (!range) return [0, Math.min(3, allCues.length - 1)]
    const lo = Math.max(0, Math.min(allCues.length - 1, range[0]))
    const hi = Math.max(lo, Math.min(allCues.length - 1, range[1]))
    return [lo, hi]
  }, [allCues.length, range])

  const cues = useMemo(
    () => allCues.slice(safeRange[0], safeRange[1] + 1),
    [allCues, safeRange],
  )

  // Design & layout state
  const [style, setStyle] = useState<VideoStyle>(() => initialDraft.style ?? getMemory().prefs.videoStyle)
  const [aspect, setAspect] = useState<VideoAspect>(() => initialDraft.aspect ?? getMemory().prefs.videoAspect)
  const [font, setFont] = useState<VideoFont>(() => initialDraft.font ?? getMemory().prefs.videoFont)
  const [layout, setLayout] = useState<StudioLayout>(() => {
    const def = defaultStudioLayout(true)
    if (!initialDraft.layout) return def
    return {
      logo: { ...def.logo, ...(initialDraft.layout.logo ?? {}) },
      title: { ...def.title, ...(initialDraft.layout.title ?? {}) },
      lyrics: { ...def.lyrics, ...(initialDraft.layout.lyrics ?? {}) },
      wave: { ...def.wave, ...(initialDraft.layout.wave ?? {}) },
      showWatermark: initialDraft.layout.showWatermark ?? true,
    }
  })
  const [bgParams, setBgParams] = useState<{ blur: number; dim: number; matte: number }>(() => ({
    blur: initialDraft.bg?.blur ?? defaultStudioBg().blur,
    dim: initialDraft.bg?.dim ?? defaultStudioBg().dim,
    matte: initialDraft.bg?.matte ?? defaultStudioBg().matte,
  }))
  const [bgDataUrl, setBgDataUrl] = useState<string>(() => initialDraft.bg?.dataUrl ?? '')
  const [bgImage, setBgImage] = useState<HTMLImageElement | null>(null)
  const [bgDraggingFile, setBgDraggingFile] = useState(false)

  // Restore saved background image from draft dataUrl
  useEffect(() => {
    if (!bgDataUrl) { setBgImage(null); return }
    let live = true
    loadImageFromSrc(bgDataUrl)
      .then(img => { if (live) setBgImage(img) })
      .catch(() => { if (live) { setBgImage(null); setBgDataUrl('') } })
    return () => { live = false }
  }, [bgDataUrl])

  // Auto-persist studio draft + sync URL so refreshing never loses editing work
  useEffect(() => {
    if (!episode) return
    writeDraft({
      episodeId: episode.id,
      range: safeRange,
      style,
      aspect,
      font,
      layout,
      bg: { ...bgParams, dataUrl: bgDataUrl || undefined },
    })
    const params = new URLSearchParams({
      episode: episode.id,
      from: String(safeRange[0]),
      to: String(safeRange[1]),
    })
    window.history.replaceState(window.history.state, '', `/studio?${params}`)
  }, [episode, safeRange, style, aspect, font, layout, bgParams, bgDataUrl])

  const tint = useMemo(() => {
    const firstTopic = episode?.topicIds?.[0]
    return (firstTopic ? topicsById.get(firstTopic)?.color : undefined) ?? '#9fb0ff'
  }, [episode, topicsById])

  const chapterTitle = useMemo(() => {
    if (!episode?.chapters.length || !cues.length) return undefined
    const t = cues[0].startSec
    let found: string | undefined
    for (const ch of episode.chapters) {
      if (ch.startSec <= t + 2) found = ch.title
      else break
    }
    return found
  }, [episode, cues])

  const bgConfig: StudioBgConfig = useMemo(
    () => ({ image: bgImage, blur: bgParams.blur, dim: bgParams.dim, matte: bgParams.matte }),
    [bgImage, bgParams.blur, bgParams.dim, bgParams.matte],
  )

  // Scene & live canvas preview
  const previewCanvas = useRef<HTMLCanvasElement>(null)
  const stageBoxRef = useRef<HTMLDivElement>(null)
  const previewAudio = useRef<HTMLAudioElement | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const layoutRef = useRef<StudioLayout>(layout)
  layoutRef.current = layout

  const [scene, setScene] = useState<PreparedScene | null>(null)
  const [auditioning, setAuditioning] = useState(false)
  const [previewElapsed, setPreviewElapsed] = useState(0)
  const previewElapsedRef = useRef(0)
  const manualSeekOffset = useRef<number | null>(null)
  const [exporting, setExporting] = useState(false)
  const [progress, setProgress] = useState(0)
  const [stage, setStage] = useState('')
  const [result, setResult] = useState<VideoResult | null>(null)
  const [videoUrl, setVideoUrl] = useState('')
  const [error, setError] = useState('')
  const [savingCover, setSavingCover] = useState(false)
  const [selectedLayer, setSelectedLayer] = useState<StudioLayerId | null>(null)
  const [draggingLayer, setDraggingLayer] = useState<StudioLayerId | null>(null)
  const [snapGuides, setSnapGuides] = useState<{ x: boolean; y: boolean }>({ x: false, y: false })
  const [cueQuery, setCueQuery] = useState('')
  const [mobilePane, setMobilePane] = useState<'design' | 'cues' | 'layers'>('design')
  const fileInputRef = useRef<HTMLInputElement>(null)

  const dragOrigin = useRef<{
    layer: StudioLayerId
    startClientX: number
    startClientY: number
    startDx: number
    startDy: number
    rectW: number
    rectH: number
  } | null>(null)

  const startSec = cues[0]?.startSec ?? 0
  const endSec = cues.at(-1)?.endSec ?? startSec + 5
  const rawDuration = Math.max(1, endSec - startSec)
  const clippedDuration = Math.min(60, Math.round(rawDuration))
  const fileBase = `贝儿说-${episode ? episodeLabel(episode) : 'EP'}-${timeLabel(startSec).replace(/:/g, '-')}-${style}`
  const fileName = `${fileBase}.${result?.ext ?? 'mp4'}`

  const stopAudition = useCallback(() => {
    const audio = previewAudio.current
    if (audio) {
      audio.pause()
      audio.removeAttribute('src')
    }
    setAuditioning(false)
  }, [])

  // Prepare canvas scene when structural props change (dragging dx/dy does NOT re-prepare -> 60fps!)
  const lyricsScale = layout.lyrics.scale
  const waveVisible = layout.wave.visible
  useEffect(() => {
    let live = true
    setResult(null)
    setError('')
    stopAudition()
    if (!episode || !cues.length) return
    void prepareQuoteScene({
      episode, cues, tint, aspect, style, font, showWave: waveVisible, chapterTitle,
      bg: bgConfig,
      layout: layoutRef.current,
    }).then(prepared => {
      if (live) setScene(prepared)
    })
    return () => { live = false }
  }, [episode, cues, tint, aspect, style, font, waveVisible, lyricsScale, chapterTitle, bgConfig, stopAudition])

  // Sync live animation loop with either real audio clock or smooth auto-loop
  useEffect(() => {
    if (!scene || result) return
    const canvas = previewCanvas.current
    if (!canvas) return
    canvas.width = scene.width
    canvas.height = scene.height
    const ctx = canvas.getContext('2d')!
    let raf = 0
    let origin = performance.now() - previewElapsedRef.current * 1000
    let lastUiTick = 0

    const loop = (now: number) => {
      const audio = previewAudio.current
      let elapsed: number
      if (auditioning && audio && !audio.paused) {
        elapsed = Math.max(0, audio.currentTime - scene.startSec)
        if (elapsed >= scene.durationSec) {
          audio.currentTime = scene.startSec
          elapsed = 0
        }
      } else if (manualSeekOffset.current !== null) {
        elapsed = manualSeekOffset.current
        origin = now - elapsed * 1000
        manualSeekOffset.current = null
      } else {
        elapsed = ((now - origin) / 1000) % Math.max(2, scene.durationSec)
      }
      previewElapsedRef.current = elapsed
      if (now - lastUiTick > 110) {
        lastUiTick = now
        setPreviewElapsed(elapsed)
      }
      const wave = 0.22 + 0.42 * Math.abs(Math.sin(elapsed * 3.1))
      drawQuoteVideoFrame(ctx, scene, elapsed, wave, layoutRef.current)
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [scene, result, auditioning])

  useEffect(() => {
    if (!result) { setVideoUrl(''); return }
    const url = URL.createObjectURL(result.blob)
    setVideoUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [result])

  useEffect(() => () => {
    abortRef.current?.abort()
    stopAudition()
  }, [stopAudition])

  const toggleAudition = useCallback(() => {
    if (!episode?.audioUrl || !scene) return
    if (auditioning) {
      stopAudition()
      return
    }
    let audio = previewAudio.current
    if (!audio) {
      audio = new Audio()
      previewAudio.current = audio
    }
    audio.src = episode.audioUrl
    const seekTo = scene.startSec + (previewElapsedRef.current < scene.durationSec - 0.5 ? previewElapsedRef.current : 0)
    const seekAndPlay = () => {
      audio!.currentTime = seekTo
      void audio!.play().then(() => setAuditioning(true)).catch(() => setAuditioning(false))
    }
    if (audio.readyState >= 1) seekAndPlay()
    else audio.addEventListener('loadedmetadata', seekAndPlay, { once: true })
  }, [auditioning, episode?.audioUrl, scene, stopAudition])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code === 'Space' && !result && !exporting) {
        const tag = (event.target as HTMLElement | null)?.tagName
        if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'A') return
        event.preventDefault()
        toggleAudition()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [exporting, result, toggleAudition])

  const scrubTo = (nextSec: number) => {
    if (!scene) return
    const clamped = Math.max(0, Math.min(scene.durationSec, nextSec))
    previewElapsedRef.current = clamped
    manualSeekOffset.current = clamped
    setPreviewElapsed(clamped)
    const audio = previewAudio.current
    if (auditioning && audio) audio.currentTime = scene.startSec + clamped
  }

  // Layer boxes in percentage for crisp DOM drag overlays
  const boxes = useMemo(() => (scene ? computeSceneBoxes(scene, layout) : null), [scene, layout])

  const onLayerPointerDown = (layer: StudioLayerId, event: ReactPointerEvent<HTMLDivElement>) => {
    if (exporting || result) return
    event.stopPropagation()
    const rect = stageBoxRef.current?.getBoundingClientRect()
    if (!rect) return
    setSelectedLayer(layer)
    setDraggingLayer(layer)
    const current = layout[layer]
    dragOrigin.current = {
      layer,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startDx: current.dx,
      startDy: current.dy,
      rectW: rect.width,
      rectH: rect.height,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onLayerPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOrigin.current
    if (!origin) return
    let dx = origin.startDx + (event.clientX - origin.startClientX) / Math.max(1, origin.rectW)
    let dy = origin.startDy + (event.clientY - origin.startClientY) / Math.max(1, origin.rectH)
    dx = Math.max(-0.46, Math.min(0.46, dx))
    dy = Math.max(-0.46, Math.min(0.46, dy))

    // Magnetic snap to default axis (0) or canvas horizontal center for logo
    let snapX = false
    let snapY = false
    if (Math.abs(dx) < 0.014) { dx = 0; snapX = true }
    if (Math.abs(dy) < 0.014) { dy = 0; snapY = true }
    if (!snapX && origin.layer === 'logo' && scene) {
      const testLayout = { ...layoutRef.current, logo: { ...layoutRef.current.logo, dx, dy } }
      const testBox = computeSceneBoxes(scene, testLayout).logo
      if (testBox) {
        const centerDiff = (testBox.x + testBox.w / 2 - scene.width / 2) / scene.width
        if (Math.abs(centerDiff) < 0.016) {
          dx -= centerDiff
          snapX = true
        }
      }
    }
    setSnapGuides({ x: snapX, y: snapY })
    setLayout(prev => ({
      ...prev,
      [origin.layer]: { ...prev[origin.layer], dx, dy },
    }))
  }

  const onLayerPointerUp = () => {
    dragOrigin.current = null
    setDraggingLayer(null)
    setSnapGuides({ x: false, y: false })
  }

  const placeLogoPreset = (preset: 'default' | 'top-center' | 'top-left' | 'top-right' | 'bottom-center') => {
    if (!scene) return
    if (preset === 'default') {
      setLayout(prev => ({ ...prev, logo: { ...prev.logo, dx: 0, dy: 0 } }))
      return
    }
    // Compute current base box at dx=0, dy=0 so we can compute exact delta to target corner
    const baseLayout: StudioLayout = { ...layout, logo: { ...layout.logo, dx: 0, dy: 0, shape: layout.logo.shape === 'hidden' ? 'circle' : layout.logo.shape } }
    const baseBox = computeSceneBoxes(scene, baseLayout).logo
    if (!baseBox) return
    const curCx = baseBox.x + baseBox.w / 2
    const curCy = baseBox.y + baseBox.h / 2
    const W = scene.width
    const H = scene.height
    const margin = 44
    let targetCx = W / 2
    let targetCy = margin + baseBox.h / 2
    if (preset === 'top-left') { targetCx = margin + baseBox.w / 2; targetCy = margin + baseBox.h / 2 }
    else if (preset === 'top-right') { targetCx = W - margin - baseBox.w / 2; targetCy = margin + baseBox.h / 2 }
    else if (preset === 'bottom-center') { targetCx = W / 2; targetCy = H - margin - 90 - baseBox.h / 2 }
    const dx = Math.max(-0.46, Math.min(0.46, (targetCx - curCx) / W))
    const dy = Math.max(-0.46, Math.min(0.46, (targetCy - curCy) / H))
    setLayout(prev => ({
      ...prev,
      logo: {
        ...prev.logo,
        shape: prev.logo.shape === 'hidden' ? 'circle' : prev.logo.shape,
        dx,
        dy,
      },
    }))
  }

  const handleImageFile = async (file: File | null | undefined) => {
    if (!file || !file.type.startsWith('image/')) return
    setError('')
    try {
      const { img, dataUrl } = await compressUploadedImage(file)
      setBgImage(img)
      setBgDataUrl(dataUrl)
      track('studio_bg_uploaded', { style, aspect })
    } catch {
      setError('背景图片读取失败，请换一张 JPG / PNG / WebP 图片')
    }
  }

  const startExport = async () => {
    if (!episode || !cues.length) return
    stopAudition()
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setExporting(true)
    setError('')
    setProgress(2)
    setStage('准备合成…')
    try {
      const output = await renderQuoteVideo(
        {
          episode, cues, tint, aspect, style, font, showWave: layout.wave.visible, chapterTitle,
          bg: bgConfig, layout,
        },
        (pct, label) => { setProgress(pct); setStage(label) },
        controller.signal,
      )
      setResult(output)
      setProgress(100)
      setStage('生成完成')
      track('quote_video_exported', {
        episode: episodeLabel(episode), aspect, style, font,
        custom_bg: Boolean(bgImage),
        duration_sec: Math.round(output.durationSec),
        format: output.ext,
      })
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setError((err as Error).message || '视频生成失败，请稍后再试')
      }
    } finally {
      setExporting(false)
    }
  }

  const saveCoverPng = async () => {
    if (!episode || !cues.length) return
    setSavingCover(true)
    try {
      const blob = await renderStyleCoverPng(
        {
          episode, cues, tint, aspect, style, font, showWave: layout.wave.visible, chapterTitle,
          bg: bgConfig, layout,
        },
        previewElapsedRef.current,
      )
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${fileBase}-封面.png`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 4000)
      track('quote_video_cover_saved', { episode: episodeLabel(episode), aspect, style, custom_bg: Boolean(bgImage) })
    } catch {
      setError('封面导出失败，请稍后再试')
    } finally {
      setSavingCover(false)
    }
  }

  const shareFile = result ? new File([result.blob], fileName, { type: result.mime }) : null
  const canShare = Boolean(shareFile && navigator.canShare?.({ files: [shareFile] }))
  const doShare = async () => {
    if (!shareFile || !episode) return
    try {
      await navigator.share({ files: [shareFile], title: `贝儿说 · ${episodeLabel(episode)}` })
    } catch { /* cancelled */ }
  }

  const pickStyle = (next: VideoStyle) => { setStyle(next); updateUserPrefs({ videoStyle: next }) }
  const pickAspect = (next: VideoAspect) => { setAspect(next); updateUserPrefs({ videoAspect: next }) }
  const pickFont = (next: VideoFont) => { setFont(next); updateUserPrefs({ videoFont: next }) }

  const handleCuePick = (idx: number) => {
    const [lo, hi] = safeRange
    if (idx < lo) {
      // Extend start backward if <= 60s, otherwise start fresh selection here
      if (allCues[hi].endSec - allCues[idx].startSec <= 60) {
        setRange([idx, hi])
      } else {
        setRange(defaultRangeForCues(allCues, allCues[idx].startSec))
      }
    } else if (idx > hi) {
      if (allCues[idx].endSec - allCues[lo].startSec <= 60) {
        setRange([lo, idx])
      } else {
        setRange(defaultRangeForCues(allCues, allCues[idx].startSec))
      }
    } else if (lo === hi) {
      setRange([idx, idx])
    } else {
      // Clicking inside sets a crisp new anchor around this line
      setRange([idx, Math.min(allCues.length - 1, idx + 2)])
    }
  }

  const filteredCues = useMemo(() => {
    const q = cueQuery.trim().toLowerCase()
    const mapped = allCues.map((cue, index) => ({ cue, index }))
    if (!q) return mapped
    return mapped.filter(item => item.cue.text.toLowerCase().includes(q))
  }, [allCues, cueQuery])

  const liveAbsSec = (scene?.startSec ?? startSec) + previewElapsed
  const dims = videoDimensions(aspect)

  const boxStyle = (box: LayerBox): CSSProperties => ({
    left: `${(box.x / dims.width) * 100}%`,
    top: `${(box.y / dims.height) * 100}%`,
    width: `${(box.w / dims.width) * 100}%`,
    height: `${(box.h / dims.height) * 100}%`,
  })

  return (
    <div className="vs-page">
      {/* Top studio bar */}
      <header className="vs-topbar">
        <div className="vs-topbar-left">
          <a
            href="/"
            className="vs-back"
            onClick={event => {
              event.preventDefault()
              abortRef.current?.abort()
              stopAudition()
              onBackToMap()
            }}
          >
            <ArrowLeft size={15} aria-hidden="true" /> 贝儿说星图
          </a>
          <span className="vs-divider" aria-hidden="true" />
          <span className="vs-brand-badge"><Sparkles size={13} aria-hidden="true" /> 原声视频工坊</span>
          <label className="vs-ep-select-wrap">
            <span className="sr-only">选择单集</span>
            <select
              className="vs-ep-select"
              value={episode?.id ?? ''}
              disabled={exporting}
              onChange={event => {
                setEpisodeId(event.target.value)
                setRange(null)
                setResult(null)
              }}
            >
              {timeline.map(ep => (
                <option key={ep.id} value={ep.id}>
                  {episodeLabel(ep)} · {shortTitle(ep)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="vs-topbar-right">
          <span className="vs-clip-pill">
            {timeLabel(startSec)} – {timeLabel(endSec)} · {cues.length} 句 · {clippedDuration}s
          </span>
          <button
            type="button"
            className="vs-top-btn"
            disabled={exporting}
            onClick={() => {
              setLayout(defaultStudioLayout(true))
              setSelectedLayer(null)
            }}
            title="将所有元素位置与大小恢复默认"
          >
            <RotateCcw size={14} aria-hidden="true" /> 重置排版
          </button>
          <button
            type="button"
            className="vs-top-btn"
            disabled={exporting || savingCover || !cues.length}
            onClick={saveCoverPng}
          >
            <ImageIcon size={14} aria-hidden="true" /> {savingCover ? '生成中…' : '存封面'}
          </button>
          <button
            type="button"
            className="vs-top-btn vs-top-btn--primary"
            disabled={exporting || !cues.length}
            onClick={startExport}
          >
            <Film size={14} aria-hidden="true" /> {exporting ? `导出 ${progress}%` : '导出原声 MP4'}
          </button>
        </div>
      </header>

      {/* Main 3-column studio workspace */}
      <div className="vs-workspace">
        {/* Left column: Episode transcript clip selector */}
        <aside className={`vs-panel vs-panel--left${mobilePane === 'cues' ? ' is-mobile-active' : ''}`} aria-label="选择摘录句子">
          <div className="vs-panel-head">
            <h2><Type size={14} aria-hidden="true" /> 挑选句子片段</h2>
            <span className="vs-panel-meta">{cues.length} 句 · 约 {clippedDuration} 秒</span>
          </div>

          <div className="vs-range-bar">
            <div className="vs-nudge-pill">
              <span>起句 {timeLabel(startSec)}</span>
              <div>
                <button type="button" disabled={exporting || safeRange[0] <= 0} onClick={() => setRange([safeRange[0] - 1, safeRange[1]])} aria-label="向前扩展一句"><Minus size={12} /></button>
                <button type="button" disabled={exporting || safeRange[0] >= safeRange[1]} onClick={() => setRange([safeRange[0] + 1, safeRange[1]])} aria-label="向后缩进起句"><Plus size={12} /></button>
              </div>
            </div>
            <div className="vs-nudge-pill">
              <span>止句 {timeLabel(endSec)}</span>
              <div>
                <button type="button" disabled={exporting || safeRange[1] <= safeRange[0]} onClick={() => setRange([safeRange[0], safeRange[1] - 1])} aria-label="向前缩进止句"><Minus size={12} /></button>
                <button type="button" disabled={exporting || safeRange[1] >= allCues.length - 1} onClick={() => setRange([safeRange[0], safeRange[1] + 1])} aria-label="向后扩展一句"><Plus size={12} /></button>
              </div>
            </div>
          </div>

          <div className="vs-search-box">
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              value={cueQuery}
              onChange={event => setCueQuery(event.target.value)}
              placeholder="搜本集金句，点选调整片段…"
              aria-label="搜索本集逐字稿"
            />
            {cueQuery && (
              <button type="button" onClick={() => setCueQuery('')} aria-label="清空搜索"><X size={12} /></button>
            )}
          </div>

          <div className="vs-cue-list">
            {loadingBundle && <p className="vs-empty">正在载入全集逐字稿…</p>}
            {bundleError && <p className="vs-empty">{bundleError}</p>}
            {!loadingBundle && !bundleError && filteredCues.map(({ cue, index }) => {
              const inRange = index >= safeRange[0] && index <= safeRange[1]
              const isEdge = index === safeRange[0] || index === safeRange[1]
              const isLive = inRange && liveAbsSec >= cue.startSec && liveAbsSec <= cue.endSec + 0.2
              return (
                <button
                  key={cue.id}
                  type="button"
                  disabled={exporting}
                  className={`vs-cue-item${inRange ? ' is-selected' : ''}${isEdge ? ' is-edge' : ''}${isLive ? ' is-live' : ''}`}
                  onClick={() => handleCuePick(index)}
                >
                  <span className="vs-cue-time">{timeLabel(cue.startSec)}</span>
                  <span className="vs-cue-text">{cue.text}</span>
                </button>
              )
            })}
          </div>
        </aside>

        {/* Center column: Live interactive draggable canvas stage */}
        <main className="vs-center" onPointerDown={() => setSelectedLayer(null)}>
          <div className="vs-stage-area">
            <div
              ref={stageBoxRef}
              className="vs-canvas-frame"
              style={{ aspectRatio: `${dims.width} / ${dims.height}` }}
            >
              {videoUrl ? (
                <video
                  className="vs-canvas-el"
                  src={videoUrl}
                  controls
                  playsInline
                  autoPlay
                  loop
                />
              ) : (
                <>
                  <canvas ref={previewCanvas} className="vs-canvas-el" />

                  {/* Magnetic alignment guides while dragging */}
                  {draggingLayer && snapGuides.x && <span className="vs-snap-x" aria-hidden="true" />}
                  {draggingLayer && snapGuides.y && <span className="vs-snap-y" aria-hidden="true" />}

                  {/* Interactive drag handles overlaid directly on canvas layers */}
                  {boxes && !exporting && (['lyrics', 'wave', 'title', 'logo'] as StudioLayerId[]).map(layer => {
                    const box = boxes[layer]
                    if (!box) return null
                    const active = selectedLayer === layer || draggingLayer === layer
                    return (
                      <div
                        key={layer}
                        role="button"
                        tabIndex={0}
                        aria-label={`拖动调整${LAYER_LABELS[layer]}位置`}
                        className={`vs-drag-box vs-drag-box--${layer}${active ? ' is-active' : ''}${draggingLayer === layer ? ' is-dragging' : ''}`}
                        style={boxStyle(box)}
                        onPointerDown={e => onLayerPointerDown(layer, e)}
                        onPointerMove={onLayerPointerMove}
                        onPointerUp={onLayerPointerUp}
                        onPointerCancel={onLayerPointerUp}
                        onKeyDown={e => {
                          const step = e.shiftKey ? 0.03 : 0.01
                          if (e.key === 'ArrowLeft') { e.preventDefault(); setLayout(p => ({ ...p, [layer]: { ...p[layer], dx: Math.max(-0.46, p[layer].dx - step) } })) }
                          if (e.key === 'ArrowRight') { e.preventDefault(); setLayout(p => ({ ...p, [layer]: { ...p[layer], dx: Math.min(0.46, p[layer].dx + step) } })) }
                          if (e.key === 'ArrowUp') { e.preventDefault(); setLayout(p => ({ ...p, [layer]: { ...p[layer], dy: Math.max(-0.46, p[layer].dy - step) } })) }
                          if (e.key === 'ArrowDown') { e.preventDefault(); setLayout(p => ({ ...p, [layer]: { ...p[layer], dy: Math.min(0.46, p[layer].dy + step) } })) }
                        }}
                      >
                        <span className="vs-drag-tag">
                          <Move size={10} aria-hidden="true" /> {LAYER_LABELS[layer]}
                        </span>
                      </div>
                    )
                  })}
                </>
              )}
            </div>
          </div>

          {/* Selected layer quick floating inspector */}
          {selectedLayer && !result && !exporting && (
            <div className="vs-layer-bar" onPointerDown={e => e.stopPropagation()}>
              <span className="vs-layer-bar-name"><Layers size={13} aria-hidden="true" /> {LAYER_LABELS[selectedLayer]}</span>

              {selectedLayer === 'logo' && (
                <>
                  <div className="vs-mini-pills">
                    {LOGO_SHAPES.map(item => (
                      <button
                        key={item.id}
                        type="button"
                        className={layout.logo.shape === item.id ? 'is-active' : ''}
                        onClick={() => setLayout(p => ({ ...p, logo: { ...p.logo, shape: item.id } }))}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                  <label className="vs-mini-slider">
                    <span>大小 {Math.round(layout.logo.scale * 100)}%</span>
                    <input
                      type="range" min={0.45} max={1.6} step={0.05} value={layout.logo.scale}
                      onChange={e => setLayout(p => ({ ...p, logo: { ...p.logo, scale: Number(e.target.value) } }))}
                    />
                  </label>
                </>
              )}

              {selectedLayer === 'title' && (
                <>
                  <label className="vs-mini-slider">
                    <span>字号 {Math.round(layout.title.scale * 100)}%</span>
                    <input
                      type="range" min={0.75} max={1.35} step={0.05} value={layout.title.scale}
                      onChange={e => setLayout(p => ({ ...p, title: { ...p.title, scale: Number(e.target.value) } }))}
                    />
                  </label>
                  <button
                    type="button"
                    className="vs-mini-btn"
                    onClick={() => { setLayout(p => ({ ...p, title: { ...p.title, visible: false } })); setSelectedLayer(null) }}
                  >
                    <EyeOff size={12} /> 隐藏标题
                  </button>
                </>
              )}

              {selectedLayer === 'lyrics' && (
                <label className="vs-mini-slider">
                  <span>字幕字号 {Math.round(layout.lyrics.scale * 100)}%</span>
                  <input
                    type="range" min={0.75} max={1.35} step={0.05} value={layout.lyrics.scale}
                    onChange={e => setLayout(p => ({ ...p, lyrics: { ...p.lyrics, scale: Number(e.target.value) } }))}
                  />
                </label>
              )}

              {selectedLayer === 'wave' && (
                <button
                  type="button"
                  className="vs-mini-btn"
                  onClick={() => { setLayout(p => ({ ...p, wave: { ...p.wave, visible: false } })); setSelectedLayer(null) }}
                >
                  <EyeOff size={12} /> 隐藏声波
                </button>
              )}

              <button
                type="button"
                className="vs-mini-btn"
                onClick={() => setLayout(p => ({
                  ...p,
                  [selectedLayer]: { ...p[selectedLayer], dx: 0, dy: 0 },
                }))}
              >
                <RotateCcw size={12} /> 归位
              </button>
            </div>
          )}

          {/* Playback & export dock */}
          <div className="vs-stage-dock" onPointerDown={e => e.stopPropagation()}>
            {exporting ? (
              <div className="vs-export-bar">
                <div className="qv-progress-track">
                  <div className="qv-progress-fill" style={{ width: `${progress}%` }} />
                </div>
                <div className="vs-export-row">
                  <span>{stage} ({progress}%)</span>
                  <button type="button" className="vs-mini-btn" onClick={() => abortRef.current?.abort()}>取消导出</button>
                </div>
              </div>
            ) : result ? (
              <div className="vs-result-bar">
                <span className="vs-result-ok"><Check size={15} aria-hidden="true" /> 视频已就绪（{Math.round(result.durationSec)} 秒 · {result.ext.toUpperCase()}）</span>
                <div className="vs-result-actions">
                  <a className="vs-top-btn vs-top-btn--primary" href={videoUrl} download={fileName}>
                    <Download size={14} aria-hidden="true" /> 下载视频
                  </a>
                  {canShare && (
                    <button type="button" className="vs-top-btn" onClick={doShare}>
                      <Share2 size={14} aria-hidden="true" /> 系统分享
                    </button>
                  )}
                  <button type="button" className="vs-top-btn" onClick={() => setResult(null)}>
                    继续编辑画面
                  </button>
                </div>
              </div>
            ) : (
              <div className="vs-transport-bar">
                <button
                  type="button"
                  className={`qv-audition${auditioning ? ' is-on' : ''}`}
                  onClick={toggleAudition}
                  disabled={!scene}
                >
                  {auditioning ? <Pause size={14} aria-hidden="true" /> : <Play size={14} fill="currentColor" aria-hidden="true" />}
                  {auditioning ? '暂停试听' : '带原声试听'}
                </button>

                <span className="vs-time-readout">{timeLabel(liveAbsSec)}</span>
                <input
                  type="range"
                  className="vs-scrub-input"
                  min={0}
                  max={scene?.durationSec ?? 10}
                  step={0.05}
                  value={Math.min(previewElapsed, scene?.durationSec ?? 10)}
                  onChange={e => scrubTo(Number(e.target.value))}
                  aria-label="预览进度"
                />
                <span className="vs-time-readout">{timeLabel(endSec)}</span>
                <span className="vs-drag-tip"><Volume2 size={12} aria-hidden="true" /> 画面上的 Logo、标题、字幕皆可直接拖动</span>
              </div>
            )}
            {error && <p className="qv-error" role="alert">{error}</p>}
          </div>

          {/* Mobile pane switcher */}
          <div className="vs-mobile-tabs" onPointerDown={e => e.stopPropagation()}>
            <button type="button" className={mobilePane === 'design' ? 'is-active' : ''} onClick={() => setMobilePane('design')}>
              <SlidersHorizontal size={14} /> 风格与背景
            </button>
            <button type="button" className={mobilePane === 'cues' ? 'is-active' : ''} onClick={() => setMobilePane('cues')}>
              <Type size={14} /> 选句片段
            </button>
            <button type="button" className={mobilePane === 'layers' ? 'is-active' : ''} onClick={() => setMobilePane('layers')}>
              <Layers size={14} /> Logo 与元素
            </button>
          </div>
        </main>

        {/* Right column: Design, custom background & draggable layer inspector */}
        <aside className={`vs-panel vs-panel--right${mobilePane === 'design' || mobilePane === 'layers' ? ' is-mobile-active' : ''}`} aria-label="画面与背景设置">
          <div className={`vs-section-group${mobilePane === 'layers' ? ' is-mobile-hidden' : ''}`}>
            <div className="qv-group">
              <p className="qv-label">视觉主题（{VIDEO_STYLES.length} 款）</p>
              <div className="qv-themes" role="radiogroup" aria-label="视觉主题">
                {VIDEO_STYLES.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={style === item.id}
                    disabled={exporting}
                    className={`qv-theme-card${style === item.id ? ' is-active' : ''}`}
                    onClick={() => pickStyle(item.id)}
                  >
                    <span
                      className="qv-theme-chip"
                      style={{ background: `linear-gradient(135deg, ${item.swatch[0]}, ${item.swatch[1]})` }}
                      aria-hidden="true"
                    >
                      <i style={{ background: item.swatch[2] }} />
                    </span>
                    <span className="qv-theme-text">
                      <strong>{item.label}</strong>
                      <small>{item.desc}</small>
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className="qv-group">
              <p className="qv-label">画幅比例</p>
              <div className="qv-aspect qv-aspect--3">
                {ASPECTS.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    disabled={exporting}
                    className={aspect === item.id ? 'is-active' : ''}
                    onClick={() => pickAspect(item.id)}
                  >
                    <strong>{item.label}</strong>
                    <span>{item.hint}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* Custom background upload + blur / dim / matte controls */}
            <div className="qv-group vs-bg-card">
              <div className="vs-group-head">
                <p className="qv-label">自定义背景图片</p>
                {bgImage && (
                  <button
                    type="button"
                    className="vs-text-action"
                    onClick={() => { setBgImage(null); setBgDataUrl('') }}
                  >
                    <Trash2 size={12} aria-hidden="true" /> 恢复主题背景
                  </button>
                )}
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="sr-only"
                onChange={e => { void handleImageFile(e.target.files?.[0]); e.target.value = '' }}
              />

              <div
                className={`vs-dropzone${bgDraggingFile ? ' is-over' : ''}${bgImage ? ' has-image' : ''}`}
                onClick={() => fileInputRef.current?.click()}
                onDragOver={e => { e.preventDefault(); setBgDraggingFile(true) }}
                onDragLeave={() => setBgDraggingFile(false)}
                onDrop={e => {
                  e.preventDefault()
                  setBgDraggingFile(false)
                  void handleImageFile(e.dataTransfer.files?.[0])
                }}
                role="button"
                tabIndex={0}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInputRef.current?.click() } }}
              >
                {bgDataUrl ? (
                  <>
                    <img src={bgDataUrl} alt="" className="vs-dropzone-thumb" />
                    <div className="vs-dropzone-info">
                      <strong>已使用自定义背景</strong>
                      <span>点击或拖入新图片替换</span>
                    </div>
                  </>
                ) : (
                  <>
                    <Upload size={16} aria-hidden="true" />
                    <div className="vs-dropzone-info">
                      <strong>上传你的照片作为背景</strong>
                      <span>支持 JPG / PNG / WebP，仅在本地渲染</span>
                    </div>
                  </>
                )}
              </div>

              {bgImage && (
                <div className="vs-bg-controls">
                  <div className="qv-pills">
                    {BG_PRESETS.map(p => {
                      const active = Math.abs(bgParams.blur - p.blur) <= 1 && Math.abs(bgParams.dim - p.dim) < 0.04 && Math.abs(bgParams.matte - p.matte) < 0.05
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className={active ? 'is-active' : ''}
                          onClick={() => setBgParams({ blur: p.blur, dim: p.dim, matte: p.matte })}
                        >
                          {p.label}
                        </button>
                      )
                    })}
                  </div>

                  <label className="vs-slider-row">
                    <span>蒙版暗度 <b>{Math.round(bgParams.dim * 100)}%</b></span>
                    <input
                      type="range" min={0} max={0.85} step={0.02} value={bgParams.dim}
                      onChange={e => setBgParams(p => ({ ...p, dim: Number(e.target.value) }))}
                    />
                  </label>

                  <label className="vs-slider-row">
                    <span>背景模糊 <b>{bgParams.blur === 0 ? '关闭' : `${bgParams.blur}px`}</b></span>
                    <input
                      type="range" min={0} max={24} step={1} value={bgParams.blur}
                      onChange={e => setBgParams(p => ({ ...p, blur: Number(e.target.value) }))}
                    />
                  </label>

                  <label className="vs-slider-row">
                    <span>磨灰质感 <b>{Math.round(bgParams.matte * 100)}%</b></span>
                    <input
                      type="range" min={0} max={1} step={0.04} value={bgParams.matte}
                      onChange={e => setBgParams(p => ({ ...p, matte: Number(e.target.value) }))}
                    />
                  </label>
                </div>
              )}
            </div>
          </div>

          {/* Logo & typography / elements inspector */}
          <div className={`vs-section-group${mobilePane === 'design' ? ' is-mobile-hidden' : ''}`}>
            <div className="qv-group">
              <p className="qv-label">播客 Logo 样式与位置（画布可直接拖动）</p>
              <div className="qv-pills">
                {LOGO_SHAPES.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className={layout.logo.shape === item.id ? 'is-active' : ''}
                    onClick={() => setLayout(p => ({ ...p, logo: { ...p.logo, shape: item.id } }))}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {layout.logo.shape !== 'hidden' && (
                <>
                  <label className="vs-slider-row">
                    <span>Logo 大小 <b>{Math.round(layout.logo.scale * 100)}%</b></span>
                    <input
                      type="range" min={0.45} max={1.6} step={0.05} value={layout.logo.scale}
                      onChange={e => setLayout(p => ({ ...p, logo: { ...p.logo, scale: Number(e.target.value) } }))}
                    />
                  </label>

                  <div className="vs-pos-presets">
                    <button type="button" onClick={() => placeLogoPreset('default')}>默认位置</button>
                    <button type="button" onClick={() => placeLogoPreset('top-center')}>顶部居中</button>
                    <button type="button" onClick={() => placeLogoPreset('top-left')}>左上角</button>
                    <button type="button" onClick={() => placeLogoPreset('top-right')}>右上角</button>
                    <button type="button" onClick={() => placeLogoPreset('bottom-center')}>下方居中</button>
                  </div>
                </>
              )}
            </div>

            <div className="qv-group">
              <p className="qv-label">字体与画面元素</p>
              <div className="qv-pills">
                {FONTS.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    disabled={exporting}
                    className={font === item.id ? 'is-active' : ''}
                    onClick={() => pickFont(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <label className="vs-slider-row">
                <span>字幕字号 <b>{Math.round(layout.lyrics.scale * 100)}%</b></span>
                <input
                  type="range" min={0.75} max={1.35} step={0.05} value={layout.lyrics.scale}
                  onChange={e => setLayout(p => ({ ...p, lyrics: { ...p.lyrics, scale: Number(e.target.value) } }))}
                />
              </label>

              <div className="qv-pills">
                <button
                  type="button"
                  className={layout.title.visible ? 'is-active' : ''}
                  onClick={() => setLayout(p => ({ ...p, title: { ...p.title, visible: !p.title.visible } }))}
                >
                  {layout.title.visible ? <Eye size={12} /> : <EyeOff size={12} />} 标题时间
                </button>
                <button
                  type="button"
                  className={layout.wave.visible ? 'is-active' : ''}
                  onClick={() => setLayout(p => ({ ...p, wave: { ...p.wave, visible: !p.wave.visible } }))}
                >
                  {layout.wave.visible ? <Eye size={12} /> : <EyeOff size={12} />} 声波动画
                </button>
                <button
                  type="button"
                  className={layout.showWatermark ? 'is-active' : ''}
                  onClick={() => setLayout(p => ({ ...p, showWatermark: !p.showWatermark }))}
                >
                  {layout.showWatermark ? <Eye size={12} /> : <EyeOff size={12} />} 底部水印
                </button>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  )
}
