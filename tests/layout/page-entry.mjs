// Browser entry of the layout test page. Bundled by shoot.mjs with esbuild together with the
// plugin under test; `harness:surface` (the real SDK surface) and `harness:plugin` are virtual
// modules the build provides, and the plugin's `@hermes/plugin-sdk` import resolves to a shim that
// re-exports globalThis.__HERMES_PLUGIN_SDK__ under the real export names, as the app's loader does.
//
// The page draws a stand-in Hermes window (title bar with any title-bar tools, a session sidebar
// with the plugins' sidebar entries, a tab strip and the main workspace zone), mounts the plugin's
// view where its route page (or host.openWorkspace) puts it, and answers ctx.rest from the fake backend.
// window.__harness exposes state and a probe that shoot.mjs drives over the DevTools protocol.
//
// URL parameters: theme=light, noWorkspace=1 (an app without host.openWorkspace), backend=auto,
// newestDone=1 (the newest saved run is a done one rather than the canned failed one).
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { jsx, jsxs } from 'react/jsx-runtime'
import { atom } from 'nanostores'
import { useStore } from '@nanostores/react'
import surface from 'harness:surface'
import { buildNamespace, Codicon, createPluginI18n, setClipboardSink, SettingsContent, Tip } from './sdk-standins.mjs'
import { createFakeBackend } from './fake-backend.mjs'

const params = new URLSearchParams(location.search)
const PLUGIN_ID = 'image-gen'
document.documentElement.classList.toggle('dark', params.get('theme') !== 'light')
// The app's applyTheme() paints the active skin as inline root variables; shoot.mjs computed them.
for (const [k, v] of Object.entries(surface.theme || {})) document.documentElement.style.setProperty(k, v)
// fresh=1: start from empty plugin storage (the layout script omits it to test persistence).
if (params.get('fresh') === '1') localStorage.clear()
// fresh=1 also empties the plugin's own IndexedDB database (its kept input images), before the
// plugin loads; without fresh=1 the database stays, as it does across a restart of the app.
const freshDatabase =
  params.get('fresh') === '1' && typeof indexedDB !== 'undefined'
    ? new Promise(resolve => {
        const r = indexedDB.deleteDatabase(`hermes.plugin.${PLUGIN_ID}`)
        r.onsuccess = r.onerror = r.onblocked = () => resolve()
      })
    : Promise.resolve()

const H = (window.__harness = {
  ready: false,
  errors: [],
  consoleErrors: [],
  stubs: [],
  notReal: [],
  downloads: [],
  toasts: [],
  clipboard: [],
  opened: [],
  navigated: [],
  contributions: []
})
window.addEventListener('error', e => H.errors.push(`error: ${e.message} at ${e.filename}:${e.lineno}`))
window.addEventListener('unhandledrejection', e => H.errors.push(`unhandled rejection: ${e.reason?.stack || e.reason}`))
const origError = console.error
console.error = (...args) => {
  H.consoleErrors.push(args.map(a => (a instanceof Error ? a.stack : String(a))).join(' ').slice(0, 600))
  origError.apply(console, args)
}
setClipboardSink(text => H.clipboard.push(text))

const backend = createFakeBackend({ mode: params.get('backend') === 'auto' ? 'auto' : 'manual', newestDone: params.get('newestDone') === '1' })
H.backend = backend

// ---------------------------------------------------------------------------------------------
// host and ctx

const $contribs = atom([])
const $workspace = atom(null) // { id, title, render, onClose, n }
const $route = atom(null)
const $toasts = atom([])
const $settings = atom(null) // null: closed; { entry }: Settings → Plugins, an entry id or the list

const toast = (message, kind = 'info') => {
  H.toasts.push({ kind, message })
  $toasts.set([...$toasts.get(), { kind, message, t: Date.now() }].slice(-3))
}

