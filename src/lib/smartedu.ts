// 国家中小学智慧教育平台电子教材上游访问工具
// API 链路参考并同步自开源项目 tchMaterial-parser (MIT): https://github.com/happycola233/tchMaterial-parser
//
// 已吸收原仓库 v4.2–v4.4（含 2026-09-27 最新修复）的关键优化：
// 1. 音频播放器优先级选择（href → href-clip → href-ogg → source），优先转码 MP3，杜绝含逗号源文件名触发 CDN 400 与重复曲目；
// 2. ebook_mapping + national_lesson/trees 电子教材官方章节目录解析，让无内置 PDF 书签的教材也有完整章节目录；
// 3. 可选真实 HMAC-SHA256 X-ND-AUTH 签名（纯 Web Crypto 实现，配置 SMARTEDU_AUTH_JSON 后对私有 CDN 自动生效）；
// 4. special_edu 详情回退接口 + r1/r2/r3 镜像健康度自适应排序 + Cloudflare 边缘上游缓存提示。

export const UPSTREAM_HEADERS: Record<string, string> = {
  Authorization: "Bearer 0",
  Origin: "https://basic.smartedu.cn",
  Referer: "https://basic.smartedu.cn/",
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
  "X-ND-AUTH": 'MAC id="0",nonce="0",mac="0"',
}

export const PRIVATE_CDN = "https://r1-ndr-private.ykt.cbern.com.cn"
// 公共镜像域：封面图与公开 PDF/音频均可匿名访问，且无需鉴权头
export const PUBLIC_CDN = "https://r1-ndr.ykt.cbern.com.cn"
const STORAGE_PREFIX = "cs_path:${ref-path}"

function expandStorage(u: string): string {
  return u.replace(STORAGE_PREFIX, PRIVATE_CDN)
}

/** 把 private 域 / cs_path 形式的资源地址改写到公共镜像域。 */
export function toPublicUrl(u: string): string {
  return u
    .replace(STORAGE_PREFIX, PUBLIC_CDN)
    .replace("-private.ykt.cbern.com.cn", ".ykt.cbern.com.cn")
}

export interface TiItem {
  ti_file_flag?: string
  ti_format?: string
  ti_size?: number
  ti_is_source_file?: boolean
  ti_storage?: string
  ti_storages?: string[]
}

export interface SeduDetails {
  id: string
  title?: string
  global_title?: Record<string, string>
  container?: string | null
  ti_items?: TiItem[]
  relations?: Record<string, unknown[]>
  tag_list?: { tag_dimension_id?: string; tag_name?: string }[]
}

export interface SeduAudio {
  id?: string
  global_title?: Record<string, string>
  title?: string
  ti_items?: TiItem[]
}

export interface BookChapter {
  title: string
  depth: number
  page: number | null
}

export interface SmarteduAuthCreds {
  access_token: string
  mac_key?: string
  diff?: number
}

function urlOf(item: TiItem): string | null {
  if (item.ti_storage) return expandStorage(item.ti_storage)
  const first = (item.ti_storages ?? []).find(Boolean)
  return first ?? null
}

function displayName(data: SeduDetails): string {
  const gt = data.global_title
  if (gt && typeof gt === "object") return gt["zh-CN"] || gt.en || data.title || data.id
  return data.title || data.id
}

// ---- 可选官网 UC SDK HMAC-SHA256 X-ND-AUTH 实时签名（同步自 tchMaterial-parser/auth.py） ----

const NONCE_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"

export function parseSmarteduAuthJson(raw?: string): SmarteduAuthCreds | null {
  if (!raw?.trim()) return null
  try {
    let parsed: unknown = JSON.parse(raw.trim())
    if (typeof parsed === "string") parsed = JSON.parse(parsed)
    if (!parsed || typeof parsed !== "object") return null
    const obj = parsed as Record<string, unknown>
    const accessToken = typeof obj.access_token === "string" ? obj.access_token.trim() : ""
    if (!accessToken) return null
    const macKey = typeof obj.mac_key === "string" && obj.mac_key.trim() ? obj.mac_key.trim() : undefined
    const diff = typeof obj.diff === "number" && Number.isFinite(obj.diff) ? Math.trunc(obj.diff) : 0
    return { access_token: accessToken, mac_key: macKey, diff }
  } catch {
    return null
  }
}

