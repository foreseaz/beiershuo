/**
 * Pure-frontend personal listening memory stored in localStorage (`beiershuo.memory.v1`).
 * Never leaves the browser: remembers per-episode progress, recently listened history,
 * personal saved quote bookmarks, playback speed, and video studio theme preferences.
 */

import { useSyncExternalStore } from 'react'
import type { VideoAspect, VideoFont, VideoStyle } from './quoteVideo'

export type EpisodeProgress = {
  position: number
  duration: number
  updatedAt: number
  completed: boolean
}

export type QuoteBookmark = {
  id: string
  episodeId: string
  startSec: number
  endSec: number
  text: string
  savedAt: number
}

export type UserPrefs = {
  rate: number
  videoStyle: VideoStyle
  videoAspect: VideoAspect
  videoFont: VideoFont
}

export type ListeningMemory = {
  v: 1
  progress: Record<string, EpisodeProgress>
  bookmarks: QuoteBookmark[]
  prefs: UserPrefs
}

const STORAGE_KEY = 'beiershuo.memory.v1'
const DEFAULT_PREFS: UserPrefs = {
  rate: 1,
  videoStyle: 'burgundy',
  videoAspect: '9:16',
  videoFont: 'mixed',
}

function loadMemory(): ListeningMemory {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return { v: 1, progress: {}, bookmarks: [], prefs: { ...DEFAULT_PREFS } }
    const parsed = JSON.parse(raw) as Partial<ListeningMemory>
    return {
      v: 1,
      progress: parsed.progress && typeof parsed.progress === 'object' ? parsed.progress : {},
      bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
      prefs: { ...DEFAULT_PREFS, ...(parsed.prefs ?? {}) },
    }
  } catch {
    return { v: 1, progress: {}, bookmarks: [], prefs: { ...DEFAULT_PREFS } }
  }
}

let state: ListeningMemory = typeof window !== 'undefined' ? loadMemory() : { v: 1, progress: {}, bookmarks: [], prefs: { ...DEFAULT_PREFS } }
const listeners = new Set<() => void>()

function persist(next: ListeningMemory) {
  state = next
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch { /* private mode or storage full */ }
  for (const listener of listeners) listener()
}

export function getMemory(): ListeningMemory {
  return state
}

export function useListeningMemory(): ListeningMemory {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => state,
    () => state,
  )
}

let lastWriteAt = 0
let lastWriteEp = ''

/** Save listening position (throttled during playback, immediate when `force` is true). */
export function recordEpisodeProgress(episodeId: string, position: number, duration: number, force = false) {
  if (!episodeId || !Number.isFinite(position) || !Number.isFinite(duration) || duration <= 0) return
  const now = Date.now()
  if (!force && episodeId === lastWriteEp && now - lastWriteAt < 2500) return
  if (position < 3 && !state.progress[episodeId]) return
  lastWriteAt = now
  lastWriteEp = episodeId
  const clamped = Math.max(0, Math.min(position, duration))
  const completed = clamped >= duration - 40 || clamped / duration >= 0.96
  persist({
    ...state,
    progress: {
      ...state.progress,
      [episodeId]: {
        position: Math.round(clamped),
        duration: Math.round(duration),
        updatedAt: now,
        completed,
      },
    },
  })
}

export function getResumeTime(memory: ListeningMemory, episodeId: string): number {
  const entry = memory.progress[episodeId]
  if (!entry || entry.completed || entry.position < 8) return 0
  return entry.position
}

export function getRecentEpisodeIds(memory: ListeningMemory, limit = 8): string[] {
  return Object.entries(memory.progress)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, limit)
    .map(([id]) => id)
}

export function addQuoteBookmark(input: Omit<QuoteBookmark, 'id' | 'savedAt'>): QuoteBookmark {
  const id = `${input.episodeId}@${Math.round(input.startSec)}`
  const existing = state.bookmarks.find(item => item.id === id)
  const entry: QuoteBookmark = { ...input, id, savedAt: Date.now() }
  const next = existing
    ? [entry, ...state.bookmarks.filter(item => item.id !== id)]
    : [entry, ...state.bookmarks].slice(0, 100)
  persist({ ...state, bookmarks: next })
  return entry
}

export function removeQuoteBookmark(id: string) {
  persist({ ...state, bookmarks: state.bookmarks.filter(item => item.id !== id) })
}

export function updateUserPrefs(patch: Partial<UserPrefs>) {
  persist({ ...state, prefs: { ...state.prefs, ...patch } })
}
