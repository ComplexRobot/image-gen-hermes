// Node load test for the image-gen desktop half.
//
// Usage, from the repository root (after the one-time `npm ci --prefix tests`):
//   /root/.hermes/node/bin/node tests/desktop_smoke/smoke.mjs [path/to/plugin.js]
// The plugin path comes from the first argument, else IMAGE_GEN_PLUGIN, else desktop/plugin.js.
//
// It loads the plugin the way the app's runtime loader does (import allowlist, specifier rewrite
// to shim modules built from the SDK's real export names), registers it against a mocked
// ctx/host whose member names also come from the real SDK, and checks the sidebar entry, the page
// route and the palette command, that dispose removes them, and that the page renders in jsdom
// against the fake backend. Exit code 0 when every check passes, 1 otherwise.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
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
let watchdog = null
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  watchdog?.postMessage({ ok: Boolean(ok), name })
  return Boolean(ok)
}
let finished = false
function summary() {
  for (const w of [...new Set(warnings)]) console.log(`NOTE  ${w}`)
  const failed = results.filter(r => !r.ok)
  console.log(failed.length ? `\nDESKTOP SMOKE FAILED: ${failed.length} of ${results.length} checks` : `\nDESKTOP SMOKE OK: ${results.length} checks`)
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  } catch {}
  return failed.length ? 1 : 0
}
function finish() {
  if (finished) return
  finished = true
  process.exit(summary())
}
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-gen-smoke-'))

