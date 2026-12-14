// Canned records and a fake backend that answers the Shared contract's routes the way
// `ctx.rest` would: it resolves with the JSON reply, and for an HTTP error it throws
// Error("<status>: <JSON body>") with `statusCode`, the shape the app's REST transport throws.
// Runs in Node (load test) and in the browser (layout page): no Node or DOM APIs.

// ---------------------------------------------------------------------------------------------
// PNG encoding (stored deflate blocks, so no zlib is needed)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function adler32(bytes) {
  let a = 1
  let b = 0
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521
    b = (b + a) % 65521
  }
  return ((b << 16) | a) >>> 0
}

export function encodePng(width, height, paint) {
  const raw = new Uint8Array(height * (width * 4 + 1))
  let p = 0
  for (let y = 0; y < height; y++) {
    raw[p++] = 0
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = paint(x, y)
      raw[p++] = r
      raw[p++] = g
      raw[p++] = b
      raw[p++] = a
    }
  }
  const blocks = Math.ceil(raw.length / 65535) || 1
  const z = new Uint8Array(2 + raw.length + blocks * 5 + 4)
  let q = 0
  z[q++] = 0x78
  z[q++] = 0x01
  for (let i = 0; i < blocks; i++) {
    const chunk = raw.subarray(i * 65535, Math.min(raw.length, (i + 1) * 65535))
    z[q++] = i === blocks - 1 ? 1 : 0
    z[q++] = chunk.length & 0xff
    z[q++] = chunk.length >>> 8
    z[q++] = ~chunk.length & 0xff
    z[q++] = (~chunk.length >>> 8) & 0xff
    z.set(chunk, q)
    q += chunk.length
  }
  const ad = adler32(raw)
  z[q++] = ad >>> 24
  z[q++] = (ad >>> 16) & 0xff
  z[q++] = (ad >>> 8) & 0xff
  z[q++] = ad & 0xff

  const chunks = []
  const chunk = (type, data) => {
    const out = new Uint8Array(12 + data.length)
    const dv = new DataView(out.buffer)
    dv.setUint32(0, data.length)
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
    out.set(data, 8)
    dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length))
    chunks.push(out)
  }
  const ihdr = new Uint8Array(13)
  const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, width)
  dv.setUint32(4, height)
  ihdr[8] = 8
  ihdr[9] = 6
  chunk('IHDR', ihdr)
  chunk('IDAT', z.subarray(0, q))
  chunk('IEND', new Uint8Array(0))
  const sig = [137, 80, 78, 71, 13, 10, 26, 10]
  const total = sig.length + chunks.reduce((n, c) => n + c.length, 0)
  const png = new Uint8Array(total)
  png.set(sig, 0)
  let o = sig.length
  for (const c of chunks) {
    png.set(c, o)
    o += c.length
  }
  return png
}

export function toBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64')
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

export const pngDataUrl = (w, h, paint) => {
  const bytes = encodePng(w, h, paint)
  return { dataUrl: `data:image/png;base64,${toBase64(bytes)}`, bytes: bytes.length }
}

// Simple pictures, so screenshots show which image is where.
export const paints = {
  // green: the picture a run made during this page's life, so it differs from the canned red one.
  apple: (size, green = false) => (x, y) => {
    const cx = size / 2
    const cy = size * 0.55
    const r = size * 0.28
    const d = Math.hypot(x - cx, y - cy)
    const shade = Math.round((d / r) * 40)
    if (d < r) return green ? [120 - shade, 200 - shade, 60, 255] : [214 - shade, 38, 46, 255]
    const leaf = Math.hypot(x - cx - size * 0.08, y - size * 0.22)
    if (leaf < size * 0.07) return green ? [40, 110, 50, 255] : [60, 150, 70, 255]
    if (Math.abs(x - cx) < size * 0.012 && y > size * 0.2 && y < size * 0.3) return [90, 60, 30, 255]
    return y > size * 0.78 ? [236, 232, 226, 255] : [250, 249, 246, 255]
  },
  figure: (w, h) => (x, y) => {
    const t = y / h
    const sky = [40 + Math.round(t * 60), 80 + Math.round(t * 40), 170 - Math.round(t * 50), 255]
    const head = Math.hypot(x - w / 2, y - h * 0.3) < w * 0.12
    const body = Math.abs(x - w / 2) < w * 0.16 - (y - h * 0.42) * 0.05 && y > h * 0.42 && y < h * 0.85
    if (head) return [245, 205, 120, 255]
    if (body) return [240, 180, 60, Math.round(250 + (x % 5))]
    return x < w * 0.5 ? sky : [sky[0], sky[1], sky[2], 0]
  },
  tile: (w, h, hue) => (x, y) => {
    const stripe = Math.floor((x + y) / 14) % 2
    const base = hslToRgb(hue, 0.55, stripe ? 0.55 : 0.45)
    const border = x < 3 || y < 3 || x >= w - 3 || y >= h - 3
    return border ? [255, 255, 255, 255] : [...base, 255]
  }
}

