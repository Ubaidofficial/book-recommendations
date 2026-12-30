import type { MetadataRoute } from "next";
import { unstable_cache } from "next/cache";
import { BASE_URL, INDEXABLE_STATUSES } from "@/lib/seo";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getThinDetailSlugs } from "@/lib/thinPages";
import { getIndexableComparePairs, comparePath } from "@/lib/personInsights";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SUPABASE_URL      = "https://ghpdpvatfmvsahzsqgpp.supabase.co";
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
                          "sb_publishable_bFeYm0jy_3SbxUkgl9_hjw_UH_MVF9Z";

type IndexableEntry = { slug: string; lastModified?: Date };

/**
 * `<lastmod>` is only worth emitting if it tracks real content changes —
 * a timestamp that moves on every crawl is noise Google learns to discount.
 * All four tables carry `updated_at`, populated on every indexable row, so
 * that is the signal. `created_at` is the fallback for rows predating the
 * column; a row with neither omits `lastmod` rather than carrying a
 * fabricated date.
 */
function parseTimestamp(value: unknown): Date | null {
  if (typeof value !== "string" || value === "") return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function getIndexableEntries(table: string, strict = false): Promise<IndexableEntry[]> {
  try {
    const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    const entries: IndexableEntry[] = [];
    let offset = 0;
    const PAGE = 1000;
    while (true) {
      const { data, error } = await sb
        .from(table)
        .select("slug, updated_at, created_at")
        .in("index_status", INDEXABLE_STATUSES)
        .not("slug", "is", null)
        .neq("slug", "")
        .range(offset, offset + PAGE - 1);

      // strict (the cached build): a failed read must throw, never end up in the cache as a short list.
      if (error && strict) throw error;
      if (error || !data || data.length === 0) break;
      for (const row of data) {
        if (!row.slug) continue;
        // A missing timestamp drops `lastmod` for that URL only — the URL
        // itself still belongs in the sitemap.
        const lastModified =
          parseTimestamp(row.updated_at) ?? parseTimestamp(row.created_at) ?? undefined;
        entries.push({ slug: row.slug, lastModified });
      }
      if (data.length < PAGE) break;
      offset += PAGE;
    }
    return entries;
  } catch (e) {
    if (strict) throw e;
    return [];
  }
}

/**
 * Published series with no book on any indexable list. Left out of the sitemap (their pages keep their
 * robots directive). On 2026-12-03, 43 of 73 published series were like this: mostly author
 * bibliographies (Enid Blyton, Barbara Cartland...) with no book on a list and none recommended by a
 * published person, so no page Google indexes links to them by topic, and Google had left them
 * unindexed since August. Keeping them out of the sitemap concentrates crawling on the series that
 * list pages now link to ("Book series on this list"). A series rejoins as soon as one of its books
 * is on an indexable list. Fails open: any read error returns an empty set, which drops nothing.
 * Exception: SERIES_KEPT_FOR_SEARCH_DEMAND (series Google already shows in Search) stay in.
 */
async function getUnlistedSeriesSlugs(sb: SupabaseClient): Promise<Set<string>> {
  try {
    const [{ data: series, error: sErr }, { data: lists, error: lErr }] = await Promise.all([
      sb.from("series").select("id, slug").in("index_status", INDEXABLE_STATUSES).limit(2000),
      sb.from("lists").select("id").in("index_status", INDEXABLE_STATUSES).limit(2000),
    ]);
    if (sErr || lErr || !series?.length || !lists?.length) return new Set();
    const slugById = new Map(series.map((s) => [s.id as string, s.slug as string]));
    const listIds = lists.map((l) => l.id as string);

    // Every book of every published series (a few thousand rows), paged in a stable order.
    const seriesOfBook = new Map<string, string[]>();
    const seriesIds = [...slugById.keys()];
    for (let i = 0; i < seriesIds.length; i += 40) {
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await sb
          .from("book_series")
          .select("book_id, series_id")
          .in("series_id", seriesIds.slice(i, i + 40))
          .order("book_id")
          .order("series_id")
          .range(offset, offset + 999);
        if (error) return new Set();
        for (const r of data || []) {
          const arr = seriesOfBook.get(r.book_id as string) ?? [];
          arr.push(r.series_id as string);
          seriesOfBook.set(r.book_id as string, arr);
        }
        if (!data || data.length < 1000) break;
      }
    }

    // Which of those books sit on an indexable list.
    const bookIds = [...seriesOfBook.keys()];
    const listed = new Set<string>();
    const CHUNK = 80;
    const chunks: string[][] = [];
    for (let i = 0; i < bookIds.length; i += CHUNK) chunks.push(bookIds.slice(i, i + CHUNK));
    // Paged in a stable order: the API caps each response (1,000 rows), and a silently truncated
    // page would wrongly drop a series.
    const listedBooksIn = async (chunk: string[]): Promise<string[] | null> => {
      const out: string[] = [];
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await sb
          .from("book_lists")
          .select("book_id")
          .in("book_id", chunk)
          .in("list_id", listIds)
          .order("book_id")
          .order("list_id")
          .range(offset, offset + 999);
        if (error) return null;
        for (const r of data || []) out.push(r.book_id as string);
        if (!data || data.length < 1000) return out;
      }
    };
    for (let i = 0; i < chunks.length; i += 6) {
      const results = await Promise.all(chunks.slice(i, i + 6).map(listedBooksIn));
      for (const rows of results) {
        if (!rows) return new Set();
        for (const bookId of rows) for (const sid of seriesOfBook.get(bookId) ?? []) listed.add(sid);
      }
    }

    const unlisted = new Set<string>();
    for (const [id, slug] of slugById) if (!listed.has(id)) unlisted.add(slug);
    // Sanity floor: if nothing at all came back as listed, the reads were wrong, not the data.
    return listed.size === 0 ? new Set() : unlisted;
  } catch {
    return new Set();
  }
}

