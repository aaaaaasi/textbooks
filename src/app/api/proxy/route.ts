import "@/lib/node-edge-bridge"
import { handleProxy } from "@/lib/edge/routes"

export const dynamic = "force-dynamic"

export async function GET(req: Request) {
  return handleProxy(req)
}

export async function HEAD(req: Request) {
  return handleProxy(req)
}
