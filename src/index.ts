// src/index.ts
// bini-ssg — static prerendering for bini-router projects.
//
// Every URL that bini-router says is prerendered (static routes + staticParams()
// results, minus `prerender = false`) is rendered once through bini-router's
// shared renderer: the same code the dev server runs per request.
// Everything else is served by one SPA fallback shell (200.html / 404.html). Hosts are configured
// once with the usual SPA rule (serve /200.html for URLs that have no file); no rewrite file is generated.
//
// Tauri and web use the same prerender path. clientLoader routes are prerendered
// as layout + HydrateFallback; data loads in the browser.

import type { Plugin, UserConfig } from 'vite'
import type { RouteManifest, RouteManifestEntry, SsrModule, CssInjection } from 'bini-router'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { gzipSync } from 'node:zlib'
import { minify as minifyHtmlTerser } from 'html-minifier-terser'

type BiniRouterModule = typeof import('bini-router')

export interface PrerenderResult {
  rendered: string[]
  failed: Array<{ route: string; error: string }>
  elapsedMs: number
}

export interface PrerenderOptions {
  /** Max concurrent document() renders (default 4). */
  concurrency?: number
}

const APP_DIR = 'src/app'
const DEFAULT_OUT_DIR = 'dist'
const SSR_ENTRY = 'main.js'
const DEFAULT_CONCURRENCY = 4

const FAIL_ON_ERROR = true
const CLEANUP_SSR = true
const MINIFY = true

const PLUGIN_NAME = 'bini-ssg'
const SSR_ENVIRONMENT = 'ssr'
const VIRTUAL_SSR_ENTRY = 'virtual:bini-ssr-entry'
const BINI_DIR = '.bini'
const CSS_MAP_FILE = 'css-map.json'

/** Filled by the Vite plugin from config.root / build.outDir / base. */
let _ctx: { root: string; outDir: string; linkBase: string; rawBase: string } = {
  root: process.cwd(),
  outDir: path.resolve(process.cwd(), DEFAULT_OUT_DIR),
  linkBase: '/',
  rawBase: '/',
}

const colors = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  blue: '\x1b[34m',
  gray: '\x1b[90m',
} as const

