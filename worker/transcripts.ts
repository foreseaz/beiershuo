/**
 * Paginated transcript endpoint for 《次要人生》, backed by the private `podnebu-transcripts`
 * Service Binding (`TranscriptReader` entrypoint). Full transcripts never enter git or static assets;
 * responses carry no-store + noindex headers, same-origin checks, IP rate limiting, and per-IP
 * rolling quotas enforced by `podnebu-transcripts`'s Durable Object.
 */

export type TranscriptLine = [startMs: number, endMs: number, text: string, speaker: string]

export type TranscriptPage = {
  index: number
  total: number
  from: number
  until: number
  lines: TranscriptLine[]
}

export interface TranscriptReaderBinding {
  available(episode: { id: string; slug: string; xyz: string }): Promise<boolean>
  read(params: {
    episode: { id: string; slug: string; xyz: string }
    userId: string
    page: number
    at: number | null
  }): Promise<{ page: TranscriptPage } | { limited: 'burst' | 'daily'; retryAfter: number } | null>
}

export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export interface TranscriptEnv {
  TRANSCRIPT_READER?: TranscriptReaderBinding
  TRANSCRIPT_IP_LIMITER?: RateLimiterBinding
  /** Optional local-dev fallback (in gitignored .dev.vars) when remote Service Binding is unavailable in Miniflare. */
  DEV_TRANSCRIPTS_URL?: string
  DEV_TRANSCRIPTS_TOKEN?: string
}

const SHOW_SLUG = 'flip-your-mind'
const PATH = /^\/api\/transcripts\/([0-9a-f]{24})(\/status)?\/?$/
const HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store',
  'CDN-Cache-Control': 'no-store',
  'Cloudflare-CDN-Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'X-Content-Type-Options': 'nosniff',
}

function respond(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { ...HEADERS, ...extra } })
}

async function visitorKey(request: Request): Promise<string> {
  const ip = request.headers.get('CF-Connecting-IP') || 'local'
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`beiershuo-tr:${ip}`))
  const hex = [...new Uint8Array(digest)].slice(0, 16).map(byte => byte.toString(16).padStart(2, '0')).join('')
  return `beiershuo:${hex}`
}

// Local dev fallback: mirrors podnebu's reader.mjs pagination when running under Vite/Miniflare.
const PAGE_DURATION = 10 * 60_000
const PAGE_CHARACTERS = 6_500
const PAGE_PARAGRAPHS = 80
const PARAGRAPH_CHARACTERS = 200
type RawSeg = [number, number, string, number | null]
const devIndexCache: { fetchedAt: number; byXyz: Map<string, string> } = { fetchedAt: 0, byXyz: new Map() }
const devDocCache = new Map<string, { fetchedAt: number; segments: RawSeg[]; names: Map<number, string> }>()

function buildDevPage(segments: RawSeg[], names: Map<number, string>, { page = 0, at = null as number | null }): TranscriptPage | null {
  const timed: RawSeg[] = []
  for (const segment of segments) {
    if (!Array.isArray(segment)) continue
    const [start, end, raw, speaker] = segment
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || typeof raw !== 'string') continue
    const text = raw.trim()
    if (!text) continue
    const pieces = text.length > PARAGRAPH_CHARACTERS ? (text.match(/.{1,100}/gsu) ?? [text]) : [text]
    for (const piece of pieces) timed.push([start, end, piece, Number.isInteger(speaker) && (speaker ?? -1) >= 0 ? speaker : null])
  }
  timed.sort((a, b) => a[0] - b[0])
  const lines: RawSeg[] = []
  for (const [start, end, text, speaker] of timed) {
    const last = lines.at(-1)
    const previousText = last?.[2] || ''
    const joiner = /[a-z\d]$/i.test(previousText) && /^[a-z\d]/i.test(text) ? ' ' : ''
    const endsSentence = previousText.length >= 80 && /[。！？.!?]$/.test(previousText)
    if (last && last[3] === speaker && start - last[1] <= 1800 && !endsSentence
      && previousText.length + joiner.length + text.length <= PARAGRAPH_CHARACTERS) {
      last[1] = Math.max(last[1], end)
      last[2] += joiner + text
    } else {
      lines.push([start, end, text, speaker])
    }
  }
  const pages: { from: number; until: number; characters: number; lines: RawSeg[] }[] = []
  let current: (typeof pages)[number] | null = null
  for (const line of lines) {
    const [start, end, text] = line
    if (!current || start - current.from >= PAGE_DURATION || current.lines.length >= PAGE_PARAGRAPHS
      || current.characters + text.length > PAGE_CHARACTERS) {
      current = { from: start, until: start, characters: 0, lines: [] }
      pages.push(current)
    }
    current.lines.push(line)
    current.until = Math.max(current.until, end)
    current.characters += text.length
  }
  const nearest = at == null ? page : pages.findIndex(item => item.until >= at * 1000)
  const index = at != null && nearest === -1 ? pages.length - 1 : nearest
  const selected = pages[index]
  if (!selected) return null
  return {
    index,
    total: pages.length,
    from: selected.from,
    until: selected.until,
    lines: selected.lines.map(([start, end, text, speaker]) => [
      start, end, text, speaker == null ? '' : names.get(speaker) || `说话人 ${speaker + 1}`,
    ]),
  }
}