function hslToRgb(h, s, l) {
  const k = n => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)]
}

// ---------------------------------------------------------------------------------------------
// record helpers

// POST /runs aspect: the fifteen ratio ids, and the round-1 names kept as aliases. The size sent
// follows the orientation only (Shared contract, round 2): 1:1 square, wider landscape, taller portrait.
const RATIO_IDS = ['1:1', '5:4', '4:5', '4:3', '3:4', '3:2', '2:3', '16:10', '16:9', '9:16', '2:1', '1:2', '21:9', '3:1', '1:3']
const ratioSize = r => {
  const [w, h] = r.split(':').map(Number)
  return w === h ? '1024x1024' : w > h ? '1536x1024' : '1024x1536'
}
const SIZES = { square: '1024x1024', portrait: '1024x1536', landscape: '1536x1024', ...Object.fromEntries(RATIO_IDS.map(r => [r, ratioSize(r)])) }
const pad = n => String(n).padStart(2, '0')

function localStamp(d) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}
function isoWithOffset(d) {
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}
let hexCounter = 0x3f9a01c2
const nextHex = () => ((hexCounter = (hexCounter * 1103515245 + 12345) >>> 0) >>> 0).toString(16).padStart(8, '0')
export const runId = d => `${localStamp(d)}-${nextHex()}`

function replyHeaders({ requestId, usedPercent, resetAt, nowSec, withQuota = true, status = 200 }) {
  const h = [
    ['date', new Date(nowSec * 1000).toUTCString()],
    ['content-type', 'application/json'],
    ['transfer-encoding', 'chunked'],
    ['connection', 'keep-alive'],
    ['server', 'cloudflare']
  ]
  if (withQuota) {
    h.push(
      ['x-codex-active-limit', 'imagegen_premium'],
      ['x-codex-plan-type', 'plus'],
      ['x-codex-primary-used-percent', String(usedPercent)],
      ['x-codex-secondary-used-percent', '0'],
      ['x-codex-primary-window-minutes', '1440'],
      ['x-codex-primary-over-secondary-limit-percent', '0'],
      ['x-codex-secondary-window-minutes', '0'],
      ['x-codex-primary-reset-after-seconds', String(resetAt - nowSec)],
      ['x-codex-secondary-reset-after-seconds', '0'],
      ['x-codex-primary-reset-at', String(resetAt)],
      ['x-codex-secondary-reset-at', ''],
      ['x-codex-credits-has-credits', 'False'],
      ['x-codex-credits-balance', ''],
      ['x-codex-credits-unlimited', 'False']
    )
  }
  h.push(
    ['x-codex-imagegen-request-id', requestId],
    ['cross-origin-opener-policy', 'same-origin-allow-popups'],
    ['x-oai-request-id', requestId],
    ['x-openai-proxy-wasm', 'v0.1'],
    ['x-content-type-options', 'nosniff'],
    ['set-cookie', '__cf_bm=<masked>'],
    ['set-cookie', '_cfuvid=<masked>'],
    ['set-cookie', 'oai-sc=<masked>'],
    ['set-cookie', '__cflb=<masked>'],
    ['referrer-policy', 'strict-origin-when-cross-origin'],
    ['cf-cache-status', 'DYNAMIC'],
    ['strict-transport-security', 'max-age=31536000; includeSubDomains; preload'],
    ['content-encoding', 'gzip'],
    ['cf-ray', `a691d7cd8d5f46f7-EWR`]
  )
  if (status !== 200) h.splice(1, 0, ['x-error-status', String(status)])
  return h
}

const uuid = n => `${n.slice(0, 8)}-0139-423e-b440-f9e0d120c75b`

function requestBody({ prompt, quality, aspect, background, inputs }) {
  const body = { prompt, model: 'gpt-image-2', n: 1, quality, size: SIZES[aspect], background }
  if (inputs.length) body.images = inputs.map(i => ({ image_url: `<${i.bytes} bytes, ${i.mime}>` }))
  return body
}

// ---------------------------------------------------------------------------------------------
// canned history: one of each kind, every record field used

