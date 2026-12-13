// Node load test for the image-gen desktop half.
//
// Usage, from the repository root (after the one-time `npm ci --prefix tests`):
//   /root/.hermes/node/bin/node tests/desktop_smoke/smoke.mjs [path/to/plugin.js]
// The plugin path comes from the first argument, else IMAGE_GEN_PLUGIN, else desktop/plugin.js.
//
// It loads the plugin the way the app's runtime loader does (import allowlist, specifier rewrite
// to shim modules built from the SDK's real export names), registers it against a mocked
// ctx/host whose member names also come from the real SDK, and checks the title-bar tool and the
// palette command, what they open, the route-page fallback, and that the view renders in jsdom
// against the fake backend. Exit code 0 when every check passes, 1 otherwise.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { readSdkSurface, rewriteSpecifiers, staticPluginChecks } from './sdk-surface.mjs'

// A path given on the command line or in IMAGE_GEN_PLUGIN is taken from the working directory;
// the default is desktop/plugin.js in this repository, wherever the command runs from.
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const pluginPath = path.resolve(process.argv[2] || process.env.IMAGE_GEN_PLUGIN || path.join(REPO, 'desktop/plugin.js'))
const EXPECTED_ID = process.env.IMAGE_GEN_PLUGIN_ID || 'image-gen'
const EXPECTED_ROUTE = '/image-gen' // the fallback page's path

const results = []
const warnings = []
const uncaught = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  return Boolean(ok)
}
function finish() {
  for (const w of [...new Set(warnings)]) console.log(`NOTE  ${w}`)
  const failed = results.filter(r => !r.ok)
  console.log(failed.length ? `\nDESKTOP SMOKE FAILED: ${failed.length} of ${results.length} checks` : `\nDESKTOP SMOKE OK: ${results.length} checks`)
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  } catch {}
  process.exit(failed.length ? 1 : 0)
}
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-gen-smoke-'))
process.on('uncaughtException', e => uncaught.push(`uncaught: ${e?.stack || e}`))
process.on('unhandledRejection', e => uncaught.push(`unhandled rejection: ${e?.stack || e}`))

// ---------------------------------------------------------------------------------------------
// 1. static checks

console.log(`plugin: ${pluginPath}`)
if (!check('plugin file exists', fs.existsSync(pluginPath), fs.existsSync(pluginPath) ? '' : 'pass a path or set IMAGE_GEN_PLUGIN')) finish()
const source = fs.readFileSync(pluginPath, 'utf8')

let surface
try {
  surface = readSdkSurface()
  check(
    'real SDK surface read',
    true,
    `${surface.exportNames.length} exports, ${surface.hostKeys.length} host members, ${surface.ctxKeys.length} ctx members from ${surface.srcDir}${surface.exactLexer ? '' : ' (loader lexer not found, plain regex used)'}`
  )
} catch (e) {
  check('real SDK surface read', false, e.message)
  finish()
}

const { problems, scan } = staticPluginChecks(source, surface)
check('imports only what the app loader allows', !problems.some(p => p.startsWith('unsupported')), problems.find(p => p.startsWith('unsupported')) || scan.specifiers.map(s => s.spec).join(', '))
check('every SDK import is a real SDK export', !problems.some(p => p.startsWith('imports from')), problems.find(p => p.startsWith('imports from')) || `${scan.sdkNames.length} names`)
if (problems.length) finish()

// ---------------------------------------------------------------------------------------------
// 2. DOM, React and the SDK namespace, wired like the app's runtime loader

