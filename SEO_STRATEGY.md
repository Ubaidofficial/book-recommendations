# SEO Strategy

## Day 1 Indexable Pages

These pages are set to `index, follow`:

- `/` — Homepage
- `/books` — Books index
- `/people` — People index
- `/lists` — Lists index
- `/series` — Series index
- `/about` — About page
- `/methodology` — how sources, ranking and AI use work (indexed since 2026-11-25:
  it answers the "how was this made" question Google's helpful-content guidance asks;
  it was noindex and robots-blocked before)

## Noindex Rules

Detail pages are **noindex by default**, and only become indexable when their
Supabase row has `index_status = 'index'`:

- `/books/[slug]`
- `/people/[slug]`
- `/lists/[slug]`
- `/series/[slug]`

A few pages are **permanently noindex** (no `index_status` gate — not on a
path to ever being indexed):

- `/authors`, `/authors/[slug]` — derived author-catalog pages with no independent quality signal beyond the books they list

## Implementation

The `robotsDirective()` function in `src/lib/seo.ts` checks `index_status`:

```ts
export function robotsDirective(row: { index_status?: string } | null | undefined): string {
  return isIndexable(row) ? "index, follow" : NOINDEX_DETAIL; // "noindex, nofollow"
}
```

Since 2026-12-05 a noindex detail page (book, person, list, series, compare,
and the not-found fallbacks of those routes) is `noindex, nofollow`, not
`noindex, follow`. `/authors` and hub pages with query parameters
(`/lists?...`, `/books?...`) keep `noindex, follow`.

Each detail page's `generateMetadata()` uses this to set the `robots` meta tag.

## Future pSEO Rollout

1. **Phase 1 (current)**: Index only high-level pages. Detail pages are noindex.
2. **Phase 2**: Set `index_status = 'index'` on high-quality detail pages.
3. **Phase 3**: Programmatic sub-pages for search-oriented content.
4. **Phase 4**: Cross-linking pages based on data patterns.
5. **Phase 5**: Sitemap generation with index_status-based prioritization.

Each phase only indexes pages that meet quality thresholds.

## Discovery of noindex pages (links and sitemap)

Only the pages in the sitemap are meant to be indexed, and publishing them in
phases (daily quota, `index_status`) is the only switch. Google can still
*discover* noindex pages by following links, and in Search Console that shows
as "Excluded by 'noindex' tag" (42k+ on 2026-11-09). That is not an error, but
it spends crawl on pages we do not want indexed.

- **Links.** A link to a book page that is not indexable carries
  `rel="nofollow"` (`src/lib/indexableBooks.ts`, used by `BookCard`,
  `CoverTile`/`BookRow`, `ReadNext` and the list and people pages). Visitors
  click through as before. A book's links turn into normal links within an hour
  of it being published. nofollow is a hint to Google, not a directive, and it
  lowers *new* discovery; URLs Google already knows stay known for a long time.
  If the indexable set cannot be read, no link is nofollowed (fails open).
  Not covered: header/footer/search links (they point at published books) and
  the client components `PersonShelf` and `ConsensusShelf`.
- **noindex pages no longer pass crawling on (2026-12-05).** Search Console
  showed about 46,000 URLs "Excluded by 'noindex' tag". Most were found through
  other noindex pages: one noindex book page links to dozens of other noindex
  books, people and lists. With `noindex, nofollow` Google still sees the tag on
  a page it crawls, but is told not to follow that page's links, which breaks
  the noindex-to-noindex chains. Indexable pages are not affected: their links
  to noindex books carry `rel="nofollow"` (above; the book page's series
  prev/next, first-book and "alternative" links joined in this change), and
  every indexable page is in the sitemap, so it does not depend on being found
  through a noindex page. Expect the excluded count to fall slowly, if at all,
  for weeks: Google keeps URLs it already knows and recrawls them rarely.
  When a page is published its robots tag turns `index, follow` at the next
  revalidation, as before.
- **Sitemap.** `/sitemap.xml` is built from several full-catalogue reads and took
  40-50 s cold. It is now cached for an hour (stale copy served while a fresh one
  builds). A failed or empty read is never cached; the route then falls back to
  the uncached build.
- **Series with no listed book (2026-12-03).** A published series stays in the
  sitemap only if at least one of its books is on an indexable list
  (`getUnlistedSeriesSlugs` in `src/app/sitemap.ts`). The page itself keeps its
  robots directive; only the sitemap entry goes. On 2026-12-03 this dropped 40 of
  73 series, mostly author bibliographies (Enid Blyton, Barbara Cartland...)
  that no indexed page links to by topic and that Google had left unindexed
  since August. A series rejoins on its own once a list picks up one of its
  books, and list pages then link it ("Book series on this list"). Fails open:
  a read error drops nothing.
- **Exception: series Google already shows (2026-12-09).** Four published
  series with no listed book had 100+ Search Console impressions in 90 days
  and were indexed, but were missing from the sitemap: Enid Blyton (813),
  Rebecca Yarros (802), Jo Nesbø (212), Barbara Cartland (211). They are kept
  in by a hand-maintained list, `SERIES_KEPT_FOR_SEARCH_DEMAND` in
  `src/app/sitemap.ts`. It only applies to published series; review it against
  Search Console before adding or removing a slug.
- **23 series moved to new URLs (2026-12-15).** Google crawled 23 series pages
  on 2026-08-08/09 while they carried noindex and had not come back four months
  later, though the pages are `index, follow`, in the sitemap and linked from
  list pages (URL Inspection still showed the August crawl and only the
  sitemap as referrer). Each moved from `<name>-books-in-order` to
  `all-<name>-books-in-order` (the `series.slug` column; `title` keeps the old
  value, so headings are unchanged), so Google meets them as new URLs. The old
  slugs permanently redirect: `redirects/series-moves-20261215.json`, read by
  `src/app/series/[slug]/page.tsx`, which redirects only once the row holds the
  new slug. Do not reuse an old slug for another series.
  Result: 19 of the 23 new URLs were indexed by 2026-12-22.
- **5 more series moved the same way (2026-12-24).** ann-cleeves, clive-cussler,
  lisa-gardner, richard-osman and tony-hillerman entered the sitemap on
  2026-12-19/21 and URL Inspection still showed the August noindex crawl.
  Map: `redirects/series-moves-20261224.json`. Before adding a series that was
  crawled in August 2026 to the sitemap, inspect it; if Google still shows
  "Excluded by noindex", move it the same way.

## /compare pages (2026-11-25)

All `/compare/<a>-vs-<b>` pages are `noindex, follow` and out of the sitemap (`COMPARE_INDEX_ALLOWLIST` in
`src/lib/compareIndexable.ts` is empty). They earned 3 impressions in 90 days. Re-add a pair only when Search
Console shows real searches for it.
