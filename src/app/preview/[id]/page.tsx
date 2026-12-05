import { PreviewClient } from "@/components/textbooks/preview-client"

/**
 * 静态导出（Cloudflare Pages + Workers Static Assets）时预生成统一应用壳 /preview/_shell，
 * 边缘路由将任意 /preview/:id 重写到该壳并由客户端直接从 URL 解析真实教材 ID；
 * Node standalone / SSR 模式下继续按动态参数实时响应任意 :id。
 */
export function generateStaticParams() {
  return [{ id: "_shell" }]
}

export default function PreviewPage({ params }: { params: Promise<{ id: string }> }) {
  return <PreviewClient params={params} />
}
