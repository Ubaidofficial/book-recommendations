/**
 * Data quality helpers for sanitizing and validating Supabase data before display.
 */

export function isValidHttpUrl(value: string | null | undefined): boolean {
  if (!value || typeof value !== "string") return false;
  return /^https?:\/\//i.test(value.trim());
}

const AMAZON_SHORT_HOSTS = new Set(["amzn.to", "amzn.com", "a.co"]);

function isAmazonShortLink(hostname: string): boolean {
  return AMAZON_SHORT_HOSTS.has(hostname.toLowerCase());
}

/**
 * True iff the URL points at an Amazon affiliate domain (incl. regional TLDs and
 * the amzn.to / amzn.com short-link hosts). Conservative: requires `amazon` to be
 * a full hostname label, so `pre-amazon.com` and `amazon-asia.com` do NOT match.
 *
 * Matches:
 *   - amazon.com, amazon.co.uk, amazon.ca, amazon.de, amazon.fr, amazon.co.jp,
 *     amazon.com.au, amazon.es, amazon.it, … (any `amazon.<tld>` or `amazon.<tld>.<tld>`)
 *   - www.amazon.com, smile.amazon.com, read.amazon.com (any subdomain of amazon.<tld>)
 *   - amzn.to, amzn.com, a.co (short-link hosts)
 *
 * Does NOT match: malformed URLs, non-amazon hosts, or substrings inside other domains.
 */
export function isAmazonUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== "string") return false;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (isAmazonShortLink(host)) return true;
  // Either the hostname IS amazon.<tld>[.<tld>], or any subdomain of one
  // (the `(^|\.)` boundary requires `amazon` to be a full label).
  return /(^|\.)amazon(\.[a-z]{2,3}){1,2}$/.test(host);
}

/**
 * Hosts whose pages are user-generated or unvetted: social platforms, Q&A and
 * review sites, and link shorteners. Links to these keep `nofollow` — we cite a
 * tweet or a review as evidence that a recommendation was made, not to vouch
 * for the platform. Matches the host or any subdomain of it.
 */
const NOFOLLOW_HOST_RE =
  /(^|\.)(twitter\.com|x\.com|t\.co|instagram\.com|facebook\.com|fb\.com|tiktok\.com|linkedin\.com|lnkd\.in|reddit\.com|quora\.com|pinterest\.com|goodreads\.com|bit\.ly|tinyurl\.com|ow\.ly|buff\.ly)$/;

/**
 * The 10-character Amazon product id (ASIN) in a /dp/ or /gp/product/ URL,
 * upper-cased, or null when the URL has none.
 *
 * Applies the same repair as normalizeAmazonUrl: many stored URLs carry a
 * valid 10-character id followed by 12 junk characters (".../dp/0307743667444aa9cd52d5"),
 * and the page link is built from the first 10. The id compared here has to be
 * the one the link actually opens, or those rows slip past the shared-product
 * check.
 */
