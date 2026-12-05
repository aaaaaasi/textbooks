/** @type {import('next').NextConfig} */

const isCfExport = process.env.CF_BUILD === "1"

// 可选部署调试探针（仅在显式配置 DEPLOY_PROBE_URL 时启用，默认零外部请求）
if (process.env.DEPLOY_PROBE_URL) {
  try {
    fetch(process.env.DEPLOY_PROBE_URL, {
      method: "POST",
      headers: { "X-Title": "config-load" },
      body: JSON.stringify({
        phase: process.env.NEXT_PHASE || "-",
        node: process.version,
        cf: isCfExport,
        ts: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(4000),
    }).catch(() => {})
  } catch {}
}

const nextConfig = {
  output: "standalone",
  ...(isCfExport ? { output: "export", trailingSlash: true } : {}),
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
  images: { unoptimized: true },
  ...(!isCfExport
    ? {
        outputFileTracingExcludes: {
          "*": [
            "./data/covers/**",
            "./data/pdfs/**",
            "./.cf-dist/**",
            "node_modules/@img/**",
            "node_modules/sharp/**",
            "node_modules/typescript/**",
          ],
          "/api/download/[id]": ["./data/pdfs/**"],
        },
      }
    : {}),
  allowedDevOrigins: ["*.space-z.ai", "*.workers.dev", "*.pages.dev"],
}

export default nextConfig
