// Layout check for the image-gen desktop half: builds the test page around the plugin, opens it in
// headless Chromium over the DevTools pipe, drives each scenario with real mouse, keyboard and file
// input, waits until the page shows the scenario's state, and saves one screenshot per scenario.
//
// Usage, from the repository root (after the one-time `npm ci --prefix tests`):
//   /root/.hermes/node/bin/node tests/layout/shoot.mjs --out tests/layout/out [path/to/plugin.js]
// Options: --out DIR (default tests/layout/out; each run gets its own timestamped folder),
//          --theme dark|light, --browser shell|chrome (headless shell or full Chromium),
//          --only name,name, --height PX (viewport height, default 1300), --timeout SECONDS.
// The plugin path comes from the positional argument, else IMAGE_GEN_PLUGIN, else desktop/plugin.js.
// Exit code 0 when every scenario reached its state, 1 otherwise, 2 for a harness failure.
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { readSdkSurface, staticPluginChecks } from '../desktop_smoke/sdk-surface.mjs'
import { encodePng, paints } from './fake-backend.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TESTS = path.resolve(HERE, '..')
const BROWSERS = {
  shell: '/root/.cache/ms-playwright/chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell',
  chrome: '/root/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome'
}

// ---------------------------------------------------------------------------------------------
// arguments

const argv = process.argv.slice(2)
const opt = { out: 'tests/layout/out', theme: 'dark', browser: 'shell', only: null, height: 1300, timeout: 420 }
const positional = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a.startsWith('--')) {
    const [k, inline] = a.slice(2).split('=')
    const v = inline ?? argv[++i]
    if (!(k in opt)) {
      console.error(`unknown option --${k}`)
      process.exit(2)
    }
    opt[k] = k === 'height' || k === 'timeout' ? Number(v) : k === 'only' ? v.split(',') : v
  } else positional.push(a)
}
const pluginPath = path.resolve(positional[0] || process.env.IMAGE_GEN_PLUGIN || path.join(TESTS, '../desktop/plugin.js'))
// The Chromium binary: IMAGE_GEN_CHROMIUM when set (CI), else this VPS's Playwright cache.
const browserBin = process.env.IMAGE_GEN_CHROMIUM || BROWSERS[opt.browser]
const outRoot = path.resolve(opt.out === 'tests/layout/out' ? path.join(HERE, 'out') : opt.out)
const pad = n => String(n).padStart(2, '0')
const now = new Date()
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
const runName = `${path.basename(path.dirname(pluginPath))}-${path.basename(pluginPath, '.js')}`.replace(/[^\w.-]+/g, '_')
let runDir = path.join(outRoot, `${stamp}-${runName}`)
for (let n = 2; fs.existsSync(runDir); n++) runDir = path.join(outRoot, `${stamp}-${runName}-${n}`)
const buildDir = path.join(runDir, 'build')
fs.mkdirSync(buildDir, { recursive: true })

const log = (...a) => console.log(...a)
log(`plugin:      ${pluginPath}`)
log(`screenshots: ${runDir}`)

// ---------------------------------------------------------------------------------------------
// browser lifetime: Chromium runs in its own process group with a unique profile folder, and every
// process whose command line names that folder is killed at the end, whatever happens.

let browser = null
let userDataDir = null
function processesOf(dir) {
  const pids = []
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      if (fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').includes(dir)) pids.push(Number(entry))
    } catch {}
  }
  return pids
}
function killBrowser() {
  if (!userDataDir) return []
  if (browser?.pid) {
    try {
      process.kill(-browser.pid, 'SIGKILL')
    } catch {}
  }
  let left = []
  for (let i = 0; i < 30; i++) {
    left = processesOf(userDataDir).filter(p => p !== process.pid)
    if (!left.length) break
    for (const p of left) {
      try {
        process.kill(p, 'SIGKILL')
      } catch {}
    }
    execFileSync('sleep', ['0.1'])
  }
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true })
  } catch {}
  return left
}
let cleaned = false
function cleanup() {
  if (cleaned) return
  cleaned = true
  const left = killBrowser()
  if (left.length) console.error(`WARNING: Chromium processes still running: ${left.join(' ')}`)
}
process.on('exit', cleanup)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    cleanup()
    process.exit(2)
  })
}
const watchdog = setTimeout(() => {
  console.error(`harness timeout after ${opt.timeout} s`)
  cleanup()
  process.exit(2)
}, opt.timeout * 1000)
watchdog.unref()

// ---------------------------------------------------------------------------------------------
// build: bundle, CSS, page

// The default skin's palette (DEFAULT_SKIN_NAME 'nous', apps/shared/src/theme-presets.ts) as the
// inline root variables themes/context.tsx applyTheme() sets. Simplified: the contrast and hue
// helpers it runs on a few values (--dt-primary-solid, --ui-success) are left out.
async function themeVars(srcDir, mode) {
  const file = path.resolve(srcDir, '../../shared/src/theme-presets.ts')
  const fallback = { '--harness-theme': 'missing' }
  if (!fs.existsSync(file)) return fallback
  const { transformSync } = await import('esbuild')
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'esm' })
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  const preset = mod.THEME_PRESET_PALETTES?.nous
  if (!preset) return fallback
  const dark = mode !== 'light'
  const c = dark ? preset.darkColors ?? preset.colors : preset.colors
  const midground = c.midground ?? c.ring
  return {
    'color-scheme': dark ? 'dark' : 'light',
    '--theme-foreground': c.foreground,
    '--theme-primary': c.primary,
    '--theme-secondary': c.secondary,
    '--theme-accent-soft': c.accent,
    '--theme-midground': midground,
    '--theme-warm': c.primary,
    '--theme-background-seed': c.background,
    '--theme-sidebar-seed': c.sidebarBackground ?? c.background,
    '--theme-card-seed': c.card,
    '--theme-elevated-seed': c.popover,
    '--theme-bubble-seed': c.userBubble ?? c.popover,
    '--theme-mix-chrome': dark ? '74%' : '92%',
    '--theme-mix-sidebar': '100%',
    '--theme-mix-card': dark ? '38%' : '22%',
    '--theme-mix-elevated': dark ? '46%' : '28%',
    '--theme-mix-bubble': dark ? '46%' : '0%',
    '--dt-primary-foreground': c.primaryForeground,
    '--dt-secondary-foreground': c.secondaryForeground,
    '--dt-accent-foreground': c.accentForeground,
    '--dt-border': c.border,
    '--dt-input': c.input,
    '--dt-ring': c.ring,
    '--dt-muted': c.muted,
    '--dt-midground-foreground': c.midgroundForeground ?? '#ffffff',
    '--dt-primary-solid': c.primary,
    '--dt-primary-solid-foreground': '#fcfcfc',
    '--dt-composer-ring': c.composerRing ?? midground,
    '--dt-destructive': c.destructive,
    '--dt-destructive-foreground': c.destructiveForeground,
    '--dt-sidebar-border': c.sidebarBorder ?? c.border,
    '--dt-user-bubble-border': c.userBubbleBorder ?? c.border
  }
}

