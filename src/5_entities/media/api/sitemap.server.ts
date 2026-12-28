import type { PoiskkinoQueryParams } from "@shared/api/poiskkino"

import { requestPoiskkino } from "@shared/api/poiskkino/client.server"
import { SITE_URL } from "@shared/config/site"
import { createPersonSlug } from "@shared/lib/slug"

import { COLLECTIONS } from "../model/collections"
import { buildFacetSitemapPaths } from "../model/facet-index"
import { loadQualityFacetRows } from "./facet-rows.server"

type SitemapPersonDoc = {
  id?: number
  name?: string
}

type SitemapPersonListResponse = {
  docs: SitemapPersonDoc[]
  pagination: {
    nextCursor?: string | null
  }
}

type SitemapEntry = {
  loc: string
  lastmod?: string
  image?: {
    loc: string
  }
}

type SitemapTitleDoc = {
  slug: string
  lastmod?: string
  poster?: string
}

type SitemapSection =
  "titles" | "collections" | "lists" | "pages" | "title-people" | "persons"

const SITEMAP_CACHE_TTL_MS = 60 * 60 * 1000
// Протокол sitemap: не более 50 000 URL на файл; 45 000 оставляем запас.
const SITEMAP_MAX_URLS_PER_FILE = 45_000
const PERSON_PAGE_LIMIT = 10_000

// Приоритет обхода: сначала тайтлы → подборки → facet-списки → статические
// страницы. Страницы актёров и персон подключаем в sitemap отдельными фазами,
// когда Google проиндексирует основной каталог.
const SITEMAP_SECTIONS: readonly SitemapSection[] = [
  "titles",
  "collections",
  "lists",
  "pages",
  "title-people",
  "persons",
]
const ENABLED_SITEMAP_SECTIONS: ReadonlySet<SitemapSection> = new Set([
  "titles",
  "collections",
  "lists",
  "pages",
])

const STATIC_PAGE_PATHS = [
  "/",
  "/search",
  "/about",
  "/editorial-policy",
  "/pravoobladateljam",
  "/privacy",
] as const

const xmlCache = new Map<string, { xml: string; expiresAt: number }>()
const xmlPending = new Map<string, Promise<string>>()

let personEntriesCache: { entries: SitemapEntry[]; expiresAt: number } | null = null
let personEntriesPromise: Promise<SitemapEntry[]> | null = null

let facetEntriesCache: { entries: SitemapEntry[]; expiresAt: number } | null = null
let facetEntriesPromise: Promise<SitemapEntry[]> | null = null

function escapeXml(value: string) {
  return value.replace(/[<>&'"]/g, (char) => {
    switch (char) {
      case "<":
        return "&lt;"
      case ">":
        return "&gt;"
      case "&":
        return "&amp;"
      case "'":
        return "&apos;"
      case '"':
        return "&quot;"
      default:
        return char
    }
  })
}

function toLastmod(value: string | undefined): string | undefined {
  if (!value) return undefined
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value)
  return match?.[1]
}

function renderEntry({ loc, lastmod, image }: SitemapEntry) {
  const lastmodXml = lastmod ? `<lastmod>${lastmod}</lastmod>` : ""
  const imageXml = image
    ? `<image:image><image:loc>${escapeXml(image.loc)}</image:loc></image:image>`
    : ""
  return `<url><loc>${escapeXml(loc)}</loc>${lastmodXml}${imageXml}</url>`
}

function renderUrlset(entries: SitemapEntry[]) {
  const hasImages = entries.some((entry) => entry.image)
  const imageNamespace = hasImages
    ? ' xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"'
    : ""
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${imageNamespace}>\n${entries.map(renderEntry).join("\n")}\n</urlset>\n`
}

function renderSitemapIndex(locs: string[]) {
  const entries = locs
    .map((loc) => `<sitemap><loc>${escapeXml(loc)}</loc></sitemap>`)
    .join("\n")
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</sitemapindex>\n`
}

function getCachedXml(key: string, loader: () => Promise<string>): Promise<string> {
  const now = Date.now()
  const cached = xmlCache.get(key)
  if (cached && cached.expiresAt > now) return Promise.resolve(cached.xml)

  const pending = xmlPending.get(key)
  if (pending) return pending

  const promise = loader()
    .then((xml) => {
      xmlCache.set(key, { xml, expiresAt: Date.now() + SITEMAP_CACHE_TTL_MS })
      return xml
    })
    .finally(() => {
      xmlPending.delete(key)
    })

  xmlPending.set(key, promise)
  return promise
}

function isSitemapSection(value: string): value is SitemapSection {
  return (
    value === "titles" ||
    value === "collections" ||
    value === "lists" ||
    value === "pages" ||
    value === "title-people" ||
    value === "persons"
  )
}

function getTotalPages(entries: SitemapEntry[]): number {
  return Math.ceil(entries.length / SITEMAP_MAX_URLS_PER_FILE)
}

function getPageEntries(entries: SitemapEntry[], page: number): SitemapEntry[] {
  const start = (page - 1) * SITEMAP_MAX_URLS_PER_FILE
  return entries.slice(start, start + SITEMAP_MAX_URLS_PER_FILE)
}

function loadCollectionEntries(): Promise<SitemapEntry[]> {
  return Promise.resolve(
    COLLECTIONS.map((collection) => ({ loc: `${SITE_URL}/${collection.slug}` })),
  )
}

