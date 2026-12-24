import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  ArrowUpRight, Bookmark, Captions, Check, ChevronDown, ChevronLeft, ChevronRight, Compass, Film, History, Image as ImageIcon,
  Link2, ListMusic, Pause, Play, RotateCcw, RotateCw, Scissors, Search, Share2, Sparkles, Trash2, X,
} from 'lucide-react'
import { dayLabel, episodeLabel, shortTitle, timeLabel, type Entity, type Episode, type Topic } from './domain'
import { track } from './analytics'
import { useDialog, useDialogExit } from './dialog'
import {
  addQuoteBookmark, getRecentEpisodeIds, getResumeTime, removeQuoteBookmark, useListeningMemory,
} from './history'
import { XiaoyuzhouIcon } from './platforms'
import type { usePlayer } from './player'
import type { QuoteShare } from './shareCard'
import {
  getEpisodeBodyMentions, getEpisodeEchoes, getEpisodeLyrics, getEpisodeRibbon, getLoadedBundle,
  loadTranscriptBundle, type LyricCue, type TranscriptBundle,
} from './transcripts'

type Props = {
  episode: Episode
  episodes: Episode[]
  episodesById: Map<string, Episode>
  stars: string[]
  topics: Topic[]
  entities: Map<string, Entity>
  player: ReturnType<typeof usePlayer>
  reducedMotion: boolean
  initialTime?: number | null
  onSelectEpisode: (episode: Episode) => void
  onPlayAt: (episode: Episode, startSec: number, title?: string) => void
  onStar: (id: string) => void
  onShareEpisode: (episode: Episode, trigger: HTMLButtonElement) => void
  onShareQuote: (share: QuoteShare, path: string, trigger: HTMLButtonElement) => void
  onStudioChange?: (open: boolean) => void
  onClose: () => void
}

const RATES = [1, 1.25, 1.5, 2, 0.8] as const

type MobileTab = 'lyrics' | 'chapters' | 'episodes'

