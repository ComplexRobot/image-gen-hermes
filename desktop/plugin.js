// image-gen — desktop half. Plain ESM, no build step: it imports only @hermes/plugin-sdk, react and
// react/jsx-runtime, and writes its UI with jsx() calls.
//
// The "Image Gen" view is a full page at /image-gen in the routes area, opened from its row in the
// app's left sidebar (the sidebar.nav area) and from a ⌘K palette command.
//
// Every route, field and value comes from the plan's "Constraints, Shared contract":
//   POST /runs, GET /runs/{id}, GET /history?limit=&before=, GET /runs/{id}/files/{name}, GET /quota
// under /api/plugins/image-gen, reached with ctx.rest. Images arrive as data URLs from the backend,
// downloads go through captureGatewayFileDownload() with the stored path on the backend.
//
// Nothing touches the DOM, storage or the network at module load. register() reads ctx.storage, adds
// the stylesheet and wires the contributions; the components do the rest.
//
// ctx.storage keys: `layout` (section order, collapsed flags and sizes), `prefs` (`hideBars`, the
// Hide section bars setting), `pendingRun` (the run that is waiting, so a reloaded plugin resumes
// polling it) and `form` (the prompt and the shape, quality and background pickers). The input
// images are kept in the browser's IndexedDB, in a database named hermes.plugin.image-gen.

import {
  Button,
  captureGatewayFileDownload,
  Codicon,
  CopyButton,
  Dialog,
  DialogContent,
  DialogTitle,
  DisclosureCaret,
  GlyphSpinner,
  host,
  icons,
  LogView,
  PALETTE_AREA,
  ROUTES_AREA,
  SegmentedControl,
  Textarea,
  Tip,
  ToggleRow
} from '@hermes/plugin-sdk'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
// The sidebar row and the shape picker, imported on their own line.
import { SIDEBAR_NAV_AREA, Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@hermes/plugin-sdk'

const ID = 'image-gen'
const TITLE = 'Image Gen'
const ROUTE_PATH = '/image-gen'

const STORAGE_LAYOUT = 'layout'
const STORAGE_PENDING = 'pendingRun'
const STORAGE_PREFS = 'prefs'
const STORAGE_FORM = 'form'

// The sidebar row's codicon, also the settings page's icon.
const PLUGIN_ICON = 'symbol-color'
const HIDE_BARS_LABEL = 'Hide section bars'
const SHOW_BARS_LABEL = 'Show section bars'
const HIDE_BARS_DESCRIPTION =
  "Removes the bar at the top of each Image Gen section, so its content starts at the top; the section's icon and controls show in its top-right corner while the pointer is over it."
const DEFAULT_PREFS = { hideBars: false }

const RUN_ID = /^\d{8}-\d{6}-[0-9a-f]{8}$/
const POLL_MS = 1000
const POLL_GIVE_UP_MS = 15 * 60 * 1000
const POST_TIMEOUT_MS = 120000
const READ_TIMEOUT_MS = 30000
const MAX_LOG_ENTRIES = 3000
const HISTORY_PAGE = 20

const MAX_INPUTS = 16
const MAX_INPUT_BYTES = 25 * 1024 * 1024
const INPUT_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

const MIN_W = 200
const MIN_H = 60
const MAX_SIZE = 4000

// Section order is the default arrangement. `basis` is the default width the wrapping grid starts
// from; `height` is the default body height (null: as tall as the content).
const SECTIONS = [
  { id: 'prompt', icon: 'edit', label: 'Prompt', basis: 440, height: null },
  { id: 'inputs', icon: 'files', label: 'Input images', basis: 440, height: null },
  { id: 'output', icon: 'file-media', label: 'Latest output', basis: 440, height: 380 },
  { id: 'api', icon: 'output', label: 'API output', basis: 440, height: 280 },
  { id: 'quota', icon: 'dashboard', label: 'Image quota', basis: 200, height: null },
  { id: 'history', icon: 'history', label: 'History', basis: 440, height: 320 }
]
const SECTION_IDS = SECTIONS.map(s => s.id)
const SECTION_BY_ID = Object.fromEntries(SECTIONS.map(s => [s.id, s]))

// The shapes: the fifteen ratios the endpoint produced from the suggested sentence in the live test
// (planning/tab-round-2/report-aspect.md). Each id is the ratio itself. The backend still takes the
// round-1 names as aliases, and an old record or stored form shows them as their ratios.
const ASPECT_GROUPS = [
  { label: 'Square', ids: ['1:1'] },
  { label: 'Landscape', ids: ['5:4', '4:3', '3:2', '16:10', '16:9', '2:1', '21:9', '3:1'] },
  { label: 'Portrait', ids: ['4:5', '3:4', '2:3', '9:16', '1:2', '1:3'] }
]
const ASPECT_IDS = ASPECT_GROUPS.flatMap(group => group.ids)
const ASPECT_ALIASES = { square: '1:1', portrait: '2:3', landscape: '3:2' }
const QUALITIES = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' }
]
const BACKGROUNDS = [
  { id: 'opaque', label: 'Opaque' },
  { id: 'transparent', label: 'Transparent' }
]

// A ratio id, or an old name as its ratio; null for anything else.
function knownAspect(value) {
  const id = Object.hasOwn(ASPECT_ALIASES, value) ? ASPECT_ALIASES[value] : value

  return ASPECT_IDS.includes(id) ? id : null
}

// Suggested only. The app shows the sentence with a copy button and never writes it into the prompt.
// The wording is the one that produced every ratio in the live test.
function aspectSentence(id) {
  const [w, h] = String(id).split(':').map(Number)
  const canvas = w === h ? 'square' : w > h ? 'wide landscape (horizontal)' : 'tall portrait (vertical)'

  return `Aspect ratio: ${id}, ${canvas} canvas.`
}

const ASPECT_WARNING =
  'The ChatGPT backend may ignore this setting and pick the shape from the prompt. Copy the sentence below into your prompt to ask for this shape.'
const QUALITY_WARNING = 'The ChatGPT backend may ignore this setting and pick the quality itself.'

const DEFAULT_FORM = { prompt: '', aspect: '1:1', quality: 'high', background: 'opaque' }

// --- a tiny store (React's useSyncExternalStore, no SDK state needed) -------------------------------

function createStore(initial) {
  let value = initial
  const listeners = new Set()

  return {
    get: () => value,
    set(next) {
      value = typeof next === 'function' ? next(value) : next

      for (const listener of [...listeners]) {
        listener()
      }
    },
    subscribe(listener) {
      listeners.add(listener)

      return () => listeners.delete(listener)
    }
  }
}

const useStore = store => useSyncExternalStore(store.subscribe, store.get, store.get)

const S = {
  layout: createStore(defaultLayout()),
  // Shared by the tab and the settings page, so a change in one shows at once in the other.
  prefs: createStore({ ...DEFAULT_PREFS }),
  form: createStore({ ...DEFAULT_FORM }),
  inputs: createStore([]),
  // phase: idle | posting | running | done | failed
  run: createStore({ phase: 'idle' }),
  log: createStore([]),
  latest: createStore({}),
  quota: createStore({ loaded: false, value: {} }),
  history: createStore({ loaded: false, loading: false, loadingMore: false, items: [], nextBefore: null, error: null, moreError: null }),
  detail: createStore(null)
}

const runtime = { ctx: null, cancelPoll: null, keySeq: 0, latestTried: false, historySeq: 0 }

function resetState() {
  S.layout.set(defaultLayout())
  S.prefs.set({ ...DEFAULT_PREFS })
  S.form.set({ ...DEFAULT_FORM })
  S.inputs.set([])
  S.run.set({ phase: 'idle' })
  S.log.set([])
  S.latest.set({})
  S.quota.set({ loaded: false, value: {} })
  S.history.set({ loaded: false, loading: false, loadingMore: false, items: [], nextBefore: null, error: null, moreError: null })
  S.detail.set(null)
  runtime.latestTried = false
}

const nextKey = () => `k${++runtime.keySeq}`

// --- small helpers ------------------------------------------------------------------------------------

const cx = (...parts) => parts.filter(Boolean).join(' ')
const pad = n => String(n).padStart(2, '0')
const enc = value => encodeURIComponent(String(value))

