export const BASE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://bookmentions.net";

export function canonicalUrl(path: string): string {
  return `${BASE_URL}${path}`;
}

// Array form so callers that need `.in(...)` (e.g. the sitemap's Supabase
// query) and callers that need fast membership checks (isIndexable below)
// can both derive from this one source of truth.
export const INDEXABLE_STATUSES = ["published", "approved", "indexed", "index"];
const INDEXABLE_STATUS_SET = new Set(INDEXABLE_STATUSES);

export function isIndexable(row: { index_status?: string } | null | undefined): boolean {
  return INDEXABLE_STATUS_SET.has((row?.index_status || "").toLowerCase());
}

/**
 * robots value for a detail page (book, person, list, series, compare) that must not be indexed.
 *
 * nofollow as well as noindex (since 2026-12-05): ~98,000 book pages, ~2,300 people, ~1,100 lists and
 * ~3,500 series are not published, and each one linked onward with "follow". Google kept discovering
 * them through each other: Search Console listed ~46,000 URLs "Excluded by 'noindex' tag", most
 * /books/ pages, still recrawled in December, while published pages waited to be crawled. A noindex
 * page now also asks crawlers not to follow its links, so discovery runs through the sitemap and the
 * published pages. Published pages are unaffected ("index, follow"), and a page that is published
 * later switches on the next cache refresh. Hub pages with query parameters keep "noindex, follow".
 */
export const NOINDEX_DETAIL = "noindex, nofollow";

export function robotsDirective(row: { index_status?: string } | null | undefined): string {
  return isIndexable(row) ? "index, follow" : NOINDEX_DETAIL;
}

export const SITE_NAME = "BookMentions";

export interface ContentDates {
  /** ISO timestamp the page's record was first published (falls back to created_at). */
  published: string | null;
  /** ISO timestamp the page's record last changed. Never earlier than `published`. */
  modified: string | null;
}

/**
 * The dates a page can honestly state.
 *
 * `modified` is the row's `updated_at`: the last time anything on the record
 * (description, counts, editorial text, status) changed. It is deliberately
 * not "today" and never moves on its own, so a page that has not changed
 * keeps an old date. It is clamped so it is never earlier than the publish
 * date and never in the future. Caveat: a bulk maintenance job that touches
 * every row will move every page's date, so such jobs should not rewrite
 * `updated_at` unless the visible content changed.
 */
export function contentDates(
  row: { created_at?: string | null; published_at?: string | null; updated_at?: string | null } | null | undefined
): ContentDates {
  const toIso = (v: string | null | undefined): string | null => {
    if (!v) return null;
    const t = Date.parse(v);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  };
  const now = new Date().toISOString();
  let published = toIso(row?.published_at) || toIso(row?.created_at);
  let modified = toIso(row?.updated_at) || published;
  if (published && published > now) published = now;
  if (modified && modified > now) modified = now;
  if (published && modified && modified < published) modified = published;
  return { published, modified };
}

/**
 * The year a title or "Updated <year>." may claim: the year the record last changed. Using today's
 * year instead would relabel every page "2027" on 1 January with nothing on it updated.
 */
export function contentYear(row: Parameters<typeof contentDates>[0]): number {
  const { modified } = contentDates(row);
  return (modified ? new Date(modified) : new Date()).getUTCFullYear();
}