const hostImpl = {
  state: Object.fromEntries(
    ['activeSessionId', 'awaitingResponse', 'busy', 'busyBySession', 'connectionId', 'cwd', 'focusedSessionId', 'focusedSessionProfile', 'focusedStoredSessionId', 'focusedUsage', 'gateway', 'model', 'profile', 'gatewayProfile', 'viewport'].map(k => [
      k,
      atom(k === 'gateway' ? 'open' : k === 'viewport' ? { width: innerWidth, height: innerHeight, narrow: false } : k === 'busyBySession' ? {} : k.startsWith('busy') || k === 'awaitingResponse' ? false : null)
    ])
  ),
  notify: n => toast(n?.message ?? String(n), n?.kind),
  notifyError: (e, m) => toast(`${m || 'Error'}: ${e?.message || e}`, 'error'),
  navigate: path => {
    H.navigated.push(path)
    $route.set(path)
  },
  paneVisibility: () => atom(true),
  revealPane: () => {},
  undismissPane: () => {},
  onEvent: () => () => {},
  request: async m => {
    throw new Error(`host.request(${m}) is not available on the test page`)
  },
  getGateway: () => null
}
if (params.get('noWorkspace') !== '1') {
  hostImpl.openWorkspace = (id, opts) => {
    H.opened.push(id)
    const prev = $workspace.get()
    $workspace.set({ id, title: opts?.title ?? id, render: opts?.render, onClose: opts?.onClose, n: (prev?.n || 0) + 1 })
    $route.set(null)
    return () => {
      if ($workspace.get()?.id === id) $workspace.set(null)
      opts?.onClose?.()
    }
  }
}
const host = new Proxy(
  {},
  {
    get(_, key) {
      if (typeof key !== 'string') return undefined
      if (key in hostImpl) return hostImpl[key]
      if (key === 'openWorkspace') return undefined
      if (surface.hostKeys.includes(key)) {
        H.stubs.push(`host.${key}`)
        return () => undefined
      }
      H.notReal.push(`host.${key}`)
      return undefined
    }
  }
)

const ns = buildNamespace({
  exportNames: surface.exportNames,
  constants: surface.constants,
  extra: {
    host,
    captureGatewayFileDownload: () => async (storedPath, suggestedName) => {
      H.downloads.push({ storedPath, suggestedName })
      // The app's gateway download fetches the file at storedPath from the backend: here, the bytes
      // the fake backend holds for it, kept as a saved download the page can decode.
      const file = H.backend?.savedAt(storedPath)
      H.saved.push({ via: 'gateway', name: suggestedName, href: file?.data_url ?? null, path: storedPath })
      await new Promise(r => setTimeout(r, 50)) // the dialog and the write take a moment
      toast(`Saved ${suggestedName || storedPath}`)
    }
  },
  onStub: name => H.stubs.push(name)
})
globalThis.__HERMES_PLUGIN_SDK__ = ns

const PREFIX = `hermes.plugin.${PLUGIN_ID}.`
const disposers = []
const track = fn => (disposers.push(fn), fn)
const register = c => {
  H.contributions.push({ id: c.id, area: c.area })
  $contribs.set([...$contribs.get(), c])
  return track(() => $contribs.set($contribs.get().filter(x => x !== c)))
}
const ctx = {
  source: `plugin:${PLUGIN_ID}`,
  register,
  registerMany: cs => {
    const ds = cs.map(register)
    return () => ds.forEach(d => d())
  },
  registerSettingsPage: page =>
    // contrib/settings-pages.ts settingsPageContribution(): the same contribution shape.
    register({ area: 'settings.plugins', id: page.id, title: page.title, order: page.order, render: page.render, data: { children: page.children ?? [], icon: page.icon } }),
  onDispose: fn => void track(fn),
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
  rest: (path, opts) => backend.rest(path, opts),
  socket: () => track(() => {}),
  os: {
    notify: () => {},
    openExternal: async () => false,
    revealPath: async () => false,
    pickSavePath: async () => null,
    pickOpenPath: async () => null,
    writeClipboard: async text => (H.clipboard.push(text), true)
  },
  pet: { say: () => () => {}, clear: () => {}, visible: atom(false) },
  runAction: id => ({ ok: false, error: `not on the test page: ${id}` }),
  listActions: () => [],
  preview: { executeJavaScript: async () => undefined },
  // Same key layout as the app: localStorage under hermes.plugin.<id>.<key>, JSON values.
  storage: {
    get: (k, fallback) => {
      const raw = localStorage.getItem(PREFIX + k)
      if (raw === null) return fallback
      try {
        return JSON.parse(raw)
      } catch {
        return fallback
      }
    },
    set: (k, v) => localStorage.setItem(PREFIX + k, JSON.stringify(v)),
    remove: k => localStorage.removeItem(PREFIX + k)
  },
  files: new Proxy({}, { get: (_, k) => async () => ({ ok: false, error: `ctx.files.${String(k)} not on the test page` }) }),
  i18n: createPluginI18n(PLUGIN_ID)
}

// ---------------------------------------------------------------------------------------------
// the stand-in Hermes window

class Boundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(error) {
    return { error }
  }
  componentDidCatch(error) {
    H.errors.push(`render: ${error?.stack || error}`)
  }
  render() {
    if (this.state.error) {
      return jsx('div', { className: 'p-4 text-xs text-destructive', 'data-harness-error': '', children: `The view threw: ${this.state.error.message}` })
    }
    return this.props.children
  }
}

const toolAreas = surface.titlebarToolAreas
function Titlebar() {
  const contribs = useStore($contribs)
  const tools = contribs.filter(c => toolAreas.includes(c.area) && c.data)
  return jsxs('div', {
    className: 'flex h-9 shrink-0 items-center gap-2 border-b border-(--ui-stroke-tertiary) bg-(--ui-bg-chrome) px-3',
    'data-harness-titlebar': '',
    children: [
      jsxs('div', { className: 'flex gap-1.5', children: ['#ff5f57', '#febc2e', '#28c840'].map(c => jsx('span', { className: 'size-3 rounded-full', style: { background: c } }, c)) }),
      jsx('div', { className: 'ml-3 text-xs font-medium text-(--ui-text-secondary)', children: 'Hermes' }),
      jsx('div', { className: 'flex-1' }),
      ...tools.map(c =>
        jsx(
          Tip,
          {
            label: c.data.label,
            children: jsx('button', {
              type: 'button',
              'aria-label': c.data.label,
              'data-harness-tool': c.data.id,
              className: 'inline-grid size-7 place-items-center rounded-[4px] text-(--ui-text-secondary) hover:bg-(--ui-control-hover-background)',
              onClick: () => c.data.onSelect?.(),
              children: c.data.icon
            })
          },
          c.id
        )
      ),
      jsx('button', {
        type: 'button',
        'aria-label': 'Settings',
        'data-harness-settings': '',
        className: 'inline-grid size-7 place-items-center rounded-[4px] text-(--ui-text-tertiary) hover:bg-(--ui-control-hover-background)',
        onClick: () => $settings.set($settings.get() ? null : { entry: null }),
        children: jsx(Codicon, { name: 'settings-gear' })
      })
    ]
  })
}

// Settings → Plugins, shown beside the workspace so a change shows in the open tab at the same
// time. The entry list copies PluginSettingsOverview's rows (app/settings/plugin-settings.tsx), and
// a page renders inside SettingsContent as PluginSettingsPane does.
function SettingsArea() {
  const settings = useStore($settings)
  const contribs = useStore($contribs)
  if (!settings) return null
  const entries = contribs.filter(c => c.area === 'settings.plugins' && c.title && typeof c.render === 'function')
  const entry = settings.entry ? entries.find(c => c.id === settings.entry) : null
  return jsxs('aside', {
    // Inline width: the page's CSS has only the app's own classes, and the app has no w-[34rem].
    className: 'flex shrink-0 flex-col border-l border-(--ui-stroke-tertiary) bg-(--ui-bg-editor)',
    style: { width: '34rem' },
    'data-harness-settings-area': '',
    children: [
      jsx('div', {
        className: 'flex h-8 shrink-0 items-center gap-1.5 border-b border-(--ui-stroke-tertiary) px-3 text-xs text-(--ui-text-secondary)',
        children: ['Settings', ' › ', 'Plugins', entry ? ` › ${entry.title}` : ''].join('')
      }),
      entry
        ? jsx(SettingsContent, { children: jsx(Boundary, { children: jsx(entry.render, {}) }, entry.id) })
        : jsx(SettingsContent, {
            children: jsx('div', {
              className: 'mt-2 grid overflow-hidden rounded-lg border border-(--ui-stroke-tertiary)',
              children: entries.map(c =>
                jsxs(
                  'button',
                  {
                    type: 'button',
                    className:
                      'flex min-h-11 items-center gap-3 border-b border-(--ui-stroke-tertiary) px-3 text-left transition-colors last:border-b-0 hover:bg-(--chrome-action-hover)',
                    'data-testid': `plugin-settings-row-desktop:${c.id}`,
                    onClick: () => $settings.set({ entry: c.id }),
                    children: [
                      jsx(Codicon, { name: c.data?.icon ?? 'plug', className: 'size-4 shrink-0 text-(--ui-text-tertiary)' }, 'i'),
                      jsx('span', { className: 'min-w-0 flex-1 truncate text-[length:var(--conversation-text-font-size)]', children: c.title }, 't'),
                      jsx(Codicon, { name: 'chevron-right', size: '0.8rem', className: 'text-(--ui-text-tertiary)' }, 'c')
                    ]
                  },
                  c.id
                )
              )
            })
          })
    ]
  })
}

