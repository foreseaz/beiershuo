import { useEffect, useRef, useState } from 'react'
import { Download, Film, Share2, X } from 'lucide-react'
import { episodeLabel, timeLabel, type Episode } from './domain'
import { useDialog, useDialogExit } from './dialog'
import { track } from './analytics'
import type { LyricCue } from './transcripts'
import {
  drawQuoteVideoFrame, prepareQuoteScene, renderQuoteVideo, videoDimensions,
  type PreparedScene, type VideoAspect, type VideoResult,
} from './quoteVideo'

type Props = {
  episode: Episode
  cues: LyricCue[]
  tint: string
  chapterTitle?: string
  onClose: () => void
}

export function QuoteVideoDialog({ episode, cues, tint, chapterTitle, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const previewCanvas = useRef<HTMLCanvasElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const { leaving, close } = useDialogExit(onClose)
  useDialog(dialog)

  const [aspect, setAspect] = useState<VideoAspect>('3:4')
  const [scene, setScene] = useState<PreparedScene | null>(null)
  const [exporting, setExporting] = useState(false)
  const [progress, setProgress] = useState(0)
  const [stage, setStage] = useState('')
  const [result, setResult] = useState<VideoResult | null>(null)
  const [videoUrl, setVideoUrl] = useState('')
  const [error, setError] = useState('')

  const startSec = cues[0]?.startSec ?? 0
  const rawDuration = Math.max(1, (cues.at(-1)?.endSec ?? startSec + 5) - startSec)
  const clippedDuration = Math.min(60, Math.round(rawDuration))
  const fileName = `贝儿说-${episodeLabel(episode)}-${timeLabel(startSec).replace(/:/g, '-')}.${result?.ext ?? 'mp4'}`

  useEffect(() => {
    let live = true
    setResult(null)
    setError('')
    void prepareQuoteScene({ episode, cues, tint, aspect, chapterTitle }).then(prepared => {
      if (live) setScene(prepared)
    })
    return () => { live = false }
  }, [episode, cues, tint, aspect, chapterTitle])

  // Gentle live animated preview on Canvas before exporting.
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
      const elapsed = ((performance.now() - origin) / 1000) % Math.max(2, scene.durationSec)
      const wave = 0.25 + 0.35 * Math.abs(Math.sin(elapsed * 2.6))
      drawQuoteVideoFrame(ctx, scene, elapsed, wave)
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [scene, result])

  useEffect(() => {
    if (!result) {
      setVideoUrl('')
      return
    }
    const url = URL.createObjectURL(result.blob)
    setVideoUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [result])

  useEffect(() => () => abortRef.current?.abort(), [])

  const startExport = async () => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setExporting(true)
    setError('')
    setProgress(2)
    setStage('准备合成…')
    try {
      const output = await renderQuoteVideo(
        { episode, cues, tint, aspect, chapterTitle },
        (pct, label) => { setProgress(pct); setStage(label) },
        controller.signal,
      )
      setResult(output)
      setProgress(100)
      setStage('生成完成')
      track('quote_video_exported', {
        episode: episodeLabel(episode), aspect, duration_sec: Math.round(output.durationSec), format: output.ext,
      })
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setError((err as Error).message || '视频生成失败，请稍后再试')
      }
    } finally {
      setExporting(false)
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
      aria-label="导出星空原声视频"
      onCancel={event => { event.preventDefault(); abortRef.current?.abort(); close() }}
    >
      <button className="share-scrim" type="button" tabIndex={-1} aria-label="关闭" onClick={() => { abortRef.current?.abort(); close() }} />
      <div className="qv-card">
        <header className="qv-head">
          <div>
            <h2>导出星空原声视频</h2>
            <p>{episodeLabel(episode)} · {timeLabel(startSec)} · {cues.length} 句 · 约 {clippedDuration} 秒{rawDuration > 60 ? '（自动截取前 60 秒）' : ''}</p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭" onClick={() => { abortRef.current?.abort(); close() }}>
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="qv-aspect" role="group" aria-label="画面比例">
          <button type="button" disabled={exporting} className={aspect === '3:4' ? 'is-active' : ''} onClick={() => setAspect('3:4')}>
            3:4 · 小红书
          </button>
          <button type="button" disabled={exporting} className={aspect === '9:16' ? 'is-active' : ''} onClick={() => setAspect('9:16')}>
            9:16 · 竖屏短视频
          </button>
        </div>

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

        {exporting && (
          <div className="qv-progress" role="status">
            <div className="qv-progress-bar"><span style={{ width: `${progress}%` }} /></div>
            <p>{stage}</p>
          </div>
        )}
        {error && <p className="qv-error" role="status">{error}</p>}

        <footer className="qv-actions">
          {!result ? (
            <button type="button" className="qv-primary" disabled={exporting} onClick={startExport}>
              <Film size={16} aria-hidden="true" /> {exporting ? '正在生成…' : '生成带原声视频（MP4）'}
            </button>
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
                重新调整
              </button>
            </>
          )}
        </footer>
      </div>
    </dialog>
  )
}
