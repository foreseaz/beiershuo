/**
 * Client-side loader and sentence-level lyrics builder for `/api/transcripts/:episodeId`.
 * Transcripts are fetched in ~10-minute pages from the Worker (backed by Podnebu's private R2 via
 * Service Binding) and cached in memory for the current session so scrolling and scrubbing feel instant.
 */

export type TranscriptLine = [startMs: number, endMs: number, text: string, speaker: string]

export type TranscriptPage = {
  index: number
  total: number
  from: number
  until: number
  lines: TranscriptLine[]
}

export type LyricCue = {
  id: string
  pageIndex: number
  startSec: number
  endSec: number
  text: string
  speaker: string
  /** Whether this line begins a new spoken paragraph from the source transcript. */
  paragraphStart: boolean
}

export type TranscriptErrorCode = 'not_found' | 'rate_limited' | 'daily_limit' | 'unavailable'

export class TranscriptError extends Error {
  code: TranscriptErrorCode
  retryAfter?: number
  constructor(code: TranscriptErrorCode, message: string, retryAfter?: number) {
    super(message)
    this.code = code
    this.retryAfter = retryAfter
  }
}

const pageCache = new Map<string, Map<number, TranscriptPage>>()
const inflight = new Map<string, Promise<TranscriptPage>>()

export function getCachedPages(episodeId: string): Map<number, TranscriptPage> {
  return pageCache.get(episodeId) ?? new Map()
}

export function findCachedPageForTime(episodeId: string, seconds: number): TranscriptPage | null {
  const map = pageCache.get(episodeId)
  if (!map || !map.size) return null
  const ms = seconds * 1000
  const sorted = [...map.values()].sort((a, b) => a.index - b.index)
  for (const page of sorted) {
    if (ms >= page.from - 500 && ms <= page.until + 500) return page
  }
  // Timestamp in a gap between two loaded adjacent pages: land on the next page.
  for (let i = 0; i < sorted.length - 1; i += 1) {
    if (sorted[i + 1].index === sorted[i].index + 1 && ms > sorted[i].until && ms < sorted[i + 1].from) {
      return sorted[i + 1]
    }
  }
  return null
}

function storePage(episodeId: string, page: TranscriptPage) {
  let map = pageCache.get(episodeId)
  if (!map) {
    map = new Map()
    pageCache.set(episodeId, map)
  }
  map.set(page.index, page)
}

export async function fetchTranscriptPage(
  episodeId: string,
  query: { page: number } | { at: number },
  signal?: AbortSignal,
): Promise<TranscriptPage> {
  if ('page' in query) {
    const cached = pageCache.get(episodeId)?.get(query.page)
    if (cached) return cached
  } else {
    const cached = findCachedPageForTime(episodeId, query.at)
    if (cached) return cached
  }

  const key = 'page' in query ? `${episodeId}:p:${query.page}` : `${episodeId}:at:${Math.floor(query.at)}`
  const existing = inflight.get(key)
  if (existing) return existing

  const param = 'page' in query ? `page=${query.page}` : `at=${Math.max(0, Math.floor(query.at))}`
  const promise = (async () => {
    const response = await fetch(`/api/transcripts/${encodeURIComponent(episodeId)}?${param}`, {
      signal,
      credentials: 'same-origin',
    })
    if (!response.ok) {
      let body: { error?: string; retryAfter?: number } = {}
      try { body = await response.json() as typeof body } catch { /* plain error */ }
      if (response.status === 404) throw new TranscriptError('not_found', '这一期暂时还没有逐字稿')
      if (response.status === 429) {
        const retry = body.retryAfter || Number(response.headers.get('Retry-After')) || 60
        const msg = body.error === 'daily_limit'
          ? '今天的逐字稿阅读次数已达上限，明天再来继续听'
          : `翻阅太快了，约 ${Math.min(retry, 60)} 秒后再试`
        throw new TranscriptError(body.error === 'daily_limit' ? 'daily_limit' : 'rate_limited', msg, retry)
      }
      throw new TranscriptError('unavailable', '逐字稿暂时无法载入，请稍后再试')
    }
    const page = await response.json() as TranscriptPage
    storePage(episodeId, page)
    return page
  })()

  inflight.set(key, promise)
  try {
    return await promise
  } finally {
    inflight.delete(key)
  }
}