function generateNonce(diff = 0): string {
  let suffix = ""
  for (let i = 0; i < 8; i++) {
    suffix += NONCE_ALPHABET[Math.ceil(35 * Math.random())] ?? "A"
  }
  return `${Date.now() + diff}:${suffix}`
}

/** 按官网 ze() 构造 HMAC 原文（中文路径先 decodeURIComponent，保留 query，不含端口与 fragment） */
export function buildNdSignatureString(url: string, method: string, nonce: string): string {
  const u = new URL(url)
  let decodedPath = u.pathname
  try {
    decodedPath = decodeURIComponent(u.pathname)
  } catch {
    // 非法百分号编码时保留原路径
  }
  const relative = `${decodedPath}${u.search}`
  return `${nonce}\n${method.toUpperCase()}\n${relative}\n${u.hostname}\n`
}

/** 生成当前 URL 的 X-ND-AUTH（纯 Web Crypto HMAC-SHA256，支持 Workers 与 Node 22） */
export async function buildNdAuthHeader(
  url: string,
  method = "GET",
  creds?: SmarteduAuthCreds | null,
  fixedNonce?: string,
): Promise<string> {
  const tokenId = creds?.access_token || "0"
  if (!creds?.mac_key || !globalThis.crypto?.subtle) {
    return `MAC id="${tokenId}",nonce="0",mac="0"`
  }
  const nonce = fixedNonce ?? generateNonce(creds.diff ?? 0)
  const payload = buildNdSignatureString(url, method, nonce)
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(creds.mac_key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(payload))
  const bytes = new Uint8Array(sigBuf)
  let bin = ""
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  const mac = btoa(bin)
  return `MAC id="${tokenId}",nonce="${nonce}",mac="${mac}"`
}

export async function buildUpstreamHeaders(
  url: string,
  method = "GET",
  creds?: SmarteduAuthCreds | null,
  extra?: Record<string, string>,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...UPSTREAM_HEADERS, ...extra }
  if (creds && url.includes("-private.ykt.cbern.com.cn")) {
    headers["X-ND-AUTH"] = await buildNdAuthHeader(url, method, creds)
  }
  return headers
}

// ---- 资源解析（PDF / 封面 / 音频 / 官方章节目录） ----

/** 找源 PDF：公共镜像优先 + private 主链 + 其余镜像，供逐个重试。 */
export function pickPdfCandidates(data: SeduDetails): { urls: string[]; size: number; name: string } {
  const items = data.ti_items ?? []
  let chosen: TiItem | null = null
  for (const it of items) {
    if (it.ti_is_source_file && (it.ti_format ?? "pdf") !== "folder") {
      chosen = it
      break
    }
  }
  if (!chosen) {
    for (const it of items) {
      if (["source", "pdf"].includes(it.ti_file_flag ?? "") && (it.ti_format ?? "pdf") !== "folder") {
        chosen = it
        break
      }
    }
  }
  if (!chosen) return { urls: [], size: 0, name: displayName(data) }

  const urls: string[] = []
  const push = (u: string) => {
    if (u && !urls.includes(u)) urls.push(u)
  }
  if (chosen.ti_storage) {
    // 公共镜像域在前（免鉴权、命中率高），private 域兜底
    push(toPublicUrl(chosen.ti_storage))
    push(expandStorage(chosen.ti_storage))
  }
  for (const u of chosen.ti_storages ?? []) push(toPublicUrl(u))
  for (const u of chosen.ti_storages ?? []) push(u)
  return { urls, size: chosen.ti_size ?? 0, name: displayName(data) }
}

/** 封面缩略图地址（公共镜像域，可匿名访问）。 */
export function pickCover(data: SeduDetails): string | null {
  for (const it of data.ti_items ?? []) {
    if (it.ti_file_flag === "thumbnail_1" && (it.ti_format === "jpg" || it.ti_format === "png")) {
      const u = urlOf(it)
      if (u) return toPublicUrl(u)
    }
  }
  for (const it of data.ti_items ?? []) {
    if (it.ti_format === "jpg" || it.ti_format === "png") {
      const u = urlOf(it)
      if (u) return toPublicUrl(u)
    }
  }
  for (const it of data.ti_items ?? []) {
    if (it.ti_file_flag === "thumbnail" || it.ti_format === "folder") {
      const base = urlOf(it)
      if (base) return `${toPublicUrl(base.replace(/\/$/, ""))}/1.jpg`
    }
  }
  return null
}