export function cannedState(now = new Date()) {
  const nowSec = Math.floor(now.getTime() / 1000)
  const resetAt = nowSec + 12 * 3600 + 9 * 60 + 30 // "resets in 12 h 9 min"
  const files = new Map() // `${id}/${name}` -> { data_url, bytes }
  const at = minsAgo => new Date(now.getTime() - minsAgo * 60_000)

  const apple = pngDataUrl(320, 320, paints.apple(320))
  const appleThumb = pngDataUrl(96, 96, paints.apple(96))
  const fig = pngDataUrl(240, 360, paints.figure(240, 360))
  const figThumb = pngDataUrl(64, 96, paints.figure(64, 96))
  const in1 = pngDataUrl(160, 120, paints.tile(160, 120, 200))
  const in2 = pngDataUrl(120, 160, paints.tile(120, 160, 30))

  // 1. failed with no reply at all (timeout)
  const d0 = at(185)
  const r0 = {
    id: runId(d0),
    created_at: isoWithOffset(d0),
    prompt: 'A lighthouse on a cliff at dusk, painterly.',
    aspect: 'landscape',
    quality: 'medium',
    background: 'opaque',
    requested_size: SIZES.landscape,
    endpoint: 'images/generations',
    inputs: [],
    request_body: null,
    state: 'failed',
    http_status: null,
    duration_s: 120.0,
    reply_headers: [],
    reply_json: null,
    error: 'ReadTimeout: no reply from images/generations after 120 s',
    request_id: null,
    output: null,
    reported: { size: null, quality: null, background: null, model: null },
    quota: null
  }
  r0.request_body = requestBody(r0)

  // 2. done edit with two inputs, portrait, transparent
  const d1 = at(95)
  const id1 = runId(d1)
  // `name`: the original file name the tab sent, kept by the backend (Shared contract, Record, inputs).
  const inputs1 = [
    { file: 'input-1.png', bytes: in1.bytes, mime: 'image/png', name: 'character sheet.png' },
    { file: 'input-2.png', bytes: in2.bytes, mime: 'image/png', name: 'pose reference.png' }
  ]
  files.set(`${id1}/input-1.png`, { data_url: in1.dataUrl, bytes: in1.bytes })
  files.set(`${id1}/input-2.png`, { data_url: in2.dataUrl, bytes: in2.bytes })
  files.set(`${id1}/output.png`, { data_url: fig.dataUrl, bytes: fig.bytes })
  files.set(`${id1}/thumb.png`, { data_url: figThumb.dataUrl, bytes: figThumb.bytes })
  const req1 = uuid('5f0e2a91')
  const r1 = {
    id: id1,
    created_at: isoWithOffset(d1),
    prompt: 'The character from the first image in the pose of the second, full body. Aspect ratio: 2:3, tall portrait (vertical) canvas.',
    aspect: 'portrait',
    quality: 'medium',
    background: 'transparent',
    requested_size: SIZES.portrait,
    endpoint: 'images/edits',
    inputs: inputs1,
    request_body: null,
    state: 'done',
    http_status: 200,
    duration_s: 24.5,
    reply_headers: replyHeaders({ requestId: req1, usedPercent: 9, resetAt, nowSec }),
    reply_json: {
      created: nowSec - 95 * 60,
      background: 'transparent',
      data: [{ b64_json: `<base64 PNG, ${Math.round((fig.bytes * 4) / 3)} chars>`, generation_id: uuid('a1b2c3d4') }],
      model: 'gpt-image-2-codex',
      output_format: 'png',
      quality: 'medium',
      safety_identifier: null,
      size: '1024x1536',
      usage: { input_tokens: 812, input_tokens_details: { image_tokens: 776, text_tokens: 36 }, output_tokens: 1372, output_tokens_details: { image_tokens: 1372, text_tokens: 0 }, total_tokens: 2184 }
    },
    error: null,
    request_id: req1,
    output: { file: 'output.png', thumbnail: 'thumb.png', pixel_size: '1024x1536', bytes: fig.bytes },
    reported: { size: '1024x1536', quality: 'medium', background: 'transparent', model: 'gpt-image-2-codex' },
    quota: { limit: 'imagegen_premium', used_percent: 9, window_minutes: 1440, reset_at: resetAt }
  }
  r1.request_body = requestBody(r1)

  // 3. done generation, square: the newest record with a quota
  const d2 = at(40)
  const id2 = runId(d2)
  files.set(`${id2}/output.png`, { data_url: apple.dataUrl, bytes: apple.bytes })
  files.set(`${id2}/thumb.png`, { data_url: appleThumb.dataUrl, bytes: appleThumb.bytes })
  const req2 = 'ce503af1-3cd2-481f-824c-238c364312a9'
  const r2 = {
    id: id2,
    created_at: isoWithOffset(d2),
    prompt: 'A red apple on a plain white table, simple flat illustration. Aspect ratio: 1:1, square canvas.',
    aspect: 'square',
    quality: 'high',
    background: 'opaque',
    requested_size: SIZES.square,
    endpoint: 'images/generations',
    inputs: [],
    request_body: null,
    state: 'done',
    http_status: 200,
    duration_s: 11.9,
    reply_headers: replyHeaders({ requestId: req2, usedPercent: 11, resetAt, nowSec }),
    reply_json: {
      created: nowSec - 40 * 60,
      background: 'opaque',
      data: [{ b64_json: `<base64 PNG, ${Math.round((apple.bytes * 4) / 3)} chars>`, generation_id: uuid('51b1c769') }],
      model: 'gpt-image-2-codex',
      output_format: 'png',
      quality: 'low',
      safety_identifier: null,
      size: '1254x1254',
      usage: { input_tokens: 31, input_tokens_details: { image_tokens: 0, text_tokens: 31 }, output_tokens: 343, output_tokens_details: { image_tokens: 343, text_tokens: 0 }, total_tokens: 374 }
    },
    error: null,
    request_id: req2,
    output: { file: 'output.png', thumbnail: 'thumb.png', pixel_size: '1254x1254', bytes: apple.bytes },
    reported: { size: '1254x1254', quality: 'low', background: 'opaque', model: 'gpt-image-2-codex' },
    quota: { limit: 'imagegen_premium', used_percent: 11, window_minutes: 1440, reset_at: resetAt }
  }
  r2.request_body = requestBody(r2)

  // 4. failed with a reply (HTTP 400): newest record, no quota headers
  const d3 = at(12)
  const req3 = uuid('9d41c7e0')
  const r3 = {
    id: runId(d3),
    created_at: isoWithOffset(d3),
    prompt: 'A wide desert road at noon with a red car. Aspect ratio: 3:2, wide landscape (horizontal) canvas.',
    aspect: 'landscape',
    quality: 'high',
    background: 'opaque',
    requested_size: SIZES.landscape,
    endpoint: 'images/generations',
    inputs: [],
    request_body: null,
    state: 'failed',
    http_status: 400,
    duration_s: 3.2,
    reply_headers: replyHeaders({ requestId: req3, nowSec, withQuota: false, status: 400 }).filter(([k]) => k !== 'x-error-status'),
    reply_json: { error: { message: 'Your request was rejected by the safety system.', type: 'invalid_request_error', param: null, code: 'moderation_blocked' } },
    error: 'HTTP 400: Your request was rejected by the safety system.',
    request_id: req3,
    output: null,
    reported: { size: null, quality: null, background: null, model: null },
    quota: null
  }
  r3.request_body = requestBody(r3)

  // 5. older done runs, one an hour before the lighthouse, so the history has more than one page
  //    of GET /history (20 items) and a Show more button.
  const older = []
  for (let i = 0; i < OLDER_RUNS; i++) {
    const d = at(185 + 60 * (i + 1))
    const id = runId(d)
    const hue = (i * 37) % 360
    const out = pngDataUrl(96, 96, paints.tile(96, 96, hue))
    const thumb = pngDataUrl(48, 48, paints.tile(48, 48, hue))
    files.set(`${id}/output.png`, { data_url: out.dataUrl, bytes: out.bytes })
    files.set(`${id}/thumb.png`, { data_url: thumb.dataUrl, bytes: thumb.bytes })
    const requestId = uuid(id.slice(-8))
    const r = {
      id,
      created_at: isoWithOffset(d),
      prompt: `Pattern study ${OLDER_RUNS - i}: diagonal stripes, flat colours.`,
      aspect: 'square',
      quality: 'low',
      background: 'opaque',
      requested_size: SIZES.square,
      endpoint: 'images/generations',
      inputs: [],
      request_body: null,
      state: 'done',
      http_status: 200,
      duration_s: 9.4,
      reply_headers: replyHeaders({ requestId, usedPercent: 5, resetAt, nowSec }),
      reply_json: { created: Math.floor(d.getTime() / 1000), background: 'opaque', data: [{ b64_json: `<base64 PNG, ${Math.round((out.bytes * 4) / 3)} chars>` }], model: 'gpt-image-2-codex', output_format: 'png', quality: 'low', size: '1024x1024' },
      error: null,
      request_id: requestId,
      output: { file: 'output.png', thumbnail: 'thumb.png', pixel_size: '1024x1024', bytes: out.bytes },
      reported: { size: '1024x1024', quality: 'low', background: 'opaque', model: 'gpt-image-2-codex' },
      quota: { limit: 'imagegen_premium', used_percent: 5, window_minutes: 1440, reset_at: resetAt }
    }
    r.request_body = requestBody(r)
    older.push(r)
  }

  const records = [r3, r2, r1, r0, ...older] // newest first
  return { records, files, resetAt, nowSec, thumbs: { [id1]: figThumb.dataUrl, [id2]: appleThumb.dataUrl } }
}

