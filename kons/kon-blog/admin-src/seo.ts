/**
 * The editor's SEO score and checklist, as pure functions (the core computed them inside
 * BlogPostEditor; here they live apart so they are tested directly).
 *
 * Score, out of 100: title 20 (30-60 characters, 10 for any other non-empty length), slug 10,
 * content 20 (over 300 characters, 10 for less), excerpt 10 (120-160 characters, 5 for any other
 * non-empty length), meta title 10, meta description 10, featured image 10, tags 2 each up to 10.
 */

export interface SeoInput {
  title: string;
  slug: string;
  content: string;
  excerpt: string;
  seoOverrides: { metaTitle: string; metaDescription: string };
  featuredImageId: string;
  tags: ReadonlyArray<unknown>;
}

export function calculateSeoScore(data: SeoInput): number {
  let score = 0;
  let max = 0;

  // Title (20 points)
  max += 20;
  if (data.title.length >= 30 && data.title.length <= 60) score += 20;
  else if (data.title.length > 0) score += 10;

  // Slug (10 points)
  max += 10;
  if (data.slug.length > 0) score += 10;

  // Content (20 points)
  max += 20;
  if (data.content.length > 300) score += 20;
  else if (data.content.length > 0) score += 10;

  // Excerpt (10 points)
  max += 10;
  if (data.excerpt.length >= 120 && data.excerpt.length <= 160) score += 10;
  else if (data.excerpt.length > 0) score += 5;

  // SEO overrides (20 points)
  max += 20;
  if (data.seoOverrides.metaTitle) score += 10;
  if (data.seoOverrides.metaDescription) score += 10;

  // Featured image (10 points)
  max += 10;
  if (data.featuredImageId) score += 10;

  // Tags (10 points)
  max += 10;
  if (data.tags.length > 0) score += Math.min(data.tags.length * 2, 10);

  return Math.round((score / max) * 100);
}

/** What the header says about the score. */
export function seoVerdict(score: number): "SEO Optimized" | "SEO Needs Improvement" | "SEO Incomplete" {
  return score >= 80 ? "SEO Optimized" : score >= 50 ? "SEO Needs Improvement" : "SEO Incomplete";
}

/** The SEO tab's checklist, in the core's order. */
export function seoChecklist(data: SeoInput): Array<{ label: string; pass: boolean }> {
  return [
    { label: "Title is set", pass: data.title.length > 0 },
    { label: "Title length optimal (30-60)", pass: data.title.length >= 30 && data.title.length <= 60 },
    { label: "Slug is set", pass: data.slug.length > 0 },
    { label: "Content has 300+ chars", pass: data.content.length > 300 },
    { label: "Excerpt is set", pass: data.excerpt.length > 0 },
    { label: "Meta title optimized", pass: data.seoOverrides.metaTitle.length > 0 },
    { label: "Meta description optimized", pass: data.seoOverrides.metaDescription.length > 0 },
    { label: "Featured image selected", pass: !!data.featuredImageId },
    { label: "Has at least one tag", pass: data.tags.length > 0 },
  ];
}