const GENERIC_SPEAKER = /^说话人 \d+$/

/**
 * Split a transcript paragraph (~10–25s, 80–200 chars) into lyric-length sentences with proportional
 * timestamps so the active line advances smoothly as the host speaks, like synced lyrics.
 */
function splitSentences(text: string): string[] {
  const clean = text.trim()
  if (clean.length <= 44) return [clean]
  const raw = clean.match(/[^。！？!?]+[。！？!?]*["”」』）)]*/g) ?? [clean]
  const parts: string[] = []
  for (const piece of raw) {
    const trimmed = piece.trim()
    if (!trimmed) continue
    // Merge very short fragments into the previous sentence unless it is already long.
    if (parts.length > 0 && trimmed.length < 14 && parts[parts.length - 1].length + trimmed.length <= 54) {
      parts[parts.length - 1] += trimmed
    } else if (trimmed.length > 68 && /[，,；;]/.test(trimmed)) {
      // Gently break very long run-on ASR sentences near the middle comma so each lyric line breathes.
      const mid = Math.floor(trimmed.length / 2)
      let splitAt = -1
      let bestDist = Infinity
      for (let i = 16; i < trimmed.length - 14; i += 1) {
        if ('，,；;'.includes(trimmed[i])) {
          const dist = Math.abs(i - mid)
          if (dist < bestDist) {
            bestDist = dist
            splitAt = i + 1
          }
        }
      }
      if (splitAt > 0) {
        parts.push(trimmed.slice(0, splitAt).trim(), trimmed.slice(splitAt).trim())
      } else {
        parts.push(trimmed)
      }
    } else {
      parts.push(trimmed)
    }
  }
  return parts.length ? parts : [clean]
}

/**
 * Build ordered lyric cues from one or more loaded transcript pages.
 * Hides generic "说话人 N" tags on solo episodes so monologues read cleanly like verse.
 */
export function buildLyricCues(pages: TranscriptPage[], episodeTitle: string): { cues: LyricCue[]; showSpeakers: boolean } {
  const sorted = [...pages].sort((a, b) => a.index - b.index)
  const isDialogueTitle = /对话|对谈|访谈|嘉宾|连麦/.test(episodeTitle)
  const speakerCounts = new Map<string, number>()
  let hasNamedSpeaker = false
  for (const page of sorted) {
    for (const [, , , speaker] of page.lines) {
      if (!speaker) continue
      speakerCounts.set(speaker, (speakerCounts.get(speaker) ?? 0) + 1)
      if (!GENERIC_SPEAKER.test(speaker)) hasNamedSpeaker = true
    }
  }
  // Show speaker labels when speakers have real names, or when a dialogue episode has multiple speakers.
  const showSpeakers = hasNamedSpeaker || (isDialogueTitle && speakerCounts.size > 1)

  const cues: LyricCue[] = []
  for (const page of sorted) {
    page.lines.forEach(([startMs, endMs, text, speaker], lineIndex) => {
      const sentences = splitSentences(text)
      const totalWeight = sentences.reduce((sum, item) => sum + Math.max(1, item.length), 0)
      const span = Math.max(400, endMs - startMs)
      let offset = 0
      sentences.forEach((sentence, sIndex) => {
        const weight = Math.max(1, sentence.length)
        const sStart = startMs + (span * offset) / totalWeight
        offset += weight
        const sEnd = sIndex === sentences.length - 1 ? endMs : startMs + (span * offset) / totalWeight
        cues.push({
          id: `${page.index}-${lineIndex}-${sIndex}`,
          pageIndex: page.index,
          startSec: sStart / 1000,
          endSec: Math.max(sStart + 300, sEnd) / 1000,
          text: sentence,
          speaker: showSpeakers ? speaker : '',
          paragraphStart: sIndex === 0,
        })
      })
    })
  }
  return { cues, showSpeakers }
}
