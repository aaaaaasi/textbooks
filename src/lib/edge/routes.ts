// Cloudflare Pages + Workers 与 Node.js 双栖核心 API 处理器（纯 Web Fetch 标准）

import { searchBooks } from "../search"
import {
  buildUpstreamHeaders,
  fetchAudios,
  fetchBookChapters,
  fetchDetails,
  fetchWithHeaderTimeout,
  isAllowedUpstream,
  markMirrorFailure,
  markMirrorSuccess,
  mirrorVariants,
  parseSmarteduAuthJson,
  pickCover,
  pickPdfCandidates,
  resolvePdf,
  safeFilename,
  withCfCacheInit,
  type PdfResolve,
  type SmarteduAuthCreds,
} from "../smartedu"
import { resTypeOf, type BookRecord } from "../catalog"
import {
  CORS_HEADERS,
  getEdgeCache,
  matchEdgeCache,
  matchesIfNoneMatch,
  parseByteRange,
  putEdgeCache,
  safeWaitUntil,
} from "./cache"
import { loadEdgeCatalog } from "./catalog-provider"
import { syncCatalogOnEdge } from "./catalog-sync"
import { buildCoverPlaceholderResponse } from "./cover-svg"
import { isWorkerdRuntime, type CloudflareEnv, type ExecutionContextLike } from "./types"

const VALID_ID_RE = /^[0-9a-f-]{16,64}$/i
const HEADER_TIMEOUT_MS = 12_000
const CHUNK_SIZE = 4 * 1024 * 1024
const NODE_PIPELINE_CONCURRENCY = 6
const CHUNK_TIMEOUT_MS = 25_000
const MAX_EDGE_CACHE_CHUNK_BYTES = 8 * 1024 * 1024 // <= 8MB 的分块写 Cloudflare Edge Cache

// 分层缓存策略：老版非 2022 修订版教材内容已冻结，采用超长不可变缓存；新版/修订版采用长效 SWR 缓存
const BOOK_CACHE_LEGACY = "public, max-age=604800, s-maxage=2592000, stale-while-revalidate=31536000"
const BOOK_CACHE_REVISED = "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800"
const PDF_CACHE_LEGACY = "public, max-age=2592000, s-maxage=31536000, immutable"
const PDF_CACHE_REVISED = "public, max-age=604800, s-maxage=2592000, stale-while-revalidate=31536000"
const PROXY_CACHE_IMMUTABLE = "public, max-age=2592000, s-maxage=31536000, immutable"

function getAuthCreds(env?: CloudflareEnv): SmarteduAuthCreds | null {
  const raw =
    env?.SMARTEDU_AUTH_JSON ??
    (typeof process !== "undefined" ? process.env?.SMARTEDU_AUTH_JSON : undefined)
  return parseSmarteduAuthJson(raw)
}

function isLegacyEdition(rec?: BookRecord): boolean {
  return rec !== undefined && !rec.revised
}

const noCoverIds = new Map<string, number>()
const NO_COVER_TTL_MS = 10 * 60 * 1000

function withCors(headersInit?: HeadersInit): Headers {
  const h = new Headers(CORS_HEADERS)
  if (headersInit) {
    const extra = new Headers(headersInit)
    extra.forEach((v, k) => h.set(k, v))
  }
  return h
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: withCors({
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    }),
  })
}

// ============================================================================
// 1. GET /api & GET /api/health
// ============================================================================

export async function handleHealth(req: Request, env?: CloudflareEnv): Promise<Response> {
  const loaded = await loadEdgeCatalog(env, req.url)
  return jsonResponse(
    {
      ok: true,
      service: "textbooks",
      runtime: isWorkerdRuntime() ? "cloudflare-workers" : "nodejs",
      catalog: {
        total: loaded.catalog.total,
        updated: loaded.catalog.updated,
        source: loaded.source,
      },
      bindings: {
        assets: !!env?.ASSETS,
        kv: !!env?.CATALOG_KV,
        r2: !!env?.CACHE_BUCKET,
      },
    },
    200,
    { "Cache-Control": "no-store" },
  )
}

// ============================================================================
// 2. GET /api/catalog
// ============================================================================

export async function handleCatalog(
  req: Request,
  env?: CloudflareEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  const loaded = await loadEdgeCatalog(env, req.url)
  if (matchesIfNoneMatch(req, loaded.etag)) {
    return new Response(null, {
      status: 304,
      headers: withCors({
        ETag: loaded.etag,
        "Cache-Control": "public, max-age=600, s-maxage=3600, stale-while-revalidate=86400",
      }),
    })
  }

  const cacheKey = `v1/${loaded.etag}`
  if (req.method === "GET") {
    const edgeHit = await matchEdgeCache("catalog", cacheKey)
    if (edgeHit) {
      const h = withCors(edgeHit.headers)
      h.set("X-Cache-Source", "edge-cache")
      return new Response(edgeHit.body, { status: 200, headers: h })
    }
  }

  if (req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: withCors({
        "Content-Type": "application/json; charset=utf-8",
        ETag: loaded.etag,
        "Cache-Control": "public, max-age=600, s-maxage=3600, stale-while-revalidate=86400",
        "X-Cache-Source": loaded.source,
      }),
    })
  }

  const res = jsonResponse(loaded.catalog, 200, {
    ETag: loaded.etag,
    "Cache-Control": "public, max-age=600, s-maxage=3600, stale-while-revalidate=86400",
    "X-Cache-Source": loaded.source,
  })
  putEdgeCache(ctx, "catalog", cacheKey, res)
  return res
}