function makeLog() {
  return {
    info: (msg: string) => console.log(`${colors.blue}${colors.bold}INFO${colors.reset} ${msg}`),
    warn: (msg: string) => console.warn(`${colors.yellow}${colors.bold}WARN${colors.reset} ${msg}`),
    fail: (route: string, msg: string) =>
      console.error(`  ${colors.red}✗${colors.reset}     ${route} ${colors.dim}${msg}${colors.reset}`),
    blank: () => console.log(''),
  }
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

function normPath(p: string): string {
  return toPosix(p).toLowerCase()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatBytes(bytes: number): string {
  return `${(bytes / 1024).toFixed(2)} kB`
}

async function fileSizes(absPath: string): Promise<{ raw: number; gzip: number }> {
  const buf = await fs.readFile(absPath)
  return { raw: buf.byteLength, gzip: gzipSync(buf).byteLength }
}

let cachedViteVersion: string | null = null

function getViteVersion(projectRoot: string): string {
  if (cachedViteVersion !== null) return cachedViteVersion
  try {
    const req = createRequire(path.join(projectRoot, 'package.json'))
    const pkgPath = req.resolve('vite/package.json')
    const pkg = req(pkgPath) as { version?: string }
    cachedViteVersion = pkg.version ?? 'unknown'
  } catch {
    cachedViteVersion = 'unknown'
  }
  return cachedViteVersion
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

/**
 * `vite preview` and most static hosts look for `about.html` when `/about` has no trailing slash, so each page is
 * written there as well as to `about/index.html`. Returns null where that name belongs to another file.
 */
function htmlTwinPath(outDir: string, file: string): string | null {
  const dir = path.dirname(file)
  const rel = toPosix(path.relative(outDir, dir))
  if (rel === '' || rel === '200' || rel === '404' || path.basename(dir) === 'index') return null
  return `${dir}.html`
}

function routeToOutputPath(outDir: string, route: string): string {
  if (route === '/') return path.join(outDir, 'index.html')
  const segments = route
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      let decoded = segment
      try {
        decoded = decodeURIComponent(segment)
      } catch {
        /* keep raw */
      }
      if (decoded === '.' || decoded === '..' || /[\\/\0:*?"<>|]/.test(decoded)) {
        throw new Error(`unsafe route segment "${segment}"`)
      }
      return decoded
    })
  const target = path.join(outDir, ...segments, 'index.html')
  const rel = path.relative(outDir, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`route escapes the output directory: ${route}`)
  }
  return target
}

// ─── Route CSS ───────────────────────────────────────────────────────────────

interface CssIndex {
  exact: Map<string, string[]>
  byBase: Map<string, string[][]>
}

function buildCssIndex(raw: Record<string, string[]>): CssIndex {
  const exact = new Map<string, string[]>()
  const byBase = new Map<string, string[][]>()
  for (const [key, urls] of Object.entries(raw)) {
    const n = normPath(key)
    exact.set(n, urls)
    const base = normPath(path.basename(key, path.extname(key)))
    const list = byBase.get(base) ?? []
    list.push(urls)
    byBase.set(base, list)
  }
  return { exact, byBase }
}

function resolveHashedCss(index: CssIndex, sourcePath: string): string[] {
  const direct = index.exact.get(normPath(path.resolve(sourcePath)))
  if (direct) return direct
  const candidates = index.byBase.get(normPath(path.basename(sourcePath, path.extname(sourcePath))))
  return candidates && candidates.length === 1 ? candidates[0] : []
}

async function loadCssIndex(outDir: string): Promise<CssIndex | null> {
  try {
    const raw = await fs.readFile(path.join(outDir, BINI_DIR, CSS_MAP_FILE), 'utf8')
    return buildCssIndex(JSON.parse(raw) as Record<string, string[]>)
  } catch {
    return null
  }
}

// ─── Output ──────────────────────────────────────────────────────────────────

async function minifyHtml(html: string): Promise<string> {
  return minifyHtmlTerser(html, {
    collapseWhitespace: true,
    conservativeCollapse: true,
    // React separates adjacent text nodes with <!-- --> comments: hydration needs them.
    removeComments: false,
    sortAttributes: false,
    sortClassName: false,
    removeRedundantAttributes: true,
    removeEmptyAttributes: true,
    useShortDoctype: true,
    minifyCSS: true,
    minifyJS: false,
  })
}

let ssrLoads = 0

/**
 * The entry must be imported by its plain file URL: chunks import it back as `../main.js`, and a query string
 * would create a second instance with its own React Router context. Repeat builds import a copy of the folder.
 */
async function freshSsrDir(ssrDir: string): Promise<string> {
  ssrLoads += 1
  if (ssrLoads === 1) return ssrDir
  const copy = `${ssrDir}-${ssrLoads}`
  await fs.rm(copy, { recursive: true, force: true })
  await fs.cp(ssrDir, copy, { recursive: true })
  return copy
}

async function loadSsrBundle(ssrDir: string, biniRouter: BiniRouterModule): Promise<SsrModule> {
  const file = path.join(ssrDir, SSR_ENTRY)
  if (!(await exists(file))) {
    throw new Error(
      `Bini SSG Error: SSR bundle not found at ${file}.\n` +
        `The "${SSR_ENVIRONMENT}" environment build did not run. Run: vite build`,
    )
  }
  let mod: unknown
  try {
    const entry = path.join(await freshSsrDir(ssrDir), SSR_ENTRY)
    mod = await import(pathToFileURL(entry).href)
  } catch (error) {
    throw new Error(`Bini SSG Error: failed to load the SSR bundle ${file}.\n${errorMessage(error)}`)
  }
  try {
    return biniRouter.assertSsrModule(mod)
  } catch (error) {
    throw new Error(`Bini SSG Error: ${errorMessage(error)}`)
  }
}

/** Run async work over items with a fixed concurrency limit. */
async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return results
}