const dom = new JSDOM('<!doctype html><html lang="en" class="dark"><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const w = dom.window
const define = (k, v) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
define('window', w)
for (const k of [
  'document', 'navigator', 'localStorage', 'sessionStorage', 'HTMLElement', 'HTMLInputElement', 'HTMLImageElement', 'SVGElement', 'Element', 'Node',
  'Text', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'InputEvent', 'UIEvent', 'FileReader', 'Blob', 'File', 'FileList',
  'MutationObserver', 'DOMParser', 'getComputedStyle', 'Image', 'requestAnimationFrame', 'cancelAnimationFrame', 'location', 'history', 'DocumentFragment'
]) {
  if (w[k] !== undefined) define(k, typeof w[k] === 'function' && /^[a-z]/.test(k) ? w[k].bind(w) : w[k])
}
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return []
  }
}
for (const k of ['ResizeObserver', 'IntersectionObserver']) {
  w[k] = w[k] || NoopObserver
  define(k, w[k])
}
w.matchMedia = w.matchMedia || (q => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null }))
define('matchMedia', w.matchMedia)
if (!w.PointerEvent) {
  w.PointerEvent = class PointerEvent extends w.MouseEvent {
    constructor(type, init = {}) {
      super(type, init)
      this.pointerId = init.pointerId ?? 1
    }
  }
}
define('PointerEvent', w.PointerEvent)
w.Element.prototype.scrollIntoView = w.Element.prototype.scrollIntoView || function () {}
w.Element.prototype.setPointerCapture = w.Element.prototype.setPointerCapture || function () {}
w.Element.prototype.releasePointerCapture = w.Element.prototype.releasePointerCapture || function () {}
w.HTMLElement.prototype.scrollTo = w.HTMLElement.prototype.scrollTo || function () {}
define('IS_REACT_ACT_ENVIRONMENT', false)

const React = await import('react')
const jsxRuntime = await import('react/jsx-runtime')
const jsxDevRuntime = await import('react/jsx-dev-runtime')
const { createRoot } = await import('react-dom/client')
const { atom } = await import('nanostores')
const standins = await import('../layout/sdk-standins.mjs')
const { createFakeBackend, CONTRACT_ROUTES } = await import('../layout/fake-backend.mjs')

