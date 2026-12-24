/**
 * The categories of this repository's README, in its order: every kon.json declares one
 * (`category`). The core's kon-schema.json takes any short name; the list is this repository's
 * rule, read by scripts/maturity.mjs (which writes the README) and tests/guards/kon-maturity.test.ts.
 */
export const CATEGORIES = [
  ["core", "Core — what most sites install"],
  ["business", "Business"],
  ["content", "Content and community"],
  ["gaming", "Gaming"],
  ["documents", "Documents and OCR"],
];