function clock(ms) {
  const d = new Date(ms)

  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function hourMinute(ms) {
  const d = new Date(ms)

  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// ISO 8601 text, Unix seconds or Unix milliseconds -> milliseconds, or null.
function parseTime(value) {
  if (value === null || value === undefined || value === '') {
    return null
  }

  if (typeof value === 'number' || /^\d+(\.\d+)?$/.test(String(value))) {
    const n = Number(value)

    return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : null
  }

  const t = Date.parse(String(value))

  return Number.isFinite(t) ? t : null
}

const finiteOrNull = value => (value === null || value === undefined || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null)

// JSON in Python's json.dumps spacing (`, ` and `: `), the form the plan's API output lines use.
function pyJson(value) {
  if (value === null || value === undefined) {
    return 'null'
  }

  if (Array.isArray(value)) {
    return `[${value.map(pyJson).join(', ')}]`
  }

  if (typeof value === 'object') {
    return `{${Object.entries(value)
      .map(([k, v]) => `${JSON.stringify(k)}: ${pyJson(v)}`)
      .join(', ')}}`
  }

  return JSON.stringify(value)
}

const prettyJson = value => (value === null || value === undefined ? 'null' : JSON.stringify(value, null, 1))

function sizeText(value) {
  if (typeof value === 'string' && value) {
    return value
  }

  if (Array.isArray(value) && value.length === 2) {
    return `${value[0]}x${value[1]}`
  }

  if (value && typeof value === 'object' && value.width && value.height) {
    return `${value.width}x${value.height}`
  }

  return null
}

function bytesText(n) {
  const b = Number(n)

  if (!Number.isFinite(b)) {
    return ''
  }

  if (b >= 1024 * 1024) {
    return `${(b / (1024 * 1024)).toFixed(1)} MB`
  }

  return b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`
}

const inputsText = n => `${n} ${n === 1 ? 'input' : 'inputs'}`

function shortPrompt(text, cap = 28) {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim()

  return one.length > cap ? `${one.slice(0, cap).trimEnd()}…` : one
}

function untilText(ms) {
  const minutes = Math.floor(ms / 60000)

  if (minutes < 1) {
    return 'under 1 min'
  }

  const h = Math.floor(minutes / 60)
  const m = minutes % 60

  return h > 0 ? `${h} h ${m} min` : `${m} min`
}

// ctx.rest rejects with `<status>: <body>` (sometimes behind an IPC prefix). Pull out the status and
// the contract's `error` text (or FastAPI's `detail`).
function errorInfo(error) {
  const statusProp = Number(error?.status)
  const message = String(error?.message ?? error ?? '')
  const match = message.match(/\b([1-5]\d\d):\s*([\s\S]*)$/)
  let status = Number.isInteger(statusProp) && statusProp >= 100 ? statusProp : null
  let text = message

  if (match) {
    status = status ?? Number(match[1])
    text = match[2].trim()
  }

  try {
    const body = JSON.parse(text)
    const picked = body?.error ?? body?.detail

    if (picked !== undefined && picked !== null) {
      text = typeof picked === 'string' ? picked : JSON.stringify(picked)
    }
  } catch {
    // Not JSON: keep the text as it came.
  }

  return { status, text: text || 'unknown error' }
}

// The backend's record.error starts with `HTTP <status>: ` when a reply came. Where the status is
// already shown, drop that prefix so it shows once.
function errorWithoutStatus(error, status) {
  const text = String(error ?? '')
  const match = /^HTTP (\d{3}):\s*/.exec(text)

  return match && status !== null && Number(match[1]) === status ? text.slice(match[0].length) : text
}

function notify(kind, message) {
  try {
    host?.notify?.({ kind, message })
  } catch {
    // A toast is a courtesy; the log keeps the facts.
  }
}

function storageGet(key, fallback) {
  try {
    return runtime.ctx?.storage?.get ? runtime.ctx.storage.get(key, fallback) : fallback
  } catch {
    return fallback
  }
}

function storageSet(key, value) {
  try {
    runtime.ctx?.storage?.set?.(key, value)
  } catch {
    // Storage full or blocked: the arrangement still holds until the plugin reloads.
  }
}

function storageRemove(key) {
  try {
    runtime.ctx?.storage?.remove?.(key)
  } catch {
    // Same as above.
  }
}

function rest(path, opts) {
  const ctx = runtime.ctx

  if (!ctx || typeof ctx.rest !== 'function') {
    return Promise.reject(new Error('The image-gen plugin is not loaded'))
  }

  return Promise.resolve().then(() => ctx.rest(path, opts))
}

function captureDownload() {
  try {
    return typeof captureGatewayFileDownload === 'function' ? captureGatewayFileDownload() : null
  } catch {
    return null
  }
}

function startDownload(file, suggestedName) {
  if (!file?.path) {
    return
  }

  if (typeof file.download !== 'function') {
    notify('error', 'This desktop build cannot save backend files.')

    return
  }

  void Promise.resolve(file.download(file.path, suggestedName)).catch(() => {})
}

const suggestedName = (id, name) => `image-gen-${id}${/\.[a-z0-9]+$/i.exec(String(name ?? ''))?.[0] ?? '.png'}`

function timer(fn, ms) {
  const ctx = runtime.ctx

  if (ctx && typeof ctx.setTimeout === 'function') {
    return ctx.setTimeout(fn, ms)
  }

  const handle = setTimeout(fn, ms)

  return () => clearTimeout(handle)
}

// --- layout -------------------------------------------------------------------------------------------

function defaultLayout() {
  return { order: [...SECTION_IDS], collapsed: {}, sizes: {} }
}

function normalizeLayout(raw) {
  const out = defaultLayout()

  if (!raw || typeof raw !== 'object') {
    return out
  }

  if (Array.isArray(raw.order)) {
    const kept = raw.order.filter((id, i, all) => SECTION_IDS.includes(id) && all.indexOf(id) === i)

    out.order = [...kept, ...SECTION_IDS.filter(id => !kept.includes(id))]
  }

  if (raw.collapsed && typeof raw.collapsed === 'object') {
    for (const id of SECTION_IDS) {
      if (raw.collapsed[id] === true) {
        out.collapsed[id] = true
      }
    }
  }

  if (raw.sizes && typeof raw.sizes === 'object') {
    for (const id of SECTION_IDS) {
      const size = raw.sizes[id]

      if (!size || typeof size !== 'object') {
        continue
      }

      const entry = {}
      const w = finiteOrNull(size.w)
      const h = finiteOrNull(size.h)

      if (w !== null && w >= MIN_W && w <= MAX_SIZE) {
        entry.w = Math.round(w)
      }

      if (h !== null && h >= MIN_H && h <= MAX_SIZE) {
        entry.h = Math.round(h)
      }

      if (Object.keys(entry).length > 0) {
        out.sizes[id] = entry
      }
    }
  }

  return out
}

function updateLayout(change) {
  const next = normalizeLayout(change(S.layout.get()))

  S.layout.set(next)
  storageSet(STORAGE_LAYOUT, next)
}

const normalizePrefs = raw => ({ hideBars: Boolean(raw && typeof raw === 'object' && raw.hideBars === true) })

function setHideBars(on) {
  const next = { ...S.prefs.get(), hideBars: Boolean(on) }

  S.prefs.set(next)
  storageSet(STORAGE_PREFS, next)
}

function toggleSection(id) {
  updateLayout(layout => ({ ...layout, collapsed: { ...layout.collapsed, [id]: !layout.collapsed[id] } }))
}

function moveSection(id, targetId, where) {
  if (id === targetId) {
    return
  }

  updateLayout(layout => {
    const order = layout.order.filter(x => x !== id)
    const at = order.indexOf(targetId)

    if (at < 0) {
      return layout
    }

    order.splice(where === 'after' ? at + 1 : at, 0, id)

    return { ...layout, order }
  })
}

function nudgeSection(id, delta) {
  updateLayout(layout => {
    const order = [...layout.order]
    const from = order.indexOf(id)
    const to = Math.max(0, Math.min(order.length - 1, from + delta))

    if (from < 0 || from === to) {
      return layout
    }

    order.splice(from, 1)
    order.splice(to, 0, id)

    return { ...layout, order }
  })
}

function setSectionSize(id, size) {
  updateLayout(layout => {
    const sizes = { ...layout.sizes }

    if (size) {
      sizes[id] = size
    } else {
      delete sizes[id]
    }

    return { ...layout, sizes }
  })
}

// --- API output log -----------------------------------------------------------------------------------

function log(entry) {
  const item = typeof entry === 'string' ? { text: entry } : entry

  S.log.set(lines => {
    const next = [...lines, { key: nextKey(), ...item }]

    return next.length > MAX_LOG_ENTRIES ? next.slice(next.length - MAX_LOG_ENTRIES) : next
  })
}

// --- backend calls ------------------------------------------------------------------------------------

async function refreshQuota() {
  try {
    const value = await rest('/quota', { timeoutMs: READ_TIMEOUT_MS })

    S.quota.set({ loaded: true, value: value && typeof value === 'object' ? value : {}, error: null })
  } catch (error) {
    S.quota.set(prev => ({ ...prev, loaded: true, error: errorInfo(error).text }))
  }
}

// GET /history?limit=&before= answers { items, next_before }: one page of history items, newest
// first, and the id to pass as `before` for the next older page, or null when none is left.
function historyPage(reply) {
  if (!reply || typeof reply !== 'object' || !Array.isArray(reply.items)) {
    throw new Error('The backend sent no history page')
  }

  const next = reply.next_before

  return { items: reply.items.filter(i => i && typeof i.id === 'string'), nextBefore: typeof next === 'string' && next ? next : null }
}

// The newest page. Called when the tab opens, after each run and by the refresh button, so the
// list goes back to the newest page each time; a Show more still on its way is dropped.
async function refreshHistory() {
  const seq = ++runtime.historySeq

  S.history.set(prev => ({ ...prev, loading: true, loadingMore: false, moreError: null }))

  try {
    const page = historyPage(await rest(`/history?limit=${HISTORY_PAGE}`, { timeoutMs: READ_TIMEOUT_MS }))

    if (seq !== runtime.historySeq) {
      return
    }

    S.history.set({ loaded: true, loading: false, loadingMore: false, items: page.items, nextBefore: page.nextBefore, error: null, moreError: null })
    showNewestIfEmpty()
  } catch (error) {
    if (seq === runtime.historySeq) {
      S.history.set(prev => ({ ...prev, loaded: true, loading: false, error: errorInfo(error).text }))
    }
  }
}

// Show more: the next older page, appended under the list.
async function loadMoreHistory() {
  const { nextBefore, loading, loadingMore } = S.history.get()

  if (!nextBefore || loading || loadingMore) {
    return
  }

  const seq = runtime.historySeq

  S.history.set(prev => ({ ...prev, loadingMore: true, moreError: null }))

  try {
    const page = historyPage(await rest(`/history?limit=${HISTORY_PAGE}&before=${enc(nextBefore)}`, { timeoutMs: READ_TIMEOUT_MS }))

    if (seq !== runtime.historySeq) {
      return
    }

    S.history.set(prev => {
      const seen = new Set(prev.items.map(item => item.id))

      return { ...prev, loadingMore: false, items: [...prev.items, ...page.items.filter(item => !seen.has(item.id))], nextBefore: page.nextBefore }
    })
  } catch (error) {
    if (seq === runtime.historySeq) {
      S.history.set(prev => ({ ...prev, loadingMore: false, moreError: errorInfo(error).text }))
    }
  }
}

// The output section shows the newest run. Before any run in this session that is the newest saved
// run: its image when it finished, its failure when it failed.
function showNewestIfEmpty() {
  const latest = S.latest.get()

  if (runtime.latestTried || latest.id || latest.failure || S.run.get().phase !== 'idle') {
    return
  }

  const newest = S.history.get().items[0]

  if (newest?.state === 'done') {
    runtime.latestTried = true
    void loadLatest(newest.id, 'output.png', {
      pixelSize: sizeText(newest.pixel_size) ?? sizeText(newest.reported_size),
      quality: newest.reported_quality
    })
  } else if (newest?.state === 'failed') {
    runtime.latestTried = true
    void loadNewestFailure(newest)
  }
}

// A history item has the status but not the error text; the run's record has both.
async function loadNewestFailure(item) {
  const status = finiteOrNull(item.http_status)
  let error = null

  try {
    const reply = await rest(`/runs/${enc(item.id)}`, { timeoutMs: READ_TIMEOUT_MS })

    error = reply?.record?.error ?? null
  } catch {
    // The status alone still says the run failed.
  }

  const latest = S.latest.get()

  if (latest.id || latest.failure || S.run.get().phase !== 'idle') {
    return
  }

  showFailure(item.id, status, error ? errorWithoutStatus(error, status) : null)
}

// After a failed or refused run the output section shows the failure instead of the last image.
function showFailure(id, status, text) {
  S.latest.set({ id: id ?? null, failure: { status: Number.isInteger(status) ? status : null, text: text || 'The run failed.' } })
}

async function loadLatest(id, file, meta = {}) {
  S.latest.set(prev => ({ ...prev, failure: null, loadingId: id, error: null }))

  // Captured right before the REST read, so the save action keeps the backend that answered it.
  const download = captureDownload()

  try {
    const reply = await rest(`/runs/${enc(id)}/files/${enc(file)}`, { timeoutMs: READ_TIMEOUT_MS })

    if (S.latest.get().loadingId !== id) {
      return
    }

    S.latest.set({
      id,
      dataUrl: reply?.data_url,
      path: reply?.path,
      name: reply?.name ?? file,
      bytes: reply?.bytes,
      download,
      pixelSize: meta.pixelSize ?? null,
      quality: meta.quality ?? null
    })
  } catch (error) {
    if (S.latest.get().loadingId === id) {
      S.latest.set(prev => ({ ...prev, loadingId: null, error: errorInfo(error).text }))
    }
  }
}

function savePending(run) {
  storageSet(STORAGE_PENDING, {
    id: run.id,
    startedAt: run.startedAt,
    endpoint: run.endpoint,
    requestBody: run.requestBody,
    inputCount: run.inputCount
  })
}

async function generate() {
  const phase = S.run.get().phase

  if (phase === 'posting' || phase === 'running') {
    return
  }

  const form = S.form.get()

  if (!form.prompt.trim()) {
    return
  }

  const inputs = S.inputs.get()
  // The prompt goes exactly as typed. The app never adds the aspect sentence or anything else.
  const body = {
    prompt: form.prompt,
    aspect: knownAspect(form.aspect) ?? DEFAULT_FORM.aspect,
    quality: form.quality,
    background: form.background,
    images: inputs.map(item => ({ name: item.name, data_url: item.dataUrl }))
  }

  S.run.set({ phase: 'posting' })

  let reply

  try {
    reply = await rest('/runs', { method: 'POST', body, timeoutMs: POST_TIMEOUT_MS })
  } catch (error) {
    const info = errorInfo(error)

    log(`${clock(Date.now())}  refused: ${info.status ? `HTTP ${info.status}, ` : ''}${info.text}`)
    showFailure(null, info.status, info.text)
    S.run.set({ phase: 'idle' })

    return
  }

  if (!reply || typeof reply.id !== 'string') {
    log(`${clock(Date.now())}  refused: the backend sent no run id`)
    showFailure(null, null, 'The backend sent no run id.')
    S.run.set({ phase: 'idle' })

    return
  }

  startRun({
    id: reply.id,
    startedAt: parseTime(reply.started_at) ?? Date.now(),
    endpoint: reply.endpoint,
    requestBody: reply.request_body,
    inputCount: inputs.length
  })
}

function startRun(info, resumed = false) {
  const run = { phase: 'running', ...info, sentAt: resumed ? info.startedAt : Date.now() }
  const body = info.requestBody && typeof info.requestBody === 'object' ? info.requestBody : {}
  const t = clock(info.startedAt)

  S.run.set(run)
  savePending(run)
  log({
    text: `${t}  sent to ${info.endpoint ?? '?'}: ${body.size ?? '?'}, quality ${body.quality ?? '?'}, background ${
      body.background ?? '?'
    }, ${inputsText(info.inputCount ?? 0)}${resumed ? ' (resumed after a plugin reload)' : ''}`,
    runId: info.id,
    sent: true
  })
  log(`${t}  request: ${pyJson(info.requestBody ?? null)}`)
  schedulePoll(info.id, 0)
}

function schedulePoll(id, failures) {
  runtime.cancelPoll?.()
  runtime.cancelPoll = timer(() => void poll(id, failures), POLL_MS)
}

function giveUp(run) {
  if (Date.now() - (run.sentAt ?? run.startedAt ?? Date.now()) < POLL_GIVE_UP_MS) {
    return false
  }

  log(`${clock(Date.now())}  stopped waiting after ${POLL_GIVE_UP_MS / 60000} min; the history lists the run once it ends`)
  showFailure(run.id, null, `Stopped waiting after ${POLL_GIVE_UP_MS / 60000} min. The history lists the run once it ends.`)
  endRun(run.id, 'failed')
  void refreshHistory()

  return true
}

async function poll(id, failures) {
  const run = S.run.get()

  if (run.phase !== 'running' || run.id !== id) {
    return
  }

  let reply

  try {
    reply = await rest(`/runs/${enc(id)}`, { timeoutMs: READ_TIMEOUT_MS })
  } catch (error) {
    const info = errorInfo(error)

    if (S.run.get().id !== id) {
      return
    }

    if (info.status === 404) {
      log(`${clock(Date.now())}  failed: HTTP 404, the backend does not know run ${id}`)
      showFailure(id, 404, `The backend does not know run ${id}.`)
      endRun(id, 'failed')

      return
    }

    if (failures === 0) {
      log(`${clock(Date.now())}  could not read the run state: ${info.text} (retrying)`)
    }

    if (!giveUp(run)) {
      schedulePoll(id, failures + 1)
    }

    return
  }

  if (S.run.get().id !== id || S.run.get().phase !== 'running') {
    return
  }

  if (reply?.record && typeof reply.record === 'object' && reply.state !== 'running') {
    finishRun(id, reply.record)

    return
  }

  if (!giveUp(run)) {
    schedulePoll(id, 0)
  }
}

function finishRun(id, record) {
  const run = S.run.get()
  const status = Number.isInteger(record.http_status) ? record.http_status : finiteOrNull(record.http_status)
  const duration = finiteOrNull(record.duration_s)
  const endMs = duration !== null && run.startedAt ? Math.round((run.startedAt + duration * 1000) / 1000) * 1000 : Date.now()
  const t = clock(endMs)
  const statusText = status !== null ? `HTTP ${status}` : 'no reply'
  const done = record.state === 'done'
  const headers = Array.isArray(record.reply_headers) ? record.reply_headers : []

  log(`${t}  ${statusText}${duration !== null ? ` after ${duration.toFixed(1)} s` : ''}`)

  if (done) {
    log(
      `${t}  done: ${sizeText(record.output?.pixel_size) ?? 'size unknown'}, quality ${
        record.reported?.quality ?? 'not reported'
      }, request ${record.request_id ?? 'id not reported'}`
    )
  }

  if (headers.length > 0) {
    log(headers.map(pair => (Array.isArray(pair) ? `${pair[0]}: ${pair[1] ?? ''}` : String(pair))).join('\n'))
  }

  log(record.reply_json === null || record.reply_json === undefined ? 'no JSON reply' : prettyJson(record.reply_json))

  if (!done) {
    // record.error starts with `HTTP <status>: ` when a reply came; the line names the status once.
    // The history's detail view keeps the full text.
    const text = record.error ? errorWithoutStatus(record.error, status) : null

    log(`${t}  failed: ${statusText}, ${text ?? 'no error text'}`)
    showFailure(id, status, text)
  }

  endRun(id, done ? 'done' : 'failed')

  if (done) {
    runtime.latestTried = true
    void loadLatest(id, record.output?.file ?? 'output.png', {
      pixelSize: sizeText(record.output?.pixel_size),
      quality: record.reported?.quality ?? null
    })
  }

  void refreshHistory()
  void refreshQuota()
}

function endRun(id, phase) {
  runtime.cancelPoll?.()
  runtime.cancelPoll = null

  if (S.run.get().id === id) {
    S.run.set(prev => ({ ...prev, phase }))
  }

  storageRemove(STORAGE_PENDING)
}

async function openDetail(id) {
  S.detail.set({ id, loading: true })

  const stale = () => S.detail.get()?.id !== id
  let record

  try {
    const reply = await rest(`/runs/${enc(id)}`, { timeoutMs: READ_TIMEOUT_MS })

    if (stale()) {
      return
    }

    if (!reply?.record) {
      S.detail.set({ id, loading: false, error: `The run is still ${reply?.state ?? 'running'}.` })

      return
    }

    record = reply.record
    S.detail.set({ id, loading: false, record, inputs: [] })
  } catch (error) {
    if (!stale()) {
      S.detail.set({ id, loading: false, error: errorInfo(error).text })
    }

    return
  }

  if (record.output?.file) {
    const download = captureDownload()

    rest(`/runs/${enc(id)}/files/${enc(record.output.file)}`, { timeoutMs: READ_TIMEOUT_MS })
      .then(file => {
        if (!stale()) {
          S.detail.set(prev => ({ ...prev, image: { dataUrl: file?.data_url, path: file?.path, name: file?.name, download } }))
        }
      })
      .catch(error => {
        if (!stale()) {
          S.detail.set(prev => ({ ...prev, imageError: errorInfo(error).text }))
        }
      })
  }

  const inputs = Array.isArray(record.inputs) ? record.inputs : []

  inputs.forEach((input, index) => {
    if (!input?.file) {
      return
    }

    rest(`/runs/${enc(id)}/files/${enc(input.file)}`, { timeoutMs: READ_TIMEOUT_MS })
      .then(file => {
        if (!stale()) {
          S.detail.set(prev => {
            const list = [...(prev.inputs ?? [])]

            list[index] = { name: input.file, dataUrl: file?.data_url }

            return { ...prev, inputs: list }
          })
        }
      })
      .catch(() => {})
  })
}

// --- inputs -------------------------------------------------------------------------------------------

function readDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()

    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.readAsDataURL(file)
  })
}

async function addFiles(fileList) {
  const files = Array.from(fileList ?? [])
  const problems = []

  for (const file of files) {
    if (S.inputs.get().length >= MAX_INPUTS) {
      problems.push(`One run takes up to ${MAX_INPUTS} input images.`)

      break
    }

    if (!INPUT_TYPES.includes(file.type)) {
      problems.push(`${file.name || 'A file'} is not PNG, JPEG, GIF or WebP.`)

      continue
    }

    if (file.size > MAX_INPUT_BYTES) {
      problems.push(`${file.name || 'A file'} is larger than 25 MB.`)

      continue
    }

    try {
      const dataUrl = await readDataUrl(file)

      S.inputs.set(list =>
        list.length >= MAX_INPUTS
          ? list
          : [...list, { key: nextKey(), name: file.name || `image-${list.length + 1}`, type: file.type, bytes: file.size, dataUrl }]
      )
    } catch {
      problems.push(`${file.name || 'A file'} could not be read.`)
    }
  }

  if (problems.length > 0) {
    notify('warning', problems.join(' '))
  }
}

const removeInput = key => S.inputs.set(list => list.filter(item => item.key !== key))
const hasFiles = event => Array.from(event.dataTransfer?.types ?? []).includes('Files')

// --- the form across restarts -------------------------------------------------------------------------
//
// The prompt and the three pickers go to ctx.storage (`form`) on every change of S.form, and the
// input images to IndexedDB on every change of S.inputs, whoever makes the change: typing, a picker,
// a file, a removal, or a restore from the history. register() reads the form back before it starts
// listening, and the images come back from the database one by one, in their order.
//
// The database (named after the plugin's storage prefix) holds one entry per image, under its own
// key, with the image as a Blob plus its name, type and byte count, and one entry, `order`, with
// the list of image keys in order. Without IndexedDB (or when it fails) the images are not kept.

const INPUTS_DB = `hermes.plugin.${ID}`
const INPUTS_STORE = 'inputs'
const INPUTS_ORDER = 'order'

function normalizeForm(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}

  return {
    prompt: typeof r.prompt === 'string' ? r.prompt : DEFAULT_FORM.prompt,
    aspect: knownAspect(r.aspect) ?? DEFAULT_FORM.aspect,
    quality: QUALITIES.some(q => q.id === r.quality) ? r.quality : DEFAULT_FORM.quality,
    background: BACKGROUNDS.some(b => b.id === r.background) ? r.background : DEFAULT_FORM.background
  }
}

function openInputsDb() {
  return new Promise(resolve => {
    try {
      if (typeof indexedDB === 'undefined' || !indexedDB) {
        resolve(null)

        return
      }

      const req = indexedDB.open(INPUTS_DB, 1)

      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(INPUTS_STORE)) {
          req.result.createObjectStore(INPUTS_STORE)
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

// One transaction on the store; resolves with what `work` returned once the transaction committed.
function inputsTx(db, mode, work) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(INPUTS_STORE, mode)
    const out = work(tx.objectStore(INPUTS_STORE))

    tx.oncomplete = () => resolve(out)
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'))
  })
}

function dataUrlBlob(dataUrl, type) {
  const m = /^data:([^;,]*)((?:;[^;,]*)*?)(;base64)?,(.*)$/s.exec(String(dataUrl ?? ''))

  if (!m) {
    return null
  }

  if (!m[3]) {
    return new Blob([decodeURIComponent(m[4])], { type: m[1] || type || '' })
  }

  const bin = atob(m[4])
  const bytes = new Uint8Array(bin.length)

  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i)
  }

  return new Blob([bytes], { type: m[1] || type || '' })
}

// Starts keeping the form; returns the function that stops it.
function keepForm() {
  const state = { stopped: false, ids: new Map(), restoring: [], chain: Promise.resolve(), db: openInputsDb() }
  const idOf = item => state.ids.get(item?.key ?? item)

  // Write the images added since the last change, drop the removed ones, and write the order.
  const syncInputs = (dropped = []) => {
    const list = S.inputs.get()
    const added = []
    const present = new Set()

    for (const item of list) {
      let id = idOf(item)

      if (!id) {
        id = `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
        state.ids.set(item?.key ?? item, id)
        added.push([id, item])
      }

      present.add(id)
    }

    const removed = [...dropped]

    for (const [key, id] of [...state.ids]) {
      if (!present.has(id)) {
        state.ids.delete(key)
        removed.push(id)
      }
    }

    const order = [...list.map(idOf), ...state.restoring]

    state.chain = state.chain
      .then(async () => {
        const db = await state.db

        if (!db) {
          return
        }

        const blobs = added.map(([id, item]) => [id, item, dataUrlBlob(item.dataUrl, item.type)])
        const unreadable = new Set(blobs.filter(([, , blob]) => !blob).map(([id]) => id))

        await inputsTx(db, 'readwrite', store => {
          for (const [id, item, blob] of blobs) {
            if (blob) {
              store.put({ blob, name: String(item.name ?? ''), type: item.type || blob.type, bytes: Number(item.bytes) || blob.size }, id)
            }
          }

          for (const id of removed) {
            store.delete(id)
          }

          store.put(
            order.filter(id => !unreadable.has(id)),
            INPUTS_ORDER
          )
        })
      })
      .catch(() => {
        // Storage full or blocked: the images still hold until the plugin reloads.
      })
  }

  // The images of the last session, appended one by one as each is read back.
  const restoreInputs = async () => {
    const db = await state.db

    if (!db || state.stopped) {
      return
    }

    let order = []

    try {
      const req = await inputsTx(db, 'readonly', store => store.get(INPUTS_ORDER))

      order = Array.isArray(req.result) ? req.result.filter(id => typeof id === 'string') : []
    } catch {
      return
    }

    state.restoring = [...order]

    const lost = []

    for (const id of order) {
      let item = null
      let name = null

      try {
        const req = await inputsTx(db, 'readonly', store => store.get(id))
        const entry = req.result

        name = entry?.name || null

        if (entry && entry.blob instanceof Blob) {
          item = {
            key: nextKey(),
            name: name || 'image',
            type: entry.type || entry.blob.type,
            bytes: Number(entry.bytes) || entry.blob.size,
            dataUrl: await readDataUrl(entry.blob)
          }
        }
      } catch {
        item = null
      }

      if (state.stopped) {
        return
      }

      state.restoring = state.restoring.filter(x => x !== id)

      if (item && S.inputs.get().length < MAX_INPUTS) {
        state.ids.set(item.key, id)
        S.inputs.set(list => [...list, item])
      } else {
        lost.push(name ?? 'An input image')
        syncInputs([id])
      }
    }

    if (lost.length > 0) {
      notify('warning', `Could not bring back ${lost.join(', ')} from the last session; ${lost.length === 1 ? 'it was' : 'they were'} dropped.`)
    }
  }

  const stopForm = S.form.subscribe(() => storageSet(STORAGE_FORM, S.form.get()))
  const stopInputs = S.inputs.subscribe(() => syncInputs())

  void restoreInputs()

  return () => {
    if (state.stopped) {
      return
    }

    state.stopped = true
    stopForm()
    stopInputs()
    void state.chain.then(async () => (await state.db)?.close())
  }
}

