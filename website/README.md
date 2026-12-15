# ArcSSH Documentation Site

Zero-dependency, standalone static bilingual (Simplified Chinese & English) documentation site for **ArcSSH**, built exclusively with native Node.js 22+ ESM APIs.

## Quick Commands

Run from repository root:

```bash
# Generate static site into website/dist/
node website/scripts/build.mjs

# Run built-in verification suite (links, JSON-LD, bilingual parity, llms.txt, robots.txt, word counts)
node website/scripts/test.mjs
```

Or inside `website/`:

```bash
npm run build
npm test
```

## Architecture

- `package.json`: Zero runtime or dev dependencies (`node >= 22.0.0`).
- `scripts/build.mjs`: Reads `../VERSION` and `../CHANGELOG.md`, builds all `/zh/*` and `/en/*` static pages, search index, `llms.txt`, `robots.txt`, and `sitemap.xml` under `website/dist/` in well under 1 second.
- `scripts/test.mjs`: Native `node:assert/strict` verification suite validating HTML internal links and fragment anchors, JSON-LD syntax and schema types, bilingual route parity, single-source changelog coverage, SEO/GEO positioning & FAQ budgets, and crawler artifacts.
- `src/`: Site metadata, `CHANGELOG.md` parser, layout renderer, stylesheets, client search/theme script, and bilingual documentation content.

## Deployment Note

`website/dist/` is a generated build output directory and is intentionally ignored or excluded from source commits. Set `SITE_BASE_URL` (defaults to `https://arcssh.dev`) when building for custom preview or production domains:

```bash
SITE_BASE_URL=https://arcssh.dev node website/scripts/build.mjs
```
