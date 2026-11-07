// src/index.ts
// bini-ssg — static prerendering for bini-router projects.

import type { Plugin, UserConfig } from 'vite'
import type { RouteManifest, RouteManifestEntry } from 'bini-router'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { gzipSync } from 'node:zlib'
import { parse } from 'node-html-parser'
import { minify as minifyHtmlTerser } from 'html-minifier-terser'

export type { HeadNode } from 'bini-router'
import type { HeadNode } from 'bini-router'


interface ShellRoute {
  routePath: string
  dir: string
  clientOnly: boolean
  catchallKind: 'required' | 'optional' | null
}

type BiniRouterModule = typeof import('bini-router') & {
  getShellRoutes?: (manifest: RouteManifest) => ShellRoute[]
  deriveBase?: (
    configBase: string,
    command: 'serve' | 'build',
  ) => { routerBasename: string; assetBase: string; apiPrefix: string; raw: string; runtimeBasename: boolean }
}

export interface PrerenderResult {
  rendered: string[]
  failed: Array<{ route: string; error: string }>
  elapsedMs: number
}

type StaticParamsTable = Record<string, () => Promise<unknown>>
type PrerenderOptOutTable = Record<string, boolean>

interface SSRModule {
  render: (url: string) => Promise<string> | string
  __staticParams?: StaticParamsTable
  __prerenderOptOut?: PrerenderOptOutTable
}

interface QueueItem {
  route: string
  depth: number
}

const APP_DIR = 'src/app'
const DEFAULT_OUT_DIR = 'dist'
const SSR_ENTRY = 'main.js'

const CRAWL_DEPTH = Infinity
const FAIL_ON_ERROR = true
const GENERATE_404 = true
const CLEANUP_SSR = true
const MINIFY = true
const INCLUDE_ROOT = true

const PLUGIN_NAME = 'bini-ssg'
const SSR_ENVIRONMENT = 'ssr'
const VIRTUAL_SSR_ENTRY = 'virtual:bini-ssr-entry'
const BINI_DIR = '.bini'
const CSS_MAP_FILE = 'css-map.json'
const ROOT_MARKER = '__BINI_SSG_ROOT_CONTENT__'
const NOT_FOUND_PROBE = '/__bini_not_found__'
const SHELL_MARKER_SCRIPT = '<script>window.__BINI_SHELL__=true;</script>'

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
])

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