export async function prerender(options: PrerenderOptions = {}): Promise<PrerenderResult> {
  const started = Date.now()
  const root = _ctx.root
  const viteVersion = getViteVersion(root)
  const outDir = _ctx.outDir
  const ssrDir = path.join(outDir, BINI_DIR, 'server')
  const appDir = path.resolve(root, APP_DIR)
  const log = makeLog()
  const linkBase = _ctx.linkBase
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)

  const templatePath = path.join(outDir, 'index.html')
  let template: string
  try {
    template = await fs.readFile(templatePath, 'utf8')
  } catch {
    throw new Error(`Bini SSG Error: ${templatePath} not found.\nRun the client build first: vite build`)
  }

  const biniRouter = (await import('bini-router')) as BiniRouterModule
  if (
    typeof biniRouter.createRenderer !== 'function' ||
    typeof biniRouter.assertSsrModule !== 'function' ||
    typeof biniRouter.generateRouteManifest !== 'function'
  ) {
    throw new Error(
      'Bini SSG Error: bini-router is missing createRenderer / assertSsrModule / generateRouteManifest. Upgrade bini-router to a matching release.',
    )
  }

  console.log(
    `${colors.cyan}vite v${viteVersion}${colors.reset} ${colors.green}pre-rendering routes for production...${colors.reset}`,
  )

  const manifest: RouteManifest = biniRouter.generateRouteManifest(appDir)
  const cssIndex = await loadCssIndex(outDir)
  if (!cssIndex) log.warn(`No ${BINI_DIR}/${CSS_MAP_FILE} found; route-scoped CSS links will not be injected.`)

  const ssr = await loadSsrBundle(ssrDir, biniRouter)

  const css = (entry: RouteManifestEntry | null): CssInjection => {
    if (!cssIndex || !entry || entry.css.length === 0) return {}
    const urls = new Set<string>()
    for (const source of entry.css) {
      for (const url of resolveHashedCss(cssIndex, source)) urls.add(url)
    }
    return { links: [...urls] }
  }

  const renderer = biniRouter.createRenderer({ manifest, ssr, template, linkBase, css })

  const failed: Array<{ route: string; error: string }> = []
  const rendered: Array<{ route: string; file: string }> = []

  // Static routes + staticParams() results, minus prerender = false.
  // clientLoader pages are included (prerendered as fallback UI).
  let urls: string[]
  try {
    urls = await renderer.urls()
  } catch (error) {
    throw new Error(`Bini SSG Error: ${errorMessage(error)}`)
  }

  const write = async (file: string, content: string, minify = false): Promise<void> => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, minify && MINIFY ? await minifyHtml(content) : content)
  }

  // Concurrent prerender: each render uses its own Unhead instance; no shared client nav state on the server.
  await mapPool(urls, concurrency, async (url) => {
    try {
      const doc = await renderer.document(url)
      if (doc.status >= 400) log.warn(`${url} rendered with status ${doc.status}`)
      const file = routeToOutputPath(outDir, url)
      const html = MINIFY ? await minifyHtml(doc.html) : doc.html
      await write(file, html)
      const twin = htmlTwinPath(outDir, file)
      if (twin) await write(twin, html)
      rendered.push({ route: url, file })
    } catch (error) {
      failed.push({ route: url, error: errorMessage(error) })
      log.fail(url, errorMessage(error))
    }
  })

  // SPA fallback shell for URLs that were not prerendered.
  try {
    const shell = (await renderer.fallback()).html
    for (const name of ['200.html', '404.html']) {
      const file = path.join(outDir, name)
      await write(file, shell, true)
      rendered.push({ route: name, file })
    }
  } catch (error) {
    failed.push({ route: '404.html', error: errorMessage(error) })
    log.fail('404.html', errorMessage(error))
  }

  rendered.sort((a, b) => a.route.localeCompare(b.route))

  const elapsedMs = Date.now() - started

  if (failed.length > 0) {
    log.blank()
    console.error(
      `${colors.red}${colors.bold}FAILED${colors.reset} ${failed.length} route(s) could not be prerendered:`,
    )
    for (const f of failed) console.error(`  ${colors.red}✗${colors.reset} ${f.route}\n    ${f.error}`)
    if (FAIL_ON_ERROR) {
      const detail = failed
        .slice(0, 5)
        .map((f) => `  ${f.route}: ${f.error}`)
        .join('\n')
      const more = failed.length > 5 ? `\n  ...and ${failed.length - 5} more` : ''
      throw new Error(`Bini SSG: ${failed.length} route(s) failed to prerender\n${detail}${more}`)
    }
  }

  if (CLEANUP_SSR && failed.length === 0) {
    const bini = path.join(outDir, BINI_DIR)
    if (!path.relative(outDir, bini).startsWith('..')) {
      await fs.rm(bini, { recursive: true, force: true }).catch(() => {})
    }
  }

  console.log('computing gzip size...')

  const rows: Array<{ rel: string; raw: number; gzip: number }> = []
  for (const { file } of rendered) {
    const rel = toPosix(path.relative(root, file))
    try {
      const { raw, gzip } = await fileSizes(file)
      rows.push({ rel, raw, gzip })
    } catch {
      rows.push({ rel, raw: 0, gzip: 0 })
    }
  }

  const pathWidth = rows.reduce((m, e) => Math.max(m, e.rel.length), 0)
  const sizeWidth = rows.reduce((m, e) => Math.max(m, formatBytes(e.raw).length), 0)
  const gzipWidth = rows.reduce((m, e) => Math.max(m, formatBytes(e.gzip).length), 0)

  for (const e of rows) {
    const dir = e.rel.includes('/') ? e.rel.slice(0, e.rel.lastIndexOf('/') + 1) : ''
    const name = e.rel.slice(dir.length)
    const sizeText = formatBytes(e.raw).padStart(sizeWidth)
    const gzipText = formatBytes(e.gzip).padStart(gzipWidth)
    console.log(
      `${colors.gray}${dir}${colors.reset}` +
        `${colors.cyan}${name}${colors.reset}` +
        ' '.repeat(Math.max(1, pathWidth - e.rel.length + 2)) +
        `${colors.dim}${sizeText} │ gzip: ${gzipText}${colors.reset}`,
    )
  }
  log.blank()
  console.log(`${colors.green}✓ built in ${elapsedMs}ms${colors.reset}`)

  return { rendered: rendered.map((r) => r.route), failed, elapsedMs }
}

