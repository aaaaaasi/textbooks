import "@/lib/node-edge-bridge"
import { handleHealth } from "@/lib/edge/routes"

export const dynamic = "force-dynamic"

export async function GET(req: Request) {
  return handleHealth(req)
}