// The number of older canned runs: with the four above the history holds 24 runs, a first page of
// 20 and a second of 4.
export const OLDER_RUNS = 20

// The saved record of a run that was going when the dashboard restarted: GET /runs/{id} answers it
// as failed with no reply, and the history lists it.
export function interruptedRecord(d) {
  const r = {
    id: runId(d),
    created_at: isoWithOffset(d),
    prompt: 'A paper boat on a puddle after rain.',
    aspect: 'square',
    quality: 'high',
    background: 'opaque',
    requested_size: SIZES.square,
    endpoint: 'images/generations',
    inputs: [],
    request_body: null,
    state: 'failed',
    http_status: null,
    duration_s: null,
    reply_headers: [],
    reply_json: null,
    error: STOPPED_ERROR,
    request_id: null,
    output: null,
    reported: { size: null, quality: null, background: null, model: null },
    quota: null
  }
  r.request_body = requestBody(r)
  return r
}

export function historyItem(record, files) {
  const thumb = record.output ? files.get(`${record.id}/${record.output.thumbnail}`) : null
  return {
    id: record.id,
    created_at: record.created_at,
    prompt: record.prompt,
    aspect: record.aspect,
    quality: record.quality,
    background: record.background,
    input_count: record.inputs.length,
    state: record.state,
    http_status: record.http_status,
    pixel_size: record.output?.pixel_size ?? null,
    reported_size: record.reported.size,
    reported_quality: record.reported.quality,
    thumbnail_data_url: thumb ? thumb.data_url : null
  }
}

