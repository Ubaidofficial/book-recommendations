import { Book, Person, BookList, Series } from "@/lib/data";
import { isValidHttpUrl, isUsefulDescription, isDisplayableBookDescription, normalizeAmazonUrl } from "@/lib/dataQuality";
import { sameAsFor, personSlugForAuthor } from "@/lib/entityLinks";
import { genreForBook } from "@/lib/bookGenres";
import { contentDates, SITE_NAME } from "@/lib/seo";

const BASE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://bookmentions.net";

/**
 * A WebPage / CollectionPage node carrying datePublished and dateModified.
 *
 * The date properties belong on the page, not on the entity it describes:
 * `dateModified` is a CreativeWork property, and an ItemList or a Person is
 * not one. `mainEntity` points at the entity's own `@id` so the page and the
 * entity stay linked. The dates come from contentDates(), so they are the
 * record's real publish and last-change times and are omitted when unknown.
 */
export function webPageNode({
  url,
  name,
  type = "WebPage",
  row,
  mainEntityId,
}: {
  url: string;
  name: string;
  type?: "WebPage" | "CollectionPage";
  row: { created_at?: string | null; published_at?: string | null; updated_at?: string | null } | null | undefined;
  mainEntityId?: string;
}): Record<string, unknown> {
  const dates = contentDates(row);
  const node: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": type,
    "@id": `${url}#webpage`,
    url,
    name,
    inLanguage: "en",
    isPartOf: { "@type": "WebSite", name: SITE_NAME, url: BASE_URL },
  };
  if (dates.published) node.datePublished = dates.published;
  if (dates.modified) node.dateModified = dates.modified;
  if (mainEntityId) node.mainEntity = { "@id": mainEntityId };
  return node;
}

/**
 * A Book node for use inside an ItemList.
 *
 * Carries the same `@id` the book's own page emits, so a title appearing on
 * ten list pages resolves to one entity rather than ten anonymous nodes that
 * happen to share a name — and the author resolves to their profile node when
 * they have one here.
 */
/**
 * The work's first-publication year as an ISO 8601 year ("1997"), only when the row carries a verified one
 * (books.first_published_year, from Open Library's record for the original work). Never an edition date.
 */
function verifiedPublicationYear(book: Book): string | undefined {
  const y = book.first_published_year;
  return typeof y === "number" && y > 0 && y <= new Date().getFullYear() ? String(y) : undefined;
}

function bookListItem(book: Book): Record<string, unknown> {
  const bookUrl = `${BASE_URL}/books/${book.slug}`;
  const item: Record<string, unknown> = {
    "@type": "Book",
    "@id": `${bookUrl}#book`,
    name: book.title,
    url: bookUrl,
  };
  if (book.author) {
    const author: Record<string, unknown> = { "@type": "Person", name: book.author };
    const authorSlug = book.author_slug || personSlugForAuthor(book.author);
    if (authorSlug) author["@id"] = `${BASE_URL}/people/${authorSlug}#person`;
    item.author = author;
  }
  if (isValidHttpUrl(book.cover_image_url)) item.image = book.cover_image_url;
  const genre = genreForBook(book.slug);
  if (genre) item.genre = genre;
  const published = verifiedPublicationYear(book);
  if (published) item.datePublished = published;
  return item;
}

