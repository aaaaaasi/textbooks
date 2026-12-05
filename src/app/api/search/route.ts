import "@/lib/node-edge-bridge"
import { handleSearch } from "@/lib/edge/routes"

export const dynamic = "force-dynamic"

export async function GET(req: Request) {
  return handleSearch(req)
}
