// Cloudflare Edge Cache API + Isolate 内存缓存 + HTTP 协商缓存工具

import type { ExecutionContextLike } from "./types"

interface EdgeCacheStorage {
  default?: Cache
}

/** 获取 Cloudflare Workers / Pages Functions 的默认边缘缓存实例（Node 环境返回 null） */
export function getEdgeCache(): Cache | null {
  const c = (globalThis as unknown as { caches?: EdgeCacheStorage }).caches
  if (c?.default && typeof c.default.match === "function") {
    return c.default
  }
  return null
}

/** 安全异步后台任务调度：有 ExecutionContext 则交由 waitUntil，否则静默兜底 */
export function safeWaitUntil(ctx: ExecutionContextLike | undefined, promise: Promise<unknown>): void {
  const guarded = promise.catch(() => {})
  if (ctx && typeof ctx.waitUntil === "function") {
    try {
      ctx.waitUntil(guarded)
      return
    } catch {
      // 非活跃上下文忽略
    }
  }
}

/** 构造内部规范化的边缘缓存键 URL（避免用户随机查询参数击穿缓存） */
export function makeEdgeCacheKey(namespace: string, key: string): Request {
  const safe = encodeURIComponent(key).replace(/%2F/gi, "/")
  return new Request(`https://edge-cache.textbooks.internal/${namespace}/${safe}`, {
    method: "GET",
  })
}

/** 从 Cloudflare Edge Cache 读取缓存响应 */
export async function matchEdgeCache(namespace: string, key: string): Promise<Response | null> {
  const cache = getEdgeCache()
  if (!cache) return null
  try {
    const hit = await cache.match(makeEdgeCacheKey(namespace, key))
    return hit ?? null
  } catch {
    return null
  }
}

/** 将响应异步写入 Cloudflare Edge Cache（自动规避 Cache API 拒绝 206 状态码的限制） */
export function putEdgeCache(
  ctx: ExecutionContextLike | undefined,
  namespace: string,
  key: string,
  response: Response,
): void {
  const cache = getEdgeCache()
  if (!cache) return
  try {
    const cloned = response.clone()
    const cacheable =
      cloned.status === 206
        ? new Response(cloned.body, { status: 200, headers: cloned.headers })
        : cloned
    safeWaitUntil(ctx, cache.put(makeEdgeCacheKey(namespace, key), cacheable))
  } catch {
    // 响应流已消费或克隆失败时静默跳过
  }
}

/** 校验客户端 If-None-Match 请求头是否命中目标 ETag */
export function matchesIfNoneMatch(req: Request, etag: string): boolean {
  const inm = req.headers.get("if-none-match")
  if (!inm || !etag) return false
  if (inm.trim() === "*") return true
  const norm = (s: string) => s.trim().replace(/^W\//i, "")
  const target = norm(etag)
  return inm.split(",").some((part) => norm(part) === target)
}

/** 统一跨域与边缘安全响应头 */
export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, If-None-Match, Content-Type, Authorization",
  "Access-Control-Expose-Headers":
    "Content-Length, Content-Range, Accept-Ranges, ETag, Content-Disposition, X-Cache-Source, X-Edition-Cache",
}

/** 解析 HTTP Range 请求头（如 "bytes=0-1023" 或 "bytes=-512" 或 "bytes=1024-"） */
export interface ParsedByteRange {
  start: number
  end: number
}

export function parseByteRange(rangeHeader: string | null, totalSize: number): ParsedByteRange | "unsatisfiable" | null {
  if (!rangeHeader) return null
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!m) return null
  if (m[1] === "" && m[2] === "") return null

  let start = m[1] === "" ? NaN : Number.parseInt(m[1], 10)
  let end = m[2] === "" ? NaN : Number.parseInt(m[2], 10)

  if (Number.isNaN(start)) {
    const suffix = Number.isNaN(end) ? 0 : end
    if (suffix <= 0) return "unsatisfiable"
    start = Math.max(0, totalSize - suffix)
    end = totalSize - 1
  } else {
    end = Number.isNaN(end) ? totalSize - 1 : Math.min(end, totalSize - 1)
  }

  if (start < 0 || start >= totalSize || start > end) {
    return "unsatisfiable"
  }
  return { start, end }
}