let stopKeepingForm = null

// --- components ---------------------------------------------------------------------------------------

function Icon({ name, className }) {
  return jsx(Codicon, { name, className })
}

function Warn({ text }) {
  return jsx(Tip, {
    label: text,
    children: jsx('span', {
      className: 'ig-warn',
      role: 'img',
      tabIndex: 0,
      'aria-label': text,
      'data-ig': 'warning',
      children: jsx(Icon, { name: 'warning' })
    })
  })
}

function IconButton({ icon, label, onClick, disabled, dataIg }) {
  return jsx(Tip, {
    label,
    children: jsx(Button, {
      type: 'button',
      variant: 'ghost',
      size: 'icon-xs',
      'aria-label': label,
      'data-ig': dataIg,
      disabled,
      onClick,
      children: jsx(Icon, { name: icon })
    })
  })
}

// The shape picker: the fifteen ratios in a grouped select, each item labelled with its ratio.
function ShapePicker({ value, onChange }) {
  return jsxs(Select, {
    value,
    onValueChange: onChange,
    children: [
      jsx(SelectTrigger, { className: 'ig-shape', size: 'sm', 'aria-label': 'Shape', 'data-ig': 'aspect-picker', children: jsx(SelectValue, {}) }, 't'),
      jsx(
        SelectContent,
        {
          children: ASPECT_GROUPS.map(group =>
            jsxs(
              SelectGroup,
              { children: [jsx(SelectLabel, { children: group.label }, 'l'), ...group.ids.map(id => jsx(SelectItem, { value: id, children: id }, id))] },
              group.label
            )
          )
        },
        'c'
      )
    ]
  })
}