function makeLog(quiet: boolean) {
  const out = (msg: string) => {
    if (!quiet) console.log(msg)
  }
  return {
    info: (msg: string) => out(`${colors.blue}${colors.bold}INFO${colors.reset} ${msg}`),
    success: (msg: string) => out(`${colors.green}${colors.bold}SUCCESS${colors.reset} ${msg}`),
    step: (msg: string) => out(`${colors.cyan}${colors.bold}STEP${colors.reset} ${msg}`),
    pre: (msg: string) => out(`${colors.green}${msg}${colors.reset}`),
    detail: (msg: string) => out(`  ${colors.dim}${msg}${colors.reset}`),
    ok: (route: string, file: string, width: number) =>
      out(`  ${colors.green}ok${colors.reset}    ${route.padEnd(width)} → ${colors.dim}${file}${colors.reset}`),
    warn: (msg: string) => console.warn(`${colors.yellow}${colors.bold}WARN${colors.reset} ${msg}`),
    fail: (route: string, msg: string) =>
      console.error(`  ${colors.red}✗${colors.reset}     ${route} ${colors.dim}${msg}${colors.reset}`),
    blank: () => out(''),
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

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function resolvePathSegments(p: string): string {
  const out: string[] = []
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') { out.pop(); continue }
    out.push(part)
  }
  return '/' + out.join('/')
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

async function readStaticParams(
  ssr: SSRModule,
  routePattern: string,
): Promise<Record<string, unknown>[] | null> {
  const table = ssr.__staticParams
  const fn = table?.[routePattern]
  if (typeof fn !== 'function') return null
  try {
    const result = await fn()
    if (!Array.isArray(result)) return null
    return result.filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object')
  } catch {
    return null
  }
}

function readPrerenderOptOut(ssr: SSRModule, routePattern: string): boolean {
  const table = ssr.__prerenderOptOut
  return table?.[routePattern] === true
}

function findMatchedPattern(
  manifest: RouteManifest,
  route: string,
  matchRoute: typeof import('bini-router').matchRoute,
): string | null {
  if (manifest.metadata[route]) return route
  for (const pattern of manifest.dynamic) {
    const entry = manifest.metadata[pattern]
    if (!entry) continue
    if (
      matchRoute(pattern, route, {
        enforceNonEmptyCatchAll: entry.catchallKind === 'required',
        catchallParamName: entry.catchallParamName,
      }) !== null
    ) {
      return pattern
    }
  }
  return null
}

function substituteParams(pattern: string, params: Record<string, unknown>): string | null {
  const isUnsafe = (v: string): boolean =>
    v === '.' || v === '..' || v.includes('/') || v.includes('\\') || v.includes('\0')

  let out = pattern
  let missing = false

  out = out.replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, (_, key: string) => {
    const raw = params[key]
    if (typeof raw !== 'string' && typeof raw !== 'number') { missing = true; return '' }
    const s = String(raw)
    if (isUnsafe(s)) { missing = true; return '' }
    return encodeURIComponent(s)
  })

  out = out.replace(/(\*\*|\*)$/, (m) => {
    const raw = params['*']
    let segments: string[] = []
    if (Array.isArray(raw)) segments = raw.map(String)
    else if (typeof raw === 'string') segments = raw.split('/')
    else { missing = true; return '' }
    if (segments.some(isUnsafe)) { missing = true; return '' }
    return segments.map(encodeURIComponent).join('/')
  })

  return missing ? null : out
}

export function headTreeToHtml(nodes: HeadNode[]): string {
  let out = ''
  for (const n of nodes) {
    if (n.t === 'text') {
      out += escapeText(n.value)
    } else if (n.t === 'raw') {
      out += n.value
    } else {
      const attrs = Object.entries(n.attrs)
        .map(([k, v]) => (v === '' ? k : `${k}="${escapeAttr(v)}"`))
        .join(' ')
      const open = attrs ? `<${n.tag} ${attrs}>` : `<${n.tag}>`
      const tag = n.tag.toLowerCase()
      if (VOID_ELEMENTS.has(tag)) { out += open; continue }
      if (tag === 'script') {
        const inner = n.children
          .map((c) => (c.t === 'raw' ? c.value.replace(/</g, '\\u003c') : headTreeToHtml([c])))
          .join('')
        out += `${open}${inner}</${n.tag}>`
        continue
      }
      out += `${open}${headTreeToHtml(n.children)}</${n.tag}>`
    }
  }
  return out
}

function routeToOutputPath(outDir: string, route: string): string {
  if (route === '/') return path.join(outDir, 'index.html')
  const segments = route
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      let decoded = segment
      try { decoded = decodeURIComponent(segment) } catch { /* keep raw */ }
      if (decoded === '.' || decoded === '..' || /[\\/\0:*?"<>|]/.test(decoded)) {
        throw new Error(`unsafe route segment "${segment}"`)
      }
      return decoded
    })
  const target = path.join(outDir, ...segments, 'index.html')
  const rel = path.relative(outDir, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`route escapes the output directory: ${route}`)
  return target
}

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
  } catch { return null }
}

