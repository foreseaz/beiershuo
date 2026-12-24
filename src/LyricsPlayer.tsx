import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  ArrowUpRight, Captions, ChevronDown, ChevronLeft, ChevronRight, Compass, ListMusic, Pause, Play,
  RotateCcw, RotateCw, Search, Share2, X,
} from 'lucide-react'
import { dayLabel, episodeLabel, shortTitle, timeLabel, type Entity, type Episode, type Topic } from './domain'
import { useDialog, useDialogExit } from './dialog'
import { XiaoyuzhouIcon } from './platforms'
import type { usePlayer } from './player'
import {
  buildLyricCues, fetchTranscriptPage, findCachedPageForTime, getCachedPages, TranscriptError,
  type LyricCue, type TranscriptPage,
} from './transcripts'

type Props = {
  episode: Episode
  episodes: Episode[]
  stars: string[]
  topics: Topic[]
  entities: Map<string, Entity>
  player: ReturnType<typeof usePlayer>
  reducedMotion: boolean
  onSelectEpisode: (episode: Episode) => void
  onPlayAt: (episode: Episode, startSec: number, title?: string) => void
  onStar: (id: string) => void
  onShare: (episode: Episode, trigger: HTMLButtonElement) => void
  onClose: () => void
}

const RATES = [1, 1.25, 1.5, 2, 0.8] as const

type MobileTab = 'lyrics' | 'chapters' | 'episodes'

