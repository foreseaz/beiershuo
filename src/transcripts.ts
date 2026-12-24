/**
 * Pure-frontend lazy-loaded transcript & insight bundle (`/data/v1/captions.bin`).
 *
 * Loaded on demand only when the listener opens Search or the Lyrics Player — never on initial page load.
 * Contains all episodes' real 0.1s-aligned lyric lines, minute-by-minute topic ribbons, in-body entity
 * mentions, and cross-episode echoes in a single ~1 MB masked-gzip binary (~25ms decode in browser).
 */

import type { Episode } from './domain'

type RawLine = [startDs: number, durDs: number, text: string, speakerIdx?: number]

type RawEcho = {
  ep: string
  fromSec: number
  toSec: number
  terms: string[]
  quote: string
}

type RawBundle = {
  v: 1
  t: string[]
  e: Record<string, RawLine[]>
  s: Record<string, Record<string, string>>
  r: Record<string, number[]>
  m: Record<string, [entityId: string, startSec: number, count: number][]>
  x: Record<string, RawEcho[]>
}

export type LyricCue = {
  id: string
  index: number
  startSec: number
  endSec: number
  text: string
  speaker: string
  /** True when this line starts after a noticeable pause or speaker switch (visual breathing room). */
  paragraphStart: boolean
}

export type BodyMention = {
  entityId: string
  startSec: number
  count: number
}

export type EpisodeEcho = {
  targetEpisodeId: string
  fromSec: number
  toSec: number
  terms: string[]
  quote: string
}

export type TranscriptHit = {
  key: string
  episodeId: string
  startSec: number
  endSec: number
  text: string
  contextBefore: string
  contextAfter: string
}

export type TranscriptBundle = {
  topics: string[]
  episodes: Record<string, RawLine[]>
  speakers: Record<string, Record<string, string>>
  ribbons: Record<string, number[]>
  bodyMentions: Record<string, [string, number, number][]>
  echoes: Record<string, RawEcho[]>
}

const BUNDLE_URL = '/data/v1/captions.bin'
const MAGIC = [0x42, 0x53, 0x30, 0x31] // "BS01"
const KEY_SUFFIX = new TextEncoder().encode('beiershuo!v1')
const DIALOGUE_TITLE = /对话|对谈|访谈|嘉宾|连麦/

let loadedBundle: TranscriptBundle | null = null
let loadingPromise: Promise<TranscriptBundle> | null = null
const lyricCache = new Map<string, { cues: LyricCue[]; showSpeakers: boolean }>()

export function getLoadedBundle(): TranscriptBundle | null {
  return loadedBundle
}

async function decodeBundle(buffer: ArrayBuffer): Promise<TranscriptBundle> {
  const bytes = new Uint8Array(buffer)
  if (bytes.length < 12 || MAGIC.some((b, i) => bytes[i] !== b)) {
    throw new Error('逐字稿数据包格式有误')
  }
  const key = new Uint8Array(4 + KEY_SUFFIX.length)
  key.set(bytes.subarray(4, 8), 0)
  key.set(KEY_SUFFIX, 4)
  const payload = new Uint8Array(bytes.length - 8)
  const klen = key.length
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = bytes[i + 8] ^ key[i % klen]
  }
  const stream = new Blob([payload]).stream().pipeThrough(new DecompressionStream('gzip'))
  const raw = await new Response(stream).json() as RawBundle
  if (raw.v !== 1 || !raw.e) throw new Error('逐字稿数据包版本不兼容')
  return {
    topics: raw.t ?? [],
    episodes: raw.e,
    speakers: raw.s ?? {},
    ribbons: raw.r ?? {},
    bodyMentions: raw.m ?? {},
    echoes: raw.x ?? {},
  }
}

export function loadTranscriptBundle(): Promise<TranscriptBundle> {
  if (loadedBundle) return Promise.resolve(loadedBundle)
  if (loadingPromise) return loadingPromise
  loadingPromise = (async () => {
    const response = await fetch(BUNDLE_URL, { credentials: 'same-origin' })
    if (!response.ok) throw new Error('逐字稿暂时无法载入')
    const bundle = await decodeBundle(await response.arrayBuffer())
    loadedBundle = bundle
    return bundle
  })().catch(error => {
    loadingPromise = null
    throw error
  })
  return loadingPromise
}