function applyHead(
  doc: ReturnType<typeof parse>,
  meta: RouteManifestEntry | null,
  cssUrls: string[],
  shell: boolean,
): void {
  const head = doc.querySelector('head')

  if (head && meta) {
    const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
    const m = (meta.meta ?? {}) as Record<string, unknown>

    const title = str(meta.title) ?? str(m.title)
    if (title) {
      const existing = head.querySelector('title')
      if (existing) existing.textContent = title
      else head.insertAdjacentHTML('afterbegin', `<title>${escapeText(title)}</title>`)
    }

    const ensureMeta = (name: string, content: string, property = false) => {
      const attr = property ? 'property' : 'name'
      const existing = head.querySelector(`meta[${attr}="${name}"]`)
      if (existing) existing.setAttribute('content', content)
      else head.insertAdjacentHTML('beforeend', `<meta ${attr}="${name}" content="${escapeAttr(content)}" />`)
    }

    const ensureLink = (rel: string, href: string, extra: Record<string, string> = {}) => {
      const existing = head.querySelector(`link[rel="${rel}"]`)
      if (existing) { existing.setAttribute('href', href); return }
      const attrs = [
        `rel="${escapeAttr(rel)}"`,
        `href="${escapeAttr(href)}"`,
        ...Object.entries(extra).map(([k, v]) => `${k}="${escapeAttr(v)}"`),
      ].join(' ')
      head.insertAdjacentHTML('beforeend', `<link ${attrs} />`)
    }

    if (str(m.description)) ensureMeta('description', str(m.description)!)
    if (str(m.themeColor)) ensureMeta('theme-color', str(m.themeColor)!)
    if (str(m.robots)) ensureMeta('robots', str(m.robots)!)
    if (str(m.author)) ensureMeta('author', str(m.author)!)

    const keywords = m.keywords
    if (typeof keywords === 'string') ensureMeta('keywords', keywords)
    else if (Array.isArray(keywords)) {
      const joined = keywords.filter((k): k is string => typeof k === 'string').join(', ')
      if (joined) ensureMeta('keywords', joined)
    }

    if (str(m.canonical)) ensureLink('canonical', str(m.canonical)!)
    if (str(m.manifest)) ensureLink('manifest', str(m.manifest)!)

    const icons = m.icons as Record<string, Array<{ url: string; type?: string; sizes?: string }>> | undefined
    if (icons) {
      const withExtra = (e: { type?: string; sizes?: string }) => {
        const extra: Record<string, string> = {}
        if (e.type) extra.type = e.type
        if (e.sizes) extra.sizes = e.sizes
        return extra
      }
      for (const e of icons.icon ?? []) ensureLink('icon', e.url, withExtra(e))
      for (const e of icons.shortcut ?? []) ensureLink('shortcut icon', e.url)
      for (const e of icons.apple ?? []) ensureLink('apple-touch-icon', e.url, withExtra(e))
    }

    const og = m.openGraph as Record<string, unknown> | undefined
    if (og && str(og.title)) {
      ensureMeta('og:title', str(og.title)!, true)
      ensureMeta('og:type', str(og.type) ?? 'website', true)
      if (str(og.description)) ensureMeta('og:description', str(og.description)!, true)
      if (str(og.url)) ensureMeta('og:url', str(og.url)!, true)
      if (str(og.siteName)) ensureMeta('og:site_name', str(og.siteName)!, true)

      const images: unknown[] = Array.isArray(og.images) ? og.images : og.image ? [og.image] : []
      for (const image of images) {
        const entry = typeof image === 'string' ? { url: image } : (image as Record<string, unknown>)
        if (!str(entry.url)) continue
        head.insertAdjacentHTML('beforeend', `<meta property="og:image" content="${escapeAttr(str(entry.url)!)}" />`)
        if (entry.width != null) head.insertAdjacentHTML('beforeend', `<meta property="og:image:width" content="${escapeAttr(String(entry.width))}" />`)
        if (entry.height != null) head.insertAdjacentHTML('beforeend', `<meta property="og:image:height" content="${escapeAttr(String(entry.height))}" />`)
        if (str(entry.alt)) head.insertAdjacentHTML('beforeend', `<meta property="og:image:alt" content="${escapeAttr(str(entry.alt)!)}" />`)
      }
    }

    const tw = m.twitter as Record<string, unknown> | undefined
    if (tw && str(tw.title)) {
      ensureMeta('twitter:card', str(tw.card) ?? 'summary_large_image')
      ensureMeta('twitter:title', str(tw.title)!)
      if (str(tw.description)) ensureMeta('twitter:description', str(tw.description)!)
      if (str(tw.creator)) ensureMeta('twitter:creator', str(tw.creator)!)

      const images: unknown[] = Array.isArray(tw.images) ? tw.images : tw.image ? [tw.image] : []
      const first = images[0]
      const firstUrl = typeof first === 'string' ? first : str((first as Record<string, unknown> | undefined)?.url)
      if (firstUrl) ensureMeta('twitter:image', firstUrl)
    }
  }

  const documentConfig = meta?.document
  if (documentConfig) {
    const htmlEl = doc.querySelector('html')
    if (htmlEl && documentConfig.html) {
      for (const [k, v] of Object.entries(documentConfig.html)) if (typeof v === 'string') htmlEl.setAttribute(k, v)
    }
    const bodyEl = doc.querySelector('body')
    if (bodyEl && documentConfig.body) {
      for (const [k, v] of Object.entries(documentConfig.body)) if (typeof v === 'string') bodyEl.setAttribute(k, v)
    }
  }

  if (head && cssUrls.length > 0) {
    const present = new Set(head.querySelectorAll('link[rel="stylesheet"]').map((l) => (l.getAttribute('href') ?? '').replace(/^\/+/, '')))
    for (const url of cssUrls) {
      const clean = url.replace(/^\/+/, '')
      if (present.has(clean)) continue
      present.add(clean)
      head.insertAdjacentHTML('beforeend', `<link rel="stylesheet" href="${escapeAttr('/' + clean)}" />`)
    }
  }

  if (head && shell) head.insertAdjacentHTML('beforeend', SHELL_MARKER_SCRIPT)
}