function loadPageEntries(): Promise<SitemapEntry[]> {
  return Promise.resolve(STATIC_PAGE_PATHS.map((path) => ({ loc: `${SITE_URL}${path}` })))
}

async function loadFacetEntries(): Promise<SitemapEntry[]> {
  const now = Date.now()
  if (facetEntriesCache && facetEntriesCache.expiresAt > now) {
    return facetEntriesCache.entries
  }
  if (facetEntriesPromise) return facetEntriesPromise

  facetEntriesPromise = (async () => {
    const rows = await loadQualityFacetRows()
    const entries = buildFacetSitemapPaths(rows).map((path) => ({
      loc: `${SITE_URL}${path}`,
    }))
    facetEntriesCache = {
      entries,
      expiresAt: Date.now() + SITEMAP_CACHE_TTL_MS,
    }
    return entries
  })().finally(() => {
    facetEntriesPromise = null
  })

  return facetEntriesPromise
}

async function loadTitleDocs(): Promise<SitemapTitleDoc[]> {
  const rows = await loadQualityFacetRows()
  return rows.flatMap((row) => {
    if (!row.slug) return []
    return [
      {
        slug: row.slug,
        lastmod: toLastmod(row.updatedAt),
        poster: row.poster,
      },
    ]
  })
}

function buildTitleEntries(docs: SitemapTitleDoc[], suffix = ""): SitemapEntry[] {
  return docs.map((doc) => {
    const loc = `${SITE_URL}/watch/${doc.slug}${suffix}`
    const entry: SitemapEntry = { loc, lastmod: doc.lastmod }
    if (!suffix && doc.poster) {
      entry.image = { loc: doc.poster }
    }
    return entry
  })
}

type PersonListItem = { id: number; name: string }

async function fetchPersonDocs(
  cursor: string | undefined,
  items: PersonListItem[],
): Promise<PersonListItem[]> {
  const query: PoiskkinoQueryParams = {
    limit: PERSON_PAGE_LIMIT,
    sort: "id",
    fields: "id,name",
    photo: true,
  }
  if (cursor) query.cursor = cursor

  const response = await requestPoiskkino<SitemapPersonListResponse>("/v1/persons", query)
  for (const doc of response.docs) {
    if (doc.id && doc.name) items.push({ id: doc.id, name: doc.name })
  }

  const nextCursor = response.pagination.nextCursor
  if (!nextCursor || response.docs.length === 0) return items
  return fetchPersonDocs(nextCursor, items)
}

async function loadPersonEntries(): Promise<SitemapEntry[]> {
  const now = Date.now()
  if (personEntriesCache && personEntriesCache.expiresAt > now) {
    return personEntriesCache.entries
  }
  if (personEntriesPromise) return personEntriesPromise

  personEntriesPromise = (async () => {
    const items = await fetchPersonDocs(undefined, [])
    const entries = items.map((item) => ({
      loc: `${SITE_URL}/person/${createPersonSlug(item.id, item.name)}`,
    }))
    personEntriesCache = {
      entries,
      expiresAt: Date.now() + SITEMAP_CACHE_TTL_MS,
    }
    return entries
  })().finally(() => {
    personEntriesPromise = null
  })

  return personEntriesPromise
}

async function loadSectionEntries(section: SitemapSection): Promise<SitemapEntry[]> {
  if (section === "collections") return loadCollectionEntries()
  if (section === "lists") return loadFacetEntries()
  if (section === "pages") return loadPageEntries()
  if (section === "persons") return loadPersonEntries()
  const docs = await loadTitleDocs()
  return buildTitleEntries(docs, section === "title-people" ? "/people" : "")
}

async function generateIndexXml(): Promise<string> {
  const sections = await Promise.all(
    SITEMAP_SECTIONS.filter((section) => ENABLED_SITEMAP_SECTIONS.has(section)).map(
      async (section) => ({
        section,
        count: (await loadSectionEntries(section)).length,
      }),
    ),
  )

  const locs: string[] = []
  for (const { section, count } of sections) {
    const totalPages = Math.ceil(count / SITEMAP_MAX_URLS_PER_FILE)
    for (let page = 1; page <= totalPages; page += 1) {
      locs.push(`${SITE_URL}/sitemaps/${section}-${page}.xml`)
    }
  }

  return renderSitemapIndex(locs)
}

const SITEMAP_FILE_RE =
  /^(titles|collections|lists|pages|title-people|persons)-([1-9]\d*)\.xml$/

export function getSitemapIndexXml(): Promise<string> {
  return getCachedXml("index", generateIndexXml)
}

export async function getSitemapFileXml(fileName: string): Promise<string | null> {
  const match = SITEMAP_FILE_RE.exec(fileName)
  if (!match) return null

  const section = match[1]
  const pageRaw = match[2]
  if (!section || !pageRaw || !isSitemapSection(section)) return null
  if (!ENABLED_SITEMAP_SECTIONS.has(section)) return null

  const page = Number(pageRaw)
  if (!Number.isSafeInteger(page) || page < 1) return null

  const cacheKey = `${section}-${page}`
  const cached = xmlCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) return cached.xml

  const entries = await loadSectionEntries(section)
  if (page > getTotalPages(entries)) return null

  return getCachedXml(cacheKey, () =>
    Promise.resolve(renderUrlset(getPageEntries(entries, page))),
  )
}