const consoleErrors = []
const origError = console.error
console.error = (...args) => {
  consoleErrors.push(args.map(a => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
}

// host: one object whose behaviour switches per pass, because a plugin binds `host` once at import.
const calls = []
let hostImpl = {}
let hostAbsent = new Set() // real host members this pass pretends an older app lacks
const unmodelled = new Set()
const notReal = new Set()
const host = new Proxy(
  {},
  {
    get(_, key) {
      if (typeof key !== 'string') return undefined
      if (key in hostImpl) return hostImpl[key]
      if (hostAbsent.has(key)) return undefined
      if (surface.hostKeys.includes(key)) {
        unmodelled.add(`host.${key}`)
        return (...args) => calls.push([`host.${key}`, ...args])
      }
      notReal.add(`host.${key}`)
      return undefined
    },
    has: (_, key) => key in hostImpl || (surface.hostKeys.includes(key) && !hostAbsent.has(key))
  }
)
const downloads = []
const ns = standins.buildNamespace({
  exportNames: surface.exportNames,
  constants: surface.constants,
  extra: {
    host,
    captureGatewayFileDownload: () => async (storedPath, suggestedName) => {
      downloads.push([storedPath, suggestedName])
    }
  },
  onStub: name => unmodelled.add(name)
})

const namespaces = { __HERMES_PLUGIN_SDK__: ns, __HERMES_REACT__: React, __HERMES_REACT_JSX__: jsxRuntime, __HERMES_REACT_JSX_DEV__: jsxDevRuntime }
Object.assign(globalThis, namespaces)
// Same shim text as sdk/runtime.ts shimUrl(): the export list is the namespace's own keys.
const shim = key => {
  const names = Object.keys(namespaces[key]).filter(n => n !== 'default' && /^[A-Za-z_$][\w$]*$/.test(n))
  const src = `const m = globalThis.${key};\nexport default m.default ?? m;\n${names.length ? `export const { ${names.join(', ')} } = m;\n` : ''}`
  return `data:text/javascript;base64,${Buffer.from(src).toString('base64')}`
}
const importMap = {
  '@hermes/plugin-sdk': shim('__HERMES_PLUGIN_SDK__'),
  'react/jsx-dev-runtime': shim('__HERMES_REACT_JSX_DEV__'),
  'react/jsx-runtime': shim('__HERMES_REACT_JSX__'),
  react: shim('__HERMES_REACT__')
}
for (const k of surface.allowedSpecifiers) if (!importMap[k]) warnings.push(`the app maps "${k}" but this test has no shim for it`)

// ---------------------------------------------------------------------------------------------
// 3. load

const loadedFile = path.join(tmpDir, `${path.basename(pluginPath, '.js')}.mjs`)
fs.writeFileSync(loadedFile, rewriteSpecifiers(source, importMap))
let plugin
try {
  const mod = await import(pathToFileURL(loadedFile).href)
  plugin = mod.default
  check('module loads and links against the SDK shim', true)
} catch (e) {
  check('module loads and links against the SDK shim', false, String(e?.message || e).replace(loadedFile, pluginPath))
  finish()
}
check('default export is a HermesPlugin', plugin && typeof plugin.id === 'string' && typeof plugin.register === 'function')
check(`plugin id is "${EXPECTED_ID}"`, plugin?.id === EXPECTED_ID, `got ${JSON.stringify(plugin?.id)}`)
if (!plugin || typeof plugin.register !== 'function') finish()

// ---------------------------------------------------------------------------------------------
// ctx and host per pass

function makeCtx(backend) {
  const store = {}
  // settingsPages: the live Settings → Plugins entries, as the registry holds them. onDisposeFns:
  // the plugin's own ctx.onDispose callbacks, kept apart so a check can run them alone.
  const ctx = { contributions: [], disposers: [], onDisposeFns: [], settingsPages: [], restLog: [], store }
  const track = fn => {
    ctx.disposers.push(fn)
    return fn
  }
  const impl = {
    source: `plugin:${plugin.id}`,
    register: c => {
      ctx.contributions.push(c)
      return track(() => {})
    },
    registerMany: cs => {
      cs.forEach(c => ctx.contributions.push(c))
      return track(() => {})
    },
    // Like contrib/plugin.ts: the page becomes a registry entry, and the returned disposer (also
    // tracked for unload) removes it. Removing twice is harmless.
    registerSettingsPage: page => {
      const entry = { id: page.id, area: 'settings.plugins', page }
      ctx.contributions.push(entry)
      ctx.settingsPages.push(entry)
      return track(() => {
        const i = ctx.settingsPages.indexOf(entry)
        if (i >= 0) ctx.settingsPages.splice(i, 1)
      })
    },
    onDispose: fn => {
      ctx.onDisposeFns.push(fn)
      track(fn)
    },
    onEvent: () => track(() => {}),
    onRequest: () => track(() => {}),
    setTimeout: (fn, ms) => {
      const id = setTimeout(fn, ms)
      return track(() => clearTimeout(id))
    },
    setInterval: (fn, ms) => {
      const id = setInterval(fn, ms)
      return track(() => clearInterval(id))
    },
    addEventListener: (target, type, listener, options) => {
      target.addEventListener(type, listener, options)
      return track(() => target.removeEventListener(type, listener, options))
    },
    rest: (p, opts) => {
      ctx.restLog.push(`${String(opts?.method || 'GET').toUpperCase()} ${p}`)
      return backend.rest(p, opts)
    },
    socket: () => track(() => {}),
    os: {
      notify: () => {},
      openExternal: async () => false,
      revealPath: async () => false,
      pickSavePath: async () => null,
      pickOpenPath: async () => null,
      writeClipboard: async () => true
    },
    pet: { say: () => () => {}, clear: () => {}, visible: atom(false) },
    runAction: id => ({ ok: false, error: `not in this test: ${id}` }),
    listActions: () => [],
    preview: { executeJavaScript: async () => undefined },
    storage: {
      get: (k, fallback) => (k in store ? JSON.parse(store[k]) : fallback),
      set: (k, v) => {
        store[k] = JSON.stringify(v)
      },
      remove: k => {
        delete store[k]
      }
    },
    files: new Proxy({}, { get: (_, k) => async () => ({ ok: false, error: `ctx.files.${String(k)} not in this test` }) }),
    i18n: standins.createPluginI18n(plugin.id)
  }
  const real = new Set(surface.ctxKeys)
  for (const k of Object.keys(impl)) if (!real.has(k)) delete impl[k]
  for (const k of real) {
    if (!(k in impl)) {
      warnings.push(`ctx.${k} exists in the real SDK but this test does not model it`)
      impl[k] = () => track(() => {})
    }
  }
  ctx.api = impl
  return ctx
}

function makeHost({ withWorkspace }) {
  const opened = []
  const navigated = []
  const impl = {
    state: Object.fromEntries(
      ['activeSessionId', 'awaitingResponse', 'busy', 'busyBySession', 'connectionId', 'cwd', 'focusedSessionId', 'focusedSessionProfile', 'focusedStoredSessionId', 'focusedUsage', 'gateway', 'model', 'profile', 'gatewayProfile', 'viewport'].map(k => [
        k,
        atom(k === 'gateway' ? 'open' : k === 'viewport' ? { width: 1440, height: 900, narrow: false } : k === 'busyBySession' ? {} : k.startsWith('busy') || k === 'awaitingResponse' ? false : null)
      ])
    ),
    notify: n => calls.push(['host.notify', n]),
    notifyError: (e, m) => calls.push(['host.notifyError', String(e?.message || e), m]),
    navigate: p => navigated.push(p),
    paneVisibility: () => atom(true),
    revealPane: () => {},
    undismissPane: () => {},
    onEvent: () => () => {},
    request: async m => {
      throw new Error(`host.request(${m}) is not available in this test`)
    },
    getGateway: () => null
  }
  if (withWorkspace) {
    impl.openWorkspace = (id, opts) => {
      opened.push({ id, opts })
      return () => opened.push({ id, closed: true })
    }
  }
  for (const k of Object.keys(impl)) if (!surface.hostKeys.includes(k)) throw new Error(`test bug: host.${k} is not in the real SDK`)
  return { impl, opened, navigated }
}

const settle = (ms = 30) => new Promise(r => setTimeout(r, ms))
const isNode = v => v == null || typeof v === 'string' || typeof v === 'number' || React.isValidElement(v) || Array.isArray(v)

async function renderInDom(name, renderFn, backend) {
  const before = uncaught.length
  const errors = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container, {
    onUncaughtError: e => errors.push(String(e?.stack || e)),
    onCaughtError: e => errors.push(String(e?.stack || e)),
    onRecoverableError: e => warnings.push(`${name}: recoverable React error: ${e?.message || e}`)
  })
  try {
    root.render(renderFn())
  } catch (e) {
    errors.push(String(e?.stack || e))
  }
  await settle(400) // effects, first rest calls and their state updates
  const html = container.innerHTML
  const off = backend.offContract.splice(0)
  try {
    root.unmount()
  } catch (e) {
    errors.push(`unmount: ${e?.message || e}`)
  }
  container.remove()
  errors.push(...uncaught.slice(before))
  check(`${name} renders without errors`, errors.length === 0, errors.length ? errors[0].split('\n').slice(0, 3).join(' | ') : `${html.length} chars of DOM`)
  check(`${name} calls only contract routes`, off.length === 0, off.length ? `not in the Shared contract: ${[...new Set(off)].join(', ')}` : '')
  return html
}

// ---------------------------------------------------------------------------------------------
// 4. pass A: the app has host.openWorkspace

{
  const backend = createFakeBackend({ mode: 'auto', autoMs: 50 })
  const h = makeHost({ withWorkspace: true })
  hostImpl = h.impl
  hostAbsent = new Set()
  const ctx = makeCtx(backend)
  const before = uncaught.length
  let threw = null
  try {
    plugin.register(ctx.api)
  } catch (e) {
    threw = e
  }
  await settle(20)
  check('register(ctx) runs without errors', !threw && uncaught.length === before, threw ? String(threw.stack || threw).split('\n').slice(0, 2).join(' | ') : uncaught.slice(before)[0] || `${ctx.contributions.length} contributions`)

  // The app draws TitlebarTool data from titleBar.tools.<side> (app/contrib/panes.tsx). TITLEBAR_AREAS
  // are accepted too, with a note, since the SDK doc names them for title-bar tools.
  const toolAreas = surface.titlebarToolAreas
  const slotAreas = Object.values(surface.constants.TITLEBAR_AREAS)
  const tools = [...ctx.contributions.filter(c => toolAreas.includes(c.area)), ...ctx.contributions.filter(c => slotAreas.includes(c.area))]
  const tool = tools[0]
  if (tool && slotAreas.includes(tool.area)) {
    warnings.push(`the title-bar tool is in ${tool.area}, a render slot; the app draws TitlebarTool data only from ${toolAreas.join(' / ')} (app/contrib/panes.tsx)`)
  }
  const t = tool?.data || {}
  check(
    'title-bar tool registers as a TitlebarTool',
    tool && typeof t.id === 'string' && typeof t.label === 'string' && t.label.trim() && t.icon != null && isNode(t.icon) && typeof t.onSelect === 'function',
    tool ? `area ${tool.area}, id ${JSON.stringify(t.id)}, label ${JSON.stringify(t.label)}, icon ${t.icon ? 'set' : 'missing'}, onSelect ${typeof t.onSelect}` : `no contribution in ${[...toolAreas, ...slotAreas].join(' / ')}`
  )
  const cmds = ctx.contributions.filter(c => c.area === surface.constants.PALETTE_AREA)
  const cmd = cmds[0]
  const p = cmd?.data || {}
  check(
    'palette command registers as a PaletteContribution',
    cmd && typeof p.id === 'string' && typeof p.label === 'string' && p.label.trim() && typeof p.run === 'function',
    cmd ? `id ${JSON.stringify(p.id)}, label ${JSON.stringify(p.label)}, run ${typeof p.run}` : `no contribution in ${surface.constants.PALETTE_AREA}`
  )
  const panes = ctx.contributions.filter(c => c.area === surface.constants.PANES_AREA)
  check('registers no side pane', panes.length === 0, panes.map(c => `${c.id} (${c.data?.placement})`).join(', '))

  // Settings → Plugins: one page titled like the plugin, with the title-bar tool's codicon.
  const pages = [...ctx.settingsPages]
  const sp = pages[0]?.page
  const toolIcon = tool?.data?.icon?.props?.name
  check(
    'settings page registers with its title',
    pages.length === 1 && sp && sp.title === 'Image Gen' && typeof sp.render === 'function' && typeof sp.id === 'string',
    sp ? `id ${JSON.stringify(sp.id)}, title ${JSON.stringify(sp.title)}, icon ${JSON.stringify(sp.icon)}, render ${typeof sp.render}` : `${pages.length} settings pages`
  )
  check('settings page uses the title-bar tool icon', sp && toolIcon && sp.icon === toolIcon, `page ${JSON.stringify(sp?.icon)}, tool ${JSON.stringify(toolIcon)}`)
  if (sp && typeof sp.render === 'function') {
    const errors = []
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container, { onUncaughtError: e => errors.push(String(e?.message || e)), onCaughtError: e => errors.push(String(e?.message || e)) })
    try {
      root.render(React.createElement(sp.render))
    } catch (e) {
      errors.push(String(e?.message || e))
    }
    await settle(50)
    const sw = container.querySelector('[role=switch]')
    const before = sw?.getAttribute('aria-checked')
    sw?.click()
    await settle(50)
    const after = container.querySelector('[role=switch]')?.getAttribute('aria-checked')
    const saved = Object.entries(ctx.store).map(([k, v]) => `${k}=${v}`).join(', ')
    check(
      'settings page: one Hide section bars switch, off by default, saved when turned on',
      errors.length === 0 && sw && sw.getAttribute('aria-label') === 'Hide section bars' && before === 'false' && after === 'true' && /true/.test(saved),
      errors[0] || `label ${JSON.stringify(sw?.getAttribute('aria-label'))}, checked ${before} -> ${after}, storage ${saved || 'empty'}`
    )
    sw && container.querySelector('[role=switch]')?.click()
    await settle(30)
    root.unmount()
    container.remove()
  }

  const run = (label, fn) => {
    try {
      fn()
      return null
    } catch (e) {
      return `${label} threw: ${e?.message || e}`
    }
  }
  if (tool && cmd && typeof t.onSelect === 'function' && typeof p.run === 'function') {
    const errs = [run('onSelect', () => t.onSelect()), run('run', () => p.run()), run('onSelect again', () => t.onSelect()), run('run again', () => p.run())].filter(Boolean)
    await settle(20)
    const opens = h.opened.filter(o => !o.closed)
    const ids = [...new Set(opens.map(o => o.id))]
    check('title-bar tool and palette command open without errors', errs.length === 0, errs.join('; '))
    check(
      'both open host.openWorkspace with one id, so a second use fronts the tab',
      opens.length === 4 && ids.length === 1 && opens.every(o => typeof o.opts?.render === 'function'),
      `${opens.length} openWorkspace calls, ids ${JSON.stringify(ids)}, navigate calls ${h.navigated.length}`
    )
    const o = opens[0]?.opts || {}
    check(
      'the tab docks in the main workspace zone',
      opens.length > 0 && o.surface !== 'tool-panel' && (!o.dock || o.dock.pos === 'center'),
      `title ${JSON.stringify(o.title)}, surface ${o.surface ?? 'default'}, dock ${o.dock ? JSON.stringify(o.dock) : 'default'}`
    )
    if (opens[0]) {
      await renderInDom('workspace view', o.render, backend)
      const routes = [...new Set(ctx.restLog.map(r => r.replace(/\/runs\/[^/]+/, '/runs/{id}').replace(/\/files\/[^/]+$/, '/files/{name}')))]
      console.log(`      rest calls on open: ${routes.join(', ') || 'none'}`)
    }
  }
  let disposeErr = null
  // The plugin's own dispose callbacks first: they must take the settings page down themselves.
  for (const fn of ctx.onDisposeFns) {
    try {
      fn()
    } catch (e) {
      disposeErr = e
    }
  }
  check('dispose removes the settings page', pages.length === 1 && ctx.settingsPages.length === 0, `${pages.length} registered, ${ctx.settingsPages.length} left after the plugin's onDispose callbacks`)
  for (const fn of ctx.disposers.filter(d => !ctx.onDisposeFns.includes(d))) {
    try {
      fn()
    } catch (e) {
      disposeErr = e
    }
  }
  check('disposers run without errors', !disposeErr, disposeErr ? String(disposeErr.message || disposeErr) : `${ctx.disposers.length} disposers`)
}