const HOISTABLE_TAGS = new Set(['title', 'meta', 'link'])
const HOISTABLE_SCRIPT_TYPE = 'application/ld+json'

function hoistKey(el: any): string {
  const tag = String(el.rawTagName ?? el.tagName ?? '').toLowerCase()
  if (tag === 'title') return 'title'
  if (tag === 'meta') {
    const name = el.getAttribute('name')
    const property = el.getAttribute('property')
    const httpEquiv = el.getAttribute('http-equiv')
    const charset = el.getAttribute('charset')
    const id = el.getAttribute('id')
    const key = name ?? property ?? httpEquiv ?? charset ?? id
    return key ? `meta:${key.toLowerCase()}` : `meta:anon:${Math.random()}`
  }
  if (tag === 'link') {
    const rel = (el.getAttribute('rel') ?? '').toLowerCase()
    const href = el.getAttribute('href') ?? ''
    return `link:${rel}:${href}`
  }
  if (tag === 'script' && el.getAttribute('type') === HOISTABLE_SCRIPT_TYPE) {
    const body = String(el.innerHTML ?? el.textContent ?? '').trim()
    return `script:${HOISTABLE_SCRIPT_TYPE}:${body.slice(0, 64)}`
  }
  return `${tag}:${Math.random()}`
}

function hoistHeadTags(html: string, doc: ReturnType<typeof parse>): string {
  const rendered = parse(html, { comment: true })
  const head = doc.querySelector('head')
  if (!head) return html

  const collected: any[] = []
  for (const tag of HOISTABLE_TAGS) collected.push(...rendered.querySelectorAll(tag))
  collected.push(...rendered.querySelectorAll('script').filter((s: any) => s.getAttribute('type') === HOISTABLE_SCRIPT_TYPE))

  const seen = new Map<string, any>()
  for (const el of collected) {
    const key = hoistKey(el)
    const prev = seen.get(key)
    if (prev && prev !== el) prev.remove()
    seen.set(key, el)
  }

  for (const [key, el] of seen) {
    const existingInHead = head.querySelectorAll('title, meta, link').find((h: any) => hoistKey(h) === key)
    if (existingInHead) existingInHead.remove()
    const outer = el.outerHTML
    el.remove()
    head.insertAdjacentHTML('beforeend', outer)
  }

  return rendered.toString()
}