/** Build and cache real-timestamp LyricCues for one episode. */
export function getEpisodeLyrics(bundle: TranscriptBundle, episodeId: string, episodeTitle: string): {
  cues: LyricCue[]
  showSpeakers: boolean
} {
  const cached = lyricCache.get(episodeId)
  if (cached) return cached
  const rows = bundle.episodes[episodeId] ?? []
  const names = bundle.speakers[episodeId] ?? {}
  const hasNamed = Object.keys(names).length > 0
  const isDialogue = DIALOGUE_TITLE.test(episodeTitle)
  const distinctSpk = new Set<number>()
  for (const row of rows) {
    if (row.length >= 4 && typeof row[3] === 'number') distinctSpk.add(row[3])
  }
  const showSpeakers = hasNamed || (isDialogue && distinctSpk.size > 1)

  const cues: LyricCue[] = rows.map((row, idx) => {
    const startSec = row[0] / 10
    const endSec = (row[0] + row[1]) / 10
    const spkIdx = row.length >= 4 && typeof row[3] === 'number' ? row[3] : null
    const speaker = showSpeakers && spkIdx !== null ? (names[String(spkIdx)] || `说话人 ${spkIdx + 1}`) : ''
    const prev = idx > 0 ? rows[idx - 1] : null
    const prevEndSec = prev ? (prev[0] + prev[1]) / 10 : 0
    const prevSpk = prev && prev.length >= 4 && typeof prev[3] === 'number' ? prev[3] : null
    const gap = startSec - prevEndSec
    const paragraphStart = idx === 0 || gap >= 2.2 || (showSpeakers && spkIdx !== prevSpk)
    return {
      id: `${episodeId}-${idx}`,
      index: idx,
      startSec,
      endSec,
      text: row[2],
      speaker,
      paragraphStart,
    }
  })

  const result = { cues, showSpeakers }
  lyricCache.set(episodeId, result)
  return result
}

export function getEpisodeRibbon(bundle: TranscriptBundle, episodeId: string): (string | null)[] {
  const bins = bundle.ribbons[episodeId] ?? []
  return bins.map(idx => (idx >= 0 && idx < bundle.topics.length ? bundle.topics[idx] : null))
}

export function getEpisodeBodyMentions(bundle: TranscriptBundle, episodeId: string): BodyMention[] {
  return (bundle.bodyMentions[episodeId] ?? []).map(([entityId, startSec, count]) => ({ entityId, startSec, count }))
}

export function getEpisodeEchoes(bundle: TranscriptBundle, episodeId: string): EpisodeEcho[] {
  return (bundle.echoes[episodeId] ?? []).map(item => ({
    targetEpisodeId: item.ep,
    fromSec: item.fromSec,
    toSec: item.toSec,
    terms: item.terms,
    quote: item.quote,
  }))
}

/**
 * Instant client-side full-text search across all 58 episodes (~10-20ms).
 * Keeps up to 2 hits per episode (newest episodes first) so results stay diverse and scannable.
 */
export function searchAllTranscripts(
  bundle: TranscriptBundle,
  rawQuery: string,
  episodes: Map<string, Episode>,
  limit = 24,
): { hits: TranscriptHit[]; total: number } {
  const needle = rawQuery.trim().toLowerCase()
  if (needle.length < 2) return { hits: [], total: 0 }

  // Order episodes newest first.
  const orderedIds = [...episodes.values()]
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
    .map(ep => ep.id)

  const hits: TranscriptHit[] = []
  let total = 0

  for (const epId of orderedIds) {
    const rows = bundle.episodes[epId]
    if (!rows) continue
    let perEpisode = 0
    for (let i = 0; i < rows.length; i += 1) {
      const text = rows[i][2]
      if (!text.toLowerCase().includes(needle)) continue
      total += 1
      if (perEpisode < 2 && hits.length < limit) {
        perEpisode += 1
        hits.push({
          key: `q-${epId}-${i}`,
          episodeId: epId,
          startSec: rows[i][0] / 10,
          endSec: (rows[i][0] + rows[i][1]) / 10,
          text,
          contextBefore: i > 0 ? rows[i - 1][2] : '',
          contextAfter: i + 1 < rows.length ? rows[i + 1][2] : '',
        })
      }
    }
  }
  return { hits, total }
}
