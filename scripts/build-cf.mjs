#!/usr/bin/env node
// Cloudflare Pages + Workers 静态资产与边缘数据打包脚本：
// 1. 以 CF_BUILD=1 执行 Next.js 静态导出（自动暂存并恢复 src/app/api 与 instrumentation.ts）
// 2. 组装 .cf-dist/assets：前端静态包 + 精简版 catalog.json + 全量预置静态封面（默认全部打包，
//    总文件数约 ~2,800，远低于 Cloudflare 免费版 20,000 静态资产上限；可通过 CF_MAX_COVERS=N 或 CF_SKIP_COVERS=1 按需裁剪）
// 3. 生成 Cloudflare Pages / Workers Static Assets 规范文件（_headers, _redirects, _routes.json）

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const ROOT = process.cwd()
const STASH_DIR = path.join(ROOT, ".cf-stash")
const OUT_DIR = path.join(ROOT, "out")
const DIST_ASSETS = path.join(ROOT, ".cf-dist", "assets")
const API_ASSETS = path.join(ROOT, ".cf-dist", "api-assets")

if (process.argv.includes("--api-only")) {
  const t0 = Date.now()
  fs.rmSync(API_ASSETS, { recursive: true, force: true })
  fs.mkdirSync(API_ASSETS, { recursive: true })
  const catalogSrc = path.join(ROOT, "data", "catalog.json")
  if (fs.existsSync(catalogSrc)) {
    const parsed = JSON.parse(fs.readFileSync(catalogSrc, "utf8"))
    fs.writeFileSync(path.join(API_ASSETS, "catalog.json"), JSON.stringify(parsed), "utf8")
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2)
  console.log(`✅ [cf-build --api-only] Ready in ${elapsed}s → .cf-dist/api-assets (catalog.json only)`)
  process.exit(0)
}

const STASH_TARGETS = [
  { src: path.join(ROOT, "src", "app", "api"), bak: path.join(STASH_DIR, "api") },
  { src: path.join(ROOT, "src", "instrumentation.ts"), bak: path.join(STASH_DIR, "instrumentation.ts") },
]

const STAGE_RANK = {
  小学: 1,
  "小学（五•四学制）": 2,
  初中: 3,
  "初中（五•四学制）": 4,
  高中: 5,
  特殊教育: 6,
}

const GRADE_ORDER = [
  "一年级",
  "一至二年级",
  "二年级",
  "三年级",
  "三至四年级",
  "四年级",
  "五年级",
  "五至六年级",
  "六年级",
  "七年级",
  "七至九年级",
  "八年级",
  "九年级",
  "高一年级",
  "高一",
  "高二年级",
  "高二",
  "高三年级",
  "高三",
]

function restoreStashed() {
  for (const { src, bak } of STASH_TARGETS) {
    if (fs.existsSync(bak)) {
      fs.mkdirSync(path.dirname(src), { recursive: true })
      if (fs.existsSync(src)) fs.rmSync(src, { recursive: true, force: true })
      fs.renameSync(bak, src)
    }
  }
  if (fs.existsSync(STASH_DIR)) {
    fs.rmSync(STASH_DIR, { recursive: true, force: true })
  }
}

// 启动前先恢复可能因上次异常中断残留的暂存目录
restoreStashed()

const onSignal = (sig) => {
  restoreStashed()
  process.exit(sig === "SIGINT" ? 130 : 143)
}
process.on("SIGINT", () => onSignal("SIGINT"))
process.on("SIGTERM", () => onSignal("SIGTERM"))
process.on("uncaughtException", (err) => {
  restoreStashed()
  console.error(err)
  process.exit(1)
})

console.log("⚡ [cf-build] Building Next.js static frontend for Cloudflare Pages + Workers...")
const startedAt = Date.now()

try {
  fs.mkdirSync(STASH_DIR, { recursive: true })
  for (const { src, bak } of STASH_TARGETS) {
    if (fs.existsSync(src)) {
      fs.renameSync(src, bak)
    }
  }

  const binPath = `${path.join(ROOT, "node_modules", ".bin")}:${process.env.PATH || ""}`
  const buildRes = spawnSync("npx", ["next", "build"], {
    cwd: ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      CF_BUILD: "1",
      NEXT_TELEMETRY_DISABLED: "1",
      PATH: binPath,
    },
  })

  if (buildRes.status !== 0) {
    process.exit(buildRes.status ?? 1)
  }
} finally {
  restoreStashed()
}

if (!fs.existsSync(OUT_DIR)) {
  console.error("❌ [cf-build] Expected static export directory 'out/' was not generated.")
  process.exit(1)
}

fs.rmSync(DIST_ASSETS, { recursive: true, force: true })
fs.mkdirSync(path.dirname(DIST_ASSETS), { recursive: true })
fs.cpSync(OUT_DIR, DIST_ASSETS, { recursive: true })

// 复制压缩版全量目录数据到静态边缘资产层（节省 ~350KB 传输体积）
const catalogSrc = path.join(ROOT, "data", "catalog.json")
let catalogBooks = []
if (fs.existsSync(catalogSrc)) {
  const parsed = JSON.parse(fs.readFileSync(catalogSrc, "utf8"))
  catalogBooks = Array.isArray(parsed.books) ? parsed.books : []
  fs.writeFileSync(path.join(DIST_ASSETS, "catalog.json"), JSON.stringify(parsed), "utf8")
}