function extractInternalLinks(html: string, base: string = '/'): string[] {
  let root: ReturnType<typeof parse>
  try { root = parse(html, { comment: true }) } catch { return [] }

  const baseHref = root.querySelector('base')?.getAttribute('href') ?? '/'
  const links: string[] = []
  const seen = new Set<string>()
  const routerBase = base === '/' ? '' : base.replace(/\/$/, '')

  for (const a of root.querySelectorAll('a[href]')) {
    const href = (a.getAttribute('href') ?? '').trim()
    if (!href || href.startsWith('#')) continue
    if (href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) continue
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(href) || href.startsWith('//')) continue

    let resolved = href
    if (!resolved.startsWith('/')) {
      const b = baseHref.endsWith('/') ? baseHref : baseHref + '/'
      resolved = b + resolved
    }
    resolved = resolvePathSegments(resolved.split('#')[0].split('?')[0])
    if (!resolved.startsWith('/')) continue

    if (routerBase) {
      if (resolved === routerBase || resolved.startsWith(routerBase + '/')) {
        resolved = resolved.slice(routerBase.length) || '/'
      } else {
        continue
      }
    }

    if (resolved.startsWith('/assets/') || resolved.startsWith('/_next/') || resolved.startsWith('/static/') ||
        /\.(png|jpe?g|gif|svg|webp|avif|ico|css|js|mjs|map|woff2?|ttf|eot|mp4|webm|mp3|wav|pdf|xml|txt|json)$/i.test(resolved)) continue
    if (resolved.length > 1 && resolved.endsWith('/')) resolved = resolved.slice(0, -1)
    if (!seen.has(resolved)) { seen.add(resolved); links.push(resolved) }
  }
  return links
}

async function minifyHtml(html: string): Promise<string> {
  return minifyHtmlTerser(html, {
    collapseWhitespace: true,
    conservativeCollapse: true,
    removeComments: false,
    sortAttributes: false,
    sortClassName: false,
    removeRedundantAttributes: true,
    removeEmptyAttributes: true,
    useShortDoctype: true,
    minifyCSS: true,
    minifyJS: true,
    processScripts: ['text/javascript', 'application/javascript', 'module'],
  })
}

async function runQueue(
  initial: QueueItem[],
  worker: (item: QueueItem, enqueue: (item: QueueItem) => void) => Promise<void>,
): Promise<void> {
  const queue = [...initial]
  while (queue.length > 0) {
    const item = queue.shift()!
    await worker(item, (next) => queue.push(next))
  }
}

async function exists(file: string): Promise<boolean> {
  try { await fs.access(file); return true } catch { return false }
}

async function loadSsrModule(ssrDir: string, entry: string): Promise<SSRModule> {
  const file = path.join(ssrDir, entry)
  if (!(await exists(file))) {
    throw new Error(
      `Bini SSG Error: SSR bundle not found at ${file}.\n` +
      `Run the SSR build first: vite build --ssr src/main.tsx`,
    )
  }
  let mod: Record<string, unknown>
  try {
    mod = (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)) as Record<string, unknown>
  } catch (error) {
    throw new Error(`Bini SSG Error: failed to load the SSR bundle ${file}.\n${errorMessage(error)}`)
  }
  if (typeof mod.render !== 'function') throw new Error('Bini SSG Error: SSR bundle does not export render().')
  return mod as unknown as SSRModule
}

async function collectStaticParams(
  manifest: RouteManifest,
  ssr: SSRModule,
  log: ReturnType<typeof makeLog>,
): Promise<string[]> {
  const urls: string[] = []
  for (const pattern of manifest.dynamic) {
    const entry = manifest.metadata[pattern]
    if (!entry?.staticParams) continue
    if (readPrerenderOptOut(ssr, pattern)) continue
    const paramsList = await readStaticParams(ssr, pattern)
    if (!paramsList) {
      log.warn(`${pattern}: staticParams() returned no usable entries (or threw).`)
      continue
    }
    for (const params of paramsList) {
      const url = substituteParams(pattern, params)
      if (url) urls.push(url)
      else log.warn(`${pattern}: staticParams() entry ${JSON.stringify(params)} missing or unsafe param.`)
    }
  }
  return urls
}

export interface PrerenderOptions {
  base?: string
}