export function LyricsPlayer({
  episode, episodes, stars, topics, entities, player, reducedMotion,
  onSelectEpisode, onPlayAt, onStar, onShare, onClose,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const lineRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const ignoreScrollUntil = useRef(0)
  const { leaving, close } = useDialogExit(onClose)
  useDialog(dialog)

  const [pagesMap, setPagesMap] = useState<Map<number, TranscriptPage>>(() => new Map(getCachedPages(episode.id)))
  const [totalPages, setTotalPages] = useState<number>(() => {
    const cached = [...getCachedPages(episode.id).values()][0]
    return cached?.total ?? 0
  })
  const [loadingPage, setLoadingPage] = useState(false)
  const [error, setError] = useState('')
  const [following, setFollowing] = useState(true)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [episodeFilter, setEpisodeFilter] = useState('')
  const [lyricQuery, setLyricQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [mobileTab, setMobileTab] = useState<MobileTab>('lyrics')
  const [scrubbing, setScrubbing] = useState<number | null>(null)
  const [showSidebar, setShowSidebar] = useState(true)

  const isThisEpisodePlaying = player.cue?.episode.id === episode.id
  const livePosition = isThisEpisodePlaying ? player.position : 0
  const displayPosition = scrubbing ?? livePosition
  const totalDuration = (isThisEpisodePlaying && player.duration > 0 ? player.duration : episode.durationSec) || 1

  const tint = useMemo(() => {
    const first = entities.get(stars[0] ?? '')
    return topics.find(item => item.id === first?.topic)?.color ?? '#9fb0ff'
  }, [entities, stars, topics])

  const loadedPages = useMemo(
    () => [...pagesMap.values()].sort((a, b) => a.index - b.index),
    [pagesMap],
  )

  const { cues } = useMemo(() => buildLyricCues(loadedPages, episode.title), [loadedPages, episode.title])

  // Load a transcript page into component state.
  const loadPage = useCallback(async (query: { page: number } | { at: number }, silent = false, signal?: AbortSignal) => {
    if (!silent) {
      setLoadingPage(true)
      setError('')
    }
    try {
      const page = await fetchTranscriptPage(episode.id, query, signal)
      setTotalPages(page.total)
      setPagesMap(prev => {
        if (prev.has(page.index)) return prev
        const next = new Map(prev)
        next.set(page.index, page)
        return next
      })
      return page
    } catch (err) {
      if ((err as Error).name === 'AbortError') return null
      if (!silent) {
        setError(err instanceof TranscriptError ? err.message : '逐字稿暂时无法载入')
      }
      return null
    } finally {
      if (!silent) setLoadingPage(false)
    }
  }, [episode.id])

  // Reset state and load the page matching the current timestamp when switching episodes.
  useEffect(() => {
    const controller = new AbortController()
    const cached = new Map(getCachedPages(episode.id))
    setPagesMap(cached)
    const firstCached = [...cached.values()][0]
    setTotalPages(firstCached?.total ?? 0)
    setError('')
    setFollowing(true)
    setLyricQuery('')
    setSearchOpen(false)
    const startAt = player.cue?.episode.id === episode.id ? player.position : 0
    void loadPage({ at: startAt }, false, controller.signal)
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode.id])

  // Ensure the page covering live playback position is loaded, and silently prefetch the next page
  // ~25s before the current page ends so 10-minute transitions feel seamless.
  useEffect(() => {
    if (!isThisEpisodePlaying) return
    const covered = findCachedPageForTime(episode.id, livePosition)
    if (!covered) {
      if (!loadingPage && !error) void loadPage({ at: livePosition }, false)
      return
    }
    if (!pagesMap.has(covered.index)) {
      setPagesMap(prev => {
        const next = new Map(prev)
        next.set(covered.index, covered)
        return next
      })
      setTotalPages(covered.total)
    }
    const ms = livePosition * 1000
    if (player.playing && covered.index + 1 < covered.total && ms >= covered.until - 25_000 && !pagesMap.has(covered.index + 1)) {
      void loadPage({ page: covered.index + 1 }, true)
    }
  }, [episode.id, isThisEpisodePlaying, livePosition, player.playing, pagesMap, loadingPage, error, loadPage])

  // Active lyric cue index.
  const activeCueIndex = useMemo(() => {
    if (!cues.length || !isThisEpisodePlaying) return -1
    let found = -1
    for (let i = 0; i < cues.length; i += 1) {
      if (cues[i].startSec <= displayPosition + 0.18) found = i
      else break
    }
    if (found >= 0 && displayPosition > cues[found].endSec + 4 && found === cues.length - 1) {
      return -1
    }
    return found
  }, [cues, displayPosition, isThisEpisodePlaying])

  const activeCueId = activeCueIndex >= 0 ? cues[activeCueIndex].id : ''

  // Active chapter index for the sidebar and transport bar.
  const activeChapterIndex = useMemo(() => {
    let found = -1
    for (let i = 0; i < episode.chapters.length; i += 1) {
      if (episode.chapters[i].startSec <= displayPosition + 0.5) found = i
      else break
    }
    return found
  }, [episode.chapters, displayPosition])

  // Map each chapter to the first lyric cue at or after its startSec so chapter headings weave naturally into lyrics.
  const chapterBeforeCue = useMemo(() => {
    const map = new Map<string, { startSec: number; title: string }[]>()
    if (!cues.length || !episode.chapters.length) return map
    const minSec = cues[0].startSec - 10
    const maxSec = cues[cues.length - 1].endSec + 5
    for (const chapter of episode.chapters) {
      if (chapter.startSec < minSec || chapter.startSec > maxSec) continue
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
    const targetTop = el.offsetTop - container.clientHeight * 0.38 + el.clientHeight * 0.5
    ignoreScrollUntil.current = Date.now() + (instant ? 120 : 650)
    container.scrollTo({
      top: Math.max(0, targetTop),
      behavior: instant || reducedMotion ? 'auto' : 'smooth',
    })
  }, [reducedMotion])

  // Follow active lyric line automatically when `following` is on.
  useEffect(() => {
    if (!following || !activeCueId || mobileTab !== 'lyrics' || lyricQuery.trim()) return
    scrollToCue(activeCueId)
  }, [activeCueId, following, mobileTab, lyricQuery, scrollToCue])

  const onLyricsScroll = () => {
    if (Date.now() < ignoreScrollUntil.current) return
    if (following && isThisEpisodePlaying) setFollowing(false)
  }

  const jumpToTime = useCallback((seconds: number, title?: string) => {
    const target = Math.max(0, Math.min(seconds, totalDuration))
    setFollowing(true)
    if (isThisEpisodePlaying) {
      player.seek(target, true)
    } else {
      onPlayAt(episode, target, title ?? shortTitle(episode))
    }
    if (!findCachedPageForTime(episode.id, target)) {
      void loadPage({ at: target }, false)
    }
  }, [episode, isThisEpisodePlaying, loadPage, onPlayAt, player, totalDuration])

  const togglePlayback = useCallback(() => {
    if (isThisEpisodePlaying) {
      player.toggle()
    } else {
      onPlayAt(episode, 0, shortTitle(episode))
    }
  }, [episode, isThisEpisodePlaying, onPlayAt, player])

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

  // Keyboard shortcuts inside the immersive player.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA'
      if (event.key === 'Escape') {
        event.preventDefault()
        if (pickerOpen) setPickerOpen(false)
        else if (searchOpen) { setSearchOpen(false); setLyricQuery('') }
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
  }, [close, isThisEpisodePlaying, pickerOpen, player, searchOpen, togglePlayback])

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

  const minLoadedIndex = loadedPages[0]?.index ?? 0
  const maxLoadedIndex = loadedPages.at(-1)?.index ?? -1
  const canLoadPrev = loadedPages.length > 0 && minLoadedIndex > 0
  const canLoadNext = loadedPages.length > 0 && maxLoadedIndex >= 0 && maxLoadedIndex < totalPages - 1
  const currentChapter = activeChapterIndex >= 0 ? episode.chapters[activeChapterIndex] : null

  const colorOf = (topicId: string | undefined) => topics.find(item => item.id === topicId)?.color ?? '#9fb0ff'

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
      style={{ '--lp-tint': tint } as CSSProperties}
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
                  placeholder="在已载入文稿中找一句话…"
                  autoFocus
                />
                <button type="button" className="icon-button lp-search-clear" aria-label="关闭搜索"
                  onClick={() => { setLyricQuery(''); setSearchOpen(false) }}>
                  <X size={14} aria-hidden="true" />
                </button>
              </label>
            ) : (
              <button type="button" className="lp-tool-btn" onClick={() => setSearchOpen(true)} title="在文稿中搜索">
                <Search size={15} aria-hidden="true" /><span>搜句子</span>
              </button>
            )}
            <button
              type="button"
              className={`lp-tool-btn lp-sidebar-toggle${showSidebar ? ' is-active' : ''}`}
              onClick={() => setShowSidebar(v => !v)}
              title={showSidebar ? '隐藏章节栏' : '显示章节栏'}
            >
              <ListMusic size={15} aria-hidden="true" /><span>章节</span>
            </button>
            <button
              type="button"
              className="lp-tool-btn"
              onClick={event => onShare(episode, event.currentTarget)}
              title="分享这一集"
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
            <ListMusic size={14} aria-hidden="true" /> 章节 ({episode.chapters.length})
          </button>
          <button type="button" role="tab" aria-selected={mobileTab === 'episodes'}
            className={mobileTab === 'episodes' ? 'is-active' : ''} onClick={() => setMobileTab('episodes')}>
            选集 ({episodes.length})
          </button>
        </div>

        {/* Desktop episode picker popover */}
        {pickerOpen && (
          <div className="lp-picker" role="dialog" aria-label="选择单集">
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
            <div className="lp-picker-list">
              {filteredEpisodes.map(ep => {
                const selected = ep.id === episode.id
                const playingNow = player.cue?.episode.id === ep.id && player.playing
                return (
                  <button
                    key={ep.id}
                    type="button"
                    className={`lp-picker-item${selected ? ' is-selected' : ''}`}
                    onClick={() => {
                      setPickerOpen(false)
                      setEpisodeFilter('')
                      onSelectEpisode(ep)
                      onPlayAt(ep, 0, shortTitle(ep))
                    }}
                  >
                    <span className="lp-picker-num">
                      {playingNow ? <span className="lp-eq" aria-hidden="true"><i /><i /><i /></span> : episodeLabel(ep)}
                    </span>
                    <span className="lp-picker-meta">
                      <strong>{shortTitle(ep)}</strong>
                      <small>{dayLabel(ep.publishedAt)} · {Math.round(ep.durationSec / 60)} 分钟{ep.officialTopic ? ` · ${ep.officialTopic}` : ''}</small>
                    </span>
                  </button>
                )
              })}
              {!filteredEpisodes.length && <p className="lp-empty">没有找到匹配的节目</p>}
            </div>
          </div>
        )}

        <div className={`lp-body${showSidebar ? '' : ' is-wide'}`}>
          {/* Left column: episode context, sub-topic stars, chapters */}
          <aside className={`lp-aside${mobileTab === 'chapters' ? ' is-mobile-shown' : ''}`}>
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

          {/* Main stage: synced lyrics-style transcript */}
          <section
            className={`lp-stage${mobileTab === 'lyrics' ? ' is-mobile-shown' : ''}`}
            aria-label="同步逐字稿"
          >
            {currentChapter && (
              <div className="lp-now-chapter">
                <span className="lp-now-dot" aria-hidden="true" />
                <span>{timeLabel(currentChapter.startSec)} · {currentChapter.title}</span>
              </div>
            )}

            <div className="lp-lyrics-scroll" ref={scroller} onScroll={onLyricsScroll}>
              <div className="lp-lyrics-inner">
                {canLoadPrev && (
                  <button
                    type="button"
                    className="lp-page-btn"
                    disabled={loadingPage}
                    onClick={() => void loadPage({ page: minLoadedIndex - 1 }, false)}
                  >
                    {loadingPage ? '正在载入…' : `载入更早的一段（第 ${minLoadedIndex} / ${totalPages} 段）`}
                  </button>
                )}

                {loadingPage && !cues.length && (
                  <div className="lp-state" role="status">
                    <span className="lp-spinner" aria-hidden="true" />
                    <p>正在打开这一期的逐字稿…</p>
                  </div>
                )}

                {error && !cues.length && (
                  <div className="lp-state" role="status">
                    <p>{error}</p>
                    <button type="button" className="lp-retry" onClick={() => void loadPage({ at: displayPosition }, false)}>
                      重试
                    </button>
                  </div>
                )}

                {visibleCues.map((cue, index) => {
                  const prevCue: LyricCue | undefined = visibleCues[index - 1]
                  const gapPage = prevCue && cue.pageIndex > prevCue.pageIndex + 1 ? prevCue.pageIndex + 1 : null
                  const chaptersHere = normalizedQuery ? undefined : chapterBeforeCue.get(cue.id)
                  const isActive = cue.id === activeCueId
                  const isPast = activeCueIndex >= 0 && isThisEpisodePlaying && cue.endSec < displayPosition
                  const showSpeakerBadge = Boolean(cue.speaker && cue.speaker !== prevCue?.speaker)

                  return (
                    <div key={cue.id} className={`lp-cue-wrap${cue.paragraphStart && index > 0 ? ' is-para' : ''}`}>
                      {gapPage !== null && (
                        <button
                          type="button"
                          className="lp-page-btn"
                          disabled={loadingPage}
                          onClick={() => void loadPage({ page: gapPage }, false)}
                        >
                          载入中间未展开的段落（第 {gapPage + 1} / {totalPages} 段）
                        </button>
                      )}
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
                      <button
                        ref={el => {
                          if (el) lineRefs.current.set(cue.id, el)
                          else lineRefs.current.delete(cue.id)
                        }}
                        type="button"
                        className={`lp-line${isActive ? ' is-active' : isPast ? ' is-past' : ''}`}
                        aria-current={isActive ? 'true' : undefined}
                        onClick={() => jumpToTime(cue.startSec)}
                      >
                        <span className="lp-line-time">{timeLabel(cue.startSec)}</span>
                        <span className="lp-line-text">{renderHighlighted(cue.text)}</span>
                      </button>
                    </div>
                  )
                })}

                {normalizedQuery && !visibleCues.length && cues.length > 0 && (
                  <div className="lp-state">
                    <p>已载入的段落里没有找到「{lyricQuery}」</p>
                    {canLoadNext && (
                      <button type="button" className="lp-retry" onClick={() => void loadPage({ page: maxLoadedIndex + 1 }, false)}>
                        载入下一段继续找
                      </button>
                    )}
                  </div>
                )}

                {canLoadNext && (
                  <button
                    type="button"
                    className="lp-page-btn"
                    disabled={loadingPage}
                    onClick={() => void loadPage({ page: maxLoadedIndex + 1 }, false)}
                  >
                    {loadingPage ? '正在载入…' : `继续阅读下一段（已载入 ${loadedPages.length} / ${totalPages} 段）`}
                  </button>
                )}

                {error && cues.length > 0 && <p className="lp-inline-error" role="status">{error}</p>}

                {cues.length > 0 && (
                  <p className="lp-footnote">
                    逐字稿由语音识别自动生成，点击任意一句可从那一刻起播。
                  </p>
                )}
              </div>
            </div>

            {!following && activeCueId && mobileTab === 'lyrics' && !normalizedQuery && (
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
          </section>
        </div>

        {/* Bottom full transport dock */}
        <footer className="lp-dock">
          <div className="lp-scrubber-row">
            <span className="lp-time">{timeLabel(displayPosition)}</span>
            <div className="lp-scrubber">
              <div className="lp-scrubber-track" aria-hidden="true">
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

            <span className="lp-dock-status" aria-live="polite">
              {isThisEpisodePlaying && player.error
                ? player.error
                : totalPages > 0
                  ? `文稿 ${loadedPages.length}/${totalPages} 段`
                  : ''}
            </span>
          </div>
        </footer>
      </div>
    </dialog>
  )
}
