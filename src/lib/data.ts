import { unstable_cache } from "next/cache";
import { supabase as getSupabase } from "./supabase";
import { isProfilelessSurnameAlias, isQuoteTiedToPerson, getProofDisplaySafety, cleanQuoteText, sanitizeEditorialText, parseSourceUrls, repairEncoding, dropSharedAmazonUrls, amazonAsin, sameWork } from "./dataQuality";
import { commonsThumb } from "./avatarThumb";

/**
 * People rows reach the UI straight off the table, so a stored `_x00NN_`
 * escape renders verbatim (it shipped "Matt D_x0092_Avella" to a live,
 * indexed page). Repair the display strings on the way out; every accessor
 * that returns a Person passes through here.
 */
function normalizePerson<T extends { name?: string | null; role?: string | null; bio?: string | null }>(
  row: T,
): T {
  if (!row) return row;
  return {
    ...row,
    ...(row.name != null ? { name: repairEncoding(row.name) } : {}),
    ...(row.role != null ? { role: repairEncoding(row.role) } : {}),
    ...(row.bio != null ? { bio: repairEncoding(row.bio) } : {}),
  };
}

// --- Types (matched to actual Supabase schema) ---

export interface Book {
  id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  // SCHEMA NOTE: production `books` table stores the display author in
  // `author_name` (NOT `author`). Direct PostgREST `select("author")` fails
  // with `column books.author does not exist`. `select("*")` returns
  // `author_name` and leaves `book.author` undefined. We normalize at the
  // data-layer edge: every fetch helper here pipes rows through
  // `normalizeBookRow` which fills `book.author` from `book.author_name`
  // so the rest of the app (BookCard, detail page, search filter, jsonld)
  // can keep reading `book.author`. `author_slug` is not in the schema
  // either — pages that link via `/people/${book.author_slug}` will produce
  // dead links and are guarded on truthiness; deferred to a coordinated
  // people-relations cleanup.
  author: string;
  author_name?: string | null;       // canonical column name from the DB
  author_slug: string;
  cover_image_url: string;
  amazon_url?: string | null;
  page_count?: number | null;
  // Present in the production schema; `select("*")` already returns them.
  // Declared so jsonld can emit schema.org `isbn`, which is the strongest
  // identifier for reconciling a book against an external catalogue.
  isbn_13?: string | null;
  isbn_10?: string | null;
  // Verified first-publication year (migration 003). Absent until that
  // migration runs; NULL unless the backfill matched the book confidently.
  // Unlike publish_date, safe to order a series by.
  first_published_year?: number | null;
  description: string;
  rating: number;
  recommendation_count: number;
  series: string | null;
  series_slug: string | null;
  index_status: string;
  meta_title: string | null;
  meta_description: string | null;
  created_at: string;
  published_at?: string | null;
  updated_at?: string | null;
  // AI editorial fields — present in the production schema since the editorial pipeline.
  // `select("*")` already returns them; declaring here lets the UI render without casts.
  editorial_summary?: string | null;
  best_for?: string | null;          // pipe-joined items
  not_for?: string | null;           // pipe-joined items
  key_themes?: string[] | string | null;  // text[] in DB; tolerate string for safety
  difficulty_level?: string | null;
  recommendation_context?: string | null;
  source_quality_note?: string | null;
  ai_generated_at?: string | null;
  ai_quality_status?: string | null;  // 'pending' | 'draft' | 'needs_review' | 'approved' | 'rejected'
  /** Set by review_book_notes() when an editor approves or rejects the notes (migrations/011). */
  ai_reviewed_at?: string | null;
}

export interface Person {
  id: string;
  slug: string;
  name: string;
  role: string;
  bio: string;
  avatar_url: string;
  source_url: string | null;
  quality_score: number;
  index_status: string;
  meta_title: string | null;
  meta_description: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
  // Wikimedia Commons attribution metadata — added in the
  // people_avatar_attribution_schema migration. All nullable text;
  // populated only when avatar_url is sourced from a Commons file that
  // requires (or benefits from) credit. Render code shows a compact
  // micro-credit line below the avatar circle only when any of these
  // fields is non-empty.
  avatar_source_url?: string | null;
  avatar_license?: string | null;
  avatar_attribution?: string | null;
  avatar_author?: string | null;
  // The person's own X/Twitter handle (no "@", lower case), or null when we
  // don't know it. A tweet is only shown as the source of one of their
  // recommendations when it comes from this account — see
  // getProofDisplaySafety().
  twitter_handle?: string | null;
}

export interface BookList {
  id: string;
  slug: string;
  title: string;
  description: string;
  book_count: number;
  curator: string | null;
  index_status: string;
  created_at: string;
  published_at?: string | null;
  updated_at?: string | null;
}

export interface RecommendationProof {
  person: Person;
  source_url: string | null;
  source_name: string | null;
  quote: string | null;
  confidence_score: number | null;
}

export interface Series {
  id: string;
  slug: string;
  title: string;
  description: string;
  book_count: number;
  index_status: string;
  created_at: string;
  published_at?: string | null;
  updated_at?: string | null;
}

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
}

// --- Safe query helper ---
// Catches Supabase errors and returns a fallback so no public page ever throws.
function logQueryError(label: string, error: unknown) {
  console.error(`[data] Supabase error in ${label}:`, error);
  queryErrorCount++;
}

// --- Cached reads that never cache a failure ---
//
// Almost every read here catches a Supabase error and returns a fallback ([],
// 0, null) so no public page throws. That is right for an uncached call, but
// under unstable_cache the fallback is stored like a real answer: one statement
// timeout pins an empty rail, a "0 recommended" count or a missing series book
// list for the whole revalidate window, for every visitor.
//
// cachedRead is unstable_cache with the same call shape, except that a read
// which hit a database error is kept out of the cache. unstable_cache never
// stores a thrown error, so the cached function throws once the read has
// degraded; the wrapper catches that and still hands the caller the degraded
// result (the never-throw contract holds, and there is no second round trip to a
// database that just failed). The same trick `getBooksPaginatedCached` uses.
//
// "Did this read degrade?" is answered by a counter that logQueryError bumps:
// if it moved while the read ran, something failed. A concurrent request's
// error can move it too, which only means a good result is occasionally left
// uncached while the database is already misbehaving. It is a counter rather
// than AsyncLocalStorage because this module is also bundled into a client
// component (GlobalSearch imports the search helpers), which cannot load
// node:async_hooks. Nested cachedReads need no special handling: the inner
// failure moves the counter inside the outer read's window as well.
//
// Not caching a failure means the next request retries the query, and a
// struggling database is the last place to send a retry from every request. A
// short in-process memory of recent failures bounds that: after a failure, the
// same key is served the degraded result for FAILURE_MEMORY_MS without querying.
let queryErrorCount = 0;

class FailedReadResult extends Error {
  constructor(readonly result: unknown) {
    super("read hit a database error — not cached");
  }
}

const FAILURE_MEMORY_MS = 10_000;
const FAILURE_MEMORY_MAX_KEYS = 500;
const recentFailures = new Map<string, { until: number; result: unknown }>();

function cachedRead<T>(
  fn: () => Promise<T>,
  keyParts: string[],
  options: { revalidate: number; tags: string[] },
): () => Promise<T> {
  const memoryKey = keyParts.join("\u0000");
  const cached = unstable_cache(
    async () => {
      const errorsBefore = queryErrorCount;
      const result = await fn();
      if (queryErrorCount !== errorsBefore) throw new FailedReadResult(result);
      return result;
    },
    keyParts,
    options,
  );
  return async () => {
    const now = Date.now();
    const remembered = recentFailures.get(memoryKey);
    if (remembered && remembered.until > now) {
      queryErrorCount++; // keep an enclosing cachedRead from caching this
      return remembered.result as T;
    }
    try {
      return await cached();
    } catch (e) {
      if (!(e instanceof FailedReadResult)) throw e;
      if (recentFailures.size >= FAILURE_MEMORY_MAX_KEYS) {
        for (const [k, v] of recentFailures) if (v.until <= now) recentFailures.delete(k);
        if (recentFailures.size >= FAILURE_MEMORY_MAX_KEYS) recentFailures.clear();
      }
      recentFailures.set(memoryKey, { until: now + FAILURE_MEMORY_MS, result: e.result });
      return e.result as T;
    }
  };
}

// --- Row normalization ---
// Production `books` carries `author_name` but the rest of the codebase reads
// `book.author`. We fill `book.author` from `book.author_name` at the data-layer
// edge so consumers don't need to know about the discrepancy. Idempotent; if
// `author` is already set we leave it. Applied to every fetch helper below.
function normalizeBookRow<T extends Partial<Book>>(row: T | null | undefined): T | null {
  if (!row) return null;
  const r = row as Record<string, unknown>;
  if ((!r.author || (typeof r.author === "string" && !r.author.trim())) && typeof r.author_name === "string" && r.author_name.trim()) {
    r.author = r.author_name;
  }
  return row;
}
function normalizeBookRows<T extends Partial<Book>>(rows: T[] | null | undefined): T[] {
  if (!rows) return [];
  for (const r of rows) normalizeBookRow(r);
  // Withhold an Amazon link that several different titles in this set share:
  // it can only be right for one of them (see sharedAmazonAsins).
  dropSharedAmazonUrls(rows);
  return rows;
}

// Card-only column projection for listing pages. Drops description, editorial,
// meta, and AI fields that BookCard never renders — reduces per-row payload ~80%.
/** Statuses that make a book publicly listable. Mirrors the sitemap. */
const BOOK_INDEXABLE_STATUSES = ["published", "approved", "indexed", "index"];

const BOOK_CARD_COLUMNS = "id,slug,title,author_name,cover_image_url,rating,recommendation_count,amazon_url";

// Numeric-artifact title detector. Production has rows like `1916.0`, `24.0`,
// `2001.0` — year+`.0` leakage from the scraper that produced bad titles. These
// are never useful in a recommendation context.
const NUMERIC_TITLE_ARTIFACT = /^\s*\d{1,5}(\.\d+)?\s*$/;
function isNumericTitleArtifact(t: string | null | undefined): boolean {
  return !!t && NUMERIC_TITLE_ARTIFACT.test(t);
}

// --- Books ---

/**
 * Paginated all-books browse.
 *
 * `scope='curated'` (default) — filter out numeric-title artifacts; recommendation_count is not reliable enough yet for production gating. Roughly ~9,148 / 98,845 today. This is the
 *   default for /books because this is a recommendation site: numeric-title artifacts are a poor starting page; recommendation_count backfill is handled separately. Numeric-only title artifacts (`1916.0`, `24.0` etc.) are
 *   filtered out client-side after fetch.
 * `scope='all'` — full 98,845-row catalogue, no quality filter. Opt-in via
 *   /books?scope=all when someone wants to see everything (e.g. data-quality
 *   triage).
 */
export async function getBooksPaginated(
  page = 1,
  pageSize = 24,
  sort: "recommendation_count" | "rating" | "title" = "recommendation_count",
  scope: "curated" | "all" = "curated"
): Promise<PaginatedResult<Book>> {
  try {
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    const col = sort === "title" ? "title" : sort;
    const asc = sort === "title";

    // Build the query as a closure so a retry can construct a fresh builder
    // (PostgrestFilterBuilder state may otherwise be consumed by the awaited
    // first attempt). Identical filters / range / sort on each attempt.
    const runQuery = () => {
      let q = getSupabase()
        .from("books")
        .select(BOOK_CARD_COLUMNS, { count: "estimated" })
        .order(col, { ascending: asc, nullsFirst: false });
      if (scope === "curated") {
        // This branch was `q = q` — a no-op, so "curated" filtered nothing and
        // the query sorted all ~98,845 books by an unindexed
        // recommendation_count. That reliably exceeded the statement timeout,
        // the catch returned [], and the homepage rendered an empty "Popular
        // Books" rail in production while the retry logic below quietly
        // absorbed it.
        //
        // Restricting to indexable rows is both the intent of "curated" and
        // what makes the sort affordable: ~50 rows instead of ~98,845. It is
        // also correct on its own terms — a noindex book should not headline
        // the homepage.
        q = q.in("index_status", BOOK_INDEXABLE_STATUSES);
      }
      return q.range(from, to);
    };

    // Attempt the primary query first.
    let data: any[] | null = null;
    let count: number | null = null;
    let error: any = null;

    const firstAttempt = await runQuery();
    data = firstAttempt.data;
    count = firstAttempt.count;
    error = firstAttempt.error;

    if (error) {
      logQueryError("getBooksPaginated (attempt 1/3)", error);
    }

    // If the first query failed with an error, or if it succeeded but returned a suspicious
    // empty result for the curated default landing page (page 1), perform retries with backoff.
    if (
      error ||
      (scope === "curated" &&
        page === 1 &&
        (!data || data.length === 0) &&
        (!count || count === 0))
    ) {
      console.warn("getBooksPaginated error or suspicious empty result; retrying with backoff");
      const backoffsMs = [250, 750];
      for (const ms of backoffsMs) {
        await new Promise((resolve) => setTimeout(resolve, ms));
        const r = await runQuery();
        if (r.error) {
          logQueryError(`getBooksPaginated retry (${ms}ms) error`, r.error);
          error = r.error;
          continue;
        }
        if (r.data && r.data.length > 0) {
          data = r.data;
          count = r.count;
          error = null;
          break;
        }
      }
    }

    // Last-ditch fallback: if we still have no data (due to persistent errors or empty results),
    // try a count-less query. dropping the COUNT(*) clause removes the slowest part of the query
    // and is highly likely to succeed even when the DB/connection is warming up.
    if (!data || data.length === 0) {
      console.warn("getBooksPaginated all primary queries failed or empty; trying count-less fallback");
      let fb = getSupabase()
        .from("books")
        .select(BOOK_CARD_COLUMNS)
        .order(col, { ascending: asc, nullsFirst: false });
      if (scope === "curated") {
        fb = fb;
      }
      const fbRes = await fb.range(from, to);
      if (!fbRes.error && fbRes.data && fbRes.data.length > 0) {
        data = fbRes.data;
        // Without an exact count, set total to the number of rows we actually got
        // so the page renders cards (instead of the empty state) and the Next button
        // is hidden for this single request. A subsequent request will get the real count.
        count = fbRes.data.length;
        error = null;
      } else if (fbRes.error) {
        logQueryError("getBooksPaginated (count-less fallback error)", fbRes.error);
      }
    }

    let rows = (data || []) as Book[];
    // Drop numeric-artifact titles from the curated default (cheap client-side
    // post-filter; production has only a handful and our window is 48 rows).
    if (scope === "curated") {
      rows = rows.filter((b) => !isNumericTitleArtifact(b.title));
    }
    return { data: normalizeBookRows(rows), total: count || 0, page, pageSize };
  } catch (e) {
    logQueryError("getBooksPaginated", e);
    return { data: [], total: 0, page, pageSize };
  }
}

export async function getFeaturedBooks(count = 6): Promise<Book[]> {
  try {
    const result = await getBooksPaginated(1, count, "recommendation_count", "curated");
    return result.data.slice(0, count);
  } catch (e) {
    logQueryError("getFeaturedBooks", e);
    return [];
  }
}