/**
 * Published series kept in the sitemap although none of their books is on an indexable list,
 * because Google already shows them in Search (owner's decision, 2026-12-09). Search Console,
 * last 90 days to 2026-12-08: each has 100+ impressions and was indexed when checked on 2026-12-09.
 * Only a published series is ever in the sitemap; this list cannot add an unpublished one.
 * Add or remove a slug by hand after checking Search Console; nothing here updates on its own.
 */
const SERIES_KEPT_FOR_SEARCH_DEMAND = new Set<string>([
  "enid-blyton-books-in-order",      // 813 impressions, 2 clicks
  "rebecca-yarros-books-in-order",   // 802 impressions, 1 click
  "jo-nesbo-books-in-order",         // 212 impressions
  "barbara-cartland-books-in-order", // 211 impressions
]);

/** Newest row in a collection — the honest `lastmod` for its hub page. */
function newestOf(entries: IndexableEntry[]): Date | undefined {
  let newest: Date | undefined;
  for (const { lastModified } of entries) {
    if (!lastModified) continue;
    if (!newest || lastModified > newest) newest = lastModified;
  }
  return newest;
}

async function buildSitemap(strict: boolean): Promise<MetadataRoute.Sitemap> {
  // One round-trip per table instead of four in series.
  const [allPeople, allLists, allBooks, allSeries, thin, unlistedSeries] = await Promise.all([
    getIndexableEntries("people", strict),
    getIndexableEntries("lists", strict),
    getIndexableEntries("books", strict),
    getIndexableEntries("series", strict),
    getThinDetailSlugs(createClient(SUPABASE_URL, SUPABASE_ANON_KEY)),
    getUnlistedSeriesSlugs(createClient(SUPABASE_URL, SUPABASE_ANON_KEY)),
  ]);
  // Every table has published rows. An empty one means the read went wrong, and a
  // sitemap built from it must not be cached (the caller falls back to an uncached build).
  if (strict && (!allPeople.length || !allLists.length || !allBooks.length || !allSeries.length)) {
    throw new Error("sitemap: a table came back empty; refusing to cache a degraded sitemap");
  }
  // Thin-page floor (src/lib/indexing.ts): published person/book/list pages with
  // almost nothing on them are noindex, so they stay out of the sitemap too.
  // A failed check returns empty sets, which removes nothing.
  const people = allPeople.filter((e) => !thin.people.has(e.slug));
  const books = allBooks.filter((e) => !thin.books.has(e.slug));
  const lists = allLists.filter((e) => !thin.lists.has(e.slug));
  // Series with no book on an indexable list (see getUnlistedSeriesSlugs), except those
  // Google already shows in Search (SERIES_KEPT_FOR_SEARCH_DEMAND).
  const series = allSeries.filter(
    (e) => !unlistedSeries.has(e.slug) || SERIES_KEPT_FOR_SEARCH_DEMAND.has(e.slug),
  );

  const entriesFor = (
    prefix: string,
    entries: IndexableEntry[],
    priority: number,
  ): MetadataRoute.Sitemap =>
    entries.map((e) => ({
      url: `${BASE_URL}/${prefix}/${e.slug}`,
      lastModified: e.lastModified,
      changeFrequency: "weekly" as const,
      priority,
    }));

  // Hub pages change when their collection does, so they inherit the newest
  // row. /about, /privacy and /terms are hand-edited static copy with no
  // timestamp to draw on — they omit `lastmod` instead of claiming one.
  const newestOverall = newestOf([...people, ...lists, ...books, ...series]);

  const staticPages: MetadataRoute.Sitemap = [
    { url: BASE_URL,              lastModified: newestOverall,     changeFrequency: "daily",   priority: 1.0 },
    { url: `${BASE_URL}/books`,   lastModified: newestOf(books),   changeFrequency: "daily",   priority: 0.9 },
    { url: `${BASE_URL}/people`,  lastModified: newestOf(people),  changeFrequency: "daily",   priority: 0.9 },
    { url: `${BASE_URL}/lists`,   lastModified: newestOf(lists),   changeFrequency: "daily",   priority: 0.8 },
    { url: `${BASE_URL}/series`,  lastModified: newestOf(series),  changeFrequency: "weekly",  priority: 0.7 },
    { url: `${BASE_URL}/about`,                                    changeFrequency: "monthly", priority: 0.5 },
    { url: `${BASE_URL}/methodology`,                              changeFrequency: "monthly", priority: 0.5 },
    { url: `${BASE_URL}/privacy`,                                  changeFrequency: "yearly",  priority: 0.3 },
    { url: `${BASE_URL}/terms`,                                    changeFrequency: "yearly",  priority: 0.3 },
  ];

  // ── /compare pages (person+compare v4) ──────────────────────────────────
  // Only pairs of published people sharing at least 8 books; every other pair
  // renders as noindex and stays out. Never throws ([] on failure).
  const comparePairs = await getIndexableComparePairs();
  const compareEntries: MetadataRoute.Sitemap = comparePairs.map((p) => ({
    url: `${BASE_URL}${comparePath(p.a, p.b)}`,
    lastModified: p.lastModified,
    changeFrequency: "weekly" as const,
    priority: 0.6,
  }));
  // ── end /compare pages ──────────────────────────────────────────────────

  return [
    ...staticPages,
    ...entriesFor("people", people, 0.85),
    ...entriesFor("lists", lists, 0.8),
    ...entriesFor("books", books, 0.8),
    ...entriesFor("series", series, 0.75),
    ...compareEntries,
  ];
}

/**
 * Cold, the build above took 40-50 s (full-catalogue reads plus the thin-page
 * and compare checks) and every crawler hit paid it, which is longer than a
 * crawler will wait. Cache the finished sitemap for an hour; after that the
 * stale copy is served while a fresh one is built in the background. A newly
 * published page appears within about an hour. Dates come back from the cache
 * as ISO strings, which the sitemap format accepts.
 */
const getCachedSitemap = unstable_cache(() => buildSitemap(true), ["sitemap-v2"], {
  revalidate: 3600,
  tags: ["sitemap"],
});

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  try {
    return await getCachedSitemap();
  } catch {
    // The cache layer or a strict read failed: serve the old uncached build rather than no sitemap.
    return buildSitemap(false);
  }
}