// Every crash fails the run, and the run always ends with its summary line.
// - A throw or rejection in a handler, a timer or a promise nobody awaits is a failed check, and
//   the run goes on. Node passes a rejection of the module's own top-level code to
//   uncaughtException with the origin 'unhandledRejection' (a promise nobody awaits comes through
//   the unhandledRejection event instead): the test's own steps have stopped, so the run ends.
// - When the event loop runs dry before the last step, or something calls process.exit early,
//   the run is failed with its summary.
// - A watchdog thread ends a run that has not finished within IMAGE_GEN_SMOKE_WATCHDOG_S seconds
//   (default 180), also when the main thread is stuck in a loop: it prints a failed check and the
//   summary from the checks so far and kills the process, so the exit code is 137.
const firstLines = (e, n = 3) => String(e?.stack || e).split('\n').slice(0, n).join(' | ')
process.on('uncaughtException', (e, origin) => {
  if (origin === 'unhandledRejection') {
    uncaught.push(`top-level error: ${e?.stack || e}`)
    check('the test runs its steps to the end without a top-level error', false, firstLines(e))
    finish()
    return
  }
  uncaught.push(`uncaught: ${e?.stack || e}`)
  check('no uncaught exception', false, firstLines(e))
})
process.on('unhandledRejection', e => {
  uncaught.push(`unhandled rejection: ${e?.stack || e}`)
  check('no unhandled rejection', false, firstLines(e))
})
process.on('beforeExit', () => {
  if (finished) return
  check('the test runs its steps to the end', false, 'nothing was left to run before the last step: a step waited on a promise that never settles')
  finish()
})
process.on('exit', code => {
  if (finished) return
  finished = true
  check('the test runs its steps to the end', false, `process.exit(${code}) was called before the last step`)
  summary()
  process.exitCode = 1
})
{
  const s = Number(process.env.IMAGE_GEN_SMOKE_WATCHDOG_S || 180)
  watchdog = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads')
    const fs = require('node:fs')
    let passed = 0
    let failed = 0
    let last = 'none'
    parentPort.on('message', m => {
      m.ok ? passed++ : failed++
      last = m.name
    })
    setTimeout(() => {
      fs.writeSync(1, 'FAIL  the test ends within ' + workerData.s + ' s — stopped by the watchdog; the last check was: ' + last + '\\n')
      fs.writeSync(1, '\\nDESKTOP SMOKE FAILED: ' + (failed + 1) + ' of ' + (passed + failed + 1) + ' checks\\n')
      try {
        fs.rmSync(workerData.tmpDir, { recursive: true, force: true })
      } catch {}
      process.kill(process.pid, 'SIGKILL')
    }, workerData.s * 1000)`,
    { eval: true, workerData: { s: Number.isFinite(s) && s > 0 ? s : 180, tmpDir } }
  )
  watchdog.unref()
}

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
const downloadGate = { wait: null }
const ns = standins.buildNamespace({
  exportNames: surface.exportNames,
  constants: surface.constants,
  extra: {
    host,
    captureGatewayFileDownload: () => async (storedPath, suggestedName) => {
      downloads.push([storedPath, suggestedName])
      // A check that needs a save to stay open sets this to a promise it resolves later.
      if (downloadGate.wait) await downloadGate.wait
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
      return track(() => {
        const i = ctx.contributions.indexOf(c)
        if (i >= 0) ctx.contributions.splice(i, 1)
      })
    },
    registerMany: cs => {
      cs.forEach(c => ctx.contributions.push(c))
      return track(() => {
        for (const c of cs) {
          const i = ctx.contributions.indexOf(c)
          if (i >= 0) ctx.contributions.splice(i, 1)
        }
      })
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
// 4. pass A: registration, the palette command, the page and dispose. host.openWorkspace is
//    present, and the plugin must not use it.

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

  // Image Gen is a full page: a routes-area page at /image-gen and a sidebar.nav row with a codicon,
  // a label and the same path (app/routes.ts, SidebarNavContribution), opened also by the palette.
  // No title-bar tool: in the classic layout the app draws right-side tools under the pane header's
  // window-drag strip, which swallows their clicks.
  const toolAreas = surface.titlebarToolAreas
  const slotAreas = Object.values(surface.constants.TITLEBAR_AREAS)
  const tools = ctx.contributions.filter(c => toolAreas.includes(c.area) || slotAreas.includes(c.area))
  check('registers no title-bar tool', tools.length === 0, tools.map(c => `${c.id} in ${c.area}`).join(', '))
  const NAV_AREA = surface.constants.SIDEBAR_NAV_AREA
  const navs = ctx.contributions.filter(c => c.area === NAV_AREA)
  const nav = navs[0]
  const n = nav?.data || {}
  check(
    'sidebar entry registers in the sidebar nav area with a codicon, the plugin name and the page path',
    NAV_AREA === 'sidebar.nav' && navs.length === 1 && typeof n.codicon === 'string' && n.codicon && n.label === 'Image Gen' && n.path === EXPECTED_ROUTE,
    nav ? `area ${nav.area}, data ${JSON.stringify(n)}` : `no contribution in ${NAV_AREA}`
  )
  const pagesInRoutes = ctx.contributions.filter(c => c.area === surface.constants.ROUTES_AREA)
  const route = pagesInRoutes[0]
  check(
    'the page registers in the routes area at /image-gen with a render function',
    pagesInRoutes.length === 1 && route.data?.path === EXPECTED_ROUTE && typeof route.render === 'function',
    `routes ${JSON.stringify(pagesInRoutes.map(c => ({ id: c.id, path: c.data?.path, title: c.title, render: typeof c.render })))}`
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

  // Settings → Plugins: one page titled like the plugin, with the sidebar entry's codicon.
  const pages = [...ctx.settingsPages]
  const sp = pages[0]?.page
  const navIcon = n.codicon
  check(
    'settings page registers with its title',
    pages.length === 1 && sp && sp.title === 'Image Gen' && typeof sp.render === 'function' && typeof sp.id === 'string',
    sp ? `id ${JSON.stringify(sp.id)}, title ${JSON.stringify(sp.title)}, icon ${JSON.stringify(sp.icon)}, render ${typeof sp.render}` : `${pages.length} settings pages`
  )
  check('settings page uses the sidebar entry icon', sp && navIcon && sp.icon === navIcon, `page ${JSON.stringify(sp?.icon)}, sidebar entry ${JSON.stringify(navIcon)}`)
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
  if (cmd && typeof p.run === 'function') {
    const errs = [run('run', () => p.run()), run('run again', () => p.run())].filter(Boolean)
    await settle(20)
    check(
      'the palette command opens the page at /image-gen, and no workspace tab',
      errs.length === 0 && h.navigated.length === 2 && h.navigated.every(x => x === EXPECTED_ROUTE) && h.opened.length === 0,
      `${errs.join('; ')} navigate ${JSON.stringify(h.navigated)}, openWorkspace calls ${h.opened.length}`.trim()
    )
  }
  if (route && typeof route.render === 'function') {
    await renderInDom('page', route.render, backend)
    const routes = [...new Set(ctx.restLog.map(r => r.replace(/\/runs\/[^/]+/, '/runs/{id}').replace(/\/files\/[^/]+$/, '/files/{name}')))]
    console.log(`      rest calls on open: ${routes.join(', ') || 'none'}`)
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
  const left = ctx.contributions.filter(c => [NAV_AREA, surface.constants.ROUTES_AREA, surface.constants.PALETTE_AREA].includes(c.area))
  check('dispose removes the sidebar entry, the page and the palette command', navs.length && route && cmd && left.length === 0, left.map(c => `${c.id} in ${c.area}`).join(', ') || 'none left')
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

// Register the plugin with a fresh ctx and storage, open its page and keep the view mounted.
const passCBackends = []
async function mountView(backend, storage = {}) {
  passCBackends.push(backend)
  const h = makeHost({ withWorkspace: true })
  hostImpl = h.impl
  hostAbsent = new Set()
  const ctx = makeCtx(backend)
  for (const [k, v] of Object.entries(storage)) ctx.store[k] = JSON.stringify(v)
  plugin.register(ctx.api)
  const page = ctx.contributions.find(c => c.area === surface.constants.ROUTES_AREA && c.data?.path === EXPECTED_ROUTE)
  const errors = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container, { onUncaughtError: e => errors.push(String(e?.stack || e)), onCaughtError: e => errors.push(String(e?.stack || e)) })
  root.render(page.render())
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

// C1b. the form: a stored prompt and pickers come back, every change is saved at once, the shape
//      picker offers the fifteen ratios in three groups and its sentence never enters the prompt.
//      jsdom has no IndexedDB, as where the browser database is missing: an added input image
//      works and is simply not kept.
{
  const RATIOS = { Square: ['1:1'], Landscape: ['5:4', '4:3', '3:2', '16:10', '16:9', '2:1', '21:9', '3:1'], Portrait: ['4:5', '3:4', '2:3', '9:16', '1:2', '1:3'] }
  const sentenceFor = r => {
    const [a, b] = r.split(':').map(Number)
    return `Aspect ratio: ${r}, ${a === b ? 'square' : a > b ? 'wide landscape (horizontal)' : 'tall portrait (vertical)'} canvas.`
  }
  const formOf = v => ({
    prompt: v.q('[data-ig="prompt"]')?.value ?? null,
    shape: v.q('[data-ig="aspect"] [data-slot="select-value"]')?.textContent.trim() ?? null,
    quality: v.q('[data-ig="quality"] [aria-pressed="true"]')?.textContent.trim() ?? null,
    background: v.q('[data-ig="background"] [aria-pressed="true"]')?.textContent.trim() ?? null,
    sentence: v.q('[data-ig="aspect-sentence"] code')?.textContent.trim() ?? null
  })
  const stored = v => (v.ctx.store.form ? JSON.parse(v.ctx.store.form) : null)

  const backend = createFakeBackend({ mode: 'auto', autoMs: 80 })
  const v = await mountView(backend, { form: { prompt: 'A stored prompt', aspect: '16:9', quality: 'low', background: 'transparent' } })
  await waitUntil('the prompt box', () => v.q('[data-ig="prompt"]'))
  const f0 = formOf(v)
  check(
    'form: a stored prompt, shape, quality and background come back when the plugin registers',
    f0.prompt === 'A stored prompt' && f0.shape === '16:9' && f0.quality === 'Low' && f0.background === 'Transparent' && f0.sentence === sentenceFor('16:9'),
    JSON.stringify(f0)
  )
  const groups = [...(v.q('[data-ig="aspect"]')?.querySelectorAll('[role=group]') ?? [])].map(g => ({
    label: g.firstElementChild?.textContent.trim(),
    options: [...g.querySelectorAll('[role=option]')].map(o => o.textContent.trim())
  }))
  const want = Object.entries(RATIOS).map(([label, options]) => ({ label, options }))
  check('shape picker: the fifteen ratios in three groups, Square, Landscape and Portrait', JSON.stringify(groups) === JSON.stringify(want), JSON.stringify(groups))
  v.q('[data-ig="aspect"] [role=combobox]')?.click()
  await settle(30)
  ;[...(v.q('[data-ig="aspect"]')?.querySelectorAll('[role=option]') ?? [])].find(o => o.textContent.trim() === '9:16')?.click()
  await waitUntil('the 9:16 sentence', () => formOf(v).sentence === sentenceFor('9:16'), 1000)
  const f1 = formOf(v)
  check(
    'shape picker: picking 9:16 shows its sentence, leaves the prompt as typed and is saved at once',
    f1.shape === '9:16' && f1.sentence === sentenceFor('9:16') && f1.prompt === 'A stored prompt' && stored(v)?.aspect === '9:16',
    `${JSON.stringify(f1)}, stored ${v.ctx.store.form ?? 'nothing'}`
  )
  await v.type('A tall lighthouse at dusk')
  const afterType = stored(v)
  v.q('[data-ig="quality"] [data-id="medium"]')?.click()
  await settle(30)
  const afterQuality = stored(v)
  v.q('[data-ig="background"] [data-id="opaque"]')?.click()
  await settle(30)
  const afterBackground = stored(v)
  check(
    'form: typing and each picker change are saved in storage at once',
    afterType?.prompt === 'A tall lighthouse at dusk' && afterQuality?.quality === 'medium' && afterBackground?.background === 'opaque' && afterBackground?.aspect === '9:16',
    `after typing ${JSON.stringify(afterType)}, after quality ${JSON.stringify(afterQuality)}, after background ${JSON.stringify(afterBackground)}`
  )
  v.q('[data-ig="generate"]')?.click()
  await waitUntil('the run to end and its image to show', () => /done: /.test(v.apiText()) && v.output().imgs > 0)
  const rec = backend.state.records[0]
  check('form: Generate posts the picked ratio as the aspect and the prompt exactly as typed', rec?.aspect === '9:16' && rec?.prompt === 'A tall lighthouse at dusk', `record aspect ${JSON.stringify(rec?.aspect)}, prompt ${JSON.stringify(rec?.prompt)}`)

  // An input image through the section's file input, as a user picks one.
  const before = uncaught.length
  const fileInput = v.q('[data-section="inputs"] input[type=file]')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  if (fileInput) {
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [new w.File([png], 'dot.png', { type: 'image/png' })] })
    fileInput.dispatchEvent(new w.Event('change', { bubbles: true }))
  }
  const tiles = await waitUntil('the input tile', () => v.q('[data-ig="input"]'), 2000)
  check(
    'inputs: without IndexedDB an added image shows and nothing fails',
    typeof globalThis.indexedDB === 'undefined' && typeof w.indexedDB === 'undefined' && tiles && uncaught.length === before && v.errors.length === 0,
    `IndexedDB ${typeof w.indexedDB}, tile ${tiles ? 'shown' : 'missing'}, ${uncaught.length - before} uncaught, ${v.errors.length} render errors`
  )
  const store = { ...v.ctx.store }
  v.unmount()
  // The same storage again, as after a restart: the form comes back, the image is not kept.
  const again = await mountView(createFakeBackend({ mode: 'auto', autoMs: 80 }), Object.fromEntries(Object.entries(store).map(([k, s]) => [k, JSON.parse(s)])))
  await waitUntil('the prompt box', () => again.q('[data-ig="prompt"]'))
  await waitUntil('the newest saved run in the output section', () => /rejected/.test(again.output().text))
  await settle(100)
  const f2 = formOf(again)
  check(
    'form: after a restart the last prompt and pickers come back; without IndexedDB no input image does, with no error',
    f2.prompt === 'A tall lighthouse at dusk' && f2.shape === '9:16' && f2.quality === 'Medium' && f2.background === 'Opaque' && !again.q('[data-ig="input"]') && again.errors.length === 0,
    `${JSON.stringify(f2)}, ${again.q('[data-ig="input"]') ? 'an input tile came back' : 'no input tile'}`
  )
  again.unmount()

  // A stored form from an older build or a bad value: old names map to their ratios, the rest to the defaults.
  // Each view is left only once its newest saved run has loaded, so no reply of its backend lands
  // in the next view.
  const old = await mountView(createFakeBackend({ mode: 'auto', autoMs: 80 }), { form: { prompt: 'Old', aspect: 'portrait', quality: 'high', background: 'opaque' } })
  await waitUntil('the newest saved run in the output section', () => /rejected/.test(old.output().text))
  await settle(100)
  const f3 = formOf(old)
  old.unmount()
  const bad = await mountView(createFakeBackend({ mode: 'auto', autoMs: 80 }), { form: { prompt: 42, aspect: 'wide', quality: 'ultra', background: 'glass' } })
  await waitUntil('the newest saved run in the output section', () => /rejected/.test(bad.output().text))
  await settle(100)
  const f4 = formOf(bad)
  bad.unmount()
  check(
    'form: an old stored shape name comes back as its ratio, unknown values as the defaults',
    f3.shape === '2:3' && f3.sentence === sentenceFor('2:3') && f4.prompt === '' && f4.shape === '1:1' && f4.quality === 'High' && f4.background === 'Opaque',
    `portrait -> ${JSON.stringify(f3.shape)}; bad values -> ${JSON.stringify(f4)}`
  )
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
  check('restarted dashboard: the resumed run shows as failed with the saved error', /failed: no reply, The dashboard stopped before this run ended, so its reply was not saved\./.test(line), JSON.stringify(line))
  check('restarted dashboard: the output section shows the saved error', /The dashboard stopped before this run ended, so its reply was not saved\./.test(o.text) && o.imgs === 0 && !o.download, `text ${JSON.stringify(o.text)}`)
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

// C5. the run timer over the output section: shown while a run is going, counting from the moment
//     Generate is pressed, saved in pendingRun on the page's clock, gone when the run ends
const timerText = v => v.q('[data-section="output"] [data-ig="run-timer"]')?.textContent ?? null
{
  const backend = createFakeBackend({ mode: 'manual' })
  const v = await mountView(backend)
  await waitUntil('the prompt box', () => v.q('[data-ig="prompt"]'))
  await v.type('A yellow pear on a blue plate')
  v.q('[data-ig="generate"]')?.click()
  const first = await waitUntil('the timer', () => timerText(v), 2000)
  const ticked = await waitUntil('the timer to tick', () => timerText(v) === '1 s', 3000)
  const pending = 'pendingRun' in v.ctx.store ? JSON.parse(v.ctx.store.pendingRun) : null
  check('timer: a run shows an elapsed timer over the output section, in whole seconds', first === '0 s' && Boolean(ticked), `first ${JSON.stringify(first)}, then ${JSON.stringify(timerText(v))}`)
  check(
    'timer: pendingRun saves the start time on the page clock',
    pending && Number.isFinite(pending.sentAt) && Date.now() - pending.sentAt >= 1000 && Date.now() - pending.sentAt < 5000,
    pending ? `sentAt ${pending.sentAt}, ${Date.now() - pending.sentAt} ms ago, startedAt ${pending.startedAt}` : 'no pendingRun saved'
  )
  backend.release(null, 'done')
  const gone = await waitUntil('the run to end and the timer to go', () => /done: /.test(v.apiText()) && timerText(v) === null, 3000)
  check('timer: goes away when the run ends', Boolean(gone), `timer ${JSON.stringify(timerText(v))}`)
  v.unmount()
}
{
  // A resumed run with the page-clock start: the timer and the waiting count both read it.
  const backend = createFakeBackend({ mode: 'manual', startRunning: true })
  const id = backend.current().id
  const now = Date.now()
  const v = await mountView(backend, { pendingRun: { id, startedAt: now - 5000, sentAt: now - 65000, endpoint: 'images/generations', requestBody: { prompt: 'A canned run in flight' }, inputCount: 0 } })
  const t = await waitUntil('the timer', () => timerText(v), 2000)
  const waiting = /waiting (\d+) s/.exec(v.apiText())?.[1]
  check('timer: a resumed run counts from the saved page-clock start', /^1 min 0[5-7] s$/.test(t ?? ''), `timer ${JSON.stringify(t)}`)
  check('timer: the API output counts the same start', waiting && Number(waiting) >= 65 && Number(waiting) <= 67, `waiting ${waiting ?? 'missing'}`)
  v.unmount()
}
{
  // A pendingRun saved by the older build has no page-clock start: the backend's start is used.
  const backend = createFakeBackend({ mode: 'manual', startRunning: true })
  const id = backend.current().id
  const v = await mountView(backend, { pendingRun: { id, startedAt: Date.now() - 30000, endpoint: 'images/generations', requestBody: { prompt: 'A canned run in flight' }, inputCount: 0 } })
  const t = await waitUntil('the timer', () => timerText(v), 2000)
  check('timer: an older pendingRun without the page-clock start counts from its startedAt', /^(30|31|32) s$/.test(t ?? ''), `timer ${JSON.stringify(t)}`)
  v.unmount()
}

// C6. sidebars from storage: an older layout value loads every section in the middle and is saved
//     back as version 2; a docked layout draws its sidebars and rails, with the small quota ring
const areaIds = (v, area) => [...(v.q(`[data-ig-area="${area}"]`)?.querySelectorAll('[data-section]') ?? [])].map(el => el.getAttribute('data-section'))
{
  const backend = createFakeBackend({ mode: 'auto', autoMs: 80 })
  const old = { order: ['history', 'quota', 'prompt', 'inputs', 'output', 'api'], collapsed: { quota: true }, sizes: { api: { w: 520, h: 210 } } }
  const v = await mountView(backend, { layout: old })
  await waitUntil('the sections', () => v.q('[data-section="api"]'))
  const main = areaIds(v, 'main')
  const api = v.q('[data-section="api"]')
  check(
    'sidebars: an older saved layout loads every section in the middle with its order, collapse and size',
    main.join() === old.order.join() && v.q('[data-section="quota"]')?.getAttribute('data-collapsed') === 'true' && /520px/.test(api?.style.flex ?? '') && v.q('[data-ig-area="left"]') === null && v.q('[data-ig-area="right"]') === null,
    `middle ${JSON.stringify(main)}, quota collapsed ${v.q('[data-section="quota"]')?.getAttribute('data-collapsed')}, api flex ${JSON.stringify(api?.style.flex)}`
  )
  v.q('[data-section="quota"] [data-ig="collapse"]')?.click()
  await waitUntil('the quota to open', () => v.q('[data-section="quota"]')?.getAttribute('data-collapsed') === 'false')
  const saved = 'layout' in v.ctx.store ? JSON.parse(v.ctx.store.layout) : {}
  check(
    'sidebars: the next change saves the layout as version 2 with dock and sidebars',
    saved.version === 2 && saved.order?.join() === old.order.join() && saved.dock && Object.keys(saved.dock).length === 0 && saved.sidebars?.left?.collapsed === false && saved.sidebars?.right?.width >= 200 && saved.sizes?.api?.w === 520,
    JSON.stringify(saved)
  )
  v.unmount()
}
{
  const backend = createFakeBackend({ mode: 'auto', autoMs: 80 })
  const layout = {
    version: 2,
    order: ['prompt', 'inputs', 'output', 'api', 'quota', 'history'],
    collapsed: {},
    sizes: {},
    dock: { quota: 'left', history: 'right', bogus: 'left', api: 'top' },
    sidebars: { left: { collapsed: true, width: 300 }, right: { collapsed: false, width: 320 } }
  }
  const v = await mountView(backend, { layout })
  await waitUntil('the quota in the rail', () => /89%/.test(v.q('[data-ig-area="left"] [data-section="quota"]')?.textContent ?? ''))
  const left = v.q('[data-ig-area="left"]')
  const right = v.q('[data-ig-area="right"]')
  const railQuota = v.q('[data-ig-area="left"] [data-section="quota"]')
  check(
    'sidebars: a docked layout draws a left rail and a right sidebar, the rest in the middle',
    left?.getAttribute('data-rail') === 'true' && right?.getAttribute('data-rail') === 'false' && areaIds(v, 'right').join() === 'history' && areaIds(v, 'main').join() === 'prompt,inputs,output,api' && /320px/.test(right?.style.width ?? ''),
    `left ${JSON.stringify(areaIds(v, 'left'))} rail ${left?.getAttribute('data-rail')}, right ${JSON.stringify(areaIds(v, 'right'))} width ${JSON.stringify(right?.style.width)}, middle ${JSON.stringify(areaIds(v, 'main'))}`
  )
  check(
    'sidebars: the quota in a collapsed rail shows the small ring and its percentage',
    Boolean(railQuota?.querySelector('[data-ig="quota-mini"] svg circle')) && /89%/.test(railQuota?.textContent ?? ''),
    JSON.stringify(railQuota?.textContent ?? null)
  )
  railQuota?.querySelector('[data-ig="rail-open"]')?.click()
  await waitUntil('the left sidebar to open', () => v.q('[data-ig-area="left"]')?.getAttribute('data-rail') === 'false')
  const savedOpen = JSON.parse(v.ctx.store.layout ?? '{}')
  const head = v.q('[data-ig-area="left"] [data-section="quota"] > header')
  check(
    'sidebars: a rail icon opens its sidebar, and the docked quota title shows the small ring and percentage',
    savedOpen.sidebars?.left?.collapsed === false && Boolean(head?.querySelector('[data-ig="quota-mini"] svg circle')) && /89%/.test(head?.textContent ?? '') && v.q('[data-ig-area="left"] [data-section="quota"] [data-ig="quota-ring"]'),
    `saved left ${JSON.stringify(savedOpen.sidebars?.left)}, title ${JSON.stringify(head?.textContent ?? null)}`
  )
  check('sidebars: unknown ids and sides in dock are dropped', JSON.stringify(savedOpen.dock) === JSON.stringify({ quota: 'left', history: 'right' }), JSON.stringify(savedOpen.dock))
  v.q('[data-ig-area="left"] [data-ig="sidebar-toggle"]')?.click()
  await waitUntil('the left sidebar to collapse', () => v.q('[data-ig-area="left"]')?.getAttribute('data-rail') === 'true')
  check('sidebars: the caret collapses the sidebar to a rail again', v.q('[data-ig-area="left"]')?.getAttribute('data-rail') === 'true' && JSON.parse(v.ctx.store.layout ?? '{}').sidebars?.left?.collapsed === true, v.ctx.store.layout)
  check('sidebars: the view renders without errors', v.errors.length === 0, v.errors[0]?.split('\n')[0] ?? '')
  v.unmount()
}

// C7. the expand arrow: with the bars hidden, a collapsed section's strip shows a closed caret
//     inside its open button, next to its icon
{
  const backend = createFakeBackend({ mode: 'auto', autoMs: 80 })
  const v = await mountView(backend, { prefs: { hideBars: true }, layout: { order: ['prompt', 'inputs', 'output', 'api', 'quota', 'history'], collapsed: { prompt: true, quota: true } } })
  await waitUntil('the quota percentage', () => /89%/.test(v.q('[data-section="quota"]')?.textContent ?? ''))
  const strip = v.q('[data-section="prompt"] > header [data-ig="collapse"]')
  const qstrip = v.q('[data-section="quota"] > header [data-ig="collapse"]')
  check(
    'expand arrow: a collapsed strip with the bars hidden shows a closed caret before its icon',
    strip?.getAttribute('aria-expanded') === 'false' && Boolean(strip?.querySelector('[data-disclosure="closed"]')) && Boolean(strip?.querySelector('[data-codicon="edit"]')),
    strip ? strip.innerHTML.slice(0, 200) : 'no strip button'
  )
  check('expand arrow: the collapsed quota strip shows the small ring and percentage next to its icon', Boolean(qstrip?.closest('header')?.querySelector('[data-ig="quota-mini"] svg circle')) && /89%/.test(qstrip?.closest('header')?.textContent ?? ''), JSON.stringify(qstrip?.closest('header')?.textContent ?? null))
  v.unmount()
}

// D (tab round 2). The download name and its settings, the restore of a run's settings, the detail
// view's named blocks and JSON colours. The view saves a download itself through a link with a
// download name; this pass records each such click and cancels it, and keeps each blob the link
// points at.
{
  const saved = []
  const blobs = new Map()
  const urlApi = { create: URL.createObjectURL, revoke: URL.revokeObjectURL }
  URL.createObjectURL = blob => {
    const id = `blob:smoke/${blobs.size + 1}`
    blobs.set(id, blob)
    return id
  }
  URL.revokeObjectURL = () => {}
  const onLinkClick = e => {
    const a = e.target?.closest?.('a[download]')
    if (!a) return
    e.preventDefault()
    saved.push({ name: a.getAttribute('download'), href: a.getAttribute('href') })
  }
  document.addEventListener('click', onLinkClick, true)
  const setValue = async (el, value) => {
    const proto = el.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement.prototype : w.HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
    el.dispatchEvent(new w.Event('input', { bubbles: true }))
    await settle(30)
  }
  const p2 = n => String(n).padStart(2, '0')
  const defaultName = r => {
    const d = new Date(Date.parse(r.created_at))
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}_${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}_${r.id.slice(-8, -2)}`
  }
  // The value a picker shows: a pressed segment's id, or a select's shown value.
  const picked = (root, ig) => {
    const el = root.querySelector(`[data-ig="${ig}"]`)
    const p = el?.querySelector('[aria-pressed="true"]')
    return p ? p.getAttribute('data-id') : el?.querySelector('[data-slot="select-value"]')?.textContent ?? null
  }

  check('the word lossless appears nowhere in the plugin', !/lossless/i.test(source))

  const backend = createFakeBackend({ mode: 'auto', autoMs: 80, newestDone: true })
  const v = await mountView(backend)
  const done = backend.state.records.find(r => r.state === 'done')
  const dl = () => v.q('[data-ig="output-download"]')
  const notes = () => calls.filter(c => c[0] === 'host.notify').map(c => c[1])
  await waitUntil('the newest done run with its download button', () => v.output().imgs > 0 && dl() && !dl().disabled)
  const notesAtSave = notes().length
  dl()?.click()
  await waitUntil('the gateway download and the delete of its file', () => downloads.length === 1 && backend.state.saveLog[0]?.deleted)
  {
    const s = backend.state.saveLog[0]
    const original = backend.state.files.get(`${done.id}/output.png`)
    const b64 = u => String(u ?? '').split(',')[1]
    check(
      "download: PNG sends the original bytes and the default name (the run's date, time and code) to the backend, then saves its file through the gateway download",
      s?.name === `${defaultName(done)}.png` && s?.mime === 'image/png' && s?.bytes === original.bytes && b64(s?.data_url) === b64(original.data_url) &&
        downloads[0]?.[0] === s?.path && downloads[0]?.[1] === s?.name && saved.length === 0,
      `sent ${JSON.stringify(s?.name)} (expected ${JSON.stringify(`${defaultName(done)}.png`)}), ${s?.mime}, ${s?.bytes} of ${original.bytes} bytes; gateway downloads ${JSON.stringify(downloads)}; link saves ${saved.length}`
    )
    const order = backend.log.filter(e => /\/saves/.test(e.path)).map(e => `${e.method} ${e.path.replace(/[0-9a-f]{32}/, '<id>')}`)
    check(
      'download: the temporary file is deleted after the save ends, and the tab adds no toast of its own',
      s?.deleted === true && backend.state.saves.size === 0 && order.join(', ') === 'POST /saves, DELETE /saves/<id>' && notes().length === notesAtSave,
      `requests ${order.join(', ')}; deleted ${s?.deleted}; notices ${JSON.stringify(notes().slice(notesAtSave))}`
    )
  }

  // The gear's popover: the pattern, its live example, the file type and the quality.
  v.q('[data-ig="download-gear"]')?.click()
  const pop = () => v.q('[data-ig="download-popover"]')
  const ex = () => pop()?.querySelector('[data-ig="download-example"]')?.textContent ?? null
  const field = sel => pop()?.querySelector(sel)
  await waitUntil('the live example', () => ex() === `${defaultName(done)}.png`)
  check(
    'settings: the gear opens a popover with the pattern, its live example from the newest done run, PNG and quality 100 greyed out',
    ex() === `${defaultName(done)}.png` &&
      field('[data-ig="download-pattern"]')?.value === '%Y-%m-%d_%H-%M-%S_%{code}' &&
      picked(pop() ?? document, 'download-type') === 'png' &&
      field('[data-ig="download-quality"]')?.value === '100' &&
      field('[data-ig="download-quality"]')?.disabled === true,
    `popover ${pop() ? 'open' : 'missing'}, example ${JSON.stringify(ex())}, pattern ${JSON.stringify(field('[data-ig="download-pattern"]')?.value)}, type ${picked(pop() ?? document, 'download-type')}, quality ${JSON.stringify(field('[data-ig="download-quality"]')?.value)} disabled ${field('[data-ig="download-quality"]')?.disabled}`
  )

  // Cleaning: the example and the saved name follow each pattern.
  const cases = [
    ['.a<b>c|%{model}. .', 'a-b-c-gpt-image-2-codex.png'],
    ['nul', 'nul_.png'],
    ['con.%{width}', 'con_.1254.png'],
    ['x'.repeat(200), `${'x'.repeat(180)}.png`],
    ['  . ', `${defaultName(done)}.png`],
    ['', `${defaultName(done)}.png`],
    ['%q_%{nope}_%%_%{shape}_%{inputs}', '%q_%{nope}_%_1x1_0.png']
  ]
  const got = []
  for (const [pattern, want] of cases) {
    const input = field('[data-ig="download-pattern"]')
    if (input) await setValue(input, pattern)
    await waitUntil(`the example for ${pattern}`, () => ex() === want, 1500)
    got.push(`${JSON.stringify(pattern)} -> ${JSON.stringify(ex())}${ex() === want ? '' : ` (expected ${JSON.stringify(want)})`}`)
  }
  check('download name: each pattern is cleaned as the design says', got.every(g => !g.includes('expected')), got.join('; '))
  const note = pop()?.querySelector('[data-ig="download-unknown"]')?.textContent ?? ''
  check('download name: a note names the unknown codes, kept as typed', /%q/.test(note) && /%\{nope\}/.test(note), JSON.stringify(note))
  {
    const input = field('[data-ig="download-pattern"]')
    if (input) await setValue(input, '.a<b>c|%{model}. .')
    const n = downloads.length
    dl()?.click()
    await waitUntil('the second gateway download', () => downloads.length === n + 1)
    check('download: the saved name is the cleaned pattern', downloads[n]?.[1] === 'a-b-c-gpt-image-2-codex.png' && backend.state.saveLog.at(-1)?.name === 'a-b-c-gpt-image-2-codex.png', JSON.stringify(downloads[n]?.[1]))
    if (input) await setValue(input, '%Y-%m-%d_%H-%M-%S_%{code}')
  }
  // When the send to the backend fails, the tab saves through the named link as before and says so.
  {
    backend.setFailSaves(true)
    const n = saved.length
    const g = downloads.length
    const notesAt = notes().length
    dl()?.click()
    await waitUntil('the fallback link and its notice', () => saved.length === n + 1 && notes().length > notesAt)
    const s = saved[n]
    const blob = s && blobs.get(s.href)
    const original = backend.state.files.get(`${done.id}/output.png`)
    const said = notes().slice(notesAt)
    check(
      'download: when the send to the backend fails, the tab saves the same bytes and name through a link and says so',
      s?.name === `${defaultName(done)}.png` && blob?.type === 'image/png' && blob?.size === original.bytes && downloads.length === g &&
        said.some(x => x?.kind === 'warning' && /link/i.test(x?.message ?? '') && /Downloads/.test(x?.message ?? '')),
      `link ${JSON.stringify(s?.name)}, ${blob?.type}, ${blob?.size} of ${original.bytes} bytes; gateway downloads ${downloads.length - g}; notices ${JSON.stringify(said)}`
    )
    backend.setFailSaves(false)
  }

  // The settings page shows the same three settings, from the same store.
  {
    const sp = v.ctx.settingsPages[0]?.page
    const errors = []
    const box = document.createElement('div')
    document.body.appendChild(box)
    const root = createRoot(box, { onUncaughtError: e => errors.push(String(e?.message || e)), onCaughtError: e => errors.push(String(e?.message || e)) })
    root.render(React.createElement(sp.render))
    await settle(50)
    const q = sel => box.querySelector(sel)
    const before = { pattern: q('[data-ig="download-pattern"]')?.value, type: picked(box, 'download-type'), quality: q('[data-ig="download-quality"]')?.value, disabled: q('[data-ig="download-quality"]')?.disabled, switches: box.querySelectorAll('[role=switch]').length }
    q('[data-ig="download-type"] [data-id="webp"]')?.click()
    await settle(50)
    const stored = v.ctx.store.download ? JSON.parse(v.ctx.store.download) : null
    check(
      'settings page: the download name, file type and quality, one store with the tab, saved in ctx.storage',
      errors.length === 0 &&
        before.pattern === '%Y-%m-%d_%H-%M-%S_%{code}' &&
        before.type === 'png' &&
        before.quality === '100' &&
        before.disabled === true &&
        before.switches === 1 &&
        picked(pop() ?? document, 'download-type') === 'webp' &&
        field('[data-ig="download-quality"]')?.disabled === false &&
        stored?.type === 'webp' &&
        stored?.quality === 100,
      errors[0] || `page ${JSON.stringify(before)}; after picking WebP on the page the tab popover shows ${picked(pop() ?? document, 'download-type')}; storage download=${v.ctx.store.download}`
    )
    q('[data-ig="download-type"] [data-id="png"]')?.click()
    await settle(30)
    root.unmount()
    box.remove()
  }

  // The quality slider beside the number field, in the popover: the two show one value, each moves
  // the other, the value is saved, and both are greyed out while PNG is picked.
  {
    const slider = () => field('[data-ig="download-quality-slider"]')
    const num = () => field('[data-ig="download-quality"]')
    const savedQuality = () => (v.ctx.store.download ? JSON.parse(v.ctx.store.download).quality : null)
    const steps = []
    const found = await waitUntil('the quality slider in the popover', () => slider() && num(), 1500)
    steps.push(found ? `slider type ${slider().type}, ${slider().min} to ${slider().max}, value ${slider().value}, disabled ${slider().disabled}` : 'no slider in the popover')
    const pngOk = Boolean(found) && slider().type === 'range' && slider().min === '1' && slider().max === '100' && slider().value === '100' && slider().disabled && num().disabled
    let moveOk = false
    let typeOk = false
    let backOk = false
    if (found) {
      pop()?.querySelector('[data-ig="download-type"] [data-id="jpg"]')?.click()
      const enabled = await waitUntil('JPG picked, the slider enabled', () => !slider()?.disabled && !num()?.disabled, 1500)
      steps.push(`JPG picked: slider disabled ${slider()?.disabled}, field disabled ${num()?.disabled}`)
      if (enabled) {
        await setValue(slider(), '40')
        moveOk = Boolean(await waitUntil('the field to follow the slider', () => num()?.value === '40' && savedQuality() === 40, 1500))
        steps.push(`slider moved to 40: field ${JSON.stringify(num()?.value)}, saved ${savedQuality()}`)
        await setValue(num(), '75')
        typeOk = Boolean(await waitUntil('the slider to follow the field', () => slider()?.value === '75' && savedQuality() === 75, 1500))
        steps.push(`typed 75: slider ${JSON.stringify(slider()?.value)}, saved ${savedQuality()}`)
        await setValue(num(), '100')
        await waitUntil('quality back to 100', () => savedQuality() === 100, 1500)
      }
      pop()?.querySelector('[data-ig="download-type"] [data-id="png"]')?.click()
      backOk = Boolean(await waitUntil('PNG picked, both greyed out', () => slider()?.disabled && num()?.disabled, 1500))
      steps.push(`PNG again: slider disabled ${slider()?.disabled}, field disabled ${num()?.disabled}, value ${slider()?.value}`)
    }
    check('settings: a quality slider from 1 to 100 beside the field, in step with it, saved, greyed out for PNG', pngOk && moveOk && typeOk && backOk, steps.join('; '))
  }
  v.q('[data-ig="download-gear"]')?.click()
  await settle(30)

  // The detail view of the run with two inputs: named blocks, JSON colours, the inputs' names.
  const r1 = backend.state.records.find(r => r.inputs.length === 2)
  const dialog = () => v.q('[role=dialog] [data-ig="history-detail"]')
  const openRun = async id => {
    v.q('[role=dialog] [data-slot="dialog-close-button"]')?.click()
    await waitUntil('no detail view', () => !dialog())
    await waitUntil('the history row', () => v.q(`[data-run-id="${id}"]`))
    v.q(`[data-run-id="${id}"]`)?.click()
    await waitUntil('the detail view', () => dialog()?.querySelector('[data-ig="detail-restore"]'))
    await settle(80)
  }
  await openRun(r1.id)
  const blocks = () => [...(dialog()?.querySelectorAll('[data-ig="detail-block"]') ?? [])]
  const blockInfo = () =>
    blocks().map(b => ({
      name: b.querySelector('[data-ig="detail-block-name"]')?.textContent ?? null,
      open: b.querySelector('[data-ig="detail-block-toggle"]')?.getAttribute('aria-expanded'),
      hidden: Boolean(b.querySelector('[data-ig="detail-block-body"]')?.hidden),
      text: b.querySelector('[data-ig="detail-block-body"]')?.textContent ?? '',
      keys: b.querySelectorAll('.ig-j-key').length
    }))
  const b0 = blockInfo()
  check(
    'detail: Request body, Reply headers and JSON reply have names and start open',
    b0.map(b => b.name).join('|') === 'Request body|Reply headers|JSON reply' && b0.every(b => b.open === 'true' && !b.hidden),
    JSON.stringify(b0.map(b => [b.name, b.open, b.hidden]))
  )
  check(
    'detail: the request body and the JSON reply are coloured and keep the record text character for character',
    b0[0]?.keys > 0 && b0[2]?.keys > 0 && b0[0]?.text === JSON.stringify(r1.request_body, null, 1) && b0[2]?.text === JSON.stringify(r1.reply_json, null, 1),
    JSON.stringify(b0.map(b => `${b.name}: ${b.keys} keys, ${b.text.length} chars`))
  )
  blocks()[1]?.querySelector('[data-ig="detail-block-toggle"]')?.click()
  await settle(30)
  const b1 = blockInfo()
  check(
    'detail: a caret collapses one block and keeps its content in the page',
    b1[1]?.open === 'false' && b1[1]?.hidden && b1[1]?.text.includes('x-codex-active-limit') && b1[0]?.open === 'true' && b1[2]?.open === 'true',
    JSON.stringify(b1.map(b => [b.name, b.open, b.hidden, b.text.length]))
  )
  const tileAlts = () => [...(dialog()?.querySelectorAll('.ig-inputs img') ?? [])].map(i => i.alt)
  await waitUntil('both input tiles', () => tileAlts().length === 2)
  check('detail: the input tiles show the original file names', tileAlts().join('|') === r1.inputs.map(i => i.name).join('|'), JSON.stringify(tileAlts()))

  // Restore: the prompt, the pickers and the input list.
  await v.type('A prompt the restore replaces')
  const form = () => {
    const tab = v.q('[data-section="prompt"]')
    return {
      prompt: v.q('[data-ig="prompt"]')?.value,
      aspect: tab ? picked(tab, 'aspect') : null,
      quality: tab ? picked(tab, 'quality') : null,
      background: tab ? picked(tab, 'background') : null,
      inputs: [...(v.q('[data-section="inputs"]')?.querySelectorAll('[data-ig="input"] img') ?? [])].map(i => i.alt)
    }
  }
  const restoreBtn = () => v.q('[role=dialog] [data-ig="detail-restore"]')
  restoreBtn()?.click()
  await waitUntil('the restored form', () => form().prompt === r1.prompt && form().inputs.length === 2)
  const f1 = form()
  const storedForm = v.ctx.store.form ? JSON.parse(v.ctx.store.form) : null
  check(
    "restore: the run's prompt, shape (an old record's portrait as the ratio id 2:3), quality, background and inputs under their names, kept in the form storage",
    f1.prompt === r1.prompt &&
      r1.aspect === 'portrait' &&
      f1.aspect === '2:3' &&
      f1.quality === r1.quality &&
      f1.background === r1.background &&
      f1.inputs.join('|') === r1.inputs.map(i => i.name).join('|') &&
      storedForm?.prompt === r1.prompt &&
      storedForm?.aspect === '2:3',
    `${JSON.stringify(f1)}; storage form=${v.ctx.store.form}`
  )

  // A record without names: the stored file names.
  backend.state.records.find(r => r.id === r1.id).inputs.forEach(i => delete i.name)
  await openRun(r1.id)
  await waitUntil('both input tiles', () => tileAlts().length === 2)
  restoreBtn()?.click()
  await waitUntil('the inputs under their stored names', () => form().inputs.join('|') === 'input-1.png|input-2.png')
  check('restore: a record without names restores the inputs under their stored file names', form().inputs.join('|') === 'input-1.png|input-2.png' && tileAlts().join('|') === 'input-1.png|input-2.png', `form ${JSON.stringify(form().inputs)}, detail ${JSON.stringify(tileAlts())}`)

  // A stored image that fails to load: nothing changes, and a warning names the file.
  backend.state.files.delete(`${r1.id}/input-2.png`)
  await v.type('Keep this prompt')
  await openRun(r1.id)
  const notesBefore = calls.filter(c => c[0] === 'host.notify').length
  restoreBtn()?.click()
  await waitUntil('a warning', () => calls.filter(c => c[0] === 'host.notify').length > notesBefore && !restoreBtn()?.disabled)
  await settle(50)
  const warn = calls.filter(c => c[0] === 'host.notify').slice(notesBefore).map(c => c[1])
  check(
    'restore: an input that fails to load changes nothing and a warning names the file',
    form().prompt === 'Keep this prompt' && form().inputs.join('|') === 'input-1.png|input-2.png' && warn.some(n => n?.kind === 'warning' && /input-2\.png/.test(n.message)),
    `prompt ${JSON.stringify(form().prompt)}, inputs ${JSON.stringify(form().inputs)}, notices ${JSON.stringify(warn)}`
  )
  v.q('[role=dialog] [data-slot="dialog-close-button"]')?.click()
  await settle(30)

  // JSON colours in the API output: the request line and the JSON reply of a run.
  await v.type('A yellow pear')
  v.q('[data-ig="generate"]')?.click()
  await waitUntil('the run to end', () => /done: /.test(v.apiText()))
  await settle(50)
  const log = v.q('[data-ig="api-log"]')
  check(
    'API output: the request line and the JSON reply are coloured and the text is unchanged',
    log?.querySelectorAll('.ig-j-key').length > 4 && /request: \{"prompt": "A yellow pear"/.test(v.apiText()) && v.apiText().includes('"model": "gpt-image-2-codex"'),
    `${log?.querySelectorAll('.ig-j-key').length ?? 0} coloured keys`
  )
  check('pass D: the view renders without errors', v.errors.length === 0, v.errors[0]?.split('\n')[0] ?? '')
  v.unmount()
  document.removeEventListener('click', onLinkClick, true)
  URL.createObjectURL = urlApi.create
  URL.revokeObjectURL = urlApi.revoke
}

