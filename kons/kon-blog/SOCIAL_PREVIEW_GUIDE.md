# Guide: Social Media Preview

How a post looks when it is shared, and the routes that tell you.

The post editor of kon-blog's admin view (`<blog-posts>`, built from `admin-src/`) shows two
previews in its **SEO** tab, next to the SEO fields: a Google result and a social card (image,
title, description, site). They are drawn from the post as it is being edited, so they change as
you type.

The core's admin panel used to carry a larger `SocialPreview` component (per-platform tabs, A/B
comparison, image export). Nothing in the panel used it, and it was removed when the blog's
screens moved into this kon (kon-blog 2.2.0). The routes it read are still here.

---

## Routes

### Get SEO data

```bash
GET /api/blog/seo/:slug?preview=true&siteName=My%20Blog&baseUrl=https://example.com
```

`preview=true` works only with a staff session; anyone else gets 404 for an unpublished post.

### Validate image for WhatsApp

```bash
POST /api/blog/validate-image
{
  "imageUrl": "https://example.com/image.jpg",
  "width": 1200,
  "height": 630,
  "fileSize": 250000,
  "mimeType": "image/jpeg"
}
```

### Refresh Facebook cache

```bash
POST /api/blog/:slug/refresh-og-cache?baseUrl=https://example.com
```

Staff only. It asks the Facebook Graph API to re-scrape `<baseUrl>/blog/<slug>` (`baseUrl`
defaults to the API's own origin) and returns Facebook's status and a link to its debugger. It is
not exposed as an MCP tool.

---

## Troubleshooting

### The image does not appear on WhatsApp

1. Check it with `POST /api/blog/validate-image`: under 300 KB, JPG or PNG (not WebP), an
   absolute `https://` URL.
2. Ask Facebook to read the page again with `POST /api/blog/:slug/refresh-og-cache`, or open the
   [Facebook Sharing Debugger](https://developers.facebook.com/tools/debug/).

### The shared card shows old data

Platforms cache what they read. Refresh Facebook's copy with `refresh-og-cache` after publishing;
LinkedIn has its own [Post Inspector](https://www.linkedin.com/post-inspector/).

---

**Applies to:** kon-blog 2.2.0