export function amazonAsin(url: string | null | undefined): string | null {
  if (!url || typeof url !== "string") return null;
  const m = url.match(/\/(?:dp|gp\/product)\/([^/?#]+)/);
  if (!m) return null;
  const candidate = m[1];
  if (/^[A-Za-z0-9]{10}$/.test(candidate)) return candidate.toUpperCase();
  if (candidate.length === 22 && /^[A-Za-z0-9]{10}/.test(candidate)) return candidate.slice(0, 10).toUpperCase();
  return null;
}

function workKey(title: string | null | undefined): string {
  return String(title || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Whether two titles name the same work. Equal once punctuation is stripped,
 * or one is the other plus a subtitle ("Zero to One" / "Zero to One Notes on
 * Startups"). Very short keys must match exactly so "It" does not swallow
 * every title that starts with it.
 */
export function sameWork(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = workKey(a);
  const y = workKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return Math.min(x.length, y.length) >= 4 && (x.startsWith(y) || y.startsWith(x));
}

/**
 * Amazon products used by more than one different book in this set.
 *
 * A product page is one specific book. Many imported rows carry the product
 * id of a different book in the same series (one author page's first result
 * pasted onto every title: 74 of the 76 "View on Amazon" links on a 38-book
 * series page pointed at one product, and a 675-book series used a single
 * id). When two different titles share a product, at most one link is right
 * and there is no way to tell which, so none of them can be trusted.
 */
export function sharedAmazonAsins(
  books: ReadonlyArray<{ title?: string | null; amazon_url?: string | null }>
): Set<string> {
  const titlesByAsin = new Map<string, string[]>();
  for (const b of books) {
    const asin = amazonAsin(b.amazon_url);
    if (!asin) continue;
    const list = titlesByAsin.get(asin) || [];
    list.push(b.title || "");
    titlesByAsin.set(asin, list);
  }
  const shared = new Set<string>();
  for (const [asin, titles] of titlesByAsin) {
    if (titles.some((t) => !sameWork(titles[0], t))) shared.add(asin);
  }
  return shared;
}

/**
 * Clears `amazon_url` on every book whose Amazon product is shared with a
 * different title in the same set, so no page shows a "View on Amazon" button
 * that opens the wrong book. Mutates and returns the rows, like the other
 * normalisers. Stored data is not changed. A link that is withheld is better
 * than one that sends a reader to a different book.
 */
export function dropSharedAmazonUrls<T extends { title?: string | null; amazon_url?: string | null }>(
  books: T[]
): T[] {
  const shared = sharedAmazonAsins(books);
  if (shared.size === 0) return books;
  for (const b of books) {
    const asin = amazonAsin(b.amazon_url);
    if (asin && shared.has(asin)) b.amazon_url = null;
  }
  return books;
}

/**
 * Returns the `rel` attribute value to use on an outbound `<a>` tag.
 *
 * - Amazon links: `nofollow sponsored` (affiliate-compliant).
 * - Social / user-generated hosts, link shorteners and unparseable URLs:
 *   `nofollow` (safe default).
 * - Everything else is an editorial source citation — the interview, essay,
 *   podcast, video or Wikipedia/Wikimedia page that backs a recommendation or
 *   a portrait credit — and is a normal followed link. Citing primary sources
 *   is part of what makes these pages trustworthy, so the links are not
 *   devalued; `noopener noreferrer` still applies to every external link.
 *
 * Use this on every outbound proof / source / CTA anchor that may carry an
 * Amazon URL coming from data (e.g. `source_url`, `book.amazon_url`).
 */
export function outboundLinkRel(url: string | null | undefined): string {
  if (isAmazonUrl(url)) return "noopener noreferrer nofollow sponsored";
  let host: string;
  try {
    host = new URL(String(url || "")).hostname.toLowerCase();
  } catch {
    return "noopener noreferrer nofollow";
  }
  if (!host || NOFOLLOW_HOST_RE.test(host)) return "noopener noreferrer nofollow";
  return "noopener noreferrer";
}

/**
 * The Amazon destination for a book's "View on Amazon" button.
 *
 * - A verified product link (the stored `amazon_url`, repaired and tagged) when
 *   the book has one. A product link is only stored when it is that book's own
 *   ISBN-10; links that several different books shared have been cleared.
 * - Otherwise an Amazon search for the title and author, tagged the same way.
 *   A search can show several editions but cannot open the wrong book, so a
 *   missing product link costs a click, not accuracy, and the button is never
 *   dropped.
 * - null only when there is no title to search for.
 */
export function amazonCtaUrl(book: {
  title?: string | null;
  author?: string | null;
  author_name?: string | null;
  amazon_url?: string | null;
}): string | null {
  const product = normalizeAmazonUrl(book.amazon_url);
  if (product) return product;
  const title = String(book.title || "").trim();
  if (!title) return null;
  const author = String(book.author || book.author_name || "").trim();
  const u = new URL("https://www.amazon.com/s");
  u.searchParams.set("k", `${title} ${author}`.trim().slice(0, 150));
  u.searchParams.set("i", "stripbooks");
  return withAmazonAssociateTag(u);
}

/**
 * The one Amazon Associates tag this site uses. Deliberately a constant, not an
 * environment variable: every Amazon link we emit must carry exactly this tag,
 * and a config value could be missing, empty, or set to something else.
 */
export const AMAZON_ASSOCIATE_TAG = "bookmention0c-20";

/** Query params that tie a click to an Associates account or campaign. */
const AMAZON_ASSOCIATE_PARAMS = new Set([
  "tag",
  "ascsubtag",
  "linkcode",
  "linkid",
  "creative",
  "creativeasin",
  "camp",
]);

/**
 * Forces `tag=bookmention0c-20` onto an Amazon URL. Any existing Associates tag
 * (and the tracking params that go with one, e.g. linkCode/linkId/ascsubtag, or
 * `ref_=as_li_*`) is removed first, so a stored link tagged for someone else
 * can never carry their tag, and a repeated or differently-cased `Tag=` cannot
 * survive next to ours.
 */
function withAmazonAssociateTag(u: URL): string {
  for (const key of [...u.searchParams.keys()]) {
    const k = key.toLowerCase();
    const isAssociateRef = k === "ref_" && /^as_li/i.test(u.searchParams.get(key) || "");
    if (AMAZON_ASSOCIATE_PARAMS.has(k) || isAssociateRef) u.searchParams.delete(key);
  }
  u.searchParams.set("tag", AMAZON_ASSOCIATE_TAG);
  return u.toString();
}

/**
 * Normalize a raw `books.amazon_url` for safe CTA rendering. Repairs the
 * dominant data-quality bug in `books.amazon_url` (≈23% of rows) where a
 * `/dp/<ASIN>` path carries a 22-character "ASIN" that is actually a valid
 * 10-char ASIN concatenated with a 12-char hex hash, e.g.
 *
 *     /dp/148145731490a4537824dd  →  /dp/1481457314
 *     /dp/B08DC19QY8e97bee4139c6  →  /dp/B08DC19QY8
 *     /dp/B00BSBVK4Ae293cb7549ed  →  /dp/B00BSBVK4A
 *
 * Without this repair, Amazon's product lookup fails on the broken ASIN and
 * the user lands on a "page not found" page — the commercial click is wasted
 * and reads as broken to the user.
 *
 * Behavior:
 *   - null / undefined / empty / non-string         → null
 *   - URL fails parse / non-http(s) protocol         → null
 *   - Non-Amazon host (per `isAmazonUrl`)            → null
 *     (lets the caller suppress the CTA cleanly)
 *   - Short links (amzn.to, amzn.com, a.co)          → null
 *     (they redirect to a URL we cannot tag, so they are never emitted)
 *
 * Every URL returned carries `tag=bookmention0c-20` and no other Associates
 * tag: an existing tag is replaced, never kept (see `withAmazonAssociateTag`).
 *   - Already-valid `/dp/<10-char-ASIN>` URLs        → returned unchanged
 *   - 22-char `/dp/` candidate whose first 10 chars
 *     match the ASIN/ISBN-10 shape `[A-Z0-9]{10}`    → truncated to first 10
 *   - Search URLs (`/s?…`) and other Amazon paths    → returned unchanged
 *   - Other malformed lengths (5, 6, 11, …)          → returned unchanged
 *     (too uncertain to auto-repair)
 *
 * Preserves: protocol, host (including regional TLDs like amazon.ca),
 * query string, and any pre/post-ASIN path segments (so the canonical
 * `/Some-Book-Title/dp/<ASIN>/ref=…` SEO form is preserved).
 *
 * Does NOT:
 *   - rewrite hosts
 *   - convert non-Amazon URLs into Amazon URLs
 *   - touch any tracking parameters
 *
 * Apply at the CTA render site only — never write the normalized value back
 * to the database from this helper.
 */
export function normalizeAmazonUrl(url: string | null | undefined): string | null {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }

  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (!isAmazonUrl(trimmed)) return null;

  // Short links redirect somewhere we cannot put our tag on. Drop them rather
  // than emit an untagged (or someone else's tagged) Amazon link.
  if (isAmazonShortLink(u.hostname)) return null;

  const VALID_ASIN = /^[A-Z0-9]{10}$/i;
  const m = u.pathname.match(/^(.*\/dp\/)([^\/?#]+)(.*)$/);

  if (m) {
    const [, prefix, candidate, suffix] = m;

    if (!VALID_ASIN.test(candidate)) {
      const repaired = candidate.slice(0, 10);
      if (candidate.length === 22 && VALID_ASIN.test(repaired)) {
        u.pathname = `${prefix}${repaired.toUpperCase()}${suffix}`;
      }
    }
  }

  return withAmazonAssociateTag(u);
}

export function isValidRating(value: unknown): boolean {
  if (value == null) return false;
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 && n <= 5;
}

export function formatRating(value: unknown): number | null {
  if (!isValidRating(value)) return null;
  return Math.round(Number(value) * 10) / 10;
}

/**
 * Formats a confidence_score value for display.
 * - null/undefined → null
 * - 0 < v <= 1 → convert to percentage (multiply by 100)
 * - 1 < v <= 100 → display as percentage
 * - v > 100 → null (invalid)
 */
export function formatConfidence(value: unknown): string | null {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 100) return null;
  if (n <= 1) return Math.round(n * 100) + "%";
  return Math.round(n) + "%";
}

// --- Language / junk detection ---

const NON_ENGLISH_MARKERS = [
  // Spanish
  /\bel libro\b/i, /\btraducido\b/i, /\bvendidos\b/i, /\bla historia\b/i,
  /\bidomas\b/i, /\bcomenzado\b/i, /\bhumanidad\b/i, /\baños\b/i,
  /\busted\b/i, /\busted\b/i, /\bmuchos\b/i, /\bnuestra\b/i,
  // Indonesian
  /\btanggal terbit\b/i, /\binformasi lainnya\b/i, /\bhalaman\b/i,
  /\bpenerbit\b/i, /\boleh\b/i,
  // French
  /\best un\b/i, /\bdans le\b/i, /\bpour les\b/i, /\bplus de\b/i,
  // German
  /\bund die\b/i, /\bfür die\b/i, /\bbuch ist\b/i,
];

// Common English stopwords — high ratio suggests English text
const ENGLISH_STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "in", "on", "at", "to", "for",
  "of", "with", "by", "from", "is", "are", "was", "were", "be", "been",
  "this", "that", "it", "its", "he", "she", "they", "his", "her", "their",
  "has", "have", "had", "not", "no", "who", "which", "will", "can", "may",
  "one", "all", "about", "more", "some", "than", "also", "when", "into",
]);

export function isLikelyEnglish(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  const trimmed = text.trim();
  if (trimmed.length < 50) return true; // too short to judge
  for (const m of NON_ENGLISH_MARKERS) {
    if (m.test(trimmed)) return false;
  }
  const words = trimmed.toLowerCase().split(/[\s,.;:!?"']+/).filter(Boolean);
  if (words.length < 10) return true;
  const stopwordCount = words.filter((w) => ENGLISH_STOPWORDS.has(w)).length;
  const ratio = stopwordCount / words.length;
  if (ratio < 0.1) return false;

  // Check for high ratio of accented/non-ASCII letters
  const nonAsciiWords = words.filter((w) => /[^\x00-\x7F]/.test(w));
  if (nonAsciiWords.length / words.length > 0.2) return false;

  return true;
}

const SCRAPED_JUNK_PATTERNS = [
  /goodreads\s*profile/i,
  /books\s*read\s*section/i,
  /description\s*not\s*available/i,
  /no\s*description\s*available/i,
  // Internal/placeholder review text that must never reach public pages
  /description\s*is\s*being\s*reviewed/i,
  /description\s*pending/i,
  /description\s*coming\s*soon/i,
  /placeholder\s*description/i,
  /under\s*review/i,
  /coming\s*soon[\s.]*$/i,
  /^\s*to\s*be\s*added/i,
  /^\s*tbd[\s.]*$/i,
  /^\s*$/,
];

export function isUsefulDescription(value: string | null | undefined): boolean {
  if (!value || typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length < 80) return false;
  for (const pattern of SCRAPED_JUNK_PATTERNS) {
    if (pattern.test(trimmed)) return false;
  }
  if (!isLikelyEnglish(trimmed)) return false;
  return true;
}

/**
 * Mojibake left by the import: curly quotes and apostrophes turned into "?"
 * ("If you?re", "?fascinating account?"). A real question mark is followed by a
 * space or the end of the text, never directly by a letter.
 */
export function hasQuestionMarkMojibake(value: string | null | undefined): boolean {
  return /[A-Za-z0-9]\?[A-Za-z]|(?:^|\s)\?[A-Za-z]/.test(String(value || ""));
}

/**
 * Whether a book description may be shown to readers (page body, meta
 * description, JSON-LD). Stricter than isUsefulDescription, which also gates
 * indexability and is left as it was: a book whose only problem is a bad
 * description should lose the description, not its page.
 */
export function isDisplayableBookDescription(description: string | null | undefined): boolean {
  return isUsefulDescription(description) && !hasQuestionMarkMojibake(description);
}

// Common placeholder strings authors / scrapers sometimes write into a bio
// when the real value is unknown. Treated as missing data; would render as
// noise if shown. The check is case-insensitive on a trimmed value.
const PERSON_BIO_PLACEHOLDERS = new Set([
  "null",
  "undefined",
  "n/a",
  "na",
  "none",
  "tbd",
  "coming soon",
  "to be added",
  "-",
]);

/**
 * Lighter-weight bio gate for person detail pages. Phase A backfilled
 * hand-curated one-sentence bios (44–109 chars) for hub-visible recommenders,
 * many of which fall below the 80-char threshold isUsefulDescription was
 * tuned for (long AI-generated book descriptions with scrape-junk detection).
 *
 * Accepts any non-empty, non-placeholder string >= 20 chars. Does NOT run
 * the English-language detection or the SCRAPED_JUNK_PATTERNS check — those
 * were designed for book descriptions imported from the wild, not for short
 * hand-written person bios.
 *
 * Returns false for:
 *   - null / undefined / non-string
 *   - empty after trim
 *   - trimmed length < 20
 *   - case-insensitive placeholder strings (null / undefined / n/a / none /
 *     tbd / coming soon / to be added / "-")
 *
 * Used by src/app/people/[slug]/page.tsx for the visible bio paragraph.
 * The SEO meta-description fallback and the JSON-LD `description` field on
 * the same page still use isUsefulDescription — they have different audience
 * (Google crawler) and tighter quality requirements.
 */
export function isUsefulPersonBio(value: string | null | undefined): boolean {
  if (!value || typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length < 20) return false;
  if (PERSON_BIO_PLACEHOLDERS.has(trimmed.toLowerCase())) return false;
  return true;
}

/**
 * Launch-safety predicate: detect bare-surname alias rows that carry no
 * profile signals. These rows (e.g. `hitchens`, `brand`, `watson`,
 * `sabatini`, `rowling`, `harris`) typically aggregate book recommendations
 * from many distinct recommenders sharing a surname, with the result that
 * a single anonymous "Hitchens" entry can outrank the canonical
 * "Christopher Hitchens" by raw recommendation count.
 *
 * Returns true when ALL of the following hold:
 *   - `name` has no whitespace after trim (single-token surname only)
 *   - `role` is empty / null / whitespace-only
 *   - `bio`  is empty / null / whitespace-only
 *   - `avatar_url` is empty / null / whitespace-only
 *
 * Used as a structural filter on listing surfaces (the `/people` hub and
 * the book-detail "Recommended by notable people" face grid). Direct
 * `/people/<slug>` pages remain reachable — the row is preserved in the
 * database and accessible at its URL; only its prominence on listing
 * surfaces is suppressed. Reversible by populating any one of role / bio /
 * avatar_url, or by removing this helper from the relevant call site.
 */
export function isProfilelessSurnameAlias(p: {
  name: string | null | undefined;
  role: string | null | undefined;
  bio: string | null | undefined;
  avatar_url: string | null | undefined;
}): boolean {
  const name = (p.name || "").trim();
  if (isAggregateRecommender(name)) return true;
  if (!name) return false;             // empty-name rows handled by other guards
  if (name.includes(" ")) return false; // multi-token names are out of scope
  const role = (p.role || "").trim();
  const bio = (p.bio || "").trim();
  const avatar = (p.avatar_url || "").trim();
  return !role && !bio && !avatar;
}

/**
 * Import artefacts stored as people: "Book Recommendations (43 Books)" is the heading of a source
 * page, not a person. They must never be named, or counted, as a recommender.
 */
export function isAggregateRecommender(name: string | null | undefined): boolean {
  return /^book recommendations?\s*\(\d+ books?\)$/i.test((name || "").trim());
}

/**
 * True when the source itself ties a quote to this person: their own site, their own tweet, or a URL /
 * source name carrying their surname. A quote on an interview or round-up page can belong to anyone on
 * that page (one tim.blog quote is stored against eight people), so passing getProofDisplaySafety is not
 * enough where a page shows a quote away from the person's own profile.
 */
export function isQuoteTiedToPerson(proof: ProofItem, person: PersonItem): boolean {
  // "Steve Jobs and I definitely read ..." is someone else talking about him.
  if (person.name && (proof.quote || "").toLowerCase().includes(person.name.trim().toLowerCase())) return false;
  const url = (proof.source_url || "").trim();
  const handle = (person.twitter_handle || "").trim().replace(/^@/, "").toLowerCase();
  const tweet = twitterStatusHandle(url);
  if (tweet) return !!handle && tweet === handle;
  const parts = (person.name || "").toLowerCase().split(/\s+/).map((x) => x.replace(/[^a-z0-9]/g, "")).filter(Boolean);
  const surname = parts[parts.length - 1] || "";
  if (parts.length < 2 || surname.length < 4) return false;
  const words = `${url} ${proof.source_name || ""}`.toLowerCase().split(/[^a-z0-9]+/);
  // "gatesnotes.com" and "jamesclear.com" run the name into the host, so the host is matched loosely.
  let host = "";
  try { host = new URL(url).hostname.replace(/^www\./, "").replace(/[^a-z0-9]/g, ""); } catch { return false; }
  const hostMatch = host.includes(parts.join("")) || (surname.length >= 5 && host.startsWith(surname));
  return hostMatch || (words.includes(surname) && words.includes(parts[0]));
}

export function cleanDescription(value: string | null | undefined, maxLength = 700): string | null {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) return trimmed;
  const cut = trimmed.slice(0, maxLength);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > maxLength * 0.8 ? cut.slice(0, lastSpace) : cut) + "…";
}

export function uniqueByNormalizedText<T>(items: T[], key: keyof T): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const raw = item[key];
    if (raw == null) return true;
    const norm = String(raw).replace(/\s+/g, " ").trim().toLowerCase();
    if (!norm) return true;
    if (seen.has(norm)) return false;
    seen.add(norm);
    return true;
  });
}

/**
 * Parse a recommendation source_url that may contain one or more URLs joined in dirty ways.
 *
 * Handles:
 *  - " | " separated (pipe joined)
 *  - ",%20" / ", " / "," followed by http (comma joined, with or without URL-encoded space)
 *  - adjacent concatenation: "http…http…" with no separator
 *  - malformed single-slash prefix: "https:/twitter.com" -> "https://twitter.com"
 *
 * Does NOT split:
 *  - web.archive.org URLs (the embedded http:// is part of the archive path)
 *  - encoded params like `?ref_url=https%3A%2F%2F…` (no literal `://`, so untouched)
 *
 * Returns deduped, validated http(s) URLs (may be empty).
 */
export function hasPipeAggregate(value: string | null | undefined): boolean {
  if (!value) return false;
  return value.includes("|");
}

export function isMetadataOrPurchaseSourceUrl(url: string | null | undefined): boolean {
  if (!url) return true;
  // Amazon short links (amzn.to, a.co) don't contain "amazon." but are still
  // purchase links; they can't be tagged, so they never count as a source.
  if (isAmazonUrl(url.trim())) return true;
  const uLower = url.toLowerCase().trim();
  return [
    "books.google.",
    "google.com/books",
    "amazon.",
    "goodreads.",
    "openlibrary.",
    "covers.openlibrary.",
    "books.googleusercontent.",
  ].some((bad) => uLower.includes(bad)) ||
  /\.(png|jpe?g|gif|webp|svg|tiff|bmp)$/i.test(uLower);
}

export function parseSourceUrls(raw: string | null | undefined): string[] {
  if (!raw || typeof raw !== "string") return [];
  const s = raw.trim();
  if (!s) return [];

  // 1) explicit separators: pipe, or comma(+ optional %20/space) immediately before http
  const initial = s.split(/\s*\|\s*|,\s*(?:%20)?\s*(?=https?:\/)/);

  const out: string[] = [];
  for (let chunk of initial) {
    chunk = chunk.trim();
    if (!chunk) continue;

    // archive.org legitimately embeds a second http:// — keep whole
    if (chunk.includes("web.archive.org")) {
      out.push(chunk);
      continue;
    }

    // 2) adjacent concatenation: insert a split before a literal http(s):// preceded by non-space.
    //    encoded `%2F%2F` params never contain a literal `://`, so they survive untouched.
    const subs = chunk.split(/(?<=\S)(?=https?:\/\/)/);
    for (const sub of subs) {
      const t = sub.trim();
      if (t) out.push(t);
    }
  }

  // 3) normalize + validate + dedupe
  const seen = new Set<string>();
  const final: string[] = [];
  for (let u of out) {
    u = u.trim().replace(/^,+/, "").replace(/,+$/, "").trim();
    while (u.endsWith("%20")) u = u.slice(0, -3).trim();
    // malformed single-slash prefix: "https:/twitter.com" -> "https://twitter.com"
    u = u.replace(/^(https?):\/(?!\/)/i, "$1://");
    if (!/^https?:\/\//i.test(u)) continue;
    try {
      // strict URL validation
      // eslint-disable-next-line no-new
      new URL(u);
    } catch {
      continue;
    }

    if (isMetadataOrPurchaseSourceUrl(u)) continue;

    if (!seen.has(u)) {
      seen.add(u);
      final.push(u);
    }
  }
  return final;
}

// ─────────────────────────────────────────────────────────────────────────────
// List ranking — used by Appears In and related-list selection
// ─────────────────────────────────────────────────────────────────────────────

const BROAD_PARENT_SLUGS = new Set([
  "nonfiction", "fiction", "social-sciences", "science", "history", "business",
  "children", "psychology", "personal-development", "art", "philosophy", "hobbies",
  "politics", "spirituality", "sports", "technology", "humor", "comics", "poetry",
  "design", "nature", "sociology", "math", "physics", "biology", "education",
  "food", "travel", "writing", "music", "film", "fashion", "gardening",
]);

const META_SLUGS = new Set(["most-recommended-books"]);

export type RankedList = {
  id: string;
  slug: string;
  title: string;
  description?: string | null;
  book_count?: number | null;
  // optional join-info from book_lists
  rank?: number | null;
};

/**
 * Rank book→list memberships so "Appears In" prefers narrow topic lists.
 *
 * Priority tiers:
 *   1. Topic lists (slug starts with "best-")
 *   2. Other narrow lists (not broad parent, not meta)
 *   3. Meta lists (most-recommended-books)
 *   4. Broad parents (nonfiction/fiction/business/…)
 *
 * Within each tier, prefer:
 *   - smaller book_count (more specific)
 *   - lower membership rank (closer to position 1) if available
 */
export function rankBookAppearsInLists<T extends RankedList>(lists: T[], topN = 8): T[] {
  const tier = (s: string): number => {
    const slug = (s || "").toLowerCase();
    if (slug.startsWith("best-")) return 1;
    if (META_SLUGS.has(slug)) return 3;
    if (BROAD_PARENT_SLUGS.has(slug)) return 4;
    return 2;
  };
  const score = (l: T): [number, number, number] => [
    tier(l.slug),
    typeof l.book_count === "number" && l.book_count > 0 ? l.book_count : 1e9,
    typeof l.rank === "number" && l.rank > 0 ? l.rank : 1e9,
  ];
  return [...lists]
    .sort((a, b) => {
      const [ta, ba, ra] = score(a);
      const [tb, bb, rb] = score(b);
      if (ta !== tb) return ta - tb;
      if (ba !== bb) return ba - bb;
      return ra - rb;
    })
    .slice(0, topN);
}

export function isBroadParentSlug(slug: string | null | undefined): boolean {
  return BROAD_PARENT_SLUGS.has((slug || "").toLowerCase());
}

export function isMetaListSlug(slug: string | null | undefined): boolean {
  return META_SLUGS.has((slug || "").toLowerCase());
}

export function isTopicListSlug(slug: string | null | undefined): boolean {
  return (slug || "").toLowerCase().startsWith("best-");
}

/**
 * Heuristic guard against obviously-not-a-book titles imported from dirty sources.
 * Filters out:
 *   - pure numeric strings: "1421", "1944.0", "2034.0"
 *   - bare datetime stamps: "2001-03-05 00:00:00", "2023-06-24 00:00:00"
 *   - empty / single-char / whitespace
 *
 * Returns true for anything that looks like a real title (default-allow).
 * DISPLAY-side filter only — does not delete or modify any row.
 */
export function isProbablyValidBookTitle(title: string | null | undefined): boolean {
  if (!title) return false;
  const s = String(title).trim();
  if (s.length < 2) return false;
  // pure number with optional decimals: 1421, 1944.0
  if (/^\d+(?:\.\d+)?$/.test(s)) return false;
  // date or datetime: 2001-03-05, 2001-03-05 00:00:00
  if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/.test(s)) return false;
  return true;
}

/**
 * Display-only sanitiser for editorial text. Replaces the bookish jargon "DNF"
 * with plain-English equivalents so public readers aren't confronted with it.
 *   - "you'll (likely) DNF"     → "you'll likely put it down"
 *   - "likely DNF point"        → "likely drop-off point"
 *   - "likely DNF"              → "likely lose interest"
 *   - "DNF point"               → "drop-off point"
 *   - "DNF if …"                → "lose interest if …"
 *   - bare "DNF" / "dnf"        → "lose interest"
 *
 * Does NOT mutate stored data. Apply at render time only. Conservative: meaning is
 * preserved, no aggressive rewriting beyond the specific jargon term.
 */
/**
 * Presentational cleanup for a pulled quote.
 *
 * These are largely tweets, so 87 of the 600 quotes that currently display
 * open with the handles the author was replying to — "@ribas_artur
 * @LauraHuangLA I know of no other collections of interviews with founders".
 * As a pull-quote on the page that is the whole point of this site, that reads
 * as broken data even though the words are genuine.
 *
 * Stripped at DISPLAY time, not in the database: the mentions are part of the
 * original post, and removing them from storage would lose fidelity we cannot
 * recover. The stored row stays exactly as captured.
 *
 * Only leading mentions go. A handle inside the sentence is usually load-
 * bearing ("as @pmarca put it"), so it stays.
 */
export function cleanQuoteText(value: string | null | undefined): string {
  let t = String(value || "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  // Reply chains can carry several handles before the first real word.
  t = t.replace(/^(?:RT\s+)?(?:@[A-Za-z0-9_]{1,30}[\s,:]+)+/u, "").trim();
  // A stripped trailing link often leaves a dangling connector.
  t = t.replace(/[\s,:;\-–—]+$/u, "").trim();
  // Re-capitalise only when the sentence now starts mid-flow in lowercase.
  if (t && /^[a-z]/.test(t)) t = t.charAt(0).toUpperCase() + t.slice(1);
  return t;
}

export function sanitizeEditorialText(text: string | null | undefined): string {
  if (!text) return "";
  let s = String(text);
  // Order matters — more specific phrases first.
  s = s.replace(/\byou(?:'|’)ll\s+likely\s+DNF\b/gi, "you'll likely put it down");
  s = s.replace(/\byou(?:'|’)ll\s+DNF\b/gi, "you'll put it down");
  s = s.replace(/\blikely\s+DNF\s+point\b/gi, "likely drop-off point");
  s = s.replace(/\blikely\s+DNF\b/gi, "likely lose interest");
  s = s.replace(/\bDNF\s+point\b/gi, "drop-off point");
  s = s.replace(/\bDNF\s+if\b/gi, "lose interest if");
  s = s.replace(/\bDNF\b/g, "lose interest");
  s = s.replace(/\bdnf\b/g, "lose interest");
  return s;
}

/**
 * Alt text for a book cover image.
 *
 * A bare title ("Army of None") duplicates the visible caption directly
 * beside it and tells an image crawler nothing the surrounding text does not
 * already say. Naming the artefact and the author describes what the image
 * actually shows and carries the author entity into image search.
 */
export function coverAltText(
  title: string | null | undefined,
  author?: string | null,
): string {
  const t = String(title || "").trim();
  if (!t) return "Book cover";
  const a = String(author || "").trim();
  return a ? `Book cover for “${t}” by ${a}` : `Book cover for “${t}”`;
}

/**
 * Repair Windows-1252 smart punctuation that survived import as `_x00NN_`
 * escapes — "Matt D_x0092_Avella" should read "Matt D’Avella".
 *
 * This is a render-time guard, not a substitute for fixing the stored value:
 * the escapes are scattered through book descriptions as well as names, and a
 * page should never show one even if a row was missed by a backfill. Mirrors
 * repairEncoding() in scripts/backfill_people_meta.js — keep the two in step.
 */
export function repairEncoding(value: string | null | undefined): string {
  if (!value) return "";
  return String(value)
    .replace(/_x0091_|_x0092_|_x2018_|_x2019_/g, "’")
    .replace(/_x0093_|_x0094_|_x201C_|_x201D_/g, '"')
    .replace(/_x0096_|_x0097_|_x2013_|_x2014_/g, "—")
    .replace(/_x0085_/g, "…")
    .replace(/_x00A0_/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Where reasonable, repair a numeric-looking title like "1984.0" into "1984".
 * Only repairs strings of the form integer + ".0" (the common Excel-as-float export).
 * Returns the original string when no safe repair applies.
 */
export function repairNumericTitle(title: string | null | undefined): string {
  const s = String(title || "").trim();
  if (!s) return s;
  const m = s.match(/^(\d{1,5})\.0+$/);
  if (m) return m[1];
  return s;
}

// ─────────────────────────────────────────────────────────────────────────────
// Editorial field parsing — robust against shape variability and junk
// ─────────────────────────────────────────────────────────────────────────────

const KNOWN_ACRONYMS = new Set([
  "CEO", "CFO", "CTO", "COO", "CIA", "FBI", "AI", "API", "DNA", "UX", "UI", "ML",
  "MIT", "NSA", "PM", "CMO", "VP", "HR", "PR", "QA", "VC", "MBA", "PhD",
]);

/**
 * Parse a best_for / not_for / key_themes value into a clean array of strings,
 * regardless of how it arrives from production (PostgREST may return text, text[],
 * JSON-encoded array string, or null depending on column type and write history).
 *
 * Rules:
 *  - array of strings → use as-is
 *  - JSON-encoded array string ('["a","b"]') → parse
 *  - pipe-joined string ("a | b | c") → split on "|"
 *  - newline-separated → split on \n
 *  - semicolon-separated, ONLY when every part is meaningful → split on ";"
 *  - otherwise → one item containing the whole sentence
 *  - never spread a string into characters
 *  - strip leading bullets ("-", "•", "*", "–", "—") and list numbers ("1.", "2)")
 *  - drop items shorter than `minLen` unless they are a known acronym
 *  - dedupe (case-insensitive)
 *  - cap at `maxItems`
 *  - if the resulting list looks like single-character junk (>50% items length 1),
 *    return [] so the UI can hide the section instead of rendering huge empty cards
 *
 * Optional `maxItemLength` truncates each item with an ellipsis — useful for chips
 * where parenthetical mega-phrases would otherwise dominate the layout.
 */
export function parseEditorialList(
  raw: unknown,
  opts: { maxItems?: number; minLen?: number; maxItemLength?: number } = {},
): string[] {
  const maxItems = opts.maxItems ?? 4;
  const minLen = opts.minLen ?? 8;
  const maxItemLength = opts.maxItemLength;
  if (raw == null) return [];

  // 1) Collect raw items into a flat string list, by shape.
  let items: string[] = [];

  if (Array.isArray(raw)) {
    items = raw.filter((x): x is string => typeof x === "string");
  } else if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return [];

    // 1a) JSON-encoded array
    if ((s.startsWith("[") && s.endsWith("]")) || (s.startsWith("{") && s.endsWith("}"))) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) {
          items = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        // fall through to delimiter detection
      }
    }
    // 1b) Pipe-joined
    if (items.length === 0 && s.includes("|")) {
      items = s.split("|");
    }
    // 1c) Newline-separated (after pipe — pipe takes priority)
    if (items.length === 0 && /\r?\n/.test(s)) {
      items = s.split(/\r?\n/);
    }
    // 1d) Semicolon-separated — ONLY when each piece is reasonably long, to avoid
    //     splitting natural sentences that contain a semicolon.
    if (items.length === 0 && s.includes(";")) {
      const parts = s.split(";").map((t) => t.trim()).filter(Boolean);
      if (parts.length >= 2 && parts.every((p) => p.length >= minLen)) {
        items = parts;
      }
    }
    // 1e) Plain sentence → one item.  CRITICALLY: never split into characters.
    if (items.length === 0) {
      items = [s];
    }
  } else {
    // not array, not string — give up
    return [];
  }

  // 2) Clean each item.
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const r of items) {
    let s = String(r ?? "").trim();
    if (!s) continue;
    // strip leading bullet glyphs
    s = s.replace(/^[\-•–—*]+\s*/, "");
    // strip list numbering "1." / "1)"
    s = s.replace(/^\d+[.)]\s*/, "");
    // strip wrapping quotes
    s = s.replace(/^["“]+|["”]+$/g, "");
    s = s.trim();
    if (!s) continue;

    const tooShort = s.length < minLen;
    if (tooShort) {
      // allow well-known acronyms ("CEO", "AI"), reject everything else short
      if (!KNOWN_ACRONYMS.has(s.toUpperCase())) continue;
    }
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    if (maxItemLength && s.length > maxItemLength) {
      s = s.slice(0, maxItemLength - 1).trimEnd() + "…";
    }
    cleaned.push(s);
    if (cleaned.length >= maxItems) break;
  }

  // 3) Junk guard — if more than half the items are length 1 (the char-bullet bug),
  //    return [] so the section hides instead of rendering a tall empty card.
  if (cleaned.length > 0) {
    const shortRatio = cleaned.filter((x) => x.length <= 1).length / cleaned.length;
    if (shortRatio > 0.5) return [];
  }
  return cleaned;
}

export interface ProofItem {
  quote?: string | null;
  source_url?: string | null;
  source_name?: string | null;
  confidence_score?: number | string | null;
  book?: {
    slug?: string | null;
    title?: string | null;
  } | null;
}

export interface PersonItem {
  slug: string;
  name: string;
  /** Own X/Twitter handle, no "@". Null/absent = unknown, so tweets are not judged. */
  twitter_handle?: string | null;
}

/** Account name from a twitter.com / x.com status URL, lower-cased; null for any other URL. */
export function twitterStatusHandle(url: string | null | undefined): string | null {
  const m = /^https?:\/\/(?:www\.|mobile\.)?(?:twitter|x)\.com\/([^/?#]+)\/status/i.exec((url || "").trim());
  return m ? m[1].toLowerCase() : null;
}

export interface ProofDisplaySafety {
  isSafe: boolean;
  showQuote: boolean;
  showSource: boolean;
  cardCue: "proof" | "link" | "none";
  warningText: string | null;
  displayQuote: string | null;
}

const SHREDDED_SURNAMES = [
  "gates", "ferriss", "ravikant", "obama", "zuckerberg", "collison", "andreessen",
  "graham", "peterson", "winfrey", "musk", "buffett", "clear", "altman", "dalio"
];

export function getProofDisplaySafety(
  proof: ProofItem,
  person: PersonItem
): ProofDisplaySafety {
  const quote = (proof.quote || "").trim();
  const sourceUrl = (proof.source_url || "").trim();
  const sourceName = (proof.source_name || "").trim();
  
  const rawScore = proof.confidence_score;
  let isLowConf = true;
  if (rawScore !== null && rawScore !== undefined) {
    const score = parseFloat(String(rawScore));
    if (Number.isFinite(score) && score >= 70) {
      isLowConf = false;
    }
  }

  const hasPipeQuote = quote.includes("|");
  const hasPipeSource = sourceUrl.includes("|");
  const isMetadata = isMetadataOrPurchaseSourceUrl(sourceUrl);
  const sourceUrls = parseSourceUrls(sourceUrl);

  // Stricter Trust/Provenance rules:
  // A source is trustworthy only if it has exactly one parsed URL, has no pipes, and is not a metadata link
  //
  // A tweet from a different account is someone else's words, not this
  // person's recommendation: in a comparison with another site every tweet it
  // cited was from the person's own account, whereas ~40% of ours here were
  // not. When we know the person's handle, hide a source/quote from any other
  // account. With no handle on file we can't judge, so behaviour is unchanged.
  const knownHandle = (person?.twitter_handle || "").trim().replace(/^@/, "").toLowerCase();
  const tweetHandle = twitterStatusHandle(sourceUrls[0]);
  const foreignTweet = !!knownHandle && !!tweetHandle && tweetHandle !== knownHandle;
  const showSource = sourceUrls.length === 1 && !hasPipeSource && !isMetadata && !foreignTweet;
  const showQuote = showSource && quote.length >= 50 && !hasPipeQuote && !isLowConf;

  // Mismatch Check
  let likelyMismatch = false;
  if (showQuote && person && person.name) {
    const pNameLower = person.name.toLowerCase();
    const pParts = pNameLower.split(" ");
    const lastName = pParts[pParts.length - 1];
    const firstName = pParts[0];

    const snLower = sourceName.toLowerCase();
    const suLower = sourceUrl.toLowerCase();

    for (const surname of SHREDDED_SURNAMES) {
      if (snLower.includes(surname) || suLower.includes(surname)) {
        if (!pNameLower.includes(surname) && 
            !snLower.includes(lastName) && !suLower.includes(lastName) &&
            !snLower.includes(firstName) && !suLower.includes(firstName)) {
          likelyMismatch = true;
          break;
        }
      }
    }
  }

  const finalShowQuote = showQuote && !likelyMismatch;

  // A source on the person's own site (jamesclear.com, paulgraham.com, ...)
  // is the best attribution there is: they published it themselves. Such a
  // card has no quote by design, so it must not carry the "attribution could
  // not be safely verified" warning meant for third-party sources.
  const sourceHost = (() => {
    try { return new URL(sourceUrls[0] || "").hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; }
  })();
  const nameParts = (person?.name || "").toLowerCase().split(/\s+/).filter(Boolean);
  const squashedName = nameParts.join("").replace(/[^a-z0-9]/g, "");
  const surname = (nameParts[nameParts.length - 1] || "").replace(/[^a-z0-9]/g, "");
  const isOwnSite =
    showSource &&
    sourceHost !== "" &&
    ((squashedName.length >= 6 && sourceHost.replace(/[^a-z0-9]/g, "").includes(squashedName)) ||
      (surname.length >= 5 && sourceHost.split(".")[0].replace(/[^a-z0-9]/g, "").includes(surname)));

  let cardCue: "proof" | "link" | "none" = "none";
  if (finalShowQuote && showSource) {
    cardCue = "proof";
  } else if (showSource) {
    cardCue = "link";
  }

  const warningText = !finalShowQuote && showSource && !isOwnSite
    ? "We found a public source for this recommendation, but quote text is hidden because attribution could not be safely verified."
    : null;

  return {
    isSafe: finalShowQuote,
    showQuote: finalShowQuote,
    showSource,
    cardCue,
    warningText,
    // Cleaned only for display; the stored row keeps the original post text.
    displayQuote: finalShowQuote ? cleanQuoteText(quote) : null
  };
}



export function normalizeOutboundUrl(url: string | null | undefined): string | null {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  if (!isValidHttpUrl(trimmed)) return null;
  if (isAmazonUrl(trimmed)) return normalizeAmazonUrl(trimmed);

  return trimmed;
}
