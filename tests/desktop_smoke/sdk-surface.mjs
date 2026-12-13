// Reads the real Hermes desktop SDK source so the mocks match it name for name.
//
// - exportNames: every value name `@hermes/plugin-sdk` exports at run time (sdk/index.ts and the
//   modules it re-exports). The app's loader builds its shim from the same namespace keys
//   (sdk/runtime.ts), so a plugin importing any other name fails to link there too.
// - constants: the literal values of exported UPPER_CASE constants (area ids such as
//   TITLEBAR_AREAS, PALETTE_AREA, ROUTES_AREA), read from their defining modules.
// - hostKeys / ctxKeys: the members of the real `host` object and of the object
//   `createPluginContext` returns.
// - allowedSpecifiers and the loader's own import scanner, taken from contrib/runtime-loader.ts
//   and sdk/runtime.ts.
//
// The SDK folder defaults to the installed Hermes and can be moved with HERMES_DESKTOP_SRC.
import fs from 'node:fs'
import path from 'node:path'
import { transformSync } from 'esbuild'

export const DEFAULT_SDK_SRC = '/usr/local/lib/hermes-agent/apps/desktop/src'

export function sdkSrcDir() {
  return process.env.HERMES_DESKTOP_SRC || DEFAULT_SDK_SRC
}

// ---------------------------------------------------------------------------------------------
// The loader's own lexer: importSpecifierRe, codeRanges and inCode, cut out of
// contrib/runtime-loader.ts and compiled, so string, comment and regex text is treated exactly as
// the app treats it. Falls back to a plain lexer, with `exact: false`, when the markers move.

let scannerCache = null

function fallbackCodeRanges(src) {
  const ranges = []
  let start = 0
  let i = 0
  while (i < src.length) {
    const c = src[i]
    const d = src[i + 1]
    let end = -1
    if (c === '/' && d === '/') end = src.indexOf('\n', i) < 0 ? src.length : src.indexOf('\n', i)
    else if (c === '/' && d === '*') end = src.indexOf('*/', i + 2) < 0 ? src.length : src.indexOf('*/', i + 2) + 2
    else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1
      end = j + 1
    }
    if (end >= 0) {
      if (i > start) ranges.push([start, i])
      i = end
      start = end
    } else i++
  }
  if (src.length > start) ranges.push([start, src.length])
  return ranges
}