async function devLookupKey(env: TranscriptEnv, episodeId: string): Promise<string | null> {
  if (!env.DEV_TRANSCRIPTS_URL || !env.DEV_TRANSCRIPTS_TOKEN) return null
  if (Date.now() - devIndexCache.fetchedAt > 5 * 60_000 || !devIndexCache.byXyz.size) {
    const base = env.DEV_TRANSCRIPTS_URL.replace(/\/$/, '')
    const res = await fetch(`${base}/api/show?slug=${SHOW_SLUG}`, {
      headers: { Authorization: `Bearer ${env.DEV_TRANSCRIPTS_TOKEN}`, 'User-Agent': 'beiershuo-dev/1.0' },
    })
    if (!res.ok) return null
    const data = await res.json() as { episodes?: { storage_key?: string; ep_id?: string; xyz_id?: string }[] }
    devIndexCache.byXyz.clear()
    for (const ep of data.episodes ?? []) {
      const key = ep.storage_key || `${SHOW_SLUG}/${ep.ep_id}.json.gz`
      if (ep.xyz_id) devIndexCache.byXyz.set(ep.xyz_id, key)
      if (ep.ep_id) devIndexCache.byXyz.set(ep.ep_id, key)
    }
    devIndexCache.fetchedAt = Date.now()
  }
  return devIndexCache.byXyz.get(episodeId) ?? null
}

async function devReadPage(env: TranscriptEnv, episodeId: string, page: number, at: number | null): Promise<TranscriptPage | null> {
  const key = await devLookupKey(env, episodeId)
  if (!key || !env.DEV_TRANSCRIPTS_URL || !env.DEV_TRANSCRIPTS_TOKEN) return null
  let cached = devDocCache.get(key)
  if (!cached || Date.now() - cached.fetchedAt > 10 * 60_000) {
    const base = env.DEV_TRANSCRIPTS_URL.replace(/\/$/, '')
    const res = await fetch(`${base}/api/episode?key=${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${env.DEV_TRANSCRIPTS_TOKEN}`, 'User-Agent': 'beiershuo-dev/1.0' },
    })
    if (!res.ok) return null
    const data = await res.json() as { segments?: RawSeg[]; speakers?: { spk_id: number; display_name?: string; match_source?: string }[] }
    const names = new Map<number, string>()
    for (const spk of data.speakers ?? []) {
      if (spk.match_source === 'manual' && spk.display_name) names.set(spk.spk_id, spk.display_name)
    }
    cached = { fetchedAt: Date.now(), segments: data.segments ?? [], names }
    devDocCache.set(key, cached)
  }
  return buildDevPage(cached.segments, cached.names, { page, at })
}

export async function handleTranscriptRequest(request: Request, env: TranscriptEnv, url: URL): Promise<Response> {
  const match = PATH.exec(url.pathname)
  if (!match) return respond({ error: 'not_found' }, 404)
  if (request.method !== 'GET') return respond({ error: 'method_not_allowed' }, 405, { Allow: 'GET' })

  const origin = request.headers.get('Origin')
  const fetchSite = request.headers.get('Sec-Fetch-Site')
  if ((origin && origin !== url.origin) || fetchSite === 'cross-site') {
    return respond({ error: 'forbidden' }, 403)
  }

  try {
    if (env.TRANSCRIPT_IP_LIMITER) {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown'
      const { success } = await env.TRANSCRIPT_IP_LIMITER.limit({ key: ip })
      if (!success) return respond({ error: 'rate_limited', retryAfter: 60 }, 429, { 'Retry-After': '60' })
    }

    const episodeId = match[1]
    const statusOnly = Boolean(match[2])
    const episode = { id: episodeId, slug: SHOW_SLUG, xyz: episodeId }

    if (statusOnly) {
      if (env.TRANSCRIPT_READER) {
        try {
          const available = await env.TRANSCRIPT_READER.available(episode)
          return respond({ available })
        } catch (error) {
          if (!env.DEV_TRANSCRIPTS_URL) throw error
        }
      }
      if (env.DEV_TRANSCRIPTS_URL) {
        return respond({ available: Boolean(await devLookupKey(env, episodeId)) })
      }
      return respond({ available: false })
    }

    const pageParam = url.searchParams.get('page')
    const atParam = url.searchParams.get('at')
    if ((pageParam !== null && !/^\d{1,4}$/.test(pageParam)) || (atParam !== null && !/^\d{1,7}$/.test(atParam))
      || (pageParam !== null && atParam !== null)) {
      return respond({ error: 'invalid_position' }, 400)
    }
    const page = Number(pageParam || 0)
    const at = atParam === null ? null : Number(atParam)

    if (env.TRANSCRIPT_READER) {
      try {
        const userId = await visitorKey(request)
        const result = await env.TRANSCRIPT_READER.read({ episode, userId, page, at })
        if (!result) return respond({ error: 'not_found' }, 404)
        if ('limited' in result) {
          const error = result.limited === 'daily' ? 'daily_limit' : 'rate_limited'
          return respond({ error, retryAfter: result.retryAfter }, 429, { 'Retry-After': String(result.retryAfter) })
        }
        return respond(result.page)
      } catch (error) {
        if (!env.DEV_TRANSCRIPTS_URL) throw error
      }
    }

    if (env.DEV_TRANSCRIPTS_URL) {
      const devPage = await devReadPage(env, episodeId, page, at)
      if (!devPage) return respond({ error: 'not_found' }, 404)
      return respond(devPage)
    }

    return respond({ error: 'unavailable' }, 503)
  } catch (error) {
    console.error('Transcript request failed:', error)
    return respond({ error: 'unavailable' }, 503)
  }
}
