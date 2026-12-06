# bini-ssg

[![npm version](https://img.shields.io/npm/v/bini-ssg?color=00CFFF&labelColor=0a0a0a&style=flat-square)](https://www.npmjs.com/package/bini-ssg)
[![license](https://img.shields.io/badge/license-MIT-00CFFF?labelColor=0a0a0a&style=flat-square)](./LICENSE)
[![vite](https://img.shields.io/badge/vite-8-646cff?labelColor=0a0a0a&style=flat-square)](https://vitejs.dev)

**Static prerendering for Bini.js: renders your routes to HTML as part of a single `vite build`.**

`bini-ssg` is a Vite plugin that builds the client and a server bundle, then renders the URLs returned by [`bini-router`](https://www.npmjs.com/package/bini-router)'s renderer and writes them to disk. It also writes one SPA fallback shell as `200.html` and `404.html`.

---

## Table of contents

- [Features](#features)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [What gets prerendered](#what-gets-prerendered)
- [Route-scoped CSS](#route-scoped-css)
- [Minification](#minification)
- [Fallback shell (200.html and 404.html)](#fallback-shell-200html-and-404html)
- [Configuration](#configuration)
- [Failure behavior](#failure-behavior)
- [Output layout](#output-layout)
- [Programmatic API](#programmatic-api)
- [Hosting notes](#hosting-notes)
- [Troubleshooting](#troubleshooting)
- [License](#license)

---

## Features

- **One command.** `vite build` builds the client, builds the server bundle, and prerenders.
- **Build-only plugin.** It only applies when Vite's command is `build`.
- **Always prerenders.** There is no environment-variable or option to skip it; every `vite build` prerenders.
- **Server bundle as a Vite environment.** The plugin adds an `ssr` environment whose only input is `virtual:bini-ssr-entry`, supplied by `bini-router`.
- **Shared renderer.** Routes are discovered and rendered by `bini-router`'s `createRenderer()`; `bini-ssg` writes the results to disk.
- **Concurrent rendering.** Up to 4 routes render at once by default (configurable through `prerender()`).
- **Route-scoped CSS.** CSS sources reported for a route are mapped to their hashed build output and passed to the renderer as links.
- **Two files per route.** Each prerendered route is written to `<route>/index.html` and also to a sibling `<route>.html` (see [Output layout](#output-layout) for when the second file is skipped).
- **SPA fallback.** One shell is written as both `200.html` and `404.html`.
- **Minification.** Pages are minified with `html-minifier-terser` using a fixed configuration.
- **Fail-fast.** A route that fails to render writes no page, and the build throws after all routes have been processed.
- **Self-cleaning output.** `dist/.bini` is deleted after a prerender with no failures.
- **No options.** `biniSSG()` takes no arguments.

---

## How it works

`bini-ssg` hooks into Vite's multi-environment build. A plain `vite build` runs these stages. Paths below use the default `dist` for the output directory (`<outDir>`).

**1. Client build.** Vite writes `dist/index.html` and your assets. In `generateBundle` (client environment only) the plugin records, for every chunk that imports CSS, each module id in that chunk together with the CSS files the chunk imports, and emits the result as `dist/.bini/css-map.json`.

**2. SSR build.** The `ssr` environment (`consumer: 'server'`) is configured with `ssr: true`, `minify: false`, `emptyOutDir: false`, `copyPublicDir: false`, and `ssrEmitAssets: false`. Everything is bundled (`noExternal: true`); a source comment says this is so there is a single Context instance, including React. Output is ES modules in `dist/.bini/server`: `main.js` plus `chunks/[name]-[hash].js`.

**3. Prerender.** The plugin's `buildApp` hook runs with `order: 'post'`, which, according to a comment in the source, places it after a user's own `builder.buildApp` and after `bini-router`'s hook. It builds the `client` and `ssr` environments if they are not already built, then calls `prerender()`, which:

1. Reads `dist/index.html` as the template.
2. Imports `bini-router` and checks that it exports `createRenderer`, `assertSsrModule`, and `generateRouteManifest`.
3. Calls `generateRouteManifest('src/app')`.
4. Loads `dist/.bini/css-map.json` (a warning is printed if it cannot be read).
5. Imports `dist/.bini/server/main.js` by its plain file URL and passes the module to `bini-router`'s `assertSsrModule`.
6. Creates a renderer with `createRenderer({ manifest, ssr, template, linkBase, css })`.
7. Gets the URL list from `renderer.urls()`.
8. Renders each URL with `renderer.document(url)`, minifies the HTML, and writes it (see [Output layout](#output-layout)).
9. Renders the fallback with `renderer.fallback()` and writes `200.html` and `404.html`.
10. If any route failed, prints the failures and throws. Otherwise deletes `dist/.bini`, then prints every written file with its size and gzip size.

Your build script is just:

```json
{
  "scripts": {
    "build": "vite build"
  }
}
```

If the project does not define `builder`, the plugin adds an empty `builder` config; a source comment says this makes `vite build` build every environment.

---

## Requirements

| Dependency | Notes |
| --- | --- |
| Vite with the environment API and `rolldownOptions` | The plugin uses `builder.buildApp`, `environments`, and `rolldownOptions`. The badge above lists Vite 8 |
| `bini-router` | **Required.** Imported at build time. Exports used: `generateRouteManifest`, `createRenderer`, `assertSsrModule`. It provides `virtual:bini-ssr-entry` |
| `index.html` | The client build output at `dist/index.html` is used as the page template |

`bini-ssg` also imports `html-minifier-terser` at build time.

---

## Installation

```bash
npm install --save-dev bini-ssg
```

`bini-router` must already be installed and configured; `bini-ssg` imports it at build time.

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

### 2. Build

```bash
vite build
```

Prerendered HTML is written into `dist/`, next to the rest of your build output. When prerendering finishes, the plugin prints each written file with its raw and gzip size (in kB, two decimals):

```text
vite v<version> pre-rendering routes for production...
computing gzip size...
dist/index.html          <size> │ gzip: <size>
dist/about/index.html    <size> │ gzip: <size>
dist/200.html            <size> │ gzip: <size>
dist/404.html            <size> │ gzip: <size>

✓ built in <elapsed>ms
```

Rows are sorted by route label (with `localeCompare`), so the order above is illustrative. Paths are shown relative to the project root. The `<route>.html` files are written but not listed.

---

## What gets prerendered

The URL list comes from `bini-router`'s `renderer.urls()`. `bini-ssg` renders exactly the URLs it returns. According to comments in the source, these are static routes plus the results of `staticParams()`, minus routes that set `prerender = false`, and routes that use `clientLoader` are included, prerendered as the layout plus `HydrateFallback`, with data loading in the browser. That behavior is implemented in `bini-router`, not in this package.

For each URL, `renderer.document(url)` returns `{ html, status }`. A status of 400 or above prints a warning (`<url> rendered with status <status>`) but the page is still written.

`bini-ssg` passes the manifest from `generateRouteManifest('src/app')` to the renderer. It does not expand `staticParams` or crawl links itself.

URLs that are not prerendered have no file of their own and are served by the [fallback shell](#fallback-shell-200html-and-404html).

---

## Route-scoped CSS

For each route, the CSS source paths in the route's manifest entry (`entry.css`) are mapped to the hashed CSS files recorded in `dist/.bini/css-map.json`. The resulting list is handed to the renderer as `{ links }`; a route with no CSS sources, or any route when the css map is unavailable, gets `{}`.

- The css map is built from chunks: every module id in a chunk that imports CSS is mapped to all CSS files that chunk imports.
- Matching tries the exact path first (resolved with `path.resolve`, normalized to forward slashes and lowercase). If there is no exact match, it falls back to a basename match with the extension ignored, used only when exactly one map key has that basename.
- Source paths that cannot be matched are skipped silently.
- If `css-map.json` cannot be read, a warning is printed (`No .bini/css-map.json found; route-scoped CSS links will not be injected.`) and no route CSS is passed to the renderer.

---

## Minification

Every prerendered page and the fallback shell are minified with `html-minifier-terser` using this fixed configuration:

- `collapseWhitespace` with `conservativeCollapse`
- `removeComments: false` (a comment in the source says React separates adjacent text nodes with `<!-- -->` comments and hydration needs them)
- `sortAttributes: false` and `sortClassName: false`
- `removeRedundantAttributes`, `removeEmptyAttributes`, `useShortDoctype`
- `minifyCSS: true`, `minifyJS: false`

If minification throws for a page, that route counts as failed. Minification cannot be turned off through the plugin.

---

## Fallback shell (200.html and 404.html)

After the routes are rendered, `renderer.fallback()` produces a single SPA shell, and the same HTML is written to both `200.html` and `404.html`.

`bini-ssg` does not generate any host rewrite file. A comment in the source says hosts are meant to be configured once with an SPA rule that serves `/200.html` for URLs that have no file. If the fallback cannot be rendered, `404.html` is reported as a failed route.

---

## Configuration

`biniSSG()` takes **no options**. Behavior is fixed:

| Setting | Value |
| --- | --- |
| Routes directory | `src/app`, resolved from Vite's `root` (default `process.cwd()`) |
| Output directory | Vite's `build.outDir`, resolved from `root` (default `dist`) |
| SSR entry | `virtual:bini-ssr-entry`, built into `<outDir>/.bini/server/main.js` |
| Concurrency | 4 (changeable only by calling `prerender({ concurrency })` yourself) |
| Link base | Vite's `base`, with a trailing `/` added when missing; passed to the renderer as `linkBase` |
| Fallback files | `200.html` and `404.html`, always written |
| Minification | Always on |
| Fail on error | Always on |
| Cleanup of `<outDir>/.bini` | After a prerender with no failures |
| Logging | Always on |

---

## Failure behavior

- **Immediate errors** (thrown straight away): the template `index.html` is missing; `bini-router` is missing `createRenderer`, `assertSsrModule`, or `generateRouteManifest`; the SSR bundle is missing, fails to import, or fails `assertSsrModule`; and `renderer.urls()` throws. These messages are prefixed `Bini SSG Error:`. An error thrown by importing `bini-router` or by `generateRouteManifest` is not wrapped and propagates as is.
- **Final error:** when any route failed, the thrown message starts `Bini SSG: <n> route(s) failed to prerender` and lists up to 5 failures.
- **Collected failures:** a route whose `renderer.document()` throws, a route with an unsafe path segment, any page that cannot be minified or written, and a fallback that cannot be rendered or written. The other routes are still processed. Failures are listed under `FAILED`, then the build throws. No page is written for a route whose render failed, and `<outDir>/.bini` is kept for inspection.

---

## Output layout

```text
dist/
  index.html              ← prerendered '/'
  about/
    index.html            ← prerendered route
  about.html              ← twin of about/index.html
  blog/
    index.html
    hello-world/
      index.html
    hello-world.html      ← twin of blog/hello-world/index.html
  200.html                ← SPA fallback shell
  404.html                ← same SPA fallback shell
  assets/                 ← your normal Vite output
```

During the build, `dist/.bini/` also exists (`css-map.json` from the client build and the SSR bundle in `server/`). It is removed once prerendering finishes without failures, and kept if any route fails.

Rules for output paths:

- `/` is written to `index.html`; any other route is written to `<route>/index.html`.
- The `<route>.html` file (the "twin") is written next to the route's folder, with the same contents as `<route>/index.html`. It is skipped for `/`, for the routes `/200` and `/404` (whose names belong to the fallback files), and when the folder is named `index`.
- Route segments are URL-decoded first. A segment that is `.`, `..`, or contains any of `\ / : * ? " < > |` or a null byte is rejected as unsafe, and a route can never resolve outside the output directory.

---

## Programmatic API

```ts
import { biniSSG, prerender } from 'bini-ssg'
import type { PrerenderOptions, PrerenderResult } from 'bini-ssg'
```

| Export | Description |
| --- | --- |
| `biniSSG()` (also the default export) | The Vite plugin. Takes no arguments and returns an array containing one plugin |
| `prerender(options?: PrerenderOptions): Promise<PrerenderResult>` | Runs the prerender step. It requires a finished client build and SSR build. It deletes `<outDir>/.bini` when nothing failed and throws when any route fails |
| `PrerenderOptions` | `{ concurrency?: number }`. The maximum number of concurrent renders. Defaults to 4 |
| `PrerenderResult` | `{ rendered: string[]; failed: Array<{ route: string; error: string }>; elapsedMs: number }`. `rendered` holds route URLs plus `200.html` and `404.html`. Because any failure throws, `failed` is empty in a returned result |

`prerender()` uses the root and output directory recorded by the plugin's `config` hook and the link base recorded by its `configResolved` hook. Without them it defaults to `process.cwd()`, `dist`, and `/`. If `prerender()` runs more than once in the same process, later runs import a copy of the server folder (`server-<n>`, inside `.bini`) instead of the original.

---

## Hosting notes

- Each prerendered route is written to both `<route>/index.html` and `<route>.html`. A comment in the source gives the reason: `vite preview` and most static hosts look for `about.html` when `/about` has no trailing slash. This README has not verified that for any particular host, so check your host's documentation.
- URLs that were not prerendered have no file of their own. No rewrite file is generated; see [Fallback shell](#fallback-shell-200html-and-404html).
- `404.html` has the same contents as `200.html`. The HTTP status a host sends when it serves it is up to the host.

---

## Troubleshooting

**`SSR bundle not found at …`**
The `ssr` environment did not build into `<outDir>/.bini/server`. Run `vite build` and check for an earlier build error.

**`<outDir>/index.html not found`**
The client build did not write the template. Run the client build first with `vite build`.

**`bini-router is missing createRenderer / assertSsrModule / generateRouteManifest`**
Upgrade `bini-router` to a release that exports all three.

**`failed to load the SSR bundle`**
Importing the bundle in Node threw; the underlying error is included in the message.

**`route(s) failed to prerender`**
Each failed route is listed with its error. A failed route writes no page, and `<outDir>/.bini` is kept so you can inspect the SSR bundle.

**`<url> rendered with status <n>`**
`renderer.document()` returned a status of 400 or above. The page is still written.

**`No .bini/css-map.json found`**
`<outDir>/.bini/css-map.json` could not be read or parsed. It is emitted by the client build.

**A URL has no `index.html`**
Only URLs returned by `bini-router`'s `renderer.urls()` are prerendered. Everything else relies on the `200.html` fallback; see [Fallback shell](#fallback-shell-200html-and-404html).

---

## License

MIT © [Binidu Ranasinghe](https://bini.js.org)
