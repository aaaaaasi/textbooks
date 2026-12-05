// 统一边缘 API 路由器（供 Cloudflare Workers src/worker.ts 与 Cloudflare Pages Functions 共用）

import { CORS_HEADERS } from "./cache"
import {
  handleAdminSync,
  handleBook,
  handleCatalog,
  handleCover,
  handleDownload,
  handleHealth,
  handleProxy,
  handleSearch,
} from "./routes"
import type { CloudflareEnv, ExecutionContextLike } from "./types"

export async function handleEdgeApiRequest(
  req: Request,
  env?: CloudflareEnv,
  ctx?: ExecutionContextLike,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS })
  }

  const url = new URL(req.url)
  const pathname = url.pathname.replace(/\/+$/, "") || "/"

  if (req.method !== "GET" && req.method !== "HEAD") {
    if (req.method === "POST" && pathname === "/api/admin/sync") {
      return handleAdminSync(req, env)
    }
    return Response.json(
      { error: "method not allowed" },
      { status: 405, headers: CORS_HEADERS },
    )
  }

  if (pathname === "/api" || pathname === "/api/health") {
    return handleHealth(req, env)
  }
  if (pathname === "/api/catalog") {
    return handleCatalog(req, env, ctx)
  }
  if (pathname === "/api/search") {
    return handleSearch(req, env, ctx)
  }
  if (pathname === "/api/proxy") {
    return handleProxy(req, env, ctx)
  }

  const bookMatch = /^\/api\/book\/([^/]+)$/.exec(pathname)
  if (bookMatch) {
    return handleBook(req, decodeURIComponent(bookMatch[1]), env, ctx)
  }

  const coverMatch = /^\/api\/cover\/([^/]+)$/.exec(pathname)
  if (coverMatch) {
    return handleCover(req, decodeURIComponent(coverMatch[1]), env, ctx)
  }

  const downloadMatch = /^\/api\/download\/([^/]+)$/.exec(pathname)
  if (downloadMatch) {
    return handleDownload(req, decodeURIComponent(downloadMatch[1]), env, ctx)
  }

  return Response.json(
    { error: "not found" },
    { status: 404, headers: CORS_HEADERS },
  )
}