// ---------------------------------------------------------------------------------------------
// the fake backend

const ASPECTS = [...RATIO_IDS, 'square', 'portrait', 'landscape']
const QUALITIES = ['low', 'medium', 'high']
const BACKGROUNDS = ['opaque', 'transparent']

// The real backend's error texts (dashboard/plugin_api.py), word for word.
const ASPECT_ERROR = `aspect must be one of the ratios ${RATIO_IDS.join(', ')} (square, portrait and landscape are still accepted)`
const BUSY_ERROR = 'Another run is still going; wait for it to end'
export const STOPPED_ERROR = 'The dashboard stopped before this run ended, so its reply was not saved.'
const MAX_IMAGES = 16
const MAX_IMAGE_BYTES = 25 * 1024 * 1024
const HISTORY_MAX_LIMIT = 100
const ID_RE = /^\d{8}-\d{6}-[0-9a-f]{8}$/
const LIMIT_RE = /^[0-9]{1,3}$/
const FILE_RE = /^(output\.png|thumb\.png|input-[1-9]\d?\.(png|jpg|gif|webp))$/
const SAVE_ID_RE = /^[0-9a-f]{32}$/
const EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)

// base64.b64decode(data.strip(), validate=True): the alphabet with at most two '=' at the end, and
// a length that is a multiple of 4. The decoded length, or null when Python would refuse it.
function b64Length(data) {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4) return null
  return (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
}

// The type the first bytes of a base64 payload say: PNG, JPEG, GIF or WebP, else null.
function sniffBase64(b64) {
  const head = atob(b64.slice(0, 16))
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (head.slice(0, 6) === 'GIF87a' || head.slice(0, 6) === 'GIF89a') return 'image/gif'
  if (head.length >= 12 && head.slice(0, 4) === 'RIFF' && head.slice(8, 12) === 'WEBP') return 'image/webp'
  return null
}

// One { name, data_url } entry of POST /runs, checked as _decode_input checks it: { name, b64,
// bytes, mime }, or a 400 through `bad` with the real text.
function decodeInput(index, item, bad) {
  let label = `Image ${index}`
  if (!isObject(item)) bad(`${label} must be an object with name and data_url`)
  const name = typeof item.name === 'string' ? item.name : ''
  if (name) label = `Image ${index} (${name})`
  const value = item.data_url
  if (typeof value !== 'string' || !value.includes(',')) bad(`${label} has no data URL`)
  const comma = value.indexOf(',')
  const header = value.slice(0, comma).trim().toLowerCase()
  const data = value.slice(comma + 1)
  if (!header.startsWith('data:image/') || !header.includes(';base64')) bad(`${label} must be a base64 data:image URL`)
  if (data.length > (Math.floor(MAX_IMAGE_BYTES / 3) + 2) * 4 + 64) bad(`${label} is larger than 25 MB`)
  const b64 = data.trim()
  const bytes = b64Length(b64)
  if (bytes === null) bad(`${label} is not valid base64`)
  if (!bytes) bad(`${label} is empty`)
  if (bytes > MAX_IMAGE_BYTES) bad(`${label} is larger than 25 MB`)
  const mime = sniffBase64(b64)
  if (!mime) bad(`${label} is not a PNG, JPEG, GIF or WebP image`)
  return { name, b64, bytes, mime }
}

export const CONTRACT_ROUTES = [
  ['POST', /^\/runs$/],
  ['GET', /^\/runs\/[^/]+$/],
  ['GET', /^\/history$/],
  ['GET', /^\/runs\/[^/]+\/files\/[^/]+$/],
  ['GET', /^\/quota$/],
  ['POST', /^\/saves$/],
  ['DELETE', /^\/saves\/[^/]+$/]
]

