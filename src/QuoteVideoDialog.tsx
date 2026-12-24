import { useEffect, useMemo, useRef, useState } from 'react'
import { Download, Film, Image as ImageIcon, Minus, Pause, Play, Plus, Share2, Sparkles, Volume2, X } from 'lucide-react'
import { episodeLabel, shortTitle, timeLabel, type Episode } from './domain'
import { useDialog, useDialogExit } from './dialog'
import { getMemory, updateUserPrefs } from './history'
import { track } from './analytics'
import type { LyricCue } from './transcripts'
import {
  drawQuoteVideoFrame, prepareQuoteScene, renderQuoteVideo, renderStyleCoverPng, VIDEO_STYLES, videoDimensions,
  type PreparedScene, type VideoAspect, type VideoFont, type VideoResult, type VideoStyle,
} from './quoteVideo'

type Props = {
  episode: Episode
  allCues: LyricCue[]
  range: [number, number]
  tint: string
  chapterTitle?: string
  onChangeRange: (next: [number, number]) => void
  onClose: () => void
}

const ASPECTS: { id: VideoAspect; label: string; hint: string }[] = [
  { id: '3:4', label: '3:4', hint: '小红书' },
  { id: '9:16', label: '9:16', hint: '竖屏短视频' },
  { id: '1:1', label: '1:1', hint: '方形封面' },
]

const FONTS: { id: VideoFont; label: string }[] = [
  { id: 'mixed', label: '标题宋体 · 字幕黑体' },
  { id: 'serif', label: '全宋体' },
  { id: 'sans', label: '全黑体' },
]