const AUDIO_FORMATS = new Set(["mp3", "ogg", "m4a", "wav", "aac"])
const AUDIO_PLAYBACK_FLAGS = ["href", "href-clip", "href-ogg"] as const

/**
 * 按官网播放器优先级选择单条最佳音频地址（同步自 tchMaterial-parser 2026-09-27 commits 53337af9 + d09686df）：
 * 优先转码后的 href（对象键干净，彻底避免含逗号/空格的 source 文件名触发 CDN 400 InvalidArgument），
 * 其次 href-clip → href-ogg → 仅在无转码版本时回退 source；并过滤非音频格式（如 m3u8/pdf）。
 */
export function selectAudioPlayback(items: TiItem[]): { url: string; format: string } | null {
  const source = items.find((it) => it.ti_file_flag === "source" || it.ti_is_source_file)
  const sourceFormat = (source?.ti_format ?? "").toLowerCase()
  const playbackItems = items.filter((it) => {
    const flag = it.ti_file_flag ?? ""
    const fmt = (it.ti_format ?? "").toLowerCase()
    return (AUDIO_PLAYBACK_FLAGS as readonly string[]).includes(flag) && AUDIO_FORMATS.has(fmt)
  })

  if (!AUDIO_FORMATS.has(sourceFormat) && playbackItems.length === 0) {
    return null
  }

  for (const flag of AUDIO_PLAYBACK_FLAGS) {
    for (const item of playbackItems) {
      if (item.ti_file_flag !== flag) continue
      const u = urlOf(item)
      if (u) return { url: toPublicUrl(u), format: (item.ti_format ?? "mp3").toLowerCase() }
    }
  }

  if (source && AUDIO_FORMATS.has(sourceFormat)) {
    const u = urlOf(source)
    if (u) return { url: toPublicUrl(u), format: sourceFormat }
  }
  return null
}

/** 兼容导出：每条音频资源只返回最优单链接（不再重复返回 href + source） */
export function pickAudioUrls(audio: SeduAudio): string[] {
  const best = selectAudioPlayback(audio.ti_items ?? [])
  return best ? [best.url] : []
}

export function audioTitle(audio: SeduAudio, idx: number): string {
  const gt = audio.global_title
  const t = (gt && (gt["zh-CN"] || gt.en)) || audio.title
  return t?.trim() || `音频 ${idx + 1}`
}

// ---- 镜像健康度自适应排序（r1 / r2 / r3 动态降权故障镜像，降低长尾延迟） ----

const MIRROR_RE = /^(https:\/\/)(r\d)(-ndr(?:-private)?)\.ykt\.cbern\.com\.cn(\/.*)$/
const mirrorDegradedUntil = new Map<string, number>()
const MIRROR_COOLDOWN_MS = 2 * 60 * 1000

export function markMirrorFailure(url: string): void {
  const m = MIRROR_RE.exec(url)
  if (m) mirrorDegradedUntil.set(m[2], Date.now() + MIRROR_COOLDOWN_MS)
}

export function markMirrorSuccess(url: string): void {
  const m = MIRROR_RE.exec(url)
  if (m) mirrorDegradedUntil.delete(m[2])
}

/** 把 rN 镜像域名展开为 r1/r2/r3 三个变体，健康镜像排在前面，近期故障镜像自动降权。 */
export function mirrorVariants(url: string): string[] {
  const m = MIRROR_RE.exec(url)
  if (!m) return [url]
  const now = Date.now()
  const baseOrder = ["r1", "r2", "r3"]
  const healthy = baseOrder.filter((n) => (mirrorDegradedUntil.get(n) ?? 0) <= now)
  const degraded = baseOrder.filter((n) => (mirrorDegradedUntil.get(n) ?? 0) > now)
  return [...healthy, ...degraded].map((n) => `${m[1]}${n}${m[3]}.ykt.cbern.com.cn${m[4]}`)
}

// ---- 上游请求健壮性工具（支持 Cloudflare 边缘缓存与头超时） ----

export function withCfCacheInit(init: RequestInit, cacheTtlSeconds?: number): RequestInit {
  if (!cacheTtlSeconds || cacheTtlSeconds <= 0) return init
  const cfInit = {
    ...init,
    cf: {
      cacheEverything: true,
      cacheTtlByStatus: {
        "200-299": cacheTtlSeconds,
        "404": 60,
        "500-599": 0,
      },
    },
  } as RequestInit
  return cfInit
}