function PromptSection() {
  const form = useStore(S.form)
  const run = useStore(S.run)
  const busy = run.phase === 'posting' || run.phase === 'running'
  const aspect = knownAspect(form.aspect) ?? DEFAULT_FORM.aspect
  const sentence = aspectSentence(aspect)
  const set = patch => S.form.set(prev => ({ ...prev, ...patch }))

  return jsxs('div', {
    className: 'ig-prompt',
    children: [
      jsx(Textarea, {
        className: 'ig-textarea',
        value: form.prompt,
        rows: 5,
        placeholder: 'Describe the image',
        'aria-label': 'Prompt',
        'data-ig': 'prompt',
        onChange: event => set({ prompt: event.target.value }),
        onKeyDown: event => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void generate()
          }
        }
      }),
      jsxs('div', {
        className: 'ig-row',
        'data-ig': 'aspect',
        children: [
          jsx(ShapePicker, { value: aspect, onChange: next => set({ aspect: next }) }),
          jsx(Warn, { text: ASPECT_WARNING })
        ]
      }),
      jsxs('div', {
        className: 'ig-suggest',
        'data-ig': 'aspect-sentence',
        children: [
          jsx(Tip, {
            label: 'Suggested sentence for this shape. Copy it into the prompt yourself; the app never changes the prompt.',
            children: jsx('code', { className: 'ig-suggest-text', tabIndex: 0, children: sentence })
          }),
          jsx(CopyButton, { text: sentence, appearance: 'icon', label: 'Copy the sentence' })
        ]
      }),
      jsxs('div', {
        className: 'ig-row',
        'data-ig': 'quality',
        children: [
          jsx(SegmentedControl, { options: QUALITIES, value: form.quality, onChange: quality => set({ quality }) }),
          jsx(Warn, { text: QUALITY_WARNING })
        ]
      }),
      jsx('div', {
        className: 'ig-row',
        'data-ig': 'background',
        children: jsx(SegmentedControl, {
          options: BACKGROUNDS,
          value: form.background,
          onChange: background => set({ background })
        })
      }),
      jsxs('div', {
        className: 'ig-generate-row',
        children: [
          busy ? jsx(GlyphSpinner, { ariaLabel: 'Generating' }) : null,
          jsx(Button, {
            type: 'button',
            'data-ig': 'generate',
            disabled: busy || !form.prompt.trim(),
            onClick: () => void generate(),
            children: 'Generate'
          })
        ]
      })
    ]
  })
}

