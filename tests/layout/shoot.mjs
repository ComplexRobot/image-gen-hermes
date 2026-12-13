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

function startBrowser() {
  const bin = BROWSERS[opt.browser]
  if (!bin || !fs.existsSync(bin)) throw new Error(`no Chromium binary for --browser ${opt.browser} at ${bin}`)
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-gen-layout-chrome-'))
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
  const stderr = []
  browser.stdio[2].on('data', d => stderr.push(String(d)))
  browser.on('exit', code => {
    if (!cleaned) console.error(`Chromium exited (${code}). ${stderr.join('').slice(-800)}`)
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
  return { send, on }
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
  const screenshot = async (file, clip) => {
    // Pointer off the view (no hover state left from the last click), transitions finished.
    await mouse('mouseMoved', 110, opt.height - 12)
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

// Click the plugin's title-bar button in the stand-in title bar, then wait for its view.
async function openView(page, notes) {
  const btn = await page.evaluate(`(() => { const b = document.querySelector('[data-harness-tool]'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
  if (!btn) throw new Error('the stand-in title bar has no button from the plugin')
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

function scenarios(ctx) {
  const { url, inputFiles } = ctx
  return [
    {
      name: 'default-layout',
      async run(page, notes) {
        await load(page, url)
        const s = await openView(page, notes)
        // The palette command opens the same tab: the view must stay one tab.
        await page.evaluate('window.__harness.openViaPalette()')
        await sleep(200)
        const ws = await page.evaluate('window.__harness.workspace()')
        const tabs = await page.evaluate(`document.querySelectorAll('[data-harness-tab]').length`)
        notes.push(`title-bar button then palette command: ${tabs - 1} plugin tab, workspace ${J(ws)}`)
        await settle(page)
        if (s.list.length !== 6) throw new Error(`expected six sections, found ${s.list.length}`)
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
        if (d.overflowX > 4) notes.push(`WARNING: content reaches ${d.overflowX}px past the dialog's right edge (clipped or scrolled sideways)`)
      }
    },
    {
      name: 'fallback-page',
      async run(page, notes) {
        await load(page, url, { query: '&noWorkspace=1' })
        await openView(page, notes)
        const ws = await page.evaluate('window.__harness.workspace()')
        notes.push(`without host.openWorkspace the title-bar button opened ${J(ws)}`)
        if (!ws?.route) throw new Error('no route page opened')
      }
    }
  ]
}

// ---------------------------------------------------------------------------------------------

const report = { plugin: pluginPath, runDir, browser: BROWSERS[opt.browser], theme: opt.theme, viewport: `1440x${opt.height}`, scenarios: [], problems: [] }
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
    let clip
    try {
      const r = await sc.run(page, notes)
      clip = r?.clip
    } catch (e) {
      entry.status = 'failed'
      entry.error = e.message
    }
    try {
      const H = await page.evaluate('({ errors: window.__harness.errors, stubs: [...new Set(window.__harness.stubs)], notReal: [...new Set(window.__harness.notReal)] })')
      const newErrors = H.errors.slice(errBefore)
      if (newErrors.length) {
        entry.status = 'failed'
        entry.error = `${entry.error ? `${entry.error}; ` : ''}page error: ${newErrors[0].split('\n')[0]}`
      }
      if (H.stubs.length) notes.push(`SDK parts used that the page only stubs: ${H.stubs.join(', ')}`)
      if (H.notReal.length) notes.push(`host members read that the real SDK lacks: ${H.notReal.join(', ')}`)
      const sc2 = await page.evaluate(P('scroller()')).catch(() => null)
      if (sc2) notes.push(`the view scrolls: ${sc2.clientHeight}px box, ${sc2.scrollHeight}px content, at ${sc2.scrollTop}px`)
      await page.screenshot(path.join(runDir, file), clip)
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