// POST /saves, as the real backend checks it: a name with no path parts and a known extension, a
// PNG, JPEG or WebP data URL at most 25 MB whose bytes match the extension. The reply's path is
// where the real backend would write the file, under its own data folder and never under runs/.
const SAVE_MAX_BYTES = 25 * 1024 * 1024
const SAVE_EXT_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }
const SAVE_KIND = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WebP' }

class HttpError extends Error {
  constructor(status, body) {
    super(`${status}: ${JSON.stringify(body)}`)
    this.statusCode = status
    this.body = body
  }
}

// The record keeps each input's name as sent, with control characters removed and cut at 255
// characters; an empty name is left out of the entry.
const cleanInputName = name => (typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 255) : '')

// mode 'manual': a run stays `running` until release(id, 'done' | 'failed').
// mode 'auto':   a run ends by itself after `autoMs` (done, or failed for a prompt containing "fail").
// newestDone: leave out the newest canned run (a failed one), so the newest saved run is done.
// interrupted: add the saved failed record of a run the dashboard lost to a restart, as the newest
//   run; its id is `state.interruptedId`.
export function createFakeBackend({ now = () => new Date(), mode = 'manual', autoMs = 2500, latencyMs = 0, startRunning = false, newestDone = false, interrupted = false } = {}) {
  const state = cannedState(now())
  if (newestDone) state.records.splice(state.records.findIndex(r => r.state === 'failed'), 1)
  if (interrupted) {
    const r = interruptedRecord(new Date(now().getTime() - 2 * 60_000))
    state.records.unshift(r)
    state.interruptedId = r.id
  }
  const log = []
  const offContract = []
  let current = null // { id, started, body, endpoint, request_body }
  const finished = new Map() // id -> record (for runs started here)
  // The temporary files of POST /saves, by id, until DELETE /saves/{id}. saveLog keeps every one
  // with its bytes as a data URL and whether it was deleted; failSaves makes POST /saves fail.
  state.saves = new Map()
  state.saveLog = []
  let failSaves = false
  let saveCount = 0
  const listeners = new Set()
  const emit = () => listeners.forEach(fn => fn())

  if (startRunning) {
    const d = now()
    current = { id: runId(d), started: d, body: { prompt: 'A canned run in flight', aspect: 'square', quality: 'high', background: 'opaque', images: [] }, endpoint: 'images/generations' }
  }

  function finish(id, outcome = 'done') {
    if (!current || current.id !== id) throw new Error(`fake backend: no running run ${id}`)
    const { body, started, endpoint, decoded = [] } = current
    const end = now()
    const nowSec = Math.floor(end.getTime() / 1000)
    const inputs = decoded.map((img, i) => {
      const ext = EXTENSIONS[img.mime]
      state.files.set(`${id}/input-${i + 1}.${ext}`, { data_url: `data:${img.mime};base64,${img.b64}`, bytes: img.bytes })
      const entry = { file: `input-${i + 1}.${ext}`, bytes: img.bytes, mime: img.mime }
      const name = cleanInputName(img.name)
      if (name) entry.name = name
      return entry
    })
    const base = {
      id,
      created_at: isoWithOffset(started),
      prompt: body.prompt,
      aspect: body.aspect,
      quality: body.quality,
      background: body.background,
      requested_size: SIZES[body.aspect],
      endpoint,
      inputs,
      request_body: requestBody({ ...body, inputs }),
      duration_s: Math.round(((end - started) / 1000) * 10) / 10
    }
    const requestId = uuid(id.slice(-8))
    let record
    if (outcome === 'done') {
      const prev = state.records.find(r => r.quota)?.quota
      const used = Math.min(100, (prev?.used_percent ?? 10) + 1)
      const out = pngDataUrl(320, 320, paints.apple(320, true))
      const thumb = pngDataUrl(96, 96, paints.apple(96, true))
      state.files.set(`${id}/output.png`, { data_url: out.dataUrl, bytes: out.bytes })
      state.files.set(`${id}/thumb.png`, { data_url: thumb.dataUrl, bytes: thumb.bytes })
      record = {
        ...base,
        state: 'done',
        http_status: 200,
        reply_headers: replyHeaders({ requestId, usedPercent: used, resetAt: state.resetAt, nowSec }),
        reply_json: {
          created: nowSec,
          background: body.background,
          data: [{ b64_json: `<base64 PNG, ${Math.round((out.bytes * 4) / 3)} chars>`, generation_id: uuid('77aa88bb') }],
          model: 'gpt-image-2-codex',
          output_format: 'png',
          quality: 'low',
          safety_identifier: null,
          size: '1254x1254',
          usage: { input_tokens: 31, input_tokens_details: { image_tokens: 0, text_tokens: 31 }, output_tokens: 343, output_tokens_details: { image_tokens: 343, text_tokens: 0 }, total_tokens: 374 }
        },
        error: null,
        request_id: requestId,
        output: { file: 'output.png', thumbnail: 'thumb.png', pixel_size: '1254x1254', bytes: out.bytes },
        reported: { size: '1254x1254', quality: 'low', background: body.background, model: 'gpt-image-2-codex' },
        quota: { limit: 'imagegen_premium', used_percent: used, window_minutes: 1440, reset_at: state.resetAt }
      }
    } else {
      record = {
        ...base,
        state: 'failed',
        http_status: 400,
        reply_headers: replyHeaders({ requestId, nowSec, withQuota: false }),
        reply_json: { error: { message: 'Your request was rejected by the safety system.', type: 'invalid_request_error', param: null, code: 'moderation_blocked' } },
        error: 'HTTP 400: Your request was rejected by the safety system.',
        request_id: requestId,
        output: null,
        reported: { size: null, quality: null, background: null, model: null },
        quota: null
      }
    }
    state.records.unshift(record)
    finished.set(id, record)
    current = null
    emit()
    return record
  }

  function handle(method, path, body, query = new URLSearchParams()) {
    // Only GET /history takes query parameters, and only limit and before.
    const extra = [...query.keys()].filter(k => !(method === 'GET' && path === '/history' && (k === 'limit' || k === 'before')))
    if (extra.length) offContract.push(`${method} ${path}?${extra.join('&')}`)
    if (method === 'POST' && path === '/runs') {
      // The checks of _parse_run_body and _decode_input, in their order and with their texts.
      const bad = msg => {
        throw new HttpError(400, { error: msg })
      }
      if (!isObject(body)) bad('The body must be a JSON object')
      const b = body
      if (typeof b.prompt !== 'string' || !b.prompt.trim()) bad('prompt must be non-empty text')
      if (typeof b.aspect !== 'string' || !ASPECTS.includes(b.aspect)) bad(ASPECT_ERROR)
      if (!QUALITIES.includes(b.quality)) bad('quality must be low, medium or high')
      if (!BACKGROUNDS.includes(b.background)) bad('background must be opaque or transparent')
      const images = b.images ?? []
      if (!Array.isArray(images)) bad('images must be a list of {name, data_url}')
      if (images.length > MAX_IMAGES) bad(`At most ${MAX_IMAGES} input images are allowed, got ${images.length}`)
      const decoded = images.map((img, i) => decodeInput(i + 1, img, bad))
      if (current) throw new HttpError(409, { error: BUSY_ERROR })
      const started = now()
      const id = runId(started)
      const endpoint = images.length ? 'images/edits' : 'images/generations'
      const inputs = decoded.map(d => ({ bytes: d.bytes, mime: d.mime }))
      current = { id, started, body: { ...b, images }, decoded, endpoint }
      if (mode === 'auto') {
        const outcome = /fail/i.test(b.prompt) ? 'failed' : 'done'
        setTimeout(() => current?.id === id && finish(id, outcome), autoMs)
      }
      emit()
      return { id, started_at: isoWithOffset(started), endpoint, request_body: requestBody({ ...b, inputs }) }
    }
    let m
    if (method === 'GET' && (m = /^\/runs\/([^/]+)$/.exec(path))) {
      const id = decodeURIComponent(m[1])
      if (!ID_RE.test(id)) throw new HttpError(404, { error: 'Unknown run' })
      if (current?.id === id) {
        current.polls = (current.polls || 0) + 1
        emit()
        return { state: 'running' }
      }
      const record = finished.get(id) || state.records.find(r => r.id === id)
      if (!record) throw new HttpError(404, { error: 'Unknown run' })
      return { state: record.state, record }
    }
    if (method === 'GET' && path === '/history') {
      // limit 1..100 (default 20), before: the id of a saved run, only older runs. Reply { items, next_before }.
      const limitText = query.get('limit')
      if (limitText !== null && !(LIMIT_RE.test(limitText) && Number(limitText) >= 1 && Number(limitText) <= HISTORY_MAX_LIMIT)) {
        throw new HttpError(400, { error: `limit must be an integer from 1 to ${HISTORY_MAX_LIMIT}` })
      }
      const limit = limitText === null ? 20 : Number(limitText)
      const before = query.get('before')
      // The real backend asks whether the run's folder exists, which a running run has too.
      if (before !== null && !(ID_RE.test(before) && (current?.id === before || finished.has(before) || state.records.some(r => r.id === before)))) {
        throw new HttpError(400, { error: 'before must be the id of a saved run' })
      }
      const older = before === null ? state.records : state.records.filter(r => r.id < before)
      const page = older.slice(0, limit)
      return { items: page.map(r => historyItem(r, state.files)), next_before: older.length > page.length && page.length ? page[page.length - 1].id : null }
    }
    if (method === 'GET' && (m = /^\/runs\/([^/]+)\/files\/([^/]+)$/.exec(path))) {
      const id = decodeURIComponent(m[1])
      const name = decodeURIComponent(m[2])
      const file = ID_RE.test(id) && FILE_RE.test(name) ? state.files.get(`${id}/${name}`) : null
      if (!file) throw new HttpError(404, { error: 'Unknown file' })
      return { data_url: file.data_url, path: `/root/.hermes/plugin-data/image-gen/runs/${id}/${name}`, name, bytes: file.bytes }
    }
    if (method === 'GET' && path === '/quota') {
      const r = state.records.find(rec => rec.quota)
      return r ? { ...r.quota, observed_at: r.created_at } : {}
    }
    if (method === 'POST' && path === '/saves') {
      // The checks of save_file, _clean_save_name and _decode_save, in their order and with their
      // texts. The name is kept as sent: the tab sends a name it has cleaned the same way.
      const bad = (msg, status = 400) => {
        throw new HttpError(status, { error: msg })
      }
      if (!isObject(body)) bad('The body must be a JSON object with name and data_url')
      const b = body
      if (typeof b.name !== 'string') bad('name must be text')
      if (/[/\\]/.test(b.name) || ['', '.', '..'].includes(b.name.trim())) bad('name must be a file name, without folders')
      const dot = b.name.lastIndexOf('.')
      const extMime = dot >= 0 ? SAVE_EXT_MIME[b.name.slice(dot + 1).toLowerCase()] : undefined
      if (!extMime) bad('name must end in .png, .jpg, .jpeg or .webp')
      const stem = b.name.slice(0, dot).replace(/^\.+/, '').replace(/[ .]+$/, '')
      if (!stem.slice(0, 180).replace(/[ .]+$/, '')) bad('name is empty once cleaned')
      const value = b.data_url
      if (typeof value !== 'string' || !value.includes(',')) bad('data_url must be a base64 data URL')
      const comma = value.indexOf(',')
      const header = value.slice(0, comma).trim().toLowerCase()
      const data = value.slice(comma + 1)
      if (!header.startsWith('data:image/') || !header.includes(';base64')) bad('data_url must be a base64 PNG, JPEG or WebP data URL')
      const tooLarge = `The image is larger than ${SAVE_MAX_BYTES / (1024 * 1024)} MB`
      if (data.length > (Math.floor(SAVE_MAX_BYTES / 3) + 2) * 4 + 64) bad(tooLarge, 413)
      const b64 = data.trim()
      const bytes = b64Length(b64)
      if (bytes === null) bad('data_url is not valid base64')
      if (bytes > SAVE_MAX_BYTES) bad(tooLarge, 413)
      const sniffed = sniffBase64(b64)
      if (!SAVE_KIND[sniffed]) bad('The image is not a PNG, JPEG or WebP')
      if (sniffed !== extMime) bad(`The name's extension does not match the image, which is a ${SAVE_KIND[sniffed]}`)
      if (failSaves) bad('Could not write the file: OSError: [Errno 28] No space left on device', 500)
      const id = (++saveCount).toString(16).padStart(32, '0')
      const entry = { id, name: b.name, path: `/root/.hermes/plugin-data/image-gen/saves/${id}/${b.name}`, data_url: `data:${sniffed};base64,${b64}`, mime: sniffed, bytes, deleted: false }
      state.saves.set(id, entry)
      state.saveLog.push(entry)
      emit()
      return { id, path: entry.path, name: entry.name, bytes }
    }
    if (method === 'DELETE' && (m = /^\/saves\/([^/]+)$/.exec(path))) {
      const id = decodeURIComponent(m[1])
      const entry = SAVE_ID_RE.test(id) ? state.saves.get(id) : null
      if (!entry) throw new HttpError(404, { error: 'Unknown save' })
      state.saves.delete(entry.id)
      entry.deleted = true
      emit()
      return { deleted: true }
    }
    offContract.push(`${method} ${path}`)
    throw new HttpError(404, { detail: 'Not Found' })
  }

  // ctx.rest(path, { method, body })
  async function rest(path, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase()
    const [clean, search = ''] = String(path).split('#')[0].split('?')
    const entry = { t: Date.now(), method, path: String(path), ok: true }
    log.push(entry)
    if (latencyMs) await new Promise(r => setTimeout(r, latencyMs))
    try {
      const reply = handle(method, clean, typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body, new URLSearchParams(search))
      return JSON.parse(JSON.stringify(reply))
    } catch (error) {
      entry.ok = false
      entry.status = error.statusCode
      throw error
    }
  }

  return {
    rest,
    log,
    offContract,
    state,
    current: () => current && { id: current.id, polls: current.polls || 0, endpoint: current.endpoint },
    release: (id, outcome) => finish(id ?? current?.id, outcome),
    // The saved file a gateway download of `path` would fetch, or null.
    savedAt: p => [...state.saves.values()].find(s => s.path === p) ?? null,
    setFailSaves: on => {
      failSaves = Boolean(on)
    },
    subscribe: fn => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }
  }
}