/**
 * 带响应头超时的 fetch：定时器只作用于“等到响应头”阶段，
 * 收到响应头后立即清除定时器，正文流不再受该超时影响（大文件慢速传输不会被误杀）。
 */
export async function fetchWithHeaderTimeout(
  url: string,
  init: RequestInit,
  headerTimeoutMs: number,
  outer?: AbortSignal,
): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error("上游响应头超时")), headerTimeoutMs)
  const onAbort = () => ctrl.abort(outer?.reason)
  outer?.addEventListener("abort", onAbort, { once: true })
  try {
    return await fetch(url, { ...init, signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener("abort", onAbort)
  }
}

/** 带 8s 超时 + 退避重试的 JSON GET，支持可选 Cloudflare 边缘缓存 TTL。 */
export async function fetchJsonRetry(
  url: string,
  attempts = 3,
  timeoutMs = 8000,
  opts?: { cfCacheTtl?: number; noStore?: boolean; headers?: Record<string, string> },
): Promise<Response | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const baseInit: RequestInit = {
        headers: opts?.headers ?? UPSTREAM_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
        ...(opts?.noStore ? { cache: "no-store" as RequestCache } : {}),
      }
      const init = opts?.noStore ? baseInit : withCfCacheInit(baseInit, opts?.cfCacheTtl)
      const res = await fetch(url, init)
      if (res.ok) return res
    } catch {
      // 超时/网络错误：退避后重试
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 250 * (i + 1)))
  }
  return null
}

// ---- 详情缓存（30 分钟 Isolate 内存缓存 + Cloudflare 边缘缓存） ----

interface CacheEntry {
  data: SeduDetails
  ts: number
}
const detailsCache = new Map<string, CacheEntry>()
const DETAILS_TTL = 30 * 60 * 1000

export async function fetchDetails(id: string): Promise<SeduDetails | null> {
  const hit = detailsCache.get(id)
  if (hit && Date.now() - hit.ts < DETAILS_TTL) return hit.data

  // 先查普通电子教材详情，403/404 时回退 special_edu 专题/特教详情接口（与 tchMaterial-parser 对齐）
  let res = await fetchJsonRetry(
    `https://s-file-1.ykt.cbern.com.cn/zxx/ndrv2/resources/tch_material/details/${id}.json`,
    2,
    8000,
    { cfCacheTtl: 86400 },
  )
  if (!res) {
    res = await fetchJsonRetry(
      `https://s-file-1.ykt.cbern.com.cn/zxx/ndrs/special_edu/resources/details/${id}.json`,
      1,
      6000,
      { cfCacheTtl: 86400 },
    )
  }
  if (!res) return null
  try {
    const data = (await res.json()) as SeduDetails
    detailsCache.set(id, { data, ts: Date.now() })
    return data
  } catch {
    return null
  }
}

// ---- 官方章节目录解析（同步自 tchMaterial-parser/api.py ebook_mapping + tree 接口） ----

interface TreeNode {
  id?: string
  title?: string
  child_nodes?: TreeNode[]
}

interface EbookMappingData {
  ebook_id?: string
  mappings?: { node_id?: string; page_number?: number }[]
}

