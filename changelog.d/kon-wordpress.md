- **kon-wordpress 0.1.0 (new, experimental): bring a WordPress site into kon-blog.** One operation,
  `POST /api/wordpress/import` (admin, sensitive; MCP `wordpress__import-site`): the file WordPress
  exports (WXR) becomes kon-blog posts, the body as blocks (Markdown, galleries, video embeds,
  dividers, HTML for what Markdown cannot say), with categories and their parents, authors by a
  login map, dates and statuses (a future post goes to the scheduler), the Yoast or Rank Math title
  and description, and where each post came from, so importing the same file again skips what is
  already here. `dryRun` answers the report and writes nothing. A kon of its own so that installing
  kon-blog does not bring it: it writes kon-blog's tables, checks for kon-blog 2.3.0 first (`409`
  otherwise), and never emits `blog:post:published`. Images keep their WordPress address; pages,
  tags and comments are left out and counted.
