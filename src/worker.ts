// Cloudflare Workers 统一边缘入口（支持 Workers + Static Assets 与每日 Cron Triggers）：
// - Cloudflare Workers Builds Git 自动部署 / npx wrangler deploy（可选绑定 CATALOG_KV 与 CACHE_BUCKET R2）
// - npm run cf:dev / wrangler dev  本地边缘模拟调试

import { handleEdgeApiRequest } from "./lib/edge/router"
import { syncCatalogOnEdge } from "./lib/edge/catalog-sync"
import type {
  CloudflareEnv,
  ExecutionContextLike,
  ScheduledControllerLike,
} from "./lib/edge/types"

const SECURITY_HEADERS: Record<string, string> = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
}

function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers)
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v)
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

async function servePreviewShell(req: Request, env: CloudflareEnv): Promise<Response | null> {
  if (!env.ASSETS) return null
  for (const candidate of ["/preview/_shell/index.html", "/preview/_shell.html", "/preview/_shell"]) {
    const shellUrl = new URL(candidate, req.url)
    const res = await env.ASSETS.fetch(new Request(shellUrl.toString(), { method: "GET" }))
    if (res.ok && (res.headers.get("content-type") ?? "").includes("text/html")) {
      const headers = new Headers(res.headers)
      headers.set("Cache-Control", "public, max-age=300, s-maxage=3600")
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v)
      return new Response(req.method === "HEAD" ? null : res.body, {
        status: 200,
        headers,
      })
    }
  }
  return null
}

const worker = {
  async fetch(
    request: Request,
    env: CloudflareEnv,
    ctx: ExecutionContextLike,
  ): Promise<Response> {
    const url = new URL(request.url)
    const pathname = url.pathname

    // 1. 全量边缘 API 路由（/api、/api/catalog、/api/search、/api/book/:id、/api/cover/:id、/api/download/:id、/api/proxy）
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      const apiRes = await handleEdgeApiRequest(request, env, ctx)
      return withSecurityHeaders(apiRes)
    }

    // 2. 动态预览路由 /preview/:id：重写至静态预渲染壳页面，客户端水合后直接按 URL 读取真实教材 ID
    if (/^\/preview\/[^/.]+\/?$/.test(pathname)) {
      const shell = await servePreviewShell(request, env)
      if (shell) return shell
    }

    // 3. 静态资产（首页、JS/CSS 分包、pdf.js worker、168 个中文 CMap、catalog.json、预热封面）
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request)
      return withSecurityHeaders(assetRes)
    }

    return new Response("Not Found", { status: 404, headers: SECURITY_HEADERS })
  },

  async scheduled(
    _controller: ScheduledControllerLike,
    env: CloudflareEnv,
    ctx: ExecutionContextLike,
  ): Promise<void> {
    ctx.waitUntil(
      syncCatalogOnEdge(env).then((res) => {
        if (!res.ok) {
          console.warn(`[cf-cron] catalog sync failed: ${res.error ?? "unknown"}`)
        } else if (!res.skipped) {
          console.log(`[cf-cron] catalog synced: ${res.total} items (${res.durationMs}ms)`)
        }
      }),
    )
  },
}

export default worker