// ---------------------------------------------------------------------------------------------
// 5. pass B: an older app without host.openWorkspace -> a page in the routes area

{
  const backend = createFakeBackend({ mode: 'auto', autoMs: 50 })
  const h = makeHost({ withWorkspace: false })
  hostImpl = h.impl
  hostAbsent = new Set(['openWorkspace'])
  const ctx = makeCtx(backend)
  let threw = null
  try {
    plugin.register(ctx.api)
  } catch (e) {
    threw = e
  }
  check('fallback: register(ctx) without host.openWorkspace runs without errors', !threw, threw ? String(threw.message || threw) : '')
  const titlebarAreas = [...surface.titlebarToolAreas, ...Object.values(surface.constants.TITLEBAR_AREAS)]
  const tool = ctx.contributions.find(c => titlebarAreas.includes(c.area))
  const cmd = ctx.contributions.find(c => c.area === surface.constants.PALETTE_AREA)
  const errs = []
  for (const [label, fn] of [
    ['onSelect', () => tool?.data?.onSelect?.()],
    ['run', () => cmd?.data?.run?.()]
  ]) {
    try {
      fn()
    } catch (e) {
      errs.push(`${label} threw: ${e?.message || e}`)
    }
  }
  await settle(20)
  const pathsUsed = [...new Set(h.navigated)]
  const route = ctx.contributions.find(c => c.area === surface.constants.ROUTES_AREA && pathsUsed.includes(c.data?.path))
  check(
    'fallback: both open a page registered in the routes area',
    tool && cmd && errs.length === 0 && h.navigated.length === 2 && pathsUsed.length === 1 && route && typeof route.render === 'function',
    `${errs.join('; ')} navigate ${JSON.stringify(h.navigated)}, routes ${JSON.stringify(ctx.contributions.filter(c => c.area === surface.constants.ROUTES_AREA).map(c => c.data?.path))}`.trim()
  )
  check('fallback: registers no side pane', !ctx.contributions.some(c => c.area === surface.constants.PANES_AREA))
  check('fallback: the page is at /image-gen', route?.data?.path === EXPECTED_ROUTE, route ? `path ${JSON.stringify(route.data?.path)}` : 'no page')
  if (route) await renderInDom('fallback page', route.render, backend)
  for (const fn of ctx.disposers) {
    try {
      fn()
    } catch {}
  }
}

