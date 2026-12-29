import type { MediaPlayerContext } from "../../model/types"
import type { MediaPlayerSource, PlayerProvider } from "./types"

const DEFAULT_KODIK_API_URL = "https://v1.kod-api.com"
const DEFAULT_KODIK_COUNTRY = "RU"
const REQUEST_TIMEOUT_MS = 5000
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const CACHE_MISS_TTL_MS = 60 * 60 * 1000
const MAX_CACHE_ENTRIES = 3000
const PLAYER_HOSTS = [
  "kodikplayer.com",
  "kodik.cc",
  "kodik.info",
  "kodik.biz",
  "kodik.online",
  "kodik.top",
] as const

type CacheEntry = {
  expiresAt: number
  source: MediaPlayerSource | null
}

const cache = new Map<number, CacheEntry>()

function getToken(): string {
  return process.env.KODIK_API_TOKEN?.trim() ?? ""
}

function getApiUrl(): string {
  return (process.env.KODIK_API_URL?.trim() || DEFAULT_KODIK_API_URL).replace(/\/+$/, "")
}

function getNotBlockedIn(): string {
  return process.env.KODIK_NOT_BLOCKED_IN?.trim() || DEFAULT_KODIK_COUNTRY
}

function isPlayerHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return PLAYER_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isBlockedInCountry(item: unknown, country: string): boolean {
  if (!isRecord(item)) return true
  const blocked = item.blocked_countries
  if (!Array.isArray(blocked)) return false
  return blocked.some(
    (code) =>
      typeof code === "string" && code.trim().toUpperCase() === country.toUpperCase(),
  )
}

function normalizePlayerUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const value = raw.trim()
  if (!value) return null

  try {
    const url = new URL(value.startsWith("//") ? `https:${value}` : value)
    if (url.protocol !== "https:" && url.protocol !== "http:") return null
    if (!isPlayerHost(url.hostname)) return null
    url.protocol = "https:"
    return url.toString()
  } catch {
    return null
  }
}

function extractSource(
  payload: unknown,
  kinopoiskId: number,
  country: string,
): MediaPlayerSource | null {
  if (!isRecord(payload)) return null

  const results = payload.results
  if (!Array.isArray(results)) return null

  for (const item of results) {
    if (!isRecord(item)) continue
    const kinopoisk = item.kinopoisk_id
    if (kinopoisk !== undefined && kinopoisk !== null) {
      if (
        (typeof kinopoisk !== "string" && typeof kinopoisk !== "number") ||
        Number(kinopoisk) !== kinopoiskId
      ) {
        continue
      }
    }
    if (isBlockedInCountry(item, country)) continue
    const url = normalizePlayerUrl(item.link)
    if (url) return { kind: "iframe", url }
  }

  return null
}

function remember(key: number, entry: CacheEntry): void {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) cache.delete(oldestKey)
  }
  cache.set(key, entry)
}

async function fetchSource(
  kinopoiskId: number,
  token: string,
  apiUrl: string,
  country: string,
): Promise<MediaPlayerSource | null> {
  const url = new URL(`${apiUrl}/search`)
  url.searchParams.set("token", token)
  url.searchParams.set("kinopoisk_id", String(kinopoiskId))
  url.searchParams.set("limit", "10")
  url.searchParams.set("not_blocked_in", country)

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })

  if (response.status === 404) return null
  if (!response.ok) {
    throw new Error(`Kodik API responded with status ${response.status}`)
  }

  const payload: unknown = await response.json()
  return extractSource(payload, kinopoiskId, country)
}

export const kodikProvider: PlayerProvider = {
  id: "kodik",
  name: "Kodik",
  async resolve({ kinopoiskId }: MediaPlayerContext): Promise<MediaPlayerSource[]> {
    if (!Number.isSafeInteger(kinopoiskId) || kinopoiskId <= 0) return []

    const token = getToken()
    if (!token) return []

    const cached = cache.get(kinopoiskId)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.source ? [cached.source] : []
    }

    try {
      const source = await fetchSource(kinopoiskId, token, getApiUrl(), getNotBlockedIn())
      remember(kinopoiskId, {
        source,
        expiresAt: Date.now() + (source ? CACHE_TTL_MS : CACHE_MISS_TTL_MS),
      })
      return source ? [source] : []
    } catch (error) {
      if (cached?.source) return [cached.source]
      throw error
    }
  },
}