export function bookJsonLd(book: Book | null, slug?: string): Record<string, unknown>[] {
  if (!book || !book.title) return [];
  
  const bookUrl = `${BASE_URL}/books/${slug || book.slug}`;

  const mainEntity: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Book",
    "@id": `${bookUrl}#book`,
    name: book.title,
    url: bookUrl,
    inLanguage: "en",
    mainEntityOfPage: bookUrl,
  };

  if (book.author) {
    // When the author has a page here, give the node that @id so the book and
    // the author profile resolve to one entity rather than two loose names.
    const author: Record<string, unknown> = { "@type": "Person", name: book.author };
    // author_slug is absent from the production schema, so fall back to
    // resolving the display name against published profiles.
    const authorSlug = book.author_slug || personSlugForAuthor(book.author);
    if (authorSlug) {
      const authorUrl = `${BASE_URL}/people/${authorSlug}`;
      author["@id"] = `${authorUrl}#person`;
      author.url = authorUrl;
      const authorSameAs = sameAsFor(authorSlug);
      if (authorSameAs.length > 0) author.sameAs = authorSameAs;
    }
    mainEntity.author = author;
  }
  if (book.isbn_13 || book.isbn_10) {
    mainEntity.isbn = book.isbn_13 || book.isbn_10;
  }
  // Books carried no genre at all — there is no genre column, so the only
  // classification was list membership, which schema.org cannot read.
  const genre = genreForBook(slug || book.slug);
  if (genre) mainEntity.genre = genre;
  if (isValidHttpUrl(book.cover_image_url)) {
    mainEntity.image = book.cover_image_url;
  }
  if (book.page_count && book.page_count > 0) {
    mainEntity.numberOfPages = book.page_count;
  }
  const published = verifiedPublicationYear(book);
  if (published) mainEntity.datePublished = published;
  if (isDisplayableBookDescription(book.description)) {
    mainEntity.description = book.description.trim();
  }

  // sameAs: assert this Book node's identity against its Amazon listing.
  // Safe where aggregateRating (removed below) is not — sameAs only claims
  // "this page and that URL describe the same thing," with no numeric value
  // to misrepresent. Site rule: every Amazon URL we emit carries our Associates
  // tag (normalizeAmazonUrl adds it), including this one.
  const amazonUrl = normalizeAmazonUrl(book.amazon_url);
  if (amazonUrl) {
    mainEntity.sameAs = [amazonUrl];
  }

  // No aggregateRating/Review markup here by design. `book.rating` and
  // `book.recommendation_count` measure how many notable people recommended
  // this book, not how many people rated or reviewed it — emitting
  // recommendation_count as schema.org `reviewCount` would misrepresent
  // recommendation data as review data, which violates Google's structured
  // data guidelines for review snippets (ratings must reflect genuine
  // reviews of the item) and risks the rich result being ignored or
  // actioned against. Re-add this block only once real, source-attributed
  // rating data exists (e.g. `amazon_rating` / `amazon_review_count`
  // columns), gated the same way the fields above are.

  const breadcrumbs = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Home", item: BASE_URL },
      { "@type": "ListItem", position: 2, name: "Books", item: `${BASE_URL}/books` },
      { "@type": "ListItem", position: 3, name: book.title, item: bookUrl },
    ],
  };

  return [
    mainEntity,
    breadcrumbs,
    webPageNode({ url: bookUrl, name: book.title, row: book, mainEntityId: `${bookUrl}#book` }),
  ];
}

export function personJsonLd(person: Person | null): Record<string, unknown>[] {
  if (!person) return [];
  const personUrl = `${BASE_URL}/people/${person.slug}`;
  
  const mainEntity: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Person",
    // A stable @id lets every other page that mentions this person point at
    // one node instead of minting an anonymous duplicate each time.
    "@id": `${personUrl}#person`,
    name: person.name,
    url: personUrl,
    mainEntityOfPage: personUrl,
  };

  // sameAs is the entity signal that reconciles this page with the person as
  // search engines already know them. Only verified links are present; see
  // entityLinks.ts for why an unverified one is worse than none.
  const sameAs = sameAsFor(person.slug);
  if (sameAs.length > 0) {
    mainEntity.sameAs = sameAs;
  }
  if (person.role && person.role.trim()) {
    mainEntity.jobTitle = person.role.trim();
  }
  if (person.bio && isUsefulDescription(person.bio)) {
    mainEntity.description = person.bio.trim();
  }
  if (isValidHttpUrl(person.avatar_url)) {
    mainEntity.image = person.avatar_url;
  }

  const breadcrumbs = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Home", item: BASE_URL },
      { "@type": "ListItem", position: 2, name: "People", item: `${BASE_URL}/people` },
      { "@type": "ListItem", position: 3, name: person.name, item: personUrl },
    ],
  };

  return [
    mainEntity,
    breadcrumbs,
    webPageNode({ url: personUrl, name: person.name, row: person, mainEntityId: `${personUrl}#person` }),
  ];
}

