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
  // `hold`: { pointer: {x, y}, buttons, ready } keeps the pointer at that spot (a hover state, or a
  // drag still held with `buttons: 1`) instead of moving it off the view, and waits for `ready`
  // before the picture.
  const screenshot = async (file, clip, hold) => {
    // Pointer off the view (no hover state left from the last click), transitions finished.
    if (hold?.pointer) await mouse('mouseMoved', hold.pointer.x, hold.pointer.y, hold.buttons ?? 0)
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

// Sidebars: the plugin's stored layout, a layout put in storage before the plugin registers, the
// view's box, and each area (left, main, right) with its box, rail state and section ids.
const LAYOUT_KEY = 'hermes.plugin.image-gen.layout'
const savedLayout = page => page.evaluate(`JSON.parse(localStorage.getItem(${J(LAYOUT_KEY)}) || 'null')`)
async function seedLayout(page, url, value) {
  await load(page, url)
  await page.evaluate(`localStorage.setItem(${J(LAYOUT_KEY)}, ${J(JSON.stringify(value))})`)
  await load(page, url, { fresh: false })
}
const tabBox = page =>
  page.evaluate(`(() => { const r = document.querySelector('[data-harness-workspace] [data-ig="tab"]').getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) } })()`)
const areas = page =>
  page.evaluate(
    `Object.fromEntries([...document.querySelectorAll('[data-harness-workspace] [data-ig-area]')].map(a => { const r = a.getBoundingClientRect(); return [a.getAttribute('data-ig-area'), { rail: a.getAttribute('data-rail'), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), ids: [...a.querySelectorAll('[data-section]')].map(s => s.getAttribute('data-section')) }] }))`
  )
const areaOf = key => `document.querySelector('[data-harness-workspace] [data-section=${J(key)}]')?.closest('[data-ig-area]')?.getAttribute('data-ig-area')`
// Sections wider than the area that holds them, and areas that scroll sideways.
const overflowing = page =>
  page.evaluate(
    `[...document.querySelectorAll('[data-harness-workspace] [data-ig-area]')].flatMap(a => { const box = a.getBoundingClientRect(); const out = [...a.querySelectorAll('[data-section]')].filter(s => { const r = s.getBoundingClientRect(); return r.left < box.left - 1 || r.right > box.right + 1 }).map(s => s.getAttribute('data-section') + ' in ' + a.getAttribute('data-ig-area')); if (a.scrollWidth > a.clientWidth + 1) out.push(a.getAttribute('data-ig-area') + ' scrolls sideways'); return out })`
  )
const DOCK_ORDER = ['prompt', 'inputs', 'output', 'api', 'quota', 'history']
// The bottom-right corner after every area is scrolled to its end: the gear and the bars toggle,
// whether each is the element found at its own centre (visible and clickable), and the sections
// each covers.
async function cornerButtons(page) {
  await page.evaluate(P('scrollEnd()'))
  await page.frames()
  return page.evaluate(`(() => {
    const ws = document.querySelector('[data-harness-workspace]')
    const sections = [...ws.querySelectorAll('[data-section]')]
    const one = sel => {
      const el = ws.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      const covers = sections.filter(s => { const q = s.getBoundingClientRect(); return !(q.right <= r.left || r.right <= q.left || q.bottom <= r.top || r.bottom <= q.top) }).map(s => s.getAttribute('data-section'))
      return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), clickable: Boolean(hit && el.contains(hit)), covers }
    }
    return { gear: one('[data-ig="download-gear"]'), toggle: one('[data-ig="bars-toggle"]') }
  })()`)
}
function checkCorner(c, notes, problems) {
  for (const [name, b] of Object.entries(c)) {
    if (!b) {
      problems.push(`no ${name} in the corner`)
      continue
    }
    notes.push(`${name} at ${b.x},${b.y}: ${b.clickable ? 'clickable' : 'NOT clickable'}, covers ${b.covers.join(', ') || 'no section'}`)
    if (!b.clickable) problems.push(`the ${name} is not the element at its own centre`)
    if (b.covers.length) problems.push(`scrolled to the end, the ${name} covers ${b.covers.join(', ')}`)
  }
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

// The kept order and the image entries in the plugin's database ({ order, entries }), or null when
// it has none; opened only when it exists.
const KEPT_STORE = `(async () => {
  if (!(await indexedDB.databases()).some(d => d.name === 'hermes.plugin.image-gen')) return null
  return await new Promise(resolve => {
    const r = indexedDB.open('hermes.plugin.image-gen')
    r.onerror = () => resolve(null)
    r.onsuccess = () => {
      const db = r.result
      try {
        const t = db.transaction('inputs', 'readonly')
        const s = t.objectStore('inputs')
        const o = s.get('order')
        const k = s.getAllKeys()
        t.oncomplete = () => (db.close(), resolve({ order: o.result ?? [], entries: k.result.filter(x => x !== 'order') }))
        t.onerror = () => (db.close(), resolve(null))
      } catch {
        db.close()
        resolve(null)
      }
    }
  })
})()`
// The kept order and the database entries name the same images, `n` of them.
const keptMatches = (kept, n) => Boolean(kept) && kept.order.length === n && kept.entries.length === n && kept.order.every(id => kept.entries.includes(id))

// Slows every read of an image back from the database (a Blob that is not a picked File) by the
// page's `slowReads` milliseconds; a page without that query reads at full speed.
const SLOW_READS_MS = 1500
const SLOW_DB_READS = `(() => {
  const delay = Number(new URLSearchParams(location.search).get('slowReads') || 0)
  if (!(delay > 0)) return
  const read = FileReader.prototype.readAsDataURL
  window.__slowReads = { started: 0 }
  FileReader.prototype.readAsDataURL = function (blob) {
    if (blob instanceof File) return read.call(this, blob)
    window.__slowReads.started++
    setTimeout(() => read.call(this, blob), delay)
  }
})()`

// Put `files` in the form of a fresh page and wait until the database keeps all of them.
async function keepInputs(page, url, notes, files) {
  await load(page, url)
  await openView(page, notes)
  const input = await page.evaluate(P('fileInput()'), { returnByValue: false })
  if (!input.objectId) throw new Error('no file input in the input section')
  await page.send('DOM.setFileInputFiles', { files, objectId: input.objectId })
  await page.waitFor(`${files.length} input images to show`, `${FORM}.inputs.filter(i => i.loaded).length === ${files.length}`, 8000)
  await page.waitFor(`${files.length} images kept in the browser database`, `(async () => { const k = await ${KEPT_STORE}; return (${keptMatches.toString()})(k, ${files.length}) })()`, 8000)
}

// Reload with the same storage and each database read slowed, run `during` while the kept images
// are still coming back, and take the slowing out again.
async function slowedReload(page, url, notes, during) {
  const script = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: SLOW_DB_READS })
  try {
    await load(page, url, { fresh: false, query: `&slowReads=${SLOW_READS_MS}` })
    await openView(page, notes)
    await page.waitFor('the first kept image back', `${FORM}.inputs.filter(i => i.loaded).length >= 1`, SLOW_READS_MS * 2 + 4000)
    return await during()
  } finally {
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script.identifier }).catch(() => {})
  }
}