// The app's sidebar: its own rows, then one row per `sidebar.nav` contribution, which navigates to
// the row's path and lights up while that page is open (app/chat/sidebar/index.tsx).
function Sidebar() {
  const rows = ['Character sheet ideas', 'Fix the cron job', 'Weekly summary', 'Image prompt drafts']
  const contribs = useStore($contribs)
  const route = useStore($route)
  const nav = contribs.filter(c => c.area === surface.constants.SIDEBAR_NAV_AREA && c.data?.path?.startsWith('/') && c.data?.label)
  return jsxs('aside', {
    className: 'flex w-56 shrink-0 flex-col gap-0.5 border-r border-(--ui-stroke-tertiary) bg-(--ui-bg-sidebar) p-2 text-xs',
    children: [
      ...nav.map(c =>
        jsxs(
          'button',
          {
            type: 'button',
            'data-harness-nav': c.data.path,
            className: `flex items-center gap-2 rounded-[4px] px-2 py-1 text-left ${route === c.data.path ? 'bg-(--ui-row-hover-background) text-(--ui-text-primary)' : 'text-(--ui-text-secondary)'} hover:bg-(--ui-control-hover-background)`,
            onClick: () => hostImpl.navigate(c.data.path),
            children: [jsx(Codicon, { name: c.data.codicon || 'plug' }, 'i'), jsx('span', { children: c.data.label }, 'l')]
          },
          c.id
        )
      ),
      jsx('div', { className: 'px-2 py-1 text-[0.6875rem] text-(--ui-text-tertiary)', children: 'Sessions' }),
      ...rows.map((r, i) => jsx('div', { className: 'truncate rounded-[4px] px-2 py-1 text-(--ui-text-secondary)', children: r }, i))
    ]
  })
}

function Workspace() {
  const ws = useStore($workspace)
  const route = useStore($route)
  const contribs = useStore($contribs)
  const page = route ? contribs.find(c => c.area === surface.constants.ROUTES_AREA && c.data?.path === route) : null
  const tab = (label, active, key) =>
    jsx(
      'div',
      {
        'data-harness-tab': label,
        className: `flex h-full items-center gap-1.5 border-r border-(--ui-stroke-tertiary) px-3 text-xs ${active ? 'bg-(--ui-bg-editor) text-(--ui-text-primary)' : 'text-(--ui-text-tertiary)'}`,
        children: label
      },
      key
    )
  const content = ws?.render ? ws.render() : page?.render ? page.render() : null
  return jsxs('main', {
    className: 'flex min-w-0 flex-1 flex-col',
    children: [
      jsxs('div', {
        className: 'flex h-8 shrink-0 items-stretch border-b border-(--ui-stroke-tertiary) bg-(--ui-bg-chrome)',
        children: [tab('Weekly summary', !content, 'chat'), ws ? tab(ws.title, true, 'ws') : page ? tab(`page ${route}`, true, 'page') : null]
      }),
      jsx('div', {
        className: 'relative min-h-0 flex-1 bg-(--ui-bg-editor)',
        'data-harness-workspace': '',
        children: content
          ? jsx(Boundary, { children: content }, ws ? `ws-${ws.id}` : `page-${route}`)
          : jsx('div', { className: 'grid h-full place-items-center text-xs text-(--ui-text-tertiary)', children: 'chat session' })
      })
    ]
  })
}

function Toasts() {
  const toasts = useStore($toasts)
  return jsx('div', {
    className: 'pointer-events-none fixed bottom-3 right-3 z-[200] flex flex-col gap-1',
    children: toasts.map((t, i) => jsx('div', { className: 'rounded-[4px] bg-popover px-3 py-1.5 text-xs shadow-md', children: t.message }, i))
  })
}

function Shell() {
  return jsxs('div', {
    className: 'flex h-screen flex-col overflow-hidden bg-background text-foreground',
    style: { fontFamily: 'var(--dt-font-sans)' },
    children: [jsx(Titlebar, {}), jsxs('div', { className: 'flex min-h-0 flex-1', children: [jsx(Sidebar, {}), jsx(Workspace, {}), jsx(SettingsArea, {})] }), jsx(Toasts, {})]
  })
}

// ---------------------------------------------------------------------------------------------
// probe: finds sections and controls on the current page, fresh at every call