// ============================================================================
// 3. GET /api/search — 开放边缘搜索 API
// ============================================================================

export async function handleSearch(
  req: Request,
  env?: CloudflareEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  const t0 = Date.now()
  const url = new URL(req.url)
  const q = url.searchParams.get("q") ?? ""
  const stage = url.searchParams.get("stage") ?? "全部"
  const type = url.searchParams.get("type") ?? "all"
  const subject = url.searchParams.get("subject") ?? "all"
  const grade = url.searchParams.get("grade") ?? "all"
  const volume = url.searchParams.get("volume") ?? "all"
  const version = url.searchParams.get("version") ?? "all"
  const revisedOnly =
    url.searchParams.get("revised") === "1" || url.searchParams.get("revised") === "true"

  const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "60", 10)
  const rawOffset = Number.parseInt(url.searchParams.get("offset") ?? "0", 10)
  const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 60
  const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0

  const loaded = await loadEdgeCatalog(env, req.url)
  const searchEtag = `"s-${loaded.etag.replace(/^"|"$/g, "")}"`
  if (matchesIfNoneMatch(req, searchEtag)) {
    return new Response(null, {
      status: 304,
      headers: withCors({
        ETag: searchEtag,
        "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
      }),
    })
  }

  const searchCacheKey = `${loaded.etag}/${q}|${stage}|${type}|${subject}|${grade}|${volume}|${version}|${revisedOnly ? 1 : 0}|${limit}|${offset}`
  if (req.method === "GET") {
    const edgeHit = await matchEdgeCache("search", searchCacheKey)
    if (edgeHit) {
      const h = withCors(edgeHit.headers)
      h.set("X-Cache-Source", "edge-cache")
      return new Response(edgeHit.body, { status: 200, headers: h })
    }
  }

  const result = searchBooks(loaded.catalog.books, q, {
    stage,
    type,
    subject,
    grade,
    volume,
    version,
    revisedOnly,
  })

  const res = jsonResponse(
    {
      total: result.items.length,
      offset,
      limit,
      correctedQuery: result.correctedQuery,
      relaxed: result.relaxed,
      durationMs: Date.now() - t0,
      items: result.items.slice(offset, offset + limit),
    },
    200,
    {
      ETag: searchEtag,
      "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
      "X-Cache-Source": "computed",
    },
  )
  putEdgeCache(ctx, "search", searchCacheKey, res)
  return res
}

// ============================================================================
// 4. GET /api/book/[id]
// ============================================================================

export async function handleBook(
  req: Request,
  id: string,
  env?: CloudflareEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  if (!VALID_ID_RE.test(id)) {
    return jsonResponse({ error: "invalid id" }, 400)
  }

  const loaded = await loadEdgeCatalog(env, req.url)
  const rec: BookRecord | undefined = loaded.byId.get(id)
  const legacy = isLegacyEdition(rec)
  const cacheControl = legacy ? BOOK_CACHE_LEGACY : BOOK_CACHE_REVISED
  const bookEtag = `"bk-${id.slice(0, 12)}-${legacy ? "leg" : "rev"}"`

  if (matchesIfNoneMatch(req, bookEtag)) {
    return new Response(null, {
      status: 304,
      headers: withCors({
        ETag: bookEtag,
        "Cache-Control": cacheControl,
      }),
    })
  }

  const edgeHit = await matchEdgeCache("book", id)
  if (edgeHit) {
    const h = withCors(edgeHit.headers)
    h.set("X-Cache-Source", "edge-cache")
    return new Response(edgeHit.body, { status: 200, headers: h })
  }

  if (env?.CATALOG_KV) {
    try {
      const kvCached = await env.CATALOG_KV.get(`book:v2:${id}`, "text")
      if (kvCached) {
        const res = new Response(kvCached, {
          status: 200,
          headers: withCors({
            "Content-Type": "application/json; charset=utf-8",
            ETag: bookEtag,
            "Cache-Control": cacheControl,
            "X-Cache-Source": "kv",
            ...(legacy ? { "X-Edition-Cache": "legacy-long" } : {}),
          }),
        })
        putEdgeCache(ctx, "book", id, res)
        return res
      }
    } catch {
      // 忽略 KV 异常
    }
  }

  const rt = rec ? resTypeOf(rec) : "student"
  const creds = getAuthCreds(env)

  // 并行拉取详情与配套音频（非学生教材无音频，避免多余请求），冷启动耗时减半
  const [details, audios] = await Promise.all([
    fetchDetails(id),
    rt === "student" ? fetchAudios(id) : Promise.resolve([]),
  ])

  if (!details) {
    if (rec) {
      const fallbackPayload = {
        id: rec.id,
        title: rec.title,
        stage: rec.stage,
        grade: rec.grade,
        subject: rec.subject,
        version: rec.version,
        volume: rec.volume,
        revised: rec.revised,
        cover: rec.thumb ?? null,
        pdfUrl: null,
        size: 0,
        audios: [],
        chapters: [],
        resType: rt,
        slidesBase: rec.slides ?? null,
        slideCount: rec.slide_count ?? 0,
      }
      const res = jsonResponse(fallbackPayload, 200, {
        ETag: bookEtag,
        "Cache-Control": cacheControl,
        "X-Cache-Source": "catalog-fallback",
        ...(legacy ? { "X-Edition-Cache": "legacy-long" } : {}),
      })
      putEdgeCache(ctx, "book", id, res)
      return res
    }
    return jsonResponse({ error: "resource not found" }, 404, { "Cache-Control": "no-store" })
  }

  const pdf = pickPdfCandidates(details)
  // 拉取官方电子教材章节目录（ebook_mapping + tree），补充 PDF 无内置书签时的目录跳转能力
  const chapters = await fetchBookChapters(details, creds).catch(() => [])
  const payload = {
    id: details.id,
    title: pdf.name || details.title || rec?.title || id,
    stage: rec?.stage ?? "",
    grade: rec?.grade ?? "",
    subject: rec?.subject ?? "",
    version: rec?.version ?? "",
    volume: rec?.volume ?? "",
    revised: rec?.revised ?? false,
    cover: pickCover(details) ?? rec?.thumb ?? null,
    pdfUrl: pdf.urls[0] ?? null,
    size: pdf.size,
    audios,
    chapters,
    resType: rt,
    slidesBase: rec?.slides ?? null,
    slideCount: rec?.slide_count ?? 0,
  }

  const res = jsonResponse(payload, 200, {
    ETag: bookEtag,
    "Cache-Control": cacheControl,
    "X-Cache-Source": "upstream",
    ...(legacy ? { "X-Edition-Cache": "legacy-long" } : {}),
  })
  putEdgeCache(ctx, "book", id, res)

  if (env?.CATALOG_KV) {
    safeWaitUntil(
      ctx,
      env.CATALOG_KV.put(`book:v2:${id}`, JSON.stringify(payload), {
        expirationTtl: legacy ? 2592000 : 604800,
      }),
    )
  }

  return res
}

