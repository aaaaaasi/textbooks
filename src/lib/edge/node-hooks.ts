// Node.js 可选本地磁盘桥接注册表（纯 Web 标准零依赖模块）：
// - Cloudflare Workers / Pages Functions 永远不会静态或动态引用 node:fs / path / stream，
//   即使 Pages 控制台未开启 nodejs_compat 也能零警告、零错误通过 Wrangler 3/4 打包；
// - Node.js standalone / dev 环境下，由 src/app/api/** 导入 src/lib/node-edge-bridge.ts 自动注册本地磁盘缓存与目录读写能力。

import type { CatalogFile } from "../catalog"

export interface NodePdfWriteSession {
  write: (chunk: Uint8Array) => Promise<void>
  finalize: () => Promise<void>
  discard: () => Promise<void>
}

export interface NodeEdgeHooks {
  getCatalog: () => Promise<CatalogFile>
  readCover: (id: string) => Promise<{ bytes: Uint8Array<ArrayBuffer>; mime: string } | null>
  writeCover: (id: string, ext: "jpg" | "png", bytes: Uint8Array) => Promise<void>
  serveCachedPdf: (
    id: string,
    rangeHeader: string | null,
    baseHeaders: Record<string, string>,
  ) => Promise<Response | null>
  openPdfWriteSession: (id: string) => Promise<NodePdfWriteSession | null>
}

let registeredHooks: NodeEdgeHooks | null = null

export function registerNodeEdgeHooks(hooks: NodeEdgeHooks): void {
  registeredHooks = hooks
}

export function getNodeEdgeHooks(): NodeEdgeHooks | null {
  return registeredHooks
}
