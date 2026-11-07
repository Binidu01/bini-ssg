# bini-ssg

[![npm version](https://img.shields.io/npm/v/bini-ssg?color=00CFFF&labelColor=0a0a0a&style=flat-square)](https://www.npmjs.com/package/bini-ssg)
[![license](https://img.shields.io/badge/license-MIT-00CFFF?labelColor=0a0a0a&style=flat-square)](./LICENSE)
[![vite](https://img.shields.io/badge/vite-8-646cff?labelColor=0a0a0a&style=flat-square)](https://vitejs.dev)
[![react](https://img.shields.io/badge/react-18%2B-61dafb?labelColor=0a0a0a&style=flat-square)](https://react.dev)
[![typescript](https://img.shields.io/badge/typescript-ready-3178c6?labelColor=0a0a0a&style=flat-square)](https://www.typescriptlang.org)

**Static site generation for Bini.js: pre-renders your routes to HTML as part of a single `vite build`.**

A single Vite plugin that discovers routes through [`bini-router`](https://www.npmjs.com/package/bini-router), expands `staticParams`, crawls internal links, injects head tags and route CSS, writes shell pages as fallbacks, writes a `404.html`, and minifies the output.

---

## Table of contents

- [Features](#features)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [The SSR module contract](#the-ssr-module-contract)
- [Client entry and hydration](#client-entry-and-hydration)
- [Route discovery and crawling](#route-discovery-and-crawling)
- [Metadata and head injection](#metadata-and-head-injection)
- [Route-scoped CSS](#route-scoped-css)
- [HTML template and minification](#html-template-and-minification)
- [404 page](#404-page)
- [Configuration](#configuration)
- [Output layout](#output-layout)
- [Programmatic API](#programmatic-api)
- [Hosting notes](#hosting-notes)
- [Troubleshooting](#troubleshooting)
- [License](#license)

---

## Features

- **One command.** `vite build` builds the client, builds the server bundle, and pre-renders.
- **Build-only plugin.** Registered with `apply: 'build'`.
- **Server bundle as a Vite environment.** The plugin adds an `ssr` environment whose entry is `virtual:bini-ssr-entry`, supplied by `bini-router`. Your `src/main.*` does not need to export `render()`.
- **Route discovery.** Static routes come from `bini-router`'s `generateRouteManifest()`.
- **`staticParams`.** Dynamic routes that export `staticParams` are expanded into concrete URLs and rendered.
- **Link crawling.** Internal `<a href>` links in rendered HTML are followed and rendered too.
- **Shell pages.** Routes that export `prerender = false`, client-only routes (data exports such as `loader`), and dynamic patterns that were never reached get a page with an empty `#root` and a `window.__BINI_SHELL__` marker.
- **Per-route head injection.** Title, description, robots, author, keywords, theme color, canonical and manifest links, icons, Open Graph, Twitter tags, and `document` attributes and head nodes come from the route's manifest entry.
- **Head hoisting.** `<title>`, `<meta>`, `<link>`, and JSON-LD `<script>` tags in the rendered HTML are moved into `<head>`.
- **Route-scoped CSS.** CSS sources reported for a route are mapped to their hashed build output and linked.
- **Minification.** Pages are minified with `html-minifier-terser` using a fixed, conservative configuration.
- **Fail-fast rendering.** A route whose render fails writes no page, and the build throws after all routes have been processed.
- **Self-cleaning output.** `dist/.bini` is deleted after a pre-render with no failures.
- **No options.** `biniSSG()` takes no arguments.

---

## How it works

`bini-ssg` hooks into Vite's multi-environment build. A plain `vite build` runs these stages:

**1. Client build.** Vite writes `dist/index.html` and your assets. In `generateBundle` (client environment only) the plugin records, for every chunk that imports CSS, each module id in that chunk together with the chunk's imported CSS files, and emits the result as `dist/.bini/css-map.json`.

**2. SSR build.** The `ssr` environment (`consumer: 'server'`) uses `virtual:bini-ssr-entry` as its only input. It is built with `ssr: true`, `minify: false`, `emptyOutDir: false`, `copyPublicDir: false`, and `ssrEmitAssets: false`, as ES modules. Output goes to `dist/.bini/server` as `main.js` plus `chunks/[name]-[hash].js`.

**3. Pre-render.** After the environments have been built, `prerender()` runs:

1. Reads `dist/index.html` as the template. It must contain an element with `id="root"`.
2. Imports `bini-router`, requires that it exports `getShellRoutes`, and calls `generateRouteManifest('src/app')`.
3. Loads `dist/.bini/css-map.json`. A warning is printed if it cannot be read.
4. Imports `dist/.bini/server/main.js` and checks that it exports `render()`.
5. Builds the seed list (see [Route discovery and crawling](#route-discovery-and-crawling)).
6. Processes the queue one route at a time, first in first out. Each route is either written as a shell page or rendered with `render(route)`, merged into the template, given its metadata and CSS, minified, and written to `<route>/index.html`. Internal links found in rendered HTML are queued.
7. Warns about dynamic patterns that were never matched, then writes shell pages for the shell routes reported by `getShellRoutes` that were not already covered.
8. Writes `dist/404.html`.
9. If any route failed, prints the failures and throws. Otherwise deletes `dist/.bini`. Then prints every written file with its size and gzip size.

Your build script is just:

```json
{
  "scripts": {
    "build": "vite build"
  }
}
```

### How the build is orchestrated

When the project has no `builder.buildApp`, the plugin installs `bini-router`'s `createBiniBuildApp()`. It then wraps `builder.buildApp` and calls `prerender()` after it finishes.

- **Default (no `buildApp`, or `bini-router`'s own).** The wrapper builds `client`, then `api` (only if it has an input, which is the case when `src/app/api` exists), then `ssr` (only if it has an input), then any other environment that has an input, and then pre-renders.
- **Custom `builder.buildApp`.** Your function runs as written and pre-rendering runs after it returns. It must build the `client` and `ssr` environments; otherwise `dist/index.html` or the SSR bundle is missing and pre-rendering throws. If the project has API routes, it must also build the `api` environment, or `dist/api` is not produced.

The router basename passed to `prerender()` comes from `bini-router`'s `deriveBase(config.base || '/', 'build').routerBasename`, or `/` when `deriveBase` is not exported or throws. `bini-router` derives the basename from Vite's `base`; relative bases (`./`, `.`, or empty) resolve to `/`, and an absolute URL base uses its pathname.

---

## Requirements

| Dependency | Notes |
| --- | --- |
| Vite 8 or later | `bini-router` requires Vite 8+. The plugin uses the environment API and `rolldownOptions` |
| `bini-router` | **Required.** Imported at build time. Used exports: `generateRouteManifest`, `getShellRoutes` (required), `getMetadataForRoute`, `getCssForRoute`, `matchRoute`, `createBiniBuildApp`, and `deriveBase` (optional). It provides `virtual:bini-ssr-entry`. There is no fallback route scanner |
| `react` (18+), `react-dom`, `react-router-dom` | Required by `bini-router`; the generated app uses `createBrowserRouter`, route `lazy`, and `StaticRouter` from `react-router-dom` |
| `index.html` | Must contain an element with `id="root"` |

`bini-ssg` also imports `node-html-parser` and `html-minifier-terser` at build time.

---

## Installation

```bash
npm install --save-dev bini-ssg
```

`bini-router` must already be installed and configured; `bini-ssg` imports it at build time to discover routes and read per-route metadata and CSS.

---

## Quick start

### 1. Register the plugin

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { biniroute } from 'bini-router'
import { biniSSG } from 'bini-ssg'

export default defineConfig({
  plugins: [
    react(),
    biniroute(),
    biniSSG(),
  ],
})
```

`biniroute()` returns an array of plugins; pass it to `plugins` as-is. List `biniSSG()` after it.

### 2. Build

```bash
vite build
```

Pre-rendered HTML is written into `dist/`, next to the rest of your build output. When pre-rendering finishes, the plugin prints each written file with its raw and gzip size (in kB, two decimals):

```text
vite v<version> pre-rendering routes for production...
computing gzip size...
dist/404.html            <size> │ gzip: <size>
dist/about/index.html    <size> │ gzip: <size>
dist/index.html          <size> │ gzip: <size>

✓ built in <elapsed>ms
```

Rows are sorted by route label.

---

## The SSR module contract

`bini-ssg` sets the `ssr` environment's input to `virtual:bini-ssr-entry`, which `bini-router` provides. The built bundle (`dist/.bini/server/main.js`) is imported in Node and must export:

| Export | Required | Used for |
| --- | --- | --- |
| `render(url: string, options?: { timeoutMs?: number }): Promise<string> \| string` | Yes | Returns the HTML placed inside `#root` |
| `__staticParams` | Only when a dynamic route has `staticParams` | A table of `routePattern → () => Promise<unknown>` |
| `__prerenderOptOut` | No | A table of `routePattern → boolean`. A pattern mapped to `true` is opted out of pre-rendering |

`bini-ssg` calls `render(route)` with only the URL, so the entry's default timeout applies. (The `bini-router` dev server renders through the same entry and times out after 15 seconds.) A result that is not a string, or is an empty or whitespace-only string, counts as a failure for that route.

Things to keep in mind:

- The bundle is imported once and `render()` is called for every route on the same loaded module. Module-scope state (stores, caches) is shared between routes, so keep the output a pure function of `url`.
- The entry is built in; there is no option to replace it.
- Your app code is imported in Node, so guard anything that touches `window` or `document` at module scope.

---

## Client entry and hydration

`bini-ssg` writes two kinds of pages, and the client entry must treat them differently:

| Page type | `#root` contents | Client should |
| --- | --- | --- |
| Pre-rendered (rendered routes, crawled URLs, `staticParams` URLs, and `404.html` when its page rendered) | The HTML returned by `render()` | `hydrateRoot(...)` |
| Shell (opted-out routes, client-only routes, fallback shells, and `404.html` when the not-found probe render fails) | Empty | `createRoot(...).render(...)` |

Shell pages get this marker appended to `<head>` (only when the document has a `<head>`):

```html
<script>window.__BINI_SHELL__=true;</script>
```

It is a plain inline script, not part of your `type="module"` entry. `bini-ssg` only sets the flag; your entry decides what to do with it. An entry that always called `hydrateRoot` would try to hydrate an empty `#root` on a shell page.

An example `src/main.tsx`:

```tsx
import React from 'react'
import { createRoot, hydrateRoot } from 'react-dom/client'
import App, {
  preloadRoute,
  routerReady,
  resetNavState,
  rootOptions,
  reportBiniError,
} from 'virtual:bini-app'

class LastResortBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    if (this.state.error) {
      if (import.meta.env.DEV) return null
      return React.createElement(
        'div',
        {
          style: {
            minHeight: '100vh',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '2rem',
            fontFamily: 'system-ui, -apple-system, sans-serif',
            textAlign: 'center',
          },
        },
        React.createElement(
          'h1',
          { style: { fontSize: '1.5rem', marginBottom: '1rem' } },
          'Something went wrong'
        ),
        React.createElement(
          'pre',
          {
            style: {
              fontSize: '0.75rem',
              maxWidth: '40rem',
              overflow: 'auto',
              padding: '0.75rem',
              border: '1px solid #ddd',
              borderRadius: '0.5rem',
              background: '#f9f9f9',
              textAlign: 'left',
            },
          },
          String(this.state.error.message || this.state.error)
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: () => this.setState({ error: null }),
            style: {
              marginTop: '1rem',
              padding: '0.75rem 2rem',
              borderRadius: '0.5rem',
              border: 'none',
              background: '#06b6d4',
              color: 'white',
              cursor: 'pointer',
            },
          },
          'Try again'
        )
      )
    }
    return this.props.children
  }
}

function Root({ children }: { children: React.ReactNode }) {
  return <LastResortBoundary>{children}</LastResortBoundary>
}

if (typeof window !== 'undefined') {
  const ssrFallbackRoot = document.querySelector('[data-bini-ssr-fallback]')
  const rootElement = ssrFallbackRoot ? null : document.getElementById('root')

  if (rootElement) {
    const isShell = (window as unknown as { __BINI_SHELL__?: boolean }).__BINI_SHELL__ === true
    const bootShell = rootElement.querySelector('[data-bini-boot]') !== null
    const tree = (
      <Root>
        <App />
      </Root>
    )

    if (typeof resetNavState === 'function') resetNavState()

    const ready = Promise.race([
      preloadRoute(location.pathname).then(() => routerReady()),
      new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
    ]).catch((err: unknown) => {
      reportBiniError(err, '', 'uncaught')
    })

    void ready.then(() => {
      try {
        if (isShell || bootShell || !rootElement.hasChildNodes()) {
          createRoot(rootElement, rootOptions).render(tree)
        } else {
          hydrateRoot(rootElement, tree, rootOptions)
        }
      } catch (err) {
        reportBiniError(err, '', 'uncaught')
      }
    })
  }
}

export { App }
```

This entry:

- does nothing outside the browser, and does not mount at all when a `[data-bini-ssr-fallback]` element is present;
- mounts with `createRoot` when `window.__BINI_SHELL__ === true`, when `#root` contains a `[data-bini-boot]` element, or when `#root` has no child nodes, and with `hydrateRoot` otherwise;
- preloads the current route and waits for `routerReady()` before mounting; the 10-second timer only stops the wait, and mounting continues afterwards;
- wraps the app in `LastResortBoundary`, which renders nothing in dev and a "Something went wrong" page with a retry button in production.

A route whose render fails does not produce a shell page; it fails the build instead (see [Failure behavior](#failure-behavior)).

---

## Route discovery and crawling

### Seeds

Routes come from `bini-router`:

```ts
const manifest = generateRouteManifest('src/app')
```

The queue is seeded, in this order, with duplicates removed:

1. URLs expanded from `staticParams`.
2. `/`, when it is not in `manifest.static`.
3. Every route in `manifest.static`.

Each URL is processed one at a time and handled in one of two ways:

- **Shell page.** The URL's pattern is opted out (`__prerenderOptOut[pattern] === true`, set by `export const prerender = false`), or `getMetadataForRoute` reports `clientOnly` for it and the URL did not come from `staticParams`. No `render()` call is made.
- **Rendered page.** Otherwise `render(route)` is called and its HTML is written.

A route is `clientOnly` when its page or one of its layouts has data exports (`loader`, `action`, `shouldRevalidate`, `ErrorBoundary`, `HydrateFallback`, or `handle`). `bini-router` does not server-render these routes.

### `staticParams`

A dynamic page lists the URLs to pre-render by exporting `staticParams` (sync or async):

```tsx
// src/app/blog/[slug]/page.tsx
export async function staticParams() {
  return [{ slug: 'hello-world' }, { slug: 'second-post' }]
}
```

`bini-router` records `staticParams: true` in the route's manifest entry and exposes the function through `__staticParams`; it never calls it. `bini-ssg` calls `__staticParams[pattern]()`. The result must be an array of objects; entries that are not objects are dropped silently. Each object is substituted into the route pattern:

- Named segments (`:name`) take a string or number value, which is URL-encoded.
- A trailing `*` or `**` takes the `'*'` key, either as an array of segments or as a string split on `/`. Each segment is URL-encoded and the segments are joined with `/`. For example `{ '*': ['guides', 'intro'] }` expands `/docs/*` to `/docs/guides/intro`.
- An entry is skipped with a warning when a needed value is missing or a value (or catch-all segment) is `.`, `..`, or contains `/`, `\`, or a null byte.
- If the function throws or does not return an array, a warning is printed and no URLs are added for that pattern.
- A pattern opted out through `__prerenderOptOut` is skipped without a warning.
- URLs from `staticParams` are rendered even when the route is client-only, and their links are crawled.

If a dynamic route has `staticParams` but the SSR bundle has no `__staticParams` export, pre-rendering throws.

### `prerender` export

A page can opt out of pre-rendering:

```ts
// src/app/admin/page.tsx
export const prerender = false
```

`bini-router` exposes this through `__prerenderOptOut`, and only `false` is read by it. For `bini-ssg`:

- The route is **not** skipped: a shell page is written for any URL that matches it, and `render()` is never called for it.
- `staticParams` is not expanded for it.

### Link crawling

Every successfully rendered page has its HTML scanned for `<a href>` links. New internal links are queued. There is no depth limit, and each URL is processed at most once. Shell pages are not scanned.

Link resolution:

- Relative links are resolved against a `<base href>` in the rendered HTML, or against `/` when there is none (not against the current page).
- The hash and then the query string are stripped, `.` and `..` segments and repeated slashes are collapsed, and any trailing slash is removed.
- When the router basename is not `/`, only links equal to or under it are followed, and the basename is removed before the route is queued.

Links are **ignored** when they are:

- empty, or hash-only (`#section`)
- `mailto:`, `tel:`, or `javascript:`
- absolute (`scheme://…`) or protocol-relative (`//…`)
- under `/assets/`, `/_next/`, or `/static/`
- file references ending in `png`, `jpg`, `jpeg`, `gif`, `svg`, `webp`, `avif`, `ico`, `css`, `js`, `mjs`, `map`, `woff`, `woff2`, `ttf`, `eot`, `mp4`, `webm`, `mp3`, `wav`, `pdf`, `xml`, `txt`, or `json`

### Shell fallback

After the queue is empty, `bini-ssg` warns about dynamic patterns that have no `staticParams` and that no processed URL matched:

```text
<pattern> has no staticParams() and no page links to it. Only a CSR shell will be written for this route. …
```

It then calls `getShellRoutes(manifest)`. Each returned shell route has `routePath`, `dir`, `clientOnly`, and `catchallKind`. For each one:

1. If `routePath` contains `:` or `*`, a **parent path** is computed from `dir` by dropping the segments that start with `[` (an empty result means `/`). Otherwise the parent path is `routePath`.
2. If the parent path was already processed, nothing is written.
3. Otherwise a shell page is written to `dist/<dir>/index.html` (or `dist/<parent path>/index.html` when `dir` is empty). It is built with that route's own `routePath` for metadata and CSS and has an empty `#root` and the shell marker.

`dir` uses bracketed folder names such as `blog/[slug]`, which is the layout `vite preview` looks for. A dynamic pattern whose parent path was rendered gets no fallback shell, and neither does a pattern whose parent path is `/`, which is always processed.

### What crawling can and can't see

- Crawling only sees links in the HTML returned by `render()`. Links added after client-side data fetching are not found.
- Any internal link is processed, whether or not it maps to a known route. A link to an unknown URL is written as whatever your app renders for it.
- A crawled link whose render fails is a failed route and **fails the build**. Fix or remove such links, or opt the target out with `prerender = false`.
- To pre-render a dynamic URL, list it in `staticParams` or make sure a rendered page links to it, for example an index page listing every post.

---

## Metadata and head injection

For every page built with route information (rendered pages, shell pages, and `404.html` when it comes from a rendered `/404` route), `bini-ssg` calls `getMetadataForRoute(manifest, route)` and merges the result into the page's `<head>`. The lookup (together with the CSS lookup) is best-effort: if it throws, the page is written without metadata and route CSS.

`bini-ssg` only consumes metadata. You author it with `export const metadata` in layouts and pages; `bini-router` extracts it statically, merges it from the outermost layout to the page (object values one level deep, later entries win), and puts the result in the manifest entry. `bini-ssg` reads `entry.title`, `entry.meta`, and `entry.document`.

```tsx
// src/app/layout.tsx
export const metadata = {
  title: { default: 'My App', template: '%s | My App' },
  description: 'Built with bini-router',
}

// src/app/blog/page.tsx
export const metadata = {
  title: 'Blog',
  description: 'Notes on routing, SSG, and Vite.',
  robots: 'index, follow',
  author: 'Binidu Ranasinghe',
  keywords: ['ssg', 'vite', 'react'],
  canonical: 'https://example.com/blog',
  themeColor: '#0a0a0a',
  icons: {
    icon: [{ url: '/favicon.ico', sizes: '32x32' }],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180' }],
  },
  openGraph: {
    title: 'Blog',
    description: 'Notes on routing, SSG, and Vite.',
    type: 'website',
    url: 'https://example.com/blog',
    images: [{ url: 'https://example.com/og/blog.png', width: 1200, height: 630, alt: 'Blog' }],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Blog',
    creator: '@bini_js',
    images: ['https://example.com/og/blog.png'],
  },
}
```

`bini-router` formats the page title with the nearest layout `title.template`; `bini-ssg` writes `entry.title` as the `<title>`. Values must be statically evaluable; non-static properties are skipped by `bini-router` with a `BINI_R020` warning. `.mdx` and `.md` pages do not support `metadata`.

### Keys applied

| Key | Output |
| --- | --- |
| `entry.title`, falling back to `meta.title` | `<title>`, updated in place or inserted at the start of `<head>` |
| `description`, `robots`, `author` | `<meta name="…">` |
| `keywords` | `<meta name="keywords">`. A string is used as is; an array is filtered to strings and joined with `,` |
| `themeColor` | `<meta name="theme-color">` |
| `canonical`, `manifest` | `<link rel="canonical">`, `<link rel="manifest">` |
| `icons.icon`, `icons.shortcut`, `icons.apple` | `<link rel="icon">`, `<link rel="shortcut icon">`, `<link rel="apple-touch-icon">`. `icon` and `apple` entries also get `type` and `sizes` when the tag is newly created |
| `openGraph` | Only when `openGraph.title` is a string: `og:title`, `og:type` (default `website`), `og:description`, `og:url`, `og:site_name` (from `siteName`), and one `og:image` per entry of `images` (strings or `{ url, width, height, alt }`) or from a single `image` |
| `twitter` | Only when `twitter.title` is a string: `twitter:card` (default `summary_large_image`), `twitter:title`, `twitter:description`, `twitter:creator`, and `twitter:image` from the first of `images` or `image` |

Rules:

- Existing `<meta name|property>` and `<link rel>` tags that match are updated in place. Missing values leave the template untouched.
- Link tags are matched by `rel` alone. If several `icons` entries share a `rel`, the first creates or updates the tag and the later ones update its `href`, so the last one wins. An existing tag only has its `href` updated.
- `og:image` tags (and their width, height, and alt tags) are always appended, not deduplicated.
- Other keys in `meta` are ignored.
- Metadata is applied per manifest entry. For per-URL tags on crawled dynamic routes, render them from your page (see below).

### Head tags from rendered HTML (hoisting)

After the metadata is applied, `bini-ssg` re-parses the HTML your app rendered and moves these elements into `<head>`:

- every `<title>`, `<meta>`, and `<link>`
- every `<script type="application/ld+json">`

Within the rendered HTML a later tag replaces an earlier one with the same key. A hoisted `<title>`, `<meta>`, or `<link>` also replaces a tag already in `<head>` with the same key, so a page-rendered `<title>` or `<meta name="description">` overrides the one injected from metadata. Hoisted JSON-LD scripts are only deduplicated against each other. Keys:

| Element | Key |
| --- | --- |
| `<title>` | One title |
| `<meta>` | `name`, `property`, `http-equiv`, `charset`, or `id` (first one present, lowercased). A `<meta>` with none of these is never deduplicated |
| `<link>` | `rel` plus `href`, so a rendered canonical with a different URL is added next to the injected one rather than replacing it |
| JSON-LD `<script>` | The first 64 characters of its content |

The rendered HTML is re-serialized by `node-html-parser` during this step. If the template has no `<head>`, the rendered HTML is used unchanged.

### `document` export

A layout or page can `export const document`; `bini-router` uses the nearest one (page first, then the closest layout) and does not merge them. Attribute values and children must be static. `bini-ssg` applies:

```tsx
export const document = {
  html: { lang: 'en' },
  body: { class: 'antialiased' },
  head: (
    <>
      <title>My App</title>
      <meta name="description" content="Built with bini-router" />
      <link rel="icon" href="/favicon.ico" />
    </>
  ),
}
```

- `document.html` and `document.body`: string-valued attributes are set on `<html>` and `<body>`. Existing attributes with the same name are overwritten, including `class`.
- `document.head`: the node tree (as extracted by `bini-router`) is serialized to HTML and inserted before the first `</head>`, after any hoisted tags.

Serialization rules (`headTreeToHtml`):

- `{ t: 'text', value }` nodes are HTML-escaped.
- `{ t: 'raw', value }` nodes are inserted verbatim, except inside a `<script>` element, where `<` is replaced with `\u003c`.
- Element attribute values are escaped (`&`, `"`, `<`, `>`), and an attribute with an empty value is written bare (for example `async`).
- Void elements (`area`, `base`, `br`, `col`, `embed`, `hr`, `img`, `input`, `link`, `meta`, `param`, `source`, `track`, `wbr`) are written without a closing tag.

---

## Route-scoped CSS

`getCssForRoute(manifest, route)` returns CSS source paths for a route. `bini-ssg` maps each source path to the hashed CSS files recorded in `dist/.bini/css-map.json` and adds `<link rel="stylesheet">` tags for them.

- The css map is built from chunks: every module id in a chunk that imports CSS is mapped to all CSS files that chunk imports.
- Matching tries the exact path first (resolved, normalized to forward slashes and lowercase), then a basename match with the extension ignored, which is used only when exactly one map key has that basename.
- Unresolvable paths are skipped silently.
- Stylesheets already linked in `<head>` are not added twice.
- Injected `href`s are root-absolute (`/assets/…`) and do not include Vite's `base`.
- If `css-map.json` cannot be read, a warning is printed and no route-scoped CSS is injected.
- The `404.html` built from the not-found probe render gets no route-scoped CSS.

---

## HTML template and minification

`bini-ssg` reads `dist/index.html` (the client build output with its hashed CSS and JS tags) and parses it with `node-html-parser`, keeping comments. The template must contain an element with `id="root"`.

For each page, the contents of `#root` are replaced with the rendered HTML (its own attributes are kept), metadata and CSS are applied, head tags are hoisted, and the document is serialized.

Every page is then minified with `html-minifier-terser` using this fixed configuration:

- `collapseWhitespace` with `conservativeCollapse`
- `removeComments: false`
- `sortAttributes: false` and `sortClassName: false`
- `removeRedundantAttributes`, `removeEmptyAttributes`, `useShortDoctype`
- `minifyCSS` and `minifyJS`, with `processScripts` set to `text/javascript`, `application/javascript`, and `module`

If minification throws for a page, that page counts as a failed write. Minification cannot be turned off.

---

## 404 page

`dist/404.html` is always written:

- If the route `/404` was rendered as a page, its HTML is used (and `/404` is also written to `dist/404/index.html` like any other route).
- Otherwise `render('/__bini_not_found__')` is called and the result is used. This page is built without route metadata or route-scoped CSS. If that render throws or returns a non-string, a shell page is written instead, and this is **not** counted as a failure.

---

## Configuration

`biniSSG()` takes **no options**. Behavior is fixed:

| Setting | Value |
| --- | --- |
| Routes directory | `src/app`, resolved from `process.cwd()` |
| Output directory | `dist`, resolved from `process.cwd()` |
| SSR entry | `virtual:bini-ssr-entry`, built into `dist/.bini/server/main.js` |
| Concurrency | Sequential, one route at a time |
| Crawl depth | Unlimited |
| Root route | Always processed |
| `404.html` | Always written |
| Minification | Always on |
| Fail on error | Always on |
| Cleanup of `dist/.bini` | After a pre-render with no failures |
| Logging | Always on |

The plugin places the SSR bundle and `css-map.json` using Vite's `root` and `build.outDir`, but `prerender()` reads from `dist/` under the current working directory. Keep `build.outDir` at its default and run the build from the project root.

### Failure behavior

- **Immediate errors** (thrown straight away): `dist/index.html` missing; no `#root` in it; `bini-router` missing `getShellRoutes`; `generateRouteManifest` throwing; the SSR bundle missing or failing to import; no `render` export; no `__staticParams` export when a dynamic route uses `staticParams`; and an exception from `getMetadataForRoute` when it is called while processing the queue.
- **Collected failures:** a route whose `render()` throws, returns a non-string, or returns an empty string; a route with an unsafe path segment; and any page that cannot be built, minified, or written (including shell pages and `404.html`). The other routes are still processed. Failures are listed under `FAILED`, then the build throws. No page is written for a route whose render failed, and `dist/.bini` is kept for inspection.
- **Not failures:** a failed not-found probe render (it produces a shell `404.html`), and metadata or CSS lookups that throw while building a page (the page is written without them).

---

## Output layout

```text
dist/
  index.html                    ← pre-rendered '/' (replaces Vite's client-only index.html)
  about/
    index.html                  ← pre-rendered static route
  blog/
    index.html
    hello-world/
      index.html                ← crawled or staticParams URL
  <dir>/
    index.html                  ← fallback shell for a dynamic or client-only pattern
  404.html
  assets/                       ← your normal Vite output
  api/index.mjs                 ← compiled API bundle, when src/app/api exists
```

Shell pages for routes processed through the queue (opted-out and client-only routes) are written at the route's own URL, such as `dist/admin/index.html`. Fallback shells are written at the `dir` reported by `getShellRoutes`.

During the build, `dist/.bini/` also exists (`css-map.json` from the client build and the SSR bundle in `server/`). It is removed once pre-rendering finishes without failures, and kept if any route fails.

Route output paths are built from decoded URL segments. A segment that is `.`, `..`, or contains any of `\ / : * ? " < > |` or a null byte is rejected, and a route can never resolve outside `dist`.

---

## Programmatic API

```ts
import { biniSSG, prerender, headTreeToHtml } from 'bini-ssg'
import type { PrerenderOptions, PrerenderResult, HeadNode } from 'bini-ssg'
```

| Export | Description |
| --- | --- |
| `biniSSG()` (also the default export) | The Vite plugin. Takes no arguments and returns an array containing one plugin |
| `prerender(options?: PrerenderOptions): Promise<PrerenderResult>` | Runs the pre-render step against `./dist`. It requires a finished client build and SSR build. It deletes `dist/.bini` when nothing failed and throws when any route fails |
| `headTreeToHtml(nodes: HeadNode[]): string` | Serializes a `document.head` node tree to HTML |
| `PrerenderOptions` | `{ base?: string }`. The router basename used when following links. Defaults to `/` |
| `PrerenderResult` | `{ rendered: string[]; failed: Array<{ route: string; error: string }>; elapsedMs: number }`. `rendered` includes `404.html` and entries labelled `(shell)`. Because any failure throws, `failed` is empty in a returned result |
| `HeadNode` | Re-exported from `bini-router` |

---

## Hosting notes

- Each processed route is written to `<route>/index.html`, and the not-found page to `404.html`.
- `vite preview` serves the output: for each HTML navigation it tries `<path>/index.html`, then dynamic and catch-all shell folders (`[param]/index.html`), then `404.html` with a `404` status.
- URLs that were never processed (a dynamic URL that is not in `staticParams` and that no rendered page links to) have no file of their own. The fallback shell, when one is written, lives under the `dir` reported by `getShellRoutes`, so a host rewrite has to target that path explicitly.
- When the project has API routes, `bini-router` compiles them to `dist/api/index.mjs` inside the client output folder, so a static host must not publish it as an asset. `bini-deploy` handles this for supported platforms.
- Injected route CSS links are root-absolute and do not include Vite's `base`, so deployments under a sub-path need those tags checked.

---

## Troubleshooting

**`SSR bundle not found at …`**
The `ssr` environment did not build into `dist/.bini/server`. Usually a custom `builder.buildApp` that skips it (see [How the build is orchestrated](#how-the-build-is-orchestrated)), a changed `build.outDir`, or an earlier build error.

**`dist/index.html not found`**
The client build did not write to `dist/`. Keep `build.outDir` at its default and run from the project root.

**`has no element with id="root"`**
The template needs an element with `id="root"`, such as `<div id="root"></div>`.

**`bini-router is too old (missing getShellRoutes)`**
Upgrade `bini-router` to a version that exports `getShellRoutes`.

**`SSR bundle does not export __staticParams`**
A dynamic route uses `staticParams`, but the SSR bundle lacks the table. The error message asks for `bini-router` 3.1.2 or later; upgrade and rebuild.

**`SSR bundle does not export render()`**
The bundle at `dist/.bini/server/main.js` has no `render` export. The entry should come from `bini-router`'s `virtual:bini-ssr-entry`; check that `bini-router` is installed and registered, and that nothing else overrides the `ssr` environment's input.

**`failed to load the SSR bundle`**
Importing the bundle in Node threw; the underlying error is included in the message. Check module-scope code that touches `window`, `document`, or browser-only libraries.

**`route(s) failed to prerender`**
Each failed route is listed with its error. Common causes are a `render()` that throws, returns a non-string, or returns an empty string, and a crawled link to a URL your app can't render. A failed route writes no page, and `dist/.bini` is kept so you can inspect the SSR bundle.

**A hydration error on a shell page**
Shell pages have an empty `#root` and set `window.__BINI_SHELL__`. Check that flag before choosing between `createRoot` and `hydrateRoot`, as in the [client entry](#client-entry-and-hydration).

**A route with data exports (`loader`, `action`, …) has an empty page**
It is client-only: `bini-router` logs `BINI_R023` for it and `bini-ssg` writes a shell. List its URLs in `staticParams` if you want them rendered.

**A route opted out of pre-rendering still has an `index.html`**
That file is a shell page. Routes with `prerender = false` are written as shells rather than skipped.

**A dynamic URL wasn't pre-rendered**
It is not listed in `staticParams`, and no rendered page links to it (or the link only exists after client-side fetching). List it in `staticParams` or link to it from a statically rendered page.

**Expected metadata or route CSS is missing**
Metadata and CSS lookups are skipped if `bini-router` throws while a page is built. CSS is also skipped when `css-map.json` is unreadable or a source path can't be matched to a hashed file. The not-found probe `404.html` is built without either.

**A page-rendered tag didn't replace an injected one**
Hoisted tags replace by key (see [Head tags from rendered HTML](#head-tags-from-rendered-html-hoisting)). A `<link>` is keyed by `rel` plus `href`, and a `<meta>` with no `name`, `property`, `http-equiv`, `charset`, or `id` is never deduplicated.

**`No .bini/css-map.json found`**
`dist/.bini/css-map.json` could not be read or parsed. It is emitted by the client build, so check that the client environment was built through the plugin's wrapped `buildApp` and that `build.outDir` is the default.

**Output ended up in the wrong folder**
The pre-render step is fixed to `dist/` under the current working directory. Reset `build.outDir` to the default and run from the project root.

---

## License

MIT © [Binidu Ranasinghe](https://bini.js.org)
