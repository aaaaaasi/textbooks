import "@/lib/node-edge-bridge"
import { getCatalog } from "@/lib/catalog"
import { handleCatalog } from "@/lib/edge/routes"

// 保留 getCatalog 静态引用以便 Next.js standalone 模式自动追踪打包 data/catalog.json
void getCatalog

export const dynamic = "force-dynamic"

export async function GET(req: Request) {
  return handleCatalog(req)
}

export async function HEAD(req: Request) {
  return handleCatalog(req)
}