function InputTile({ item }) {
  return jsxs('div', {
    className: 'ig-tile',
    'data-ig': 'input',
    children: [
      jsx(Tip, {
        label: `${item.name} · ${bytesText(item.bytes)}`,
        children: jsx('img', { src: item.dataUrl, alt: item.name, draggable: false })
      }),
      jsx(Tip, {
        label: 'Remove',
        children: jsx('button', {
          type: 'button',
          className: 'ig-tile-remove',
          'aria-label': `Remove ${item.name}`,
          'data-ig': 'input-remove',
          onClick: () => removeInput(item.key),
          children: jsx(Icon, { name: 'close' })
        })
      })
    ]
  })
}

function InputsSection() {
  const inputs = useStore(S.inputs)
  const fileRef = useRef(null)
  const [over, setOver] = useState(false)
  const full = inputs.length >= MAX_INPUTS

  return jsxs('div', {
    className: 'ig-inputs',
    onDragOver: event => {
      if (!hasFiles(event)) {
        return
      }

      event.preventDefault()
      event.dataTransfer.dropEffect = full ? 'none' : 'copy'
      setOver(true)
    },
    onDragLeave: event => {
      if (!event.currentTarget.contains(event.relatedTarget)) {
        setOver(false)
      }
    },
    onDrop: event => {
      if (!hasFiles(event)) {
        return
      }

      event.preventDefault()
      setOver(false)
      void addFiles(event.dataTransfer.files)
    },
    children: [
      ...inputs.map(item => jsx(InputTile, { item }, item.key)),
      jsxs(
        'div',
        {
          className: cx('ig-tile', 'ig-tile-empty', over && !full && 'is-over'),
          'data-ig': 'input-drop',
          children: [
            jsx(Tip, {
              label: full ? `${MAX_INPUTS} images is the limit` : 'Add images, or drop them here',
              children: jsx(Button, {
                type: 'button',
                variant: 'ghost',
                size: 'icon-sm',
                'aria-label': 'Add images',
                'data-ig': 'input-add',
                disabled: full,
                onClick: () => fileRef.current?.click(),
                children: jsx(Icon, { name: 'add' })
              })
            }),
            jsx('input', {
              ref: fileRef,
              type: 'file',
              accept: INPUT_TYPES.join(','),
              multiple: true,
              hidden: true,
              tabIndex: -1,
              onChange: event => {
                void addFiles(event.target.files)
                event.target.value = ''
              }
            })
          ]
        },
        'empty'
      )
    ]
  })
}

function OutputActions() {
  const latest = useStore(S.latest)

  // A failure has no image to save.
  if (latest.failure) {
    return null
  }

  return jsx(IconButton, {
    icon: 'cloud-download',
    label: 'Download',
    dataIg: 'output-download',
    disabled: !latest.path,
    onClick: () => startDownload(latest, suggestedName(latest.id, latest.name))
  })
}

function OutputSection() {
  const latest = useStore(S.latest)
  const run = useStore(S.run)
  const busy = run.phase === 'posting' || run.phase === 'running'
  const summary = [latest.pixelSize, latest.quality ? `quality ${latest.quality}` : null, bytesText(latest.bytes)].filter(Boolean).join(' · ')

  if (latest.failure && !busy) {
    return jsx('div', {
      className: 'ig-output',
      'data-ig': 'output',
      children: jsxs('div', {
        className: 'ig-failure',
        role: 'status',
        'data-ig': 'output-failure',
        children: [
          jsx('span', { className: 'ig-failure-icon', children: jsx(Icon, { name: 'error' }) }, 'i'),
          latest.failure.status !== null ? jsx('div', { className: 'ig-failure-status', children: `HTTP ${latest.failure.status}` }, 's') : null,
          jsx('div', { className: 'ig-failure-text', children: latest.failure.text }, 't')
        ]
      })
    })
  }

  if (!latest.dataUrl) {
    return jsx('div', {
      className: 'ig-output',
      'data-ig': 'output',
      children: jsxs('div', {
        className: 'ig-empty',
        children: busy
          ? [jsx(GlyphSpinner, { ariaLabel: 'Generating' }, 's'), jsx('span', { children: 'Generating' }, 't')]
          : [jsx(Icon, { name: 'file-media' }, 'i'), jsx('span', { children: latest.error ?? (latest.loadingId ? 'Loading the image' : 'No image yet') }, 't')]
      })
    })
  }

  return jsxs('div', {
    className: cx('ig-output', busy && 'is-busy'),
    'data-ig': 'output',
    children: [
      jsx(Tip, {
        label: summary ? `${summary} · click for details` : 'Click for details',
        children: jsx('img', {
          src: latest.dataUrl,
          alt: 'Latest output',
          draggable: false,
          onClick: () => latest.id && void openDetail(latest.id)
        })
      }),
      busy ? jsx('div', { className: 'ig-output-busy', children: jsx(GlyphSpinner, { ariaLabel: 'Generating' }) }) : null
    ]
  })
}

function logText(lines, run, now) {
  return lines
    .map(line => {
      if (line.sent && run.phase === 'running' && line.runId === run.id) {
        return `${line.text}  · waiting ${Math.max(0, Math.floor((now - (run.sentAt ?? now)) / 1000))} s`
      }

      return line.text
    })
    .join('\n')
}

function ApiActions() {
  const lines = useStore(S.log)

  return [
    jsx(CopyButton, { text: () => logText(S.log.get(), S.run.get(), Date.now()), appearance: 'icon', label: 'Copy the API output' }, 'copy'),
    jsx(
      IconButton,
      { icon: 'clear-all', label: 'Clear', dataIg: 'api-clear', disabled: lines.length === 0, onClick: () => S.log.set([]) },
      'clear'
    )
  ]
}