const KEYS = [
  ['api', /\bapi\b/i],
  ['quota', /quota|limit/i],
  ['history', /history/i],
  ['prompt', /prompt/i],
  ['output', /output|result|latest/i],
  ['inputs', /input/i]
]
const classify = label => (label ? KEYS.find(([, re]) => re.test(label))?.[0] ?? null : null)
const wsRoot = () => document.querySelector('[data-harness-workspace]')
const inDialog = el => Boolean(el.closest('[role=dialog],[data-slot=dialog-overlay]'))
const labelOf = el =>
  el.getAttribute('data-tip') ||
  el.getAttribute('aria-label') ||
  el.getAttribute('title') ||
  el.closest('[data-tooltip-root]')?.querySelector('[data-tooltip-content]')?.textContent ||
  ''
const iconish = el => (el.matches('.codicon,svg,[data-codicon]') || el.querySelector('.codicon,svg,[data-codicon]')) && (el.textContent || '').trim().length <= 2
const rectOf = el => {
  const r = el.getBoundingClientRect()
  return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
}

function findSections() {
  const root = wsRoot()
  if (!root) return { how: 'none', list: [] }
  const explicit = [...root.querySelectorAll('[data-section]')].filter(el => !inDialog(el))
  let list
  let how
  if (explicit.length >= 2) {
    how = 'data-section'
    list = explicit.map(el => ({ key: classify(el.getAttribute('data-section')) || el.getAttribute('data-section'), el, header: el.querySelector('header') || el.firstElementChild || el }))
  } else {
    how = 'tooltip labels'
    const best = new Map()
    for (const el of root.querySelectorAll('[data-tip],[aria-label],[title],[data-tooltip-trigger]')) {
      if (inDialog(el) || !iconish(el)) continue
      const label = labelOf(el)
      const key = classify(label)
      if (!key) continue
      const prev = best.get(key)
      if (!prev || label.length < prev.label.length) best.set(key, { key, label, header: el })
    }
    const headers = [...best.values()]
    list = headers.map(h => {
      let el = h.header
      while (el.parentElement && el.parentElement !== root && !headers.some(o => o !== h && el.parentElement.contains(o.header))) el = el.parentElement
      return { ...h, el }
    })
  }
  const withRect = list.map(s => ({ ...s, rect: rectOf(s.el) }))
  withRect.sort((a, b) => (Math.abs(a.rect.y - b.rect.y) > 8 ? a.rect.y - b.rect.y : a.rect.x - b.rect.x))
  return { how, list: withRect }
}
const sectionEl = key => findSections().list.find(s => s.key === key)

const RESIZE_CURSORS = /^(ns|ew|nwse|nesw|row|col|se|s|e|n|w|sw|ne|nw)-resize$/
function ownEls(sec, selector) {
  // elements inside this section and not inside a nested section
  return [...sec.el.querySelectorAll(selector)].filter(el => !inDialog(el))
}
function firstMatch(sec, tests) {
  for (const t of tests) {
    const found = t()
    if (found) return found
  }
  return null
}
const controls = {
  collapse: sec =>
    firstMatch(sec, [
      () => ownEls(sec, '[data-ig="collapse"],[data-collapse]')[0],
      () => ownEls(sec, 'button[aria-expanded],[role=button][aria-expanded]')[0],
      () => ownEls(sec, 'button,[role=button]').find(b => /collapse|expand|fold|toggle|minimi[sz]e|hide|show/i.test(labelOf(b))),
      () => ownEls(sec, '[data-disclosure]')[0]?.closest('button,[role=button]'),
      () => (sec.header?.closest('button') || sec.header?.querySelector?.('button')) ?? null
    ]),
  drag: sec =>
    firstMatch(sec, [
      () => ownEls(sec, '[data-ig="drag"],[data-drag-handle]')[0],
      () => ownEls(sec, '[draggable="true"]')[0],
      () => ownEls(sec, 'button,[role=button],span,div').find(b => /\b(move|drag|reorder|grip)/i.test(labelOf(b))),
      () => ownEls(sec, '.codicon-gripper,.codicon-grabber,.codicon-move')[0]
    ]),
  resize: sec =>
    firstMatch(sec, [
      () => ownEls(sec, '[data-ig="resize"],[data-resize-handle]')[0],
      () => ownEls(sec, '[role=separator]')[0],
      () => ownEls(sec, '*').find(el => RESIZE_CURSORS.test(getComputedStyle(el).cursor) && el.getBoundingClientRect().width > 0)
    ])
}

function centerOf(el, opts = {}) {
  if (opts.scroll !== false) el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  const r = el.getBoundingClientRect()
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) }
}
const describe = el => (el ? `${el.tagName.toLowerCase()}${el.getAttribute('data-ig') ? `[data-ig=${el.getAttribute('data-ig')}]` : ''}${labelOf(el) ? ` "${labelOf(el).slice(0, 40)}"` : ''}` : null)