async function buildPage(surface) {
  const names = surface.exportNames.filter(n => /^[A-Za-z_$][\w$]*$/.test(n))
  const pageData = { ...surface, theme: await themeVars(surface.srcDir, opt.theme) }
  const sdkShim = `const m = globalThis.__HERMES_PLUGIN_SDK__;\nexport default m.default ?? m;\nexport const { ${names.join(', ')} } = m;\n`
  const harnessPlugin = {
    name: 'harness',
    setup(b) {
      b.onResolve({ filter: /^harness:plugin$/ }, () => ({ path: pluginPath }))
      b.onResolve({ filter: /^harness:surface$/ }, () => ({ path: 'surface', namespace: 'harness' }))
      b.onResolve({ filter: /^@hermes\/plugin-sdk$/ }, () => ({ path: 'sdk-shim', namespace: 'harness' }))
      // The app's loader allows the plugin only these specifiers; refuse anything else here too.
      b.onResolve({ filter: /.*/ }, args => {
        if (args.importer === pluginPath && !surface.allowedSpecifiers.includes(args.path)) {
          return { errors: [{ text: `unsupported import "${args.path}" (the app's loader allows only ${surface.allowedSpecifiers.join(', ')})` }] }
        }
        return undefined
      })
      b.onLoad({ filter: /.*/, namespace: 'harness' }, args =>
        args.path === 'surface' ? { contents: JSON.stringify(pageData), loader: 'json' } : { contents: sdkShim, loader: 'js', resolveDir: TESTS }
      )
    }
  }
  await build({
    entryPoints: [path.join(HERE, 'page-entry.mjs')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    outfile: path.join(buildDir, 'bundle.js'),
    nodePaths: [path.join(TESTS, 'node_modules')],
    define: { 'process.env.NODE_ENV': '"development"' },
    sourcemap: 'inline',
    logLevel: 'silent',
    plugins: [harnessPlugin]
  })

  // CSS: the app's own styles.css (theme variables, base layer, utilities) compiled with Tailwind
  // over the app's source folder, so the page has the classes the app has and no others: a class
  // only the plugin uses stays unstyled here as it would in the app. Fonts and the packages this
  // folder lacks (typography, tw-shimmer, katex) are left out.
  const src = surface.srcDir
  let css = fs.readFileSync(path.join(src, 'styles.css'), 'utf8')
  css = css
    .replace(/^@import\s+'tailwindcss';/m, `@import "${path.join(TESTS, 'node_modules/tailwindcss/index.css')}" source(none);\n@source "${src}";`)
    .replace(/^@import\s+'\.\/(app\/[^']+)';/gm, (_, p) => `@import "${path.join(src, p)}";`)
    .replace(/^@import\s+'[^.][^']*';\s*$/gm, '')
    .replace(/^@plugin[^\n]*$/gm, '')
    .replace(/@font-face\s*\{[^}]*\}/g, '')
  fs.writeFileSync(path.join(buildDir, 'app.in.css'), css)
  execFileSync(path.join(TESTS, 'node_modules/.bin/tailwindcss'), ['-i', path.join(buildDir, 'app.in.css'), '-o', path.join(buildDir, 'app.css')], { stdio: 'pipe' })
  for (const f of ['codicon.css', 'codicon.ttf']) fs.copyFileSync(path.join(TESTS, 'node_modules/@vscode/codicons/dist', f), path.join(buildDir, f))
  fs.copyFileSync(path.join(HERE, 'page.html'), path.join(buildDir, 'page.html'))

  // Five input images for the inputs scenario.
  const files = []
  for (let i = 0; i < 5; i++) {
    const w = 200 + i * 20
    const h = 150 - i * 10
    const file = path.join(buildDir, `input-${i + 1}.png`)
    fs.writeFileSync(file, encodePng(w, h, paints.tile(w, h, i * 70)))
    files.push(file)
  }
  return { pageUrl: pathToFileURL(path.join(buildDir, 'page.html')).href, inputFiles: files }
}

// ---------------------------------------------------------------------------------------------
// DevTools over --remote-debugging-pipe

function startBrowser(reuseDir = null) {
  // IMAGE_GEN_CHROMIUM names the binary on a machine without this VPS's Playwright cache (CI).
  const bin = browserBin
  const from = process.env.IMAGE_GEN_CHROMIUM ? 'IMAGE_GEN_CHROMIUM' : `--browser ${opt.browser}`
  if (!bin || !fs.existsSync(bin)) throw new Error(`no Chromium binary for ${from} at ${bin}`)
  // A restart passes the same profile folder back in, so the page's localStorage is the one the
  // last Chromium wrote to disk.
  userDataDir = reuseDir || fs.mkdtempSync(path.join(os.tmpdir(), 'image-gen-layout-chrome-'))
  const args = [
    '--headless',
    '--remote-debugging-pipe',
    `--user-data-dir=${userDataDir}`,
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--mute-audio',
    '--disable-dev-shm-usage',
    '--force-color-profile=srgb',
    '--font-render-hinting=none',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    `--window-size=1440,${opt.height}`
  ]
  browser = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], detached: true })
  const proc = browser
  const stderr = []
  browser.stdio[2].on('data', d => stderr.push(String(d)))
  const exited = new Promise(r => proc.on('exit', code => r(code)))
  browser.on('exit', code => {
    if (!cleaned && !proc.quitting) console.error(`Chromium exited (${code}). ${stderr.join('').slice(-800)}`)
  })
  const writer = browser.stdio[3]
  const reader = browser.stdio[4]
  let nextId = 1
  const pending = new Map()
  const listeners = new Set()
  let buf = ''
  reader.on('data', chunk => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\0')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i))
      buf = buf.slice(i + 1)
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, method } = pending.get(msg.id)
        pending.delete(msg.id)
        msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)
      } else if (msg.method) listeners.forEach(fn => fn(msg))
    }
  })
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject, method })
      writer.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`)
    })
  const on = (method, fn) => {
    const l = msg => msg.method === method && fn(msg.params, msg.sessionId)
    listeners.add(l)
    return () => listeners.delete(l)
  }
  // Quit this Chromium completely, as a user quits the app: Browser.close, then wait for the
  // process to exit and for no process naming the profile folder to be left. The folder stays.
  const quit = async () => {
    proc.quitting = true
    const dir = userDataDir
    send('Browser.close').catch(() => {})
    const code = await Promise.race([exited, sleep(10000).then(() => 'timeout')])
    let left = []
    for (let i = 0; i < 50; i++) {
      left = processesOf(dir).filter(p => p !== process.pid)
      if (!left.length) break
      await sleep(100)
    }
    return { code, left }
  }
  return { send, on, quit }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function openPage(cdp) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  const send = (m, p) => cdp.send(m, p, sessionId)
  await send('Page.enable')
  await send('Runtime.enable')
  await send('DOM.enable')
  // Set once, before any page loads, so nothing lays out at one size and is shot at another.
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: opt.height, deviceScaleFactor: 1, mobile: false })
  const consoleLines = []
  cdp.on('Runtime.exceptionThrown', (p, s) => s === sessionId && consoleLines.push(`exception: ${p.exceptionDetails?.exception?.description || p.exceptionDetails?.text}`))

  const evaluate = async (expression, { returnByValue = true } = {}) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue })
    if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`)
    return returnByValue ? r.result.value : r.result
  }
  const waitFor = async (what, expression, timeoutMs = 8000) => {
    const end = Date.now() + timeoutMs
    let last
    while (Date.now() < end) {
      last = await evaluate(expression).catch(e => ({ __error: e.message }))
      if (last && !last.__error) return last
      await sleep(100)
    }
    throw new Error(`timed out waiting for ${what}${last?.__error ? ` (${last.__error})` : ''}`)
  }
  const frames = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))')
  const mouse = (type, x, y, buttons = 0, extra = {}) =>
    send('Input.dispatchMouseEvent', { type, x, y, buttons, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1, ...extra })
  const click = async p => {
    await mouse('mouseMoved', p.x, p.y)
    await mouse('mousePressed', p.x, p.y, 1)
    await mouse('mouseReleased', p.x, p.y, 0)
  }
  // Real pointer input from `from` to `to`. If the page starts an HTML5 drag, Chromium hands the
  // drag data back and the drag is finished with real drag events at the same points.
  const drag = async (from, to, steps = 16) => {
    let intercepted = null
    const off = cdp.on('Input.dragIntercepted', (p, s) => s === sessionId && (intercepted = p.data))
    await send('Input.setInterceptDrags', { enabled: true })
    await mouse('mouseMoved', from.x, from.y)
    await mouse('mousePressed', from.x, from.y, 1)
    let x = from.x
    let y = from.y
    for (let i = 1; i <= steps; i++) {
      x = Math.round(from.x + ((to.x - from.x) * i) / steps)
      y = Math.round(from.y + ((to.y - from.y) * i) / steps)
      await mouse('mouseMoved', x, y, 1)
      await sleep(20)
      if (intercepted) break
    }
    let how = 'pointer'
    if (intercepted) {
      how = 'html5 drag'
      await send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data: intercepted })
      for (let i = 1; i <= 6; i++) {
        const dx = Math.round(x + ((to.x - x) * i) / 6)
        const dy = Math.round(y + ((to.y - y) * i) / 6)
        await send('Input.dispatchDragEvent', { type: 'dragOver', x: dx, y: dy, data: intercepted })
        await sleep(20)
      }
      await send('Input.dispatchDragEvent', { type: 'drop', x: to.x, y: to.y, data: intercepted })
    }
    await sleep(40)
    await mouse('mouseReleased', to.x, to.y, 0)
    await send('Input.setInterceptDrags', { enabled: false })
    off()
    return how
  }
  // `hold`: { pointer: {x, y}, ready: expression } keeps the pointer at that spot (a hover state)
  // instead of moving it off the view, and waits for `ready` before the picture.
  const screenshot = async (file, clip, hold) => {
    // Pointer off the view (no hover state left from the last click), transitions finished.
    if (hold?.pointer) await mouse('mouseMoved', hold.pointer.x, hold.pointer.y)
    else await mouse('mouseMoved', 110, opt.height - 12)
    if (hold?.ready) await waitFor('the held state before the screenshot', hold.ready, 4000)
    await evaluate(
      `new Promise(r => { const end = Date.now() + 1500; const tick = () => (document.getAnimations().every(a => a.playState !== 'running' || a.effect?.getComputedTiming?.().iterations === Infinity) || Date.now() > end) ? r(true) : setTimeout(tick, 50); tick() })`
    )
    await frames()
    const r = await send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: clip.scale ?? 1 } } : {}) })
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'))
  }
  return { send, evaluate, waitFor, frames, mouse, click, drag, screenshot, consoleLines }
}