function ApiSection() {
  const lines = useStore(S.log)
  const run = useStore(S.run)
  const [now, setNow] = useState(() => Date.now())
  const wrap = useRef(null)
  const stick = useRef(true)

  useEffect(() => {
    if (run.phase !== 'running') {
      return undefined
    }

    setNow(Date.now())
    const handle = setInterval(() => setNow(Date.now()), 1000)

    return () => clearInterval(handle)
  }, [run.phase, run.id])

  // Follow new lines while the reader sits at the bottom; leave the scroll alone once they scroll up.
  useEffect(() => {
    const el = wrap.current?.firstElementChild

    if (!el) {
      return undefined
    }

    const onScroll = () => {
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
    }

    el.addEventListener('scroll', onScroll)

    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  useLayoutEffect(() => {
    const el = wrap.current?.firstElementChild

    if (el && stick.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [lines])

  const text = logText(lines, run, now)

  return jsx('div', {
    className: 'ig-log-wrap',
    ref: wrap,
    children: jsx(LogView, {
      className: 'ig-log',
      'data-ig': 'api-log',
      children: text || 'Each run writes its request, the reply status, every reply header and the whole JSON reply here.'
    })
  })
}

function QuotaSection() {
  const quota = useStore(S.quota)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const handle = setInterval(() => setNow(Date.now()), 5000)

    return () => clearInterval(handle)
  }, [])

  // GET /quota: the newest saved quota object plus observed_at, or {} before the first saved run.
  const reply = quota.value && typeof quota.value === 'object' ? quota.value : {}
  const src = reply.quota && typeof reply.quota === 'object' ? reply.quota : reply
  const used = finiteOrNull(src.used_percent)
  const resetMs = parseTime(src.reset_at)
  const passed = resetMs !== null && now >= resetMs
  const percent = used === null ? null : passed ? 100 : Math.max(0, Math.min(100, 100 - used))
  const size = 104
  const stroke = 8
  const r = (size - stroke) / 2
  const circumference = 2 * Math.PI * r
  const offset = circumference * (1 - (percent ?? 0) / 100)
  const observed = parseTime(reply.observed_at)
  const tip =
    used === null
      ? 'Image limit: no saved run has reported it yet'
      : [
          `Image limit${src.limit ? ` ${src.limit}` : ''}`,
          `${used}% used`,
          src.window_minutes ? `${src.window_minutes} min window` : null,
          resetMs !== null ? `resets ${new Date(resetMs).toLocaleString()}` : null,
          observed !== null ? `read ${new Date(observed).toLocaleString()}` : null
        ]
          .filter(Boolean)
          .join(' · ')

  return jsxs('div', {
    className: 'ig-quota',
    children: [
      jsx(Tip, {
        label: tip,
        children: jsxs('div', {
          className: 'ig-ring',
          role: 'img',
          tabIndex: 0,
          'aria-label': percent === null ? 'Image quota unknown' : `${Math.round(percent)}% of the image limit left`,
          'data-ig': 'quota-ring',
          'data-percent': percent === null ? '' : String(Math.round(percent)),
          children: [
            jsxs('svg', {
              width: size,
              height: size,
              viewBox: `0 0 ${size} ${size}`,
              children: [
                jsx('circle', { className: 'ig-ring-track', cx: size / 2, cy: size / 2, r, fill: 'none', strokeWidth: stroke }),
                percent === null
                  ? null
                  : jsx('circle', {
                      className: 'ig-ring-value',
                      cx: size / 2,
                      cy: size / 2,
                      r,
                      fill: 'none',
                      strokeWidth: stroke,
                      strokeLinecap: 'round',
                      strokeDasharray: circumference,
                      strokeDashoffset: offset
                    })
              ]
            }),
            jsx('div', { className: 'ig-ring-text', children: percent === null ? '—' : `${Math.round(percent)}%` })
          ]
        })
      }),
      used !== null && !passed && resetMs !== null
        ? jsx('div', { className: 'ig-quota-reset', 'data-ig': 'quota-reset', children: `resets in ${untilText(resetMs - now)}` })
        : null
    ]
  })
}

function historySummary(item) {
  const created = parseTime(item.created_at)
  const result =
    item.state === 'done'
      ? `${sizeText(item.pixel_size) ?? sizeText(item.reported_size) ?? 'size unknown'}, ${item.reported_quality ?? 'quality not reported'}`
      : `failed${item.http_status !== null && item.http_status !== undefined ? ` (HTTP ${item.http_status})` : ''}`

  return [
    shortPrompt(item.prompt),
    created !== null ? hourMinute(created) : null,
    `${knownAspect(item.aspect) ?? item.aspect}, ${item.quality} → ${result}`,
    inputsText(Number(item.input_count) || 0)
  ]
    .filter(Boolean)
    .join(' · ')
}

function HistoryActions() {
  const history = useStore(S.history)

  return jsx(IconButton, {
    icon: 'refresh',
    label: 'Reload the history',
    dataIg: 'history-refresh',
    disabled: history.loading,
    onClick: () => void refreshHistory()
  })
}

function HistorySection() {
  const history = useStore(S.history)

  if (history.items.length === 0) {
    return jsx('div', {
      className: 'ig-empty',
      children: history.error ?? (history.loaded ? 'No saved runs yet' : 'Loading the history')
    })
  }

  return jsxs('div', {
    className: 'ig-hist',
    children: [
      ...history.items.map(item =>
        jsxs(
          'button',
          {
            type: 'button',
            className: cx('ig-hist-row', item.state !== 'done' && 'is-failed'),
            'data-ig': 'history-item',
            'data-run-id': item.id,
            title: item.prompt,
            onClick: () => void openDetail(item.id),
            children: [
              item.thumbnail_data_url
                ? jsx('img', { className: 'ig-hist-thumb', src: item.thumbnail_data_url, alt: '', draggable: false })
                : jsx('span', { className: 'ig-hist-thumb ig-hist-thumb-empty', children: jsx(Icon, { name: 'warning' }) }),
              jsx('span', { className: 'ig-hist-text', children: historySummary(item) })
            ]
          },
          item.id
        )
      ),
      // Older runs exist: the next page loads under the list.
      history.nextBefore
        ? jsxs(
            'div',
            {
              className: 'ig-hist-more',
              children: [
                jsx(
                  Button,
                  {
                    type: 'button',
                    variant: 'ghost',
                    size: 'sm',
                    'data-ig': 'history-more',
                    disabled: history.loading || history.loadingMore,
                    onClick: () => void loadMoreHistory(),
                    children: 'Show more'
                  },
                  'b'
                ),
                history.loadingMore ? jsx(GlyphSpinner, { ariaLabel: 'Loading older runs' }, 's') : null,
                history.moreError ? jsx('span', { className: 'ig-empty', children: history.moreError }, 'e') : null
              ]
            },
            'more'
          )
        : null
    ]
  })
}

function fieldValue(value) {
  if (value === null || value === undefined) {
    return 'null'
  }

  return typeof value === 'object' ? pyJson(value) : String(value)
}

function DetailBlock({ icon, label, children }) {
  return jsxs('div', {
    className: 'ig-block',
    children: [
      jsx('div', {
        className: 'ig-block-head',
        children: jsx(Tip, {
          label,
          children: jsx('span', { className: 'ig-block-icon', role: 'img', tabIndex: 0, 'aria-label': label, children: jsx(Icon, { name: icon }) })
        })
      }),
      children
    ]
  })
}

function DetailBody({ detail }) {
  if (detail.loading) {
    return jsxs('div', { className: 'ig-empty', children: [jsx(GlyphSpinner, {}, 's'), jsx('span', { children: 'Loading the run' }, 't')] })
  }

  if (detail.error || !detail.record) {
    return jsx('div', { className: 'ig-empty', children: detail.error ?? 'The run has no record.' })
  }

  const record = detail.record
  const fields = Object.entries(record).filter(([key]) => !['request_body', 'reply_headers', 'reply_json'].includes(key))
  const headers = Array.isArray(record.reply_headers) ? record.reply_headers : []
  const image = detail.image

  return jsxs('div', {
    className: 'ig-detail',
    'data-ig': 'history-detail',
    children: [
      jsxs('div', {
        className: 'ig-detail-top',
        children: [
          jsxs('div', {
            className: 'ig-detail-image',
            children: [
              image?.dataUrl
                ? jsx('img', { src: image.dataUrl, alt: `Output of run ${record.id}`, draggable: false })
                : jsx('div', {
                    className: 'ig-empty',
                    children: record.output ? detail.imageError ?? 'Loading the image' : 'This run saved no image.'
                  }),
              jsxs('div', {
                className: 'ig-row',
                children: [
                  jsx(Button, {
                    type: 'button',
                    variant: 'secondary',
                    size: 'sm',
                    'data-ig': 'detail-download',
                    disabled: !image?.path,
                    onClick: () => startDownload(image, suggestedName(record.id, image?.name)),
                    children: [jsx(Icon, { name: 'cloud-download' }, 'i'), 'Download']
                  }),
                  jsx(CopyButton, { text: String(record.prompt ?? ''), appearance: 'icon', label: 'Copy the prompt' })
                ]
              }),
              (detail.inputs ?? []).some(Boolean)
                ? jsx('div', {
                    className: 'ig-inputs',
                    children: detail.inputs.map((input, i) =>
                      input?.dataUrl
                        ? jsx(
                            'div',
                            { className: 'ig-tile', children: jsx(Tip, { label: input.name, children: jsx('img', { src: input.dataUrl, alt: input.name }) }) },
                            i
                          )
                        : null
                    )
                  })
                : null
            ]
          }),
          jsx(DetailBlock, {
            icon: 'list-flat',
            label: 'Recorded fields',
            children: jsx('div', {
              className: 'ig-fields',
              children: fields.flatMap(([key, value]) => [
                jsx('span', { className: 'ig-field-key', children: key }, `k-${key}`),
                jsx('span', { className: 'ig-field-val', children: fieldValue(value) }, `v-${key}`)
              ])
            })
          })
        ]
      }),
      jsx(DetailBlock, {
        icon: 'arrow-up',
        label: 'Request body',
        children: jsx(LogView, { className: 'ig-pre', children: prettyJson(record.request_body) })
      }),
      jsx(DetailBlock, {
        icon: 'list-unordered',
        label: 'Reply headers',
        children: jsx(LogView, {
          className: 'ig-pre',
          children: headers.length > 0 ? headers.map(pair => (Array.isArray(pair) ? `${pair[0]}: ${pair[1] ?? ''}` : String(pair))).join('\n') : 'no reply headers'
        })
      }),
      jsx(DetailBlock, {
        icon: 'json',
        label: 'JSON reply',
        children: jsx(LogView, { className: 'ig-pre', children: record.reply_json === null || record.reply_json === undefined ? 'null' : prettyJson(record.reply_json) })
      })
    ]
  })
}

function DetailDialog() {
  const detail = useStore(S.detail)

  return jsx(Dialog, {
    open: Boolean(detail),
    onOpenChange: open => {
      if (!open) {
        S.detail.set(null)
      }
    },
    children: detail
      ? jsxs(DialogContent, {
          fitContent: true,
          // The width goes on the dialog's own shell. With fitContent the shell is `fixed left-1/2
          // w-auto`, whose shrink-to-fit width stops at the space right of `left: 50%`, half the
          // window, and its body grid (`minmax(0,1fr)`) never widens it. A width set on a box inside
          // therefore runs past the shell's right edge. Inline, since the app's CSS holds only the
          // classes its own source uses; the shell's `max-w-[92vw]` still caps it.
          style: { width: 'min(1100px, 92vw)' },
          'aria-describedby': undefined,
          children: [
            jsx(DialogTitle, { className: 'ig-detail-title', children: `Run ${detail.id}` }),
            jsx(DetailBody, { detail })
          ]
        })
      : null
  })
}

const SECTION_BODIES = {
  prompt: PromptSection,
  inputs: InputsSection,
  output: OutputSection,
  api: ApiSection,
  quota: QuotaSection,
  history: HistorySection
}

const SECTION_ACTIONS = {
  output: OutputActions,
  api: ApiActions,
  history: HistoryActions
}

function SectionGrip({ def }) {
  return jsx(Tip, {
    label: 'Drag to move. Arrow keys move it too.',
    children: jsx('span', {
      className: 'ig-grip',
      role: 'button',
      tabIndex: 0,
      'aria-label': `Move ${def.label}`,
      'data-ig': 'drag',
      onKeyDown: event => {
        if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
          event.preventDefault()
          nudgeSection(def.id, -1)
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
          event.preventDefault()
          nudgeSection(def.id, 1)
        }
      },
      children: jsx(Icon, { name: 'gripper' })
    })
  })
}

// The section's bar. Bars shown: caret and icon (the collapse button), the name, the section's
// buttons and the drag handle. Bars hidden: a cluster in the top-right corner, shown while the
// pointer is over the section, with the icon, the section's buttons, the collapse arrow and the drag
// handle; a collapsed section keeps a thin strip whose icon opens it again.
function SectionHead({ def, collapsed, hideBars, onHeaderPointerDown }) {
  const Actions = SECTION_ACTIONS[def.id]
  const actions = Actions && !collapsed ? jsx('div', { className: 'ig-head-actions', children: jsx(Actions, {}) }, 'a') : null
  const onPointerDown = event => onHeaderPointerDown(event, def.id)

  if (hideBars && collapsed) {
    return jsxs('header', {
      className: 'ig-head ig-strip',
      onPointerDown,
      children: [
        jsx(
          Tip,
          {
            label: `Open ${def.label}`,
            children: jsx('button', {
              type: 'button',
              className: 'ig-head-toggle',
              'aria-label': `Open ${def.label}`,
              'aria-expanded': false,
              'data-ig': 'collapse',
              onClick: () => toggleSection(def.id),
              children: jsx(Icon, { name: def.icon })
            })
          },
          't'
        ),
        jsx('div', { className: 'ig-head-fill' }, 'f'),
        jsx(SectionGrip, { def }, 'g')
      ]
    })
  }

  if (hideBars) {
    return jsxs('header', {
      className: 'ig-head ig-cluster',
      onPointerDown,
      children: [
        jsx(
          Tip,
          {
            label: def.label,
            children: jsx('span', {
              className: 'ig-cluster-icon',
              role: 'img',
              tabIndex: 0,
              'aria-label': def.label,
              'data-ig': 'section-icon',
              children: jsx(Icon, { name: def.icon })
            })
          },
          'i'
        ),
        actions,
        jsx(
          Tip,
          {
            label: 'Collapse',
            children: jsx('button', {
              type: 'button',
              className: 'ig-head-toggle ig-cluster-caret',
              'aria-label': `Collapse ${def.label}`,
              'aria-expanded': true,
              'data-ig': 'collapse',
              onClick: () => toggleSection(def.id),
              children: jsx(DisclosureCaret, { open: true })
            })
          },
          'c'
        ),
        jsx(SectionGrip, { def }, 'g')
      ]
    })
  }

  return jsxs('header', {
    className: 'ig-head',
    onPointerDown,
    children: [
      jsx(
        Tip,
        {
          label: def.label,
          children: jsxs('button', {
            type: 'button',
            className: 'ig-head-toggle',
            'aria-label': def.label,
            'aria-expanded': !collapsed,
            'data-ig': 'collapse',
            onClick: () => toggleSection(def.id),
            children: [jsx(DisclosureCaret, { open: !collapsed }, 'c'), jsx(Icon, { name: def.icon }, 'i')]
          })
        },
        't'
      ),
      jsx('span', { className: 'ig-head-name', 'data-ig': 'section-name', children: def.label }, 'n'),
      jsx('div', { className: 'ig-head-fill' }, 'f'),
      actions,
      jsx(SectionGrip, { def }, 'g')
    ]
  })
}

function Section({ def, collapsed, hideBars, size, drop, dragging, onHeaderPointerDown, onResizePointerDown }) {
  const Body = SECTION_BODIES[def.id]
  const height = size?.h ?? def.height
  const style = { flex: size?.w ? `0 1 ${size.w}px` : `1 1 ${def.basis}px` }

  return jsxs('section', {
    className: cx('ig-section', collapsed && 'is-collapsed', dragging && 'is-dragging'),
    'data-ig-section': def.id,
    'data-section': def.id,
    'data-collapsed': collapsed ? 'true' : 'false',
    'data-drop': drop ?? undefined,
    'aria-label': def.label,
    style,
    children: [
      jsx(SectionHead, { def, collapsed, hideBars, onHeaderPointerDown }, 'head'),
      collapsed
        ? null
        : jsx('div', {
            className: cx('ig-body', `ig-body-${def.id}`, height && 'has-height'),
            style: height ? { height: `${height}px` } : undefined,
            children: jsx(Body, {})
          }),
      collapsed
        ? null
        : jsx('span', {
            className: 'ig-resize',
            'data-ig': 'resize',
            title: 'Drag to resize. Double-click resets the size.',
            onPointerDown: event => onResizePointerDown(event, def.id),
            onDoubleClick: () => setSectionSize(def.id, null)
          })
    ]
  })
}

function BarsToggle() {
  const { hideBars } = useStore(S.prefs)
  const label = hideBars ? SHOW_BARS_LABEL : HIDE_BARS_LABEL

  return jsx('div', {
    className: 'ig-bars-toggle',
    children: jsx(Tip, {
      label,
      children: jsx(Button, {
        type: 'button',
        variant: 'ghost',
        size: 'icon-xs',
        className: 'ig-bars-toggle-button',
        'aria-label': label,
        'aria-pressed': hideBars,
        'data-ig': 'bars-toggle',
        onClick: () => setHideBars(!hideBars),
        children: jsx(Icon, { name: 'layout-menubar' })
      })
    })
  })
}

// Settings → Plugins → Image Gen: one switch, the same setting as the tab's toggle.
function SettingsPage() {
  const { hideBars } = useStore(S.prefs)

  return jsx(ToggleRow, {
    checked: hideBars,
    label: HIDE_BARS_LABEL,
    description: HIDE_BARS_DESCRIPTION,
    onChange: on => setHideBars(on)
  })
}

function ImageGenView() {
  const layout = useStore(S.layout)
  const { hideBars } = useStore(S.prefs)
  const grid = useRef(null)
  const [drag, setDrag] = useState(null) // { id, over, drop }
  const [live, setLive] = useState(null) // { id, w, h } while a resize is under way

  useEffect(() => {
    // The tab opened: load the quota ring and the history.
    void refreshQuota()
    void refreshHistory()
  }, [])

  const onHeaderPointerDown = (event, id) => {
    if (event.button !== 0 || event.target.closest?.('button, a, input, textarea, select, [data-ig-nodrag]')) {
      return
    }

    const startX = event.clientX
    const startY = event.clientY
    let active = false
    let target = null

    const finish = commit => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', key)
      setDrag(null)

      if (commit && active && target) {
        moveSection(id, target.over, target.where)
      }
    }

    const move = e => {
      if (!active) {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) < 5) {
          return
        }

        active = true
      }

      e.preventDefault()
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('[data-ig-section]')
      const over = el?.getAttribute('data-ig-section')

      if (!el || !over || over === id || !grid.current?.contains(el)) {
        target = null
        setDrag({ id, over: null, drop: null })

        return
      }

      const rect = el.getBoundingClientRect()
      const fullRow = rect.width >= grid.current.getBoundingClientRect().width * 0.75
      const where = fullRow
        ? e.clientY < rect.top + rect.height / 2
          ? 'before'
          : 'after'
        : e.clientX < rect.left + rect.width / 2
          ? 'before'
          : 'after'

      target = { over, where }
      setDrag({ id, over, drop: `${where}-${fullRow ? 'y' : 'x'}` })
    }

    const up = () => finish(true)
    const cancel = () => finish(false)
    const key = e => {
      if (e.key === 'Escape') {
        finish(false)
      }
    }

    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('keydown', key)
  }

  const onResizePointerDown = (event, id) => {
    if (event.button !== 0) {
      return
    }

    event.preventDefault()
    event.stopPropagation()

    const section = event.currentTarget.closest('[data-ig-section]')
    const body = section?.querySelector('.ig-body')

    if (!section || !body) {
      return
    }

    const startX = event.clientX
    const startY = event.clientY
    const startW = section.getBoundingClientRect().width
    const startH = body.getBoundingClientRect().height
    const maxW = Math.max(MIN_W, grid.current?.getBoundingClientRect().width ?? startW)
    let latest = null

    const move = e => {
      latest = {
        id,
        w: Math.round(Math.max(MIN_W, Math.min(maxW, startW + e.clientX - startX))),
        h: Math.round(Math.max(MIN_H, Math.min(MAX_SIZE, startH + e.clientY - startY)))
      }
      setLive(latest)
    }

    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      setLive(null)

      if (latest) {
        setSectionSize(id, { w: latest.w, h: latest.h })
      }
    }

    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  return jsxs('div', {
    className: 'ig-tab',
    'data-ig': 'tab',
    children: [
      jsxs(
        'div',
        {
          className: cx('ig-root', (drag || live) && 'is-dragging', hideBars && 'ig-bars-hidden'),
          'data-plugin': ID,
          'data-bars': hideBars ? 'hidden' : 'shown',
          children: [
            jsx('div', {
              className: 'ig-grid',
              ref: grid,
              children: layout.order.map(id =>
                jsx(
                  Section,
                  {
                    def: SECTION_BY_ID[id],
                    collapsed: Boolean(layout.collapsed[id]),
                    hideBars,
                    size: live?.id === id ? live : layout.sizes[id],
                    drop: drag?.over === id ? drag.drop : null,
                    dragging: drag?.id === id,
                    onHeaderPointerDown,
                    onResizePointerDown
                  },
                  id
                )
              )
            }),
            jsx(DetailDialog, {})
          ]
        },
        'root'
      ),
      jsx(BarsToggle, {}, 'toggle')
    ]
  })
}

