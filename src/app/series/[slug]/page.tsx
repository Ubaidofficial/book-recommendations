import { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import Link from "next/link";
import { getSeriesBySlugCached, getBooksBySeriesOrderedCached, getRelatedSeries, seriesHasPositionsCached, getSeriesConnectionsCached } from "@/lib/data";
import { pageMetadata, robotsDirective, contentDates, contentYear, NOINDEX_DETAIL } from "@/lib/seo";
import { displayTitle, displayListTitleFull } from "@/lib/display";
import { seriesJsonLd, faqPageJsonLd } from "@/lib/jsonld";
import { orderSeriesBooks, seriesBaseName, seriesFaq, seriesPageTitle, seriesMetaTitle, seriesTimeline, seriesTimelineText } from "@/lib/seriesOrder";
import { BookCard, Breadcrumbs, EmptyState, LastUpdated } from "@/components";
import { RelatedSeriesCards } from "@/components/RelatedCards";
import { SeriesCoverFan } from "@/components/SeriesCoverFan";
import { isDisplayableCover } from "@/lib/siteNav";
import { getIndexableBookSlugs, bookLinkRel } from "@/lib/indexableBooks";
import seriesMoves20261215 from "../../../../redirects/series-moves-20261215.json";
import seriesMoves20261224 from "../../../../redirects/series-moves-20261224.json";

// ISR, matching books/[slug] and people/[slug] — this page reads only
// `params`, never searchParams/cookies/headers, so it's eligible for the
// same cached-HTML-plus-background-regeneration treatment.
export const revalidate = 300;

interface Props {
  params: Promise<{ slug: string }>;
}

// Publication order has to be computed over the whole series, not the first
// page of it: sorting 100 arbitrary rows of an 868-book catalog by year would
// still answer "what is the first book?" wrongly.
const SERIES_FETCH_LIMIT = 1000;
// Series pages showed 48 of a series that can run to 868 titles, while the
// page's entire promise is "in order". Covers below the fold lazy-load.
const SERIES_PAGE_SIZE = 200;
// The text "quick list" repeats the order as plain numbered lines, the format "<author> books in order"
// searches answer with. Past this many books the cover grid already is the list and a second copy is noise.
const QUICK_LIST_MAX = 60;

/**
 * The import left several rows per series ("dune", "dune-series",
 * "dune-books-in-order"), each a thin copy competing for the same query.
 * "<base>-books-in-order" is the slug the target searches use, so the
 * variants 301 to it — but only when that row actually exists.
 */
async function canonicalSeriesSlug(slug: string): Promise<string | null> {
  const moved = await movedSeriesSlug(slug);
  if (moved) return moved;
  if (slug.endsWith("-books-in-order")) return null;
  const target = `${slug.replace(/-series$/, "")}-books-in-order`;
  return (await movedSeriesSlug(target)) ?? ((await getSeriesBySlugCached(target)) ? target : null);
}

/**
 * Series moved to a new slug (redirects/series-moves-*.json, [old, new] pairs). 28 series pages were
 * crawled by Google in August 2026 while they carried noindex, and Google did not come back for four
 * months after the noindex was lifted. A new URL gets crawled as a new page (19 of the first 23 were
 * indexed within a week of the move). The redirect applies only
 * once the series row holds the new slug, so the code can ship before the database is updated.
 */
const MOVED_SERIES: Record<string, string> = Object.fromEntries([
  ...(seriesMoves20261215 as [string, string][]),
  ...(seriesMoves20261224 as [string, string][]),
]);

async function movedSeriesSlug(slug: string): Promise<string | null> {
  const target = MOVED_SERIES[slug];
  return target && (await getSeriesBySlugCached(target)) ? target : null;
}

async function loadSeriesView(seriesId: string) {
  const [rawBooks, hasPositions] = await Promise.all([
    getBooksBySeriesOrderedCached(seriesId, SERIES_FETCH_LIMIT),
    seriesHasPositionsCached(seriesId),
  ]);
  return orderSeriesBooks(rawBooks, hasPositions);
}

/**
 * No params are prerendered, so each page is generated on its first request and then cached for
 * `revalidate` seconds. Without this export the route is fully dynamic (Cache-Control: private,
 * no-store) whatever `revalidate` says.
 */
export async function generateStaticParams() {
  return [];
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const series = await getSeriesBySlugCached(slug);
  if (!series) return { robots: NOINDEX_DETAIL };
  const base = seriesBaseName(series.title);
  // "<author> books in order" queries are where these pages rank (and where
  // competing book sites get much of their traffic), so the title carries
  // that wording — but ONLY when the page holds a real order: verified
  // positions, or verified first-publication years for most of the books.
  const { order, books } = await loadSeriesView(series.id);
  const total = Math.max(series.book_count, books.length);
  const count = total > 0 ? `all ${total.toLocaleString()} books` : "every book";
  const first = order === "publication" ? books[0] : undefined;
  return pageMetadata({
    title: seriesMetaTitle(base, order, total, contentYear(series)),
    description:
      series.description ||
      (order === "publication"
        ? `${base} books in order of publication: ${count}${first ? `, starting with ${first.title} (${first.first_published_year})` : ""}, with the most recommended titles marked.`
        : order === "position"
          ? `${base} in reading order: ${count} from first to last, with recommendation counts so you can see which titles readers rate highest.`
          : `${base}: ${count} we track, with recommendation counts so you can see which titles readers rate highest.`),
    path: `/series/${series.slug}`,
    robots: robotsDirective(series),
  });
}

export default async function SeriesDetailPage({ params }: Props) {
  const { slug } = await params;
  const canonical = await canonicalSeriesSlug(slug);
  if (canonical) permanentRedirect(`/series/${canonical}`);
  const series = await getSeriesBySlugCached(slug);
  if (!series) notFound();

  const [{ order, books: orderedBooks, undatedCount }, related] = await Promise.all([
    loadSeriesView(series.id),
    getRelatedSeries(series.id, 6),
  ]);

  const base = seriesBaseName(series.title);
  const heading = seriesPageTitle(base, order);
  // A partial order lists every verified-year book first; cut the page at 200
  // and a series with 244 of them would drop the 44 newest from its own order.
  const datedCount = orderedBooks.length - undatedCount;
  const books = orderedBooks.slice(0, order === "partial" ? Math.max(SERIES_PAGE_SIZE, datedCount) : SERIES_PAGE_SIZE);
  const total = Math.max(series.book_count, orderedBooks.length);
  const hasBooks = books.length > 0;
  const hasDescription = series.description && series.description.length > 0;
  const hasRelated = related.length > 0;
  const faq = seriesFaq(base, order, orderedBooks, total);
  const [connections, indexableBooks] = await Promise.all([
    getSeriesConnectionsCached(series.id, orderedBooks.map((b) => b.id)),
    getIndexableBookSlugs(),
  ]);
  const timeline = order === "none" ? null : seriesTimeline(orderedBooks);
  // Only books that hold a verified place in the order: a year (publication) or a position.
  const quickList =
    order === "publication"
      ? orderedBooks.filter((b) => typeof b.first_published_year === "number" && b.first_published_year > 0)
      : order === "position"
        ? orderedBooks.filter((b) => b.series_position != null)
        : [];
  const showQuickList = quickList.length >= 2 && quickList.length <= QUICK_LIST_MAX;

  const jsonld = seriesJsonLd(series, books, heading);
  const faqJsonLd = faqPageJsonLd(faq);

  return (
    <div className="max-w-7xl mx-auto px-4 md:px-6 py-8">
      {jsonld && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonld) }} />}
      {faqJsonLd && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd) }} />}
      <Breadcrumbs items={[{ label: "Home", href: "/" }, { label: "Series", href: "/series" }, { label: heading }]} />

      <div className="relative mb-10 md:min-h-[200px]">
        <SeriesCoverFan covers={orderedBooks.map((b) => b.cover_image_url).filter((u): u is string => isDisplayableCover(u)).slice(0, 5)} />
        <div className="flex items-start gap-3 flex-wrap mb-3 md:pr-[420px]">
          <h1 className="type-h1 text-ink">{heading}</h1>
          {total > 0 && (
            <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-accent-light text-accent text-xs font-medium shrink-0 mt-1">
              {/* Same honesty rule as list pages: when the page cannot show
                  the whole series, say how many of how many. A reading order
                  silently cut at 200 of 868 answers the question wrongly. */}
              {total > books.length
                ? `${books.length} of ${total.toLocaleString()} books`
                : `${total} books`}
            </span>
          )}
        </div>
        <LastUpdated modified={contentDates(series).modified} className="text-xs text-muted mb-3" />
        {hasDescription ? (
          <p className="text-base text-muted max-w-2xl leading-relaxed">{series.description}</p>
        ) : (
          <p className="text-base text-muted max-w-2xl leading-relaxed">
            {order === "publication"
              ? `Every ${base} book we track, in order of first publication${books[0] ? `, from ${books[0].title}` : ""}. This is the order of ${base} books as readers first met them, a simple ${base} reading order: start at the top and work down. Recommendation counts show which ones the people we track rate highest.`
              : order === "position"
                ? `A reading-order guide for ${base}, organized from available series metadata: the order of ${base} books and the ${base} reading order, book by book.`
                : order === "partial"
                  ? `The ${base} books we track. Those with a verified first-publication year come first, oldest to newest; recommendation counts show which ones the people we track rate highest.`
                  : `The ${base} books we track.`}
          </p>
        )}
      </div>

      {hasBooks ? (
        <>
          <h2 data-reveal className="type-h2 text-ink mb-1">
            {order === "publication"
              ? `${base} books in order of publication`
              : order === "position"
                ? `${base} books in order`
                : order === "partial"
                  ? `${base} books, oldest verified first`
                  : "Books in this series"}
          </h2>
          <div className="flex items-center gap-2 mb-5 text-xs text-muted">
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
            </svg>
            {order === "publication"
              ? undatedCount > 0
                ? `Ordered by first publication year (from Open Library). ${undatedCount} ${undatedCount === 1 ? "title has" : "titles have"} no verified year yet and ${undatedCount === 1 ? "is" : "are"} listed last.`
                : "Ordered by first publication year (from Open Library)."
              : order === "partial"
                ? `${datedCount.toLocaleString()} ${datedCount === 1 ? "title has" : "titles have"} a verified first-publication year and ${datedCount === 1 ? "is" : "are"} listed first, oldest to newest. The other ${undatedCount.toLocaleString()} have no verified year yet, so they are not placed in any order and follow, most recommended first.`
              : order === "none"
                ? "We don’t have verified publication years or reading-order positions for this series yet, so these books are not numbered."
                : books.some((b) => b.series_position == null)
                  ? "Numbered titles are in series order. Unnumbered titles have no verified position yet and are listed last."
                  : "Reading order is based on available series metadata."}
          </div>

          <div data-reveal-stagger className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4 md:gap-5 mb-14">
            {books.map((book) => {
              // Badge shows verified data only — a real position, or a real
              // first-publication year — never the array index.
              const badge =
                order === "position" && book.series_position != null
                  ? `#${book.series_position}`
                  : (order === "publication" || order === "partial") && book.first_published_year
                    ? String(book.first_published_year)
                    : null;
              return (
                <div key={book.id} className="relative">
                  {badge && (
                    <span className="absolute top-2 left-2 z-10 px-1.5 h-5 rounded-full bg-accent text-white text-[10px] flex items-center justify-center font-bold shadow-sm">
                      {badge}
                    </span>
                  )}
                  <BookCard
                    title={book.title}
                    slug={book.slug}
                    author={book.author}
                    authorSlug={book.author_slug}
                    coverUrl={book.cover_image_url}
                    rating={book.rating}
                    recommendationCount={book.recommendation_count}
                    amazonUrl={book.amazon_url}
                  />
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <section className="mb-14">
          <EmptyState message="Books for this series are still being organized." />
        </section>
      )}

      {(showQuickList || timeline) && (
        <section className="mb-14 grid gap-8 md:grid-cols-2" aria-label={`${base} order and timeline`}>
          {showQuickList && (
            <div>
              <h2 id="quick-list" className="type-h3 text-ink mb-3">
                {base} books in order: quick list
              </h2>
              <ol className="space-y-1.5 text-sm text-muted">
                {quickList.map((b, i) => {
                  const n = b.recommendation_count || 0;
                  return (
                    <li key={b.id} className="flex gap-2">
                      <span className="w-7 shrink-0 text-right tabular-nums text-ink font-medium">
                        {order === "position" ? `#${b.series_position}` : `${i + 1}.`}
                      </span>
                      <span>
                        <Link href={`/books/${b.slug}`} rel={bookLinkRel(indexableBooks, b.slug)} className="text-ink hover:text-accent underline-offset-2 hover:underline">
                          {b.title}
                        </Link>
                        {b.first_published_year ? ` (${b.first_published_year})` : ""}
                        {n > 0 ? ` · ${n} ${n === 1 ? "recommendation" : "recommendations"}` : ""}
                      </span>
                    </li>
                  );
                })}
              </ol>
              {order === "publication" && undatedCount > 0 && (
                <p className="text-xs text-muted mt-3">
                  {undatedCount} more {undatedCount === 1 ? "title has" : "titles have"} no verified year yet, so {undatedCount === 1 ? "it is" : "they are"} left out of this numbered list.
                </p>
              )}
            </div>
          )}
          {timeline && (
            <div>
              <h2 id="timeline" className="type-h3 text-ink mb-3">
                {base} publication timeline
              </h2>
              <p className="text-sm text-muted leading-relaxed">{seriesTimelineText(base, timeline)}</p>
              <p className="text-xs text-muted mt-3">
                Years are each work&rsquo;s first publication, from Open Library, not the date of a later edition.
              </p>
            </div>
          )}
        </section>
      )}

      {(connections.lists.length > 0 || connections.people.length > 0) && (
        <section className="mb-14 grid gap-8 md:grid-cols-2" aria-label={`Where ${base} books are recommended`}>
          {connections.lists.length > 0 && (
            <div>
              <h2 id="on-lists" className="type-h3 text-ink mb-3">
                Lists featuring {base} books
              </h2>
              <ul className="space-y-1.5 text-sm text-muted">
                {connections.lists.map((l) => (
                  <li key={l.slug}>
                    <Link href={`/lists/${l.slug}`} className="text-ink hover:text-accent underline-offset-2 hover:underline">
                      {displayListTitleFull(l.title, l.slug)}
                    </Link>
                    {` · ${l.matched} ${base} ${l.matched === 1 ? "book" : "books"}`}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {connections.people.length > 0 && (
            <div>
              <h2 id="recommended-by" className="type-h3 text-ink mb-3">
                Who recommends {base} books
              </h2>
              <ul className="space-y-1.5 text-sm text-muted">
                {connections.people.map((p) => (
                  <li key={p.slug}>
                    <Link href={`/people/${p.slug}`} className="text-ink hover:text-accent underline-offset-2 hover:underline">
                      {p.name}
                    </Link>
                    {p.role ? `, ${p.role}` : ""}
                    {` · recommends ${p.bookCount} of these books`}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {faq.length > 0 && (
        <section className="mb-14" aria-labelledby="faq">
          <h2 id="faq" className="type-h3 text-ink mb-4">{base} books: common questions</h2>
          <dl className="space-y-4">
            {faq.map((f) => (
              <div key={f.q}>
                <dt className="font-semibold text-ink text-sm">{f.q}</dt>
                <dd className="text-sm text-muted leading-relaxed mt-1">{f.a}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      {/* Related Series */}
      {hasRelated && (
        <section className="mb-14">
          <h2 data-reveal className="type-h2 text-ink mb-5">Explore more series</h2>
          <RelatedSeriesCards
            items={related.map((rs) => ({
              id: rs.id,
              slug: rs.slug,
              title: displayTitle(rs.title),
              bookCount: rs.book_count,
              description: rs.description,
            }))}
          />
        </section>
      )}

      {/* About this series */}
      <section className="rounded-2xl border border-border bg-surface p-5 md:p-7">
        <h2 className="type-h3 text-ink mb-2">About this page</h2>
        <p className="text-sm text-muted leading-relaxed">
          {order === "publication"
            ? `The order of ${base} books on this page is the year each was first published, taken from Open Library's record for the original work rather than a later edition, which gives a reliable ${base} reading order. Recommendation counts come from the public interviews, articles and reading lists BookMentions tracks, so you can spot the standout ${base} books.`
            : order === "position"
              ? `${base} is organized from available series metadata. Books are shown in reading order based on their position in the series, starting from the first book. Recommendation counts and ratings are displayed where available so you can quickly spot the standout titles in the sequence.`
              : order === "partial"
                ? `${base} is compiled from available series metadata. Books with a verified first-publication year are listed first, oldest to newest, with the year shown on each. The rest have no verified year yet, so they are not placed in any order and follow, most recommended first. Recommendation counts and ratings are shown where available so you can spot the standout titles.`
                : `${base} is compiled from available series metadata. We don’t yet hold verified publication years or reading-order positions for these titles, so they are not numbered or presented as a sequence. Recommendation counts and ratings are shown where available so you can spot the standout titles.`}
        </p>
      </section>
    </div>
  );
}