export function QuoteVideoDialog({ episode, allCues, range, tint, chapterTitle, onChangeRange, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const previewCanvas = useRef<HTMLCanvasElement>(null)
  const previewAudio = useRef<HTMLAudioElement | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const { leaving, close } = useDialogExit(onClose)
  useDialog(dialog)

  const [aspect, setAspect] = useState<VideoAspect>(() => getMemory().prefs.videoAspect)
  const [style, setStyle] = useState<VideoStyle>(() => getMemory().prefs.videoStyle)
  const [font, setFont] = useState<VideoFont>(() => getMemory().prefs.videoFont)
  const [showWave, setShowWave] = useState(true)

  const pickStyle = (next: VideoStyle) => { setStyle(next); updateUserPrefs({ videoStyle: next }) }
  const pickAspect = (next: VideoAspect) => { setAspect(next); updateUserPrefs({ videoAspect: next }) }
  const pickFont = (next: VideoFont) => { setFont(next); updateUserPrefs({ videoFont: next }) }
  const [scene, setScene] = useState<PreparedScene | null>(null)
  const [auditioning, setAuditioning] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [progress, setProgress] = useState(0)
  const [stage, setStage] = useState('')
  const [result, setResult] = useState<VideoResult | null>(null)
  const [videoUrl, setVideoUrl] = useState('')
  const [error, setError] = useState('')
  const [savingCover, setSavingCover] = useState(false)

  const cues = useMemo(
    () => allCues.slice(Math.max(0, range[0]), Math.min(allCues.length, range[1] + 1)),
    [allCues, range],
  )
  const startSec = cues[0]?.startSec ?? 0
  const endSec = cues.at(-1)?.endSec ?? startSec + 5
  const rawDuration = Math.max(1, endSec - startSec)
  const clippedDuration = Math.min(60, Math.round(rawDuration))
  const fileBase = `贝儿说-${episodeLabel(episode)}-${timeLabel(startSec).replace(/:/g, '-')}-${style}`
  const fileName = `${fileBase}.${result?.ext ?? 'mp4'}`

  const stopAudition = () => {
    const audio = previewAudio.current
    if (audio) {
      audio.pause()
      audio.removeAttribute('src')
    }
    setAuditioning(false)
  }

  useEffect(() => {
    let live = true
    setResult(null)
    setError('')
    stopAudition()
    if (!cues.length) return
    void prepareQuoteScene({ episode, cues, tint, aspect, style, font, showWave, chapterTitle }).then(prepared => {
      if (live) setScene(prepared)
    })
    return () => { live = false }
  }, [episode, cues, tint, aspect, style, font, showWave, chapterTitle])

  // Live animated canvas preview — locks to real audio clock when auditioning, or loops smoothly when silent.
  useEffect(() => {
    if (!scene || result) return
    const canvas = previewCanvas.current
    if (!canvas) return
    canvas.width = scene.width
    canvas.height = scene.height
    const ctx = canvas.getContext('2d')!
    let raf = 0
    const origin = performance.now()
    const loop = () => {
      const audio = previewAudio.current
      let elapsed: number
      if (auditioning && audio && !audio.paused) {
        elapsed = Math.max(0, audio.currentTime - scene.startSec)
        if (elapsed >= scene.durationSec) {
          audio.currentTime = scene.startSec
          elapsed = 0
        }
      } else {
        elapsed = ((performance.now() - origin) / 1000) % Math.max(2, scene.durationSec)
      }
      const wave = 0.22 + 0.42 * Math.abs(Math.sin(elapsed * 3.1))
      drawQuoteVideoFrame(ctx, scene, elapsed, wave)
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [scene, result, auditioning])

  useEffect(() => {
    if (!result) {
      setVideoUrl('')
      return
    }
    const url = URL.createObjectURL(result.blob)
    setVideoUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [result])

  useEffect(() => () => {
    abortRef.current?.abort()
    stopAudition()
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code === 'Space' && !result && !exporting) {
        const tag = (event.target as HTMLElement | null)?.tagName
        if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'A') return
        event.preventDefault()
        toggleAudition()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const toggleAudition = () => {
    if (!episode.audioUrl || !scene) return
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
    const seekAndPlay = () => {
      audio!.currentTime = scene.startSec
      void audio!.play().then(() => setAuditioning(true)).catch(() => setAuditioning(false))
    }
    if (audio.readyState >= 1) seekAndPlay()
    else audio.addEventListener('loadedmetadata', seekAndPlay, { once: true })
  }

  const startExport = async () => {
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
        { episode, cues, tint, aspect, style, font, showWave, chapterTitle },
        (pct, label) => { setProgress(pct); setStage(label) },
        controller.signal,
      )
      setResult(output)
      setProgress(100)
      setStage('生成完成')
      track('quote_video_exported', {
        episode: episodeLabel(episode), aspect, style, font, duration_sec: Math.round(output.durationSec), format: output.ext,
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
    if (!cues.length) return
    setSavingCover(true)
    try {
      const blob = await renderStyleCoverPng({ episode, cues, tint, aspect, style, font, showWave, chapterTitle })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${fileBase}-封面.png`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 4000)
      track('quote_video_cover_saved', { episode: episodeLabel(episode), aspect, style })
    } catch {
      setError('封面导出失败，请稍后再试')
    } finally {
      setSavingCover(false)
    }
  }

  const shareFile = result ? new File([result.blob], fileName, { type: result.mime }) : null
  const canShare = Boolean(shareFile && navigator.canShare?.({ files: [shareFile] }))
  const doShare = async () => {
    if (!shareFile) return
    try {
      await navigator.share({ files: [shareFile], title: `贝儿说 · ${episodeLabel(episode)}` })
    } catch { /* cancelled */ }
  }

  const dims = videoDimensions(aspect)

  return (
    <dialog
      ref={dialog}
      className={`app-dialog qv-dialog${leaving ? ' is-leaving' : ''}`}
      aria-label="原声片段视频工坊"
      onCancel={event => { event.preventDefault(); abortRef.current?.abort(); stopAudition(); close() }}
    >
      <button className="share-scrim" type="button" tabIndex={-1} aria-label="关闭" onClick={() => { abortRef.current?.abort(); stopAudition(); close() }} />
      <div className="qv-studio">
        <header className="qv-head">
          <div className="qv-head-title">
            <span className="qv-badge"><Sparkles size={13} aria-hidden="true" /> 片段视频工坊</span>
            <h2>{episodeLabel(episode)} · {shortTitle(episode)}</h2>
            <p>{timeLabel(startSec)} – {timeLabel(endSec)} · {cues.length} 句 · 约 {clippedDuration} 秒{rawDuration > 60 ? '（导出时自动截取前 60 秒）' : ''}</p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭" onClick={() => { abortRef.current?.abort(); stopAudition(); close() }}>
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="qv-body">
          {/* Left column: generous live preview stage */}
          <section className="qv-preview-col" aria-label="实时预览">
            <div className="qv-stage">
              {videoUrl ? (
                <video
                  className="qv-media"
                  src={videoUrl}
                  controls
                  playsInline
                  autoPlay
                  loop
                  style={{ aspectRatio: `${dims.width} / ${dims.height}` }}
                />
              ) : (
                <canvas
                  ref={previewCanvas}
                  className="qv-media"
                  style={{ aspectRatio: `${dims.width} / ${dims.height}` }}
                />
              )}
            </div>

            {!result && (
              <div className="qv-preview-bar">
                <button type="button" className={`qv-audition${auditioning ? ' is-on' : ''}`} onClick={toggleAudition} disabled={exporting}>
                  {auditioning ? <Pause size={14} aria-hidden="true" /> : <Play size={14} fill="currentColor" aria-hidden="true" />}
                  {auditioning ? '停止试听' : '带原声试听预览'}
                </button>
                <span className="qv-preview-hint"><Volume2 size={13} aria-hidden="true" /> 实时预览即最终导出画面</span>
              </div>
            )}
          </section>

          {/* Right column: theme gallery & interactive studio controls */}
          <aside className="qv-controls-col" aria-label="样式设置">
            <div className="qv-group">
              <p className="qv-label">选择视觉主题（{VIDEO_STYLES.length} 款）</p>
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
              <div className="qv-aspect qv-aspect--3" role="group" aria-label="画面比例">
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

            <div className="qv-group">
              <p className="qv-label">字体与元素</p>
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
                <button
                  type="button"
                  disabled={exporting}
                  className={showWave ? 'is-active' : ''}
                  onClick={() => setShowWave(v => !v)}
                >
                  声波动画：{showWave ? '开' : '关'}
                </button>
              </div>
            </div>

            <div className="qv-group">
              <p className="qv-label">微调起止范围</p>
              <div className="qv-trim-row">
                <div className="qv-trim-box">
                  <span>起句 · {timeLabel(startSec)}</span>
                  <div>
                    <button type="button" disabled={exporting || range[0] <= 0} onClick={() => onChangeRange([range[0] - 1, range[1]])} aria-label="起句前移一句">
                      <Minus size={13} aria-hidden="true" />
                    </button>
                    <button type="button" disabled={exporting || range[0] >= range[1]} onClick={() => onChangeRange([range[0] + 1, range[1]])} aria-label="起句后移一句">
                      <Plus size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className="qv-trim-box">
                  <span>止句 · {timeLabel(endSec)}</span>
                  <div>
                    <button type="button" disabled={exporting || range[1] <= range[0]} onClick={() => onChangeRange([range[0], range[1] - 1])} aria-label="止句前移一句">
                      <Minus size={13} aria-hidden="true" />
                    </button>
                    <button type="button" disabled={exporting || range[1] >= allCues.length - 1} onClick={() => onChangeRange([range[0], range[1] + 1])} aria-label="止句后移一句">
                      <Plus size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {exporting && (
              <div className="qv-progress" role="status">
                <div className="qv-progress-bar"><span style={{ width: `${progress}%` }} /></div>
                <p>{stage}</p>
              </div>
            )}
            {error && <p className="qv-error" role="status">{error}</p>}

            <footer className="qv-actions">
              {!result ? (
                <>
                  <button type="button" className="qv-primary" disabled={exporting} onClick={startExport}>
                    <Film size={16} aria-hidden="true" /> {exporting ? '正在合成 MP4…' : '生成带原声视频（MP4）'}
                  </button>
                  <button type="button" className="qv-secondary" disabled={exporting || savingCover} onClick={saveCoverPng}>
                    <ImageIcon size={15} aria-hidden="true" /> {savingCover ? '保存中…' : '存当前封面图'}
                  </button>
                </>
              ) : (
                <>
                  {canShare && (
                    <button type="button" className="qv-primary" onClick={doShare}>
                      <Share2 size={16} aria-hidden="true" /> 分享视频
                    </button>
                  )}
                  <a className={canShare ? 'qv-secondary' : 'qv-primary'} href={videoUrl} download={fileName}>
                    <Download size={16} aria-hidden="true" /> 保存 {result.ext.toUpperCase()}（{(result.blob.size / (1024 * 1024)).toFixed(1)} MB）
                  </a>
                  <button type="button" className="qv-secondary" onClick={() => setResult(null)}>
                    换个样式重做
                  </button>
                </>
              )}
            </footer>
          </aside>
        </div>
      </div>
    </dialog>
  )
}
