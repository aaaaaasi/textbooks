// Node.js 端本地磁盘能力注册桥（仅由 Next.js Node API 路由 src/app/api/** 与 Node 单元测试导入，
// 绝不被 Cloudflare Workers src/worker.ts 或 Pages Functions functions/** 引用）

import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { getCatalog } from "./catalog"
import { getPdfPath, isWriteActive, serveFileRange, WriteSession } from "./pdf-cache"
import { registerNodeEdgeHooks } from "./edge/node-hooks"

let installed = false

export function installNodeEdgeHooks(): void {
  if (installed) return
  installed = true

  registerNodeEdgeHooks({
    getCatalog,

    async readCover(id: string) {
      const coverDir = path.join(process.cwd(), "data", "covers")
      for (const [ext, mime] of [
        ["jpg", "image/jpeg"],
        ["png", "image/png"],
      ] as const) {
        try {
          const buf = await readFile(path.join(coverDir, `${id}.${ext}`))
          if (buf.byteLength === 0) continue
          const copy = new Uint8Array(buf.byteLength)
          copy.set(buf)
          return { bytes: copy, mime }
        } catch {
          // 继续尝试下一扩展名
        }
      }
      return null
    },

    async writeCover(id: string, ext: "jpg" | "png", bytes: Uint8Array) {
      try {
        const coverDir = path.join(process.cwd(), "data", "covers")
        await mkdir(coverDir, { recursive: true })
        await writeFile(path.join(coverDir, `${id}.${ext}`), bytes)
      } catch {
        // 只读文件系统时静默跳过
      }
    },

    async serveCachedPdf(id: string, rangeHeader: string | null, baseHeaders: Record<string, string>) {
      const cachedPath = await getPdfPath(id)
      if (!cachedPath) return null
      return serveFileRange(cachedPath, rangeHeader, baseHeaders)
    },

    async openPdfWriteSession(id: string) {
      if (isWriteActive(id)) return null
      return WriteSession.open(id)
    },
  })
}

// 模块加载即自动注册
installNodeEdgeHooks()