function findGenerate() {
  const root = wsRoot()
  return (
    root?.querySelector('[data-ig="generate"]') ||
    [...(root?.querySelectorAll('button') || [])].find(b => !inDialog(b) && /generat/i.test(`${b.textContent} ${labelOf(b)}`))
  )
}

H.probe = {
  sections: () => {
    const { how, list } = findSections()
    return {
      how,
      list: list.map(s => ({
        key: s.key,
        rect: s.rect,
        headerH: Math.round((s.header?.closest?.('header') || s.header).getBoundingClientRect().height),
        collapsedAttr: s.el.getAttribute('data-collapsed'),
        controls: Object.fromEntries(Object.keys(controls).map(k => [k, describe(controls[k](s))]))
      }))
    }
  },
  // Center of a control, scrolled into view first; null when it cannot be found.
  point: (kind, key) => {
    const sec = key ? sectionEl(key) : null
    if (key && !sec) return null
    if (kind in controls) {
      const el = controls[kind](sec)
      if (el) return { ...centerOf(el), how: describe(el) }
      if (kind === 'resize' && getComputedStyle(sec.el).resize !== 'none') {
        sec.el.scrollIntoView({ block: 'nearest' })
        const r = sec.el.getBoundingClientRect()
        return { x: Math.round(r.right - 4), y: Math.round(r.bottom - 4), how: 'CSS resize corner' }
      }
      if (kind === 'drag') {
        // A spot on the header row that is not a button.
        const head = sec.header?.closest?.('header') || sec.el.firstElementChild
        const r = head.getBoundingClientRect()
        for (let f = 0.5; f < 0.95; f += 0.1) {
          const x = r.left + r.width * f
          const y = r.top + r.height / 2
          const hit = document.elementFromPoint(x, y)
          if (hit && sec.el.contains(hit) && !hit.closest('button,a,input,textarea,select')) return { x: Math.round(x), y: Math.round(y), how: 'header row' }
        }
      }
      return null
    }
    if (kind === 'section') return { ...centerOf(sec.el, { scroll: false }), rect: rectOf(sec.el) }
    if (kind === 'textarea') {
      const el = (sec || sectionEl('prompt'))?.el.querySelector('textarea')
      return el ? centerOf(el) : null
    }
    if (kind === 'generate') {
      const el = findGenerate()
      return el ? { ...centerOf(el), disabled: el.disabled || el.getAttribute('aria-disabled') === 'true' } : null
    }
    if (kind === 'historyItem') {
      const hist = sectionEl('history')
      if (!hist) return null
      const items = [...hist.el.querySelectorAll('[data-ig="history-item"],button,[role=button]')].filter(b => !inDialog(b) && b.querySelector('img'))
      return items[0] ? centerOf(items[0]) : null
    }
    return null
  },
  fileInput: () => {
    const inputs = sectionEl('inputs')
    return (inputs?.el || wsRoot())?.querySelector('input[type=file]') || null
  },
  dropTarget: () => {
    const inputs = sectionEl('inputs')
    return inputs?.el.querySelector('[data-ig="input-drop"]') || inputs?.el.querySelector('input[type=file]')?.parentElement || null
  },
  generateInfo: () => {
    const el = findGenerate()
    return el ? { text: el.textContent.trim(), disabled: el.disabled || el.getAttribute('aria-disabled') === 'true' } : null
  },
  sectionText: key => sectionEl(key)?.el.innerText ?? null,
  images: key => {
    const sec = sectionEl(key)
    if (!sec) return null
    return [...sec.el.querySelectorAll('img')].map(img => ({ src: img.src.slice(0, 30), complete: img.complete && img.naturalWidth > 0, rect: rectOf(img) }))
  },
  ring: () => {
    const sec = sectionEl('quota')
    if (!sec) return null
    return { circles: sec.el.querySelectorAll('svg circle').length, text: sec.el.innerText.trim(), rect: rectOf(sec.el) }
  },
  dialog: () => {
    const d = document.querySelector('[role=dialog]')
    if (!d) return null
    // Content wider than the dialog: how far any descendant reaches past the dialog's left or right
    // edge, and the worst offenders. Element boxes are measured whether or not an ancestor clips or
    // scrolls them, so content cut off by the dialog's body counts; text inside a log box that
    // scrolls is not an element and so does not count.
    const box = d.getBoundingClientRect()
    let overflowX = 0
    let overflowLeft = 0
    const offenders = []
    for (const el of d.querySelectorAll('*')) {
      const r = el.getBoundingClientRect()
      if (!r.width && !r.height) continue
      const right = Math.round(r.right - box.right)
      const left = Math.round(box.left - r.left)
      overflowX = Math.max(overflowX, right)
      overflowLeft = Math.max(overflowLeft, left)
      if (right > 4 || left > 4) offenders.push({ el: `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`, right, left })
    }
    offenders.sort((a, b) => Math.max(b.right, b.left) - Math.max(a.right, a.left))
    const detail = d.querySelector('[data-ig="history-detail"]')
    const widths = { viewport: window.innerWidth, dialog: Math.round(box.width), body: d.firstElementChild ? Math.round(d.firstElementChild.getBoundingClientRect().width) : null, detail: detail ? Math.round(detail.getBoundingClientRect().width) : null }
    return { text: d.innerText.slice(0, 20000), imgs: [...d.querySelectorAll('img')].filter(i => i.complete && i.naturalWidth > 0).length, rect: rectOf(d), overflowX, overflowLeft, offenders: offenders.slice(0, 5), widths }
  },
  scroller: () => {
    // The scroll box that holds the view, if its content is taller than the box.
    const root = wsRoot()
    const boxes = [root, ...root.querySelectorAll('*')].filter(
      el => !inDialog(el) && el.clientHeight >= root.clientHeight * 0.5 && el.scrollHeight > el.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)
    )
    const box = boxes[0]
    return box ? { scrollTop: box.scrollTop, scrollHeight: box.scrollHeight, clientHeight: box.clientHeight } : null
  },
  // Back to the top of the view's own scroll box; inner boxes (a log) keep their position.
  scrollTop: () => {
    const root = wsRoot()
    for (const el of [root, ...root.querySelectorAll('*')]) {
      if (el.scrollTop && !inDialog(el) && el.clientHeight >= root.clientHeight * 0.5) el.scrollTop = 0
    }
  },
  // To the end of the view's own scroll box.
  scrollEnd: () => {
    const root = wsRoot()
    for (const el of [root, ...root.querySelectorAll('*')]) {
      if (!inDialog(el) && el.clientHeight >= root.clientHeight * 0.5 && el.scrollHeight > el.clientHeight + 1) el.scrollTop = el.scrollHeight
    }
  },
  // Section bars: the mode on the view's root, the tab toggle, and per section its bar (header),
  // whether the bar is visible and takes space, the name it shows and where the content starts.
  bars: () => {
    const root = wsRoot()
    const view = root?.querySelector('[data-bars]')
    const toggle = root?.querySelector('[data-ig=\"bars-toggle\"]')
    return {
      mode: view?.getAttribute('data-bars') ?? null,
      toggle: toggle ? { rect: rectOf(toggle), label: labelOf(toggle), pressed: toggle.getAttribute('aria-pressed') } : null,
      sections: findSections().list.map(s => {
        const head = s.el.querySelector(':scope > header')
        const body = s.el.querySelector(':scope > .ig-body')
        const cs = head ? getComputedStyle(head) : null
        return {
          key: s.key,
          rect: s.rect,
          collapsed: s.el.getAttribute('data-collapsed') === 'true',
          head: head ? rectOf(head) : null,
          headVisible: Boolean(cs && cs.visibility === 'visible' && cs.display !== 'none' && Number(cs.opacity) > 0.5),
          headInFlow: Boolean(cs && cs.position !== 'absolute' && cs.position !== 'fixed'),
          name: s.el.querySelector('[data-ig=\"section-name\"]')?.textContent ?? null,
          nameVisible: (() => {
            const n = s.el.querySelector('[data-ig=\"section-name\"]')
            return Boolean(n && n.getBoundingClientRect().width > 0 && getComputedStyle(n).visibility === 'visible')
          })(),
          bodyTop: body ? Math.round(body.getBoundingClientRect().top - s.el.getBoundingClientRect().top) : null
        }
      })
    }
  },
  // Center of an element inside a section's bar, by data-ig name, without scrolling.
  inHead: (key, ig) => {
    const sec = sectionEl(key)
    const el = sec?.el.querySelector(`:scope > header [data-ig=\"${ig}\"]`)
    return el ? { ...centerOf(el, { scroll: false }), how: describe(el) } : null
  },
  settingsSwitch: () => {
    const area = document.querySelector('[data-harness-settings-area]')
    const sw = area?.querySelector('[role=switch]')
    return sw ? { ...centerOf(sw, { scroll: false }), checked: sw.getAttribute('aria-checked'), label: sw.getAttribute('aria-label') } : null
  },
  // The history list: run ids in order, and the Show more button under it (center, scrolled into
  // view inside the section) or null.
  history: () => {
    const sec = sectionEl('history')
    if (!sec) return null
    const ids = [...sec.el.querySelectorAll('[data-ig="history-item"]')].map(b => b.getAttribute('data-run-id'))
    const more = sec.el.querySelector('[data-ig="history-more"]')
    return {
      ids,
      more: more ? { ...centerOf(more), text: more.textContent.trim(), disabled: more.disabled, rect: rectOf(more) } : null,
      rect: rectOf(sec.el)
    }
  },
  // The output section: its text, loaded images, the failure block and the download button.
  output: () => {
    const sec = sectionEl('output')
    if (!sec) return null
    const failure = sec.el.querySelector('[data-ig="output-failure"]')
    return {
      text: sec.el.querySelector('.ig-body')?.innerText ?? '',
      imgs: [...sec.el.querySelectorAll('img')].filter(i => i.complete && i.naturalWidth > 0).length,
      failure: failure ? { text: failure.innerText, color: getComputedStyle(failure).color, rect: rectOf(failure) } : null,
      download: Boolean(sec.el.querySelector('[data-ig="output-download"]'))
    }
  }
}