/**
 * Detail-page reads are wrapped in unstable_cache so the route can be static.
 *
 * supabase-js issues its queries through fetch, and since Next 15 an uncached
 * fetch in the render path forces the entire route to render per request —
 * which is why book and person pages measured 1-8s TTFB against Google's 0.8s
 * threshold despite content that barely changes. Caching the read lets ISR
 * actually take effect.
 *
 * Keyed by slug and tagged so a future write path can revalidate precisely
 * instead of waiting out the window.
 */
export const getBookBySlugCached = (slug: string) =>
  unstable_cache(() => fetchBookBySlug(slug), ["book-by-slug", slug], {
    revalidate: 300,
    tags: ["books", `book:${slug}`],
  })();

export const getPersonBySlugCached = (slug: string) =>
  unstable_cache(() => fetchPersonBySlug(slug), ["person-by-slug", slug], {
    revalidate: 300,
    tags: ["people", `person:${slug}`],
  })();

// lists/[slug] and series/[slug] each call their *BySlug lookup once in
// generateMetadata and again in the page component — two Supabase round
// trips for the same row on every view. Caching closes that gap the same
// way it does for books/people above, on top of unblocking ISR.
export const getListBySlugCached = (slug: string) =>
  unstable_cache(() => fetchListBySlug(slug), ["list-by-slug", slug], {
    revalidate: 300,
    tags: ["lists", `list:${slug}`],
  })();

export const getSeriesBySlugCached = (slug: string) =>
  unstable_cache(() => fetchSeriesBySlug(slug), ["series-by-slug", slug], {
    revalidate: 300,
    tags: ["series", `series:${slug}`],
  })();

/**
 * Look up one detail-page row by slug, telling "no such row" apart from "the
 * database failed".
 *
 * Returns null ONLY when the query succeeded and found nothing. A failed query
 * (statement timeout, upstream timeout, network) throws.
 *
 * Why this matters: the cached lookups above sit under unstable_cache, which
 * stores whatever the function returns for 300s. When a timeout was folded into
 * `null`, the page called notFound() and the 404 was then served from cache to
 * everyone — Googlebot included — for five minutes, for a page that exists.
 * unstable_cache does not store a thrown error, and the render fails with a 5xx
 * (which crawlers retry) instead of a 404 (which they treat as "gone").
 *
 * The uncached getXBySlug wrappers below keep the old never-throw contract.
 */
async function lookupRowBySlug<T>(table: string, slug: string): Promise<T | null> {
  const { data, error } = await getSupabase()
    .from(table)
    .select("*")
    .eq("slug", slug)
    .maybeSingle();
  if (error) throw error;
  return (data as T | null) ?? null;
}

async function fetchBookBySlug(slug: string): Promise<Book | null> {
  const book = normalizeBookRow(await lookupRowBySlug<Book>("books", slug));
  if (book && (await amazonProductSharedElsewhere(book))) book.amazon_url = null;
  return book;
}

async function fetchPersonBySlug(slug: string): Promise<Person | null> {
  const data = await lookupRowBySlug<Person>("people", slug);
  return data ? normalizePerson(data) : null;
}

function fetchListBySlug(slug: string): Promise<BookList | null> {
  return lookupRowBySlug<BookList>("lists", slug);
}

function fetchSeriesBySlug(slug: string): Promise<Series | null> {
  return lookupRowBySlug<Series>("series", slug);
}

export async function getBookBySlug(slug: string): Promise<Book | null> {
  try {
    return await fetchBookBySlug(slug);
  } catch (e) {
    logQueryError("getBookBySlug", e);
    return null;
  }
}

/**
 * Current slug of the book a retired slug was merged into, or null.
 *
 * When duplicate book rows are merged, each removed row's slug is kept in
 * `public.slugs` (entity_type 'book', entity_id = the surviving book,
 * is_primary false; see migrations/006). Resolving through the id means a
 * later rename or second merge of the surviving book still lands on its live
 * slug. Only called when no book has this slug, so ordinary pages pay nothing.
 */
async function fetchBookRedirectSlug(slug: string): Promise<string | null> {
  const db = getSupabase();
  const { data: alias, error } = await db
    .from("slugs")
    .select("entity_id")
    .eq("entity_type", "book")
    .eq("slug", slug)
    .maybeSingle();
  if (error) throw error;
  if (!alias?.entity_id) return null;
  const { data: book, error: bookError } = await db
    .from("books")
    .select("slug")
    .eq("id", alias.entity_id)
    .maybeSingle();
  if (bookError) throw bookError;
  return book?.slug && book.slug !== slug ? book.slug : null;
}

export async function getBookRedirectSlug(slug: string): Promise<string | null> {
  try {
    return await unstable_cache(() => fetchBookRedirectSlug(slug), ["book-redirect-slug", slug], {
      revalidate: 3600,
      tags: ["books", `book:${slug}`],
    })();
  } catch (e) {
    logQueryError("getBookRedirectSlug", e);
    return null;
  }
}

/**
 * True when another, different book in the catalogue uses this book's Amazon
 * product. A single book page cannot see its neighbours, so the check goes to
 * the database. Fails open: if the lookup errors, the stored link is kept
 * rather than hiding a link that may be right.
 *
 * Cached for a day per book and product: it ran on every book page render
 * (every 5 minutes per page under the page's own cache) and, without the
 * text_pattern_ops index of migrations/005, read the whole books table each
 * time. That was ~88% of the Data API's failures and drained the project's
 * Disk IO budget (2026-11-09). Which books share a product changes only when
 * the catalogue is edited, so a day-old answer is fine.
 */
async function amazonProductSharedElsewhere(book: Book): Promise<boolean> {
  const asin = amazonAsin(book.amazon_url);
  if (!asin) return false;
  try {
    return await unstable_cache(
      () => amazonProductSharedElsewhereUncached(asin, book.id, book.title),
      ["amazon-shared-elsewhere", asin, book.id, book.title ?? ""],
      { revalidate: 86400, tags: ["books"] },
    )();
  } catch (e) {
    logQueryError("amazonProductSharedElsewhere", e);
    return false;
  }
}

/** Throws on a database error, so unstable_cache never stores a failed lookup as "not shared". */
async function amazonProductSharedElsewhereUncached(asin: string, bookId: string, title: string | null): Promise<boolean> {
  const { data, error } = await getSupabase()
    .from("books")
    .select("title")
    // Prefix match on the canonical stored form, served by
    // idx_books_amazon_url_prefix (migrations/005). A "contains" match scans
    // the whole table; the prefix form also catches the variants with junk
    // after the product id. URLs stored in other shapes are missed.
    .like("amazon_url", `https://www.amazon.com/dp/${asin}%`)
    .neq("id", bookId)
    .limit(25);
  if (error) throw error;
  return (data || []).some((r: { title: string | null }) => !sameWork(title, r.title));
}

export async function getBooksByAuthor(personId: string, limit = 12): Promise<Book[]> {
  try {
    const { data: rows, error } = await getSupabase()
      .from("book_authors")
      .select("books(*)")
      .eq("person_id", personId)
      .limit(limit);

    if (error) { logQueryError("getBooksByAuthor", error); return []; }
    return normalizeBookRows((rows || []).map((r: { books: unknown }) => r.books as Book).filter((b: Book) => b != null && b.id));
  } catch (e) {
    logQueryError("getBooksByAuthor", e);
    return [];
  }
}

export async function getBooksBySeries(seriesId: string, limit = 48): Promise<Book[]> {
  try {
    const { data: rows, error } = await getSupabase()
      .from("book_series")
      .select("books(*)")
      .eq("series_id", seriesId)
      .order("position", { ascending: true })
      .limit(limit);

    if (error) { logQueryError("getBooksBySeries", error); return []; }
    return normalizeBookRows((rows || []).map((r: { books: unknown }) => r.books as Book).filter((b: Book) => b != null && b.id));
  } catch (e) {
    logQueryError("getBooksBySeries", e);
    return [];
  }
}

/**
 * Series books plus their real `book_series.position` (null when unknown).
 * Positioned books sort first (ascending); unpositioned ones follow in a
 * stable order, so a partially-ordered series never interleaves guesses with
 * verified positions. Used by the series page to number only verified books.
 */
export async function getBooksBySeriesOrdered(
  seriesId: string,
  limit = 48
): Promise<Array<Book & { series_position: number | null }>> {
  try {
    const { data: rows, error } = await getSupabase()
      .from("book_series")
      .select("position, books(*)")
      .eq("series_id", seriesId)
      .order("position", { ascending: true, nullsFirst: false })
      .order("book_id", { ascending: true })
      .limit(limit);

    if (error) { logQueryError("getBooksBySeriesOrdered", error); return []; }
    const out: Array<Book & { series_position: number | null }> = [];
    for (const r of (rows || []) as unknown as Array<{ position: number | null; books: Book | null }>) {
      if (!r.books || !r.books.id) continue;
      out.push({ ...(normalizeBookRow(r.books) as Book), series_position: r.position ?? null });
    }
    // Check the whole series at once: normalising one row at a time cannot see
    // that dozens of titles share a single Amazon product.
    dropSharedAmazonUrls(out);
    return out;
  } catch (e) {
    logQueryError("getBooksBySeriesOrdered", e);
    return [];
  }
}

/**
 * True only when at least one book in the series carries a real `position`.
 * As of this writing 0 of ~87k `book_series` rows do, so every series page's
 * "#1, #2, ..." badges and "in order" wording would be an arbitrary database
 * order presented as a reading order. Pages gate that language on this.
 */
export async function seriesHasPositions(seriesId: string): Promise<boolean> {
  try {
    const { count, error } = await getSupabase()
      .from("book_series")
      .select("book_id", { count: "exact", head: true })
      .eq("series_id", seriesId)
      .not("position", "is", null);
    if (error) { logQueryError("seriesHasPositions", error); return false; }
    return (count || 0) > 0;
  } catch (e) {
    logQueryError("seriesHasPositions", e);
    return false;
  }
}

export const getBooksBySeriesOrderedCached = (seriesId: string, limit = 48) =>
  cachedRead(() => getBooksBySeriesOrdered(seriesId, limit), ["series-books-ordered", seriesId, String(limit)], {
    revalidate: 300,
    tags: ["series"],
  })();

export const seriesHasPositionsCached = (seriesId: string) =>
  cachedRead(() => seriesHasPositions(seriesId), ["series-has-positions", seriesId], {
    revalidate: 300,
    tags: ["series"],
  })();

export async function getRelatedBooks(
  bookId: string,
  limit = 4
): Promise<Book[]> {
  try {
    const { data, error } = await getSupabase()
      .from("books")
      .select("*")
      .neq("id", bookId)
      .order("recommendation_count", { ascending: false })
      .limit(limit);

    if (error) { logQueryError("getRelatedBooks", error); return []; }
    return normalizeBookRows((data || []) as Book[]);
  } catch (e) {
    logQueryError("getRelatedBooks", e);
    return [];
  }
}

/**
 * Similar books via list/topic co-membership.
 *
 * Two-step pattern (same shape that already works for getBooksForList and
 * getRelatedLists): (1) collect every list_id this book belongs to; (2) find
 * other books that share at least one of those lists. Rank by shared-list count
 * (more co-memberships = more topical overlap), tiebreak by recommendation_count.
 *
 * No schema change, no AI. Frontend-only consumer is the book detail page's
 * "Similar books" section.
 */
export async function getSimilarBooksByLists(bookId: string, limit = 8): Promise<Book[]> {
  try {
    const supa = getSupabase();

    // Step 1: this book's list memberships.
    const { data: myLinks, error: linkErr } = await supa
      .from("book_lists")
      .select("list_id")
      .eq("book_id", bookId)
      .limit(200);
    if (linkErr) { logQueryError("getSimilarBooksByLists[my-links]", linkErr); return []; }
    const listIds = (myLinks || [])
      .map((r: { list_id: string | null }) => r.list_id)
      .filter((x): x is string => !!x);
    if (listIds.length === 0) return [];

    // Step 2: other books in those same lists (excludes this book).
    const { data: coLinks, error: coErr } = await supa
      .from("book_lists")
      .select("book_id, list_id")
      .in("list_id", listIds)
      .neq("book_id", bookId)
      .limit(5000);
    if (coErr) { logQueryError("getSimilarBooksByLists[co-links]", coErr); return []; }

    // Step 3: count shared-list memberships per other book.
    const sharedCount = new Map<string, number>();
    for (const r of (coLinks || []) as Array<{ book_id: string | null }>) {
      if (!r.book_id) continue;
      sharedCount.set(r.book_id, (sharedCount.get(r.book_id) || 0) + 1);
    }
    if (sharedCount.size === 0) return [];

    // Step 4: top candidates by shared-list count (overfetch then refine with rec_count tiebreak).
    const topCandidateIds = Array.from(sharedCount.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit * 3)
      .map(([id]) => id);

    const { data: books, error: bookErr } = await supa
      .from("books")
      .select("*")
      .in("id", topCandidateIds);
    if (bookErr) { logQueryError("getSimilarBooksByLists[books]", bookErr); return []; }

    // Rank candidates by quality tier, then within tier by shared-list count
    // and rec_count. Tier order: (1) drafts with cover, (2) has-cover + rec>0,
    // (3) has-cover, (4) anything else (no cover). Numeric-artifact titles are
    // dropped outright. The fallback (tier 4) only contributes if higher tiers
    // can't fill the limit — so Endurance won't show no-cover junk next to
    // proper recs unless the topical pool really is that thin.
    type Enriched = { b: Book; shared: number; tier: number };
    const enriched: Enriched[] = ((books || []) as Book[])
      .filter((b) => b != null && !!b.id)
      .filter((b) => !isNumericTitleArtifact(b.title))
      .map((b) => {
        const hasCover = !!b.cover_image_url && /^https?:\/\//.test(b.cover_image_url);
        // Has reader notes, reviewed or not (rejected notes are hidden, so they do not count).
        const isDraft = ["draft", "approved"].includes((b.ai_quality_status || "").toLowerCase());
        const hasRec = typeof b.recommendation_count === "number" && b.recommendation_count > 0;
        let tier = 4;
        if (hasCover && isDraft) tier = 1;
        else if (hasCover && hasRec) tier = 2;
        else if (hasCover) tier = 3;
        return { b, shared: sharedCount.get(b.id) || 0, tier };
      });

    enriched.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;       // lower tier wins
      if (a.shared !== b.shared) return b.shared - a.shared;
      const ra = typeof a.b.recommendation_count === "number" ? a.b.recommendation_count : 0;
      const rb = typeof b.b.recommendation_count === "number" ? b.b.recommendation_count : 0;
      return rb - ra;
    });

    return normalizeBookRows(enriched.slice(0, limit).map((x) => x.b));
  } catch (e) {
    logQueryError("getSimilarBooksByLists", e);
    return [];
  }
}

// --- People ---

export async function getPeoplePaginated(
  page = 1,
  pageSize = 24
): Promise<PaginatedResult<Person>> {
  try {
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;

    const { data, error } = await getSupabase()
      .from("people")
      .select("*")
      .order("quality_score", { ascending: false })
      .range(from, to);

    if (error) { logQueryError("getPeoplePaginated", error); return { data: [], total: 0, page, pageSize }; }
    return { data: (data || []).map(normalizePerson), total: (data || []).length, page, pageSize };
  } catch (e) {
    logQueryError("getPeoplePaginated", e);
    return { data: [], total: 0, page, pageSize };
  }
}