// ---------------------------------------------------------------------------------------------
// scenarios

const P = expr => `window.__harness.probe.${expr}`
const J = v => JSON.stringify(v)

async function load(page, url, { fresh = true, query = '' } = {}) {
  const u = `${url}?theme=${opt.theme}${fresh ? '&fresh=1' : ''}${query}`
  await page.send('Page.navigate', { url: u })
  const ready = await page.waitFor('the plugin to register', `window.__harness && window.__harness.ready`, 15000)
  if (ready !== true) throw new Error(`the page failed to load the plugin: ${await page.evaluate('window.__harness.errors.join(" | ")')}`)
}

// Click the plugin's entry in the stand-in sidebar, then wait for its page.
async function openView(page, notes) {
  const btn = await page.evaluate(`(() => { const b = document.querySelector('[data-harness-nav]'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
  if (!btn) throw new Error('the stand-in sidebar has no entry from the plugin')
  await page.click(btn)
  await page.waitFor('the view to open', `window.__harness.workspace()`, 5000)
  await settle(page)
  const s = await page.evaluate(P('sections()'))
  notes.push(`sections found by ${s.how}: ${s.list.map(x => x.key).join(', ') || 'none'}`)
  return s
}

// Wait until the view has made its first rest calls and every image in it has loaded.
async function settle(page) {
  await page.waitFor(
    'the view to load its data',
    `(() => { const H = window.__harness; const log = H.backend.log; if (!log.length) return false; const quiet = Date.now() - log[log.length - 1].t > 400; const imgs = [...document.querySelectorAll('[data-harness-workspace] img')]; return quiet && imgs.every(i => i.complete) })()`,
    8000
  )
}

const order = async page => (await page.evaluate(P('sections()'))).list.map(s => s.key)

// Section bars helpers. The names are the section labels plugin.js gives each section.
const SECTION_NAMES = { prompt: 'Prompt', inputs: 'Input images', output: 'Latest output', api: 'API output', quota: 'Image quota', history: 'History' }
const barsOf = page => page.evaluate(P('bars()'))
const headOf = key => `${P('bars()')}.sections.find(s => s.key === ${J(key)})`
const offView = page => page.mouse('mouseMoved', 110, opt.height - 12)

async function clickToggle(page) {
  const b = await barsOf(page)
  if (!b.toggle) throw new Error('no section bars toggle in the tab')
  const p = { x: Math.round(b.toggle.rect.x + b.toggle.rect.w / 2), y: Math.round(b.toggle.rect.y + b.toggle.rect.h / 2) }
  await page.click(p)
  return b.toggle
}

// Turn Hide section bars on with the tab's toggle, as a user would, and wait for every bar to go.
async function hideBars(page, notes) {
  const before = await clickToggle(page)
  await page.waitFor('the section bars to hide', `${P('bars()')}.mode === 'hidden'`, 3000)
  await offView(page)
  await page.waitFor('every bar to leave the layout', `${P('bars()')}.sections.every(s => s.collapsed || (!s.headVisible && !s.headInFlow))`, 3000)
  notes?.push(`clicked the tab toggle (tooltip ${J(before.label)}): bars hidden`)
}

// Put the pointer on a section's middle and wait until its corner cluster is visible.
async function hoverSection(page, key) {
  const p = await page.evaluate(P(`point('section', ${J(key)})`))
  if (!p) throw new Error(`no ${key} section`)
  const at = { x: p.x, y: Math.round(p.rect.y + Math.min(p.rect.h / 2, 120)) }
  await page.mouse('mouseMoved', at.x, at.y)
  await page.waitFor(`the ${key} section's cluster to show`, `${headOf(key)}?.headVisible === true`, 3000)
  return { ...at, rect: p.rect }
}

// One snapshot of the four things a user arranges: order, collapsed sections, one section's size,
// and the bars setting.
const arrangement = (page, resizedKey) =>
  page.evaluate(
    `(() => { const b = ${P('bars()')}; const r = b.sections.find(s => s.key === ${J(resizedKey)}); return { order: b.sections.map(s => s.key).join(', '), collapsed: b.sections.filter(s => s.collapsed).map(s => s.key).join(', ') || 'none', size: r ? r.rect.w + 'x' + r.rect.h : 'missing', bars: b.mode } })()`
  )
function compareArrangement(expected, got, notes, when) {
  const lost = []
  for (const [k, label] of [['order', 'section order'], ['collapsed', 'collapsed sections'], ['size', 'resized section size'], ['bars', 'Hide section bars']]) {
    const ok = expected[k] === got[k]
    notes.push(`${when}: ${label} ${ok ? 'came back' : 'LOST'} (saved ${J(expected[k])}, now ${J(got[k])})`)
    if (!ok) lost.push(label)
  }
  if (lost.length) throw new Error(`${when}: not restored: ${lost.join(', ')}`)
}

// Wait for the view to show its sections after an open, with the bar mode known.
async function viewReady(page) {
  await page.waitFor('the view to show its sections', `${P('bars()')}.sections.length === 6`, 5000)
}

// The form a user fills in: the prompt, the shape, quality and background pickers, and the input
// images by name (only those whose picture has loaded).
const FORM_STATE = `(() => {
  const sec = k => document.querySelector('[data-harness-workspace] [data-section="' + k + '"]')
  const p = sec('prompt')
  const imgs = [...(sec('inputs')?.querySelectorAll('[data-ig="input"] img') ?? [])]
  return {
    prompt: p?.querySelector('textarea')?.value ?? null,
    shape: p?.querySelector('[data-ig="aspect"] [data-slot="select-value"]')?.textContent.trim() ?? null,
    quality: p?.querySelector('[data-ig="quality"] [aria-pressed="true"]')?.textContent.trim() ?? null,
    background: p?.querySelector('[data-ig="background"] [aria-pressed="true"]')?.textContent.trim() ?? null,
    inputs: imgs.filter(i => i.complete && i.naturalWidth > 0).map(i => i.alt).join(', ') || 'none'
  }
})()`
const formState = page => page.evaluate(FORM_STATE)

// The open list of the shape picker: its groups with their labels and options, and its box.
const OPEN_SHAPES = `(() => {
  const list = [...document.querySelectorAll('[role=listbox]')].find(l => !l.hidden && l.getBoundingClientRect().height > 0)
  if (!list) return null
  const r = list.getBoundingClientRect()
  return {
    groups: [...list.querySelectorAll('[role=group]')].map(g => ({ label: g.firstElementChild?.textContent.trim(), options: [...g.querySelectorAll('[role=option]')].map(o => o.textContent.trim()) })),
    rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
  }
})()`
const SHAPE_GROUPS = [
  { label: 'Square', options: ['1:1'] },
  { label: 'Landscape', options: ['5:4', '4:3', '3:2', '16:10', '16:9', '2:1', '21:9', '3:1'] },
  { label: 'Portrait', options: ['4:5', '3:4', '2:3', '9:16', '1:2', '1:3'] }
]

// Center of an element in the view, scrolled into view first; null when it is missing.
const centerIn = (page, selector) =>
  page.evaluate(`(() => { const el = document.querySelector(${J(selector)}); if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)

// Open the shape picker with a click on it and wait for its list.
async function openShapes(page) {
  const trigger = await centerIn(page, '[data-harness-workspace] [data-section="prompt"] [data-ig="aspect"] [role=combobox]')
  if (!trigger) throw new Error('no shape picker in the prompt section')
  await page.click(trigger)
  return page.waitFor('the open list of shapes', OPEN_SHAPES, 3000)
}

// Fill the form as a user does: type the prompt, pick a shape from the list, press quality and
// background, and add input images through the section's file input.
async function fillForm(page, { prompt, shape, quality, background, files }) {
  await page.click(await page.evaluate(P("point('textarea')")))
  await page.send('Input.insertText', { text: prompt })
  await openShapes(page)
  const option = await page.evaluate(
    `(() => { const o = [...document.querySelectorAll('[role=listbox]:not([hidden]) [role=option]')].find(x => x.textContent.trim() === ${J(shape)}); if (!o) return null; o.scrollIntoView({ block: 'nearest' }); const r = o.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`
  )
  if (!option) throw new Error(`no ${shape} in the shape list`)
  await page.click(option)
  await page.waitFor(`the shape picker to show ${shape}`, `${FORM_STATE}.shape === ${J(shape)}`, 3000)
  for (const [ig, label] of [['quality', quality], ['background', background]]) {
    const b = await page.evaluate(
      `(() => { const b = [...document.querySelectorAll('[data-harness-workspace] [data-ig=${J(ig)}] button')].find(x => x.textContent.trim() === ${J(label)}); if (!b) return null; b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`
    )
    if (!b) throw new Error(`no ${label} button in the ${ig} picker`)
    await page.click(b)
    await page.waitFor(`${ig} ${label} to be picked`, `${FORM_STATE}.${ig} === ${J(label)}`, 3000)
  }
  const input = await page.evaluate(P('fileInput()'), { returnByValue: false })
  if (!input.objectId) throw new Error('no file input in the input section')
  await page.send('DOM.setFileInputFiles', { files, objectId: input.objectId })
  await page.waitFor(`${files.length} input images to show`, `${FORM_STATE}.inputs.split(', ').length === ${files.length}`, 5000)
}

// The list of kept input images in the plugin's IndexedDB database, or null when it has none. The
// database is opened only when it exists, so a check never creates it.
const KEPT_INPUTS = `(async () => {
  if (!(await indexedDB.databases()).some(d => d.name === 'hermes.plugin.image-gen')) return null
  return await new Promise(resolve => {
    const r = indexedDB.open('hermes.plugin.image-gen')
    r.onerror = () => resolve(null)
    r.onsuccess = () => {
      const db = r.result
      try {
        const t = db.transaction('inputs', 'readonly')
        const g = t.objectStore('inputs').get('order')
        t.oncomplete = () => (db.close(), resolve(g.result ?? null))
        t.onerror = () => (db.close(), resolve(null))
      } catch {
        db.close()
        resolve(null)
      }
    }
  })
})()`

// The form must come back as it was saved; the images arrive from the database a moment later.
async function compareForm(page, expected, notes, when) {
  const got = await page.waitFor(`the form to come back ${when}`, `(() => { const f = ${FORM_STATE}; return JSON.stringify(f) === ${J(JSON.stringify(expected))} && f })()`, 6000).catch(() => null)
  const now = got || (await formState(page))
  const lost = []
  for (const [k, label] of [['prompt', 'prompt'], ['shape', 'shape'], ['quality', 'quality'], ['background', 'background'], ['inputs', 'input images']]) {
    const ok = expected[k] === now[k]
    notes.push(`${when}: ${label} ${ok ? 'came back' : 'LOST'} (saved ${J(expected[k])}, now ${J(now[k])})`)
    if (!ok) lost.push(label)
  }
  if (lost.length) throw new Error(`${when}: not restored: ${lost.join(', ')}`)
}

function scenarios(ctx) {
  const { url, inputFiles } = ctx
  return [
    {
      name: 'default-layout',
      async run(page, notes) {
        await load(page, url)
        const s = await openView(page, notes)
        // The palette command opens the same page: the view must stay one page, opened from the
        // sidebar entry, with no title-bar button and no workspace tab.
        await page.evaluate('window.__harness.openViaPalette()')
        await page.waitFor('the palette to leave the page open', `window.__harness.navigated.length >= 2`, 3000)
        const ws = await page.evaluate('window.__harness.workspace()')
        const tabs = await page.evaluate(`document.querySelectorAll('[data-harness-tab]').length`)
        const entry = await page.evaluate(`(() => { const b = document.querySelector('[data-harness-nav]'); return b ? { path: b.getAttribute('data-harness-nav'), label: b.textContent.trim(), icon: b.querySelector('[data-codicon]')?.getAttribute('data-codicon') ?? null } : null })()`)
        const extra = await page.evaluate(`({ tools: document.querySelectorAll('[data-harness-tool]').length, workspaceTabs: window.__harness.opened.length, navigated: window.__harness.navigated })`)
        notes.push(`sidebar entry ${J(entry)}; sidebar entry then palette command: ${tabs - 1} plugin page, workspace ${J(ws)}, navigated ${J(extra.navigated)}, title-bar buttons ${extra.tools}, workspace tabs opened ${extra.workspaceTabs}`)
        await settle(page)
        if (s.list.length !== 6) throw new Error(`expected six sections, found ${s.list.length}`)
        if (ws?.route !== '/image-gen' || entry?.path !== '/image-gen' || entry?.label !== 'Image Gen') throw new Error('the sidebar entry and the palette should open the page at /image-gen')
        if (extra.tools || extra.workspaceTabs) throw new Error('the plugin should register no title-bar button and open no workspace tab')
      }
    },
    {
      name: 'all-collapsed',
      async run(page, notes) {
        await load(page, url)
        const s = await openView(page, notes)
        for (const sec of s.list) {
          const before = (await page.evaluate(P('sections()'))).list.find(x => x.key === sec.key)
          const p = await page.evaluate(P(`point('collapse', ${J(sec.key)})`))
          if (!p) throw new Error(`no collapse control found in the ${sec.key} section`)
          await page.click(p)
          await page.waitFor(
            `the ${sec.key} section to collapse`,
            `(() => { const x = ${P('sections()')}.list.find(s => s.key === ${J(sec.key)}); return x && (x.collapsedAttr === 'true' || x.rect.h < ${before.rect.h} - 10) })()`,
            3000
          )
        }
        await page.evaluate(P('scrollTop()'))
        const after = (await page.evaluate(P('sections()'))).list
        notes.push(`heights after: ${after.map(x => `${x.key} ${x.rect.h}px (header ${x.headerH}px)`).join(', ')}`)
        const open = after.filter(x => x.rect.h > x.headerH + 16)
        if (open.length) throw new Error(`taller than their header: ${open.map(x => x.key).join(', ')}`)
      }
    },
    {
      name: 'reordered',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        const before = await order(page)
        const src = before[0]
        const dst = before[2]
        const from = await page.evaluate(P(`point('drag', ${J(src)})`))
        if (!from) throw new Error(`no drag handle found in the ${src} section`)
        const target = await page.evaluate(P(`point('section', ${J(dst)})`))
        const to = { x: Math.round(target.rect.x + target.rect.w * 0.75), y: Math.round(target.rect.y + Math.min(target.rect.h * 0.75, target.rect.h - 8)) }
        const how = await page.drag(from, to)
        notes.push(`dragged ${src} by its ${from.how} onto the right/lower part of ${dst} with ${how} input`)
        await page.waitFor('the section order to change', `${J(before)}.join() !== ${P('sections()')}.list.map(s => s.key).join()`, 3000)
        await sleep(300)
        await page.evaluate(P('scrollTop()'))
        const after = await order(page)
        ctx.reordered = after
        notes.push(`order before: ${before.join(', ')}; after: ${after.join(', ')}`)
      }
    },
    {
      name: 'reorder-after-reload',
      needs: 'reordered',
      async run(page, notes) {
        if (!ctx.reordered) throw new Error('the reordered scenario did not finish')
        await load(page, url, { fresh: false })
        await openView(page, notes)
        const now = await order(page)
        notes.push(`order after reopening the page with the same storage: ${now.join(', ')}`)
        if (now.join() !== ctx.reordered.join()) throw new Error(`order not kept: expected ${ctx.reordered.join(', ')}`)
      }
    },
    {
      name: 'resized',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        const key = (await order(page))[0]
        const before = (await page.evaluate(P('sections()'))).list.find(x => x.key === key).rect
        const from = await page.evaluate(P(`point('resize', ${J(key)})`))
        if (!from) throw new Error(`no resize handle found in the ${key} section`)
        const how = await page.drag(from, { x: from.x + 160, y: from.y + 150 }, 20)
        await page.waitFor(
          `the ${key} section to change size`,
          `(() => { const r = ${P('sections()')}.list.find(s => s.key === ${J(key)}).rect; return Math.abs(r.h - ${before.h}) > 40 || Math.abs(r.w - ${before.w}) > 40 })()`,
          3000
        )
        await sleep(300)
        const after = (await page.evaluate(P('sections()'))).list.find(x => x.key === key).rect
        notes.push(`dragged the ${key} section's ${from.how} by +160, +150 with ${how} input: ${before.w}x${before.h} -> ${after.w}x${after.h}`)
      }
    },
    {
      name: 'five-inputs-wrapping',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        const input = await page.evaluate(P('fileInput()'), { returnByValue: false })
        if (input.objectId) {
          const multiple = await page.evaluate(`${P('fileInput()')}.multiple`)
          if (multiple) await page.send('DOM.setFileInputFiles', { files: inputFiles, objectId: input.objectId })
          else {
            for (const f of inputFiles) {
              const el = await page.evaluate(P('fileInput()'), { returnByValue: false })
              await page.send('DOM.setFileInputFiles', { files: [f], objectId: el.objectId })
              await sleep(150)
            }
          }
          notes.push(`set five PNG files on the section's file input (${multiple ? 'multiple' : 'one at a time'})`)
        } else {
          const files = inputFiles.map(f => ({ name: path.basename(f), dataUrl: `data:image/png;base64,${fs.readFileSync(f).toString('base64')}` }))
          notes.push(`no file input; drop: ${await page.evaluate(`window.__harness.dropFiles(${J(files)})`)}`)
        }
        await page.waitFor('five input images to show', `(${P("images('inputs')")} || []).filter(i => i.complete).length >= 5`, 5000)
        await sleep(200)
        const imgs = await page.evaluate(P("images('inputs')"))
        // Rows: tiles whose tops are within 40 px of each other share a row.
        const rows = []
        for (const y of imgs.map(i => i.rect.y).sort((a, b) => a - b)) if (!rows.length || y - rows[rows.length - 1] > 40) rows.push(y)
        notes.push(`${imgs.length} images in ${rows.length} rows`)
        if (rows.length < 2) throw new Error('the five inputs did not wrap onto a second row')
      }
    },
    {
      name: 'run-waiting',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        const box = await page.evaluate(P("point('textarea')"))
        if (!box) throw new Error('no prompt text box found')
        await page.click(box)
        await page.send('Input.insertText', { text: 'A red apple on a plain white table, simple flat illustration. Aspect ratio: 1:1, square canvas.' })
        const gen = await page.waitFor('Generate to be enabled', `(() => { const p = ${P("point('generate')")}; return p && !p.disabled && p })()`, 3000)
        await page.click(gen)
        await page.waitFor('the run to be polled twice with Generate disabled', `(() => { const c = window.__harness.backend.current(); const g = ${P('generateInfo()')}; return c && c.polls >= 2 && g && g.disabled })()`, 6000)
        await sleep(1200)
        const c = await page.evaluate('window.__harness.backend.current()')
        notes.push(`run ${c.id} waiting, polled ${c.polls} times; API output starts: ${J(((await page.evaluate(P("sectionText('api')"))) || '').split('\n').slice(0, 2).join(' / ').slice(0, 220))}`)
        ctx.waitingPage = true
      }
    },
    {
      name: 'run-finished',
      needs: 'run-waiting',
      async run(page, notes) {
        if (!ctx.waitingPage) throw new Error('the run-waiting scenario did not finish')
        const before = (await page.evaluate(P("images('output')"))) || []
        await page.evaluate('window.__harness.backend.release(null, "done")')
        await page.waitFor(
          'the new image in the output and HTTP 200 in the API output',
          `(() => { const imgs = ${P("images('output')")} || []; const api = ${P("sectionText('api')")} || ''; return !window.__harness.backend.current() && imgs.some(i => i.complete) && /HTTP 200/.test(api) && ${P('generateInfo()')}?.disabled === false })()`,
          8000
        )
        await settle(page)
        await page.evaluate(P('scrollTop()'))
        const api = (await page.evaluate(P("sectionText('api')"))) || ''
        notes.push(`output images before ${before.length}, after ${(await page.evaluate(P("images('output')"))).length}; API output has ${api.split('\n').length} lines, ${/x-codex-active-limit/.test(api) ? 'with' : 'without'} reply headers`)
      }
    },
    {
      name: 'run-failed',
      needs: 'run-finished',
      async run(page, notes) {
        const gen = await page.waitFor('Generate to be enabled', `(() => { const p = ${P("point('generate')")}; return p && !p.disabled && p })()`, 3000)
        await page.click(gen)
        await page.waitFor('the second run to start', `window.__harness.backend.current()`, 4000)
        await page.evaluate('window.__harness.backend.release(null, "failed")')
        await page.waitFor('HTTP 400 and the error in the API output', `/400/.test(${P("sectionText('api')")} || '') && /rejected/.test(${P("sectionText('api')")} || '') && !window.__harness.backend.current()`, 8000)
        await settle(page)
        notes.push('the second run failed with HTTP 400 and the fake backend error text')
        // The failed line names the status once: the record's error starts with "HTTP 400: " too.
        const api = (await page.evaluate(P("sectionText('api')"))) || ''
        const line = api.split('\n').filter(l => /\bfailed: /.test(l)).pop() || ''
        notes.push(`failed line: ${J(line)}`)
        const statusCount = (line.match(/HTTP 400/g) || []).length
        // The output section shows the failure, not the last good image, and offers no download.
        const out = await page
          .waitFor('the output section to show the failure', `(() => { const o = ${P('output()')}; return o && /HTTP 400/.test(o.text) && /rejected/.test(o.text) && o.imgs === 0 && !o.download && o })()`, 3000)
          .catch(() => null)
        const now = out || (await page.evaluate(P('output()')))
        notes.push(`output section: text ${J(now?.text)}, ${now?.imgs} images, download button ${now?.download ? 'shown' : 'absent'}${now?.failure ? `, failure colour ${now.failure.color}` : ''}`)
        const problems = []
        if (!/failed: HTTP 400, Your request was rejected/.test(line) || statusCount !== 1) problems.push(`the failed line should name HTTP 400 once, it names it ${statusCount} times`)
        if (!out) problems.push('the output section does not show the failure with its status and error text, without an image and a download button')
        if (problems.length) throw new Error(problems.join('; '))
      }
    },
    {
      name: 'run-good-after-failure',
      needs: 'run-failed',
      async run(page, notes) {
        const gen = await page.waitFor('Generate to be enabled', `(() => { const p = ${P("point('generate')")}; return p && !p.disabled && p })()`, 3000)
        await page.click(gen)
        await page.waitFor('the third run to start', `window.__harness.backend.current()`, 4000)
        await page.evaluate('window.__harness.backend.release(null, "done")')
        const out = await page.waitFor(
          'the new image back in the output section with its download button',
          `(() => { const o = ${P('output()')}; return !window.__harness.backend.current() && o && o.imgs >= 1 && !o.failure && o.download && !/HTTP 400/.test(o.text) && o })()`,
          8000
        )
        await settle(page)
        notes.push(`output section after a good run: ${out.imgs} image, download button shown, no failure`)
      }
    },
    {
      name: 'newest-failed-on-open',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        const newest = await page.evaluate('window.__harness.backend.state.records[0]')
        notes.push(`newest saved run ${newest.id}: ${newest.state}, HTTP ${newest.http_status}, ${J(newest.error)}`)
        const out = await page
          .waitFor('the output section to show the newest run, a failure', `(() => { const o = ${P('output()')}; return o && /HTTP 400/.test(o.text) && /rejected/.test(o.text) && o.imgs === 0 && !o.download && o })()`, 5000)
          .catch(() => null)
        const now = out || (await page.evaluate(P('output()')))
        notes.push(`output section on opening: text ${J(now?.text)}, ${now?.imgs} images, download button ${now?.download ? 'shown' : 'absent'}`)
        if (!out) throw new Error('on opening, the output section does not show the newest run, which failed')
      }
    },
    {
      name: 'quota-ring',
      clip: true,
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        const ring = await page.waitFor('the quota ring with a percentage', `(() => { const r = ${P('ring()')}; return r && r.circles >= 1 && /\\d+\\s*%/.test(r.text) && r })()`, 5000)
        notes.push(`ring text ${J(ring.text)}, ${ring.circles} circles; the fake quota is used_percent 11, so 89% is expected`)
        await page.evaluate(`document.querySelector('[data-section="quota"], [data-harness-workspace]') && null`)
        const p = await page.evaluate(P("point('section', 'quota')"))
        return { clip: { x: Math.max(0, p.rect.x - 12), y: Math.max(0, p.rect.y - 12), width: p.rect.w + 24, height: p.rect.h + 24, scale: 2 } }
      }
    },
    {
      name: 'history-detail',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        const item = await page.evaluate(P("point('historyItem')"))
        if (!item) throw new Error('no history item with a thumbnail found')
        await page.click(item)
        const d = await page.waitFor(
          'the detail view with the full image, headers and JSON reply',
          `(() => { const d = ${P('dialog()')}; return d && d.imgs >= 1 && /x-codex-active-limit/.test(d.text) && /gpt-image-2/.test(d.text) && d })()`,
          6000
        )
        notes.push(`detail view ${d.rect.w}x${d.rect.h}, ${d.imgs} image, ${d.text.length} chars of text`)
        notes.push(`widths: ${J(d.widths)}`)
        if (d.overflowX > 4 || d.overflowLeft > 4) {
          throw new Error(`content reaches past the dialog's edges: ${d.overflowX}px right, ${d.overflowLeft}px left; widest: ${d.offenders.map(o => `${o.el} +${Math.max(o.right, o.left)}px`).join(', ')}`)
        }
      }
    },
    {
      name: 'history-first-page',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        const total = await page.evaluate('window.__harness.backend.state.records.length')
        const h = await page.waitFor('the history list', `(() => { const h = ${P('history()')}; return h && h.ids.length > 0 && h })()`, 5000)
        const calls = await page.evaluate(`window.__harness.backend.log.filter(e => e.path.startsWith('/history')).map(e => e.path)`)
        const want = await page.evaluate('window.__harness.backend.state.records.slice(0, 20).map(r => r.id)')
        notes.push(`the backend holds ${total} runs; history requests ${J(calls)}; the list shows ${h.ids.length}; Show more ${h.more ? `${J(h.more.text)} at ${h.more.rect.x},${h.more.rect.y}` : 'absent'}`)
        const problems = []
        if (!calls.length || calls.some(c => c !== '/history?limit=20')) problems.push(`the first page should be requested as /history?limit=20, the view asked ${J(calls)}`)
        if (h.ids.join() !== want.join()) problems.push(`the list should show the newest 20 runs in order, it shows ${h.ids.length}`)
        if (!h.more || h.more.text !== 'Show more') problems.push('no Show more button under the list')
        if (problems.length) throw new Error(problems.join('; '))
        ctx.historyFirstPage = h.ids
        const sec = await page.evaluate(P("point('section', 'history')"))
        return { clip: { x: Math.max(0, sec.rect.x - 10), y: Math.max(0, sec.rect.y - 10), width: sec.rect.w + 20, height: sec.rect.h + 20, scale: 1.5 } }
      }
    },
    {
      name: 'history-more-loaded',
      needs: 'history-first-page',
      async run(page, notes) {
        if (!ctx.historyFirstPage) throw new Error('the history-first-page scenario did not finish')
        const total = await page.evaluate('window.__harness.backend.state.records.length')
        const h0 = await page.evaluate(P('history()'))
        await page.click(h0.more)
        const h = await page.waitFor('every run listed and the Show more button gone', `(() => { const h = ${P('history()')}; return h && h.ids.length === ${total} && !h.more && h })()`, 5000)
        const calls = await page.evaluate(`window.__harness.backend.log.filter(e => e.path.startsWith('/history')).map(e => e.path)`)
        const want = await page.evaluate('window.__harness.backend.state.records.map(r => r.id)')
        notes.push(`clicked Show more: history requests ${J(calls)}; the list shows ${h.ids.length} of ${total}; Show more ${h.more ? 'still shown' : 'gone'}`)
        if (calls[calls.length - 1] !== `/history?limit=20&before=${encodeURIComponent(ctx.historyFirstPage[19])}`) throw new Error(`Show more should ask for /history?limit=20&before=<the 20th id>, it asked ${J(calls[calls.length - 1])}`)
        if (h.ids.join() !== want.join()) throw new Error('the appended list is not every run, newest first')
        await page.evaluate(`(() => { const b = document.querySelector('[data-section="history"] .ig-body'); if (b) b.scrollTop = b.scrollHeight })()`)
        const sec = await page.evaluate(P("point('section', 'history')"))
        return { clip: { x: Math.max(0, sec.rect.x - 10), y: Math.max(0, sec.rect.y - 10), width: sec.rect.w + 20, height: sec.rect.h + 20, scale: 1.5 } }
      }
    },
    {
      name: 'history-refresh-newest',
      needs: 'history-more-loaded',
      async run(page, notes) {
        const before = await page.evaluate(`window.__harness.backend.log.length`)
        const btn = await page.evaluate(P(`inHead('history', 'history-refresh')`))
        if (!btn) throw new Error('no refresh button on the history bar')
        await page.click(btn)
        const h = await page.waitFor('the newest page again with its Show more button', `(() => { const h = ${P('history()')}; return h && h.ids.length === 20 && h.more && h })()`, 5000)
        const calls = await page.evaluate(`window.__harness.backend.log.slice(${before}).filter(e => e.path.startsWith('/history')).map(e => e.path)`)
        notes.push(`clicked the history refresh: requests ${J(calls)}; the list shows ${h.ids.length}, Show more ${h.more ? 'shown' : 'absent'}`)
        if (calls.join() !== '/history?limit=20') throw new Error(`the refresh should ask for /history?limit=20 only, it asked ${J(calls)}`)
      }
    },
    {
      name: 'fallback-page',
      async run(page, notes) {
        await load(page, url, { query: '&noWorkspace=1' })
        await openView(page, notes)
        const ws = await page.evaluate('window.__harness.workspace()')
        notes.push(`without host.openWorkspace the sidebar entry opened ${J(ws)}`)
        if (!ws?.route) throw new Error('no route page opened')
      }
    },
    {
      name: 'bars-with-names',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        const b = await barsOf(page)
        notes.push(`bar mode ${J(b.mode)}; names: ${b.sections.map(s => `${s.key}=${J(s.name)}${s.nameVisible ? '' : ' (not visible)'}`).join(', ')}`)
        notes.push(`tab toggle: ${b.toggle ? `tooltip ${J(b.toggle.label)}, pressed ${b.toggle.pressed}, at ${b.toggle.rect.x},${b.toggle.rect.y} ${b.toggle.rect.w}x${b.toggle.rect.h}` : 'missing'}`)
        if (b.mode !== 'shown') throw new Error(`expected the bars shown by default, the view says ${J(b.mode)}`)
        const bad = b.sections.filter(s => s.name !== SECTION_NAMES[s.key] || !s.nameVisible || !s.headVisible || !s.headInFlow)
        if (bad.length) throw new Error(`bars without their visible name: ${bad.map(s => s.key).join(', ')}`)
        if (!b.toggle || b.toggle.label !== 'Hide section bars') throw new Error(`the tab toggle should offer "Hide section bars", it says ${J(b.toggle?.label)}`)
      }
    },
    {
      name: 'bars-hidden',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        await hideBars(page, notes)
        // A section's content starts at its top edge: only the 1 px border above the body.
        await page.waitFor('every section to start with its content', `${P('bars()')}.sections.every(s => s.bodyTop !== null && s.bodyTop <= 2)`, 3000)
        const b = await barsOf(page)
        notes.push(`content offset from each section's top: ${b.sections.map(s => `${s.key} ${s.bodyTop}px`).join(', ')}`)
      }
    },
    {
      name: 'hover-cluster',
      async run(page, notes) {
        // The newest saved run is a done one here, so the output section has an image and its
        // download button in the cluster.
        await load(page, url, { query: '&newestDone=1' })
        await openView(page, notes)
        await viewReady(page)
        await hideBars(page)
        const key = 'output'
        await page.waitFor('the latest output image', `(${P("images('output')")} || []).some(i => i.complete)`, 5000)
        const at = await hoverSection(page, key)
        const s = (await barsOf(page)).sections.find(x => x.key === key)
        const parts = {}
        for (const ig of ['section-icon', 'output-download', 'collapse', 'drag']) parts[ig] = await page.evaluate(P(`inHead(${J(key)}, ${J(ig)})`))
        const right = s.rect.x + s.rect.w - (s.head.x + s.head.w)
        const top = s.head.y - s.rect.y
        notes.push(`cluster ${s.head.w}x${s.head.h} at ${right}px from the section's right edge and ${top}px from its top; holds ${Object.entries(parts).map(([k, v]) => `${k} ${v ? 'yes' : 'NO'}`).join(', ')}`)
        const order = Object.values(parts).map(p => p?.x ?? -1)
        if (Object.values(parts).some(p => !p)) throw new Error('the cluster lacks part of the icon, the section buttons, the collapse arrow or the drag handle')
        if (right > 12 || top > 12 || right < 0 || top < 0) throw new Error('the cluster is not in the top-right corner')
        if (order.some((x, i) => i && x <= order[i - 1])) notes.push(`WARNING: cluster parts out of the order icon, buttons, arrow, handle: ${J(order)}`)
        return {
          hold: { pointer: at, ready: `${headOf(key)}?.headVisible === true` },
          clip: { x: Math.max(0, s.rect.x - 10), y: Math.max(0, s.rect.y - 10), width: s.rect.w + 20, height: Math.min(s.rect.h, 420) + 20, scale: 2 }
        }
      }
    },
    {
      name: 'collapsed-bars-hidden',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        await hideBars(page)
        for (const key of ['prompt', 'quota', 'history']) {
          await hoverSection(page, key)
          const p = await page.evaluate(P(`inHead(${J(key)}, 'collapse')`))
          if (!p) throw new Error(`no collapse arrow in the ${key} cluster`)
          await page.click(p)
          await page.waitFor(`the ${key} section to collapse`, `${headOf(key)}?.collapsed === true`, 3000)
        }
        await offView(page)
        await page.waitFor(
          'the collapsed sections to show thin strips with the pointer away',
          `${P('bars()')}.sections.filter(s => s.collapsed).every(s => s.headVisible && s.rect.h <= 36)`,
          3000
        )
        // The strip's icon opens the section again (history), the other two stay as strips.
        const strip = await page.evaluate(P(`inHead('history', 'collapse')`))
        if (!strip) throw new Error('no icon button in the history strip')
        await page.click(strip)
        await page.waitFor('the history strip to open the section', `${headOf('history')}?.collapsed === false`, 3000)
        await offView(page)
        await page.waitFor('the reopened section to hide its bar again', `${headOf('history')}?.headVisible === false`, 3000)
        await page.evaluate(P('scrollTop()'))
        const b = await barsOf(page)
        notes.push(`strips: ${b.sections.filter(s => s.collapsed).map(s => `${s.key} ${s.rect.w}x${s.rect.h}`).join(', ')}; history reopened from its strip's icon (${strip.how})`)
      }
    },
    {
      name: 'dragged-bars-hidden',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        await hideBars(page)
        const before = await order(page)
        const src = before[0]
        const dst = before[2]
        await hoverSection(page, src)
        const from = await page.evaluate(P(`inHead(${J(src)}, 'drag')`))
        if (!from) throw new Error(`no drag handle in the ${src} cluster`)
        const target = await page.evaluate(P(`point('section', ${J(dst)})`))
        const to = { x: Math.round(target.rect.x + target.rect.w * 0.75), y: Math.round(target.rect.y + Math.min(target.rect.h * 0.75, target.rect.h - 8)) }
        const how = await page.drag(from, to)
        await page.waitFor('the section order to change', `${J(before)}.join() !== ${P('sections()')}.list.map(s => s.key).join()`, 3000)
        await offView(page)
        await page.waitFor('the bars to stay hidden', `${P('bars()')}.mode === 'hidden' && ${P('bars()')}.sections.every(s => s.collapsed || !s.headVisible)`, 3000)
        await page.evaluate(P('scrollTop()'))
        notes.push(`dragged ${src} by its cluster's ${from.how} onto ${dst} with ${how} input; order before ${before.join(', ')}; after ${(await order(page)).join(', ')}`)
      }
    },
    {
      name: 'tab-toggle',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        const seen = []
        for (const want of ['hidden', 'shown', 'hidden']) {
          const t = await clickToggle(page)
          await page.waitFor(`the toggle to make the bars ${want}`, `(() => { const b = ${P('bars()')}; return b.mode === ${J(want)} && b.toggle && b.toggle.label === ${J(want === 'hidden' ? 'Show section bars' : 'Hide section bars')} })()`, 3000)
          seen.push(`${J(t.label)} -> ${want}`)
        }
        notes.push(`clicks: ${seen.join(', ')}`)
        const saved = await page.evaluate(`Object.keys(localStorage).filter(k => k.startsWith('hermes.plugin.image-gen.')).map(k => k + '=' + localStorage.getItem(k).slice(0, 80)).join('; ')`)
        notes.push(`plugin storage: ${saved}`)
        const ws = await page.evaluate(`(() => { const r = document.querySelector('[data-harness-workspace]').getBoundingClientRect(); return { right: Math.round(r.right), bottom: Math.round(r.bottom) } })()`)
        const t1 = (await barsOf(page)).toggle.rect
        await page.evaluate(P('scrollEnd()'))
        await page.frames()
        const b = await barsOf(page)
        const t2 = b.toggle.rect
        const overlaps = b.sections.filter(s => !(s.rect.x + s.rect.w <= t2.x || t2.x + t2.w <= s.rect.x || s.rect.y + s.rect.h <= t2.y || t2.y + t2.h <= s.rect.y))
        notes.push(`toggle ${t2.w}x${t2.h}, ${ws.right - (t2.x + t2.w)}px from the tab's right and ${ws.bottom - (t2.y + t2.h)}px from its bottom; scrolled to the end it moved ${Math.abs(t2.y - t1.y)}px and covers ${overlaps.map(s => s.key).join(', ') || 'no section'}`)
        if (t1.x !== t2.x || t1.y !== t2.y) throw new Error('the toggle moved with the scroll')
        if (ws.right - (t2.x + t2.w) > 32 || ws.bottom - (t2.y + t2.h) > 32) throw new Error('the toggle is not in the bottom-right corner of the tab')
        if (overlaps.length) throw new Error(`scrolled to the end, the toggle covers ${overlaps.map(s => s.key).join(', ')}`)
      }
    },
    {
      name: 'settings-page',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        const gear = await page.evaluate(`(() => { const r = document.querySelector('[data-harness-settings]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
        await page.click(gear)
        const row = await page.waitFor(
          'the Image Gen entry under Settings → Plugins',
          `(() => { const b = [...document.querySelectorAll('[data-harness-settings-area] [data-testid^="plugin-settings-row-desktop:"]')].find(x => /Image Gen/.test(x.textContent)); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, icon: b.querySelector('[data-codicon]')?.getAttribute('data-codicon') } })()`,
          3000
        )
        await page.click(row)
        const sw = await page.waitFor('the Hide section bars switch, off', `(() => { const s = ${P('settingsSwitch()')}; return s && s.checked === 'false' && s })()`, 3000)
        notes.push(`entry icon ${J(row.icon)}; switch ${J(sw.label)} off; tab bars ${J((await barsOf(page)).mode)}`)
        await page.click(sw)
        await page.waitFor('the switch on and the open tab hiding its bars', `${P('settingsSwitch()')}?.checked === 'true' && ${P('bars()')}.mode === 'hidden'`, 3000)
        notes.push('switch turned on: the open tab hid its bars')
        await clickToggle(page)
        await page.waitFor('the tab toggle to turn the switch off', `${P('settingsSwitch()')}?.checked === 'false' && ${P('bars()')}.mode === 'shown'`, 3000)
        notes.push('tab toggle clicked: the switch turned off and the bars came back')
        await page.click(await page.evaluate(P('settingsSwitch()')))
        await page.waitFor('the switch on again and the bars hidden', `${P('settingsSwitch()')}?.checked === 'true' && ${P('bars()')}.mode === 'hidden'`, 3000)
        await offView(page)
        await page.waitFor('every bar to leave the layout', `${P('bars()')}.sections.every(s => s.collapsed || !s.headVisible)`, 3000)
        notes.push('switch on again: bars hidden')
      }
    },
    // The user's arrangement is saved and restored: one session changes the order, collapses one
    // section, resizes another and hides the bars; the next two scenarios check all four come back
    // after a reload with the same storage and after quitting and restarting Chromium.
    {
      name: 'persist-session',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        const before = await order(page)
        const from = await page.evaluate(P(`point('drag', ${J(before[0])})`))
        const target = await page.evaluate(P(`point('section', ${J(before[2])})`))
        await page.drag(from, { x: Math.round(target.rect.x + target.rect.w * 0.75), y: Math.round(target.rect.y + Math.min(target.rect.h * 0.75, target.rect.h - 8)) })
        await page.waitFor('the section order to change', `${J(before)}.join() !== ${P('sections()')}.list.map(s => s.key).join()`, 3000)
        await page.click(await page.evaluate(P(`point('collapse', 'quota')`)))
        await page.waitFor('the quota section to collapse', `${headOf('quota')}?.collapsed === true`, 3000)
        const r0 = (await barsOf(page)).sections.find(s => s.key === 'api').rect
        const grip = await page.evaluate(P(`point('resize', 'api')`))
        await page.drag(grip, { x: grip.x - 120, y: grip.y + 110 }, 20)
        await page.waitFor('the api section to change size', `(() => { const r = ${headOf('api')}.rect; return Math.abs(r.h - ${r0.h}) > 40 || Math.abs(r.w - ${r0.w}) > 40 })()`, 3000)
        // The form: a typed prompt, a picked shape, quality and background, and two input images.
        const want = { prompt: 'A lighthouse on a cliff at dusk, watercolor.', shape: '16:9', quality: 'Low', background: 'Transparent', files: inputFiles.slice(0, 2) }
        await fillForm(page, want)
        const kept = await page.waitFor('the two input images in the browser database', `(async () => { const o = await ${KEPT_INPUTS}; return Array.isArray(o) && o.length === 2 && o })()`, 8000)
        const form = await formState(page)
        const savedForm = await page.evaluate(`localStorage.getItem('hermes.plugin.image-gen.form')`)
        ctx.persistedForm = form
        notes.push(`filled the form: ${J(form)}; storage form ${savedForm}; database keeps ${kept.length} images`)
        let toggled = true
        try {
          await hideBars(page)
        } catch (e) {
          toggled = false
          notes.push(`could not hide the bars: ${e.message}`)
        }
        await offView(page)
        await page.frames()
        const now = await arrangement(page, 'api')
        // What the user set: the bars hidden, whatever the view managed.
        ctx.persisted = { ...now, bars: 'hidden' }
        notes.push(`saved arrangement: order ${now.order}; collapsed ${now.collapsed}; api ${r0.w}x${r0.h} -> ${now.size}; bars ${J(now.bars)}`)
        const saved = await page.evaluate(`Object.keys(localStorage).filter(k => k.startsWith('hermes.plugin.image-gen.')).join(', ')`)
        notes.push(`plugin storage keys: ${saved}`)
        if (!toggled) throw new Error('Hide section bars could not be turned on')
      }
    },
    {
      name: 'persist-after-reload',
      needs: 'persist-session',
      async run(page, notes) {
        if (!ctx.persisted) throw new Error('the persist-session scenario did not finish')
        await load(page, url, { fresh: false })
        await openView(page, notes)
        await viewReady(page)
        await page.frames()
        compareArrangement(ctx.persisted, await arrangement(page, 'api'), notes, 'after a page reload')
        await compareForm(page, ctx.persistedForm, notes, 'after a page reload')
      }
    },
    {
      name: 'persist-after-restart',
      needs: 'persist-session',
      async run(page, notes) {
        if (!ctx.persisted) throw new Error('the persist-session scenario did not finish')
        const r = await ctx.restart()
        notes.push(`quit Chromium with Browser.close: exit ${J(r.code)}, processes left on the profile ${r.left.length}; started again on the same profile folder`)
        if (r.left.length) throw new Error(`Chromium processes still running after the quit: ${r.left.join(' ')}`)
        page = r.page
        await load(page, url, { fresh: false })
        await openView(page, notes)
        await viewReady(page)
        await page.frames()
        compareArrangement(ctx.persisted, await arrangement(page, 'api'), notes, 'after a restart')
        await compareForm(page, ctx.persistedForm, notes, 'after a restart')
        await page.evaluate(P('scrollTop()'))
      }
    },
    // The shape picker open: the fifteen ratios in three groups, Square, Landscape and Portrait.
    {
      name: 'shape-picker-open',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        const sentence = () => page.evaluate(`document.querySelector('[data-harness-workspace] [data-ig="aspect-sentence"] code')?.textContent.trim() ?? null`)
        notes.push(`picked ${J((await formState(page)).shape)}, suggested ${J(await sentence())}`)
        const list = await openShapes(page)
        notes.push(`open list ${list.rect.w}x${list.rect.h}: ${list.groups.map(g => `${g.label} ${g.options.join(' ')}`).join('; ')}`)
        if (J(list.groups) !== J(SHAPE_GROUPS)) throw new Error(`the list should hold ${J(SHAPE_GROUPS)}`)
        const prompt = await page.evaluate(P("point('section', 'prompt')"))
        const x = Math.max(0, Math.min(prompt.rect.x, list.rect.x) - 12)
        const y = Math.max(0, Math.min(prompt.rect.y, list.rect.y) - 12)
        const right = Math.max(prompt.rect.x + prompt.rect.w, list.rect.x + list.rect.w) + 12
        const bottom = Math.max(prompt.rect.y + prompt.rect.h, list.rect.y + list.rect.h) + 12
        return { clip: { x, y, width: right - x, height: bottom - y }, hold: { pointer: { x: 110, y: opt.height - 12 }, ready: OPEN_SHAPES } }
      }
    }
  ]
}

// ---------------------------------------------------------------------------------------------

const report = { plugin: pluginPath, runDir, browser: browserBin, theme: opt.theme, viewport: `1440x${opt.height}`, scenarios: [], problems: [] }
const writeReport = () => {
  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2))
  const lines = [`plugin ${pluginPath}`, `viewport ${report.viewport}, theme ${opt.theme}, ${path.basename(report.browser)}`, '']
  for (const s of report.scenarios) lines.push(`${s.status === 'ok' ? 'OK  ' : 'FAIL'}  ${s.file}${s.error ? `  — ${s.error}` : ''}`, ...s.notes.map(n => `        ${n}`))
  if (report.problems.length) lines.push('', ...report.problems)
  fs.writeFileSync(path.join(runDir, 'summary.txt'), `${lines.join('\n')}\n`)
}

async function main() {
  const surface = readSdkSurface()
  if (!fs.existsSync(pluginPath)) throw new Error(`no plugin file at ${pluginPath} (pass a path or set IMAGE_GEN_PLUGIN)`)
  const { problems } = staticPluginChecks(fs.readFileSync(pluginPath, 'utf8'), surface)
  if (problems.length) throw new Error(problems.join('; '))
  const { pageUrl, inputFiles } = await buildPage(surface)
  log(`page:        ${pageUrl}`)
  const cdp = startBrowser()
  const version = await cdp.send('Browser.getVersion')
  report.browserVersion = version.product
  const ctx = { url: pageUrl, inputFiles }
  let page = await openPage(cdp)
  // Quit Chromium completely and start it again on the same profile folder (a user's restart).
  let browserNow = cdp
  ctx.restart = async () => {
    const dir = userDataDir
    const r = await browserNow.quit()
    browserNow = startBrowser(dir)
    page = await openPage(browserNow)
    return { ...r, page }
  }
  const all = scenarios(ctx)
  const wanted = new Set(opt.only || all.map(s => s.name))
  for (let changed = true; changed; ) {
    changed = false
    for (const s of all) if (wanted.has(s.name) && s.needs && !wanted.has(s.needs)) changed = wanted.add(s.needs)
  }
  const list = all.filter(s => wanted.has(s.name))
  let n = 0
  for (const sc of list) {
    n++
    const file = `${pad(n)}-${sc.name}.png`
    const notes = []
    const entry = { name: sc.name, file, status: 'ok', notes }
    const errBefore = await page.evaluate('window.__harness ? window.__harness.errors.length : 0').catch(() => 0)
    const pageBefore = page
    let clip
    let hold
    try {
      const r = await sc.run(page, notes)
      clip = r?.clip
      hold = r?.hold
    } catch (e) {
      entry.status = 'failed'
      entry.error = e.message
    }
    try {
      const H = await page.evaluate('({ errors: window.__harness.errors, stubs: [...new Set(window.__harness.stubs)], notReal: [...new Set(window.__harness.notReal)] })')
      const newErrors = H.errors.slice(page === pageBefore ? errBefore : 0)
      if (newErrors.length) {
        entry.status = 'failed'
        entry.error = `${entry.error ? `${entry.error}; ` : ''}page error: ${newErrors[0].split('\n')[0]}`
      }
      if (H.stubs.length) notes.push(`SDK parts used that the page only stubs: ${H.stubs.join(', ')}`)
      if (H.notReal.length) notes.push(`host members read that the real SDK lacks: ${H.notReal.join(', ')}`)
      const sc2 = await page.evaluate(P('scroller()')).catch(() => null)
      if (sc2) notes.push(`the view scrolls: ${sc2.clientHeight}px box, ${sc2.scrollHeight}px content, at ${sc2.scrollTop}px`)
      await page.screenshot(path.join(runDir, file), clip, hold)
    } catch (e) {
      entry.status = 'failed'
      entry.error = `${entry.error ? `${entry.error}; ` : ''}screenshot: ${e.message}`
    }
    report.scenarios.push(entry)
    log(`${entry.status === 'ok' ? 'OK  ' : 'FAIL'}  ${file}${entry.error ? `  — ${entry.error}` : ''}`)
    for (const note of notes) log(`        ${note}`)
    writeReport()
  }
  if (page.consoleLines.length) report.problems.push(...page.consoleLines.map(l => `page ${l}`))
  writeReport()
  page = null
}

let code = 0
try {
  await main()
  code = report.scenarios.every(s => s.status === 'ok') && report.scenarios.length ? 0 : 1
} catch (e) {
  report.problems.push(`harness: ${e.stack || e.message}`)
  console.error(`harness failure: ${e.message}`)
  code = 2
}
writeReport()
cleanup()
const left = userDataDir ? processesOf(userDataDir) : []
log(`\n${report.scenarios.filter(s => s.status === 'ok').length} of ${report.scenarios.length} scenarios reached their state; Chromium processes left: ${left.length}`)
log(`summary: ${path.join(runDir, 'summary.txt')}`)
process.exit(code)