export async function fetchBookChapters(
  details: SeduDetails,
  creds?: SmarteduAuthCreds | null,
): Promise<BookChapter[]> {
  const mappingItem = (details.ti_items ?? []).find((it) => it.ti_file_flag === "ebook_mapping")
  const rawMappingUrl = mappingItem ? urlOf(mappingItem) : null
  if (!rawMappingUrl) return []

  const candidates = [toPublicUrl(rawMappingUrl), rawMappingUrl].filter((u, idx, a) => a.indexOf(u) === idx)
  let mapData: EbookMappingData | null = null

  for (const url of candidates) {
    try {
      const headers = await buildUpstreamHeaders(url, "GET", creds)
      const res = await fetchJsonRetry(url, 1, 6000, { cfCacheTtl: 604800, headers })
      if (res) {
        mapData = (await res.json()) as EbookMappingData
        if (mapData) break
      }
    } catch {
      // 换下一个候选地址
    }
  }
  if (!mapData) return []

  const pageByNode = new Map<string, number>()
  const mappings = Array.isArray(mapData.mappings) ? mapData.mappings : []
  for (const m of mappings) {
    if (m?.node_id && typeof m.page_number === "number" && Number.isFinite(m.page_number)) {
      pageByNode.set(m.node_id, Math.max(1, Math.trunc(m.page_number)))
    }
  }

  const out: BookChapter[] = []
  if (mapData.ebook_id) {
    const treeRes = await fetchJsonRetry(
      `https://s-file-1.ykt.cbern.com.cn/zxx/ndrv2/national_lesson/trees/${encodeURIComponent(mapData.ebook_id)}.json`,
      1,
      6000,
      { cfCacheTtl: 604800 },
    )
    if (treeRes) {
      try {
        const treeData = (await treeRes.json()) as TreeNode[] | TreeNode
        const roots = Array.isArray(treeData) ? treeData : treeData?.child_nodes ?? []
        const walk = (nodes: TreeNode[], depth: number) => {
          for (const node of nodes) {
            const title = (node.title ?? "").trim()
            if (title) {
              out.push({
                title,
                depth: Math.min(2, depth),
                page: node.id ? (pageByNode.get(node.id) ?? null) : null,
              })
            }
            if (Array.isArray(node.child_nodes) && node.child_nodes.length > 0 && depth < 2) {
              walk(node.child_nodes, depth + 1)
            }
          }
        }
        walk(roots, 0)
      } catch {
        // 解析树异常则走兜底
      }
    }
  }

  if (out.length === 0 && mappings.length > 0) {
    const sorted = mappings
      .filter((m) => typeof m.page_number === "number" && m.page_number > 0)
      .sort((a, b) => (a.page_number ?? 0) - (b.page_number ?? 0))
    sorted.forEach((m, idx) => {
      out.push({
        title: `第 ${idx + 1} 节 (P${m.page_number})`,
        depth: 0,
        page: m.page_number ?? 1,
      })
    })
  }

  return out
}

// ---- PDF 地址解析缓存（24h TTL） ----

export interface PdfResolve {
  urls: string[]
  size: number
  name: string
}

const pdfUrlCache = new Map<string, { r: PdfResolve; ts: number }>()
const PDF_URL_TTL = 24 * 60 * 60 * 1000

export async function resolvePdf(id: string): Promise<PdfResolve | null> {
  const hit = pdfUrlCache.get(id)
  if (hit && Date.now() - hit.ts < PDF_URL_TTL) return hit.r
  const details = await fetchDetails(id)
  if (!details) return hit?.r ?? null
  const pdf = pickPdfCandidates(details)
  if (pdf.urls.length === 0) return null
  const urls: string[] = []
  for (const u of pdf.urls) {
    for (const v of mirrorVariants(u)) {
      if (!urls.includes(v)) urls.push(v)
    }
  }
  const r: PdfResolve = { urls, size: pdf.size, name: pdf.name }
  pdfUrlCache.set(id, { r, ts: Date.now() })
  return r
}

export interface AudioEntry {
  title: string
  url: string
}

export async function fetchAudios(id: string): Promise<AudioEntry[]> {
  try {
    const res = await fetchJsonRetry(
      `https://s-file-1.ykt.cbern.com.cn/zxx/ndrs/resources/${id}/relation_audios.json`,
      2,
      8000,
      { cfCacheTtl: 86400 },
    )
    if (!res) return []
    const list = (await res.json()) as SeduAudio[]
    const out: AudioEntry[] = []
    list.forEach((a) => {
      const picked = selectAudioPlayback(a.ti_items ?? [])
      if (picked) {
        out.push({ title: audioTitle(a, out.length), url: picked.url })
      }
    })
    return out
  } catch {
    return []
  }
}

/** 仅允许平台 CDN 域名走代理。 */
export function isAllowedUpstream(url: string): boolean {
  try {
    const u = new URL(url)
    return (
      (u.protocol === "https:" || u.protocol === "http:") &&
      (u.hostname === "ykt.cbern.com.cn" || u.hostname.endsWith(".ykt.cbern.com.cn"))
    )
  } catch {
    return false
  }
}

/** 清理 Windows 文件名非法字符。 */
export function safeFilename(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\r\n]+/g, " ").replace(/\s+/g, " ").trim()
  return (cleaned || "教材").slice(0, 120)
}