export async function getFeaturedPeople(count = 4): Promise<Person[]> {
  try {
    const { data, error } = await getSupabase()
      .from("people")
      .select("*")
      .order("quality_score", { ascending: false })
      .limit(count);

    if (error) { logQueryError("getFeaturedPeople", error); return []; }
    return (data || []).map(normalizePerson);
  } catch (e) {
    logQueryError("getFeaturedPeople", e);
    return [];
  }
}

// For the People index default view — fetches enough rows to filter weak names client-side
export async function getQualityPeople(batch = 100): Promise<Person[]> {
  try {
    const { data, error } = await getSupabase()
      .from("people")
      .select("*")
      .order("quality_score", { ascending: false })
      .limit(batch);

    if (error) { logQueryError("getQualityPeople", error); return []; }
    return (data || []).map(normalizePerson);
  } catch (e) {
    logQueryError("getQualityPeople", e);
    return [];
  }
}

/**
 * People ranked by their recommendation count.
 *
 * Uses a single embedded-aggregate query (`recs:book_recommendations(count)` +
 * `auths:book_authors(count)`) paginated by 1000-row pages, then sorted in JS.
 * Returns each person with `recommendedCount` and `writtenCount` already
 * populated, so callers do NOT need to issue N+1 count queries afterward.
 *
 * Used by the /people hub default view so canonical high-recommendation
 * recommenders (Bill Gates, Naval Ravikant, Tim Ferriss, etc.) surface at
 * the top — they were previously hidden because the hub fetched by
 * quality_score, and these rows have quality_score = 0 (never promoted by
 * the editorial pipeline).
 *
 * Read-only. Does not touch index_status, sitemap, or robots metadata.
 */
export async function getTopRecommendedPeople(topN = 150): Promise<Array<Person & { recommendedCount: number; writtenCount: number }>> {
  try {
    const supa = getSupabase();
    const out: Array<Person & { recommendedCount: number; writtenCount: number }> = [];
    const pageSize = 1000;
    let offset = 0;
    while (true) {
      const { data, error } = await supa
        .from("people")
        .select("*, recs:book_recommendations(count), auths:book_authors(count)")
        .range(offset, offset + pageSize - 1);
      if (error) {
        logQueryError("getTopRecommendedPeople", error);
        break;
      }
      if (!data || data.length === 0) break;
      for (const row of data as Array<Record<string, unknown>>) {
        const recs = row.recs as Array<{ count?: number }> | undefined;
        const auths = row.auths as Array<{ count?: number }> | undefined;
        const rc = Array.isArray(recs) && recs[0] && typeof recs[0].count === "number" ? recs[0].count : 0;
        const wc = Array.isArray(auths) && auths[0] && typeof auths[0].count === "number" ? auths[0].count : 0;
        const { recs: _r, auths: _a, ...rest } = row;
        out.push({ ...(rest as unknown as Person), recommendedCount: rc, writtenCount: wc });
      }
      if (data.length < pageSize) break;
      offset += data.length;
    }
    out.sort((a, b) => {
      const r = (b.recommendedCount || 0) - (a.recommendedCount || 0);
      if (r !== 0) return r;
      const q = (b.quality_score || 0) - (a.quality_score || 0);
      if (q !== 0) return q;
      return (a.name || "").localeCompare(b.name || "");
    });
    return out.slice(0, topN);
  } catch (e) {
    logQueryError("getTopRecommendedPeople", e);
    return [];
  }
}

export async function getPersonBySlug(slug: string): Promise<Person | null> {
  try {
    return await fetchPersonBySlug(slug);
  } catch (e) {
    logQueryError("getPersonBySlug", e);
    return null;
  }
}

// Count of books recommended BY this person (via book_recommendations)
export async function getPersonRecommendedCount(personId: string): Promise<number> {
  try {
    const { count, error } = await getSupabase()
      .from("book_recommendations")
      .select("*", { count: "exact", head: true })
      .eq("person_id", personId);

    if (error) { logQueryError("getPersonRecommendedCount", error); return 0; }
    return count || 0;
  } catch (e) {
    logQueryError("getPersonRecommendedCount", e);
    return 0;
  }
}

// Count of books written BY this person (via book_authors)
export async function getPersonWrittenCount(personId: string): Promise<number> {
  try {
    const { count, error } = await getSupabase()
      .from("book_authors")
      .select("*", { count: "exact", head: true })
      .eq("person_id", personId);

    if (error) { logQueryError("getPersonWrittenCount", error); return 0; }
    return count || 0;
  } catch (e) {
    logQueryError("getPersonWrittenCount", e);
    return 0;
  }
}

/**
 * Batched form of getPersonRecommendedCount + getPersonWrittenCount.
 *
 * /people search called both per result — up to 48 uncached round trips for
 * a 24-row page. Postgres can't give per-id exact counts without a GROUP BY,
 * which count:"exact" head requests don't support, so this pulls the raw
 * id rows for all persons in one query per table and tallies them in
 * application code — 2 round trips total regardless of result-set size.
 */
export async function getPersonCountsBatch(
  personIds: string[]
): Promise<Map<string, { recommendedCount: number; writtenCount: number }>> {
  const result = new Map<string, { recommendedCount: number; writtenCount: number }>(
    personIds.map((id) => [id, { recommendedCount: 0, writtenCount: 0 }])
  );
  if (personIds.length === 0) return result;

  try {
    const supa = getSupabase();
    const [{ data: recs, error: recErr }, { data: written, error: writtenErr }] = await Promise.all([
      supa.from("book_recommendations").select("person_id").in("person_id", personIds),
      supa.from("book_authors").select("person_id").in("person_id", personIds),
    ]);

    if (recErr) logQueryError("getPersonCountsBatch.recommended", recErr);
    if (writtenErr) logQueryError("getPersonCountsBatch.written", writtenErr);

    for (const row of recs || []) {
      const entry = result.get(row.person_id);
      if (entry) entry.recommendedCount += 1;
    }
    for (const row of written || []) {
      const entry = result.get(row.person_id);
      if (entry) entry.writtenCount += 1;
    }
    return result;
  } catch (e) {
    logQueryError("getPersonCountsBatch", e);
    return result;
  }
}

// Books a person has recommended (via book_recommendations → books)
export async function getPersonRecommendedBooks(personId: string, limit = 12): Promise<Book[]> {
  try {
    const { data: rows, error } = await getSupabase()
      .from("book_recommendations")
      .select("books(*)")
      .eq("person_id", personId)
      .order("recommended_at", { ascending: false })
      .limit(limit);

    if (error) { logQueryError("getPersonRecommendedBooks", error); return []; }
    return (rows || []).map((r: { books: unknown }) => r.books as Book).filter((b: Book) => b != null && b.id);
  } catch (e) {
    logQueryError("getPersonRecommendedBooks", e);
    return [];
  }
}

// Person recommendations with full proof data (source, quote, confidence)
export interface PersonRecommendationProof {
  book: Book;
  source_url: string | null;
  source_name: string | null;
  quote: string | null;
  confidence_score: number | null;
}

export async function getPersonRecommendationProof(
  personId: string,
  limit = 24
): Promise<PersonRecommendationProof[]> {
  try {
    const { data: rows, error } = await getSupabase()
      .from("book_recommendations")
      .select("source_url, source_name, quote, confidence_score, books(*)")
      .eq("person_id", personId)
      .order("confidence_score", { ascending: false })
      .limit(limit);

    if (error) { logQueryError("getPersonRecommendationProof", error); return []; }
    return (rows || []).map(
      (r: {
        source_url: string | null;
        source_name: string | null;
        quote: string | null;
        confidence_score: number | null;
        books: unknown;
      }) => ({
        book: r.books as Book,
        source_url: r.source_url,
        source_name: r.source_name,
        quote: r.quote,
        confidence_score: r.confidence_score,
      })
    ).filter((p: PersonRecommendationProof) => p.book != null && p.book.id);
  } catch (e) {
    logQueryError("getPersonRecommendationProof", e);
    return [];
  }
}

// --- Lists ---

export async function getListsPaginated(
  page = 1,
  pageSize = 24,
  sort: "book_count" | "title" = "book_count"
): Promise<PaginatedResult<BookList>> {
  try {
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    const col = sort === "title" ? "title" : "book_count";
    const asc = sort === "title";

    // count: 'exact' returns the REAL total in `count`, not just the slice length.
    // Public-discovery filter (see LIST_PUBLIC_OR docstring): excludes
    // draft/concat rows like `parentingrelationships-family` while keeping
    // canonical broad categories (which are also `draft` but allow-listed)
    // and any other non-draft list.
    const { data, count, error } = await getSupabase()
      .from("lists")
      .select("*", { count: "exact" })
      .or(LIST_PUBLIC_OR)
      .not("slug", "is", null)
      .neq("slug", "")
      .order(col, { ascending: asc })
      .range(from, to);

    if (error) { logQueryError("getListsPaginated", error); return { data: [], total: 0, page, pageSize }; }
    return { data: data || [], total: count || 0, page, pageSize };
  } catch (e) {
    logQueryError("getListsPaginated", e);
    return { data: [], total: 0, page, pageSize };
  }
}

// Curated set of broad-parent slugs that are actually present in production after migration.
// These appear at the top of /lists as "Main Categories".
const BROAD_CATEGORY_SLUGS = [
  "nonfiction", "fiction", "business", "science", "social-sciences", "history",
  "psychology", "personal-development", "art", "philosophy", "fantasy",
  "science-fiction", "romance", "mystery-crime", "thriller-suspense", "finance",
  "leadership", "spirituality", "sports", "technology", "health", "politics",
  "biography", "poetry", "music", "food", "travel", "design", "writing",
  "programming", "management", "entrepreneurship",
];

// Public-discovery filter for list browsing surfaces. A row is publicly
// discoverable iff:
//   (a) its slug is non-empty, AND
//   (b) EITHER its `index_status` is NOT 'draft',
//       OR its slug is in the canonical broad-category allowlist above.
//
// Rationale:
//   - 246 lists have machine-concatenated camel-cased titles (e.g.
//     "FoodHobbies", "RomanceFiction"). All 38 with book_count>=10 are
//     index_status='draft' and should NOT appear in public listing/search.
//   - The 31 broad-category slugs ARE also `draft` in the DB but are the
//     intentionally allow-listed launch surface and must remain visible.
//   - This filter is applied to listing helpers (getListsPaginated,
//     searchLists, getRelatedLists, getListsForBook). It is intentionally
//     NOT applied to getListBySlug so direct `/lists/<slug>` URLs still
//     resolve. Combined with the existing robotsDirective `noindex,follow`
//     baseline on /lists/[slug], that keeps direct links reachable while
//     hiding the row from discovery surfaces.
//
// Encoded as a PostgREST .or() string. Used with chained `.not("slug","is",null).neq("slug","")`
// to enforce the non-empty-slug requirement.
const LIST_PUBLIC_OR = `index_status.neq.draft,slug.in.(${BROAD_CATEGORY_SLUGS.join(",")})`;

// Stricter filter for lists that are LINKED FROM other pages ("related lists",
// "appears in"). LIST_PUBLIC_OR is "anything not draft", which also admits the
// 14 `noindex` lists — retired pages such as best-art-books, best-leadership-
// books and best-science-fiction-books that next.config.js now 301s away. Those
// were being linked from dozens of live pages (each link a wasted redirect hop
// to a noindex target). Link only to published lists, keeping the broad-
// category allowlist so the hub categories stay reachable.
const LIST_LINKABLE_OR = `index_status.in.(${BOOK_INDEXABLE_STATUSES.join(",")}),slug.in.(${BROAD_CATEGORY_SLUGS.join(",")})`;

export async function getBroadCategoryLists(limit = 12): Promise<BookList[]> {
  try {
    const { data, error } = await getSupabase()
      .from("lists")
      .select("*")
      .in("slug", BROAD_CATEGORY_SLUGS)
      .order("book_count", { ascending: false })
      .limit(limit);
    if (error) { logQueryError("getBroadCategoryLists", error); return []; }
    return data || [];
  } catch (e) {
    logQueryError("getBroadCategoryLists", e);
    return [];
  }
}

/**
 * Lightweight Fiction/Nonfiction classifier for `best-*` topic lists,
 * driven by slug + title keywords. Avoids a schema change.
 */
export function classifyTopicList(slug: string, title?: string | null): "fiction" | "nonfiction" | "other" {
  const s = `${slug || ""} ${title || ""}`.toLowerCase();
  const fictionKw = /\b(fiction|fantasy|romance|mystery|thriller|horror|sci-fi|dystopian|comic|comics|manga|poetry|paranormal|time-travel|space-opera|epic-fantasy|urban-fantasy|gothic|steampunk|christian-fiction|cozy-mysteries|legal-thriller|saga)\b/;
  const nonfictionKw = /\b(business|leadership|marketing|sales|finance|investing|economics|management|entrepreneur|startup|career|productivity|science|history|math|physics|biology|chemistry|astronomy|programming|technology|engineering|psychology|philosophy|self-help|self-improvement|personal-development|memoir|biography|autobiography|nutrition|cooking|food|gardening|design|art|architecture|fashion|photography|film|music|sports|fitness|parenting|relationships|education|writing|travel|nature|environment|spirituality|religion|buddhism|christianity|judaism|islam|hinduism|politics|sociology|anthropology|health|medicine|therapy)\b/;
  if (fictionKw.test(s)) return "fiction";
  if (nonfictionKw.test(s)) return "nonfiction";
  return "other";
}

/**
 * Topic-list query (slug LIKE 'best-%') with true total count + optional Fiction/Nonfiction filter.
 * The filter is applied client-side after fetching a wider window — keeps query simple, no schema change.
 */
export async function getTopicLists(opts: {
  limit?: number; offset?: number;
  sort?: "book_count" | "title";
  filter?: "all" | "fiction" | "nonfiction";
} = {}): Promise<{ data: BookList[]; total: number }> {
  const limit = opts.limit ?? 24;
  const offset = opts.offset ?? 0;
  const sort = opts.sort ?? "book_count";
  const filter = opts.filter ?? "all";
  const col = sort === "title" ? "title" : "book_count";
  const asc = sort === "title";

  try {
    // When filtering, overfetch (×4) then narrow client-side; otherwise paginate directly.
    const fetchLimit = filter === "all" ? limit : limit * 4;
    const fetchFrom = filter === "all" ? offset : 0;
    const fetchTo = fetchFrom + fetchLimit - 1;
    const { data, count, error } = await getSupabase()
      .from("lists")
      .select("*", { count: "exact" })
      .like("slug", "best-%")
      .order(col, { ascending: asc })
      .range(fetchFrom, fetchTo);
    if (error) { logQueryError("getTopicLists", error); return { data: [], total: 0 }; }
    let rows = data || [];
    if (filter !== "all") {
      rows = rows.filter(l => classifyTopicList(l.slug, l.title) === filter).slice(offset, offset + limit);
    }
    return { data: rows, total: count || 0 };
  } catch (e) {
    logQueryError("getTopicLists", e);
    return { data: [], total: 0 };
  }
}

export async function getFeaturedLists(count = 3): Promise<BookList[]> {
  try {
    const { data, error } = await getSupabase()
      .from("lists")
      .select("*")
      .order("book_count", { ascending: false })
      .limit(count);

    if (error) { logQueryError("getFeaturedLists", error); return []; }
    return data || [];
  } catch (e) {
    logQueryError("getFeaturedLists", e);
    return [];
  }
}