H.openViaNav = () => {
  const nav = $contribs.get().find(c => c.area === surface.constants.SIDEBAR_NAV_AREA && c.data?.path)
  if (!nav) throw new Error('no sidebar entry registered')
  hostImpl.navigate(nav.data.path)
}
H.openViaPalette = () => {
  const cmd = $contribs.get().find(c => c.area === surface.constants.PALETTE_AREA && c.data?.run)
  if (!cmd) throw new Error('no palette command registered')
  cmd.data.run()
}
H.workspace = () => {
  const ws = $workspace.get()
  return ws ? { id: ws.id, title: ws.title, n: ws.n } : $route.get() ? { route: $route.get() } : null
}
// Fallback when the view has no file input: drop files on the empty input tile, as a user would.
H.dropFiles = async files => {
  const target = H.probe.dropTarget()
  if (!target) return 'no drop target'
  const dt = new DataTransfer()
  for (const f of files) {
    const blob = await (await fetch(f.dataUrl)).blob()
    dt.items.add(new File([blob], f.name, { type: blob.type }))
  }
  for (const type of ['dragenter', 'dragover', 'drop']) target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }))
  return 'dropped'
}

// Downloads the view starts itself: a gateway download of a file the backend holds (recorded by
// the SDK stand-in above) or, as the fallback, a click on a link with a download name. The page
// records the name and the bytes' address and cancels the click, so no file is written.
H.saved = []
document.addEventListener(
  'click',
  e => {
    const a = e.target?.closest?.('a[download]')
    if (!a) return
    e.preventDefault()
    H.saved.push({ via: 'link', name: a.getAttribute('download'), href: a.href })
  },
  true
)
// The bytes of saved download `i` (negative counts from the end): how it was saved, type, size,
// pixel size and the RGBA of the pixel at x, y after decoding.
H.decodeSaved = async (i, x = 0, y = 0) => {
  const s = H.saved.at(i)
  if (!s || !s.href) return s ? { via: s.via, name: s.name, type: null, bytes: 0, head: [], width: 0, height: 0, pixel: [] } : null
  const blob = await (await fetch(s.href)).blob()
  const head = [...new Uint8Array(await blob.slice(0, 12).arrayBuffer())]
  const bmp = await createImageBitmap(blob)
  const c = new OffscreenCanvas(bmp.width, bmp.height)
  const g = c.getContext('2d')
  g.drawImage(bmp, 0, 0)
  return { via: s.via, name: s.name, type: blob.type, bytes: blob.size, head, width: bmp.width, height: bmp.height, pixel: [...g.getImageData(x, y, 1, 1).data] }
}

// ---------------------------------------------------------------------------------------------

createRoot(document.getElementById('root')).render(jsx(Shell, {}))
;(async () => {
  try {
    // Imported only now, after the SDK namespace is installed, as the app's loader does.
    await freshDatabase
    const { default: plugin } = await import('harness:plugin')
    if (!plugin || typeof plugin.register !== 'function') throw new Error('the plugin has no valid default HermesPlugin export')
    H.pluginId = plugin.id
    plugin.register(ctx)
    H.ready = true
  } catch (e) {
    H.errors.push(`load: ${e?.stack || e}`)
    H.ready = 'failed'
  }
})()