// ---------------------------------------------------------------------------------------------
// 6. pass C: the view against the fake backend, mounted and driven in jsdom: the history's pages
//    and Show more button, the newest saved run shown on opening, a failed run, a run the dashboard
//    lost to a restart and a run the backend does not know.

const waitUntil = async (what, fn, ms = 4000) => {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    try {
      last = fn()
      if (last) return last
    } catch {}
    await settle(25)
  }
  return null
}

// Register the plugin with a fresh ctx and storage, open the tab and keep the view mounted.
const passCBackends = []
async function mountView(backend, storage = {}) {
  passCBackends.push(backend)
  const h = makeHost({ withWorkspace: true })
  hostImpl = h.impl
  hostAbsent = new Set()
  const ctx = makeCtx(backend)
  for (const [k, v] of Object.entries(storage)) ctx.store[k] = JSON.stringify(v)
  plugin.register(ctx.api)
  ctx.contributions.find(c => surface.titlebarToolAreas.includes(c.area))?.data?.onSelect?.()
  const opened = h.opened.find(o => !o.closed)
  const errors = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container, { onUncaughtError: e => errors.push(String(e?.stack || e)), onCaughtError: e => errors.push(String(e?.stack || e)) })
  root.render(opened.opts.render())
  const q = sel => container.querySelector(sel)
  const view = {
    ctx,
    errors,
    q,
    historyIds: () => [...container.querySelectorAll('[data-ig="history-item"]')].map(b => b.getAttribute('data-run-id')),
    more: () => q('[data-ig="history-more"]'),
    apiText: () => q('[data-ig="api-log"]')?.textContent ?? '',
    output: () => {
      const sec = q('[data-section="output"]')
      return { text: sec?.querySelector('.ig-body')?.textContent ?? '', imgs: sec?.querySelectorAll('img').length ?? 0, download: Boolean(sec?.querySelector('[data-ig="output-download"]')) }
    },
    historyCalls: () => ctx.restLog.filter(r => r.startsWith('GET /history')).map(r => r.slice(4)),
    async type(text) {
      const ta = q('[data-ig="prompt"]')
      Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(ta, text)
      ta.dispatchEvent(new w.Event('input', { bubbles: true }))
      await settle(30)
    },
    unmount() {
      root.unmount()
      container.remove()
      for (const fn of ctx.disposers) {
        try {
          fn()
        } catch {}
      }
    }
  }
  return view
}