// ============================================================================
// 5. GET / HEAD /api/cover/[id]
// ============================================================================

const COVER_CACHE_HEADERS: Record<string, string> = {
  "Cache-Control": "public, max-age=31536000, immutable",
}

async function tryNodeCoverRead(id: string): Promise<Response | null> {
  if (isWorkerdRuntime()) return null
  try {
    const { readFile } = await import("node:fs/promises")
    const coverDir = [process.cwd(), "data", "covers"].join("/")
    for (const [ext, mime] of [
      ["jpg", "image/jpeg"],
      ["png", "image/png"],
    ] as const) {
      try {
        const file = [coverDir, `${id}.${ext}`].join("/")
        const buf = await readFile(file)
        if (buf.byteLength === 0) continue
        return new Response(new Uint8Array(buf), {
          status: 200,
          headers: withCors({
            "Content-Type": mime,
            "Content-Length": String(buf.byteLength),
            ...COVER_CACHE_HEADERS,
            "X-Cache-Source": "node-disk",
          }),
        })
      } catch {
        // 继续尝试下一扩展名
      }
    }
  } catch {
    // 非 Node 环境忽略
  }
  return null
}

async function tryNodeCoverWrite(id: string, ext: "jpg" | "png", bytes: Uint8Array): Promise<void> {
  if (isWorkerdRuntime()) return
  try {
    const { mkdir, writeFile } = await import("node:fs/promises")
    const coverDir = [process.cwd(), "data", "covers"].join("/")
    await mkdir(coverDir, { recursive: true })
    await writeFile([coverDir, `${id}.${ext}`].join("/"), bytes)
  } catch {
    // 只读文件系统时静默跳过
  }
}

async function fetchCoverUpstream(
  id: string,
  coverUrl: string,
  signal: AbortSignal,
  env?: CloudflareEnv,
  ctx?: ExecutionContextLike,
): Promise<Response | null> {
  const creds = getAuthCreds(env)
  for (const url of mirrorVariants(coverUrl)) {
    try {
      const headers = await buildUpstreamHeaders(url, "GET", creds)
      const res = await fetchWithHeaderTimeout(
        url,
        withCfCacheInit({ headers }, 2592000),
        HEADER_TIMEOUT_MS,
        signal,
      )
      if (!res.ok || !res.body) {
        markMirrorFailure(url)
        continue
      }
      markMirrorSuccess(url)
      const ct = res.headers.get("content-type") ?? "image/jpeg"
      const ext: "png" | "jpg" = ct.includes("png") ? "png" : "jpg"
      const mime = ext === "png" ? "image/png" : "image/jpeg"
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (bytes.byteLength === 0) continue

      if (env?.CACHE_BUCKET) {
        safeWaitUntil(
          ctx,
          env.CACHE_BUCKET.put(`covers/${id}`, bytes, {
            httpMetadata: { contentType: mime, cacheControl: COVER_CACHE_HEADERS["Cache-Control"] },
          }),
        )
      }
      safeWaitUntil(ctx, tryNodeCoverWrite(id, ext, bytes))

      const out = new Response(bytes, {
        status: 200,
        headers: withCors({
          "Content-Type": mime,
          "Content-Length": String(bytes.byteLength),
          ETag: `"cov-${id}"`,
          ...COVER_CACHE_HEADERS,
          "X-Cache-Source": "upstream",
        }),
      })
      putEdgeCache(ctx, "cover", id, out)
      return out
    } catch {
      markMirrorFailure(url)
      if (signal.aborted) break
    }
  }
  return null
}

