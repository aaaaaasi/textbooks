// Cloudflare Pages Functions 全量 API 路由入口（匹配 /api/*）

import { handleEdgeApiRequest } from "../../src/lib/edge/router"
import type { CloudflareEnv, PagesFunctionContext } from "../../src/lib/edge/types"

export const onRequest = async (context: PagesFunctionContext<CloudflareEnv>): Promise<Response> => {
  const res = await handleEdgeApiRequest(context.request, context.env, context)
  const headers = new Headers(res.headers)
  if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "no-referrer")
  if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff")
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}