const failedLine = text => text.split('\n').filter(l => /\bfailed: /.test(l)).pop() || ''

// C1. history pages, Show more, back to the newest page after a run
{
  const backend = createFakeBackend({ mode: 'auto', autoMs: 80 })
  const total = backend.state.records.length
  const v = await mountView(backend)
  await waitUntil('the history list', () => v.historyIds().length > 0)
  const first = v.historyIds()
  check(
    'history: the first page asks for /history?limit=20 and lists the newest 20 runs',
    v.historyCalls().length > 0 && v.historyCalls().every(c => c === '/history?limit=20') && first.join() === backend.state.records.slice(0, 20).map(r => r.id).join(),
    `requests ${JSON.stringify(v.historyCalls())}, ${first.length} of ${total} runs listed`
  )
  check('history: a Show more button sits under the list while older runs exist', v.more()?.textContent.trim() === 'Show more', v.more() ? JSON.stringify(v.more().textContent) : 'no button')
  v.more()?.click()
  await waitUntil('every run listed', () => v.historyIds().length === total && !v.more())
  const all = v.historyIds()
  check(
    'history: Show more asks for the next 20 before the oldest listed run and appends them',
    v.historyCalls().at(-1) === `/history?limit=20&before=${encodeURIComponent(first[19] ?? '')}` && all.join() === backend.state.records.map(r => r.id).join(),
    `last request ${JSON.stringify(v.historyCalls().at(-1))}, ${all.length} of ${total} runs listed`
  )
  check('history: the Show more button goes away when no older run is left', all.length === total && !v.more(), v.more() ? 'still shown' : `${all.length} listed`)
  const callsBefore = v.historyCalls().length
  await v.type('A blue kite over a beach')
  v.q('[data-ig="generate"]')?.click()
  await waitUntil('the run to end and the history to reload', () => /done: /.test(v.apiText()) && v.historyCalls().length > callsBefore && v.historyIds().length === 20 && v.more())
  const after = v.historyIds()
  check(
    'history: after a run ends the list goes back to the newest page',
    v.historyCalls().slice(callsBefore).every(c => c === '/history?limit=20') && after.length === 20 && after[0] === backend.state.records[0].id && Boolean(v.more()),
    `requests after the run ${JSON.stringify(v.historyCalls().slice(callsBefore))}, ${after.length} listed, newest ${after[0] === backend.state.records[0].id ? 'is the new run' : after[0]}`
  )
  check('history: the view renders without errors', v.errors.length === 0, v.errors[0]?.split('\n')[0] ?? '')
  v.unmount()
}