/** "5 November 2026" — fixed locale and UTC so server and crawler agree. */
export function formatDateLong(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** Fallback share image for pages that have no image of their own. */
export const DEFAULT_OG_IMAGE_PATH = "/icon-512.png";

/**
 * Upper bound for a page title. Google truncates the SERP link around 60
 * characters / ~600px.
 */
export const TITLE_MAX = 60;

/**
 * Trailing boilerplate that duplicates — or contradicts — the site suffix
 * `pageTitle` appends.
 *
 * All 52 published book rows carry "| Book Recommendations" in meta_title
 * from the enrichment pipeline, which collided with the site suffix to
 * produce titles up to 111 characters. 79 published list rows carry
 * "| BookRecommendations.com", a different site's brand left over from
 * import; those aren't rendered today (lists/[slug] uses displayListTitle),
 * but stripping them here means wiring meta_title in later can't leak a
 * competitor's domain into our titles.
 *
 * Each is only stripped when preceded by a separator, so a legitimate title
 * ending in these words (e.g. "Best Book Recommendations") is left alone.
 */
const REDUNDANT_TITLE_SUFFIXES = [
  "bookrecommendations\\.com",
  "book recommendations",
  "book recommendation",
  "bookmentions",
];

const REDUNDANT_TITLE_RE = new RegExp(
  `\\s*[|\\-–—:]\\s*(?:${REDUNDANT_TITLE_SUFFIXES.join("|")})\\s*$`,
  "i"
);

/**
 * Builds the final <title>: strips redundant brand boilerplate, then appends
 * the site suffix only when it fits inside the budget.
 *
 * When the suffix won't fit, the bare title wins — a title truncated
 * mid-phrase loses more information than a missing brand does, and og:site_name
 * still carries the brand for social cards.
 */
export function pageTitle(base: string): string {
  let text = (base || "").replace(/\s+/g, " ").trim();

  // Loop: a title can carry more than one boilerplate segment.
  let previous: string;
  do {
    previous = text;
    text = text.replace(REDUNDANT_TITLE_RE, "").trim();
  } while (text !== previous && text.length > 0);

  if (!text) return SITE_NAME;

  const withBrand = `${text} | ${SITE_NAME}`;
  if (withBrand.length <= TITLE_MAX) return withBrand;
  if (text.length <= TITLE_MAX) return text;

  const window = text.slice(0, TITLE_MAX);
  const lastSpace = window.lastIndexOf(" ");
  const cut = lastSpace > TITLE_MAX * 0.5 ? lastSpace : TITLE_MAX - 1;
  return text.slice(0, cut).replace(/[\s.,;:—–-]+$/, "") + "…";
}

/**
 * Book page <title>. A book recommended by 2+ people leads with that proof
 * ("Sapiens by Yuval Noah Harari: Recommended by 88 People"), which is the
 * one thing a BookMentions result offers that a retailer or Goodreads result
 * doesn't, and matches "who recommended / recommended by" searches.
 *
 * Tries the longest form first and falls back to shorter ones so the title is
 * never cut mid-phrase by pageTitle's length budget. The stored meta_title is
 * only used for books without that proof: every published row's meta_title
 * is the generic "<title> by <author> | Book Recommendations".
 */
export function bookPageTitle(
  title: string,
  author: string | null | undefined,
  recommenderCount: number,
  metaTitle?: string | null
): string {
  const byline = author ? `${title} by ${author}` : title;
  if (recommenderCount < 2) return metaTitle || byline;
  const proof = `Recommended by ${recommenderCount.toLocaleString()} People`;
  const candidates = [`${byline}: ${proof}`, `${title}: ${proof}`, byline];
  return candidates.find((c) => c.length <= TITLE_MAX) || byline;
}

/**
 * List page <title>. People search "best cryptography books 2026", not the bare
 * topic, and a year plus a hook is what turns a position-6 impression into a
 * click (best-cryptography-books: 5,463 impressions, 0 clicks, 2026-08..11).
 * The list is computed from current recommendation data at render time, so the
 * current year is accurate. A name that already carries a year is left as it is.
 *
 * Longest form first, falling back so the title is never cut mid-phrase.
 */
export function listPageTitle(seoName: string, year: number = new Date().getFullYear()): string {
  const name = (seoName || "").replace(/\s+/g, " ").trim();
  if (!name || /\b(?:19|20)\d{2}\b/.test(name)) return name;
  // "Books Recommended by Elon Musk": the person is the topic, not the year.
  if (/^books recommended by /i.test(name)) {
    return [`${name}: Full Reading List`, name].find((c) => c.length <= TITLE_MAX) || name;
  }
  const already = /most recommended|top \d+|best of/i.test(name);
  // Names that are already a kind of book ("Best Biographies", "Best Short
  // Stories", see displayListTitleFull) carry no "Books": people search "best
  // biographies", not "best biographies books". The hook says it instead, so
  // the title still names what the page lists without bending the search phrase.
  const hook = /\bbooks?\b/i.test(name) ? "Picks" : "Books";
  const candidates = already
    ? [`${name} (${year})`, name]
    : [`${name} (${year}): Most Recommended ${hook}`, `${name} (${year}): Top ${hook}`, `${name} (${year})`, name];
  return candidates.find((c) => c.length <= TITLE_MAX) || name;
}

/** Appends "Updated <year>." to a description when it fits and does not already say so. */
export function withUpdatedYear(description: string, year: number = new Date().getFullYear()): string {
  const text = (description || "").trim();
  if (!text || /\b(?:19|20)\d{2}\b/.test(text)) return text;
  const out = `${text.replace(/\s*$/, "")} Updated ${year}.`;
  return out.length <= META_DESCRIPTION_MAX ? out : text;
}

/**
 * Person page <title>, built from the REAL recommendation count. Published rows
 * carry a number frozen into meta_title ("310 Books Recommended by Bill Gates"
 * while the page lists 295), which contradicts the page and goes stale with
 * every added recommendation, so the stored title is not used.
 *
 * Matches how people search: "<name> book recommendations", "<name> reading
 * list", "books recommended by <name>".
 */
export function personPageTitle(name: string, count: number, year: number = new Date().getFullYear()): string {
  const who = (name || "").trim();
  if (!who) return SITE_NAME;
  if (!(count > 0)) return `Books Recommended by ${who}`;
  const n = count.toLocaleString("en-US");
  const noun = count === 1 ? "Book" : "Books";
  // The queries in Search Console are "<name> book recommendations", "<name> reading list" and
  // "books recommended by <name>"; both outside indexes lead with the number and one adds the year.
  // Longest form first, so the title is never cut mid-phrase.
  const recs = count === 1 ? "Book Recommendation" : "Book Recommendations";
  const candidates = [
    `${who} Reading List (${year}): ${n} ${recs}`,
    `${who} Book Recommendations (${year}): ${n} ${noun}`,
    `${who} Recommended Books (${year}): ${n}-Book List`,
    `Books Recommended by ${who} (${year})`,
    `Books Recommended by ${who}`,
  ];
  return candidates.find((c) => c.length <= TITLE_MAX) || candidates[candidates.length - 1];
}

function joinNames(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Person meta description from the real count and their most-recommended books. */
export function personMetaDescription(name: string, count: number, picks: string[]): string {
  const who = (name || "").trim();
  const all = picks.map((t) => t.trim()).filter(Boolean);
  // A title with a comma ("Thinking, Fast and Slow") makes "A, B and C, D and E" ambiguous: prefer picks without one.
  const plain = all.filter((t) => !t.includes(","));
  const clean = plain.length >= 2 ? plain : all;
  if (!who || !(count > 0)) return "";
  const n = count.toLocaleString("en-US");
  const noun = count === 1 ? "book" : "books";
  const t3 = clean.slice(0, 3);
  const t2 = clean.slice(0, 2);
  // "<n> books recommended by <name>" is the phrase people search; the rest says what is on the page that the
  // outside indexes do not offer: the sources, and who else recommends each book.
  const candidates = [
    t3.length === 3 ? `${n} ${noun} recommended by ${who}, including ${joinNames(t3)}. The full reading list with sources and quotes where available, and who else recommends each book.` : "",
    t3.length === 3 ? `${n} ${noun} recommended by ${who}, including ${joinNames(t3)}. The full reading list, with sources and quotes where available.` : "",
    t2.length === 2 ? `${n} ${noun} recommended by ${who}, including ${joinNames(t2)}. Full reading list with sources where available.` : "",
    `${n} ${noun} recommended by ${who}: the full reading list, with sources where available.`,
  ].filter(Boolean);
  return candidates.find((c) => c.length <= META_DESCRIPTION_MAX) || clampDescription(candidates[candidates.length - 1]);
}

/**
 * Upper bound for a meta description. Google truncates the SERP snippet
 * somewhere around 155–160 characters on desktop; anything past that is
 * wasted and often makes the snippet end mid-word.
 */
export const META_DESCRIPTION_MAX = 160;

/**
 * Normalises and length-caps a meta description.
 *
 * Several sources feed descriptions into `pageMetadata` unclamped — person
 * bios (up to 600 chars), list descriptions, and book descriptions — which
 * left 111 of 218 published pages over the limit, the longest at 1,327
 * characters. Clamping here rather than at each call site means every
 * current and future page is covered by one rule.
 *
 * Prefers to end on a sentence boundary so the snippet reads as finished
 * prose; falls back to a word boundary with an ellipsis. Returns "" for
 * empty input so the caller can omit the tag rather than emit content="".
 */
export function clampDescription(
  input: string | null | undefined,
  max: number = META_DESCRIPTION_MAX
): string {
  const text = (input || "").replace(/\s+/g, " ").trim();
  if (!text || text.length <= max) return text;

  // A sentence terminator sitting at index max-1 still yields a slice of
  // exactly `max`, so this window may run one past the budget.
  const sentenceWindow = text.slice(0, max + 1);
  // Only accept a sentence break that falls in the back half of the window —
  // cutting at the first short sentence would throw away most of the budget.
  const sentenceEnd = Math.max(
    sentenceWindow.lastIndexOf(". "),
    sentenceWindow.lastIndexOf("! "),
    sentenceWindow.lastIndexOf("? ")
  );
  if (sentenceEnd >= max * 0.5) return text.slice(0, sentenceEnd + 1);

  // The ellipsis costs a character, so the word-boundary search has to stay
  // inside `max - 1` for the result to fit the budget. A space that lands in
  // the front half means the text is dominated by one long unbroken token —
  // a hard cut keeps more of it than an almost-empty snippet would.
  const wordWindow = text.slice(0, max);
  const lastSpace = wordWindow.lastIndexOf(" ");
  const cut = lastSpace > max * 0.5 ? lastSpace : max - 1;
  return text.slice(0, cut).replace(/[\s.,;:—–-]+$/, "") + "…";
}

export function pageMetadata({
  title,
  description,
  path,
  image,
  type = "website",
  robots,
}: {
  title: string;
  description: string;
  path: string;
  image?: string;
  type?: "website" | "article" | "book";
  robots?: string;
}) {
  const desc = clampDescription(description);
  const fullTitle = pageTitle(title);

  // Pages without their own image (the home and index pages, about, and all
  // series pages — 86 of 377 sitemap URLs) used to emit no og:image at all,
  // so shared links rendered as bare text. Fall back to the site icon. It is
  // square, so those pages use the "summary" card rather than a large-image
  // card that would crop it.
  const ogImage = image
    ? { url: image }
    : { url: `${BASE_URL}${DEFAULT_OG_IMAGE_PATH}`, width: 512, height: 512, alt: SITE_NAME };

  return {
    title: fullTitle,
    description: desc,
    alternates: { canonical: canonicalUrl(path) },
    robots: robots || "index, follow",
    openGraph: {
      title: fullTitle,
      description: desc,
      url: canonicalUrl(path),
      siteName: SITE_NAME,
      images: [ogImage],
      type,
    },
    twitter: {
      card: (image ? "summary_large_image" : "summary") as "summary_large_image" | "summary",
      title: fullTitle,
      description: desc,
      images: [ogImage.url],
    },
  };
}
