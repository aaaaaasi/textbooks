import "@/lib/node-edge-bridge"
import { handleBook } from "@/lib/edge/routes"

export const dynamic = "force-dynamic"

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return handleBook(req, id)
}