// C2. the newest saved run failed: the output section shows its failure on opening; a failed run
//     names its status once in the API output and shows its failure in the output section
{
  const backend = createFakeBackend({ mode: 'auto', autoMs: 80 })
  const v = await mountView(backend)
  const shown = await waitUntil('the newest run in the output section', () => /HTTP 400/.test(v.output().text) && /rejected/.test(v.output().text))
  const o = v.output()
  check('output: on opening it shows the newest saved run, a failure, with no image and no download button', shown && o.imgs === 0 && !o.download, `text ${JSON.stringify(o.text)}, ${o.imgs} images, download ${o.download ? 'shown' : 'absent'}`)
  await v.type('A green apple on a plate')
  v.q('[data-ig="generate"]')?.click()
  await waitUntil('the good run in the output section', () => /done: /.test(v.apiText()) && v.output().imgs > 0)
  await settle(50)
  const og = v.output()
  check('output: the next good run shows its image and download button again', og.imgs > 0 && og.download && !/HTTP 400/.test(og.text), `text ${JSON.stringify(og.text)}, ${og.imgs} images, download ${og.download ? 'shown' : 'absent'}`)
  await v.type('Please fail this one')
  v.q('[data-ig="generate"]')?.click()
  await waitUntil('the failed line', () => failedLine(v.apiText()))
  await settle(50)
  const line = failedLine(v.apiText())
  check('API output: a failed run names its HTTP status once', /failed: HTTP 400, Your request was rejected/.test(line) && (line.match(/HTTP 400/g) || []).length === 1, JSON.stringify(line))
  const o2 = v.output()
  check('output: after a failed run it shows the status and error text, with no image and no download button', /HTTP 400/.test(o2.text) && /rejected/.test(o2.text) && o2.imgs === 0 && !o2.download, `text ${JSON.stringify(o2.text)}, ${o2.imgs} images, download ${o2.download ? 'shown' : 'absent'}`)
  v.unmount()
}