const formNames = async page => (await page.evaluate(FORM)).inputs.map(i => i.alt)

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
        // The section lands where its placeholder was: right after the section it was dropped on.
        if (after.indexOf(src) !== after.indexOf(dst) + 1) throw new Error(`${src} should land right after ${dst}`)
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
        // The timer over the output section counts whole seconds while the run waits.
        const timer = await page.waitFor(
          'the run timer over the output section',
          `(() => { const t = document.querySelector('[data-harness-workspace] [data-section="output"] [data-ig="run-timer"]'); const m = t && /^(\\d+) s$/.exec(t.textContent); return m && Number(m[1]) >= 1 && t.textContent })()`,
          3000
        )
        notes.push(`run timer over the output section: ${J(timer)}`)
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
        const timerLeft = await page.evaluate(`Boolean(document.querySelector('[data-harness-workspace] [data-ig="run-timer"]'))`)
        notes.push(`output images before ${before.length}, after ${(await page.evaluate(P("images('output')"))).length}; API output has ${api.split('\n').length} lines, ${/x-codex-active-limit/.test(api) ? 'with' : 'without'} reply headers; run timer ${timerLeft ? 'still shown' : 'gone'}`)
        if (timerLeft) throw new Error('the run timer is still shown after the run ended')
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
        // Each strip's open button shows the expand arrow, a closed caret, next to the icon.
        const carets = await page.evaluate(
          `[...document.querySelectorAll('[data-harness-workspace] [data-section][data-collapsed="true"]')].map(s => ({ key: s.getAttribute('data-section'), caret: Boolean(s.querySelector(':scope > header [data-ig="collapse"] [data-disclosure="closed"]')), icon: Boolean(s.querySelector(':scope > header [data-ig="collapse"] [data-codicon]:not([data-disclosure])')) }))`
        )
        notes.push(`expand arrows: ${carets.map(c => `${c.key} ${c.caret ? 'caret' : 'NO caret'}${c.icon ? ' and icon' : ', NO icon'}`).join(', ')}`)
        if (carets.length !== 3 || carets.some(c => !c.caret || !c.icon)) throw new Error('a collapsed strip lacks the expand arrow or its icon in its open button')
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
        const afterOrder = await order(page)
        notes.push(`dragged ${src} by its cluster's ${from.how} onto ${dst} with ${how} input; order before ${before.join(', ')}; after ${afterOrder.join(', ')}`)
        if (afterOrder.indexOf(src) !== afterOrder.indexOf(dst) + 1) throw new Error(`${src} should land right after ${dst}`)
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
        const dropped = await order(page)
        if (dropped.indexOf(before[0]) !== dropped.indexOf(before[2]) + 1) throw new Error(`${before[0]} should land right after ${before[2]}, the order is ${dropped.join(', ')}`)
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
    },
    // Drag and drop: the dragged section follows the pointer and a placeholder holds its landing
    // place in the layout; the picture is taken with the button still held, then it is released.
    {
      name: 'mid-drag',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        const before = await order(page)
        const src = before[0]
        const dst = before[2]
        const start = (await page.evaluate(P('sections()'))).list.find(s => s.key === src).rect
        const from = await page.evaluate(P(`point('drag', ${J(src)})`))
        if (!from) throw new Error(`no drag handle found in the ${src} section`)
        const target = await page.evaluate(P(`point('section', ${J(dst)})`))
        const to = { x: Math.round(target.rect.x + target.rect.w * 0.75), y: Math.round(target.rect.y + Math.min(target.rect.h * 0.75, target.rect.h - 8)) }
        const ready = `(() => { const ws = document.querySelector('[data-harness-workspace]'); const el = ws.querySelector('[data-section=${J(src)}]'); const ph = ws.querySelectorAll('[data-ig="drop-placeholder"]'); if (!el || ph.length !== 1) return null; const r = el.getBoundingClientRect(); const p = ph[0].getBoundingClientRect(); const inside = r.left <= ${to.x} && r.right >= ${to.x} && r.top <= ${to.y} && r.bottom >= ${to.y}; const box = o => ({ x: Math.round(o.left), y: Math.round(o.top), w: Math.round(o.width), h: Math.round(o.height) }); const cs = getComputedStyle(el); return cs.position === 'fixed' && inside && !ph[0].hasAttribute('data-section') && ws.querySelectorAll('[data-section]').length === 6 && { section: box(r), placeholder: box(p), area: ph[0].closest('[data-ig-area]')?.getAttribute('data-ig-area'), background: cs.backgroundColor, opacity: cs.opacity } })()`
        await page.mouse('mouseMoved', from.x, from.y)
        await page.mouse('mousePressed', from.x, from.y, 1)
        try {
          for (let i = 1; i <= 16; i++) {
            await page.mouse('mouseMoved', Math.round(from.x + ((to.x - from.x) * i) / 16), Math.round(from.y + ((to.y - from.y) * i) / 16), 1)
            await sleep(20)
          }
          const s = await page.waitFor('the section to follow the pointer with one placeholder in the layout', ready, 3000)
          notes.push(`holding ${src} at ${to.x},${to.y} over ${dst}: the section at ${s.section.x},${s.section.y} ${s.section.w}x${s.section.h} (started at ${start.x},${start.y}); the placeholder in the ${s.area} area at ${s.placeholder.x},${s.placeholder.y} ${s.placeholder.w}x${s.placeholder.h}; the moving section's background ${s.background}, opacity ${s.opacity}`)
          if (Math.abs(s.section.x - start.x) < 40 && Math.abs(s.section.y - start.y) < 40) throw new Error('the dragged section did not move with the pointer')
          if (Math.abs(s.placeholder.h - s.section.h) > 2) throw new Error('the placeholder is not the height of the dragged section')
        } catch (e) {
          await page.mouse('mouseReleased', to.x, to.y, 0)
          throw e
        }
        return {
          hold: { pointer: to, buttons: 1, ready },
          after: async () => {
            await page.mouse('mouseReleased', to.x, to.y, 0)
            await page.waitFor(
              'the section to land where the placeholder was',
              `(() => { const ws = document.querySelector('[data-harness-workspace]'); const el = ws.querySelector('[data-section=${J(src)}]'); return el && !ws.querySelector('[data-ig="drop-placeholder"]') && getComputedStyle(el).position !== 'fixed' })()`,
              3000
            )
            const after = await order(page)
            notes.push(`released: order before ${before.join(', ')}; after ${after.join(', ')}`)
            if (after.indexOf(src) !== after.indexOf(dst) + 1) throw new Error(`${src} should land right after ${dst}`)
          }
        }
      }
    },
    // Sidebars: Prompt dragged past the page's left edge (over the app's own sidebar) docks left,
    // Image quota dragged to the page's right edge docks right; the docked quota's title shows the
    // small ring and its percentage.
    {
      name: 'docked-sidebars',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        let tab = await tabBox(page)
        let from = await page.evaluate(P(`point('drag', 'prompt')`))
        let how = await page.drag(from, { x: tab.left - 40, y: Math.round(tab.top + tab.height / 2) })
        await page.waitFor('Prompt to dock in the left sidebar', `${areaOf('prompt')} === 'left'`, 3000)
        notes.push(`dragged prompt by its ${from.how} to x ${tab.left - 40}, 40 px past the page's left edge, with ${how} input`)
        tab = await tabBox(page)
        from = await page.evaluate(P(`point('drag', 'quota')`))
        how = await page.drag(from, { x: tab.right - 6, y: Math.round(tab.top + tab.height / 2) })
        await page.waitFor('Image quota to dock in the right sidebar', `${areaOf('quota')} === 'right'`, 3000)
        notes.push(`dragged quota by its ${from.how} to x ${tab.right - 6}, 6 px inside the page's right edge, with ${how} input`)
        await page.waitFor(
          'the docked quota title to show the small ring and its percentage',
          `(() => { const h = document.querySelector('[data-harness-workspace] [data-section="quota"] > header'); return Boolean(h && h.querySelector('[data-ig="quota-mini"] svg circle') && /\\d+%/.test(h.textContent)) })()`,
          3000
        )
        await offView(page)
        const a = await areas(page)
        const saved = await savedLayout(page)
        const over = await overflowing(page)
        const title = await page.evaluate(`document.querySelector('[data-harness-workspace] [data-section="quota"] > header').textContent`)
        notes.push(`areas: ${Object.entries(a).map(([k, v]) => `${k} ${v.w}px ${J(v.ids)}${v.rail === 'true' ? ' rail' : ''}`).join('; ')}; quota title ${J(title)}`)
        notes.push(`saved dock ${J(saved?.dock)}, sidebars ${J(saved?.sidebars)}, version ${saved?.version}`)
        const problems = []
        if (a.left?.ids.join() !== 'prompt' || a.left.rail !== 'false' || a.left.w < 200) problems.push('the left sidebar should be open, at least 200 px wide, with Prompt')
        if (a.right?.ids.join() !== 'quota' || a.right.rail !== 'false' || a.right.w < 200) problems.push('the right sidebar should be open, at least 200 px wide, with Image quota')
        if (a.main?.ids.length !== 4) problems.push('the middle should hold the other four sections')
        if (J(saved?.dock) !== J({ prompt: 'left', quota: 'right' }) || saved?.version !== 2) problems.push('the stored layout should be version 2 with the two docks')
        if (over.length) problems.push(`sections wider than their area: ${over.join(', ')}`)
        // The open right sidebar leaves the gear and the toggle visible, clickable and over no section.
        checkCorner(await cornerButtons(page), notes, problems)
        await page.evaluate(P('scrollTop()'))
        if (problems.length) throw new Error(problems.join('; '))
      }
    },
    // The prompt box's own corner handle, dragged with the pointer, makes the box smaller (up 60 px),
    // larger (down 120 px) and smaller again right after (up 120 px), with the controls under it
    // following: in the middle area, then again after the Prompt section's corner is dragged
    // (which gives the section a saved height), and the same two with Prompt docked in the left
    // sidebar.
    {
      name: 'prompt-box-resize',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        const problems = []
        const check = async (where, shots) => {
          for (const [dy, shot] of [[-60], [120, shots && 'enlarged'], [-120, shots && 'shrunk']]) {
            const problem = await dragPromptCorner(page, where, notes, dy)
            if (problem) problems.push(problem)
            if (shot) await page.screenshot(path.join(runDir, `prompt-box-${shots}-${shot}.png`))
          }
        }
        const resizeSection = async (dx, where) => {
          const before = await page.evaluate(`${P('sections()')}.list.find(s => s.key === 'prompt').rect`)
          const boxBefore = await page.evaluate(PROMPT_BOX)
          const from = await page.evaluate(P(`point('resize', 'prompt')`))
          if (!from) throw new Error(`${where}: no resize handle on the Prompt section`)
          await page.drag(from, { x: from.x + dx, y: from.y + 80 }, 12)
          const after = await page.waitFor(
            `${where}: the Prompt section to change size`,
            `(() => { const r = ${P('sections()')}.list.find(s => s.key === 'prompt').rect; return Math.abs(r.h - ${before.h}) > 40 && r })()`,
            3000
          )
          await sleep(200)
          const box = await page.evaluate(PROMPT_BOX)
          notes.push(`${where}: Prompt section corner dragged by ${dx}, 80 with the pointer: ${before.w}x${before.h} -> ${after.w}x${after.h}; prompt box ${boxBefore.h} -> ${box.h} px high, Generate ${box.genGap} px under it`)
          if (!box.genReach) problems.push(`${where}: after the section was resized, Generate is not reachable (on top at its middle: ${box.genTop})`)
        }
        await check('in the middle', 'middle')
        await resizeSection(-40, 'in the middle')
        await check('in the middle, section resized')
        const tab = await tabBox(page)
        const from = await page.evaluate(P(`point('drag', 'prompt')`))
        await page.drag(from, { x: tab.left - 40, y: Math.round(tab.top + tab.height / 2) })
        await page.waitFor('Prompt to dock in the left sidebar', `${areaOf('prompt')} === 'left'`, 3000)
        notes.push('Prompt dragged by its bar to the left sidebar')
        await check('docked in the left sidebar')
        await resizeSection(60, 'docked in the left sidebar')
        await check('docked in the left sidebar, section resized', 'docked-resized')
        if (problems.length) throw new Error(problems.join('; '))
      }
    },
    // Both sidebars collapsed to rails of icons, the quota's small ring and percentage in place of
    // its icon; API output dropped on the right rail leaves the rail collapsed.
    {
      name: 'rails-collapsed',
      async run(page, notes) {
        await seedLayout(page, url, {
          version: 2,
          order: DOCK_ORDER,
          collapsed: {},
          sizes: {},
          dock: { prompt: 'left', inputs: 'left', quota: 'right', history: 'right' },
          sidebars: { left: { collapsed: false, width: 300 }, right: { collapsed: false, width: 300 } }
        })
        await openView(page, notes)
        await viewReady(page)
        for (const side of ['left', 'right']) {
          const p = await page.evaluate(
            `(() => { const b = document.querySelector('[data-harness-workspace] [data-ig-area=${J(side)}] [data-ig="sidebar-toggle"]'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), label: b.getAttribute('aria-label') } })()`
          )
          if (!p) throw new Error(`no collapse caret on the ${side} sidebar`)
          await page.click(p)
          await page.waitFor(`the ${side} sidebar to collapse to a rail`, `document.querySelector('[data-harness-workspace] [data-ig-area=${J(side)}]')?.getAttribute('data-rail') === 'true'`, 3000)
          notes.push(`clicked ${J(p.label)}: the ${side} sidebar is a rail`)
        }
        const rail = (await areas(page)).right
        const from = await page.evaluate(P(`point('drag', 'api')`))
        const how = await page.drag(from, { x: rail.x + Math.round(rail.w / 2), y: rail.y + Math.round(rail.h / 2) })
        await page.waitFor('API output to dock on the right rail, which stays collapsed', `${areaOf('api')} === 'right' && document.querySelector('[data-harness-workspace] [data-ig-area="right"]').getAttribute('data-rail') === 'true'`, 3000)
        notes.push(`dragged api by its ${from.how} onto the right rail with ${how} input`)
        await page.waitFor(
          'the quota rail item to show the small ring and percentage',
          `(() => { const q = document.querySelector('[data-harness-workspace] [data-ig-area="right"] [data-section="quota"]'); return Boolean(q && q.querySelector('[data-ig="quota-mini"] svg circle') && /\\d+%/.test(q.textContent)) })()`,
          3000
        )
        await offView(page)
        const a = await areas(page)
        const icons = await page.evaluate(
          `Object.fromEntries(['left', 'right'].map(side => [side, [...document.querySelectorAll('[data-harness-workspace] [data-ig-area=' + JSON.stringify(side) + '] [data-section]')].map(s => s.getAttribute('data-section') + ':' + (s.querySelector('[data-ig="quota-mini"]') ? 'ring ' + s.textContent.trim() : s.querySelector('[data-codicon]')?.getAttribute('data-codicon') ?? 'none'))]))`
        )
        const saved = await savedLayout(page)
        notes.push(`rails: left ${a.left?.w}px ${J(icons.left)}, right ${a.right?.w}px ${J(icons.right)}; saved sidebars ${J(saved?.sidebars)}`)
        const problems = []
        if (!(a.left?.w <= 48) || !(a.right?.w <= 48)) problems.push('a rail is wider than 48 px')
        if (a.left?.ids.join() !== 'prompt,inputs' || a.right?.ids.join() !== 'quota,history,api') problems.push(`rails hold left ${J(a.left?.ids)}, right ${J(a.right?.ids)}`)
        if ([...icons.left, ...icons.right].some(t => /:none$/.test(t))) problems.push('a rail item has no icon')
        if (!icons.right.some(t => /^quota:ring \d+%$/.test(t))) problems.push('the quota rail item does not show the small ring and percentage')
        if (saved?.sidebars?.left?.collapsed !== true || saved?.sidebars?.right?.collapsed !== true || saved?.dock?.api !== 'right') problems.push('the stored layout does not keep both rails collapsed with api docked right')
        // The right rail leaves the gear and the toggle visible, clickable and over no section.
        checkCorner(await cornerButtons(page), notes, problems)
        await page.evaluate(P('scrollTop()'))
        if (problems.length) throw new Error(problems.join('; '))
      }
    },
    // A layout saved by the build before sidebars (no version, no dock) opens with every section in
    // the middle, its order, collapse and size kept; the next change saves it as version 2.
    {
      name: 'old-saved-layout',
      async run(page, notes) {
        const old = { order: ['history', 'quota', 'prompt', 'inputs', 'output', 'api'], collapsed: { quota: true }, sizes: { api: { w: 520, h: 210 } } }
        await seedLayout(page, url, old)
        await openView(page, notes)
        await viewReady(page)
        const a = await areas(page)
        const s = (await page.evaluate(P('sections()'))).list
        const api = s.find(x => x.key === 'api')
        notes.push(`stored before: ${J(old)}`)
        notes.push(`areas ${J(Object.keys(a))}; middle order ${J(a.main?.ids)}; quota collapsed ${s.find(x => x.key === 'quota')?.collapsedAttr}; api ${api?.rect.w}px wide`)
        const problems = []
        if (Object.keys(a).join() !== 'main' || a.main.ids.join() !== old.order.join()) problems.push('every section should load in the middle in the saved order')
        if (s.find(x => x.key === 'quota')?.collapsedAttr !== 'true') problems.push('Image quota should stay collapsed')
        if (api?.rect.w !== 520) problems.push(`API output should keep its 520 px width, it is ${api?.rect.w}`)
        if (problems.length) throw new Error(problems.join('; '))
        await page.click(await page.evaluate(P(`point('collapse', 'history')`)))
        await page.waitFor('History to collapse', `${headOf('history')}?.collapsed === true`, 3000)
        const saved = await savedLayout(page)
        notes.push(`after collapsing History the stored layout is ${J(saved)}`)
        if (saved?.version !== 2 || saved.order?.join() !== old.order.join() || J(saved.dock) !== '{}' || !saved.sidebars?.left || !saved.sidebars?.right || saved.sizes?.api?.w !== 520 || !saved.collapsed?.quota)
          throw new Error('the next change should save version 2 with the old order, collapse and size, an empty dock and both sidebars')
        await page.evaluate(P('scrollTop()'))
      }
    },
    // A narrow page: the window at 700 px makes the page 476 px wide, narrower than two open 280 px
    // sidebars plus 200 px for the middle, so both draw as rails without changing what is stored;
    // with room again they open.
    {
      name: 'narrow-page',
      async run(page, notes) {
        await seedLayout(page, url, {
          version: 2,
          order: DOCK_ORDER,
          collapsed: {},
          sizes: {},
          dock: { prompt: 'left', quota: 'right' },
          sidebars: { left: { collapsed: false, width: 280 }, right: { collapsed: false, width: 280 } }
        })
        await openView(page, notes)
        await viewReady(page)
        const wide = await areas(page)
        if (wide.left?.rail !== 'false' || wide.right?.rail !== 'false') throw new Error('at 1440 px both sidebars should be open')
        const size = width => page.send('Emulation.setDeviceMetricsOverride', { width, height: opt.height, deviceScaleFactor: 1, mobile: false })
        try {
          await size(700)
          const w = await page.waitFor('the page to be 476 px wide', `(() => { const w = Math.round(document.querySelector('[data-harness-workspace] [data-ig="tab"]').getBoundingClientRect().width); return w === 476 && w })()`, 3000)
          await page.waitFor('both open sidebars to draw as rails', `[...document.querySelectorAll('[data-harness-workspace] [data-ig-area="left"],[data-harness-workspace] [data-ig-area="right"]')].every(a => a.getAttribute('data-rail') === 'true')`, 3000)
          await page.evaluate(P('scrollTop()'))
          const a = await areas(page)
          const saved = await savedLayout(page)
          const over = await overflowing(page)
          notes.push(`page ${w}px: left ${a.left.w}px rail, middle ${a.main.w}px, right ${a.right.w}px rail; saved sidebars ${J(saved?.sidebars)}; overflow ${over.length ? over.join(', ') : 'none'}`)
          const problems = []
          if (saved?.sidebars?.left?.collapsed !== false || saved?.sidebars?.right?.collapsed !== false) problems.push('the stored sidebars should stay open')
          if (a.main.w < 200) problems.push(`the middle is ${a.main.w} px wide`)
          if (over.length) problems.push(`overflow: ${over.join(', ')}`)
          if (problems.length) throw new Error(problems.join('; '))
        } catch (e) {
          await size(1440)
          throw e
        }
        return {
          after: async () => {
            await size(1440)
            await page.waitFor('the sidebars to open again with room', `[...document.querySelectorAll('[data-harness-workspace] [data-ig-area="left"],[data-harness-workspace] [data-ig-area="right"]')].every(a => a.getAttribute('data-rail') === 'false')`, 3000)
            notes.push('window back at 1440 px: both sidebars open again')
          }
        }
      }
    },
    // The timer during a run with the bars hidden and the pointer over the output section: the
    // timer in the body's top-left corner, the cluster with Download in the top-right corner, apart.
    {
      name: 'timer-and-download',
      async run(page, notes) {
        await load(page, url, { query: '&newestDone=1' })
        await openView(page, notes)
        await viewReady(page)
        await hideBars(page)
        await page.waitFor('the latest output image', `(${P("images('output')")} || []).some(i => i.complete)`, 5000)
        const box = await page.evaluate(P("point('textarea')"))
        if (!box) throw new Error('no prompt text box found')
        await page.click(box)
        await page.send('Input.insertText', { text: 'A red apple on a plain white table.' })
        const gen = await page.waitFor('Generate to be enabled', `(() => { const p = ${P("point('generate')")}; return p && !p.disabled && p })()`, 3000)
        await page.click(gen)
        await page.waitFor('the run timer to count', `/^\\d+ s$/.test(document.querySelector('[data-harness-workspace] [data-section="output"] [data-ig="run-timer"]')?.textContent ?? '')`, 5000)
        const at = await hoverSection(page, 'output')
        const measure = `(() => {
          const s = document.querySelector('[data-harness-workspace] [data-section="output"]')
          const t = s.querySelector('[data-ig="run-timer"]')
          const d = [...s.querySelectorAll('[data-ig="output-download"]')].find(el => getComputedStyle(el).visibility === 'visible' && el.getBoundingClientRect().width > 0)
          if (!t || !d) return null
          const box = el => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } }
          const a = box(t), b = box(d)
          if (b.w === 0) return null
          const hit = document.elementFromPoint(b.x + b.w / 2, b.y + b.h / 2)
          const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y
          return { timer: a, text: t.textContent, download: b, apart, clickable: Boolean(hit && d.contains(hit)), hit: hit ? hit.tagName.toLowerCase() + (hit.getAttribute('data-ig') ? '[data-ig=' + hit.getAttribute('data-ig') + ']' : '') + '.' + String(hit.className?.baseVal ?? hit.className).split(' ').join('.') : 'nothing', disabled: d.disabled === true, section: box(s) }
        })()`
        const m = await page.waitFor('the timer and the cluster with Download both shown', measure, 3000)
        notes.push(`timer ${J(m.text)} at ${m.timer.x},${m.timer.y} ${m.timer.w}x${m.timer.h}; Download at ${m.download.x},${m.download.y} ${m.download.w}x${m.download.h}; ${m.apart ? 'apart' : 'OVERLAPPING'}; Download ${m.clickable ? 'clickable' : `NOT clickable (found ${m.hit})`}${m.disabled ? ', disabled during the run' : ''}`)
        if (!m.apart || !m.clickable) throw new Error('the timer covers the output section\'s Download button')
        const s = m.section
        return {
          hold: { pointer: at, ready: `(${measure})?.apart === true` },
          clip: { x: Math.max(0, s.x - 10), y: Math.max(0, s.y - 10), width: s.w + 20, height: Math.min(s.h, 420) + 20, scale: 2 }
        }
      }
    },
    // Tab round 2, the history detail: named blocks that collapse, the inputs' original names, JSON
    // colours and the Restore settings button; the download name, file type and their settings.
    {
      name: 'detail-named-blocks',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        const record = await openRunDetail(page, 'r => r.inputs.length === 2', notes)
        const d = await page.waitFor(
          'three named blocks, the Restore button and both input tiles',
          `(() => { const d = ${DETAIL}; return d && d.blocks.length === 3 && d.restore && d.tiles.filter(t => t.loaded).length === 2 && d })()`,
          6000
        )
        notes.push(`blocks: ${d.blocks.map(b => `${J(b.name)} ${b.open === 'true' ? 'open' : 'closed'}`).join(', ')}; Restore button ${d.restore ? 'shown' : 'missing'}`)
        notes.push(`input tiles: ${d.tiles.map(t => `alt ${J(t.alt)}, tooltip ${J(t.tip)}`).join('; ')}`)
        const problems = []
        if (d.blocks.map(b => b.name).join('|') !== 'Request body|Reply headers|JSON reply') problems.push(`the blocks should be named Request body, Reply headers and JSON reply, they show ${J(d.blocks.map(b => b.name))}`)
        if (!d.blocks.every(b => b.open === 'true' && b.shown)) problems.push('every block should start open')
        const names = record.inputs.map(i => i.name)
        if (d.tiles.map(t => t.alt).join('|') !== names.join('|') || !d.tiles.every((t, i) => (t.tip || '').includes(names[i]))) problems.push(`the input tiles should carry the original names ${J(names)}`)
        for (const name of ['Request body', 'JSON reply']) {
          const b = d.blocks.find(x => x.name === name)
          const c = Object.fromEntries((b?.colours || []).map(x => x.split('=')))
          notes.push(`${name} colours: ${J(c)}`)
          const bad = jsonColourProblem(c, name === 'JSON reply' ? ['key', 'string', 'number', 'punct'] : ['key', 'string', 'punct'])
          if (bad) problems.push(`${name}: ${bad}`)
          if (!b?.textIsJson) problems.push(`${name} text is not the record's JSON character for character`)
        }
        if (problems.length) throw new Error(problems.join('; '))
        // Collapse Reply headers: its content stays in the page, hidden; the other two stay open.
        const t = await page.evaluate(`(() => { const b = [...document.querySelectorAll('[role=dialog] [data-ig="detail-block"]')].find(x => x.getAttribute('data-block') === 'Reply headers'); const el = b?.querySelector('[data-ig="detail-block-toggle"]'); if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
        if (!t) throw new Error('no toggle on the Reply headers block')
        await page.click(t)
        const after = await page.waitFor(
          'Reply headers to collapse with its content kept',
          `(() => { const d = ${DETAIL}; const b = d && d.blocks.find(x => x.name === 'Reply headers'); return b && b.open === 'false' && !b.shown && b.textLength > 0 && d.blocks.filter(x => x.name !== 'Reply headers').every(x => x.open === 'true' && x.shown) && d })()`,
          3000
        )
        notes.push(`after the Reply headers caret: ${after.blocks.map(b => `${b.name} ${b.open === 'true' ? 'open' : 'closed'} (${b.textLength} chars in the page)`).join(', ')}`)
        await page.evaluate(`document.querySelector('[role=dialog] [data-ig="history-detail"]')?.closest('.overflow-y-auto')?.scrollTo(0, 0)`)
      }
    },
    {
      name: 'detail-json-colours',
      needs: 'detail-named-blocks',
      clip: true,
      async run(page, notes) {
        const r = await page.evaluate(`(() => { const b = [...document.querySelectorAll('[role=dialog] [data-ig="detail-block"]')].find(x => x.getAttribute('data-block') === 'JSON reply'); if (!b) return null; b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(Math.min(r.height, window.innerHeight - r.top)) } })()`)
        if (!r) throw new Error('no JSON reply block in the detail view')
        notes.push(`JSON reply block at ${r.x},${r.y} ${r.w}x${r.h}`)
        return { clip: { x: Math.max(0, r.x - 8), y: Math.max(0, r.y - 8), width: Math.min(r.w, 700) + 16, height: Math.min(r.h, 420) + 16, scale: 2 } }
      }
    },
    {
      name: 'restore-settings',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        // Something else in the form first, so the restore has to replace it.
        await page.click(await page.evaluate(P("point('textarea')")))
        await page.send('Input.insertText', { text: 'A different prompt that the restore replaces.' })
        await page.send('DOM.setFileInputFiles', { files: inputFiles.slice(0, 1), objectId: (await page.evaluate(P('fileInput()'), { returnByValue: false })).objectId })
        await page.waitFor('one input tile', `(${P("images('inputs')")} || []).filter(i => i.complete).length === 1`, 5000)
        const record = await openRunDetail(page, 'r => r.inputs.length === 2', notes)
        const restore = await page.waitFor('the Restore settings button', `(() => { const b = document.querySelector('[role=dialog] [data-ig="detail-restore"]'); if (!b || b.disabled) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), text: b.textContent.trim() } })()`, 5000)
        const logBefore = await page.evaluate('window.__harness.backend.log.length')
        await page.click(restore)
        const want = { prompt: record.prompt, aspect: [OLD_SHAPES[record.aspect] ?? record.aspect], quality: record.quality, background: record.background, names: record.inputs.map(i => i.name) }
        const got = await page.waitFor(
          "the run's prompt, pickers and input images in the form",
          `(() => { const f = ${FORM}; const w = ${J(want)}; return f.prompt === w.prompt && w.aspect.includes(f.aspect) && f.quality === w.quality && f.background === w.background && f.inputs.filter(i => i.loaded).map(i => i.alt).join('|') === w.names.join('|') && f })()`,
          6000
        )
        notes.push(`clicked ${J(restore.text)}: prompt ${J(got.prompt.slice(0, 50))}…, shape ${J(got.aspect)} (record ${J(record.aspect)}), quality ${J(got.quality)}, background ${J(got.background)}, inputs ${J(got.inputs.map(i => i.alt))}`)
        const calls = await page.evaluate(`window.__harness.backend.log.slice(${logBefore}).map(e => e.method + ' ' + e.path)`)
        notes.push(`requests during the restore: ${J(calls)}`)
        if (calls.some(c => !/^GET \/runs\/[^/]+\/files\/[^/]+$/.test(c))) throw new Error(`the restore asked for something other than the files route: ${J(calls)}`)
        // The form's own saving keeps the restored prompt and shape (under the storage key form).
        const stored = await page.waitFor('the restored form in storage', `(() => { const s = JSON.parse(localStorage.getItem('hermes.plugin.image-gen.form') || 'null'); return s && s.prompt === ${J(record.prompt)} && s.aspect === ${J(want.aspect[0])} && s })()`, 3000)
        notes.push(`storage form: shape ${J(stored.aspect)}, quality ${J(stored.quality)}, background ${J(stored.background)}`)
        await closeDialog(page)
        await page.waitFor('the form still restored', `(() => { const f = ${FORM}; return f.prompt === ${J(record.prompt)} && f.inputs.filter(i => i.loaded).length === 2 })()`, 3000)
        await page.evaluate(P('scrollTop()'))
      }
    },
    // Restore settings while last session's input images are still coming back from the database
    // (each read slowed): the loading stops, and the form, the kept order and the database hold the
    // run's inputs alone, also after one more reload.
    {
      name: 'restore-during-input-reload',
      async run(page, notes) {
        const old = inputFiles.slice(0, 4)
        await keepInputs(page, url, notes, old)
        let names = null
        await slowedReload(page, url, notes, async () => {
          const record = await openRunDetail(page, 'r => r.inputs.length === 2', notes)
          names = record.inputs.map(i => i.name)
          const restore = await page.waitFor('the Restore settings button', `(() => { const b = document.querySelector('[role=dialog] [data-ig="detail-restore"]'); if (!b || b.disabled) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`, 5000)
          const before = await formNames(page)
          notes.push(`kept ${old.length} images, reloaded with each database read slowed by ${SLOW_READS_MS} ms; back before the click: ${J(before)}`)
          if (before.length >= old.length) throw new Error('every kept image was back before Restore settings was clicked, so the race was not tested')
          await page.click(restore)
          await page.waitFor("the run's inputs in the form", `${FORM}.inputs.filter(i => i.loaded).map(i => i.alt).join('|') === ${J(names.join('|'))}`, 6000)
          // Long enough for every kept image left to come back had the loading gone on.
          await sleep(old.length * SLOW_READS_MS + 1000)
          const after = await formNames(page)
          const kept = await page.evaluate(KEPT_STORE)
          notes.push(`after the click and ${old.length * SLOW_READS_MS + 1000} ms: form ${J(after)}; kept order ${kept?.order.length} ids, database ${kept?.entries.length} images; slowed reads started ${await page.evaluate('window.__slowReads.started')}`)
          if (after.join('|') !== names.join('|')) throw new Error(`the form holds ${J(after)}, not only the run's inputs ${J(names)}`)
          if (!keptMatches(kept, names.length)) throw new Error(`the kept order has ${kept?.order.length} ids and the database ${kept?.entries.length} images, not the run's ${names.length}`)
          await closeDialog(page)
        })
        await load(page, url, { fresh: false })
        await openView(page, notes)
        await page.waitFor("the run's inputs back after a reload", `${FORM}.inputs.filter(i => i.loaded).map(i => i.alt).join('|') === ${J(names.join('|'))}`, 6000)
        await sleep(1000)
        const again = await formNames(page)
        const kept = await page.evaluate(KEPT_STORE)
        notes.push(`after one more reload: form ${J(again)}; kept order ${kept?.order.length} ids, database ${kept?.entries.length} images`)
        if (again.join('|') !== names.join('|')) throw new Error(`after one more reload the form holds ${J(again)}, not only ${J(names)}`)
        if (!keptMatches(kept, names.length)) throw new Error(`after one more reload the kept order has ${kept?.order.length} ids and the database ${kept?.entries.length} images`)
      }
    },
    // An image added while last session's images are still coming back: it stays, the loading stops
    // with the images it had added, and the rest leave the form, the kept order and the database.
    {
      name: 'add-during-input-reload',
      async run(page, notes) {
        const old = inputFiles.slice(0, 3)
        const oldNames = old.map(f => path.basename(f))
        const added = path.basename(inputFiles[3])
        await keepInputs(page, url, notes, old)
        let after = null
        await slowedReload(page, url, notes, async () => {
          const before = await formNames(page)
          notes.push(`kept ${J(oldNames)}, reloaded with each database read slowed by ${SLOW_READS_MS} ms; back before the add: ${J(before)}`)
          if (before.length >= old.length) throw new Error('every kept image was back before the add, so the race was not tested')
          const input = await page.evaluate(P('fileInput()'), { returnByValue: false })
          if (!input.objectId) throw new Error('no file input in the input section')
          await page.send('DOM.setFileInputFiles', { files: [inputFiles[3]], objectId: input.objectId })
          await page.waitFor(`${added} in the form`, `${FORM}.inputs.some(i => i.loaded && i.alt === ${J(added)})`, 5000)
          const atAdd = await formNames(page)
          await sleep(old.length * SLOW_READS_MS + 1000)
          after = await formNames(page)
          const kept = await page.evaluate(KEPT_STORE)
          notes.push(`right after the add: ${J(atAdd)}; ${old.length * SLOW_READS_MS + 1000} ms later: ${J(after)}; kept order ${kept?.order.length} ids, database ${kept?.entries.length} images`)
          const earlier = after.slice(0, -1)
          if (after[after.length - 1] !== added) throw new Error(`${added} is not the last image: ${J(after)}`)
          if (after.join('|') !== atAdd.join('|')) throw new Error(`kept images arrived after the add: ${J(atAdd)} became ${J(after)}`)
          if (!earlier.length || earlier.join('|') !== oldNames.slice(0, earlier.length).join('|')) throw new Error(`the images before ${added} are not the first kept ones in order: ${J(earlier)}`)
          if (!keptMatches(kept, after.length)) throw new Error(`the kept order has ${kept?.order.length} ids and the database ${kept?.entries.length} images, not the form's ${after.length}`)
        })
        await load(page, url, { fresh: false })
        await openView(page, notes)
        await page.waitFor('the same images back after a reload', `${FORM}.inputs.filter(i => i.loaded).map(i => i.alt).join('|') === ${J(after.join('|'))}`, 6000)
        await sleep(1000)
        const again = await formNames(page)
        const kept = await page.evaluate(KEPT_STORE)
        notes.push(`after one more reload: form ${J(again)}; kept order ${kept?.order.length} ids, database ${kept?.entries.length} images`)
        if (again.join('|') !== after.join('|')) throw new Error(`after one more reload the form holds ${J(again)}, not ${J(after)}`)
        if (!keptMatches(kept, after.length)) throw new Error(`after one more reload the kept order has ${kept?.order.length} ids and the database ${kept?.entries.length} images`)
      }
    },
    {
      name: 'gear-popover',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        // The gear sits just left of the Hide section bars toggle, fixed in the tab's corner, and
        // covers no section when the tab is scrolled to its end.
        await page.evaluate(P('scrollEnd()'))
        await page.frames()
        const g = await page.evaluate(GEAR)
        if (!g.gear) throw new Error('no download settings gear in the tab')
        notes.push(`gear ${g.gear.w}x${g.gear.h} at ${g.gear.x},${g.gear.y}; toggle at ${g.toggle?.x},${g.toggle?.y}; ${g.ws.right - (g.gear.x + g.gear.w)}px from the tab's right, ${g.ws.bottom - (g.gear.y + g.gear.h)}px from its bottom; covers ${g.covers.join(', ') || 'no section'}`)
        const gap = g.toggle.x - (g.gear.x + g.gear.w)
        if (gap < 0 || gap > 8 || Math.abs(g.gear.y + g.gear.h / 2 - (g.toggle.y + g.toggle.h / 2)) > 2) throw new Error(`the gear should sit just left of the toggle (gap ${gap}px)`)
        if (g.ws.bottom - (g.gear.y + g.gear.h) > 32) throw new Error('the gear is not at the bottom of the tab')
        if (g.covers.length) throw new Error(`scrolled to the end, the gear covers ${g.covers.join(', ')}`)
        await page.evaluate(P('scrollTop()'))
        await page.click(await page.evaluate(`(${GEAR}).gearPoint`))
        const want = await page.evaluate(`(${EXPECTED_DEFAULT_NAME})(window.__harness.backend.state.records.find(r => r.state === 'done'))`)
        const first = await page.waitFor('the popover with the live example of the default name', `(() => { const p = ${POPOVER}; return p && p.example === ${J(want)} && p })()`, 5000)
        notes.push(`popover: pattern ${J(first.pattern)}, example ${J(first.example)} (expected ${J(want)} from the newest done run), type ${J(first.type)}, quality ${J(first.quality)}${first.qualityDisabled ? ' (greyed out)' : ''}`)
        if (first.type !== 'png' || first.quality !== '100' || !first.qualityDisabled) throw new Error('the defaults should be PNG with quality 100, greyed out')
        await page.evaluate(`(() => { const el = document.querySelector('[data-ig="download-pattern"]'); el.focus(); el.select() })()`)
        await page.send('Input.insertText', { text: '%{model}_%Y%m%d_%{shape}_%{width}x%{height}%q' })
        const ymd = await page.evaluate(`(() => { const d = new Date(Date.parse(window.__harness.backend.state.records.find(r => r.state === 'done').created_at)); const p = n => String(n).padStart(2, '0'); return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) })()`)
        const typed = await page.waitFor('the example to follow the typed pattern', `(() => { const p = ${POPOVER}; return p && p.example === ${J(`gpt-image-2-codex_${ymd}_1x1_1254x1254%q.png`)} && /%q/.test(p.note || '') && p })()`, 3000)
        notes.push(`typed a pattern: example ${J(typed.example)}, note ${J(typed.note)}`)
        // The quality slider beside the field: greyed out with it for PNG, in step with it for JPG.
        if (!typed.slider) throw new Error('no quality slider in the popover')
        notes.push(`popover slider: ${J(typed.slider)}`)
        if (typed.slider.type !== 'range' || typed.slider.min !== '1' || typed.slider.max !== '100' || typed.slider.value !== '100' || !typed.slider.disabled) throw new Error('the slider should run from 1 to 100, show 100 and be greyed out for PNG')
        const jpg = await page.evaluate(`(() => { const b = document.querySelector('[data-ig="download-popover"] [data-ig="download-type"] [data-id="jpg"]'); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
        await page.click(jpg)
        await page.waitFor('JPG picked, the slider and field enabled', `(() => { const p = ${POPOVER}; return p && p.type === 'jpg' && !p.qualityDisabled && p.slider && !p.slider.disabled })()`, 3000)
        await checkQualitySlider(page, '[data-ig="download-popover"]', POPOVER, notes, 'popover')
        const png = await page.evaluate(`(() => { const b = document.querySelector('[data-ig="download-popover"] [data-ig="download-type"] [data-id="png"]'); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
        await page.click(png)
        const back = await page.waitFor('PNG picked, the slider and field greyed out', `(() => { const p = ${POPOVER}; return p && p.type === 'png' && p.qualityDisabled && p.slider && p.slider.disabled && p })()`, 3000)
        notes.push(`PNG again: field ${J(back.quality)} and slider ${J(back.slider.value)} greyed out`)
        await settle(page)
      }
    },
    {
      name: 'download-types',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        const record = await page.evaluate(`window.__harness.backend.state.records.find(r => r.background === 'transparent' && r.state === 'done')`)
        // A fully transparent pixel of the canned transparent picture (the right half of its sky).
        const spot = { x: 235, y: 5 }
        const results = []
        for (const type of ['png', 'webp', 'jpg']) {
          await setDownloadType(page, type)
          const n = await page.evaluate('window.__harness.saved.length')
          await openRunDetail(page, `r => r.id === ${J(record.id)}`, notes)
          const btn = await page.waitFor('the detail Download button', `(() => { const b = document.querySelector('[role=dialog] [data-ig="detail-download"]'); if (!b || b.disabled || !document.querySelector('[role=dialog] .ig-detail-image > img')?.complete) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`, 5000)
          await page.click(btn)
          await page.waitFor(`the ${type} download`, `window.__harness.saved.length === ${n + 1}`, 8000)
          const got = await page.evaluate(`window.__harness.decodeSaved(-1, ${spot.x}, ${spot.y})`)
          results.push({ type, ...got })
          notes.push(`${type}: saved ${J(got.name)}, ${got.type}, ${got.bytes} bytes, ${got.width}x${got.height}, first bytes ${got.head.slice(0, 4).join(' ')}, pixel ${spot.x},${spot.y} = ${J(got.pixel)}`)
          await closeDialog(page)
        }
        const original = await page.evaluate(`window.__harness.backend.state.files.get(${J(`${record.id}/output.png`)}).bytes`)
        const [png, webp, jpg] = results
        const problems = []
        const stem = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_[0-9a-f]{6}$/
        const sends = await page.waitFor('the backend to get three files and delete each after its save', `(() => { const l = window.__harness.backend.state.saveLog; return l.length >= 3 && l.every(s => s.deleted) ? l.map(s => ({ name: s.name, mime: s.mime, bytes: s.bytes, deleted: s.deleted })) : null })()`, 5000).catch(async () => page.evaluate(`window.__harness.backend.state.saveLog.map(s => ({ name: s.name, mime: s.mime, bytes: s.bytes, deleted: s.deleted }))`))
        notes.push(`sent to the backend: ${J(sends)}`)
        if (!results.every(r => r.via === 'gateway')) problems.push(`every type should be saved through the gateway download of a file the backend wrote, got ${J(results.map(r => r.via))}`)
        if (sends.length !== 3 || sends.some((s, i) => s.name !== results[i].name || s.bytes !== results[i].bytes || !s.deleted)) problems.push(`the backend should get each converted file and its name once, and the file should be deleted after the save: ${J(sends)}`)
        if (png.type !== 'image/png' || !png.name.endsWith('.png') || png.bytes !== original || png.pixel[3] !== 0) problems.push(`PNG should be the original ${original} bytes with its transparency`)
        if (webp.type !== 'image/webp' || !webp.name.endsWith('.webp') || webp.head[8] !== 0x57 || webp.pixel[3] > 16) problems.push('WebP should be an image/webp blob that keeps the transparency')
        if (jpg.type !== 'image/jpeg' || !jpg.name.endsWith('.jpg') || jpg.head[0] !== 0xff || jpg.head[1] !== 0xd8 || jpg.pixel.slice(0, 3).some(v => v < 245) || jpg.pixel[3] !== 255) problems.push(`JPG should be an image/jpeg blob with the transparent pixel white, it is ${J(jpg.pixel)}`)
        if (!results.every(r => stem.test(r.name.replace(/\.[a-z]+$/, '')))) problems.push(`every name should follow the default pattern: ${J(results.map(r => r.name))}`)
        if (problems.length) throw new Error(problems.join('; '))
        // The send to the backend fails: the same JPG is saved through a named link, and a notice says so.
        await page.evaluate('window.__harness.backend.setFailSaves(true)')
        {
          const n = await page.evaluate('window.__harness.saved.length')
          const toastsAt = await page.evaluate('window.__harness.toasts.length')
          await openRunDetail(page, `r => r.id === ${J(record.id)}`, notes)
          const btn = await page.waitFor('the detail Download button', `(() => { const b = [...document.querySelectorAll('[role=dialog] [data-ig="detail-download"]')].find(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible'); if (!b || b.disabled || !document.querySelector('[role=dialog] .ig-detail-image > img')?.complete) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`, 5000)
          await page.click(btn)
          await page.waitFor('the fallback link download', `window.__harness.saved.length === ${n + 1}`, 8000)
          const got = await page.evaluate(`window.__harness.decodeSaved(-1, ${spot.x}, ${spot.y})`)
          const said = await page.waitFor('the fallback notice', `(() => { const t = window.__harness.toasts.slice(${toastsAt}); return t.length ? t : null })()`, 3000)
          notes.push(`send failed: saved ${J(got.name)} via ${got.via}, ${got.type}, ${got.bytes} bytes; notices ${J(said)}`)
          await closeDialog(page)
          await page.evaluate('window.__harness.backend.setFailSaves(false)')
          if (got.via !== 'link' || got.type !== 'image/jpeg' || got.name !== jpg.name) throw new Error(`a failed send should fall back to the named link with the same JPG, got ${J(got)}`)
          if (!said.some(t => t.kind === 'warning' && /link/i.test(t.message) && /Downloads/.test(t.message))) throw new Error(`the fallback should say the file is saved through a link into Downloads: ${J(said)}`)
        }
        await page.click(await page.evaluate(`(${GEAR}).gearPoint`))
        await page.waitFor('the popover with JPG picked', `(${POPOVER})?.type === 'jpg'`, 3000)
      }
    },
    {
      name: 'settings-download',
      async run(page, notes) {
        await load(page, url)
        await openView(page, notes)
        await viewReady(page)
        const gear = await page.evaluate(`(() => { const r = document.querySelector('[data-harness-settings]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
        await page.click(gear)
        const row = await page.waitFor(
          'the Image Gen entry under Settings → Plugins',
          `(() => { const b = [...document.querySelectorAll('[data-harness-settings-area] [data-testid^="plugin-settings-row-desktop:"]')].find(x => /Image Gen/.test(x.textContent)); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`,
          3000
        )
        await page.click(row)
        const s = await page.waitFor('the download name, file type and quality settings', `(() => { const p = ${SETTINGS_DOWNLOAD}; return p && p.example && p })()`, 3000)
        notes.push(`settings page: switches ${s.switches}, pattern ${J(s.pattern)}, example ${J(s.example)}, type ${J(s.type)}, quality ${J(s.quality)}${s.qualityDisabled ? ' (greyed out)' : ''}`)
        if (s.switches !== 1) throw new Error(`the settings page should keep one switch, it has ${s.switches}`)
        if (s.type !== 'png' || s.quality !== '100' || !s.qualityDisabled) throw new Error('the page should show PNG with quality 100, greyed out')
        if (!s.slider || s.slider.type !== 'range' || s.slider.value !== '100' || !s.slider.disabled) throw new Error(`the page should show a quality slider at 100, greyed out for PNG: ${J(s.slider)}`)
        notes.push(`settings page slider: ${J(s.slider)}`)
        const webp = await page.evaluate(`(() => { const b = document.querySelector('[data-harness-settings-area] [data-ig="download-type"] [data-id="webp"]'); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
        await page.click(webp)
        await page.waitFor('WebP picked and the quality field enabled', `(() => { const p = ${SETTINGS_DOWNLOAD}; return p && p.type === 'webp' && !p.qualityDisabled })()`, 3000)
        await page.waitFor('WebP picked and the quality slider enabled', `(() => { const p = ${SETTINGS_DOWNLOAD}; return p && p.slider && !p.slider.disabled })()`, 3000)
        await checkQualitySlider(page, '[data-harness-settings-area] [data-ig="download-settings"]', SETTINGS_DOWNLOAD, notes, 'settings page')
        // The same store: the tab's popover shows the page's choice at once.
        await page.click(await page.evaluate(`(${GEAR}).gearPoint`))
        const pop = await page.waitFor('the tab popover to show WebP and quality 75 on its slider and field', `(() => { const p = ${POPOVER}; return p && p.type === 'webp' && !p.qualityDisabled && p.quality === '75' && p.slider && p.slider.value === '75' && !p.slider.disabled && p })()`, 3000)
        const saved = await page.evaluate(`localStorage.getItem('hermes.plugin.image-gen.download')`)
        notes.push(`picked WebP and quality 75 on the page: the tab popover shows ${J(pop.type)}, field ${J(pop.quality)}, slider ${J(pop.slider.value)}; storage download=${saved}`)
        if (!/"type":"webp"/.test(saved || '') || !/"quality":75/.test(saved || '')) throw new Error(`the download setting was not saved: ${saved}`)
      }
    },
    {
      name: 'api-json-colours',
      clip: true,
      async run(page, notes) {
        await load(page, url, { query: '&backend=auto' })
        await openView(page, notes)
        await page.click(await page.evaluate(P("point('textarea')")))
        await page.send('Input.insertText', { text: 'A red apple on a plain white table, simple flat illustration.' })
        await page.click(await page.waitFor('Generate to be enabled', `(() => { const p = ${P("point('generate')")}; return p && !p.disabled && p })()`, 3000))
        const c = await page.waitFor(
          'the finished run in the API output with JSON colours',
          `(() => { const log = document.querySelector('[data-ig="api-log"]'); if (!log || !/done: /.test(log.textContent)) return null; const cols = {}; for (const s of log.querySelectorAll('[class^="ig-j-"]')) cols[s.className.replace('ig-j-', '')] = getComputedStyle(s).color; return cols.key && cols.string && cols.number && { cols, text: log.textContent } })()`,
          10000
        )
        notes.push(`API output colours: ${J(c.cols)}`)
        const bad = jsonColourProblem(Object.fromEntries(Object.entries(c.cols).map(([k, v]) => [`ig-j-${k}`, v])), ['key', 'string', 'number', 'word', 'punct'])
        if (bad) throw new Error(bad)
        if (!/request: \{"prompt": /.test(c.text)) throw new Error('the request line lost its text')
        await settle(page)
        const r = await page.evaluate(`(() => { const s = document.querySelector('[data-section="api"]'); s.scrollIntoView({ block: 'nearest' }); const b = s.querySelector('[data-ig="api-log"]'); b.scrollTop = 0; const r = s.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } })()`)
        return { clip: { x: Math.max(0, r.x - 8), y: Math.max(0, r.y - 8), width: r.w + 16, height: r.h + 16, scale: 2 } }
      }
    },
    // A section's corner resize with every history run listed: while the pointer moves only the
    // resized section changes (no other section's content and not the view itself renders again,
    // and the history list's DOM is untouched), and on release the size the pointer asked for is
    // saved. Prompt is resized in the middle (its width and height), then docked in the left
    // sidebar (the sidebar's width and its height).
    {
      name: 'resize-renders-once',
      async run(page, notes) {
        const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: RENDER_COUNTER })
        try {
          await load(page, url)
          await openView(page, notes)
          await viewReady(page)
          const total = await page.evaluate('window.__harness.backend.state.records.length')
          const h0 = await page.waitFor('the first history page with Show more', `(() => { const h = ${P('history()')}; return h && h.ids.length === 20 && h.more && h })()`, 5000)
          await page.click(h0.more)
          await page.waitFor('every run in the history list', `(() => { const h = ${P('history()')}; return h && h.ids.length === ${total} && !h.more })()`, 5000)
          await settle(page)
          if (!(await page.evaluate('window.__igRenders?.injected === true'))) throw new Error('React did not connect to the render counter')
          notes.push(`history loaded: ${total} runs listed`)
          const problems = []
          problems.push(...(await resizeWatched(page, notes, 'in the middle', -60, 90)))
          const tab = await tabBox(page)
          const from = await page.evaluate(P(`point('drag', 'prompt')`))
          if (!from) throw new Error('no drag handle on the Prompt section')
          await page.drag(from, { x: tab.left - 40, y: Math.round(tab.top + tab.height / 2) })
          await page.waitFor('Prompt to dock in the left sidebar', `${areaOf('prompt')} === 'left'`, 3000)
          await settle(page)
          notes.push('Prompt dragged by its bar to the left sidebar')
          problems.push(...(await resizeWatched(page, notes, 'docked in the left sidebar', 60, 80)))
          if (problems.length) throw new Error(problems.join('; '))
        } finally {
          await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
        }
      }
    }
  ]
}

// A stand-in React DevTools hook, put in the page before React loads: it counts, by component
// name, the function components that rendered in each commit. A subtree React skipped keeps its
// old child fibers, so the walk does not go into it.
const RENDER_COUNTER = `(() => {
  const state = { injected: false, commits: 0, counts: {} }
  window.__igRenders = state
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    isDisabled: false,
    renderers: new Map(),
    inject(internals) { state.injected = true; this.renderers.set(1, internals); return 1 },
    checkDCE() {},
    onScheduleFiberRoot() {},
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onCommitFiberRoot(id, root) {
      state.commits++
      const stack = [root.current]
      while (stack.length) {
        const f = stack.pop()
        if (typeof f.type === 'function' && (f.flags & 1)) {
          const name = (f.type.displayName || f.type.name || '?').replace(/\\d+$/, '')
          state.counts[name] = (state.counts[name] || 0) + 1
        }
        if (f.sibling) stack.push(f.sibling)
        if (f.child && !(f.alternate && f.alternate.child === f.child)) stack.push(f.child)
      }
    }
  }
})()`

// The content of the sections that are not resized (Image quota left out: its clock renders it
// every 5 s), and the view that holds them all.
const OTHER_RENDERS = ['ImageGenView', 'InputsSection', 'OutputSection', 'ApiSection', 'HistorySection']

// Drag the Prompt section's corner by (dx, dy) with the pointer in 12 steps and hold it: count the
// renders and the history list's DOM changes over the moves, read the live size, release, and
// check the saved and drawn size against what the pointer asked for. Returns the problems found.
async function resizeWatched(page, notes, where, dx, dy) {
  const problems = []
  const start = await page.waitFor(
    `${where}: the Prompt section's corner handle`,
    `(() => {
      const sec = document.querySelector('[data-harness-workspace] [data-section="prompt"]')
      const handle = sec?.querySelector('[data-ig="resize"]')
      const body = sec?.querySelector('.ig-body')
      if (!handle || !body) return null
      handle.scrollIntoView({ block: 'nearest' })
      const r = handle.getBoundingClientRect()
      const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2)
      const top = document.elementFromPoint(x, y)
      const area = sec.closest('[data-ig-area]')
      const side = area.getAttribute('data-ig-area')
      const grid = document.querySelector('[data-harness-workspace] .ig-grid')
      return { x, y, onTop: Boolean(top && handle.contains(top)), topIs: top ? top.tagName.toLowerCase() + '.' + top.className : 'nothing', side, w: side === 'main' ? sec.getBoundingClientRect().width : area.getBoundingClientRect().width, h: body.getBoundingClientRect().height, gridW: grid.getBoundingClientRect().width }
    })()`,
    3000
  )
  if (!start.onTop) return [`${where}: the corner handle is not the element on top at its centre (${start.topIs})`]
  const want = { w: Math.round(Math.max(200, start.side === 'main' ? Math.min(start.gridW, start.w + dx) : start.w + dx)), h: Math.round(Math.max(60, start.h + dy)) }
  await page.evaluate(`(() => {
    const R = window.__igRenders
    R.commits = 0
    R.counts = {}
    const list = document.querySelector('[data-harness-workspace] [data-section="history"] .ig-body')
    window.__igHistoryMutations = 0
    window.__igHistoryObserver?.disconnect()
    window.__igHistoryObserver = new MutationObserver(m => { window.__igHistoryMutations += m.length })
    window.__igHistoryObserver.observe(list, { subtree: true, childList: true, attributes: true, characterData: true })
    return true
  })()`)
  await page.mouse('mouseMoved', start.x, start.y)
  await page.mouse('mousePressed', start.x, start.y, 1)
  const steps = 12
  for (let i = 1; i <= steps; i++) {
    await page.mouse('mouseMoved', Math.round(start.x + (dx * i) / steps), Math.round(start.y + (dy * i) / steps), 1)
    await sleep(20)
  }
  await page.frames()
  const mid = await page.evaluate(`(() => {
    const sec = document.querySelector('[data-harness-workspace] [data-section="prompt"]')
    const area = sec.closest('[data-ig-area]')
    const w = ${J(start.side)} === 'main' ? sec.getBoundingClientRect().width : area.getBoundingClientRect().width
    window.__igHistoryObserver.takeRecords().forEach(() => window.__igHistoryMutations++)
    return { w: Math.round(w), h: Math.round(sec.querySelector('.ig-body').getBoundingClientRect().height), commits: window.__igRenders.commits, counts: { ...window.__igRenders.counts }, mutations: window.__igHistoryMutations }
  })()`)
  await page.mouse('mouseReleased', start.x + dx, start.y + dy, 0)
  await page.evaluate('(window.__igHistoryObserver?.disconnect(), true)')
  const saved = await page.waitFor(
    `${where}: the resized size to be saved`,
    `(() => { const l = JSON.parse(localStorage.getItem(${J(LAYOUT_KEY)}) || 'null'); const s = l?.sizes?.prompt; const w = ${J(start.side)} === 'main' ? s?.w : l?.sidebars?.[${J(start.side)}]?.width; return s && s.h === ${want.h} && w === ${want.w} ? { w, h: s.h } : null })()`,
    3000
  ).catch(async () => {
    const l = await savedLayout(page)
    problems.push(`${where}: saved ${J({ size: l?.sizes?.prompt, sidebar: l?.sidebars?.[start.side] })}, the pointer asked for ${want.w}x${want.h}`)
    return null
  })
  await page.frames()
  const drawn = await page.evaluate(`(() => {
    const sec = document.querySelector('[data-harness-workspace] [data-section="prompt"]')
    const area = sec.closest('[data-ig-area]')
    const w = ${J(start.side)} === 'main' ? sec.getBoundingClientRect().width : area.getBoundingClientRect().width
    return { w: Math.round(w), h: Math.round(sec.querySelector('.ig-body').getBoundingClientRect().height) }
  })()`)
  const others = OTHER_RENDERS.filter(n => mid.counts[n]).map(n => `${n} ${mid.counts[n]}`)
  notes.push(
    `${where}: corner dragged by ${dx}, ${dy} in ${steps} moves from ${Math.round(start.w)}x${Math.round(start.h)}; while held: ${mid.w}x${mid.h}, ${mid.commits} React commits, renders ${J(mid.counts)}, history list DOM changes ${mid.mutations}; asked ${want.w}x${want.h}, saved ${saved ? `${saved.w}x${saved.h}` : 'not as asked'}, drawn ${drawn.w}x${drawn.h}`
  )
  if (others.length) problems.push(`${where}: during the moves other sections or the view rendered again: ${others.join(', ')}`)
  if (mid.mutations) problems.push(`${where}: the history list's DOM changed ${mid.mutations} times during the moves`)
  if (Math.abs(mid.w - want.w) > 1 || Math.abs(mid.h - want.h) > 1) problems.push(`${where}: while held the section is ${mid.w}x${mid.h}, the pointer asks for ${want.w}x${want.h}`)
  if (Math.abs(drawn.w - want.w) > 1 || Math.abs(drawn.h - want.h) > 1) problems.push(`${where}: after release the section is drawn ${drawn.w}x${drawn.h}, saved ${want.w}x${want.h}`)
  return problems
}

// ---------------------------------------------------------------------------------------------
// helpers of the tab round 2 detail, restore and download scenarios (function declarations and
// expressions the scenarios evaluate in the page)

const OLD_SHAPES = { square: '1:1', portrait: '2:3', landscape: '3:2' }

// The open detail view: its named blocks (name, caret state, whether the content shows, its text
// length, whether that text is pretty JSON character for character, the colour of each JSON token
// class), the Restore button and the input tiles.
const DETAIL = `(() => {
  const d = document.querySelector('[role=dialog]')
  if (!d || !d.querySelector('[data-ig="history-detail"]')) return null
  const shown = el => Boolean(el && el.getClientRects().length)
  const isJson = text => { try { return JSON.stringify(JSON.parse(text), null, 1) === text } catch { return false } }
  return {
    blocks: [...d.querySelectorAll('[data-ig="detail-block"]')].map(b => {
      const body = b.querySelector('[data-ig="detail-block-body"]')
      const text = body ? body.textContent : ''
      return {
        name: b.querySelector('[data-ig="detail-block-name"]')?.textContent ?? null,
        open: b.querySelector('[data-ig="detail-block-toggle"]')?.getAttribute('aria-expanded') ?? null,
        shown: shown(body),
        textLength: text.length,
        textIsJson: isJson(text),
        colours: [...new Set([...b.querySelectorAll('[class^="ig-j-"]')].map(s => s.className + '=' + getComputedStyle(s).color))]
      }
    }),
    restore: Boolean(d.querySelector('[data-ig="detail-restore"]')),
    tiles: [...d.querySelectorAll('.ig-inputs img')].map(i => ({ alt: i.alt, tip: i.getAttribute('data-tip') || i.title || '', loaded: i.complete && i.naturalWidth > 0 }))
  }
})()`

// The form in the tab: the prompt, the value each picker shows (a pressed segment's id, or a
// select's shown value) and the input tiles.
const FORM = `(() => {
  const picked = ig => {
    const el = document.querySelector('[data-harness-workspace] [data-ig="' + ig + '"]')
    if (!el) return null
    const p = el.querySelector('[aria-pressed="true"]')
    return p ? p.getAttribute('data-id') : (el.querySelector('[data-slot="select-value"]')?.textContent ?? null)
  }
  return {
    prompt: document.querySelector('[data-harness-workspace] [data-ig="prompt"]')?.value ?? null,
    aspect: picked('aspect'),
    quality: picked('quality'),
    background: picked('background'),
    inputs: [...document.querySelectorAll('[data-section="inputs"] [data-ig="input"] img')].map(i => ({ alt: i.alt, loaded: i.complete && i.naturalWidth > 0 }))
  }
})()`

// The download settings gear, the bars toggle, the tab's box and the sections the gear covers.
const GEAR = `(() => {
  const root = document.querySelector('[data-harness-workspace]')
  const rect = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } }
  const gear = rect(root.querySelector('[data-ig="download-gear"]'))
  const toggle = rect(root.querySelector('[data-ig="bars-toggle"]'))
  const ws = root.getBoundingClientRect()
  const covers = gear ? [...root.querySelectorAll('[data-section]')].filter(s => { const r = s.getBoundingClientRect(); return !(r.right <= gear.x || gear.x + gear.w <= r.left || r.bottom <= gear.y || gear.y + gear.h <= r.top) }).map(s => s.getAttribute('data-section')) : []
  return { gear, toggle, ws: { right: Math.round(ws.right), bottom: Math.round(ws.bottom) }, covers, gearPoint: gear ? { x: gear.x + gear.w / 2, y: gear.y + gear.h / 2 } : null }
})()`

// The download settings inside one container (the gear's popover or the settings page).
const READ_FIELDS = `(el => {
  const q = s => el.querySelector(s)
  const t = q('[data-ig="download-type"] [aria-pressed="true"]')
  const qa = q('[data-ig="download-quality"]')
  const sl = q('[data-ig="download-quality-slider"]')
  return {
    pattern: q('[data-ig="download-pattern"]')?.value ?? null,
    example: q('[data-ig="download-example"]')?.textContent ?? null,
    note: q('[data-ig="download-unknown"]')?.textContent ?? null,
    type: t ? t.getAttribute('data-id') : null,
    quality: qa ? qa.value : null,
    qualityDisabled: Boolean(qa?.disabled),
    slider: sl ? { type: sl.type, min: sl.min, max: sl.max, value: sl.value, disabled: sl.disabled } : null,
    switches: el.querySelectorAll('[role=switch]').length
  }
})`

// The quality slider and number field inside the container `sel`: their boxes, a point at `frac`
// of the slider's width, and whether the popover or page box holds both and the row fits.
const QUALITY_ROW = (sel, frac) => `(() => {
  const box = document.querySelector(${J(sel)})
  if (!box || !box.getClientRects().length) return null
  const sl = box.querySelector('[data-ig="download-quality-slider"]')
  const num = box.querySelector('[data-ig="download-quality"]')
  if (!sl || !num) return null
  sl.scrollIntoView({ block: 'nearest' })
  const rect = el => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } }
  const b = rect(box), s = rect(sl), n = rect(num)
  const inside = r => r.x >= b.x && r.y >= b.y && r.x + r.w <= b.x + b.w && r.y + r.h <= b.y + b.h
  return {
    box: b, slider: s, field: n,
    fits: inside(s) && inside(n) && b.x >= 0 && b.y >= 0 && b.x + b.w <= window.innerWidth && b.y + b.h <= window.innerHeight && box.scrollWidth <= box.clientWidth + 1,
    sameRow: Math.abs(s.y + s.h / 2 - (n.y + n.h / 2)) <= 4,
    point: { x: Math.round(s.x + s.w * ${frac}), y: Math.round(s.y + s.h / 2) }
  }
})()`

// Check the quality slider in `sel` (the popover or the settings page) with WebP or JPG picked:
// a click on the slider moves the field and the saved value, typing in the field moves the slider.
async function checkQualitySlider(page, sel, read, notes, where) {
  const row = await page.waitFor(`the quality slider and field ${where}`, QUALITY_ROW(sel, 0.3), 3000)
  notes.push(`${where}: slider ${row.slider.w}x${row.slider.h} at ${row.slider.x},${row.slider.y}, field ${row.field.w}x${row.field.h} at ${row.field.x},${row.field.y}, box ${row.box.w}x${row.box.h} at ${row.box.x},${row.box.y}; fits ${row.fits}, same row ${row.sameRow}`)
  if (!row.fits) throw new Error(`${where}: the slider and field do not fit inside the box and the window`)
  if (!row.sameRow) throw new Error(`${where}: the slider is not beside the field`)
  await page.click(row.point)
  const moved = await page.waitFor(
    `${where}: the field and the saved value to follow the slider`,
    `(() => { const p = ${read}; const s = JSON.parse(localStorage.getItem('hermes.plugin.image-gen.download') || 'null'); return p && p.slider && p.slider.value !== '100' && p.quality === p.slider.value && s && String(s.quality) === p.slider.value && { p, s } })()`,
    3000
  )
  notes.push(`${where}: clicked the slider at 30%: slider ${J(moved.p.slider.value)}, field ${J(moved.p.quality)}, saved quality ${moved.s.quality}`)
  await page.evaluate(`(() => { const el = document.querySelector(${J(sel)}).querySelector('[data-ig="download-quality"]'); el.focus(); el.select() })()`)
  await page.send('Input.insertText', { text: '75' })
  const typed = await page.waitFor(
    `${where}: the slider to follow the typed 75`,
    `(() => { const p = ${read}; const s = JSON.parse(localStorage.getItem('hermes.plugin.image-gen.download') || 'null'); return p && p.slider && p.slider.value === '75' && p.quality === '75' && s && s.quality === 75 && { p, s } })()`,
    3000
  )
  notes.push(`${where}: typed 75 in the field: slider ${J(typed.p.slider.value)}, saved quality ${typed.s.quality}`)
  return moved.p.slider.value
}
const POPOVER = `(() => { const p = document.querySelector('[data-ig="download-popover"]'); return p && p.getClientRects().length ? ${READ_FIELDS}(p) : null })()`
const SETTINGS_DOWNLOAD = `(() => { const a = document.querySelector('[data-harness-settings-area]'); return a && a.querySelector('[data-ig="download-pattern"]') ? ${READ_FIELDS}(a) : null })()`

// The default pattern's name for a record: date and time of created_at in this computer's zone,
// and the first six of the run id's eight hex digits.
const EXPECTED_DEFAULT_NAME = `(r => { const d = new Date(Date.parse(r.created_at)); const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds()) + '_' + r.id.slice(-8, -2) + '.png' })`

// The computed colours of the JSON token classes `c` ({ 'ig-j-key': 'rgb(…)', … }): a problem when
// a wanted class is missing or two wanted classes share one colour (a theme variable the page lacks
// falls back to the text colour, so every class would match the punctuation).
function jsonColourProblem(c, wanted) {
  const missing = wanted.filter(k => !c[`ig-j-${k}`])
  if (missing.length) return `no ${missing.join(', ')} colour`
  const seen = new Map()
  for (const k of wanted) {
    const v = c[`ig-j-${k}`]
    if (seen.has(v)) return `${seen.get(v)} and ${k} share the colour ${v}`
    seen.set(v, k)
  }
  return null
}

// The visible prompt box: its size, its resize style, its smallest height and that height in
// lines, its bottom-right corner 4 px in (where the browser draws the box's own resize handle) and
// the element on top at that point; the gap from its bottom to the Generate button of its section
// and whether that button or its row (a disabled button lets the pointer through) is on top at its
// middle once scrolled into view.
const PROMPT_BOX = `(() => {
  const el = [...document.querySelectorAll('[data-harness-workspace] [data-ig="prompt"]')].find(e => e.getClientRects().length)
  if (!el) return null
  const name = n => n.tagName.toLowerCase() + (n.getAttribute('data-ig') ? '[data-ig=' + n.getAttribute('data-ig') + ']' : '') + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\\s+/).slice(0, 3).join('.') : '')
  const gen = el.closest('[data-ig-section]')?.querySelector('[data-ig="generate"]')
  let genReach = false
  let genTop = 'no Generate button'
  if (gen) {
    gen.scrollIntoView({ block: 'nearest' })
    const g = gen.getBoundingClientRect()
    const at = document.elementFromPoint(Math.round(g.left + g.width / 2), Math.round(g.top + g.height / 2))
    genReach = !!at && (gen.parentElement ?? gen).contains(at)
    genTop = at ? name(at) : 'nothing'
  }
  el.scrollIntoView({ block: 'nearest' })
  const r = el.getBoundingClientRect()
  const x = Math.round(r.right - 4)
  const y = Math.round(r.bottom - 4)
  const hit = document.elementFromPoint(x, y)
  const cs = getComputedStyle(el)
  const min = parseFloat(cs.minHeight) || 0
  const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth)
  const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2
  return {
    x, y, w: Math.round(r.width), h: Math.round(r.height), resize: cs.resize, min: Math.round(min), minLines: Math.round(((min - pad) / lh) * 10) / 10,
    top: hit === el ? 'the box' : hit ? name(hit) : 'nothing',
    genGap: gen ? Math.round(gen.getBoundingClientRect().top - r.bottom) : null, genReach, genTop
  }
})()`

// Drag the prompt box's corner handle `dy` px down (up when negative) with the pointer. The box must
// end at its old height plus `dy`, or at its smallest height when that is more, the Generate button
// must keep its distance under the box and stay reachable, and the smallest height must be a few
// lines. Returns a problem or null.
async function dragPromptCorner(page, where, notes, dy) {
  const box = await page.waitFor('the prompt box', PROMPT_BOX, 3000)
  await page.drag({ x: box.x, y: box.y }, { x: box.x, y: box.y + dy }, 12)
  await sleep(200)
  const after = await page.evaluate(PROMPT_BOX)
  const want = Math.max(box.min, box.h + dy)
  const how = dy < 0 ? `up ${-dy}` : `down ${dy}`
  notes.push(`${where}: box ${box.w}x${box.h} (smallest ${box.min} px, ${box.minLines} lines), resize ${box.resize}, on top at its corner ${box.top}; corner dragged ${how} px with the pointer: ${after.w}x${after.h}, Generate ${box.genGap} -> ${after.genGap} px under it`)
  const problems = []
  if (Math.abs(after.h - want) > 6) problems.push(`dragging the prompt box's corner ${how} px left its height at ${after.h}px (was ${box.h}px, wanted ${want}px; on top at the corner: ${box.top})`)
  if (box.minLines > 4) problems.push(`the prompt box's smallest height is ${box.min}px, ${box.minLines} lines`)
  if (after.genGap === null || Math.abs(after.genGap - box.genGap) > 2) problems.push(`Generate moved from ${box.genGap} to ${after.genGap} px under the box`)
  if (!after.genReach) problems.push(`Generate is not reachable (on top at its middle: ${after.genTop})`)
  return problems.length ? `${where}: ${problems.join(', ')}` : null
}

// Click the history row of the first canned run `predicate` matches and wait for its detail view
// with every image loaded. Returns the record.
async function openRunDetail(page, predicate, notes) {
  const record = await page.evaluate(`window.__harness.backend.state.records.find(${predicate})`)
  if (!record) throw new Error(`no canned run matches ${predicate}`)
  const p = await page.waitFor(
    `run ${record.id} in the history list`,
    `(() => { const b = document.querySelector('[data-section="history"] [data-run-id=${J(record.id)}]'); if (!b) return null; b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`,
    5000
  )
  await page.click(p)
  await page.waitFor(
    `the detail view of run ${record.id}`,
    `(() => { const d = document.querySelector('[role=dialog] [data-ig="history-detail"]'); if (!d) return false; const imgs = [...d.querySelectorAll('img')]; return imgs.length >= 1 + ${record.inputs.length} && imgs.every(i => i.complete) })()`,
    6000
  )
  notes?.push(`opened the detail view of run ${record.id} (${record.inputs.length} inputs)`)
  return record
}

async function closeDialog(page) {
  const close = await page.evaluate(`(() => { const b = document.querySelector('[role=dialog] [data-slot="dialog-close-button"]'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
  if (!close) throw new Error('no close button on the detail view')
  await page.click(close)
  await page.waitFor('the detail view to close', `!document.querySelector('[role=dialog]')`, 3000)
}

// Pick a file type in the gear's popover, then close the popover with the gear.
async function setDownloadType(page, type) {
  const gear = await page.evaluate(`(${GEAR}).gearPoint`)
  if (!gear) throw new Error('no download settings gear in the tab')
  await page.click(gear)
  const b = await page.waitFor(
    'the file type picker in the popover',
    `(() => { const b = document.querySelector('[data-ig="download-popover"] [data-ig="download-type"] [data-id=${J(type)}]'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`,
    3000
  )
  await page.click(b)
  await page.waitFor(`${type} picked`, `(${POPOVER})?.type === ${J(type)}`, 3000)
  await page.click(gear)
  await page.waitFor('the popover to close', `!(${POPOVER})`, 3000)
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
  // The page errors not reported yet. The count already read is kept in the page's own harness
  // object, so a reload or a new Chromium, which starts a new one, starts again from its first error.
  const takeErrors = p =>
    p.evaluate('(() => { const H = window.__harness; if (!H) return []; const e = H.errors.slice(H.errorsRead || 0); H.errorsRead = H.errors.length; return e })()').catch(() => [])
  const failWith = (entry, what, errors) => {
    entry.status = 'failed'
    entry.error = `${entry.error ? `${entry.error}; ` : ''}${what}: ${errors[0].split('\n')[0]}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ''}`
  }
  let n = 0
  for (const sc of list) {
    n++
    const file = `${pad(n)}-${sc.name}.png`
    const notes = []
    const entry = { name: sc.name, file, status: 'ok', notes }
    // Errors from after the last scenario's last read: its picture and its `after` steps run in
    // between, and the page's own timers.
    const earlier = await takeErrors(page)
    if (earlier.length) failWith(entry, 'page error before this scenario began', earlier)
    let clip
    let hold
    let after
    try {
      const r = await sc.run(page, notes)
      clip = r?.clip
      hold = r?.hold
      after = r?.after
    } catch (e) {
      entry.status = 'failed'
      entry.error = `${entry.error ? `${entry.error}; ` : ''}${e.message}`
    }
    try {
      const newErrors = await takeErrors(page)
      if (newErrors.length) failWith(entry, 'page error', newErrors)
      const H = await page.evaluate('({ stubs: [...new Set(window.__harness.stubs)], notReal: [...new Set(window.__harness.notReal)] })')
      if (H.stubs.length) notes.push(`SDK parts used that the page only stubs: ${H.stubs.join(', ')}`)
      if (H.notReal.length) notes.push(`host members read that the real SDK lacks: ${H.notReal.join(', ')}`)
      const sc2 = await page.evaluate(P('scroller()')).catch(() => null)
      if (sc2) notes.push(`the view scrolls: ${sc2.clientHeight}px box, ${sc2.scrollHeight}px content, at ${sc2.scrollTop}px`)
      await page.screenshot(path.join(runDir, file), clip, hold)
    } catch (e) {
      entry.status = 'failed'
      entry.error = `${entry.error ? `${entry.error}; ` : ''}screenshot: ${e.message}`
    }
    // `after`: the scenario's steps that follow its picture (a held drag released, the window
    // size put back).
    if (after) {
      try {
        await after()
      } catch (e) {
        entry.status = 'failed'
        entry.error = `${entry.error ? `${entry.error}; ` : ''}after the picture: ${e.message}`
      }
    }
    const late = await takeErrors(page)
    if (late.length) failWith(entry, 'page error after the picture', late)
    report.scenarios.push(entry)
    log(`${entry.status === 'ok' ? 'OK  ' : 'FAIL'}  ${file}${entry.error ? `  — ${entry.error}` : ''}`)
    for (const note of notes) log(`        ${note}`)
    writeReport()
  }
  // A page error after the last scenario's last read fails that scenario.
  const last = report.scenarios.at(-1)
  const trailing = await takeErrors(page)
  if (last && trailing.length) {
    failWith(last, 'page error after the last scenario', trailing)
    log(`FAIL  ${last.file}  — ${last.error}`)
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