const renderView = () => jsx(ImageGenView, {})

// --- theme-only stylesheet ----------------------------------------------------------------------------
//
// Colours come from the app's theme variables (`--ui-*`, `--ui-status-warning`) and fonts from the app
// (`font: inherit`, `--font-mono`), so the view follows the Hermes theme. No colour literals.

const CSS = `
.ig-tab{position:relative;height:100%;min-height:0;display:flex;flex-direction:column}
.ig-root{flex:1 1 0;min-height:0;overflow:auto;box-sizing:border-box;padding:12px 12px 52px;color:var(--ui-text-primary);font:inherit;font-size:13px}
.ig-bars-toggle{position:absolute;right:14px;bottom:10px;z-index:6}
.ig-bars-toggle-button{background:var(--dt-card);box-shadow:inset 0 0 0 1px var(--dt-border)}
.ig-bars-toggle-button:hover{background:var(--dt-card);color:var(--ui-text-primary)}
.ig-bars-toggle-button[aria-pressed="true"]{color:var(--ui-accent)}
.ig-bars-toggle-button:focus-visible{outline:2px solid var(--ui-accent);outline-offset:1px}
.ig-root.is-dragging,.ig-root.is-dragging *{user-select:none}
.ig-grid{display:flex;flex-wrap:wrap;align-items:flex-start;gap:12px}
.ig-section{position:relative;box-sizing:border-box;min-width:${MIN_W}px;max-width:100%;display:flex;flex-direction:column;border:1px solid var(--ui-stroke-tertiary);border-radius:8px}
.ig-section.is-dragging{opacity:.5}
.ig-section[data-drop="before-x"]{box-shadow:-3px 0 0 0 var(--ui-accent)}
.ig-section[data-drop="after-x"]{box-shadow:3px 0 0 0 var(--ui-accent)}
.ig-section[data-drop="before-y"]{box-shadow:0 -3px 0 0 var(--ui-accent)}
.ig-section[data-drop="after-y"]{box-shadow:0 3px 0 0 var(--ui-accent)}
.ig-head{display:flex;align-items:center;gap:2px;min-height:30px;padding:0 4px 0 3px;border-bottom:1px solid var(--ui-stroke-tertiary);cursor:grab;user-select:none}
.ig-section.is-collapsed .ig-head{border-bottom:0}
.ig-root.is-dragging .ig-head{cursor:grabbing}
.ig-head-toggle{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 6px;border:0;border-radius:4px;background:transparent;color:var(--ui-text-secondary);font:inherit;cursor:pointer}
.ig-head-toggle:hover{background:var(--ui-control-hover-background);color:var(--ui-text-primary)}
.ig-head-fill{flex:1;align-self:stretch}
.ig-head-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 2px;font-size:12px;font-weight:500;color:var(--ui-text-secondary)}
.ig-bars-hidden .ig-cluster{position:absolute;top:4px;right:4px;z-index:5;min-height:0;gap:1px;padding:1px 2px;border:1px solid var(--dt-border);border-radius:6px;background:var(--dt-card);visibility:hidden}
.ig-bars-hidden .ig-section:hover>.ig-cluster,.ig-bars-hidden .ig-section.is-dragging>.ig-cluster,.ig-bars-hidden .ig-section:has(>.ig-cluster :focus-visible)>.ig-cluster{visibility:visible}
.ig-cluster .ig-head-toggle{height:22px;padding:0 5px}
.ig-cluster-icon{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:3px;color:var(--ui-text-secondary)}
.ig-cluster-icon:focus-visible{outline:2px solid var(--ui-accent);outline-offset:1px}
.ig-bars-hidden .ig-strip{min-height:24px;padding:0 3px}
.ig-head-actions{display:inline-flex;align-items:center;gap:2px}
.ig-grip{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:4px;color:var(--ui-text-quaternary);cursor:grab}
.ig-grip:hover{color:var(--ui-text-secondary);background:var(--ui-control-hover-background)}
.ig-head-toggle:focus-visible,.ig-grip:focus-visible,.ig-warn:focus-visible,.ig-ring:focus-visible,.ig-block-icon:focus-visible,.ig-hist-row:focus-visible,.ig-tile-remove:focus-visible,.ig-suggest-text:focus-visible{outline:2px solid var(--ui-accent);outline-offset:1px}
.ig-body{box-sizing:border-box;min-height:0;padding:10px;display:flex;flex-direction:column;gap:8px}
.ig-body.has-height{overflow:auto}
.ig-resize{position:absolute;right:0;bottom:0;width:16px;height:16px;cursor:nwse-resize;touch-action:none}
.ig-resize::after{content:"";position:absolute;right:3px;bottom:3px;width:6px;height:6px;border-right:2px solid var(--ui-stroke-secondary);border-bottom:2px solid var(--ui-stroke-secondary);border-bottom-right-radius:2px}
.ig-resize:hover::after{border-color:var(--ui-accent)}
.ig-prompt{display:flex;flex-direction:column;gap:8px;flex:1 1 auto;min-height:0}
.ig-textarea{width:100%;box-sizing:border-box;flex:1 1 auto;min-height:96px;resize:vertical}
.ig-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.ig-warn{display:inline-flex;align-items:center;color:var(--ui-status-warning,var(--ui-text-tertiary));cursor:help;border-radius:3px}
.ig-suggest{display:flex;align-items:center;gap:4px;min-width:0;color:var(--ui-text-tertiary)}
.ig-suggest-text{font-family:var(--font-mono);font-size:11.5px;overflow-wrap:anywhere;user-select:text;border-radius:3px}
.ig-shape{width:auto;min-width:84px;flex:none;font-variant-numeric:tabular-nums}
.ig-generate-row{display:flex;justify-content:flex-end;align-items:center;gap:8px;color:var(--ui-text-tertiary)}
.ig-inputs{display:flex;flex-wrap:wrap;gap:8px;align-content:flex-start}
.ig-tile{position:relative;box-sizing:border-box;flex:none;width:120px;height:90px;border:1px solid var(--ui-stroke-secondary);border-radius:6px;display:flex;align-items:center;justify-content:center;overflow:hidden}
.ig-tile img{max-width:100%;max-height:100%;object-fit:contain;display:block}
.ig-tile-empty{border-style:dashed;color:var(--ui-text-tertiary)}
.ig-tile-empty.is-over{border-color:var(--ui-accent);background:var(--ui-row-hover-background)}
.ig-tile-remove{position:absolute;top:3px;right:3px;width:20px;height:20px;padding:0;border:0;border-radius:50%;display:flex;align-items:center;justify-content:center;background:var(--ui-bg-elevated);color:var(--ui-text-secondary);font-size:12px;cursor:pointer;opacity:.9}
.ig-tile-remove:hover{opacity:1;color:var(--ui-text-primary)}
.ig-output{position:relative;flex:1 1 0;min-height:120px;display:flex;align-items:center;justify-content:center}
.ig-output img{max-width:100%;max-height:100%;object-fit:contain;cursor:zoom-in;border-radius:4px}
.ig-output.is-busy img{opacity:.45}
.ig-output-busy{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--ui-text-secondary)}
.ig-empty{display:flex;align-items:center;gap:6px;color:var(--ui-text-tertiary);font-size:12px}
.ig-failure{display:flex;flex-direction:column;align-items:center;gap:6px;max-width:100%;padding:12px;box-sizing:border-box;text-align:center;overflow-wrap:anywhere}
.ig-failure-icon{display:inline-flex;font-size:22px;color:var(--dt-destructive,var(--ui-text-secondary))}
.ig-failure-status{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--dt-destructive,var(--ui-text-primary))}
.ig-failure-text{font-size:12px;color:var(--ui-text-secondary);user-select:text}
.ig-log-wrap{flex:1 1 0;min-height:80px;display:flex}
.ig-body:not(.has-height) .ig-log-wrap{flex:none;height:240px}
.ig-log{flex:1 1 auto;min-height:0;user-select:text}
.ig-quota{display:flex;flex-direction:column;align-items:center;gap:6px;padding:4px 0}
.ig-ring{position:relative;width:104px;height:104px;border-radius:50%}
.ig-ring svg{display:block;transform:rotate(-90deg)}
.ig-ring-track{stroke:var(--ui-stroke-tertiary)}
.ig-ring-value{stroke:var(--ui-accent);transition:stroke-dashoffset .4s}
.ig-ring-text{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--ui-text-primary)}
.ig-quota-reset{font-size:11.5px;color:var(--ui-text-tertiary);font-variant-numeric:tabular-nums}
.ig-hist{display:flex;flex-direction:column;gap:2px}
.ig-hist-row{display:flex;align-items:center;gap:8px;width:100%;padding:4px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.ig-hist-row:hover{background:var(--ui-row-hover-background)}
.ig-hist-thumb{flex:none;width:44px;height:44px;border-radius:4px;object-fit:cover;background:var(--ui-bg-tertiary)}
.ig-hist-thumb-empty{display:flex;align-items:center;justify-content:center;color:var(--ui-text-tertiary)}
.ig-hist-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--ui-text-secondary)}
.ig-hist-row.is-failed .ig-hist-text{color:var(--ui-text-tertiary)}
.ig-hist-more{display:flex;align-items:center;justify-content:center;gap:6px;padding:6px 0 2px;color:var(--ui-text-tertiary)}
.ig-detail-title{font-size:13px;font-weight:600;font-family:var(--font-mono)}
.ig-detail{min-width:0;display:flex;flex-direction:column;gap:12px;color:var(--ui-text-primary);font-size:12px}
.ig-detail-top{display:flex;gap:16px;flex-wrap:wrap;align-items:flex-start}
.ig-detail-top>*{flex:1 1 340px;min-width:0}
.ig-detail-image{display:flex;flex-direction:column;gap:8px;align-items:flex-start}
.ig-detail-image>img{max-width:100%;max-height:58vh;object-fit:contain;border-radius:6px}
.ig-block{display:flex;flex-direction:column;gap:4px;min-width:0}
.ig-block-head{display:flex;align-items:center;gap:6px;color:var(--ui-text-tertiary)}
.ig-block-icon{display:inline-flex;border-radius:3px}
.ig-fields{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:3px 12px;align-content:start}
.ig-field-key{color:var(--ui-text-tertiary);font-family:var(--font-mono);font-size:11px}
.ig-field-val{font-family:var(--font-mono);font-size:11px;overflow-wrap:anywhere;user-select:text}
.ig-pre{max-height:320px;user-select:text}
`