export async function handleCover(
  req: Request,
  id: string,
  env?: CloudflareEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  if (!VALID_ID_RE.test(id)) {
    return jsonResponse({ error: "invalid id" }, 400)
  }

  const etag = `"cov-${id}"`
  if (matchesIfNoneMatch(req, etag)) {
    return new Response(null, {
      status: 304,
      headers: withCors({ ETag: etag, ...COVER_CACHE_HEADERS }),
    })
  }

  // ① Cloudflare Static Assets 预置封面（零成本、全球 PoP 直出）
  if (env?.ASSETS) {
    for (const [ext, mime] of [
      ["jpg", "image/jpeg"],
      ["png", "image/png"],
    ] as const) {
      try {
        const assetUrl = new URL(`/covers/${id}.${ext}`, req.url)
        const assetRes = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: "GET" }))
        if (assetRes.ok && (assetRes.headers.get("content-type") ?? "").startsWith("image/")) {
          const h = withCors({
            "Content-Type": mime,
            ETag: etag,
            ...COVER_CACHE_HEADERS,
            "X-Cache-Source": "static-assets",
          })
          const len = assetRes.headers.get("content-length")
          if (len) h.set("Content-Length", len)
          return new Response(req.method === "HEAD" ? null : assetRes.body, { status: 200, headers: h })
        }
      } catch {
        // 继续下一层
      }
    }
  }

  // ② Cloudflare Edge Cache 命中
  const edgeHit = await matchEdgeCache("cover", id)
  if (edgeHit) {
    const h = withCors(edgeHit.headers)
    h.set("X-Cache-Source", "edge-cache")
    return new Response(req.method === "HEAD" ? null : edgeHit.body, { status: 200, headers: h })
  }

  // ③ Cloudflare R2 持久化缓存命中
  if (env?.CACHE_BUCKET) {
    try {
      const obj = await env.CACHE_BUCKET.get(`covers/${id}`)
      if (obj && obj.size > 0) {
        const mime = obj.httpMetadata?.contentType ?? "image/jpeg"
        const out = new Response(obj.body, {
          status: 200,
          headers: withCors({
            "Content-Type": mime,
            "Content-Length": String(obj.size),
            ETag: etag,
            ...COVER_CACHE_HEADERS,
            "X-Cache-Source": "r2",
          }),
        })
        putEdgeCache(ctx, "cover", id, out)
        return req.method === "HEAD" ? new Response(null, { status: 200, headers: out.headers }) : out
      }
    } catch {
      // R2 异常静默降级
    }
  }

  // ④ Node.js 本地磁盘缓存命中
  const nodeHit = await tryNodeCoverRead(id)
  if (nodeHit) {
    return req.method === "HEAD" ? new Response(null, { status: 200, headers: nodeHit.headers }) : nodeHit
  }

  const loaded = await loadEdgeCatalog(env, req.url)
  const rec = loaded.byId.get(id)

  // ⑤ 平台已知无封面负缓存：返回带真实书名/学科排版的课本纸风格 SVG 封面
  const negTs = noCoverIds.get(id)
  if (negTs && Date.now() - negTs < NO_COVER_TTL_MS) {
    const ph = buildCoverPlaceholderResponse(true, rec)
    return new Response(req.method === "HEAD" ? null : ph.body, {
      status: 200,
      headers: withCors(ph.headers),
    })
  }

  // ⑥ 回源拉取（优先目录自带公开缩略图免一次 details RTT，缺失再查 details）
  if (rec?.thumb && isAllowedUpstream(rec.thumb)) {
    const hit = await fetchCoverUpstream(id, rec.thumb, req.signal, env, ctx)
    if (hit) {
      return req.method === "HEAD" ? new Response(null, { status: 200, headers: hit.headers }) : hit
    }
  }

  const details = await fetchDetails(id)
  const coverUrl = details ? pickCover(details) : null
  if (coverUrl && isAllowedUpstream(coverUrl)) {
    const hit = await fetchCoverUpstream(id, coverUrl, req.signal, env, ctx)
    if (hit) {
      return req.method === "HEAD" ? new Response(null, { status: 200, headers: hit.headers }) : hit
    }
  }

  if (!details && !rec?.thumb) {
    const ph = buildCoverPlaceholderResponse(false, rec)
    return new Response(req.method === "HEAD" ? null : ph.body, {
      status: 200,
      headers: withCors(ph.headers),
    })
  }

  noCoverIds.set(id, Date.now())
  const ph = buildCoverPlaceholderResponse(true, rec)
  return new Response(req.method === "HEAD" ? null : ph.body, {
    status: 200,
    headers: withCors(ph.headers),
  })
}

// ============================================================================
// 6. GET / HEAD /api/download/[id]
// ============================================================================