export function itemListJsonLd(
  list: BookList | null,
  books: Book[] | null,
  displayName?: string
): Record<string, unknown>[] {
  if (!list || !books) return [];
  const listUrl = `${BASE_URL}/lists/${list.slug}`;
  // The page's H1 ("Best Classic Books"), not the stored subject ("Classic"): one name for one entity.
  const name = displayName || list.title;

  const mainEntity: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "@id": `${listUrl}#list`,
    name,
    description: list.description || undefined,
    url: listUrl,
    numberOfItems: books.length,
    itemListElement: books.map((book, i) => ({
      "@type": "ListItem",
      position: i + 1,
      item: bookListItem(book),
    })),
  };

  const breadcrumbs = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Home", item: BASE_URL },
      { "@type": "ListItem", position: 2, name: "Reading Lists", item: `${BASE_URL}/lists` },
      { "@type": "ListItem", position: 3, name, item: listUrl },
    ],
  };

  return [
    mainEntity,
    breadcrumbs,
    webPageNode({ url: listUrl, name, type: "CollectionPage", row: list, mainEntityId: `${listUrl}#list` }),
  ];
}

/** FAQPage node for a page's visible Q&A section. Null when there is none. */
export function faqPageJsonLd(faq: { q: string; a: string }[]): Record<string, unknown> | null {
  if (faq.length === 0) return null;
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faq.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: { "@type": "Answer", text: f.a },
    })),
  };
}

export function seriesJsonLd(
  series: Series | null,
  books: Book[] | null,
  displayName?: string
): Record<string, unknown>[] {
  if (!series) return [];
  const seriesUrl = `${BASE_URL}/series/${series.slug}`;
  const name = displayName || series.title;

  const mainEntity: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "@id": `${seriesUrl}#list`,
    name,
    description: series.description || undefined,
    url: seriesUrl,
    numberOfItems: books?.length || 0,
    itemListElement: (books || []).map((book, i) => ({
      "@type": "ListItem",
      position: i + 1,
      item: bookListItem(book),
    })),
  };

  const breadcrumbs = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Home", item: BASE_URL },
      { "@type": "ListItem", position: 2, name: "Book Series", item: `${BASE_URL}/series` },
      { "@type": "ListItem", position: 3, name, item: seriesUrl },
    ],
  };

  return [
    mainEntity,
    breadcrumbs,
    webPageNode({ url: seriesUrl, name, type: "CollectionPage", row: series, mainEntityId: `${seriesUrl}#list` }),
  ];
}

export function websiteJsonLd(): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: "BookMentions",
    url: BASE_URL,
    potentialAction: {
      "@type": "SearchAction",
      target: {
        "@type": "EntryPoint",
        urlTemplate: `${BASE_URL}/books?q={search_term_string}`
      },
      "query-input": "required name=search_term_string"
    }
  };
}

export function organizationJsonLd(): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@type": "Organization",
    name: "BookMentions",
    url: BASE_URL,
    logo: `${BASE_URL}/apple-touch-icon.png`,
    description: "Tracks which books notable people recommend, and links the source where it can be tied to them.",
    email: "hello@bookmentions.net",
    publishingPrinciples: `${BASE_URL}/methodology`,
  };
}

export function collectionPageJsonLd({
  name,
  description,
  url,
  items,
}: {
  name: string;
  description: string;
  url: string;
  items?: { name: string; url: string }[];
}): Record<string, unknown> {
  const result: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: name,
    description: description,
    url: url,
  };
  if (items && items.length > 0) {
    result.mainEntity = {
      "@type": "ItemList",
      numberOfItems: items.length,
      itemListElement: items.map((item, idx) => ({
        "@type": "ListItem",
        position: idx + 1,
        url: item.url,
        name: item.name,
      })),
    };
  }
  return result;
}

export function breadcrumbListJsonLd(items: { name: string; path: string }[]): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, idx) => ({
      "@type": "ListItem",
      position: idx + 1,
      name: item.name,
      item: `${BASE_URL}${item.path}`,
    })),
  };
}
