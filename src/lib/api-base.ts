// 前端 API 根路径适配（支持「同域一体部署」与「Pages 前端 + Workers 后端」分离部署）：
// - 默认留空：走同域相对路径 `/api/...`（适用于 Workers 一体部署、Pages + Functions 或同域 Worker Route）
// - 设置环境变量 `NEXT_PUBLIC_API_BASE`（如 `https://textbooks-api.xxx.workers.dev` 或 `https://api.example.com`）：
//   静态前端与 2,596 张封面由 Cloudflare Pages 免费无限流量承载，动态 API 与每日定时更新由独立 Workers 后端承载。

export const API_BASE = (process.env.NEXT_PUBLIC_API_BASE ?? "").trim().replace(/\/+$/, "")

export function apiUrl(path: string): string {
  if (!API_BASE) return path
  return path.startsWith("/") ? `${API_BASE}${path}` : `${API_BASE}/${path}`
}