export async function prerender(options: PrerenderOptions = {}): Promise<PrerenderResult> {
  const started = Date.now()
  const root = process.cwd()
  const viteVersion = getViteVersion(root)
  const outDir = path.resolve(root, DEFAULT_OUT_DIR)
  const ssrDir = path.join(outDir, BINI_DIR, 'server')
  const appDir = path.resolve(root, APP_DIR)
  const log = makeLog(false)
  const base = options.base ?? '/'

  const templatePath = path.join(outDir, 'index.html')
  let template: string
  try {
    template = await fs.readFile(templatePath, 'utf8')
  } catch {
    throw new Error(`Bini SSG Error: ${templatePath} not found.\nRun the client build first: vite build`)
  }

  const shellDoc = parse(template, { comment: true, voidTag: { closingSlash: true } })
  const rootEl = shellDoc.querySelector('#root')
  if (!rootEl) throw new Error(`Bini SSG Error: ${templatePath} has no element with id="root".`)
  rootEl.innerHTML = ROOT_MARKER
  const templateWithMarker = shellDoc.toString()

  const biniRouter = (await import('bini-router')) as BiniRouterModule

  const getShellRoutes = biniRouter.getShellRoutes
  if (typeof getShellRoutes !== 'function') {
    throw new Error(
      'Bini SSG Error: bini-router is too old (missing getShellRoutes). ' +
      'Upgrade bini-router to a version that exports getShellRoutes / clientOnly.',
    )
  }

  const manifest: RouteManifest = biniRouter.generateRouteManifest(appDir)
  const staticRoutes: string[] = manifest.static ?? []
  const cssIndex = await loadCssIndex(outDir)
  if (!cssIndex) log.warn(`No ${BINI_DIR}/${CSS_MAP_FILE} found; route-scoped CSS links will not be injected.`)

  const ssr = await loadSsrModule(ssrDir, SSR_ENTRY)

  if (
    manifest.dynamic.some((p) => manifest.metadata[p]?.staticParams) &&
    typeof ssr.__staticParams === 'undefined'
  ) {
    throw new Error(
      'Bini SSG Error: SSR bundle does not export __staticParams. ' +
      'Upgrade bini-router to >=3.1.2 and rebuild.',
    )
  }

  const failed: Array<{ route: string; error: string }> = []
  const seeds: string[] = []
  const dynamicSeeds = await collectStaticParams(manifest, ssr, log)
  for (const route of staticRoutes) {
    seeds.push(route)
  }
  if (INCLUDE_ROOT && !seeds.includes('/')) seeds.unshift('/')

  const staticParamSet = new Set(dynamicSeeds)
  const uniqueSeeds = [...new Set([...dynamicSeeds, ...seeds])]
  if (uniqueSeeds.length === 0) {
    log.warn('No routes to prerender.')
    return { rendered: [], failed, elapsedMs: Date.now() - started }
  }

  const visited = new Set<string>()
  const queued = new Set<string>(uniqueSeeds)
  const rendered: Array<{ route: string; file: string }> = []

  let html404 = null as string | null

  const buildPage = (route: string, appHtml: string, shell: boolean, noMeta = false): string => {
    let meta: RouteManifestEntry | null = null
    let cssUrls: string[] = []
    if (!noMeta) {
      try {
        meta = biniRouter.getMetadataForRoute(manifest, route)
        const sources = biniRouter.getCssForRoute(manifest, route) ?? []
        if (cssIndex && sources.length > 0) {
          const urls = new Set<string>()
          for (const source of sources) for (const url of resolveHashedCss(cssIndex, source)) urls.add(url)
          cssUrls = [...urls]
        }
      } catch { /* best-effort enrichments */ }
    }

    const doc = parse(templateWithMarker, { comment: true, voidTag: { closingSlash: true } })
    applyHead(doc, meta, cssUrls, shell)
    const hoisted = hoistHeadTags(appHtml, doc)
    let result = doc.toString().replace(ROOT_MARKER, () => hoisted)

    const documentHeadHtml = meta?.document?.head && meta.document.head.length > 0
      ? headTreeToHtml(meta.document.head as HeadNode[])
      : ''
    if (documentHeadHtml) {
      result = result.replace(/<\/head>/i, () => `${documentHeadHtml}</head>`)
    }
    return result
  }

  const writePage = async (route: string, html: string): Promise<string> => {
    const file = routeToOutputPath(outDir, route)
    await fs.mkdir(path.dirname(file), { recursive: true })
    const out = MINIFY ? await minifyHtml(html) : html
    await fs.writeFile(file, out)
    return file
  }

  const writeShell = async (route: string): Promise<void> => {
    const html = buildPage(route, '', true)
    const file = await writePage(route, html)
    rendered.push({ route: `${route} (shell)`, file })
  }

  await runQueue(
    uniqueSeeds.map((route) => ({ route, depth: 0 })),
    async ({ route, depth }, enqueue) => {
      if (visited.has(route)) return
      visited.add(route)

      const meta = biniRouter.getMetadataForRoute(manifest, route)
      const fromStaticParams = staticParamSet.has(route)

      const matchedPattern = findMatchedPattern(manifest, route, biniRouter.matchRoute)
      const optOut = matchedPattern ? readPrerenderOptOut(ssr, matchedPattern) : false

      if (optOut || (meta?.clientOnly && !fromStaticParams)) {
        try {
          await writeShell(route)
        } catch (error) {
          failed.push({ route, error: errorMessage(error) })
          log.fail(route, errorMessage(error))
        }
        return
      }

      let appHtml = ''
      try {
        const result = await ssr.render(route)
        if (typeof result !== 'string') throw new Error(`render() returned ${typeof result}, expected a string`)
        if (result.trim() === '') throw new Error('render() returned an empty string')
        appHtml = result
      } catch (error) {
        const msg = errorMessage(error)
        failed.push({ route, error: `render() failed: ${msg}` })
        log.fail(route, `render() failed: ${msg}`)
        return
      }

      try {
        const html = buildPage(route, appHtml, false)
        if (route === '/404') html404 = html
        const file = await writePage(route, html)
        rendered.push({ route, file })
      } catch (error) {
        failed.push({ route, error: errorMessage(error) })
        log.fail(route, errorMessage(error))
        return
      }

      if (depth < CRAWL_DEPTH) {
        for (const link of extractInternalLinks(appHtml, base)) {
          if (!visited.has(link) && !queued.has(link)) {
            queued.add(link)
            enqueue({ route: link, depth: depth + 1 })
          }
        }
      }
    },
  )

  for (const pattern of manifest.dynamic) {
    const entry = manifest.metadata[pattern]
    if (!entry) continue
    if (entry.staticParams) continue
    const matched = [...visited].some((v) =>
      biniRouter.matchRoute(pattern, v, {
        enforceNonEmptyCatchAll: entry.catchallKind === 'required',
        catchallParamName: entry.catchallParamName,
      }) !== null,
    )
    if (!matched) {
      log.warn(
        `${pattern} has no staticParams() and no page links to it. ` +
        `Only a CSR shell will be written for this route. ` +
        `Add staticParams() to ${path.relative(root, entry.filePath)} to prerender specific URLs.`,
      )
    }
  }

  const shellRoutes: ShellRoute[] = getShellRoutes(manifest)
  for (const shell of shellRoutes) {
    const logical = shell.routePath.includes(':') || shell.routePath.includes('*')
      ? (shell.dir.split('/').filter((p) => !p.startsWith('[')).length === 0
          ? '/'
          : '/' + shell.dir.split('/').filter((p) => !p.startsWith('[')).join('/'))
      : shell.routePath

    if (visited.has(logical) || visited.has(`__shell__:${logical}`)) continue
    visited.add(`__shell__:${logical}`)
    try {
      const outRel = shell.dir || logical.replace(/^\//, '')
      const file = path.join(outDir, outRel, 'index.html')
      await fs.mkdir(path.dirname(file), { recursive: true })
      const html = buildPage(shell.routePath, '', true)
      const out = MINIFY ? await minifyHtml(html) : html
      await fs.writeFile(file, out)
      rendered.push({ route: `${shell.routePath} (shell)`, file })
    } catch (error) {
      failed.push({ route: `${shell.routePath} (shell)`, error: errorMessage(error) })
      log.fail(`${shell.routePath} (shell)`, errorMessage(error))
    }
  }

  if (GENERATE_404) {
    let html: string | null = html404
    let shell = false
    if (html === null) {
      let probe = ''
      try {
        const result = await ssr.render(NOT_FOUND_PROBE)
        if (typeof result !== 'string') throw new Error(`render() returned ${typeof result}, expected a string`)
        probe = result
      } catch { shell = true }
      try {
        html = buildPage(NOT_FOUND_PROBE, probe, shell, /* noMeta */ true)
      } catch (error) {
        failed.push({ route: '404.html', error: errorMessage(error) })
        log.fail('404.html', errorMessage(error))
        html = null
      }
    }
    if (html !== null) {
      try {
        await fs.writeFile(path.join(outDir, '404.html'), MINIFY ? await minifyHtml(html) : html)
        rendered.push({ route: '404.html', file: path.join(outDir, '404.html') })
      } catch (error) {
        failed.push({ route: '404.html', error: errorMessage(error) })
        log.fail('404.html', errorMessage(error))
      }
    }
  }

  rendered.sort((a, b) => a.route.localeCompare(b.route))

  const elapsedMs = Date.now() - started

  if (failed.length > 0) {
    log.blank()
    console.error(`${colors.red}${colors.bold}FAILED${colors.reset} ${failed.length} route(s) could not be prerendered:`)
    for (const f of failed) console.error(`  ${colors.red}✗${colors.reset} ${f.route}\n    ${f.error}`)
    if (FAIL_ON_ERROR) throw new Error(`Bini SSG: ${failed.length} route(s) failed to prerender (${failed.map((f) => f.route).join(', ')})`)
  }

  if (CLEANUP_SSR && failed.length === 0) {
    await fs.rm(path.join(outDir, BINI_DIR), { recursive: true, force: true }).catch(() => {})
  }

  console.log(`${colors.cyan}vite v${viteVersion}${colors.reset} ${colors.green}pre-rendering routes for production...${colors.reset}`)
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
  let routerBasename = '/'

  const resolvePaths = (userConfig: UserConfig): void => {
    root = userConfig.root ? path.resolve(userConfig.root) : process.cwd()
    outDir = path.resolve(root, userConfig.build?.outDir ?? DEFAULT_OUT_DIR)
    ssrDir = path.join(outDir, BINI_DIR, 'server')
  }

  const main: Plugin = {
    name: PLUGIN_NAME,
    apply: 'build',

    async config(userConfig: UserConfig) {
      resolvePaths(userConfig)

      const result: UserConfig = {
        environments: {
          [SSR_ENVIRONMENT]: {
            consumer: 'server',
            build: {
              ssr: true,
              outDir: ssrDir,
              emptyOutDir: false,
              copyPublicDir: false,
              ssrEmitAssets: false,
              minify: false,
              rolldownOptions: {
                input: { main: VIRTUAL_SSR_ENTRY },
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

      const biniRouter = (await import('bini-router')) as BiniRouterModule
      const existing = userConfig.builder?.buildApp as ((b: any) => Promise<void>) & { __bini?: boolean } | undefined
      if (!existing) result.builder = { buildApp: biniRouter.createBiniBuildApp() as any }
      return result
    },

    async configResolved(config) {
      try {
        const biniRouter = (await import('bini-router')) as BiniRouterModule
        routerBasename = biniRouter.deriveBase
          ? biniRouter.deriveBase(config.base || '/', 'build').routerBasename
          : '/'
      } catch {
        routerBasename = '/'
      }

      const builderOpts = (config as unknown as { builder?: { buildApp?: (b: any) => Promise<void> } }).builder
      const original = builderOpts?.buildApp
      if (!builderOpts || !original || (original as any).__bini_ssg) return

      const hasInput = (env: any): boolean => {
        const b = env?.config?.build as { rolldownOptions?: { input?: unknown }; rollupOptions?: { input?: unknown } } | undefined
        return Boolean((b?.rolldownOptions ?? b?.rollupOptions)?.input)
      }

      const wrapped = async (builder: any): Promise<void> => {
        if ((original as any).__bini) {
          const envs = builder.environments as Record<string, any>
          if (envs.client) await builder.build(envs.client)
          const ordered = ['api', SSR_ENVIRONMENT]
          for (const name of ordered) {
            if (envs[name] && hasInput(envs[name])) await builder.build(envs[name])
          }
          for (const [name, env] of Object.entries(envs)) {
            if (name === 'client' || ordered.includes(name)) continue
            if (hasInput(env)) await builder.build(env)
          }
        } else {
          await original(builder)
        }
        await prerender({ base: routerBasename })
      }
      ;(wrapped as any).__bini_ssg = true
      ;(wrapped as any).__bini = (original as any).__bini
      builderOpts.buildApp = wrapped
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
      this.emitFile({ type: 'asset', fileName: `${BINI_DIR}/${CSS_MAP_FILE}`, source: JSON.stringify(map) })
    },
  }

  return [main]
}

export default biniSSG