function installStyle(ctx) {
  if (typeof document === 'undefined' || !document.head) {
    return
  }

  const el = document.createElement('style')

  el.setAttribute('data-plugin', ID)
  el.textContent = CSS
  document.head.appendChild(el)
  ctx.onDispose?.(() => el.remove())
}

// --- opening the page ---------------------------------------------------------------------------------

const openPage = () => host?.navigate?.(ROUTE_PATH)

export default {
  id: ID,
  name: TITLE,
  description: 'Generate images on your ChatGPT plan, with every reply header, the JSON reply, the image quota and a saved history.',
  register(ctx) {
    // A registration that was not disposed must not save this one's reset into the stored form.
    stopKeepingForm?.()
    runtime.ctx = ctx
    resetState()
    S.layout.set(normalizeLayout(storageGet(STORAGE_LAYOUT, null)))
    S.prefs.set(normalizePrefs(storageGet(STORAGE_PREFS, null)))
    S.form.set(normalizeForm(storageGet(STORAGE_FORM, null)))
    const stopKeeping = keepForm()
    stopKeepingForm = stopKeeping
    installStyle(ctx)

    // Settings → Plugins → Image Gen. `?.` keeps the plugin loading on hosts without settings pages.
    const removeSettingsPage = ctx.registerSettingsPage?.({
      id: 'settings',
      title: TITLE,
      icon: PLUGIN_ICON,
      render: () => jsx(SettingsPage, {})
    })

    // The page and its left sidebar row, the way the app's Kanban plugin and the SDK doc pair them
    // (app/routes.ts: ROUTES_AREA, SIDEBAR_NAV_AREA and SidebarNavContribution { codicon, label, path }).
    ctx.register({ id: 'page', area: ROUTES_AREA, title: TITLE, data: { path: ROUTE_PATH }, render: renderView })
    ctx.register({ id: 'nav', area: SIDEBAR_NAV_AREA, data: { codicon: PLUGIN_ICON, label: TITLE, path: ROUTE_PATH } })

    const command = {
      id: `${ID}.open`,
      label: 'Open Image Gen',
      keywords: ['image', 'generate', 'picture', 'gpt-image', 'chatgpt'],
      run: () => openPage()
    }

    if (icons && typeof icons === 'object' && icons.ImageIcon) {
      command.icon = icons.ImageIcon
    }

    ctx.register({ id: 'open-command', area: PALETTE_AREA, data: command })

    // A run that was waiting when the plugin last unloaded: keep polling it.
    const pending = storageGet(STORAGE_PENDING, null)

    if (pending && typeof pending === 'object' && typeof pending.id === 'string' && RUN_ID.test(pending.id)) {
      startRun(
        {
          id: pending.id,
          startedAt: finiteOrNull(pending.startedAt) ?? Date.now(),
          endpoint: pending.endpoint,
          requestBody: pending.requestBody,
          inputCount: finiteOrNull(pending.inputCount) ?? 0
        },
        true
      )
    }

    ctx.onDispose?.(() => {
      runtime.cancelPoll?.()
      runtime.cancelPoll = null

      try {
        removeSettingsPage?.()
      } catch {
        // The host already removed it.
      }

      stopKeeping()

      if (stopKeepingForm === stopKeeping) {
        stopKeepingForm = null
      }

      if (runtime.ctx === ctx) {
        runtime.ctx = null
      }
    })
  }
}
