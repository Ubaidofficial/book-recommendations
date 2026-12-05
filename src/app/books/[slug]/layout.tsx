import { notFound, permanentRedirect } from "next/navigation";
import { getBookBySlugCached, getBookRedirectSlug } from "@/lib/data";

/**
 * Real HTTP status codes for book URLs that don't resolve.
 *
 * This route has a loading.tsx, which wraps page.tsx in a Suspense boundary:
 * the skeleton is sent with HTTP 200 before the page runs, so the page's own
 * notFound() could only add a noindex tag to a 200 response (a "soft 404" to
 * Google; every other detail route already returned 404). A layout renders
 * outside that boundary, so checking here first gives a real 404, and a real
 * 308 for slugs merged into another book, before any HTML is sent.
 *
 * The lookup is the same cached read page.tsx and generateMetadata use, so a
 * found book costs no extra query. A read error throws (HTTP 500, not cached),
 * the same as before; it never turns a real book into a 404.
 */
export default async function BookSlugLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const book = await getBookBySlugCached(slug);
  if (!book) {
    const mergedInto = await getBookRedirectSlug(slug);
    if (mergedInto) permanentRedirect(`/books/${mergedInto}`);
    notFound();
  }
  return children;
}