// 打包静态封面至边缘资产层（默认全量打包；如需裁剪可设 CF_MAX_COVERS=N 或 CF_SKIP_COVERS=1）
let copiedCovers = 0
const bundledIds = []
const coversSrc = path.join(ROOT, "data", "covers")
const maxCoversEnv = (process.env.CF_MAX_COVERS ?? "all").trim().toLowerCase()
const maxCovers =
  process.env.CF_SKIP_COVERS === "1"
    ? 0
    : maxCoversEnv === "all"
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Number.parseInt(maxCoversEnv, 10) || 0)

if (maxCovers > 0 && fs.existsSync(coversSrc)) {
  const available = new Map()
  for (const name of fs.readdirSync(coversSrc)) {
    const m = /^([^.]+)\.(jpg|jpeg|png|webp)$/i.exec(name)
    if (m) available.set(m[1], name)
  }

  const prioritizedIds = [...catalogBooks]
    .sort((a, b) => {
      const ta = !a.res_type || a.res_type === "student" ? 0 : 1
      const tb = !b.res_type || b.res_type === "student" ? 0 : 1
      if (ta !== tb) return ta - tb
      if (!!a.revised !== !!b.revised) return a.revised ? -1 : 1
      const sa = STAGE_RANK[a.stage] ?? 9
      const sb = STAGE_RANK[b.stage] ?? 9
      if (sa !== sb) return sa - sb
      const ga = GRADE_ORDER.indexOf(a.grade)
      const gb = GRADE_ORDER.indexOf(b.grade)
      return (ga === -1 ? 50 : ga) - (gb === -1 ? 50 : gb)
    })
    .map((b) => b.id)

  const seen = new Set()
  const orderedToCopy = []
  for (const id of prioritizedIds) {
    if (seen.has(id) || !available.has(id)) continue
    seen.add(id)
    orderedToCopy.push({ id, name: available.get(id) })
    if (orderedToCopy.length >= maxCovers) break
  }
  if (orderedToCopy.length < maxCovers) {
    for (const [id, name] of available) {
      if (seen.has(id)) continue
      seen.add(id)
      orderedToCopy.push({ id, name })
      if (orderedToCopy.length >= maxCovers) break
    }
  }

  const coversDest = path.join(DIST_ASSETS, "covers")
  fs.mkdirSync(coversDest, { recursive: true })
  for (const { id, name } of orderedToCopy) {
    fs.copyFileSync(path.join(coversSrc, name), path.join(coversDest, name))
    if (name.endsWith(".jpg")) bundledIds.push(id)
    copiedCovers++
  }
  fs.writeFileSync(path.join(coversDest, "index.json"), JSON.stringify(bundledIds), "utf8")
}

// 写入 Cloudflare _headers（防 Referer 热链 403 + 全站静态资源强缓存 + Early Hints 预加载）
const externalApiBase = (process.env.NEXT_PUBLIC_API_BASE ?? "").trim().replace(/\/+$/, "")
const catalogPreloadHref = externalApiBase ? `${externalApiBase}/api/catalog` : "/api/catalog"
const headersContent = `/*
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff

/
  Cache-Control: public, max-age=300, s-maxage=3600, stale-while-revalidate=86400
  Link: <${catalogPreloadHref}>; rel=preload; as=fetch; crossorigin=anonymous

/index.html
  Cache-Control: public, max-age=300, s-maxage=3600, stale-while-revalidate=86400

/preview/_shell/*
  Cache-Control: public, max-age=300, s-maxage=3600, stale-while-revalidate=86400

/_next/static/*
  Cache-Control: public, max-age=31536000, immutable

/cmaps/*
  Cache-Control: public, max-age=31536000, immutable

/covers/index.json
  Cache-Control: public, max-age=600, s-maxage=3600, stale-while-revalidate=86400

/covers/*
  Cache-Control: public, max-age=31536000, immutable

/icon.svg
  Cache-Control: public, max-age=604800, s-maxage=31536000, immutable

/logo.svg
  Cache-Control: public, max-age=604800, s-maxage=31536000, immutable

/pdf.worker.min.mjs
  Cache-Control: public, max-age=31536000, immutable

/catalog.json
  Cache-Control: public, max-age=600, s-maxage=3600, stale-while-revalidate=86400
`
fs.writeFileSync(path.join(DIST_ASSETS, "_headers"), headersContent, "utf8")

// 写入 Cloudflare Pages _redirects（动态预览页静态壳回退）
const redirectsContent = `/preview/:id /preview/_shell/index.html 200\n`
fs.writeFileSync(path.join(DIST_ASSETS, "_redirects"), redirectsContent, "utf8")

// 写入 Cloudflare Pages Functions 路由控制表：
// - 若设置了 NEXT_PUBLIC_API_BASE（前后端分离：Pages 仅做静态前端 + Workers 做后端），Pages Functions 仅兜底 /preview/*，绝不拦截 /api/*
// - 否则默认 /api/* 与 /preview/* 由 Pages Functions 处理，其余静态资源直走边缘 CDN
const routesJson = {
  version: 1,
  include: externalApiBase ? ["/preview/*"] : ["/api/*", "/preview/*"],
  exclude: ["/preview/_shell/*", "/_next/*", "/cmaps/*", "/covers/*"],
}
fs.writeFileSync(path.join(DIST_ASSETS, "_routes.json"), JSON.stringify(routesJson, null, 2), "utf8")

function countFiles(dir) {
  let n = 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) n += countFiles(path.join(dir, entry.name))
    else n++
  }
  return n
}

const totalFiles = countFiles(DIST_ASSETS)
const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(
  `✅ [cf-build] Ready in ${elapsed}s → .cf-dist/assets (${totalFiles} files total: catalog + ${copiedCovers} covers bundled)`,
)