function pdfDisposition(inline: boolean, id: string, name: string): string {
  const filename = `${safeFilename(name)}.pdf`
  return `${inline ? "inline" : "attachment"}; filename="textbook-${id.slice(0, 8)}.pdf"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

function pdfBaseHeaders(
  id: string,
  inline: boolean,
  name: string,
  legacy = false,
): Record<string, string> {
  return {
    "Content-Type": "application/pdf",
    "Accept-Ranges": "bytes",
    ETag: `"tb-${id}"`,
    "X-Accel-Buffering": "no",
    "Content-Disposition": pdfDisposition(inline, id, name),
    "Cache-Control": legacy ? PDF_CACHE_LEGACY : PDF_CACHE_REVISED,
    ...(legacy ? { "X-Edition-Cache": "legacy-immutable" } : {}),
  }
}

/** 跨 Isolate 共享的 PDF 解析结果查询（免费 Edge Cache + 可选 KV 缓存，老版缓存 30 天） */
async function resolvePdfEdge(
  id: string,
  env?: CloudflareEnv,
  ctx?: ExecutionContextLike,
  legacy = false,
): Promise<PdfResolve | null> {
  const edgeHit = await matchEdgeCache("pdf-resolve", id)
  if (edgeHit) {
    try {
      const parsed = (await edgeHit.json()) as PdfResolve
      if (parsed && Array.isArray(parsed.urls) && parsed.urls.length > 0) {
        return parsed
      }
    } catch {
      // 忽略损坏缓存
    }
  }

  const kvKey = `pdf-resolve:v1:${id}`
  if (env?.CATALOG_KV) {
    try {
      const kvHit = await env.CATALOG_KV.get<PdfResolve>(kvKey, "json")
      if (kvHit && Array.isArray(kvHit.urls) && kvHit.urls.length > 0) {
        const ttl = legacy ? 2592000 : 604800
        putEdgeCache(
          ctx,
          "pdf-resolve",
          id,
          new Response(JSON.stringify(kvHit), {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": `public, max-age=${ttl}`,
            },
          }),
        )
        return kvHit
      }
    } catch {
      // 忽略
    }
  }

  const resolved = await resolvePdf(id)
  if (resolved) {
    const ttl = legacy ? 2592000 : 604800
    const serialized = JSON.stringify(resolved)
    putEdgeCache(
      ctx,
      "pdf-resolve",
      id,
      new Response(serialized, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${ttl}`,
        },
      }),
    )
    if (env?.CATALOG_KV) {
      safeWaitUntil(
        ctx,
        env.CATALOG_KV.put(kvKey, serialized, {
          expirationTtl: ttl,
        }),
      )
    }
  }
  return resolved
}

async function probeTotalSize(
  urls: string[],
  signal: AbortSignal,
  creds?: SmarteduAuthCreds | null,
): Promise<number | null> {
  for (const url of urls) {
    try {
      const headers = await buildUpstreamHeaders(url, "GET", creds, { Range: "bytes=0-0" })
      const res = await fetchWithHeaderTimeout(
        url,
        { headers, cache: "no-store" },
        HEADER_TIMEOUT_MS,
        signal,
      )
      const cr = res.headers.get("content-range")
      res.body?.cancel().catch(() => {})
      if (res.status === 206 && cr) {
        markMirrorSuccess(url)
        const total = Number(cr.split("/")[1])
        if (Number.isFinite(total) && total > 0) return total
      } else {
        markMirrorFailure(url)
      }
    } catch {
      markMirrorFailure(url)
      if (signal.aborted) break
    }
  }
  return null
}

async function fetchRangeChunkVerified(
  urls: string[],
  start: number,
  end: number,
  signal: AbortSignal,
  creds?: SmarteduAuthCreds | null,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; total: number }> {
  let lastErr: unknown = new Error("no upstream mirror available")
  const rounds = 2
  for (let attempt = 0; attempt < urls.length * rounds; attempt++) {
    if (attempt > 0 && attempt % urls.length === 0) {
      await new Promise((r) => setTimeout(r, 300))
    }
    const url = urls[attempt % urls.length]
    try {
      const headers = await buildUpstreamHeaders(url, "GET", creds, {
        Range: `bytes=${start}-${end}`,
      })
      const res = await fetch(url, {
        headers,
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(CHUNK_TIMEOUT_MS)]),
      })
      const cr = res.headers.get("content-range")
      if (res.status !== 206 || !cr || !cr.startsWith(`bytes ${start}-`)) {
        res.body?.cancel().catch(() => {})
        markMirrorFailure(url)
        lastErr = new Error(`mirror ${new URL(url).hostname} status ${res.status}`)
        continue
      }
      const total = Number(cr.split("/")[1] ?? 0)
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (bytes.byteLength !== end - start + 1) {
        markMirrorFailure(url)
        lastErr = new Error(`chunk size mismatch ${bytes.byteLength} != ${end - start + 1}`)
        continue
      }
      markMirrorSuccess(url)
      return { bytes, total }
    } catch (e) {
      markMirrorFailure(url)
      lastErr = e
      if (signal.aborted) throw e
    }
  }
  throw lastErr
}

function nodeParallelPipeline(
  urls: string[],
  total: number,
  opts: {
    signal: AbortSignal
    creds?: SmarteduAuthCreds | null
    onChunk?: (c: Uint8Array) => Promise<void>
    onDone?: () => void
    onError?: (e: unknown) => void
  },
): ReadableStream<Uint8Array> {
  const count = Math.ceil(total / CHUNK_SIZE)
  let nextToStart = 0
  let nextToEmit = 0
  const inflight = new Map<number, Promise<Uint8Array>>()

  const startChunk = (i: number) => {
    const start = i * CHUNK_SIZE
    const end = Math.min(total, (i + 1) * CHUNK_SIZE) - 1
    const p = fetchRangeChunkVerified(urls, start, end, opts.signal, opts.creds).then((r) => r.bytes)
    p.catch(() => {})
    inflight.set(i, p)
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (nextToEmit >= count) {
        controller.close()
        opts.onDone?.()
        return
      }
      while (inflight.size < NODE_PIPELINE_CONCURRENCY && nextToStart < count) {
        startChunk(nextToStart++)
      }
      try {
        const pending = inflight.get(nextToEmit)
        if (!pending) throw new Error("pipeline chunk state missing")
        const data = await pending
        inflight.delete(nextToEmit)
        await opts.onChunk?.(data).catch(() => {})
        controller.enqueue(data)
        nextToEmit++
      } catch (e) {
        inflight.delete(nextToEmit)
        opts.onError?.(e)
        controller.error(e)
      }
    },
    cancel() {
      opts.onError?.(new Error("client aborted"))
    },
  })
}