export function biniSSG(): Plugin[] {
  let root = process.cwd()
  let outDir = path.resolve(root, DEFAULT_OUT_DIR)
  let ssrDir = path.join(outDir, BINI_DIR, 'server')

  const resolvePaths = (userConfig: UserConfig): void => {
    root = userConfig.root ? path.resolve(userConfig.root) : process.cwd()
    outDir = path.resolve(root, userConfig.build?.outDir ?? DEFAULT_OUT_DIR)
    ssrDir = path.join(outDir, BINI_DIR, 'server')
    _ctx.root = root
    _ctx.outDir = outDir
  }

  const main: Plugin = {
    name: PLUGIN_NAME,
    // Always prerender on build (web and Tauri). No BINI_SPA / TAURI skip.
    apply: (_config, env) => env.command === 'build',

    async config(userConfig: UserConfig) {
      resolvePaths(userConfig)

      const result: UserConfig = {
        // Makes `vite build` build every environment; the buildApp hook below does the rest.
        ...(userConfig.builder ? {} : { builder: {} }),
        ssr: {
          noExternal: true,
        },
        environments: {
          [SSR_ENVIRONMENT]: {
            consumer: 'server',
            resolve: {
              noExternal: true,
            },
            build: {
              ssr: true,
              outDir: ssrDir,
              emptyOutDir: false,
              copyPublicDir: false,
              ssrEmitAssets: false,
              minify: false,
              rolldownOptions: {
                input: { main: VIRTUAL_SSR_ENTRY },
                // Bundle everything (including React) for a single Context instance.
                output: {
                  format: 'es',
                  entryFileNames: '[name].js',
                  chunkFileNames: 'chunks/[name]-[hash].js',
                },
              },
            },
          },
        } as UserConfig['environments'],
      }

      return result
    },

    configResolved(config) {
      const raw = (config.base || '/').trim() || '/'
      _ctx.rawBase = raw
      // Absolute base only (relative base is rejected by bini-router).
      _ctx.linkBase = raw.endsWith('/') || raw === '/' ? raw : raw + '/'
      _ctx.root = root
      _ctx.outDir = outDir
    },

    // 'post' runs after a user's builder.buildApp and after bini-router's hook (it is `enforce: 'pre'`),
    // so the API is already built and nothing is built twice.
    buildApp: {
      order: 'post',
      async handler(builder) {
        for (const name of ['client', SSR_ENVIRONMENT]) {
          const environment = builder.environments[name]
          if (environment && !environment.isBuilt) await builder.build(environment)
        }
        await prerender()
      },
    },

    generateBundle(_outputOptions, bundle) {
      if (this.environment?.name !== 'client') return
      const map: Record<string, string[]> = {}
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue
        const imported = (output as any).viteMetadata?.importedCss as Set<string> | undefined
        if (!imported || imported.size === 0) continue
        for (const moduleId of Object.keys((output as any).modules ?? {})) {
          const key = toPosix(moduleId)
          map[key] = [...new Set([...(map[key] ?? []), ...imported])]
        }
      }
      this.emitFile({
        type: 'asset',
        fileName: `${BINI_DIR}/${CSS_MAP_FILE}`,
        source: JSON.stringify(map),
      })
    },
  }

  return [main]
}

export default biniSSG