export async function getListBySlug(slug: string): Promise<BookList | null> {
  try {
    return await fetchListBySlug(slug);
  } catch (e) {
    logQueryError("getListBySlug", e);
    return null;
  }
}

// ── Topic-similarity helpers used by getRelatedLists ─────────────────────────
// Stop-tokens we strip when comparing slugs.
const SLUG_STOPWORDS = new Set([
  "best", "books", "book", "on", "of", "for", "the", "and", "to", "a", "an",
  "in", "with", "your", "you", "about",
]);

// Curated cross-topic clusters. Used to bring in semantically related lists that
// don't share a direct token (e.g. Fashion ↔ Photography ↔ Design).
// Keep narrow and explicit — no invented taxonomy, just a small bias map.
const TOPIC_CLUSTERS: Record<string, string[]> = {
  // visual / lifestyle
  "fashion": ["photography", "art", "design", "makeup", "style", "beauty", "coffee-table", "architecture"],
  "photography": ["fashion", "art", "design", "coffee-table", "architecture", "film"],
  "design": ["art", "fashion", "architecture", "photography", "typography", "branding"],
  "art": ["fashion", "photography", "design", "architecture", "painting", "drawing", "art-history"],
  "architecture": ["design", "art", "photography", "interior"],
  "coffee-table": ["photography", "art", "design", "fashion", "travel"],
  "makeup": ["fashion", "beauty", "style"],
  // food / cooking
  "cooking": ["food", "nutrition", "recipe", "baking", "wine"],
  "food": ["cooking", "nutrition", "gardening", "recipe", "wine", "coffee"],
  "wine": ["food", "cooking", "spirits"],
  "nutrition": ["health", "cooking", "fitness", "running"],
  "baking": ["cooking", "food", "dessert"],
  // fitness / health
  "running": ["fitness", "nutrition", "sports", "marathon"],
  "fitness": ["running", "nutrition", "yoga", "sports", "health"],
  "yoga": ["fitness", "meditation", "mindfulness", "health"],
  "health": ["nutrition", "fitness", "wellness", "mental-health"],
  // tech
  "programming": ["software", "algorithms", "computer-science", "javascript", "python", "data-science"],
  "ai": ["machine-learning", "data-science", "programming", "technology", "algorithms"],
  "machine-learning": ["ai", "data-science", "algorithms", "programming"],
  "technology": ["programming", "ai", "startup", "software"],
  // business
  "leadership": ["management", "ceo", "executive", "business", "strategy"],
  "startup": ["entrepreneurship", "venture-capital", "business", "founder"],
  "marketing": ["sales", "branding", "business", "advertising"],
  "sales": ["marketing", "business", "negotiation"],
};