// C3. a run that was going when the dashboard restarted: GET /runs/{id} answers its saved failed record
{
  const backend = createFakeBackend({ mode: 'manual', interrupted: true })
  const id = backend.state.interruptedId
  const v = await mountView(backend, { pendingRun: { id, startedAt: Date.now() - 120000, endpoint: 'images/generations', requestBody: { prompt: 'A paper boat', size: '1024x1024', quality: 'high', background: 'opaque' }, inputCount: 0 } })
  await waitUntil('the failed line', () => failedLine(v.apiText()), 5000)
  await settle(50)
  const line = failedLine(v.apiText())
  const o = v.output()
  check('restarted dashboard: the resumed run shows as failed with the saved error', /failed: no reply, The dashboard stopped before the run ended\./.test(line), JSON.stringify(line))
  check('restarted dashboard: the output section shows the saved error', /The dashboard stopped before the run ended/.test(o.text) && o.imgs === 0 && !o.download, `text ${JSON.stringify(o.text)}`)
  check('restarted dashboard: the pending run is cleared from storage', !('pendingRun' in v.ctx.store), Object.keys(v.ctx.store).join(', '))
  v.unmount()
}

// C4. a run id the backend does not know: 404
{
  const backend = createFakeBackend({ mode: 'manual' })
  const id = '20261212-000000-deadbeef'
  const v = await mountView(backend, { pendingRun: { id, startedAt: Date.now() - 5000, endpoint: 'images/generations', requestBody: {}, inputCount: 0 } })
  await waitUntil('the failed line', () => failedLine(v.apiText()), 5000)
  await settle(50)
  const line = failedLine(v.apiText())
  const o = v.output()
  check('unknown run: 404 ends it as failed', line.includes(`failed: HTTP 404, the backend does not know run ${id}`), JSON.stringify(line))
  check('unknown run: the output section shows HTTP 404', /HTTP 404/.test(o.text) && o.imgs === 0 && !o.download, `text ${JSON.stringify(o.text)}`)
  v.unmount()
}
{
  const off = passCBackends.flatMap(b => b.offContract)
  check('pass C calls only contract routes and parameters', off.length === 0, [...new Set(off)].join(', '))
}

// ---------------------------------------------------------------------------------------------

check('no uncaught errors or unhandled rejections', uncaught.length === 0, uncaught[0]?.split('\n').slice(0, 2).join(' | ') || '')
if (unmodelled.size) warnings.push(`SDK parts the plugin used that this test only stubs: ${[...unmodelled].join(', ')}`)
if (notReal.size) warnings.push(`host members the plugin read that the real SDK does not have (fine for feature detection, an error if called): ${[...notReal].join(', ')}`)
for (const e of [...new Set(consoleErrors)].slice(0, 8)) warnings.push(`console.error: ${e.split('\n')[0].slice(0, 240)}`)
console.error = origError
void CONTRACT_ROUTES
finish()
