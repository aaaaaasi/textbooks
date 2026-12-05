"use client"

import { apiUrl } from "./api-base"

// 可选静态封面清单加载器（Cloudflare Workers / Pages Static Assets 零 Worker 调用直出）：
// - 构建期 scripts/build-cf.mjs 生成 /covers/index.json（列出已打包进静态 CDN 的封面 ID）
// - 命中的封面直接请求 /covers/{id}.jpg（免费无限静态资产流量、零 Worker 配额消耗）
// - 未命中或 Node standalone 模式下自动走 /api/cover/{id}（Edge Cache → 上游三镜像 → 排版 SVG 兜底）

let coverSetPromise: Promise<Set<string>> | null = null
let cachedSet: Set<string> | null = null

export function loadStaticCoverSet(): Promise<Set<string>> {
  if (cachedSet) return Promise.resolve(cachedSet)
  if (!coverSetPromise) {
    coverSetPromise = fetch("/covers/index.json")
      .then((res) => (res.ok ? (res.json() as Promise<unknown>) : []))
      .then((data) => {
        const set = new Set<string>(Array.isArray(data) ? data.filter((x): x is string => typeof x === "string") : [])
        cachedSet = set
        return set
      })
      .catch(() => {
        cachedSet = new Set<string>()
        return cachedSet
      })
  }
  return coverSetPromise
}

export function getCoverSrc(id: string, staticCovers?: ReadonlySet<string> | null): string {
  const set = staticCovers ?? cachedSet
  if (set && set.has(id)) {
    return `/covers/${id}.jpg`
  }
  return apiUrl(`/api/cover/${id}`)
}