export async function handleDownload(
  req: Request,
  id: string,
  env?: CloudflareEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  if (!VALID_ID_RE.test(id)) {
    return jsonResponse({ error: "invalid id" }, 400)
  }

  const reqUrl = new URL(req.url)
  const inline = reqUrl.searchParams.get("inline") === "1"
  const redirectMode = reqUrl.searchParams.get("redirect") === "1"
  const rangeHeader = req.headers.get("range")
  const signal = req.signal
  const creds = getAuthCreds(env)

  const loaded = await loadEdgeCatalog(env, req.url)
  const rec = loaded.byId.get(id)
  const legacy = isLegacyEdition(rec)

  const pdf = await resolvePdfEdge(id, env, ctx, legacy)
  if (!pdf) {
    return jsonResponse({ error: "resource not found" }, 404, { "Cache-Control": "no-store" })
  }

  // 可选公开 CDN 302 直跳模式（适用于低延迟客户端直连）
  if (redirectMode) {
    const pubUrl = pdf.urls.find((u) => !u.includes("-private.")) ?? pdf.urls[0]
    if (pubUrl) {
      return new Response(null, {
        status: 302,
        headers: withCors({
          Location: pubUrl,
          "Cache-Control": legacy ? "public, max-age=86400" : "public, max-age=3600",
          "Referrer-Policy": "no-referrer",
        }),
      })
    }
  }

  const base = pdfBaseHeaders(id, inline, pdf.name, legacy)
  if (!rangeHeader && matchesIfNoneMatch(req, base.ETag)) {
    return new Response(null, { status: 304, headers: withCors(base) })
  }

  // HEAD 请求：毫秒级返回文件总字节数、Range 支持声明与文件名响应头（供客户端并行分块探测）
  if (req.method === "HEAD") {
    let total = pdf.size
    if (!total || total <= 0) {
      total = (await probeTotalSize(pdf.urls, signal, creds)) ?? 0
    }
    const headers = withCors(base)
    if (total > 0) headers.set("Content-Length", String(total))
    return new Response(null, { status: 200, headers })
  }

  // ① Cloudflare R2 持久化缓存命中（完整支持 HTTP 200 与 206 Range）
  if (env?.CACHE_BUCKET) {
    try {
      const r2Key = `pdfs/${id}.pdf`
      const head = await env.CACHE_BUCKET.head(r2Key)
      if (head && head.size > 0) {
        if (!rangeHeader) {
          const obj = await env.CACHE_BUCKET.get(r2Key)
          if (obj) {
            const headers = withCors(base)
            headers.set("Content-Length", String(obj.size))
            headers.set("X-Cache-Source", "r2")
            return new Response(obj.body, { status: 200, headers })
          }
        } else {
          const parsed = parseByteRange(rangeHeader, head.size)
          if (parsed === "unsatisfiable") {
            return new Response(null, {
              status: 416,
              headers: withCors({ "Content-Range": `bytes */${head.size}` }),
            })
          }
          if (parsed) {
            const length = parsed.end - parsed.start + 1
            const obj = await env.CACHE_BUCKET.get(r2Key, {
              range: { offset: parsed.start, length },
            })
            if (obj) {
              const headers = withCors(base)
              headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${head.size}`)
              headers.set("Content-Length", String(length))
              headers.set("X-Cache-Source", "r2-range")
              return new Response(obj.body, { status: 206, headers })
            }
          }
        }
      }
    } catch {
      // R2 读取失败静默回退上游
    }
  }

  // ② Node.js 本地磁盘 LRU 缓存命中（仅非 Workers 环境）
  if (!isWorkerdRuntime()) {
    try {
      const pdfCache = await import("../pdf-cache")
      const cachedPath = await pdfCache.getPdfPath(id)
      if (cachedPath) {
        const res = await pdfCache.serveFileRange(cachedPath, rangeHeader, base)
        const h = withCors(res.headers)
        h.set("X-Cache-Source", "node-disk")
        return new Response(res.body, { status: res.status, headers: h })
      }
    } catch {
      // 忽略
    }
  }

  // ③ Range 分块请求（pdf.js 阅读分块 + 客户端多线程加速分块）：
  //    <= 8MB 的已知区间走 Cloudflare Edge Cache 缓存，同一 PoP 二次访问零回源！
  if (rangeHeader) {
    let knownTotal = pdf.size > 0 ? pdf.size : 0
    if (knownTotal > 0) {
      const parsed = parseByteRange(rangeHeader, knownTotal)
      if (parsed === "unsatisfiable") {
        return new Response(null, {
          status: 416,
          headers: withCors({ "Content-Range": `bytes */${knownTotal}` }),
        })
      }
      if (parsed) {
        const chunkLen = parsed.end - parsed.start + 1
        const rangeCacheKey = `${id}/${parsed.start}-${parsed.end}`
        if (chunkLen <= MAX_EDGE_CACHE_CHUNK_BYTES) {
          const edgeRangeHit = await matchEdgeCache("pdf-range", rangeCacheKey)
          if (edgeRangeHit) {
            const h = withCors(edgeRangeHit.headers)
            h.set("X-Cache-Source", "edge-range-cache")
            return new Response(edgeRangeHit.body, { status: 206, headers: h })
          }
          try {
            const { bytes, total } = await fetchRangeChunkVerified(
              pdf.urls,
              parsed.start,
              parsed.end,
              signal,
              creds,
            )
            const actualTotal = total > 0 ? total : knownTotal
            const headers = withCors(base)
            headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${actualTotal}`)
            headers.set("Content-Length", String(bytes.byteLength))
            headers.set("X-Cache-Source", "upstream-range")
            const out = new Response(bytes, { status: 206, headers })
            putEdgeCache(ctx, "pdf-range", rangeCacheKey, out)
            return out
          } catch {
            // 降级到单流透传
          }
        }
      }
    } else {
      knownTotal = 0
    }
  }

  // ④ Node.js 整本请求且无 Range：保留 6×4MB 并行拉取 + 落盘缓存管线
  if (!isWorkerdRuntime() && !rangeHeader) {
    try {
      const pdfCache = await import("../pdf-cache")
      let total = pdf.size > 0 ? pdf.size : null
      const probed = await probeTotalSize(pdf.urls, signal, creds)
      if (probed) total = probed

      if (total && !pdfCache.isWriteActive(id)) {
        const session = await pdfCache.WriteSession.open(id)
        if (session) {
          const stream = nodeParallelPipeline(pdf.urls, total, {
            signal,
            creds,
            onChunk: (c) => session.write(c),
            onDone: () => session.finalize().catch(() => {}),
            onError: () => session.discard().catch(() => {}),
          })
          const headers = withCors(base)
          headers.set("Content-Length", String(total))
          headers.set("X-Cache-Source", "node-parallel")
          return new Response(stream, { status: 200, headers })
        }
      }
    } catch {
      // 降级到零缓冲流式透传
    }
  }

  // ⑤ Cloudflare Workers 零扣费边缘缓存 + 零缓冲单流透传（免费 Edge Cache API + 全球 CDN 缓存，无需 R2）
  if (!rangeHeader && req.method === "GET") {
    const edgeFullHit = await matchEdgeCache("pdf-full", id)
    if (edgeFullHit) {
      const h = withCors(edgeFullHit.headers)
      h.set("Content-Disposition", base["Content-Disposition"])
      h.set("X-Cache-Source", "edge-cache")
      return new Response(edgeFullHit.body, { status: 200, headers: h })
    }
  }

  for (const url of pdf.urls) {
    try {
      const reqHeaders = await buildUpstreamHeaders(
        url,
        "GET",
        creds,
        rangeHeader ? { Range: rangeHeader } : undefined,
      )
      const baseInit: RequestInit = { headers: reqHeaders }
      // 非 Range 整本拉取启用 Cloudflare 免费全球/分层 CDN 缓存（老版 1 年 / 修订版 30 天）
      const fetchInit = rangeHeader
        ? { ...baseInit, cache: "no-store" as RequestCache }
        : withCfCacheInit(baseInit, legacy ? 31536000 : 2592000)

      const upstream = await fetchWithHeaderTimeout(
        url,
        fetchInit,
        HEADER_TIMEOUT_MS,
        signal,
      )
      if (!((upstream.ok || upstream.status === 206) && upstream.body)) {
        upstream.body?.cancel().catch(() => {})
        markMirrorFailure(url)
        continue
      }
      markMirrorSuccess(url)

      const status = upstream.status === 206 ? 206 : 200
      const headers = withCors(base)
      if (status === 206) {
        const cr = upstream.headers.get("content-range")
        if (cr) headers.set("Content-Range", cr)
      }
      const len = upstream.headers.get("content-length")
      if (len) headers.set("Content-Length", len)
      headers.set("X-Cache-Source", "upstream-stream")

      let clientBody: ReadableStream<Uint8Array> = upstream.body
      const contentLenNum = Number(len ?? 0)
      const MAX_EDGE_FULL_PDF_BYTES = 64 * 1024 * 1024 // <= 64MB 流式写入免费 Cloudflare Edge Cache
      if (
        getEdgeCache() &&
        status === 200 &&
        !rangeHeader &&
        contentLenNum > 0 &&
        contentLenNum <= MAX_EDGE_FULL_PDF_BYTES
      ) {
        const [b1, b2] = clientBody.tee()
        clientBody = b1
        putEdgeCache(ctx, "pdf-full", id, new Response(b2, { status: 200, headers: new Headers(headers) }))
      }
      if (
        status === 200 &&
        !rangeHeader &&
        env?.CACHE_BUCKET &&
        contentLenNum > 0 &&
        contentLenNum <= 95 * 1024 * 1024
      ) {
        const [b1, b2] = clientBody.tee()
        clientBody = b1
        safeWaitUntil(
          ctx,
          env.CACHE_BUCKET.put(`pdfs/${id}.pdf`, b2, {
            httpMetadata: {
              contentType: "application/pdf",
              cacheControl: base["Cache-Control"],
            },
          }),
        )
      }

      return new Response(clientBody, { status, headers })
    } catch {
      markMirrorFailure(url)
      if (signal.aborted) break
    }
  }

  return jsonResponse({ error: "all upstream mirrors failed" }, 502, { "Cache-Control": "no-store" })
}

