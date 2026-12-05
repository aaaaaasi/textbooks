// 无上游封面资源时的精美排版 SVG 教材封面生成器（纯 Web 标准，不依赖 Node Buffer）：
// 遵循全站「课本纸 + 松墨绿」设计令牌，展示真实学科、书名、年级与版别。

import { cleanBookTitle } from "../catalog-normalize"

const encoder = new TextEncoder()

function escXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

/** 将标题按中文字符宽度拆为最多 3 行 */
function wrapLines(text: string, maxChars = 8): string[] {
  const clean = text.trim()
  if (!clean) return ["电子教材"]
  const lines: string[] = []
  let cur = ""
  let width = 0
  for (const ch of clean) {
    const w = ch.charCodeAt(0) > 255 ? 1 : 0.55
    if (width + w > maxChars && cur) {
      lines.push(cur)
      if (lines.length >= 3) {
        lines[2] = `${lines[2].slice(0, -1)}…`
        return lines
      }
      cur = ch
      width = w
    } else {
      cur += ch
      width += w
    }
  }
  if (cur) lines.push(cur)
  return lines.slice(0, 3)
}

export interface CoverPlaceholderMeta {
  title?: string
  subject?: string
  grade?: string
  version?: string
  revised?: boolean
}

export function buildCoverPlaceholderResponse(
  cacheable: boolean,
  meta?: CoverPlaceholderMeta,
): Response {
  const subject = (meta?.subject || "电子教材").slice(0, 8)
  const clean = meta?.title ? cleanBookTitle(meta.title) : "暂无封面"
  const lines = wrapLines(clean, 8)
  const subInfo = [meta?.grade, meta?.version].filter(Boolean).join(" · ").slice(0, 14)

  const titleLinesSvg = lines
    .map(
      (line, idx) =>
        `<text x="120" y="${142 + idx * 28}" text-anchor="middle" font-family="'Noto Serif SC','Songti SC','PingFang SC',system-ui,sans-serif" font-size="18" font-weight="600" fill="#2b2927">${escXml(line)}</text>`,
    )
    .join("")

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="320" viewBox="0 0 240 320">` +
    `<rect width="240" height="320" rx="8" fill="#f7f5f0"/>` +
    `<rect x="14" y="14" width="212" height="292" rx="5" fill="#fcfbf8" stroke="#e4e0d6" stroke-width="1.5"/>` +
    `<rect x="14" y="14" width="8" height="292" rx="3" fill="#2f6656"/>` +
    `<rect x="68" y="46" width="104" height="28" rx="14" fill="#e9f2ee"/>` +
    `<text x="120" y="65" text-anchor="middle" font-family="'PingFang SC',system-ui,sans-serif" font-size="13" font-weight="600" fill="#2f6656">${escXml(subject)}</text>` +
    titleLinesSvg +
    `<line x1="56" y1="248" x2="184" y2="248" stroke="#e6e2d8" stroke-width="1"/>` +
    `<text x="120" y="274" text-anchor="middle" font-family="'PingFang SC',system-ui,sans-serif" font-size="11.5" fill="#78736c">${escXml(subInfo || "国家中小学智慧教育平台")}</text>` +
    `</svg>`

  const bytes = encoder.encode(svg)
  const isLegacy = meta !== undefined && meta.revised === false
  const cacheControl = !cacheable
    ? "no-store"
    : isLegacy
      ? "public, max-age=2592000, s-maxage=31536000, immutable"
      : "public, max-age=604800, s-maxage=2592000, stale-while-revalidate=31536000"
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": cacheControl,
      "X-Cache-Source": "svg-placeholder",
    },
  })
}
