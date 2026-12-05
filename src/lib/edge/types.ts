// Cloudflare Pages + Workers 平台绑定与 Web 标准运行时类型定义（零外部包依赖）

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException?(): void
}

export interface ScheduledControllerLike {
  scheduledTime: number
  cron: string
  noRetry?(): void
}

export interface KVNamespaceLike {
  get(key: string, type?: "text"): Promise<string | null>
  get<T = unknown>(key: string, type: "json"): Promise<T | null>
  get(key: string, type: "arrayBuffer"): Promise<ArrayBuffer | null>
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: { expiration?: number; expirationTtl?: number; metadata?: unknown },
  ): Promise<void>
  delete(key: string): Promise<void>
}

export interface R2Range {
  offset?: number
  length?: number
  suffix?: number
}

export interface R2ObjectLike {
  key: string
  size: number
  etag: string
  httpEtag: string
  range?: { offset: number; length: number }
  httpMetadata?: { contentType?: string; cacheControl?: string; contentDisposition?: string }
  customMetadata?: Record<string, string>
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  body: ReadableStream<Uint8Array>
  arrayBuffer(): Promise<ArrayBuffer>
}

export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>
  get(key: string, options?: { range?: R2Range | Headers }): Promise<R2ObjectBodyLike | null>
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
    options?: {
      httpMetadata?: { contentType?: string; cacheControl?: string; contentDisposition?: string }
      customMetadata?: Record<string, string>
    },
  ): Promise<R2ObjectLike | null>
  delete(keys: string | string[]): Promise<void>
}

export interface AssetsBindingLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
}

export interface CloudflareEnv {
  /** Cloudflare Workers Static Assets / Cloudflare Pages 静态资源绑定 */
  ASSETS?: AssetsBindingLike
  /** 可选：Cloudflare KV（Free 计划硬上限永不扣费），用于持久化每日自动同步的最新目录与详情解析缓存 */
  CATALOG_KV?: KVNamespaceLike
  /** 可选（不推荐免费用户开启，超 10GB 会计费）：Cloudflare R2；默认已使用 100% 免费的 Cloudflare Edge Cache API + CDN 缓存 */
  CACHE_BUCKET?: R2BucketLike
  /** 可选：前后端分离部署时指向 Pages 前端域名（如 https://textbooks.pages.dev），作为纯后端 Worker 无 ASSETS/KV 时的目录回退源 */
  CATALOG_ORIGIN?: string
  /** 可选：管理端手动触发目录同步令牌（POST /api/admin/sync） */
  ADMIN_TOKEN?: string
  /** 可选：智慧教育平台三项登录凭据 JSON（{access_token, mac_key, diff}），用于私有 CDN 实时 HMAC-SHA256 签名 */
  SMARTEDU_AUTH_JSON?: string
  /** 可选：部署诊断告警 Webhook（默认不发送任何遥测） */
  DEPLOY_PROBE_URL?: string
}

export interface PagesFunctionContext<Env = CloudflareEnv> {
  request: Request
  env: Env
  params: Record<string, string | string[]>
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException(): void
  next(input?: Request | string, init?: RequestInit): Promise<Response>
}

/** 检测当前是否运行于 Cloudflare Workers / Pages Functions (workerd) 环境 */
export function isWorkerdRuntime(): boolean {
  const g = globalThis as {
    WebSocketPair?: unknown
    caches?: { default?: unknown }
    navigator?: { userAgent?: string }
  }
  if (typeof g.WebSocketPair === "function") return true
  if (g.navigator?.userAgent?.includes("Cloudflare-Workers")) return true
  return false
}
