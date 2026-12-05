// 跨平台目录加载与索引服务（Cloudflare Workers / Pages Functions / Node.js 通用）：
// 优先级：
//   1. Isolate 内存缓存（5 分钟软刷新）
//   2. Cloudflare KV（CATALOG_KV，若已配置且由 Cron 自动更新）
//   3. Cloudflare Static Assets（env.ASSETS -> /catalog.json，零配置开箱即用）
//   4. 同源静态文件回退（GET /catalog.json）
//   5. Node.js 本地文件（data/catalog.json，支持 mtime 热加载）

import { normalizeBookRecord } from "../catalog-normalize"
import type { BookRecord, CatalogFile } from "../catalog"
import { getNodeEdgeHooks } from "./node-hooks"
import { isWorkerdRuntime, type CloudflareEnv } from "./types"

export interface LoadedCatalog {
  catalog: CatalogFile
  byId: Map<string, BookRecord>
  etag: string
  source: "kv" | "assets" | "origin" | "node-fs" | "empty"
}

const KV_CATALOG_KEY = "catalog:v1"
const MEM_TTL_MS = 5 * 60 * 1000

let memEntry: { data: LoadedCatalog; loadedAt: number } | null = null

function computeCatalogEtag(cat: CatalogFile): string {
  const tag = `${cat.updated || "0"}-${cat.total}-${cat.books[0]?.id?.slice(0, 8) ?? "empty"}`
  return `"cat-${tag.replace(/[^a-zA-Z0-9._-]/g, "_")}"`
}

function hydrateCatalog(raw: CatalogFile, source: LoadedCatalog["source"]): LoadedCatalog {
  const books = (raw.books ?? []).map((b) => normalizeBookRecord(b))
  const catalog: CatalogFile = {
    updated: raw.updated ?? "",
    total: books.length,
    books,
  }
  const byId = new Map<string, BookRecord>()
  for (const b of books) {
    if (b.id) byId.set(b.id, b)
  }
  return {
    catalog,
    byId,
    etag: computeCatalogEtag(catalog),
    source,
  }
}

/** 主动刷新 Isolate 内存缓存（供 Cron 同步完成后立即生效） */
export function primeCatalogMemory(raw: CatalogFile, source: LoadedCatalog["source"] = "kv"): LoadedCatalog {
  const loaded = hydrateCatalog(raw, source)
  memEntry = { data: loaded, loadedAt: Date.now() }
  return loaded
}

/** 清空内存缓存（测试用） */
export function clearCatalogMemory(): void {
  memEntry = null
}

export async function loadEdgeCatalog(
  env?: CloudflareEnv,
  reqUrl?: string,
): Promise<LoadedCatalog> {
  const now = Date.now()
  // workerd 环境下走 5 分钟内存缓存；Node 环境若无 KV/ASSETS 则交由 getCatalog() 走 mtime 实时失效
  if (memEntry && now - memEntry.loadedAt < MEM_TTL_MS && (isWorkerdRuntime() || env?.CATALOG_KV || env?.ASSETS)) {
    return memEntry.data
  }

  // 1. Cloudflare KV（支持线上 Cron 无重新部署热更新目录）
  if (env?.CATALOG_KV) {
    try {
      const kvData = await env.CATALOG_KV.get<CatalogFile>(KV_CATALOG_KEY, "json")
      if (kvData && Array.isArray(kvData.books) && kvData.books.length > 0) {
        return primeCatalogMemory(kvData, "kv")
      }
    } catch {
      // KV 读取异常时优雅降级到静态资源
    }
  }

  // 2. Cloudflare Workers Static Assets / Pages 静态目录中的 /catalog.json
  if (env?.ASSETS) {
    try {
      const base = reqUrl || "https://textbooks.local/"
      const assetUrl = new URL("/catalog.json", base)
      const res = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: "GET" }))
      if (res.ok) {
        const parsed = (await res.json()) as CatalogFile
        if (parsed && Array.isArray(parsed.books)) {
          return primeCatalogMemory(parsed, "assets")
        }
      }
    } catch {
      // 静态资源未命中继续回退
    }
  }

  // 3. Node.js 运行时本地磁盘 data/catalog.json（通过 node-edge-bridge 注入，不污染边缘打包）
  const nodeHooks = !isWorkerdRuntime() ? getNodeEdgeHooks() : null
  if (nodeHooks) {
    try {
      const nodeCat = await nodeHooks.getCatalog()
      if (nodeCat.books.length > 0) {
        const byId = new Map<string, BookRecord>()
        for (const b of nodeCat.books) byId.set(b.id, b)
        return {
          catalog: nodeCat,
          byId,
          etag: computeCatalogEtag(nodeCat),
          source: "node-fs",
        }
      }
    } catch {
      // 非 Node 环境忽略
    }
  }

  // 4. 前后端分离或 Pages Functions 无 ASSETS 绑定时的远端/同源回退
  const originBase = env?.CATALOG_ORIGIN?.trim() || reqUrl
  if (originBase) {
    try {
      const originUrl = new URL("/catalog.json", originBase)
      if (!originUrl.pathname.startsWith("/api/")) {
        const res = await fetch(originUrl.toString(), { cf: { cacheTtl: 600, cacheEverything: true } } as RequestInit)
        if (res.ok) {
          const parsed = (await res.json()) as CatalogFile
          if (parsed && Array.isArray(parsed.books)) {
            return primeCatalogMemory(parsed, "origin")
          }
        }
      }
    } catch {
      // 忽略
    }
  }

  if (memEntry) return memEntry.data
  return hydrateCatalog({ updated: "", total: 0, books: [] }, "empty")
}
