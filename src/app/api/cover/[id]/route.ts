import "@/lib/node-edge-bridge"
import { handleCover } from "@/lib/edge/routes"

export const dynamic = "force-dynamic"

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return handleCover(req, id)
}

export async function HEAD(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return handleCover(req, id)
}