function slugTokens(slug: string): Set<string> {
  const out = new Set<string>();
  for (const t of (slug || "").toLowerCase().split(/[\s\-]+/)) {
    if (t && !SLUG_STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

function clusterTokensFor(slug: string): Set<string> {
  const out = new Set<string>();
  for (const t of slugTokens(slug)) {
    const cluster = TOPIC_CLUSTERS[t];
    if (!cluster) continue;
    // Tokenize cluster entries the SAME way slug tokens are tokenized, so multi-word
    // cluster names like "coffee-table" and "art-history" actually match slugs that
    // contain those parts (best-coffee-table-books -> {coffee, table}).
    for (const ct of cluster) {
      for (const sub of ct.toLowerCase().split(/[\s\-]+/)) {
        if (sub && !SLUG_STOPWORDS.has(sub)) out.add(sub);
      }
    }
  }
  return out;
}

function countShared(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n;
}

/**
 * Smart related lists for a given list.
 *
 * For a topic list (`best-*`):
 *   PRIMARY signal — slug-token similarity (direct token overlap × 3 + cluster overlap × 1).
 *                    e.g. Fashion → Fashion History (direct), Photography/Art/Design (cluster).
 *   SECONDARY      — co-membership: if token similarity returns < limit results, fill the rest
 *                    with lists that share the most books with this one, excluding broad parents
 *                    and the meta list, biased toward smaller (more specific) lists.
 *   Co-membership is no longer the primary ranking, so unrelated-but-co-membership-y lists
 *   (CEO / Wine appearing under Fashion) drop out unless nothing better exists.
 *
 * For broad/meta lists, show top `best-*` topic lists as discovery (unchanged).
 */
export async function getRelatedLists(listId: string, limit = 6): Promise<BookList[]> {
  try {
    const supa = getSupabase();
    const { data: thisList } = await supa.from("lists").select("id,slug,book_count").eq("id", listId).single();
    const slug = (thisList?.slug || "").toLowerCase();
    const isTopic = slug.startsWith("best-");

    if (isTopic) {
      const myTokens = slugTokens(slug);
      const myCluster = clusterTokensFor(slug);

      // Step 1 — pull all best-* topic lists once; rank locally by token similarity.
      // Public-discovery filter: exclude draft best-* rows (unless they were
      // allow-listed as broad categories, which best-* slugs cannot be).
      const { data: allTopic } = await supa
        .from("lists")
        .select("*")
        .like("slug", "best-%")
        .neq("id", listId)
        .or(LIST_LINKABLE_OR)
        .not("slug", "is", null)
        .neq("slug", "")
        .limit(2000);
      const tokenScored = (allTopic || [])
        .map((c: BookList) => {
          const cTok = slugTokens(c.slug || "");
          const direct = countShared(myTokens, cTok);
          const cluster = myCluster.size ? countShared(myCluster, cTok) : 0;
          const score = direct * 3 + cluster;
          return { c, score, bc: c.book_count || 1e9 };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => {
          if (a.score !== b.score) return b.score - a.score;
          return a.bc - b.bc;
        });

      const tokenPick = tokenScored.slice(0, limit).map((x) => x.c);
      if (tokenPick.length >= limit) return tokenPick;

      // Step 2 — top up via co-membership, but EXCLUDE broad parents and meta list,
      // and exclude anything already chosen by token similarity.
      const have = new Set(tokenPick.map((c) => c.id));
      const BROAD = new Set(BROAD_CATEGORY_SLUGS);
      const META = "most-recommended-books";

      const { data: links } = await supa
        .from("book_lists")
        .select("book_id")
        .eq("list_id", listId)
        .limit(100);
      const bookIds = (links || []).map((r: { book_id: string | null }) => r.book_id).filter((x): x is string => !!x);

      let coRanked: BookList[] = [];
      if (bookIds.length > 0) {
        const { data: coLinks } = await supa
          .from("book_lists")
          .select("list_id, book_id")
          .in("book_id", bookIds)
          .neq("list_id", listId)
          .limit(5000);
        const counts = new Map<string, number>();
        for (const r of (coLinks || []) as Array<{ list_id: string }>) {
          if (!r.list_id) continue;
          counts.set(r.list_id, (counts.get(r.list_id) || 0) + 1);
        }
        if (counts.size > 0) {
          const candidateIds = Array.from(counts.keys()).filter((id) => !have.has(id));
          if (candidateIds.length > 0) {
            // Public-discovery filter: drop draft/concat rows from the
            // co-membership related-list candidate pool.
            const { data: cands } = await supa.from("lists").select("*").in("id", candidateIds).or(LIST_LINKABLE_OR).not("slug", "is", null).neq("slug", "");
            coRanked = ((cands || []) as BookList[])
              .filter((c) => {
                const s = (c.slug || "").toLowerCase();
                if (s === META) return false;            // exclude meta from co-membership fill
                if (BROAD.has(s)) return false;          // exclude broad parents
                // Recommender lists share books with almost everything, so on
                // co-membership alone they outrank real topical siblings —
                // "Best Philosophy Books" related to "Books Recommended by
                // CEOs" is a shared-inventory artefact, not a relationship.
                if (s.startsWith("books-recommended-by-")) return false;
                // Category lists (buddhism, architecture, mystery-crime) were
                // excluded here as "not topic lists". They now render as
                // "Best X Books" and answer the same shape of query, and
                // excluding them left detail pages showing one related link
                // where six were requested.
                return true;
              })
              // Raw shared-book count rewards size: a 4,000-book catch-all
              // shares more with everything than a tight genre list does, so
              // "adult" and "teen-young" surfaced as related to philosophy.
              // Dividing by sqrt(book_count) asks how much of the overlap is
              // distinctive rather than incidental.
              .map((c) => {
                const shared = counts.get(c.id) || 0;
                const bc = c.book_count && c.book_count > 0 ? c.book_count : 1e9;
                return { c, score: shared / Math.sqrt(bc), shared, bc };
              })
              .sort((a, b) => {
                if (a.score !== b.score) return b.score - a.score;
                return a.bc - b.bc;
              })
              .map((x) => x.c);
          }
        }
      }
      return [...tokenPick, ...coRanked].slice(0, limit);
    }

    // Non-topic lists (categories, broad parents, meta).
    //
    // These used to get "the globally largest best-* lists", which meant all
    // 46 category pages rendered the SAME six related links regardless of
    // subject — Buddhism and Mystery & Crime pointed at an identical set.
    // Co-membership gives each page its own neighbourhood; the global list
    // stays only as a last resort for lists with no book overlap at all.
    const { data: myLinks } = await supa
      .from("book_lists")
      .select("book_id")
      .eq("list_id", listId)
      .limit(100);
    const myBookIds = (myLinks || [])
      .map((r: { book_id: string | null }) => r.book_id)
      .filter((x): x is string => !!x);

    if (myBookIds.length > 0) {
      const { data: coLinks } = await supa
        .from("book_lists")
        .select("list_id")
        .in("book_id", myBookIds)
        .neq("list_id", listId)
        .limit(5000);
      const counts = new Map<string, number>();
      for (const r of (coLinks || []) as Array<{ list_id: string }>) {
        if (r.list_id) counts.set(r.list_id, (counts.get(r.list_id) || 0) + 1);
      }
      if (counts.size > 0) {
        const { data: cands } = await supa
          .from("lists")
          .select("*")
          .in("id", Array.from(counts.keys()))
          .or(LIST_LINKABLE_OR)
          .not("slug", "is", null)
          .neq("slug", "");
        const BROAD2 = new Set(BROAD_CATEGORY_SLUGS);
        const ranked = ((cands || []) as BookList[])
          .filter((c) => {
            const cs = (c.slug || "").toLowerCase();
            if (cs === "most-recommended-books") return false;
            if (BROAD2.has(cs)) return false;
            if (cs.startsWith("books-recommended-by-")) return false;
            return true;
          })
          .map((c) => {
            const shared = counts.get(c.id) || 0;
            const bc = c.book_count && c.book_count > 0 ? c.book_count : 1e9;
            return { c, score: shared / Math.sqrt(bc), bc };
          })
          .sort((a, b) => (a.score !== b.score ? b.score - a.score : a.bc - b.bc))
          .map((x) => x.c);
        if (ranked.length > 0) return ranked.slice(0, limit);
      }
    }

    const { data: fallback } = await supa
      .from("lists")
      .select("*")
      .like("slug", "best-%")
      .neq("id", listId)
      .or(LIST_LINKABLE_OR)
      .order("book_count", { ascending: false })
      .limit(limit);
    return fallback || [];
  } catch (e) {
    logQueryError("getRelatedLists", e);
    return [];
  }
}

// --- Series ---

// Every public series surface below is limited to indexable (published) rows.
// The table holds ~3,500 unpublished draft series; before this filter the
// /series index, the homepage cards, llms.txt and every series page's
// "related" block drew from all of them ordered by book_count, so the index
// linked to drafts and none of the smaller published series (65 of 68 had no
// inbound link from any page). `total` is also the real row count now — it
// used to be the page length, which meant pagination could never appear.
export async function getSeriesPaginated(
  page = 1,
  pageSize = 24
): Promise<PaginatedResult<Series>> {
  try {
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;

    const { data, count, error } = await getSupabase()
      .from("series")
      .select("*", { count: "exact" })
      .in("index_status", BOOK_INDEXABLE_STATUSES)
      .order("book_count", { ascending: false })
      .order("slug", { ascending: true })
      .range(from, to);

    if (error) { logQueryError("getSeriesPaginated", error); return { data: [], total: 0, page, pageSize }; }
    return { data: data || [], total: count ?? (data || []).length, page, pageSize };
  } catch (e) {
    logQueryError("getSeriesPaginated", e);
    return { data: [], total: 0, page, pageSize };
  }
}

export async function getFeaturedSeries(count = 3): Promise<Series[]> {
  try {
    const { data, error } = await getSupabase()
      .from("series")
      .select("*")
      .in("index_status", BOOK_INDEXABLE_STATUSES)
      .order("book_count", { ascending: false })
      .limit(count);

    if (error) { logQueryError("getFeaturedSeries", error); return []; }
    return data || [];
  } catch (e) {
    logQueryError("getFeaturedSeries", e);
    return [];
  }
}

export async function getSeriesBySlug(slug: string): Promise<Series | null> {
  try {
    return await fetchSeriesBySlug(slug);
  } catch (e) {
    logQueryError("getSeriesBySlug", e);
    return null;
  }
}

// Related series — other PUBLISHED series.
//
// Previously the six biggest series in the whole table (mostly unpublished
// drafts) appeared on every series page, so the block was identical sitewide
// and linked to noindex pages. Now each page links to the `limit` published
// series that follow it in slug order, wrapping around. That gives every
// published series exactly `limit` inbound links and a different neighbourhood
// per page. It is a link-distribution rule, not a topical one — there is no
// genre data on series rows to rank by.
export async function getRelatedSeries(seriesId: string, limit = 6): Promise<Series[]> {
  try {
    const supa = getSupabase();
    const { data: all, error: allErr } = await supa
      .from("series")
      .select("id, slug")
      .in("index_status", BOOK_INDEXABLE_STATUSES)
      .order("slug", { ascending: true })
      .limit(2000);
    if (allErr) { logQueryError("getRelatedSeries[ids]", allErr); return []; }

    const ring = (all || []) as Array<{ id: string; slug: string }>;
    if (ring.length <= 1) return [];
    const selfIdx = ring.findIndex((r) => r.id === seriesId);
    const n = Math.min(limit, ring.length - (selfIdx >= 0 ? 1 : 0));
    const ids: string[] = [];
    // An unpublished series (selfIdx -1) starts the ring at the beginning.
    for (let step = 1, i = selfIdx; ids.length < n && step <= ring.length; step++) {
      i = (i + 1) % ring.length;
      if (ring[i].id !== seriesId) ids.push(ring[i].id);
    }
    if (ids.length === 0) return [];

    const { data, error } = await supa.from("series").select("*").in("id", ids);
    if (error) { logQueryError("getRelatedSeries", error); return []; }
    const byId = new Map((data || []).map((s: Series) => [s.id, s]));
    return ids.map((id) => byId.get(id)).filter((s): s is Series => !!s);
  } catch (e) {
    logQueryError("getRelatedSeries", e);
    return [];
  }
}

// Books in a series (via book_series junction table)
export async function getBooksForSeriesDetail(seriesId: string): Promise<Book[]> {
  try {
    const { data: rows, error } = await getSupabase()
      .from("book_series")
      .select("position, books(*)")
      .eq("series_id", seriesId)
      .order("position", { ascending: true });

    if (error) { logQueryError("getBooksForSeriesDetail", error); return []; }
    return (rows || []).map((r: { books: unknown }) => r.books as Book).filter((b: Book) => b != null && b.id);
  } catch (e) {
    logQueryError("getBooksForSeriesDetail", e);
    return [];
  }
}

// --- Recommendation Proof (via book_recommendations) ---

export async function getRecommendersForBook(
  bookId: string,
  limit = 10
): Promise<Person[]> {
  try {
    const { data: rows, error } = await getSupabase()
      .from("book_recommendations")
      .select("people(*)")
      .eq("book_id", bookId)
      .order("confidence_score", { ascending: false })
      .limit(limit);

    if (error) { logQueryError("getRecommendersForBook", error); return []; }
    return (rows || []).map((r: { people: unknown }) => r.people as Person).filter((p: Person) => p != null && p.id);
  } catch (e) {
    logQueryError("getRecommendersForBook", e);
    return [];
  }
}

export async function getRecommendationProof(
  bookId: string,
  limit = 10
): Promise<RecommendationProof[]> {
  try {
    const { data: rows, error } = await getSupabase()
      .from("book_recommendations")
      .select("source_url, source_name, quote, confidence_score, people(*)")
      .eq("book_id", bookId)
      .order("confidence_score", { ascending: false })
      .limit(limit);

    if (error) { logQueryError("getRecommendationProof", error); return []; }
    return (rows || []).map(
      (r: {
        source_url: string | null;
        source_name: string | null;
        quote: string | null;
        confidence_score: number | null;
        people: unknown;
      }) => ({
        person: normalizePerson(r.people as Person),
        source_url: r.source_url,
        source_name: r.source_name,
        quote: r.quote,
        confidence_score: r.confidence_score,
      })
    ).filter((p: RecommendationProof) =>
      // Existing null-/missing-id guards from the previous shape:
      p.person != null && p.person.id &&
      // Launch-safety filter: drop single-token-name persons with no
      // profile signals so the "Recommendation Signals" drawer matches
      // the face grid + /people hub hygiene. Same structural predicate
      // (isProfilelessSurnameAlias) used in getBookRecommenders and the
      // /people hub. Direct /people/<slug> pages stay reachable; only
      // proof-drawer inclusion is suppressed.
      !isProfilelessSurnameAlias({
        name: p.person.name,
        role: p.person.role,
        bio: p.person.bio,
        avatar_url: p.person.avatar_url,
      })
    );
  } catch (e) {
    logQueryError("getRecommendationProof", e);
    return [];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Phase-3 / Phase-4 social-proof helpers: book-level recommender summaries
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One recommender of a single book, with the proof context attached. Returned
 * by getBookRecommenders for the book-detail "Recommended by notable people"
 * grid. Filtered upstream to drop alias-with-no-data and undefined slugs.
 */
export interface BookRecommenderSummary {
  person_slug: string;
  person_name: string;
  avatar_url: string | null;
  role: string | null;
  bio: string | null;
  source_url: string | null;
  quote: string | null;
  confidence_score: number | null;
  /** The recommender's own X/Twitter handle, when known (see Person.twitter_handle). */
  twitter_handle?: string | null;
}

/**
 * Up to `limit` distinct people who have recommended this book.
 *
 * Sorts by recommender-profile completeness (avatar / role / bio) then by name.
 * Drops invalid slugs ("undefined", "null", empty), drops null people rows
 * (failed FK joins), and dedupes on slug. One PostgREST round trip with an
 * embedded people(*) and an overfetch of 60 rows to allow the JS dedupe to
 * find 12 unique faces even when a single recommender appears multiple times
 * for the same book.
 */
export async function getBookRecommenders(
  bookId: string,
  limit = 12
): Promise<BookRecommenderSummary[]> {
  if (!bookId) return [];
  try {
    const supa = getSupabase();
    // Step 1: rec rows joined with the recommender. Order by confidence so
    // the strongest proofs surface first; overfetch to allow dedupe.
    const { data, error } = await supa
      .from("book_recommendations")
      .select("source_url, quote, confidence_score, people(id, slug, name, avatar_url, role, bio, twitter_handle)")
      .eq("book_id", bookId)
      .order("confidence_score", { ascending: false, nullsFirst: false })
      .limit(60);
    if (error) {
      logQueryError("getBookRecommenders", error);
      return [];
    }
    type Row = {
      source_url: string | null;
      quote: string | null;
      confidence_score: number | null;
      // Supabase TS infers many-to-one embeds as an array; at runtime it is a
      // single object. Cast through `unknown` (mirrors getRecommendationProof
      // above) and narrow inline.
      people:
        | { id: string | null; slug: string | null; name: string | null; avatar_url: string | null; role: string | null; bio: string | null; twitter_handle: string | null }
        | null;
    };
    const seen = new Set<string>();
    type Buffered = BookRecommenderSummary & { _person_id: string };
    const buffered: Buffered[] = [];
    for (const r of (data || []) as unknown as Row[]) {
      const p = r.people;
      if (!p) continue;
      const pid = (p.id || "").trim();
      const slug = (p.slug || "").trim();
      const name = repairEncoding(p.name);
      if (!pid) continue;
      if (!slug || slug === "undefined" || slug === "null") continue;
      if (!name) continue;
      if (seen.has(slug)) continue;
      // Launch-safety filter: drop single-token-name persons with no
      // profile signals (e.g. bare `hitchens` / `brand` / `watson`). These
      // rows aggregated content from many recommenders sharing a surname
      // and would otherwise outrank the canonical full-name person on raw
      // recommendation count. Direct /people/<slug> pages stay reachable;
      // only face-grid inclusion is suppressed.
      if (isProfilelessSurnameAlias({ name, role: p.role, bio: p.bio, avatar_url: p.avatar_url })) continue;
      seen.add(slug);
      buffered.push({
        _person_id: pid,
        person_slug: slug,
        person_name: name,
        avatar_url: p.avatar_url,
        role: p.role,
        bio: p.bio,
        source_url: r.source_url,
        quote: r.quote,
        confidence_score: r.confidence_score,
        twitter_handle: p.twitter_handle,
      });
    }
    // Step 2: person-wide recommendation counts for the unique people above.
    // One additional round trip; provides the "more recommenders win" signal
    // that distinguishes well-known canonicals (Bill Gates, Naval Ravikant)
    // from a long tail of low-activity recommenders sharing the same
    // confidence band.
    const recCount = new Map<string, number>();
    const ids = buffered.map((b) => b._person_id);
    if (ids.length > 0) {
      const { data: counts, error: cErr } = await supa
        .from("people")
        .select("id, recs:book_recommendations(count)")
        .in("id", ids);
      if (cErr) {
        logQueryError("getBookRecommenders[recCounts]", cErr);
      } else {
        type RC = { id: string; recs: Array<{ count: number | null }> | null };
        for (const row of (counts || []) as unknown as RC[]) {
          const c = Array.isArray(row.recs) && row.recs[0] && typeof row.recs[0].count === "number" ? row.recs[0].count : 0;
          recCount.set(row.id, c);
        }
      }
    }
    // Sort order tuned for the "Recommended by notable people" section:
    //   1. person-wide recommendation count DESC (well-known canonicals first)
    //   2. profile completeness DESC (avatar/role/bio present)
    //   3. multi-token names (full-name canonicals) before single-token aliases
    //      — this deprioritises unmerged surname-only records like
    //      mauboussin / o-shaughnessy / rabois / weinstein while still showing
    //      them at the bottom of the list
    //   4. name asc for stable ordering
    buffered.sort((a, b) => {
      const ra = recCount.get(a._person_id) || 0;
      const rb = recCount.get(b._person_id) || 0;
      if (ra !== rb) return rb - ra;
      const sa = (a.avatar_url ? 4 : 0) + (a.role ? 2 : 0) + (a.bio ? 1 : 0);
      const sb = (b.avatar_url ? 4 : 0) + (b.role ? 2 : 0) + (b.bio ? 1 : 0);
      if (sa !== sb) return sb - sa;
      const ma = a.person_name.includes(" ");
      const mb = b.person_name.includes(" ");
      if (ma !== mb) return ma ? -1 : 1;
      return a.person_name.localeCompare(b.person_name);
    });
    return buffered.slice(0, limit).map(({ _person_id: _id, ...rest }) => rest);
  } catch (e) {
    logQueryError("getBookRecommenders", e);
    return [];
  }
}

/**
 * A recommender face for a book card: just enough to draw an avatar and name
 * one person. No links, no quotes; the book page carries the evidence.
 */
export interface CardRecommender {
  slug: string;
  name: string;
  /** Small copy of the portrait (see commonsThumb), the first one to try. */
  avatar: string;
  /** The stored portrait URL, tried if `avatar` fails to load. */
  avatarFull?: string;
}

/**
 * Up to `perBook` recommenders with a usable portrait for each of the given
 * books, in ONE query (never one per card). Fail-soft by design: any error
 * returns what it has (usually {}), so cards simply render without faces.
 * This mirrors the filters of getBookRecommenders (no placeholder aliases, no
 * duplicate people) but skips its second round trip for person-wide counts.
 *
 * Callers pass a small id list (a page's worth of cards, not a whole index).
 */
async function fetchCardRecommenders(bookIds: string[], perBook: number): Promise<Record<string, CardRecommender[]>> {
  const out: Record<string, CardRecommender[]> = {};
  if (bookIds.length === 0) return out;
  try {
    const { data, error } = await getSupabase()
      .from("book_recommendations")
      .select("book_id, confidence_score, people(slug, name, avatar_url, role, bio)")
      .in("book_id", bookIds)
      .order("confidence_score", { ascending: false, nullsFirst: false })
      .limit(Math.min(1000, bookIds.length * 100));
    if (error) {
      logQueryError("fetchCardRecommenders", error);
      return out;
    }
    type Row = {
      book_id: string | null;
      people: { slug: string | null; name: string | null; avatar_url: string | null; role: string | null; bio: string | null } | null;
    };
    const seen = new Map<string, Set<string>>();
    for (const r of (data || []) as unknown as Row[]) {
      const p = r.people;
      if (!r.book_id || !p) continue;
      const slug = (p.slug || "").trim();
      const name = repairEncoding(p.name);
      const avatar = (p.avatar_url || "").trim();
      if (!slug || slug === "undefined" || slug === "null" || !name) continue;
      // Faces only: a card of initials says less than the count already does.
      if (!/^https?:\/\//i.test(avatar)) continue;
      if (isProfilelessSurnameAlias({ name, role: p.role, bio: p.bio, avatar_url: p.avatar_url })) continue;
      const have = out[r.book_id] || (out[r.book_id] = []);
      const dedupe = seen.get(r.book_id) || seen.set(r.book_id, new Set()).get(r.book_id)!;
      if (have.length >= perBook || dedupe.has(slug)) continue;
      dedupe.add(slug);
      // A 24px circle does not need a multi-hundred-KB Commons original.
      // `avatar` is the small copy; `avatarFull` is the stored URL, which the
      // card falls back to if the small copy does not load.
      have.push({ slug, name, avatar: commonsThumb(avatar), avatarFull: avatar });
    }
  } catch (e) {
    logQueryError("fetchCardRecommenders", e);
  }
  return out;
}

export const getCardRecommendersCached = (bookIds: string[], perBook = 3) =>
  cachedRead(() => fetchCardRecommenders(bookIds, perBook), ["card-recommenders", String(perBook), ...[...bookIds].sort()], {
    revalidate: 3600,
    tags: ["books", "recommenders"],
  })();

// Phase-4 BookCard recommender row (getBookRecommenderSummaries + the
// BookRecommenderName / BookRecommenderCardSummary types) was removed here
// because the additional Supabase round-trips per /books request correlated
// with a cold-start empty-state regression (5-9 of 30 hammer attempts
// returned the "No books found" fallback after Phase 4 shipped). The Phase-3
// detail-page section (getBookRecommenders above) is unaffected and remains
// in place — it runs once per book detail render and has not shown any
// stability impact.

/**
 * Returns book→list memberships ranked for "Appears In":
 *   topic lists (best-*) first, then narrow lists, then meta, then broad parents;
 *   within each tier, smaller book_count and lower membership rank win.
 *
 * Two-step fetch so it works regardless of PostgREST embed quirks. Fetches up to 200
 * memberships, picks the top `limit` after ranking.
 */
export async function getListsForBook(bookId: string, limit = 8): Promise<BookList[]> {
  try {
    const supa = getSupabase();
    const { data: links, error: linkErr } = await supa
      .from("book_lists")
      .select("list_id, rank")
      .eq("book_id", bookId)
      .limit(200);
    if (linkErr) { logQueryError("getListsForBook[links]", linkErr); return []; }
    const rows = (links || []) as Array<{ list_id: string | null; rank: number | null }>;
    const ids = rows.map(r => r.list_id).filter((x): x is string => !!x);
    if (ids.length === 0) return [];

    // Public-discovery filter: book-detail "Appears In" must not surface
    // draft/concat lists. Same predicate as listing/search helpers — canonical
    // broad categories (which are also `draft`) remain visible.
    const { data: lists, error: listErr } = await supa
      .from("lists")
      .select("*")
      .in("id", ids)
      .or(LIST_LINKABLE_OR)
      .not("slug", "is", null)
      .neq("slug", "");
    if (listErr) { logQueryError("getListsForBook[lists]", listErr); return []; }
    const rankByListId = new Map<string, number | null>();
    for (const r of rows) if (r.list_id) rankByListId.set(r.list_id, r.rank);

    // Rank tiers locally — best-* first, broad parents last.
    const BROAD = new Set(BROAD_CATEGORY_SLUGS);
    const META = "most-recommended-books";
    const tier = (s: string): number => {
      const slug = (s || "").toLowerCase();
      if (slug.startsWith("best-")) return 1;
      if (slug === META) return 3;
      if (BROAD.has(slug)) return 4;
      return 2;
    };
    const ranked = ((lists || []) as BookList[])
      .filter(l => l && l.id)
      .map(l => ({
        l,
        t: tier(l.slug),
        bc: (typeof l.book_count === "number" && l.book_count > 0) ? l.book_count : 1e9,
        r: rankByListId.get(l.id) ?? 1e9,
      }))
      .sort((a, b) => {
        if (a.t !== b.t) return a.t - b.t;
        if (a.bc !== b.bc) return a.bc - b.bc;
        return (a.r as number) - (b.r as number);
      })
      .slice(0, limit)
      .map(x => x.l);
    return ranked;
  } catch (e) {
    logQueryError("getListsForBook", e);
    return [];
  }
}

// --- Slug → ID helpers ---
export async function getPersonIdBySlug(slug: string): Promise<string | null> {
  try {
    const { data, error } = await getSupabase()
      .from("people")
      .select("id")
      .eq("slug", slug)
      .single();

    if (error || !data) { logQueryError("getPersonIdBySlug", error); return null; }
    return data.id;
  } catch (e) {
    logQueryError("getPersonIdBySlug", e);
    return null;
  }
}

export async function getSeriesIdBySlug(slug: string): Promise<string | null> {
  try {
    const { data, error } = await getSupabase()
      .from("series")
      .select("id")
      .eq("slug", slug)
      .single();

    if (error || !data) { logQueryError("getSeriesIdBySlug", error); return null; }
    return data.id;
  } catch (e) {
    logQueryError("getSeriesIdBySlug", e);
    return null;
  }
}

// --- Data quality diagnostics (admin/internal use) ---

export async function getBooksWithSuspiciousDescriptions(limit = 20): Promise<Book[]> {
  try {
    const { data, error } = await getSupabase()
      .from("books")
      .select("*")
      .or("description.ilike.%goodreads%,description.ilike.%tanggal terbit%,description.ilike.%informasi lainnya%")
      .order("recommendation_count", { ascending: false })
      .limit(limit);

    if (error) { logQueryError("getBooksWithSuspiciousDescriptions", error); return []; }
    return data || [];
  } catch (e) {
    logQueryError("getBooksWithSuspiciousDescriptions", e);
    return [];
  }
}

export async function getBooksWithMissingCover(limit = 20): Promise<Book[]> {
  try {
    const { data, error } = await getSupabase()
      .from("books")
      .select("*")
      .or("cover_image_url.is.null,cover_image_url.eq.")
      .order("recommendation_count", { ascending: false })
      .limit(limit);

    if (error) { logQueryError("getBooksWithMissingCover", error); return []; }
    return data || [];
  } catch (e) {
    logQueryError("getBooksWithMissingCover", e);
    return [];
  }
}

export async function getBooksWithInvalidRating(limit = 20): Promise<Book[]> {
  try {
    const { data, error } = await getSupabase()
      .from("books")
      .select("*")
      .or("rating.lt.1,rating.gt.5,rating.is.null")
      .order("recommendation_count", { ascending: false })
      .limit(limit);

    if (error) { logQueryError("getBooksWithInvalidRating", error); return []; }
    return data || [];
  } catch (e) {
    logQueryError("getBooksWithInvalidRating", e);
    return [];
  }
}

export async function getBooksMissingDescription(limit = 20): Promise<Book[]> {
  try {
    const { data, error } = await getSupabase()
      .from("books")
      .select("*")
      .is("description", null)
      .order("recommendation_count", { ascending: false })
      .limit(limit);

    if (error) { logQueryError("getBooksMissingDescription", error); return []; }
    return data || [];
  } catch (e) {
    logQueryError("getBooksMissingDescription", e);
    return [];
  }
}

export async function getHighRecBooksWithQualityIssues(limit = 20): Promise<Book[]> {
  try {
    // Books with recommendation_count > 0 but missing cover or short description
    const { data, error } = await getSupabase()
      .from("books")
      .select("*")
      .order("recommendation_count", { ascending: false })
      .limit(200);

    if (error) { logQueryError("getHighRecBooksWithQualityIssues", error); return []; }
    // Filter client-side for missing cover or suspicious description
    const filtered = (data || []).filter((b: Book) => {
      const noCover = !b.cover_image_url || b.cover_image_url.trim() === "";
      const shortDesc = !b.description || b.description.trim().length < 80;
      return noCover || shortDesc;
    });
    return filtered.slice(0, limit);
  } catch (e) {
    logQueryError("getHighRecBooksWithQualityIssues", e);
    return [];
  }
}

export async function searchBooks(q: string, limit = 8): Promise<Book[]> {
  if (!q || q.length < 2) return [];
  try {
    const pattern = `%${q}%`;
    // FIX: production has `author_name`, not `author`. The previous `author.ilike`
    // OR-clause referenced a non-existent column, causing PostgREST to return
    // `column books.author does not exist` (42703) and the catch path to return [].
    const { data, error } = await getSupabase()
      .from("books")
      .select("*")
      .or(`title.ilike.${pattern},author_name.ilike.${pattern}`)
      .order("recommendation_count", { ascending: false, nullsFirst: false })
      .limit(limit);

    if (error) { logQueryError("searchBooks", error); return []; }
    return normalizeBookRows((data || []) as Book[]);
  } catch (e) {
    logQueryError("searchBooks", e);
    return [];
  }
}

/**
 * Paginated title/author search used by /books?q=...
 *
 * Two fixes vs the previous version:
 *   1) Filter column is `author_name` (real DB column), not `author` — that 42703
 *      error was the entire reason "/books?q=atomic" returned "No matching books".
 *   2) `count: 'estimated'` instead of `'exact'`. Exact count forces Postgres to
 *      scan every matching row to give a precise total; on a 99k-row table with
 *      ilike substring patterns this consistently breached the 8s statement
 *      timeout (verified via direct probe: `or(...).ilike` + `count:'exact'`
 *      → 57014 statement timeout). Estimated uses the planner's stats — fast
 *      and accurate enough for "Showing N of ~M" UX.
 */
export async function searchBooksPaginated(
  q: string,
  page = 1,
  pageSize = 48,
  sort: "recommendation_count" | "rating" | "title" = "recommendation_count"
): Promise<PaginatedResult<Book>> {
  if (!q || q.length < 2) return { data: [], total: 0, page, pageSize };
  try {
    const pattern = `%${q}%`;
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    const col = sort === "title" ? "title" : sort;
    const asc = sort === "title";

    const { data, count, error } = await getSupabase()
      .from("books")
      .select(BOOK_CARD_COLUMNS, { count: "estimated" })
      .or(`title.ilike.${pattern},author_name.ilike.${pattern}`)
      .order(col, { ascending: asc, nullsFirst: false })
      .range(from, to);

    if (error) { logQueryError("searchBooksPaginated", error); return { data: [], total: 0, page, pageSize }; }
    return { data: normalizeBookRows((data || []) as Book[]), total: count || 0, page, pageSize };
  } catch (e) {
    logQueryError("searchBooksPaginated", e);
    return { data: [], total: 0, page, pageSize };
  }
}

/**
 * Paginated category browse driven by a list slug. Used by /books?category=...
 *
 * Why the two-step pattern instead of `book_lists!inner(books(*))` with an
 * embedded sort: PostgREST's `order(..., { foreignTable: 'books' })` only
 * orders the embedded representation, not the parent `book_lists` row slice.
 * Production probe on the Fiction list confirmed this: rec=13 (Republic)
 * appeared after rec=5 with the embedded sort. So we resolve list_id, fetch
 * ALL membership book_ids, fetch those books in URL-safe chunks, sort
 * client-side by the requested criterion, and return the requested page.
 *
 * Bounded at 10,000 member books — the largest current category (Nonfiction
 * ~7800) fits comfortably; the cap is defensive against future runaway lists.
 *
 * TODO: this is a defensive cap, NOT real pagination. Replace with true DB-side
 * pagination once we have an indexed `books.category_slug[]` column (or a
 * materialized `category_books` view ordered by recommendation_count) so that
 * a category with >10k members can be paginated without enumerating every
 * member row per page load. Right now broad categories load all member ids on
 * every page hit and sort in JS — fine at current scale, not at 10×.
 */
export async function getBooksByListSlugPaginated(
  listSlug: string,
  page = 1,
  pageSize = 48,
  sort: "recommendation_count" | "rating" | "title" = "recommendation_count"
): Promise<PaginatedResult<Book>> {
  try {
    const supa = getSupabase();

    // Resolve slug → id.
    const { data: list, error: listErr } = await supa
      .from("lists")
      .select("id, book_count")
      .eq("slug", listSlug)
      .single();
    if (listErr || !list) {
      logQueryError("getBooksByListSlugPaginated[list]", listErr);
      return { data: [], total: 0, page, pageSize };
    }

    // Step 1: paginate ALL membership book_ids.
    // TODO(perf): HARD_CAP exists because we have no indexed category column on
    // `books` today — for now we always materialize every member id in JS to do
    // proper sorting. When `books.category_slug[]` (or equivalent index) lands,
    // delete this loop and slice the page directly in Postgres.
    const allBookIds: string[] = [];
    let offset = 0;
    const linkPageSize = 1000;
    const HARD_CAP = 10000;
    while (true) {
      const { data, error } = await supa
        .from("book_lists")
        .select("book_id")
        .eq("list_id", list.id)
        .range(offset, offset + linkPageSize - 1);
      if (error) { logQueryError(`getBooksByListSlugPaginated[links offset=${offset}]`, error); break; }
      if (!data || data.length === 0) break;
      for (const r of data as Array<{ book_id: string | null }>) {
        if (r.book_id) allBookIds.push(r.book_id);
      }
      if (data.length < linkPageSize) break;
      offset += data.length;
      if (allBookIds.length >= HARD_CAP) break;
    }
    if (allBookIds.length === 0) return { data: [], total: 0, page, pageSize };

    // Step 2: fetch books in URL-safe id chunks.
    const allBooks: Book[] = [];
    const chunkSize = 200;
    for (let i = 0; i < allBookIds.length; i += chunkSize) {
      const chunk = allBookIds.slice(i, i + chunkSize);
      const { data, error } = await supa.from("books").select("*").in("id", chunk);
      if (error) {
        logQueryError(`getBooksByListSlugPaginated[books chunk=${i / chunkSize}]`, error);
        continue;
      }
      if (data) allBooks.push(...(data as Book[]));
    }

    // Step 3: sort client-side by requested criterion (tiebreaks chosen to keep
    // results stable across paginations).
    allBooks.sort((a, b) => {
      if (sort === "title") {
        return (a.title || "").localeCompare(b.title || "");
      }
      if (sort === "rating") {
        const dr = (b.rating || 0) - (a.rating || 0);
        if (dr !== 0) return dr;
        return (b.recommendation_count || 0) - (a.recommendation_count || 0);
      }
      // recommendation_count (default)
      const drc = (b.recommendation_count || 0) - (a.recommendation_count || 0);
      if (drc !== 0) return drc;
      return (b.rating || 0) - (a.rating || 0);
    });

    // Step 4: paginate sorted result.
    const total = allBooks.length;
    const from = (page - 1) * pageSize;
    const to = from + pageSize;
    return { data: normalizeBookRows(allBooks.slice(from, to)), total, page, pageSize };
  } catch (e) {
    logQueryError("getBooksByListSlugPaginated", e);
    return { data: [], total: 0, page, pageSize };
  }
}

export async function searchPeople(q: string, limit = 8): Promise<Person[]> {
  if (!q || q.length < 2) return [];
  try {
    const pattern = `%${q}%`;
    const { data, error } = await getSupabase()
      .from("people")
      .select("*")
      .or(`name.ilike.${pattern},role.ilike.${pattern}`)
      .order("quality_score", { ascending: false })
      .limit(limit);

    if (error) { logQueryError("searchPeople", error); return []; }
    return data || [];
  } catch (e) {
    logQueryError("searchPeople", e);
    return [];
  }
}

export async function searchLists(q: string, limit = 8): Promise<BookList[]> {
  if (!q || q.length < 2) return [];
  try {
    const pattern = `%${q}%`;
    // Public-discovery filter applied client-side after the title/description
    // text-match query — PostgREST's single-`.or()` per builder makes chaining
    // a second `.or(LIST_PUBLIC_OR)` ambiguous, so we overfetch (×6) and
    // filter resolved rows in JS before slicing to `limit`. Same predicate
    // as LIST_PUBLIC_OR: non-draft OR canonical broad category, plus
    // non-empty slug.
    const broad = new Set(BROAD_CATEGORY_SLUGS);
    const fetchLimit = Math.max(limit * 6, 24);
    const { data, error } = await getSupabase()
      .from("lists")
      .select("*")
      .or(`title.ilike.${pattern},description.ilike.${pattern}`)
      .order("book_count", { ascending: false })
      .limit(fetchLimit);

    if (error) { logQueryError("searchLists", error); return []; }
    const filtered = (data || []).filter((l: BookList) => {
      const slug = (l.slug || "").trim();
      if (!slug) return false;
      if (l.index_status !== "draft") return true;
      return broad.has(slug);
    });
    return filtered.slice(0, limit);
  } catch (e) {
    logQueryError("searchLists", e);
    return [];
  }
}

export async function searchSeries(q: string, limit = 8): Promise<Series[]> {
  if (!q || q.length < 2) return [];
  try {
    const pattern = `%${q}%`;
    const { data, error } = await getSupabase()
      .from("series")
      .select("*")
      .or(`title.ilike.${pattern},description.ilike.${pattern}`)
      .order("book_count", { ascending: false })
      .limit(limit);

    if (error) { logQueryError("searchSeries", error); return []; }
    return data || [];
  } catch (e) {
    logQueryError("searchSeries", e);
    return [];
  }
}

export function slugify(text: string): string {
  if (!text) return "";
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "") // remove special characters
    .replace(/[\s-]+/g, "-")      // collapse spaces/hyphens
    .replace(/^-+|-+$/g, "");      // trim trailing hyphens
}

export async function getBooksByAuthorSlug(
  slug: string,
  limit = 48
): Promise<{ authorName: string; books: Book[] } | null> {
  try {
    const supa = getSupabase();

    // Step 1: Slug-collision check — how many distinct display names map to
    // this slug among eligible draft books? Filtered on the indexed
    // author_catalog_slug column (migrations/002), so this is a small,
    // fast lookup rather than a full-table scan.
    const { data: nameRows, error: nameErr } = await supa
      .from("books")
      .select("author_name")
      .eq("author_catalog_slug", slug)
      .in("ai_quality_status", ["draft", "approved"])
      .not("author_name", "is", null)
      .neq("author_name", "")
      .not("cover_image_url", "is", null)
      .neq("cover_image_url", "")
      .not("slug", "is", null)
      .neq("slug", "")
      .not("title", "is", null)
      .neq("title", "")
      .limit(500);

    if (nameErr) {
      logQueryError("getBooksByAuthorSlug.names", nameErr);
      return null;
    }

    const matchingNames = Array.from(
      new Set((nameRows || []).map(r => r.author_name).filter((x): x is string => !!x))
    );
    if (matchingNames.length === 0) {
      return null; // Author not found or lacks eligible books
    }

    if (matchingNames.length > 1) {
      console.warn(`[author-collision] Slug collision detected for slug: "${slug}". Matching names: ${JSON.stringify(matchingNames)}`);
      return null; // Return null / notFound on collision to protect author name separation
    }

    const primaryName = matchingNames[0];

    // Step 2: Fetch all eligible draft books written by this author, via the
    // same indexed column.
    const { data: books, error: booksErr } = await supa
      .from("books")
      .select("*")
      .eq("author_catalog_slug", slug)
      .in("ai_quality_status", ["draft", "approved"])
      .not("cover_image_url", "is", null)
      .neq("cover_image_url", "")
      .not("slug", "is", null)
      .neq("slug", "")
      .not("title", "is", null)
      .neq("title", "")
      .order("recommendation_count", { ascending: false })
      .limit(limit);

    if (booksErr || !books) {
      logQueryError("getBooksByAuthorSlug.books", booksErr || new Error("No books returned"));
      return null;
    }
    
    if (books.length === 0) {
      return null;
    }
    
    // Step 3: Exclude books linked to series via live DB check
    const { data: seriesLinks, error: seriesErr } = await supa
      .from("book_series")
      .select("book_id")
      .in("book_id", books.map(b => b.id));

    if (seriesErr) {
      logQueryError("getBooksByAuthorSlug.series", seriesErr);
    }

    const seriesIds = new Set((seriesLinks || []).map(s => s.book_id));
    const nonSeriesBooks = books.filter(b => !seriesIds.has(b.id));

    // Step 4: Enforce HTTPS cover image eligibility
    const eligibleBooks = nonSeriesBooks.filter(
      b => b.cover_image_url && b.cover_image_url.startsWith("https://")
    );
    
    if (eligibleBooks.length === 0) {
      return null;
    }
    
    return {
      authorName: primaryName,
      books: normalizeBookRows(eligibleBooks),
    };
  } catch (e) {
    logQueryError("getBooksByAuthorSlug", e);
    return null;
  }
}

export interface AuthorIndexItem {
  authorName: string;
  slug: string;
  eligibleBookCount: number;
  totalRecommendationCount: number;
}

/**
 * Backed by get_author_catalog_index() (migrations/002) — a Postgres
 * function that does the eligibility filter, series exclusion, GROUP BY
 * author, and slug-collision drop server-side in one round trip. This page
 * fundamentally has to aggregate every eligible book by author, so unlike
 * getBooksByAuthorSlug there's no single-row index lookup that avoids the
 * scan entirely; the win is doing that scan-and-group in Postgres instead of
 * paging ~98k rows into Node and grouping them in a Map.
 */
export async function getAuthorCatalogIndex(limit = 100): Promise<AuthorIndexItem[]> {
  try {
    const supa = getSupabase();
    const { data, error } = await supa.rpc("get_author_catalog_index", { p_limit: limit });

    if (error) {
      logQueryError("getAuthorCatalogIndex", error);
      return [];
    }

    return (data || []).map((row: {
      author_name: string;
      author_catalog_slug: string;
      eligible_book_count: number | string;
      total_recommendation_count: number | string;
    }) => ({
      authorName: row.author_name,
      slug: row.author_catalog_slug,
      eligibleBookCount: Number(row.eligible_book_count) || 0,
      totalRecommendationCount: Number(row.total_recommendation_count) || 0,
    }));
  } catch (e) {
    logQueryError("getAuthorCatalogIndex", e);
    return [];
  }
}

/**
 * Both author reads above are now backed by the indexed author_catalog_slug
 * column / RPC (migrations/002) instead of a full-table scan, but they're
 * cached on top of that anyway: these routes are noindex with no
 * crawl-budget stakes, so trading a bit of staleness to also skip the
 * generateMetadata + page double-call for the same slug is a clear win.
 */
export const getBooksByAuthorSlugCached = (slug: string, limit = 48) =>
  cachedRead(() => getBooksByAuthorSlug(slug, limit), ["books-by-author-slug", slug, String(limit)], {
    revalidate: 3600,
    tags: ["books", "authors"],
  })();

export const getAuthorCatalogIndexCached = (limit = 100) =>
  cachedRead(() => getAuthorCatalogIndex(limit), ["author-catalog-index", String(limit)], {
    revalidate: 3600,
    tags: ["books", "authors"],
  })();

/**
 * Recommenders behind a set of books, ranked by how many of them they backed.
 *
 * List pages linked to books and to nothing else — zero list-to-person links
 * anywhere on the site, the mirror of the gap on profiles. A list is
 * *defined* by who recommended its books, so those people belong on the page
 * both as substance and as the internal path a crawler needs to reach
 * profiles that little else points at.
 *
 * Ranked by coverage of THIS list rather than global popularity: a person who
 * recommended nine of these books says more about the list than someone with
 * a big overall count who happened to touch one.
 */
export interface ListRecommender {
  slug: string;
  name: string;
  role: string | null;
  avatar_url: string | null;
  bookCount: number;
}

export async function getRecommendersForBooks(
  bookIds: string[],
  limit = 12,
): Promise<ListRecommender[]> {
  const ids = (bookIds || []).filter(Boolean);
  if (ids.length === 0) return [];
  try {
    const supa = getSupabase();
    const byPerson = new Map<string, ListRecommender>();
    // Chunked to keep the `in` list inside a safe URL length, same as the
    // other book-id fan-outs in this file.
    const chunkSize = 100;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const { data, error } = await supa
        .from("book_recommendations")
        .select("book_id, people(slug, name, avatar_url, role, bio)")
        .in("book_id", ids.slice(i, i + chunkSize));
      if (error) {
        logQueryError(`getRecommendersForBooks[chunk=${i / chunkSize}]`, error);
        continue;
      }
      // PostgREST types an embedded to-one join as an array; the other
      // joins in this file cast through unknown for the same reason.
      type Row = {
        book_id: string | null;
        people: { slug: string | null; name: string | null; avatar_url: string | null; role: string | null; bio: string | null } | null;
      };
      for (const row of (data || []) as unknown as Row[]) {
        const p = row.people;
        if (!p || !p.slug || !p.name) continue;
        const name = repairEncoding(p.name);
        // Same launch-safety predicate the face grids use: drop bare-surname
        // aggregate rows that would outrank the canonical full-name person.
        if (isProfilelessSurnameAlias({ name, role: p.role, bio: p.bio, avatar_url: p.avatar_url })) continue;
        const existing = byPerson.get(p.slug);
        if (existing) existing.bookCount++;
        else
          byPerson.set(p.slug, {
            slug: p.slug,
            name,
            role: repairEncoding(p.role) || null,
            avatar_url: p.avatar_url,
            bookCount: 1,
          });
      }
    }
    return [...byPerson.values()]
      .sort((a, b) => b.bookCount - a.bookCount || a.name.localeCompare(b.name))
      .slice(0, limit);
  } catch (e) {
    logQueryError("getRecommendersForBooks", e);
    return [];
  }
}

/** A published "<name> books in order" page that includes a given book. */
export interface BookSeriesLink {
  slug: string;
  title: string;
  bookCount: number;
}

/**
 * The published series pages a book appears on. Book pages used to find their series through
 * `book.series_slug`, a field the books table does not have, so no book page ever linked to its
 * series. This reads book_series directly. Smallest series first: a book in both "Harry Potter"
 * and "J.K. Rowling" links the more specific page first.
 */
export async function getPublishedSeriesForBook(bookId: string, limit = 2): Promise<BookSeriesLink[]> {
  if (!bookId) return [];
  try {
    const { data, error } = await getSupabase()
      .from("book_series")
      .select("series(slug, title, book_count, index_status)")
      .eq("book_id", bookId)
      .limit(50);
    if (error) { logQueryError("getPublishedSeriesForBook", error); return []; }
    type Row = { series: { slug: string | null; title: string | null; book_count: number | null; index_status: string | null } | null };
    const out: BookSeriesLink[] = [];
    for (const r of (data || []) as unknown as Row[]) {
      const s = r.series;
      if (!s || !s.slug || !s.title || s.index_status !== "published" || !s.slug.endsWith("-books-in-order")) continue;
      out.push({ slug: s.slug, title: s.title, bookCount: s.book_count || 0 });
    }
    return out.sort((a, b) => a.bookCount - b.bookCount || a.slug.localeCompare(b.slug)).slice(0, limit);
  } catch (e) {
    logQueryError("getPublishedSeriesForBook", e);
    return [];
  }
}

export const getPublishedSeriesForBookCached = (bookId: string) =>
  cachedRead(() => getPublishedSeriesForBook(bookId), ["published-series-for-book", bookId], {
    revalidate: 900,
    tags: ["series", "books"],
  })();

/** A published series page that holds some of a given set of books, and how many of them. */
export interface SeriesForBooksLink extends BookSeriesLink {
  matched: number;
}

/**
 * The published series pages that hold some of the given books (the books a list page shows), most
 * matched first, then the smaller (more specific) series. List pages are the site's most-indexed
 * section, and until this no list linked a series page: series were reachable only from other series
 * pages, the /series index, the home page and book pages. Same indexable predicate as the sitemap,
 * so nothing links to a noindex page.
 */
export async function getPublishedSeriesForBooks(bookIds: string[], limit = 8): Promise<SeriesForBooksLink[]> {
  const ids = [...new Set((bookIds || []).filter(Boolean))];
  if (ids.length === 0) return [];
  try {
    const supa = getSupabase();
    type Row = {
      book_id: string;
      series: { slug: string | null; title: string | null; book_count: number | null; index_status: string | null } | null;
    };
    const bySlug = new Map<string, { link: BookSeriesLink; books: Set<string> }>();
    const chunkSize = 100;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const { data, error } = await supa
        .from("book_series")
        .select("book_id, series(slug, title, book_count, index_status)")
        .in("book_id", ids.slice(i, i + chunkSize))
        .limit(5000);
      if (error) { logQueryError("getPublishedSeriesForBooks", error); return []; }
      for (const r of (data || []) as unknown as Row[]) {
        const s = r.series;
        if (!s || !s.slug || !s.title || !BOOK_INDEXABLE_STATUSES.includes(s.index_status || "")) continue;
        let entry = bySlug.get(s.slug);
        if (!entry) {
          entry = { link: { slug: s.slug, title: s.title, bookCount: s.book_count || 0 }, books: new Set() };
          bySlug.set(s.slug, entry);
        }
        entry.books.add(r.book_id);
      }
    }
    return [...bySlug.values()]
      .map(({ link, books }) => ({ ...link, matched: books.size }))
      .sort((a, b) => b.matched - a.matched || a.bookCount - b.bookCount || a.slug.localeCompare(b.slug))
      .slice(0, limit);
  } catch (e) {
    logQueryError("getPublishedSeriesForBooks", e);
    return [];
  }
}

/** Cached per exact set of books: the key hashes every id, not a prefix, so two lists never share an entry. */
export const getPublishedSeriesForBooksCached = (bookIds: string[], limit = 8) => {
  const ids = [...new Set((bookIds || []).filter(Boolean))].sort();
  let h = 5381;
  const joined = ids.join(",");
  for (let i = 0; i < joined.length; i++) h = ((h * 33) ^ joined.charCodeAt(i)) >>> 0;
  return cachedRead(
    () => getPublishedSeriesForBooks(ids, limit),
    ["published-series-for-books", String(limit), String(ids.length), h.toString(36)],
    { revalidate: 900, tags: ["series", "books", "lists"] },
  )();
};

/** A published list that holds some of a series' books, and how many. */
export interface SeriesListLink {
  slug: string;
  title: string;
  matched: number;
}

/** A published person who recommends some of a series' books, and how many. */
export interface SeriesRecommenderLink {
  slug: string;
  name: string;
  role: string | null;
  bookCount: number;
}

/**
 * The published lists and the published people that connect to a series' books. Series pages were the
 * thinnest on the site (17 of 72 under 500 words on 2026-11-23) while these links already existed in the
 * data; showing them adds real, linkable content instead of filler. Only indexable lists (same predicate
 * as "Appears in" on book pages) and published people are returned, so nothing links to a noindex page.
 */
export async function getSeriesConnections(
  bookIds: string[],
  limits: { lists: number; people: number } = { lists: 8, people: 12 },
): Promise<{ lists: SeriesListLink[]; people: SeriesRecommenderLink[] }> {
  const ids = (bookIds || []).filter(Boolean);
  const empty = { lists: [], people: [] };
  if (ids.length === 0) return empty;
  try {
    const supa = getSupabase();
    const chunkSize = 100;

    const matchedByList = new Map<string, Set<string>>();
    const byPerson = new Map<string, SeriesRecommenderLink & { books: Set<string> }>();
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const [links, recs] = await Promise.all([
        supa.from("book_lists").select("list_id, book_id").in("book_id", chunk).limit(5000),
        supa.from("book_recommendations").select("book_id, people(slug, name, avatar_url, role, bio, index_status)").in("book_id", chunk),
      ]);
      if (links.error) logQueryError(`getSeriesConnections[links=${i / chunkSize}]`, links.error);
      for (const r of (links.data || []) as Array<{ list_id: string | null; book_id: string | null }>) {
        if (!r.list_id || !r.book_id) continue;
        if (!matchedByList.has(r.list_id)) matchedByList.set(r.list_id, new Set());
        matchedByList.get(r.list_id)!.add(r.book_id);
      }
      if (recs.error) logQueryError(`getSeriesConnections[recs=${i / chunkSize}]`, recs.error);
      type Row = {
        book_id: string | null;
        people: { slug: string | null; name: string | null; avatar_url: string | null; role: string | null; bio: string | null; index_status: string | null } | null;
      };
      for (const row of (recs.data || []) as unknown as Row[]) {
        const p = row.people;
        if (!row.book_id || !p || !p.slug || !p.name) continue;
        if (!BOOK_INDEXABLE_STATUSES.includes(p.index_status || "")) continue;
        const name = repairEncoding(p.name);
        if (isProfilelessSurnameAlias({ name, role: p.role, bio: p.bio, avatar_url: p.avatar_url })) continue;
        const existing = byPerson.get(p.slug);
        if (existing) existing.books.add(row.book_id);
        else byPerson.set(p.slug, { slug: p.slug, name, role: repairEncoding(p.role) || null, bookCount: 0, books: new Set([row.book_id]) });
      }
    }

    let lists: SeriesListLink[] = [];
    const listIds = [...matchedByList.keys()];
    if (listIds.length > 0) {
      const found: Array<{ id: string; slug: string; title: string | null }> = [];
      for (let i = 0; i < listIds.length; i += chunkSize) {
        const { data, error } = await supa
          .from("lists")
          .select("id, slug, title")
          .in("id", listIds.slice(i, i + chunkSize))
          .or(LIST_LINKABLE_OR)
          .not("slug", "is", null)
          .neq("slug", "");
        if (error) { logQueryError(`getSeriesConnections[lists=${i / chunkSize}]`, error); continue; }
        found.push(...((data || []) as Array<{ id: string; slug: string; title: string | null }>));
      }
      // Specific "best-*" lists first: "Best Thriller Books" says more about a series than a broad parent.
      const tier = (slug: string) => (slug.startsWith("best-") ? 0 : 1);
      lists = found
        .map((l) => ({ slug: l.slug, title: l.title || l.slug, matched: matchedByList.get(l.id)?.size || 0 }))
        .sort((a, b) => b.matched - a.matched || tier(a.slug) - tier(b.slug) || a.slug.localeCompare(b.slug))
        .slice(0, limits.lists);
    }

    const people = [...byPerson.values()]
      .map(({ books, ...p }) => ({ ...p, bookCount: books.size }))
      .sort((a, b) => b.bookCount - a.bookCount || a.name.localeCompare(b.name))
      .slice(0, limits.people);
    return { lists, people };
  } catch (e) {
    logQueryError("getSeriesConnections", e);
    return empty;
  }
}

export const getSeriesConnectionsCached = (seriesId: string, bookIds: string[]) =>
  cachedRead(
    () => getSeriesConnections(bookIds),
    ["series-connections", seriesId, String(bookIds.length)],
    { revalidate: 900, tags: ["series", "lists", "recommendations"] },
  )();

export interface BookRecommenderRef {
  book_id: string;
  slug: string;
  name: string;
  /** Their own words, only when the source ties the quote to this person. */
  quote?: string;
  quoteUrl?: string;
}

/**
 * Who recommended each of the given books: one row per (book, person).
 * Feeds the per-book "Recommended by" line, the counts and the per-person sections on
 * list pages. Same alias filter as getRecommendersForBooks so aggregate rows never get named.
 */
export async function getRecommenderRefsForBooks(bookIds: string[]): Promise<BookRecommenderRef[]> {
  const ids = (bookIds || []).filter(Boolean);
  if (ids.length === 0) return [];
  try {
    const supa = getSupabase();
    const byKey = new Map<string, BookRecommenderRef>();
    // How many people carry the same quote on the same book: more than one means it is misattributed.
    const quoteOwners = new Map<string, Set<string>>();
    const chunkSize = 100;
    const pageSize = 1000;
    for (let i = 0; i < ids.length; i += chunkSize) {
      // Paged: 100 popular books carry more than the 1,000 rows one response holds, and a cut-off
      // response would undercount them.
      for (let offset = 0; ; offset += pageSize) {
        const { data, error } = await supa
          .from("book_recommendations")
          .select("book_id, quote, source_url, source_name, confidence_score, people(slug, name, avatar_url, role, bio, twitter_handle)")
          .in("book_id", ids.slice(i, i + chunkSize))
          .order("id")
          .range(offset, offset + pageSize - 1);
        if (error) {
          logQueryError(`getRecommenderRefsForBooks[chunk=${i / chunkSize}]`, error);
          break;
        }
        type Row = {
          book_id: string | null;
          quote: string | null;
          source_url: string | null;
          source_name: string | null;
          confidence_score: number | null;
          people: { slug: string | null; name: string | null; avatar_url: string | null; role: string | null; bio: string | null; twitter_handle: string | null } | null;
        };
        const rows = (data || []) as unknown as Row[];
        for (const row of rows) {
          const p = row.people;
          if (!row.book_id || !p || !p.slug || !p.name) continue;
          const name = repairEncoding(p.name);
          if (isProfilelessSurnameAlias({ name, role: p.role, bio: p.bio, avatar_url: p.avatar_url })) continue;
          const key = `${row.book_id}|${p.slug}`;
          const ref = byKey.get(key) ?? { book_id: row.book_id, slug: p.slug, name };
          byKey.set(key, ref);
          if (!row.quote) continue;
          const quoteKey = `${row.book_id}|${row.quote.trim()}`;
          quoteOwners.set(quoteKey, (quoteOwners.get(quoteKey) ?? new Set<string>()).add(p.slug));
          if (ref.quote) continue;
          const person = { slug: p.slug, name, twitter_handle: p.twitter_handle };
          if (getProofDisplaySafety(row, person).showQuote && isQuoteTiedToPerson(row, person)) {
            ref.quote = row.quote.trim();
            ref.quoteUrl = parseSourceUrls(row.source_url)[0];
          }
        }
        if (rows.length < pageSize) break;
      }
    }
    const out = [...byKey.values()];
    for (const ref of out) {
      if (!ref.quote) continue;
      if ((quoteOwners.get(`${ref.book_id}|${ref.quote}`)?.size || 0) > 1) {
        delete ref.quote;
        delete ref.quoteUrl;
      } else ref.quote = cleanQuoteText(sanitizeEditorialText(ref.quote));
    }
    return out;
  } catch (e) {
    logQueryError("getRecommenderRefsForBooks", e);
    return [];
  }
}

/** The books a list page may rank: only titles somebody recommended. */
export interface RecommendedListBooks {
  books: Book[];
  refs: BookRecommenderRef[];
  /** All books on the list with at least one recommendation, before `limit`. */
  total: number;
  /** False when a read failed, so callers never judge the list on partial rows. */
  complete: boolean;
}

/**
 * Books on a list that at least one person recommended, most recommended first.
 *
 * On 2026-12-30 half of all list slots (19,972 of 39,518) were books nobody on the site recommends,
 * shown as "best" picks with a publisher blurb and a buy button; 98 of 148 published lists were mostly
 * such padding. They stay in the database but are not ranked. The old reader also took the first 100 books
 * by import rank, so a long list could miss its most recommended titles altogether.
 *
 * `recommendation_count` is replaced by the number of people we can name: the stored column is higher
 * than the recommendation rows for about 1,100 listed books.
 */
export async function getRecommendedBooksForList(listId: string, limit = 100): Promise<RecommendedListBooks> {
  const errorsBefore = queryErrorCount;
  const failed: RecommendedListBooks = { books: [], refs: [], total: 0, complete: false };
  try {
    const supa = getSupabase();
    const members: { id: string; recs: number; rating: number }[] = [];
    const pageSize = 1000;
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await supa
        .from("book_lists")
        .select("book_id, books!inner(recommendation_count, rating)")
        .eq("list_id", listId)
        .gt("books.recommendation_count", 0)
        .order("book_id")
        .range(offset, offset + pageSize - 1);
      if (error) { logQueryError("getRecommendedBooksForList[members]", error); return failed; }
      const rows = (data || []) as unknown as { book_id: string; books: { recommendation_count: number | null; rating: number | null } }[];
      for (const r of rows) members.push({ id: r.book_id, recs: r.books.recommendation_count || 0, rating: Number(r.books.rating) || 0 });
      if (rows.length < pageSize) break;
    }
    members.sort((a, b) => b.recs - a.recs || b.rating - a.rating || a.id.localeCompare(b.id));
    const ids = members.slice(0, limit).map((m) => m.id);
    if (ids.length === 0) return { books: [], refs: [], total: 0, complete: true };

    const [{ data, error }, refs] = await Promise.all([
      supa.from("books").select("*").in("id", ids),
      getRecommenderRefsForBooks(ids),
    ]);
    if (error) { logQueryError("getRecommendedBooksForList[books]", error); return failed; }
    const complete = queryErrorCount === errorsBefore;
    const named = new Map<string, number>();
    for (const r of refs) named.set(r.book_id, (named.get(r.book_id) || 0) + 1);
    const byId = new Map(((data || []) as Book[]).map((b) => [b.id, b]));
    let books = ids.map((id) => byId.get(id)).filter((b): b is Book => !!b);
    if (complete) {
      books = books
        .map((b) => ({ ...b, recommendation_count: named.get(b.id) || 0 }))
        .filter((b) => b.recommendation_count > 0)
        .sort((a, b) => b.recommendation_count - a.recommendation_count);
    }
    return { books: normalizeBookRows(books), refs, total: Math.max(members.length - (ids.length - books.length), 0), complete };
  } catch (e) {
    logQueryError("getRecommendedBooksForList", e);
    return failed;
  }
}

/**
 * Cached wrappers for the expensive detail-page reads.
 *
 * Wrapping every read would let the routes go fully static, but the win that
 * matters is already here: the latency is Supabase round-trips, not React
 * rendering, so caching the queries cuts TTFB whether or not the route stays
 * dynamic. A list page issues one membership query, one books fetch, a
 * recommender fan-out and a related-lists ranking — all for content that
 * changes on a human timescale.
 *
 * Five minutes, tagged so a write path can revalidate precisely later.
 */
export const getRecommendedBooksForListCached = (listId: string, limit: number) =>
  cachedRead(
    () => getRecommendedBooksForList(listId, limit),
    ["recommended-books-for-list", listId, String(limit)],
    { revalidate: 300, tags: ["lists", "recommendations", `list:${listId}`] },
  )();

export const getRelatedListsCached = (listId: string, limit: number) =>
  cachedRead(() => getRelatedLists(listId, limit), ["related-lists", listId, String(limit)], {
    revalidate: 900,
    tags: ["lists"],
  })();

export const getRecommendersForBooksCached = (bookIds: string[], limit: number) =>
  cachedRead(
    () => getRecommendersForBooks(bookIds, limit),
    ["recommenders-for-books", bookIds.slice(0, 40).join(",").slice(0, 400), String(limit)],
    { revalidate: 900, tags: ["recommendations"] },
  )();

export const getBookRecommendersCached = (bookId: string, limit: number) =>
  cachedRead(() => getBookRecommenders(bookId, limit), ["book-recommenders", bookId, String(limit)], {
    revalidate: 300,
    tags: ["recommendations", `book:${bookId}`],
  })();

export const getPersonRecommendationProofCached = (personId: string, limit: number) =>
  cachedRead(
    () => getPersonRecommendationProof(personId, limit),
    ["person-proof", personId, String(limit)],
    { revalidate: 300, tags: ["recommendations", `person:${personId}`] },
  )();

// The person page's other reads, cached the same way. While any of them ran
// uncached, the whole route rendered per request (see the note above
// getBookBySlugCached) and person pages measured 1.3-2s to first byte, with
// some requests taking over 30s, so its `revalidate = 300` never took effect.
export const getBooksByAuthorCached = (personId: string, limit: number) =>
  cachedRead(
    () => getBooksByAuthor(personId, limit),
    ["books-by-author", personId, String(limit)],
    { revalidate: 300, tags: ["books", `person:${personId}`] },
  )();

export const getPersonRecommendedCountCached = (personId: string) =>
  cachedRead(
    () => getPersonRecommendedCount(personId),
    ["person-recommended-count", personId],
    { revalidate: 300, tags: ["recommendations", `person:${personId}`] },
  )();

export const getPersonWrittenCountCached = (personId: string) =>
  cachedRead(
    () => getPersonWrittenCount(personId),
    ["person-written-count", personId],
    { revalidate: 300, tags: ["books", `person:${personId}`] },
  )();

// The same "other people" list for every person page: one cached read shared
// by all of them instead of one query per page view.
export const getQualityPeopleCached = (batch: number) =>
  cachedRead(() => getQualityPeople(batch), ["quality-people", String(batch)], {
    revalidate: 300,
    tags: ["people"],
  })();

/**
 * Homepage featured rails.
 *
 * The homepage declared `revalidate = 60` and then called noStore(), which
 * opts out of caching entirely — so the declaration never took effect and
 * every visit re-ran four Supabase queries. It measured 8s TTFB in
 * production, the slowest page on the site and the one most visitors land on.
 *
 * A minute of staleness on a "featured" rail is not a correctness concern;
 * these are editorial selections, not live data.
 */
export const getFeaturedBooksCached = (n: number) =>
  cachedRead(() => getFeaturedBooks(n), ["featured-books", String(n)], {
    revalidate: 60,
    tags: ["books", "featured"],
  })();

export const getFeaturedPeopleCached = (n: number) =>
  cachedRead(() => getFeaturedPeople(n), ["featured-people", String(n)], {
    revalidate: 60,
    tags: ["people", "featured"],
  })();

export const getFeaturedListsCached = (n: number) =>
  cachedRead(() => getFeaturedLists(n), ["featured-lists", String(n)], {
    revalidate: 60,
    tags: ["lists", "featured"],
  })();

/**
 * Most recently published lists / series, newest first. Feeds the "Newly
 * published" blocks on the homepage and the lists and series hubs, so every
 * daily release gets an internal link from pages that are crawled often.
 * Indexable rows only, and only rows that have a published_at date.
 */
export interface RecentlyPublishedItem {
  id: string;
  slug: string;
  title: string;
  book_count: number;
  published_at: string;
}

async function getRecentlyPublished(table: "lists" | "series", count: number): Promise<RecentlyPublishedItem[]> {
  try {
    const { data, error } = await getSupabase()
      .from(table)
      .select("id,slug,title,book_count,published_at")
      .in("index_status", BOOK_INDEXABLE_STATUSES)
      .not("published_at", "is", null)
      .not("slug", "is", null)
      .neq("slug", "")
      .order("published_at", { ascending: false })
      .limit(count);
    if (error) { logQueryError(`getRecentlyPublished(${table})`, error); return []; }
    return ((data || []) as RecentlyPublishedItem[]).filter((r) => r.slug && r.title);
  } catch (e) {
    logQueryError(`getRecentlyPublished(${table})`, e);
    return [];
  }
}

export const getRecentlyPublishedListsCached = (n: number) =>
  cachedRead(() => getRecentlyPublished("lists", n), ["recent-lists", String(n)], {
    revalidate: 300,
    tags: ["lists", "recent"],
  })();

export const getRecentlyPublishedSeriesCached = (n: number) =>
  cachedRead(() => getRecentlyPublished("series", n), ["recent-series", String(n)], {
    revalidate: 300,
    tags: ["series", "recent"],
  })();

export const getFeaturedSeriesCached = (n: number) =>
  cachedRead(() => getFeaturedSeries(n), ["featured-series", String(n)], {
    revalidate: 60,
    tags: ["series", "featured"],
  })();

/**
 * Cached wrappers for the four hub pages' default (non-search) browse view.
 *
 * These pages declare `dynamic = "force-dynamic"` because they read
 * `searchParams`, so the route itself always renders per request — but the
 * expensive Supabase read underneath doesn't have to. Wrapping it here (same
 * pattern as the detail-page and featured-rail caches above) means the
 * common, un-searched, un-sorted "page 1" view hits a warm cache instead of a
 * fresh 1-8s query on every visit. Only the default-view functions are
 * wrapped — `searchPeople`/`searchLists`/`searchSeries` take arbitrary user
 * text, so caching them would create unbounded cache entries for little
 * reuse benefit and is intentionally left uncached.
 *
 * `getBooksPaginated` gets its own wrapper further down
 * (`getBooksPaginatedCached`) because it has to refuse to cache an empty
 * result — see that function for why.
 */
export const getTopRecommendedPeopleCached = (topN: number) =>
  cachedRead(() => getTopRecommendedPeople(topN), ["top-recommended-people", String(topN)], {
    revalidate: 60,
    tags: ["people"],
  })();

export const getListsPaginatedCached = (page: number, pageSize: number, sort: "book_count" | "title") =>
  cachedRead(
    () => getListsPaginated(page, pageSize, sort),
    ["lists-paginated", String(page), String(pageSize), sort],
    { revalidate: 60, tags: ["lists"] }
  )();

export const getBroadCategoryListsCached = (limit: number) =>
  cachedRead(() => getBroadCategoryLists(limit), ["broad-category-lists", String(limit)], {
    revalidate: 60,
    tags: ["lists"],
  })();

export const getTopicListsCached = (opts: {
  limit?: number; offset?: number;
  sort?: "book_count" | "title";
  filter?: "all" | "fiction" | "nonfiction";
}) =>
  cachedRead(
    () => getTopicLists(opts),
    ["topic-lists", String(opts.limit ?? 24), String(opts.offset ?? 0), opts.sort ?? "book_count", opts.filter ?? "all"],
    { revalidate: 60, tags: ["lists"] }
  )();

export const getSeriesPaginatedCached = (page: number, pageSize: number) =>
  cachedRead(() => getSeriesPaginated(page, pageSize), ["series-paginated", String(page), String(pageSize)], {
    revalidate: 60,
    tags: ["series"],
  })();

/**
 * Cached default `/books` view. Search Console reports `/books` as
 * "Discovered - currently not indexed": Google knows the URL from the sitemap
 * but has not crawled it, and the page is `force-dynamic` with a live
 * Supabase read behind every request, so a slow or cold database makes the
 * hub slow for the crawler too.
 *
 * An empty result is never cached. `getBooksPaginated` returns `[]` when
 * Supabase times out (the cold-start regression `/books` already guards
 * against with `noStore()`), and `unstable_cache` would otherwise pin that
 * empty page for the full revalidate window. Throwing from inside the cached
 * function keeps it out of the cache; the caller still gets the empty result
 * (carried on the error) without a second round-trip to a database that has
 * just failed.
 */
class UncachedBooksResult extends Error {
  constructor(readonly result: PaginatedResult<Book>) {
    super("empty /books result — not cached");
  }
}

export const getBooksPaginatedCached = async (
  page: number,
  pageSize: number,
  sort: "recommendation_count" | "rating" | "title",
  scope: "curated" | "all"
): Promise<PaginatedResult<Book>> => {
  try {
    return await unstable_cache(
      async () => {
        const result = await getBooksPaginated(page, pageSize, sort, scope);
        if (result.data.length === 0) throw new UncachedBooksResult(result);
        return result;
      },
      ["books-paginated", String(page), String(pageSize), sort, scope],
      { revalidate: 60, tags: ["books"] }
    )();
  } catch (e) {
    if (e instanceof UncachedBooksResult) return e.result;
    throw e;
  }
};