// D2 (round 3). A save under way: two fast presses of a Download button save once, and every
// Download button of the image stays disabled until the save ends. A save whose run record cannot
// be read still names the file with the run's date and time, from the history item or the run id.
{
  const p2 = n => String(n).padStart(2, '0')
  const defaultName = r => {
    const d = new Date(Date.parse(r.created_at))
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}_${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}_${r.id.slice(-8, -2)}`
  }
  // The copy a user can see: none of its boxes hidden. The bar's buttons have a hidden copy when
  // section bars are hidden, so a check never takes the first match blindly.
  const shown = el => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      if (e.hidden || e.hasAttribute('inert')) return false
      const cs = w.getComputedStyle(e)
      if (cs.display === 'none' || cs.visibility === 'hidden') return false
    }
    return true
  }
  const outDl = () => [...document.querySelectorAll('[data-ig="output-download"]')]
  const visibleOut = () => outDl().find(shown) ?? null

  {
    const backend = createFakeBackend({ mode: 'auto', autoMs: 80, newestDone: true })
    const v = await mountView(backend)
    const done = backend.state.records.find(r => r.state === 'done')
    const posts = () => backend.log.filter(e => e.method === 'POST' && e.path === '/saves').length
    // Two presses in a row on the element `button()` gives, with the gateway download held open
    // until the state in between is read; `others()` are the image's other Download buttons.
    const doublePress = async (button, others) => {
      let release = () => {}
      downloadGate.wait = new Promise(r => (release = r))
      const p0 = posts()
      const g0 = downloads.length
      try {
        const btn = button()
        btn?.click()
        btn?.click()
        await waitUntil('the save to reach the gateway download', () => downloads.length > g0)
        await settle(150)
        const during = { posts: posts() - p0, gateway: downloads.length - g0, pressed: btn ? btn.disabled : 'no button', others: others().map(b => b.disabled) }
        release()
        downloadGate.wait = null
        await waitUntil('the buttons to come back', () => button() && !button().disabled && others().every(b => !b.disabled))
        await waitUntil('the delete of the temporary file', () => backend.state.saveLog.at(-1)?.deleted)
        await settle(50)
        const after = { posts: posts() - p0, gateway: downloads.length - g0, pressed: button()?.disabled ?? 'no button', others: others().map(b => b.disabled) }
        return { during, after }
      } finally {
        release()
        downloadGate.wait = null
      }
    }
    const once = r =>
      r.during.posts === 1 && r.during.gateway === 1 && r.during.pressed === true && r.during.others.every(d => d === true) && r.after.posts === 1 && r.after.gateway === 1 && r.after.pressed === false && r.after.others.every(d => d === false)

    await waitUntil('the visible Download button, enabled', () => v.output().imgs > 0 && visibleOut() && !visibleOut().disabled)
    const r1 = await doublePress(visibleOut, outDl)
    check(
      'download: two fast presses of the output Download save once (one upload, one gateway download), with every Download button of the image disabled until the save ends',
      once(r1) && outDl().length > 0,
      `${outDl().length} output Download buttons; ${JSON.stringify(r1)}`
    )

    // The detail view's Download for the same run, with the output's buttons for the same image.
    await waitUntil('the history row', () => v.q(`[data-run-id="${done.id}"]`))
    v.q(`[data-run-id="${done.id}"]`)?.click()
    const detailDl = () => document.querySelector('[role=dialog] [data-ig="detail-download"]')
    await waitUntil('the detail Download button, enabled', () => detailDl() && !detailDl().disabled)
    const r2 = await doublePress(detailDl, outDl)
    check(
      "download: two fast presses of the detail view's Download save once, with the output's Download buttons for the same image disabled too until the save ends",
      once(r2),
      JSON.stringify(r2)
    )
    v.q('[role=dialog] [data-slot="dialog-close-button"]')?.click()
    await waitUntil('no detail view', () => !detailDl())
    check('pass D2: the view renders without errors', v.errors.length === 0, v.errors[0]?.split('\n')[0] ?? '')
    v.unmount()
  }

  // The record cannot be read (GET /runs/{id} fails) at the save. With the history item at hand
  // the name takes its date; with a history item that has no date, the run id's.
  for (const [label, stripDates] of [
    ['the history item', false],
    ['the run id', true]
  ]) {
    const backend = createFakeBackend({ mode: 'auto', autoMs: 80, newestDone: true })
    const done = backend.state.records.find(r => r.state === 'done')
    const realRest = backend.rest
    let refused = 0
    backend.rest = async (p, opts) => {
      if (String(p) === `/runs/${encodeURIComponent(done.id)}`) {
        refused++
        throw Object.assign(new Error('HTTP 500: the record cannot be read'), { statusCode: 500 })
      }
      const reply = await realRest(p, opts)
      if (stripDates && String(p).startsWith('/history') && Array.isArray(reply?.items)) for (const item of reply.items) delete item.created_at
      return reply
    }
    const v = await mountView(backend)
    await waitUntil('the visible Download button, enabled', () => v.output().imgs > 0 && visibleOut() && !visibleOut().disabled)
    const g0 = downloads.length
    const before = refused
    visibleOut()?.click()
    await waitUntil('the gateway download and the delete of its file', () => downloads.length === g0 + 1 && backend.state.saveLog.at(-1)?.deleted)
    await settle(50)
    const s = backend.state.saveLog.at(-1)
    const want = `${defaultName(done)}.png`
    check(
      `download: when the run's record cannot be read, the default name takes the run's date and time from ${label}`,
      refused > before && s?.name === want && downloads.at(-1)?.[1] === want,
      `record reads refused ${refused} (${refused - before} at the save); sent ${JSON.stringify(s?.name)}, expected ${JSON.stringify(want)}`
    )
    v.unmount()
  }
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