export function LyricsPlayer({
  episode, episodes, episodesById, stars, topics, entities, player, reducedMotion, initialTime,
  onSelectEpisode, onPlayAt, onStar, onShareEpisode, onShareQuote, onStudioChange, onClose,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const lineRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const ignoreScrollUntil = useRef(0)
  const appliedInitialTime = useRef(false)
  const { leaving, close } = useDialogExit(onClose)
  useDialog(dialog)

  const [bundle, setBundle] = useState<TranscriptBundle | null>(() => getLoadedBundle())
  const [loading, setLoading] = useState(() => !getLoadedBundle())
  const [error, setError] = useState('')
  const [following, setFollowing] = useState(true)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [episodeFilter, setEpisodeFilter] = useState('')
  const [lyricQuery, setLyricQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [mobileTab, setMobileTab] = useState<MobileTab>('lyrics')
  const [scrubbing, setScrubbing] = useState<number | null>(null)
  const [showSidebar, setShowSidebar] = useState(true)

  // Quote selection state
  const [clipMode, setClipMode] = useState(false)
  const [clipAnchor, setClipAnchor] = useState<number | null>(null)
  const [clipRange, setClipRange] = useState<[number, number] | null>(null)
  const [pickerTab, setPickerTab] = useState<'all' | 'recent' | 'bookmarks'>('all')
  const [bookmarkSaved, setBookmarkSaved] = useState(false)
  const [copiedNotice, setCopiedNotice] = useState('')
  const noticeTimer = useRef(0)

  const showToast = useCallback((text: string) => {
    setCopiedNotice(text)
    window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setCopiedNotice(''), 2600)
  }, [])

  const shareTimestamp = useCallback(async (seconds: number, quoteText?: string) => {
    const sec = Math.max(0, Math.floor(seconds))
    const url = new URL(`/?${new URLSearchParams({ episode: episode.id, t: String(sec) })}`, window.location.origin).href
    const stamp = `${episodeLabel(episode)} · ${timeLabel(sec)}`
    const shareTitle = quoteText ? `「${quoteText}」— ${stamp}` : `${stamp} · ${shortTitle(episode)}`
    track('timestamp_shared', { episode: episodeLabel(episode), start_sec: sec })
    try {
      await navigator.clipboard.writeText(url)
      showToast(`已复制 ${stamp} 链接，打开即从这里播`)
    } catch {
      if (navigator.share) {
        try {
          await navigator.share({ title: shareTitle, url })
          showToast(`已分享 ${stamp}`)
        } catch { return }
      } else {
        showToast(url)
      }
    }
  }, [episode, showToast])

  useEffect(() => () => window.clearTimeout(noticeTimer.current), [])

  /** Open the dedicated `/studio` Video Studio page in a new tab so edits never get lost on close. */
  const openVideoStudio = (customRange?: [number, number] | null) => {
    if (player.playing) player.pause()
    onStudioChange?.(false)
    const params = new URLSearchParams({ episode: episode.id })
    const targetRange = customRange ?? clipRange
    if (targetRange) {
      params.set('from', String(targetRange[0]))
      params.set('to', String(targetRange[1]))
    } else {
      params.set('t', String(Math.max(0, Math.floor(displayPosition))))
    }
    const url = `/studio?${params}`
    track('studio_opened', { episode: episodeLabel(episode), has_range: Boolean(targetRange) })
    const win = window.open(url, '_blank')
    if (win) showToast('已在新标签页打开视频工坊，当前播放已暂停')
    else window.location.assign(url)
  }

  const memory = useListeningMemory()
  const recentEpisodes = useMemo(
    () => getRecentEpisodeIds(memory, 12).map(id => episodesById.get(id)).filter((ep): ep is Episode => Boolean(ep)),
    [episodesById, memory],
  )

  const isThisEpisodePlaying = player.cue?.episode.id === episode.id
  const livePosition = isThisEpisodePlaying ? player.position : (initialTime ?? 0)
  const displayPosition = scrubbing ?? livePosition
  const totalDuration = (isThisEpisodePlaying && player.duration > 0 ? player.duration : episode.durationSec) || 1

  const topicById = useMemo(() => new Map(topics.map(item => [item.id, item])), [topics])
  const colorOf = useCallback((topicId: string | undefined) => topicById.get(topicId ?? '')?.color ?? '#9fb0ff', [topicById])

  const tint = useMemo(() => {
    const first = entities.get(stars[0] ?? '')
    return colorOf(first?.topic)
  }, [colorOf, entities, stars])

  // Lazily load the full-show transcript & insights bundle once.
  const ensureBundle = useCallback(() => {
    if (getLoadedBundle()) {
      setBundle(getLoadedBundle())
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    loadTranscriptBundle()
      .then(loaded => setBundle(loaded))
      .catch(err => setError((err as Error).message || '逐字稿暂时无法载入'))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => {
    ensureBundle()
  }, [ensureBundle])

  // Clear per-episode UI states when switching episodes.
  useEffect(() => {
    setFollowing(true)
    setLyricQuery('')
    setSearchOpen(false)
    setClipMode(false)
    setClipAnchor(null)
    setClipRange(null)
  }, [episode.id])

  const { cues } = useMemo(() => {
    if (!bundle) return { cues: [] as LyricCue[] }
    return getEpisodeLyrics(bundle, episode.id, episode.title)
  }, [bundle, episode.id, episode.title])

  const ribbon = useMemo(() => (bundle ? getEpisodeRibbon(bundle, episode.id) : []), [bundle, episode.id])
  const bodyMentions = useMemo(() => (bundle ? getEpisodeBodyMentions(bundle, episode.id) : []), [bundle, episode.id])
  const echoes = useMemo(() => (bundle ? getEpisodeEchoes(bundle, episode.id) : []), [bundle, episode.id])

  // Active lyric cue index (exact 0.1s ASR alignment).
  const activeCueIndex = useMemo(() => {
    if (!cues.length) return -1
    if (!isThisEpisodePlaying && initialTime == null) return -1
    let found = -1
    for (let i = 0; i < cues.length; i += 1) {
      if (cues[i].startSec <= displayPosition + 0.15) found = i
      else break
    }
    if (found >= 0 && displayPosition > cues[found].endSec + 4 && found === cues.length - 1) return -1
    return found
  }, [cues, displayPosition, isThisEpisodePlaying, initialTime])

  const activeCueId = activeCueIndex >= 0 ? cues[activeCueIndex].id : ''

  // Active chapter & active topic from the minute-by-minute ribbon.
  const activeChapterIndex = useMemo(() => {
    let found = -1
    for (let i = 0; i < episode.chapters.length; i += 1) {
      if (episode.chapters[i].startSec <= displayPosition + 0.5) found = i
      else break
    }
    return found
  }, [episode.chapters, displayPosition])

  const activeRibbonTopic = useMemo(() => {
    if (!ribbon.length) return null
    const bin = Math.min(ribbon.length - 1, Math.max(0, Math.floor((displayPosition / totalDuration) * ribbon.length)))
    const tid = ribbon[bin]
    return tid ? topicById.get(tid) ?? null : null
  }, [displayPosition, ribbon, topicById, totalDuration])

  // Weave chapters cleanly before their corresponding lyric lines.
  const chapterBeforeCue = useMemo(() => {
    const map = new Map<string, { startSec: number; title: string }[]>()
    if (!cues.length || !episode.chapters.length) return map
    for (const chapter of episode.chapters) {
      const target = cues.find(cue => cue.endSec >= chapter.startSec - 1)
      if (!target) continue
      const list = map.get(target.id)
      if (list) list.push(chapter)
      else map.set(target.id, [chapter])
    }
    return map
  }, [cues, episode.chapters])

  const scrollToCue = useCallback((cueId: string, instant = false) => {
    const container = scroller.current
    const el = lineRefs.current.get(cueId)
    if (!container || !el) return
    const elRect = el.getBoundingClientRect()
    const boxRect = container.getBoundingClientRect()
    const elTopInScroll = (elRect.top - boxRect.top) + container.scrollTop
    const targetTop = Math.max(0, elTopInScroll - container.clientHeight * 0.38 + elRect.height * 0.5)
    const farJump = Math.abs(targetTop - container.scrollTop) > container.clientHeight * 2.5
    const useInstant = instant || reducedMotion || farJump
    ignoreScrollUntil.current = Date.now() + (useInstant ? 180 : 900)
    container.scrollTo({
      top: targetTop,
      behavior: useInstant ? 'auto' : 'smooth',
    })
  }, [reducedMotion])

  // Scroll straight to `initialTime` once cues load (e.g. opened from a `/?episode=...&t=...` deep link).
  useEffect(() => {
    if (appliedInitialTime.current || initialTime == null || !cues.length) return
    appliedInitialTime.current = true
    const target = cues.find(cue => cue.endSec >= initialTime) ?? cues[0]
    if (target) {
      requestAnimationFrame(() => scrollToCue(target.id, true))
    }
  }, [cues, initialTime, scrollToCue])

  // Follow active lyric line smoothly during playback.
  useEffect(() => {
    if (!following || !activeCueId || mobileTab !== 'lyrics' || lyricQuery.trim() || clipMode) return
    scrollToCue(activeCueId)
  }, [activeCueId, following, mobileTab, lyricQuery, clipMode, scrollToCue])

  const onLyricsScroll = () => {
    if (Date.now() < ignoreScrollUntil.current) return
    if (following && isThisEpisodePlaying) setFollowing(false)
  }

  const jumpToTime = useCallback((seconds: number, title?: string) => {
    const target = Math.max(0, Math.min(seconds, totalDuration))
    setFollowing(true)
    if (cues.length) {
      const targetCue = cues.find(cue => cue.endSec >= target) ?? cues[cues.length - 1]
      if (targetCue) scrollToCue(targetCue.id)
    }
    if (isThisEpisodePlaying) {
      player.seek(target, true)
    } else {
      onPlayAt(episode, target, title ?? shortTitle(episode))
    }
  }, [cues, episode, isThisEpisodePlaying, onPlayAt, player, scrollToCue, totalDuration])

  const togglePlayback = useCallback(() => {
    if (isThisEpisodePlaying) {
      player.toggle()
    } else {
      onPlayAt(episode, initialTime ?? 0, shortTitle(episode))
    }
  }, [episode, initialTime, isThisEpisodePlaying, onPlayAt, player])

  const stepChapter = (delta: -1 | 1) => {
    if (!episode.chapters.length) return
    const nextIndex = delta > 0
      ? Math.min(episode.chapters.length - 1, activeChapterIndex + 1)
      : Math.max(0, activeChapterIndex <= 0 ? 0 : activeChapterIndex - 1)
    const chapter = episode.chapters[nextIndex]
    if (chapter) jumpToTime(chapter.startSec, chapter.title)
  }

  const cycleRate = () => {
    const idx = RATES.indexOf(player.rate as (typeof RATES)[number])
    player.setRate(RATES[(idx + 1) % RATES.length])
  }

  // Quote clip selection logic: tap 1st line to anchor, tap 2nd line to select the range.
  const handleLineClick = (cue: LyricCue) => {
    if (!clipMode) {
      jumpToTime(cue.startSec)
      return
    }
    if (clipAnchor === null || (clipRange && clipRange[0] !== clipRange[1])) {
      setClipAnchor(cue.index)
      setClipRange([cue.index, cue.index])
    } else {
      const from = Math.min(clipAnchor, cue.index)
      const to = Math.max(clipAnchor, cue.index)
      setClipRange([from, to])
      setClipAnchor(null)
    }
  }

  const startClipAt = (cueIndex: number) => {
    const endIdx = Math.min(cues.length - 1, cueIndex + 2)
    setClipMode(true)
    setClipAnchor(null)
    setClipRange([cueIndex, endIdx])
  }

  const selectedCues = useMemo(() => {
    if (!clipRange || !cues.length) return []
    const [from, to] = clipRange
    return cues.slice(Math.max(0, from), Math.min(cues.length, to + 1))
  }, [clipRange, cues])

  const selectedDuration = selectedCues.length
    ? Math.max(1, Math.round(selectedCues[selectedCues.length - 1].endSec - selectedCues[0].startSec))
    : 0

  const selectedChapterTitle = useMemo(() => {
    if (!selectedCues.length) return undefined
    const at = selectedCues[0].startSec
    let found: string | undefined
    for (const ch of episode.chapters) {
      if (ch.startSec <= at + 1) found = ch.title
      else break
    }
    return found
  }, [episode.chapters, selectedCues])

  const triggerBookmark = () => {
    if (!selectedCues.length) return
    addQuoteBookmark({
      episodeId: episode.id,
      startSec: selectedCues[0].startSec,
      endSec: selectedCues[selectedCues.length - 1].endSec,
      text: selectedCues.map(c => c.text).join(''),
    })
    setBookmarkSaved(true)
    window.setTimeout(() => setBookmarkSaved(false), 1600)
  }

  const triggerQuoteCard = (button: HTMLButtonElement) => {
    if (!selectedCues.length) return
    const text = selectedCues.map(c => c.text).join('')
    const startSec = selectedCues[0].startSec
    const endSec = selectedCues[selectedCues.length - 1].endSec
    const path = `/?${new URLSearchParams({ episode: episode.id, t: String(Math.floor(startSec)) })}`
    onShareQuote(
      {
        kind: 'quote',
        episode,
        tint: activeRibbonTopic?.color ?? tint,
        quote: text,
        startSec,
        endSec,
        chapterTitle: selectedChapterTitle,
      },
      path,
      button,
    )
  }

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA'
      if (event.key === 'Escape') {
        event.preventDefault()
        if (pickerOpen) setPickerOpen(false)
        else if (searchOpen) { setSearchOpen(false); setLyricQuery('') }
        else if (clipMode) { setClipMode(false); setClipRange(null); setClipAnchor(null) }
        else close()
        return
      }
      if (typing) return
      if (event.code === 'Space') {
        event.preventDefault()
        togglePlayback()
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        if (isThisEpisodePlaying) player.back()
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        if (isThisEpisodePlaying) player.forward()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [clipMode, close, isThisEpisodePlaying, pickerOpen, player, searchOpen, togglePlayback])

  const filteredEpisodes = useMemo(() => {
    const q = episodeFilter.trim().toLowerCase()
    if (!q) return episodes
    return episodes.filter(ep =>
      ep.title.toLowerCase().includes(q)
      || (ep.officialTopic ?? '').toLowerCase().includes(q)
      || episodeLabel(ep).toLowerCase().includes(q),
    )
  }, [episodeFilter, episodes])

  const normalizedQuery = lyricQuery.trim().toLowerCase()
  const visibleCues = useMemo(() => {
    if (!normalizedQuery) return cues
    return cues.filter(cue => cue.text.toLowerCase().includes(normalizedQuery))
  }, [cues, normalizedQuery])

  const currentChapter = activeChapterIndex >= 0 ? episode.chapters[activeChapterIndex] : null
  const activeTint = activeRibbonTopic?.color ?? tint

  const renderHighlighted = (text: string) => {
    if (!normalizedQuery) return text
    const lower = text.toLowerCase()
    const idx = lower.indexOf(normalizedQuery)
    if (idx < 0) return text
    return (
      <>
        {text.slice(0, idx)}
        <mark>{text.slice(idx, idx + normalizedQuery.length)}</mark>
        {text.slice(idx + normalizedQuery.length)}
      </>
    )
  }

  return (
    <dialog
      ref={dialog}
      className={`app-dialog lyrics-dialog${leaving ? ' is-leaving' : ''}`}
      aria-label={`逐字稿播放器 · ${episode.title}`}
      style={{ '--lp-tint': activeTint } as CSSProperties}
      onCancel={event => { event.preventDefault(); close() }}
    >
      <div className="lp-backdrop" aria-hidden="true" />
      <div className="lp-shell">
        <header className="lp-header">
          <div className="lp-header-left">
            <button
              type="button"
              className={`lp-ep-trigger${pickerOpen ? ' is-open' : ''}`}
              onClick={() => setPickerOpen(open => !open)}
              aria-expanded={pickerOpen}
              aria-label="切换单集"
            >
              <img src="/brand/show-cover.png" alt="" className="lp-ep-thumb" />
              <span className="lp-ep-trigger-text">
                <span className="lp-ep-kicker">{episodeLabel(episode)} · {dayLabel(episode.publishedAt)}</span>
                <span className="lp-ep-name">{shortTitle(episode)}</span>
              </span>
              <ChevronDown size={16} aria-hidden="true" className="lp-ep-chevron" />
            </button>
          </div>

          <div className="lp-header-tools">
            {searchOpen ? (
              <label className="lp-search-box">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={lyricQuery}
                  onChange={e => setLyricQuery(e.target.value)}
                  placeholder="在本集全部文稿中找一句话…"
                  autoFocus
                />
                <button type="button" className="icon-button lp-search-clear" aria-label="关闭搜索"
                  onClick={() => { setLyricQuery(''); setSearchOpen(false) }}>
                  <X size={14} aria-hidden="true" />
                </button>
              </label>
            ) : (
              <button type="button" className="lp-tool-btn" onClick={() => setSearchOpen(true)} title="在本集文稿中搜索">
                <Search size={15} aria-hidden="true" /><span>搜句子</span>
              </button>
            )}
            <button
              type="button"
              className={`lp-tool-btn${clipMode ? ' is-active' : ''}`}
              onClick={() => {
                if (clipMode) {
                  setClipMode(false)
                  setClipRange(null)
                  setClipAnchor(null)
                } else {
                  const base = activeCueIndex >= 0 ? activeCueIndex : 0
                  if (cues.length) startClipAt(base)
                  else setClipMode(true)
                  setMobileTab('lyrics')
                }
              }}
              title="选句收藏、生成金句卡片或打开视频工坊"
            >
              <Scissors size={15} aria-hidden="true" /><span>{clipMode ? '退出摘录' : '摘录'}</span>
            </button>
            <button
              type="button"
              className="lp-tool-btn"
              onClick={() => openVideoStudio()}
              title="在新页面打开原声视频工坊（支持自定义背景图与拖拽排版）"
            >
              <Film size={15} aria-hidden="true" /><span>视频工坊</span>
            </button>
            <button
              type="button"
              className={`lp-tool-btn lp-sidebar-toggle${showSidebar ? ' is-active' : ''}`}
              onClick={() => setShowSidebar(v => !v)}
              title={showSidebar ? '隐藏侧栏' : '显示章节与回响'}
            >
              <ListMusic size={15} aria-hidden="true" /><span>目录</span>
            </button>
            <button
              type="button"
              className="lp-tool-btn"
              onClick={event => onShareEpisode(episode, event.currentTarget)}
              title="分享整期单集"
            >
              <Share2 size={15} aria-hidden="true" /><span>分享</span>
            </button>
            <button
              type="button"
              className="icon-button lp-close"
              onClick={close}
              aria-label="收起播放器，回到星图"
              title="收起播放器（Esc）"
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* Mobile segmented navigation */}
        <div className="lp-mobile-tabs" role="tablist" aria-label="视图切换">
          <button type="button" role="tab" aria-selected={mobileTab === 'lyrics'}
            className={mobileTab === 'lyrics' ? 'is-active' : ''} onClick={() => setMobileTab('lyrics')}>
            <Captions size={14} aria-hidden="true" /> 逐字稿
          </button>
          <button type="button" role="tab" aria-selected={mobileTab === 'chapters'}
            className={mobileTab === 'chapters' ? 'is-active' : ''} onClick={() => setMobileTab('chapters')}>
            <ListMusic size={14} aria-hidden="true" /> 章节与回响
          </button>
          <button type="button" role="tab" aria-selected={mobileTab === 'episodes'}
            className={mobileTab === 'episodes' ? 'is-active' : ''} onClick={() => setMobileTab('episodes')}>
            选集 ({episodes.length})
          </button>
        </div>

        {/* Desktop episode picker popover with All / Recent History / Saved Bookmarks */}
        {pickerOpen && (
          <div className="lp-picker" role="dialog" aria-label="选择单集与收听记录">
            <div className="lp-picker-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={pickerTab === 'all'}
                className={pickerTab === 'all' ? 'is-active' : ''} onClick={() => setPickerTab('all')}>
                全部 ({episodes.length})
              </button>
              <button type="button" role="tab" aria-selected={pickerTab === 'recent'}
                className={pickerTab === 'recent' ? 'is-active' : ''} onClick={() => setPickerTab('recent')}>
                <History size={12} aria-hidden="true" /> 最近 ({recentEpisodes.length})
              </button>
              <button type="button" role="tab" aria-selected={pickerTab === 'bookmarks'}
                className={pickerTab === 'bookmarks' ? 'is-active' : ''} onClick={() => setPickerTab('bookmarks')}>
                <Bookmark size={12} aria-hidden="true" /> 收藏 ({memory.bookmarks.length})
              </button>
            </div>

            {pickerTab === 'all' && (
              <div className="lp-picker-head">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={episodeFilter}
                  onChange={e => setEpisodeFilter(e.target.value)}
                  placeholder={`搜索全部 ${episodes.length} 期节目…`}
                  autoFocus
                />
                {episodeFilter && (
                  <button type="button" className="icon-button" aria-label="清空" onClick={() => setEpisodeFilter('')}>
                    <X size={14} aria-hidden="true" />
                  </button>
                )}
              </div>
            )}

            <div className="lp-picker-list">
              {pickerTab === 'bookmarks' ? (
                memory.bookmarks.length > 0 ? memory.bookmarks.map(bm => {
                  const ep = episodesById.get(bm.episodeId)
                  if (!ep) return null
                  return (
                    <div key={bm.id} className="lp-bm-row">
                      <button
                        type="button"
                        className="lp-bm-main"
                        onClick={() => {
                          setPickerOpen(false)
                          onSelectEpisode(ep)
                          onPlayAt(ep, bm.startSec, shortTitle(ep))
                        }}
                      >
                        <span className="lp-bm-meta">{episodeLabel(ep)} · {timeLabel(bm.startSec)} · {shortTitle(ep)}</span>
                        <span className="lp-bm-quote">“{bm.text}”</span>
                      </button>
                      <button
                        type="button"
                        className="icon-button lp-bm-del"
                        aria-label="删除收藏"
                        onClick={() => removeQuoteBookmark(bm.id)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  )
                }) : <p className="lp-empty">还没有收藏金句，点顶部「摘录分享」可以保存喜欢的句子</p>
              ) : (
                (pickerTab === 'recent' ? recentEpisodes : filteredEpisodes).map(ep => {
                  const selected = ep.id === episode.id
                  const playingNow = player.cue?.episode.id === ep.id && player.playing
                  const prog = memory.progress[ep.id]
                  const resume = getResumeTime(memory, ep.id)
                  const pct = prog && prog.duration > 0 ? Math.min(100, Math.round((prog.position / prog.duration) * 100)) : 0
                  return (
                    <button
                      key={ep.id}
                      type="button"
                      className={`lp-picker-item${selected ? ' is-selected' : ''}`}
                      onClick={() => {
                        setPickerOpen(false)
                        setEpisodeFilter('')
                        onSelectEpisode(ep)
                        onPlayAt(ep, resume, shortTitle(ep))
                      }}
                    >
                      <span className="lp-picker-num">
                        {playingNow ? <span className="lp-eq" aria-hidden="true"><i /><i /><i /></span> : episodeLabel(ep)}
                      </span>
                      <span className="lp-picker-meta">
                        <strong>{shortTitle(ep)}</strong>
                        <small>
                          {prog?.completed
                            ? '已听完'
                            : resume > 0
                              ? `上次听到 ${timeLabel(resume)} (${pct}%)`
                              : `${dayLabel(ep.publishedAt)} · ${Math.round(ep.durationSec / 60)} 分钟`}
                        </small>
                        {pct > 0 && !prog?.completed && (
                          <span className="lp-picker-prog" aria-hidden="true"><span style={{ width: `${pct}%` }} /></span>
                        )}
                      </span>
                    </button>
                  )
                })
              )}
              {pickerTab === 'recent' && !recentEpisodes.length && <p className="lp-empty">还没有本地收听记录</p>}
              {pickerTab === 'all' && !filteredEpisodes.length && <p className="lp-empty">没有找到匹配的节目</p>}
            </div>
          </div>
        )}

        <div className={`lp-body${showSidebar ? '' : ' is-wide'}`}>
          {/* Left column: episode hero, stars, body mentions, chapters, cross-episode echoes */}
          <aside className={`lp-aside${mobileTab === 'chapters' ? ' is-mobile-shown' : ''}`}>
            <div className="lp-aside-scroll">
              <div className="lp-aside-hero">
                <p className="lp-aside-meta">
                  {episodeLabel(episode)} · {dayLabel(episode.publishedAt)} · {Math.round(episode.durationSec / 60)} 分钟
                </p>
                <h2 className="lp-aside-title">{shortTitle(episode)}</h2>
                {episode.officialTopic && <p className="lp-aside-topic">本期主题 · {episode.officialTopic}</p>}
                {stars.length > 0 && (
                  <div className="lp-aside-stars">
                    {stars.map(id => {
                      const concept = entities.get(id)
                      if (!concept) return null
                      return (
                        <button
                          key={id}
                          type="button"
                          style={{ '--tint': colorOf(concept.topic) } as CSSProperties}
                          onClick={() => { close(); onStar(id) }}
                        >
                          <span aria-hidden="true" />{concept.name}
                        </button>
                      )
                    })}
                  </div>
                )}

                {bodyMentions.length > 0 && (
                  <div className="lp-body-mentions">
                    <p className="lp-section-label">正片中还聊到 · 点选直达</p>
                    <div className="lp-aside-stars">
                      {bodyMentions.slice(0, 8).map(item => {
                        const ent = entities.get(item.entityId)
                        if (!ent) return null
                        return (
                          <button
                            key={item.entityId}
                            type="button"
                            className="lp-mention-chip"
                            style={{ '--tint': colorOf(ent.topic ?? ent.topicIds[0]) } as CSSProperties}
                            onClick={() => {
                              jumpToTime(item.startSec)
                              setMobileTab('lyrics')
                            }}
                            title={`在 ${timeLabel(item.startSec)} 提到 ${ent.name}（共 ${item.count} 处）`}
                          >
                            <span aria-hidden="true" />{ent.name}
                            <small>{timeLabel(item.startSec)}</small>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>

              {episode.chapters.length > 0 && (
                <div className="lp-chapters" aria-label="章节列表">
                  <p className="lp-section-label">章节 · {episode.chapters.length}</p>
                  <div className="lp-chapter-list">
                    {episode.chapters.map((chapter, idx) => {
                      const active = idx === activeChapterIndex && isThisEpisodePlaying
                      return (
                        <button
                          key={`${chapter.startSec}-${idx}`}
                          type="button"
                          className={`lp-chapter${active ? ' is-active' : ''}`}
                          onClick={() => {
                            jumpToTime(chapter.startSec, chapter.title)
                            setMobileTab('lyrics')
                          }}
                        >
                          <span className="lp-chapter-time">{timeLabel(chapter.startSec)}</span>
                          <span className="lp-chapter-title">{chapter.title}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}

              {echoes.length > 0 && (
                <div className="lp-echoes" aria-label="跨期回响">
                  <p className="lp-section-label"><Sparkles size={12} aria-hidden="true" /> 跨期回响 · 隔空的对话</p>
                  <div className="lp-echo-list">
                    {echoes.map((echo, idx) => {
                      const target = episodesById.get(echo.targetEpisodeId)
                      if (!target) return null
                      return (
                        <button
                          key={`${echo.targetEpisodeId}-${idx}`}
                          type="button"
                          className="lp-echo-card"
                          onClick={() => {
                            onSelectEpisode(target)
                            onPlayAt(target, echo.toSec, shortTitle(target))
                            setMobileTab('lyrics')
                          }}
                        >
                          <span className="lp-echo-meta">
                            {episodeLabel(target)} · {timeLabel(echo.toSec)} · {echo.terms.join(' / ')}
                          </span>
                          <span className="lp-echo-quote">“{echo.quote}”</span>
                          <span className="lp-echo-ep">{shortTitle(target)}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="lp-aside-foot">
              <a href={episode.xiaoyuzhouUrl} target="_blank" rel="noreferrer">
                <XiaoyuzhouIcon /> 在小宇宙打开 <ArrowUpRight size={13} aria-hidden="true" />
              </a>
            </div>
          </aside>

          {/* Mobile episodes list tab */}
          {mobileTab === 'episodes' && (
            <section className="lp-mobile-episodes" aria-label="选择单集">
              <div className="lp-picker-head">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={episodeFilter}
                  onChange={e => setEpisodeFilter(e.target.value)}
                  placeholder={`搜索全部 ${episodes.length} 期节目…`}
                />
              </div>
              <div className="lp-picker-list">
                {filteredEpisodes.map(ep => (
                  <button
                    key={ep.id}
                    type="button"
                    className={`lp-picker-item${ep.id === episode.id ? ' is-selected' : ''}`}
                    onClick={() => {
                      onSelectEpisode(ep)
                      onPlayAt(ep, 0, shortTitle(ep))
                      setMobileTab('lyrics')
                    }}
                  >
                    <span className="lp-picker-num">{episodeLabel(ep)}</span>
                    <span className="lp-picker-meta">
                      <strong>{shortTitle(ep)}</strong>
                      <small>{dayLabel(ep.publishedAt)} · {Math.round(ep.durationSec / 60)} 分钟</small>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Main stage: synced full-episode lyrics */}
          <section
            className={`lp-stage${mobileTab === 'lyrics' ? ' is-mobile-shown' : ''}`}
            aria-label="同步逐字稿"
          >
            <div className="lp-now-chapter">
              <span className="lp-now-dot" aria-hidden="true" />
              {clipMode ? (
                <span className="lp-clip-hint">
                  摘录模式：点选起止两句，生成金句图或星空原声视频
                </span>
              ) : (
                <span>
                  {currentChapter ? `${timeLabel(currentChapter.startSec)} · ${currentChapter.title}` : shortTitle(episode)}
                  {activeRibbonTopic && <em className="lp-now-topic"> · {activeRibbonTopic.title}</em>}
                </span>
              )}
            </div>

            <div className="lp-lyrics-scroll" ref={scroller} onScroll={onLyricsScroll}>
              <div className="lp-lyrics-inner">
                {loading && !cues.length && (
                  <div className="lp-state" role="status">
                    <span className="lp-spinner" aria-hidden="true" />
                    <p>正在载入全集逐字稿（仅首次加载一次）…</p>
                  </div>
                )}

                {error && !cues.length && (
                  <div className="lp-state" role="status">
                    <p>{error}</p>
                    <button type="button" className="lp-retry" onClick={ensureBundle}>重试</button>
                  </div>
                )}

                {!loading && !error && bundle && !cues.length && (
                  <div className="lp-state" role="status">
                    <p>这一期暂时还没有收录逐字稿</p>
                  </div>
                )}

                {visibleCues.map((cue, index) => {
                  const prevCue: LyricCue | undefined = visibleCues[index - 1]
                  const chaptersHere = normalizedQuery ? undefined : chapterBeforeCue.get(cue.id)
                  const isActive = cue.id === activeCueId
                  const isPast = activeCueIndex >= 0 && isThisEpisodePlaying && cue.endSec < displayPosition
                  const showSpeakerBadge = Boolean(cue.speaker && cue.speaker !== prevCue?.speaker)
                  const isSelected = Boolean(clipRange && cue.index >= clipRange[0] && cue.index <= clipRange[1])
                  const isClipStart = Boolean(clipMode && clipRange && cue.index === clipRange[0])
                  const isClipEnd = Boolean(clipMode && clipRange && cue.index === clipRange[1])

                  return (
                    <div key={cue.id} className={`lp-cue-wrap${cue.paragraphStart && index > 0 ? ' is-para' : ''}`}>
                      {chaptersHere?.map(ch => (
                        <button
                          key={`ch-${ch.startSec}`}
                          type="button"
                          className="lp-inline-chapter"
                          onClick={() => jumpToTime(ch.startSec, ch.title)}
                        >
                          <span>{timeLabel(ch.startSec)}</span>
                          <strong>{ch.title}</strong>
                        </button>
                      ))}
                      {showSpeakerBadge && <span className="lp-speaker">{cue.speaker}</span>}
                      <div className={`lp-line-row${isActive ? ' is-active' : ''}`}>
                        <button
                          ref={el => {
                            if (el) lineRefs.current.set(cue.id, el)
                            else lineRefs.current.delete(cue.id)
                          }}
                          type="button"
                          className={`lp-line${isActive ? ' is-active' : isPast ? ' is-past' : ''}${isSelected ? ' is-selected' : ''}${clipMode ? ' is-clip-mode' : ''}`}
                          aria-current={isActive ? 'true' : undefined}
                          aria-pressed={clipMode ? isSelected : undefined}
                          onClick={() => handleLineClick(cue)}
                        >
                          <span className="lp-line-time">
                            {timeLabel(cue.startSec)}
                            {isClipStart && isClipEnd && <em className="lp-clip-tag">起·止</em>}
                            {isClipStart && !isClipEnd && <em className="lp-clip-tag">起点</em>}
                            {!isClipStart && isClipEnd && <em className="lp-clip-tag is-end">终点</em>}
                          </span>
                          <span className="lp-line-text">{renderHighlighted(cue.text)}</span>
                        </button>
                        {!clipMode && (
                          <button
                            type="button"
                            className="lp-line-share"
                            aria-label={`分享 ${timeLabel(cue.startSec)} 这一句`}
                            title={`复制 ${timeLabel(cue.startSec)} 直达链接`}
                            onClick={() => void shareTimestamp(cue.startSec, cue.text)}
                          >
                            <Link2 size={14} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}

                {normalizedQuery && !visibleCues.length && cues.length > 0 && (
                  <div className="lp-state">
                    <p>本集文稿里没有找到「{lyricQuery}」</p>
                  </div>
                )}

                {cues.length > 0 && (
                  <p className="lp-footnote">
                    共 {cues.length} 句 · 逐字稿由语音识别生成，点击任意一句从那一刻起播，点顶部「摘录分享」可做金句图或原声视频。
                  </p>
                )}
              </div>
            </div>

            {isThisEpisodePlaying && player.autoplayBlocked && !player.playing && (
              <button
                type="button"
                className="lp-autoplay-pill"
                onClick={() => player.resume()}
              >
                <Play size={14} fill="currentColor" aria-hidden="true" /> 点一下，从 {timeLabel(displayPosition)} 开始收听
              </button>
            )}

            {copiedNotice && (
              <div className="lp-toast" role="status" aria-live="polite">
                <Check size={14} aria-hidden="true" /> {copiedNotice}
              </div>
            )}

            {!following && activeCueId && mobileTab === 'lyrics' && !normalizedQuery && !clipMode && !player.autoplayBlocked && (
              <button
                type="button"
                className="lp-sync-pill"
                onClick={() => {
                  setFollowing(true)
                  scrollToCue(activeCueId)
                }}
              >
                <Compass size={14} aria-hidden="true" /> 回到正在讲的这句
              </button>
            )}

            {clipMode && (
              <div className="lp-clip-bar" role="region" aria-label="摘录操作">
                <div className="lp-clip-info">
                  {clipAnchor !== null && selectedCues.length > 0 ? (
                    <>
                      <strong>已定起点 {timeLabel(selectedCues[0].startSec)} · 请再点另一句作为终点</strong>
                      <span>也可以直接保存当前这 1 句</span>
                    </>
                  ) : selectedCues.length > 0 ? (
                    <>
                      <strong>已选 {selectedCues.length} 句 · 约 {selectedDuration} 秒</strong>
                      <span>起点 {timeLabel(selectedCues[0].startSec)} → 终点 {timeLabel(selectedCues[selectedCues.length - 1].endSec)}</span>
                    </>
                  ) : (
                    <strong>点选任意句子作为起点</strong>
                  )}
                </div>
                <div className="lp-clip-actions">
                  {clipRange && (
                    <>
                      <button
                        type="button"
                        className="lp-clip-nudge"
                        disabled={clipRange[1] >= cues.length - 1}
                        onClick={() => setClipRange([clipRange[0], Math.min(cues.length - 1, clipRange[1] + 1)])}
                        title="多选后面一句"
                      >
                        +1 句
                      </button>
                      <button
                        type="button"
                        className="lp-clip-btn"
                        onClick={triggerBookmark}
                      >
                        {bookmarkSaved ? <Check size={14} aria-hidden="true" /> : <Bookmark size={14} aria-hidden="true" />}
                        {bookmarkSaved ? '已收藏' : '收藏'}
                      </button>
                      <button
                        type="button"
                        className="lp-clip-btn"
                        onClick={event => triggerQuoteCard(event.currentTarget)}
                      >
                        <ImageIcon size={14} aria-hidden="true" /> 金句卡片
                      </button>
                      <button
                        type="button"
                        className="lp-clip-btn lp-clip-btn--primary"
                        onClick={() => openVideoStudio(clipRange)}
                      >
                        <Film size={14} aria-hidden="true" /> 去视频工坊 <ArrowUpRight size={13} aria-hidden="true" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>

        {/* Bottom transport dock with minute-by-minute nebula topic ribbon */}
        <footer className="lp-dock">
          <div className="lp-scrubber-row">
            <span className="lp-time">{timeLabel(displayPosition)}</span>
            <div className="lp-scrubber">
              <div className="lp-scrubber-track" aria-hidden="true">
                {ribbon.length > 0 && (
                  <div className="lp-scrubber-ribbon">
                    {ribbon.map((tid, idx) => (
                      <span
                        key={idx}
                        style={{ background: tid ? topicById.get(tid)?.color ?? 'transparent' : 'transparent' }}
                      />
                    ))}
                  </div>
                )}
                <div
                  className="lp-scrubber-fill"
                  style={{ width: `${Math.min(100, (displayPosition / totalDuration) * 100)}%` }}
                />
                {episode.chapters.map((ch, idx) => (
                  <span
                    key={`${ch.startSec}-${idx}`}
                    className="lp-scrubber-mark"
                    style={{ left: `${Math.min(100, (ch.startSec / totalDuration) * 100)}%` }}
                  />
                ))}
              </div>
              <input
                type="range"
                min={0}
                max={Math.floor(totalDuration)}
                step={1}
                value={Math.floor(displayPosition)}
                aria-label="播放进度"
                onChange={e => setScrubbing(Number(e.target.value))}
                onPointerUp={e => {
                  const val = Number((e.target as HTMLInputElement).value)
                  setScrubbing(null)
                  jumpToTime(val)
                }}
                onPointerCancel={() => setScrubbing(null)}
                onBlur={() => {
                  if (scrubbing !== null) {
                    const val = scrubbing
                    setScrubbing(null)
                    jumpToTime(val)
                  }
                }}
                onKeyUp={e => {
                  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
                    const val = Number((e.target as HTMLInputElement).value)
                    setScrubbing(null)
                    jumpToTime(val)
                  }
                }}
              />
            </div>
            <span className="lp-time">{timeLabel(totalDuration)}</span>
          </div>

          <div className="lp-controls">
            <button type="button" className="lp-rate" onClick={cycleRate} title="切换播放倍速">
              {player.rate}×
            </button>

            <div className="lp-transport">
              <button
                type="button"
                className="icon-button lp-ctrl"
                onClick={() => stepChapter(-1)}
                disabled={!episode.chapters.length}
                aria-label="上一章"
                title="上一章"
              >
                <ChevronLeft size={19} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-button lp-ctrl player-back"
                onClick={() => isThisEpisodePlaying ? player.back() : jumpToTime(0)}
                aria-label="后退 15 秒"
                title="后退 15 秒（←）"
              >
                <RotateCcw size={20} strokeWidth={1.6} aria-hidden="true" />
                <span aria-hidden="true">15</span>
              </button>
              <button
                type="button"
                className={`lp-play${isThisEpisodePlaying && player.loading ? ' is-loading' : ''}`}
                onClick={togglePlayback}
                aria-label={isThisEpisodePlaying && player.playing ? '暂停' : '播放'}
                title="播放 / 暂停（空格）"
              >
                {isThisEpisodePlaying && player.playing
                  ? <Pause size={21} aria-hidden="true" />
                  : <Play size={21} aria-hidden="true" />}
              </button>
              <button
                type="button"
                className="icon-button lp-ctrl player-back"
                onClick={() => isThisEpisodePlaying ? player.forward() : jumpToTime(30)}
                aria-label="前进 30 秒"
                title="前进 30 秒（→）"
              >
                <RotateCw size={20} strokeWidth={1.6} aria-hidden="true" />
                <span aria-hidden="true">30</span>
              </button>
              <button
                type="button"
                className="icon-button lp-ctrl"
                onClick={() => stepChapter(1)}
                disabled={!episode.chapters.length}
                aria-label="下一章"
                title="下一章"
              >
                <ChevronRight size={19} aria-hidden="true" />
              </button>
            </div>

            <div className="lp-dock-right">
              <button
                type="button"
                className="lp-share-now"
                onClick={() => void shareTimestamp(displayPosition, activeCueIndex >= 0 ? cues[activeCueIndex].text : undefined)}
                title={`复制当前时点（${timeLabel(displayPosition)}）的直达播放链接`}
              >
                <Link2 size={13} aria-hidden="true" /> 分享此刻
              </button>
              <span className="lp-dock-status" aria-live="polite">
                {isThisEpisodePlaying && player.error
                  ? player.error
                  : activeRibbonTopic
                    ? activeRibbonTopic.title
                    : ''}
              </span>
            </div>
          </div>
        </footer>
      </div>
    </dialog>
  )
}