export function loaderScanner() {
  if (scannerCache) return scannerCache
  const file = path.join(sdkSrcDir(), 'contrib/runtime-loader.ts')
  const raw = fs.readFileSync(file, 'utf8')
  const start = raw.indexOf('const importSpecifierRe')
  const end = raw.indexOf('/** Rewrite ONLY mapped import specifiers')
  if (start < 0 || end < 0 || end < start) {
    scannerCache = {
      exact: false,
      importSpecifierRe: () => /(from\s*|import\s*\(\s*|import\s+)(['"])([^'"]+)\2/g,
      codeRanges: fallbackCodeRanges,
      inCode: (ranges, at) => ranges.some(([s, e]) => at >= s && at < e)
    }
    return scannerCache
  }
  const snippet = `${raw.slice(start, end)}\nreturn { importSpecifierRe, codeRanges, inCode }\n`
  const { code } = transformSync(snippet, { loader: 'ts', target: 'esnext' })
  // The snippet is the app's own lexer source (plain functions, no imports).
  scannerCache = { exact: true, ...Function(code)() }
  return scannerCache
}

// ---------------------------------------------------------------------------------------------
// SDK source reading

const normalizedCache = new Map()

// Types removed and strings double-quoted by esbuild; `masked` blanks every string, comment and
// regex so braces and commas can be counted safely. Offsets are the same in both.
function normalized(file) {
  if (!normalizedCache.has(file)) {
    const raw = fs.readFileSync(file, 'utf8')
    const loader = file.endsWith('.tsx') ? 'tsx' : file.endsWith('.ts') ? 'ts' : 'js'
    const { code } = transformSync(raw, { loader, format: 'esm', target: 'esnext', legalComments: 'none' })
    const scanner = loaderScanner()
    const ranges = scanner.codeRanges(code)
    const chars = code.replace(/[^\n]/g, ' ').split('')
    for (const [s, e] of ranges) for (let i = s; i < e; i++) chars[i] = code[i]
    normalizedCache.set(file, { code, masked: chars.join(''), ranges, inCode: at => scanner.inCode(ranges, at) })
  }
  return normalizedCache.get(file)
}

function* codeMatches(src, re) {
  for (const m of src.code.matchAll(re)) if (src.inCode(m.index)) yield m
}

function resolveModule(fromFile, spec, srcDir) {
  let base
  if (spec.startsWith('@/')) base = path.join(srcDir, spec.slice(2))
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(fromFile), spec)
  else return null // a package (nanostores, @hermes/shared, ...): not followed
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  return null
}

// Index of the bracket that closes the one opened at `open`, on masked text.
function matchBrace(masked, open) {
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    const c = masked[i]
    if (c === '{' || c === '(' || c === '[') depth++
    else if (c === '}' || c === ')' || c === ']') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

// Top-level member names of the object literal whose `{` is at `open`.
function objectKeys(masked, open) {
  const close = matchBrace(masked, open)
  const body = masked.slice(open + 1, close)
  const entries = []
  let depth = 0
  let start = 0
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if ('{(['.includes(c)) depth++
    else if ('})]'.includes(c)) depth--
    else if (c === ',' && depth === 0) {
      entries.push(body.slice(start, i))
      start = i + 1
    }
  }
  entries.push(body.slice(start))
  const keys = []
  const spreads = []
  for (const raw of entries) {
    const entry = raw.trim()
    if (!entry) continue
    let m
    if ((m = /^\.\.\.\s*([\w$]+)\s*(\()?/.exec(entry))) spreads.push({ name: m[1], call: Boolean(m[2]) })
    else if ((m = /^(?:async\s+|get\s+|set\s+)?\*?\s*([\w$]+)\s*[:(]/.exec(entry))) keys.push(m[1])
    else if ((m = /^([\w$]+)$/.exec(entry))) keys.push(m[1])
  }
  return { keys, spreads }
}

function collectExports(file, srcDir, names, origins, seen) {
  if (seen.has(file)) return
  seen.add(file)
  const src = normalized(file)
  for (const m of codeMatches(src, /export\s*\*\s*as\s+([\w$]+)\s+from\s*"([^"]+)"/g)) names.add(m[1])
  for (const m of codeMatches(src, /export\s*\*\s*from\s*"([^"]+)"/g)) {
    const target = resolveModule(file, m[1], srcDir)
    if (!target) throw new Error(`sdk-surface: cannot follow "export * from '${m[1]}'" in ${file}`)
    collectExports(target, srcDir, names, origins, seen)
  }
  // esbuild turns `export { a } from 'x'` into `import { a } from 'x'` plus one `export { a }`
  // list, so map local names back to the module they were imported from.
  const imported = new Map()
  for (const m of codeMatches(src, /import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g)) {
    for (const item of m[1].split(',')) {
      const parts = item.trim().split(/\s+as\s+/)
      if (parts[0]) imported.set((parts[1] || parts[0]).trim(), { spec: m[2], local: parts[0].trim() })
    }
  }
  for (const m of codeMatches(src, /export\s*\{([^}]*)\}\s*(?:from\s*"([^"]+)")?/g)) {
    for (const item of m[1].split(',')) {
      const parts = item.trim().split(/\s+as\s+/)
      if (!parts[0]) continue
      let local = parts[0].trim()
      const exported = (parts[1] || parts[0]).trim()
      if (exported === 'default') continue
      names.add(exported)
      let from = m[2] ? resolveModule(file, m[2], srcDir) : file
      if (!m[2] && imported.has(local)) {
        const imp = imported.get(local)
        from = resolveModule(file, imp.spec, srcDir)
        local = imp.local
      }
      if (from) origins.set(exported, { file: from, local })
    }
  }
  for (const m of codeMatches(src, /export\s+(?:async\s+)?(?:const|let|var|function\s*\*?|class)\s+([\w$]+)/g)) {
    names.add(m[1])
    origins.set(m[1], { file, local: m[1] })
  }
}

// Literal value of `const local = "..."` or `const local = { a: "...", ... }` in `file`.
function constantValue(file, local, depth = 0) {
  const src = normalized(file)
  const re = new RegExp(`(?:^|[\\s;])(?:export\\s+)?const\\s+${local.replace(/\$/g, '\\$')}\\s*=\\s*`, 'gm')
  const m = codeMatches(src, re).next().value
  if (!m) {
    if (depth > 3) return undefined
    const again = codeMatches(src, new RegExp(`export\\s*\\{[^}]*\\b${local}\\b[^}]*\\}\\s*from\\s*"([^"]+)"`, 'g')).next().value
    const next = again && resolveModule(file, again[1], sdkSrcDir())
    return next ? constantValue(next, local, depth + 1) : undefined
  }
  const at = m.index + m[0].length
  const str = /^"((?:[^"\\]|\\.)*)"/.exec(src.code.slice(at))
  if (str) return JSON.parse(`"${str[1]}"`)
  if (src.code[at] === '{') {
    const text = src.code.slice(at, matchBrace(src.masked, at) + 1)
    // A plain object of string values only, checked before it is evaluated.
    if (/^\{[\s\w$:",.\-]*\}$/.test(text)) return Function(`"use strict"; return (${text})`)()
  }
  return undefined
}

function hostKeysFrom(indexFile, srcDir) {
  const src = normalized(indexFile)
  // esbuild moves `export` to one list at the end, so look for the declaration itself.
  const at = codeMatches(src, /(?:^|[\s;])const\s+host\s*=\s*\{/gm).next().value
  if (!at) throw new Error('sdk-surface: no `const host = {` in sdk/index.ts')
  const { keys, spreads } = objectKeys(src.masked, at.index + at[0].length - 1)
  for (const spread of spreads) {
    const imp = codeMatches(src, new RegExp(`import\\s*\\{[^}]*\\b${spread.name}\\b[^}]*\\}\\s*from\\s*"([^"]+)"`, 'g')).next().value
    const file = imp ? resolveModule(indexFile, imp[1], srcDir) : indexFile
    if (!file) continue
    const other = normalized(file)
    const def = codeMatches(other, new RegExp(`const\\s+${spread.name}\\s*=\\s*\\{`, 'g')).next().value
    if (def) keys.push(...objectKeys(other.masked, def.index + def[0].length - 1).keys)
  }
  return keys
}

function ctxKeysFrom(pluginFile) {
  const src = normalized(pluginFile)
  const fnKeys = fnName => {
    const fn = codeMatches(src, new RegExp(`function\\s+${fnName}\\s*\\(`, 'g')).next().value
    if (!fn) return null
    const paramsOpen = src.masked.indexOf('(', fn.index)
    const bodyOpen = src.masked.indexOf('{', matchBrace(src.masked, paramsOpen))
    const body = src.masked.slice(bodyOpen, matchBrace(src.masked, bodyOpen))
    const ret = /\breturn\s*\{/.exec(body)
    if (!ret) return null
    return objectKeys(src.masked, bodyOpen + ret.index + ret[0].length - 1)
  }
  const top = fnKeys('createPluginContext')
  if (!top) throw new Error('sdk-surface: no createPluginContext return object in contrib/plugin.ts')
  const keys = [...top.keys]
  for (const spread of top.spreads) if (spread.call) keys.push(...(fnKeys(spread.name)?.keys || []))
  return keys
}

function allowedSpecifiersFrom(runtimeFile) {
  const raw = fs.readFileSync(runtimeFile, 'utf8')
  const out = []
  for (const m of raw.matchAll(/(?:'([^']+)'|([A-Za-z_$][\w$]*))\s*:\s*shimUrl\(/g)) out.push(m[1] || m[2])
  return out
}

// The areas whose TitlebarTool data the app draws as title-bar buttons. The SDK has no constant for
// them: app/contrib/panes.tsx reads `titleBar.tools.${side}` for side 'left' | 'right'.
// (TITLEBAR_AREAS are render slots, which the app treats as page-owned chrome.)
function titlebarToolAreasFrom(panesFile) {
  const raw = fs.readFileSync(panesFile, 'utf8')
  const fn = /function\s+useTitlebarToolContributions\s*\(\s*side\s*:\s*([^)]*)\)[\s\S]*?useContributions\(`([\w.]+)\$\{side\}`\)/.exec(raw)
  if (!fn) return null
  const sides = [...fn[1].matchAll(/'([a-z]+)'/g)].map(m => m[1])
  return sides.map(side => `${fn[2]}${side}`)
}

let surfaceCache = null

export function readSdkSurface() {
  if (surfaceCache) return surfaceCache
  const srcDir = sdkSrcDir()
  const indexFile = path.join(srcDir, 'sdk/index.ts')
  if (!fs.existsSync(indexFile)) {
    throw new Error(`sdk-surface: the real SDK source is missing at ${indexFile} (set HERMES_DESKTOP_SRC)`)
  }
  const names = new Set()
  const origins = new Map()
  collectExports(indexFile, srcDir, names, origins, new Set())
  const constants = {}
  for (const name of names) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) continue
    const origin = origins.get(name)
    if (!origin) continue
    const value = constantValue(origin.file, origin.local)
    if (value !== undefined) constants[name] = value
  }
  const hostKeys = hostKeysFrom(indexFile, srcDir)
  const ctxKeys = ctxKeysFrom(path.join(srcDir, 'contrib/plugin.ts'))
  const allowedSpecifiers = allowedSpecifiersFrom(path.join(srcDir, 'sdk/runtime.ts'))
  const titlebarToolAreas = titlebarToolAreasFrom(path.join(srcDir, 'app/contrib/panes.tsx'))
  if (!titlebarToolAreas || titlebarToolAreas.length < 1) {
    throw new Error('sdk-surface: could not read the title-bar tool areas from app/contrib/panes.tsx (useTitlebarToolContributions)')
  }
  // Sanity: a parse that went wrong must not pass as "the SDK has no such name".
  const must = ['host', 'Codicon', 'TITLEBAR_AREAS', 'PALETTE_AREA', 'ROUTES_AREA', 'captureGatewayFileDownload', 'useValue', 'atom']
  const missing = must.filter(n => !names.has(n))
  if (missing.length || names.size < 100) {
    throw new Error(`sdk-surface: export parse looks wrong (${names.size} names, missing ${missing.join(', ')})`)
  }
  for (const k of ['openWorkspace', 'navigate', 'notify']) {
    if (!hostKeys.includes(k)) throw new Error(`sdk-surface: host parse looks wrong, no host.${k}`)
  }
  for (const k of ['register', 'registerMany', 'rest', 'storage', 'onDispose', 'setInterval']) {
    if (!ctxKeys.includes(k)) throw new Error(`sdk-surface: ctx parse looks wrong, no ctx.${k}`)
  }
  for (const k of ['@hermes/plugin-sdk', 'react', 'react/jsx-runtime']) {
    if (!allowedSpecifiers.includes(k)) throw new Error(`sdk-surface: import map parse looks wrong, no ${k}`)
  }
  for (const k of ['TITLEBAR_AREAS', 'PALETTE_AREA', 'ROUTES_AREA', 'PANES_AREA']) {
    if (constants[k] === undefined) throw new Error(`sdk-surface: could not read the value of ${k}`)
  }
  surfaceCache = {
    srcDir,
    exportNames: [...names].sort(),
    constants,
    hostKeys: [...new Set(hostKeys)],
    ctxKeys: [...new Set(ctxKeys)],
    allowedSpecifiers,
    titlebarToolAreas,
    exactLexer: loaderScanner().exact
  }
  return surfaceCache
}

// ---------------------------------------------------------------------------------------------
// Plugin source checks shared by both tools

// Every import specifier in plugin code, and the names it pulls from the SDK, as the loader sees it.
export function scanImports(source) {
  const scanner = loaderScanner()
  const ranges = scanner.codeRanges(source)
  const specifiers = []
  for (const m of source.matchAll(scanner.importSpecifierRe())) {
    if (m[3] && scanner.inCode(ranges, m.index ?? 0)) specifiers.push({ spec: m[3], index: m.index })
  }
  const sdkNames = new Set()
  for (const m of source.matchAll(/import\s*(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*(['"])@hermes\/plugin-sdk\2/g)) {
    if (!scanner.inCode(ranges, m.index)) continue
    for (const item of m[1].split(',')) {
      const name = item.trim().split(/\s+as\s+/)[0].trim()
      if (name) sdkNames.add(name)
    }
  }
  return { exact: scanner.exact, specifiers, sdkNames: [...sdkNames] }
}

// Rewrite mapped specifiers in code ranges only, as the loader's rewriteSpecifiers does.
export function rewriteSpecifiers(source, map) {
  const scanner = loaderScanner()
  const ranges = scanner.codeRanges(source)
  return source.replace(scanner.importSpecifierRe(), (whole, pre, quote, spec, offset) =>
    map[spec] && scanner.inCode(ranges, Number(offset)) ? `${pre}${quote}${map[spec]}${quote}` : whole
  )
}

// The static checks both tools run before loading a plugin. Returns a list of problems.
export function staticPluginChecks(source, surface = readSdkSurface()) {
  const problems = []
  const scan = scanImports(source)
  const bad = [...new Set(scan.specifiers.map(s => s.spec).filter(s => !surface.allowedSpecifiers.includes(s)))]
  if (bad.length) {
    problems.push(
      `unsupported import${bad.length > 1 ? 's' : ''}: ${bad.join(', ')} (the app's loader allows only ${surface.allowedSpecifiers.join(', ')})`
    )
  }
  const unknown = scan.sdkNames.filter(n => !surface.exportNames.includes(n))
  if (unknown.length) problems.push(`imports from @hermes/plugin-sdk that the real SDK does not export: ${unknown.join(', ')}`)
  return { problems, scan }
}
