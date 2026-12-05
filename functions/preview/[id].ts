// Cloudflare Pages Functions 动态预览页回退（匹配 /preview/:id）

import type { CloudflareEnv, PagesFunctionContext } from "../../src/lib/edge/types"

export const onRequest = async (context: PagesFunctionContext<CloudflareEnv>): Promise<Response> => {
  const { request, env } = context
  if (env.ASSETS) {
    for (const candidate of ["/preview/_shell/index.html", "/preview/_shell.html"]) {
      const res = await env.ASSETS.fetch(new URL(candidate, request.url))
      if (res.ok) {
        const headers = new Headers(res.headers)
        headers.set("Referrer-Policy", "no-referrer")
        headers.set("X-Content-Type-Options", "nosniff")
        return new Response(request.method === "HEAD" ? null : res.body, {
          status: 200,
          headers,
        })
      }
    }
  }
  return context.next()
}