// ============================================================================
// 7. GET / HEAD /api/proxy — 白名单 CDN 代理（支持 Range 音频拖拽、镜像健康排序与免费强缓存）
// ============================================================================

export async function handleProxy(
  req: Request,
  env?: CloudflareEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  const reqUrl = new URL(req.url)
  const target = reqUrl.searchParams.get("url")
  if (!target || !isAllowedUpstream(target)) {
    return jsonResponse({ error: "blocked" }, 400)
  }

  const dl = reqUrl.searchParams.get("dl") === "1"
  const name = reqUrl.searchParams.get("name") ?? "resource"
  const rangeHeader = req.headers.get("range")
  const creds = getAuthCreds(env)

  const attachmentDisposition = dl
    ? (() => {
        const cleaned =
          safeFilename(name.replace(/\.mp3$/i, "")) + (name.toLowerCase().endsWith(".mp3") ? ".mp3" : "")
        return `attachment; filename="resource"; filename*=UTF-8''${encodeURIComponent(cleaned || name)}`
      })()
    : null

  // 免费 Edge Cache 命中（整文件播放与 dl=1 下载共用同一份音频缓存；小分片 Range 亦命中）
  if (!rangeHeader && req.method === "GET") {
    const edgeHit = await matchEdgeCache("proxy", target)
    if (edgeHit) {
      const h = withCors(edgeHit.headers)
      if (attachmentDisposition) h.set("Content-Disposition", attachmentDisposition)
      else h.delete("Content-Disposition")
      h.set("X-Cache-Source", "edge-cache")
      return new Response(edgeHit.body, { status: 200, headers: h })
    }
  } else if (rangeHeader && req.method === "GET") {
    const rangeHit = await matchEdgeCache("proxy-range", `${target}|${rangeHeader}`)
    if (rangeHit) {
      const h = withCors(rangeHit.headers)
      h.set("X-Cache-Source", "edge-range-cache")
      return new Response(rangeHit.body, { status: 206, headers: h })
    }
  }

  for (const candidateUrl of mirrorVariants(target)) {
    try {
      const method = req.method === "HEAD" ? "HEAD" : "GET"
      const reqHeaders = await buildUpstreamHeaders(
        candidateUrl,
        method,
        creds,
        rangeHeader ? { Range: rangeHeader } : undefined,
      )
      const baseInit: RequestInit = { method, headers: reqHeaders }
      // 非 Range 请求启用 Cloudflare 免费全球/分层边缘缓存（音频/幻灯片图片均为内容寻址不可变资源）
      const fetchInit = rangeHeader
        ? { ...baseInit, cache: "no-store" as RequestCache }
        : withCfCacheInit(baseInit, 2592000)

      const upstream = await fetchWithHeaderTimeout(
        candidateUrl,
        fetchInit,
        HEADER_TIMEOUT_MS,
        req.signal,
      )

      if (!(upstream.ok || upstream.status === 206)) {
        upstream.body?.cancel().catch(() => {})
        markMirrorFailure(candidateUrl)
        continue
      }
      markMirrorSuccess(candidateUrl)

      const status = upstream.status === 206 ? 206 : 200
      const headers = withCors({
        "Content-Type": upstream.headers.get("content-type") ?? "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Cache-Control": PROXY_CACHE_IMMUTABLE,
        "X-Cache-Source": "upstream",
      })
      const len = upstream.headers.get("content-length")
      if (len) headers.set("Content-Length", len)
      const cr = upstream.headers.get("content-range")
      if (cr) headers.set("Content-Range", cr)
      if (attachmentDisposition) {
        headers.set("Content-Disposition", attachmentDisposition)
      }

      const out = new Response(req.method === "HEAD" ? null : upstream.body, { status, headers })
      const byteLen = Number(len ?? 0)
      if (status === 200 && !rangeHeader && req.method === "GET" && byteLen > 0 && byteLen <= MAX_EDGE_CACHE_CHUNK_BYTES) {
        putEdgeCache(ctx, "proxy", target, out)
      } else if (
        status === 206 &&
        rangeHeader &&
        req.method === "GET" &&
        byteLen > 0 &&
        byteLen <= MAX_EDGE_CACHE_CHUNK_BYTES
      ) {
        putEdgeCache(ctx, "proxy-range", `${target}|${rangeHeader}`, out)
      }
      return out
    } catch {
      markMirrorFailure(candidateUrl)
      if (req.signal.aborted) break
    }
  }

  return jsonResponse({ error: "upstream fetch failed" }, 502, { "Cache-Control": "no-store" })
}

// ============================================================================
// 8. POST /api/admin/sync — 可选令牌保护的边缘手动目录更新接口
// ============================================================================

export async function handleAdminSync(req: Request, env?: CloudflareEnv): Promise<Response> {
  if (!env?.ADMIN_TOKEN) {
    return jsonResponse({ error: "ADMIN_TOKEN not configured" }, 403)
  }
  const auth = req.headers.get("authorization") ?? ""
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : ""
  if (!token || token !== env.ADMIN_TOKEN) {
    return jsonResponse({ error: "unauthorized" }, 401)
  }
  const force = new URL(req.url).searchParams.get("force") === "1"
  const res = await syncCatalogOnEdge(env, force)
  return jsonResponse(res, res.ok ? 200 : 500, { "Cache-Control": "no-store" })
}
