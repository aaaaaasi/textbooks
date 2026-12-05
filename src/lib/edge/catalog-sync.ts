// Cloudflare Workers Cron Trigger 边缘目录自动同步器（零文件系统依赖）：
// 替代 Node 专属的 setInterval + fs 锁方案，通过 Cloudflare Cron（默认每日 03:00 UTC）
// 轻量探测上游 data_version.json 的 ETag，一旦上游变更即拉取标签树与分片，
// 校验完整性后写入 CATALOG_KV 并刷新当前 Isolate 缓存。

import { normalizeBookRecord } from "../catalog-normalize"
import type { BookRecord, CatalogFile } from "../catalog"
import type { ResType } from "../res-type"
import { fetchJsonRetry } from "../smartedu"
import { loadEdgeCatalog, primeCatalogMemory } from "./catalog-provider"
import type { CloudflareEnv } from "./types"

const TAGS_URL = "https://s-file-1.ykt.cbern.com.cn/zxx/ndrs/tags/tch_material_tag.json"
const DATA_VERSION_URL =
  "https://s-file-1.ykt.cbern.com.cn/zxx/ndrs/resources/tch_material/version/data_version.json"

const KV_CATALOG_KEY = "catalog:v1"
const KV_SYNC_STATE_KEY = "catalog:sync-state:v1"

const DIM_NAMES: Record<string, "stage" | "subject" | "version" | "grade" | "volume"> = {
  zxxxd: "stage",
  zxxxk: "subject",
  zxxbb: "version",
  zxxnj: "grade",
  zxxcc: "volume",
}

const CN_NUM: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

const SUBJECT_WORDS = [
  "道德与法治",
  "体育与健康",
  "信息科技",
  "信息技术",
  "通用技术",
  "思想政治",
  "心理健康",
  "生物学",
  "语文",
  "数学",
  "英语",
  "物理",
  "化学",
  "历史",
  "地理",
  "生物",
  "科学",
  "音乐",
  "美术",
  "艺术",
  "劳动",
  "写字",
  "日语",
  "俄语",
]

interface RawTagNode {
  tag_id?: string
  tag_name?: string
  tag_dimension_id?: string
  children?: RawTagNode[]
  hierarchies?: { children?: RawTagNode[] }[]
}

interface RawBook {
  id: string
  title?: string
  name?: string
  tag_paths?: string[]
  tag_list?: { tag_dimension_id?: string; tag_name?: string }[]
  resource_type_code_name?: string
  global_title?: { "zh-CN"?: string }
  custom_properties?: {
    thumbnails?: string[]
    preview?: Record<string, string>
  }
}

export interface EdgeSyncState {
  etag?: string
  checkedAt?: string
  updatedAt?: string
  total?: number
  lastError?: string
}

export interface EdgeSyncResult {
  ok: boolean
  skipped?: "no-kv" | "unchanged"
  total?: number
  revised?: number
  etag?: string
  durationMs: number
  error?: string
}

function flattenTags(hierarchies: RawTagNode[]): Map<string, { name: string; dim: string }> {
  const info = new Map<string, { name: string; dim: string }>()
  const queue: RawTagNode[] = []
  for (const root of hierarchies) {
    for (const child of root.children ?? []) queue.push(child)
  }
  while (queue.length > 0) {
    const node = queue.shift()!
    if (!node.tag_id) continue
    info.set(node.tag_id, { name: node.tag_name ?? "", dim: node.tag_dimension_id ?? "" })
    for (const h of node.hierarchies ?? []) {
      for (const c of h.children ?? []) queue.push(c)
    }
  }
  return info
}

function parseTitleMeta(title: string): Pick<BookRecord, "stage" | "grade" | "subject" | "volume"> {
  const out = { stage: "", grade: "", subject: "", volume: "" }
  const range = title.match(/([一二三四五六七八九])至([一二三四五六七八九])年级/)
  if (range) {
    out.grade = `${range[1]}至${range[2]}年级`
    out.stage = CN_NUM[range[1]] >= 7 ? "初中" : "小学"
  } else {
    const single = title.match(/([一二三四五六七八九])年级/)
    if (single) {
      out.grade = `${single[1]}年级`
      out.stage = CN_NUM[single[1]] >= 7 ? "初中" : "小学"
    }
  }
  for (const s of SUBJECT_WORDS) {
    if (title.includes(s)) {
      out.subject = s
      break
    }
  }
  if (title.includes("全一册")) out.volume = "全一册"
  else if (title.includes("上册")) out.volume = "上册"
  else if (title.includes("下册")) out.volume = "下册"
  return out
}

function extractAssets(b: RawBook): { thumb?: string; slides?: string; slide_count?: number } {
  const cp = b.custom_properties
  if (!cp) return {}
  const out: { thumb?: string; slides?: string; slide_count?: number } = {}
  const thumb = cp.thumbnails?.find(Boolean)
  if (thumb) out.thumb = thumb.split("?")[0]
  const slides = Object.values(cp.preview ?? {}).filter(Boolean)
  const first = slides[0]
  if (first) {
    const m = first.match(/^https:\/\/r\d-ndr\.ykt\.cbern\.com\.cn\/(.+\/transcode\/image)\/\d+\.jpg$/)
    if (m) {
      out.slides = m[1]
      out.slide_count = slides.length
    }
  }
  return out
}

function formatUtcMinute(d = new Date()): string {
  return d.toISOString().replace("T", " ").slice(0, 16)
}

export async function syncCatalogOnEdge(
  env: CloudflareEnv,
  force = false,
): Promise<EdgeSyncResult> {
  const started = Date.now()
  if (!env.CATALOG_KV) {
    return { ok: true, skipped: "no-kv", durationMs: Date.now() - started }
  }

  try {
    const prevState = (await env.CATALOG_KV.get<EdgeSyncState>(KV_SYNC_STATE_KEY, "json")) ?? {}
    const dvRes = await fetchJsonRetry(DATA_VERSION_URL, 2, 15_000, { noStore: true })
    if (!dvRes) throw new Error("upstream data_version unreachable")

    const upstreamEtag = dvRes.headers.get("etag") ?? dvRes.headers.get("last-modified") ?? ""
    if (!force && upstreamEtag && prevState.etag === upstreamEtag) {
      await env.CATALOG_KV.put(
        KV_SYNC_STATE_KEY,
        JSON.stringify({ ...prevState, checkedAt: new Date().toISOString() }),
      )
      return {
        ok: true,
        skipped: "unchanged",
        etag: upstreamEtag,
        total: prevState.total,
        durationMs: Date.now() - started,
      }
    }

    const dv = (await dvRes.json()) as { urls?: string }
    const shardUrls = (dv.urls ?? "")
      .split(",")
      .map((u) => u.trim())
      .filter(Boolean)
    if (shardUrls.length === 0) throw new Error("empty shard urls")

    const tagsRes = await fetchJsonRetry(TAGS_URL, 3, 20_000)
    if (!tagsRes) throw new Error("upstream tag tree unreachable")
    const tagsJson = (await tagsRes.json()) as { hierarchies?: RawTagNode[] }
    if (!tagsJson.hierarchies) throw new Error("invalid tag tree")
    const tagInfo = flattenTags(tagsJson.hierarchies)

    const books: BookRecord[] = []
    const seen = new Set<string>()

    for (const shardUrl of shardUrls) {
      const partRes = await fetchJsonRetry(shardUrl, 2, 25_000)
      if (!partRes) continue
      const part = (await partRes.json()) as RawBook[]
      if (!Array.isArray(part)) continue

      for (const b of part) {
        if (!b?.id || seen.has(b.id)) continue
        seen.add(b.id)

        const tagged = !!b.tag_paths?.length
        const title = (b.global_title?.["zh-CN"] || b.title || b.name || "").trim()
        const isTeacher = /教师用书|教师教学用书/.test(title)
        const isThematic = b.resource_type_code_name === "专题课"

        const rec: BookRecord = {
          id: b.id,
          title,
          stage: "",
          grade: "",
          subject: "",
          version: "",
          volume: "",
          revised: title.includes("2022年版课程标准修订") || title.includes("2022年版课程标准"),
        }

        if (tagged) {
          for (const tid of b.tag_paths![0].split("/")) {
            const meta = tagInfo.get(tid)
            if (!meta) continue
            const field = DIM_NAMES[meta.dim]
            if (field && !rec[field]) rec[field] = meta.name
          }
          if (!rec.version) {
            for (const t of b.tag_list ?? []) {
              if (t.tag_dimension_id === "zxxbb" && t.tag_name) {
                rec.version = t.tag_name
                break
              }
            }
          }
        } else {
          Object.assign(rec, parseTitleMeta(title))
          Object.assign(rec, extractAssets(b))
        }

        const resType: ResType = tagged
          ? isThematic
            ? "thematic"
            : isTeacher
              ? "teacher"
              : "student"
          : isTeacher
            ? "teacher"
            : "resource"
        rec.res_type = resType

        if (resType !== "student") {
          const assets = extractAssets(b)
          if (!rec.thumb && assets.thumb) rec.thumb = assets.thumb
          if (!rec.slides && assets.slides) {
            rec.slides = assets.slides
            rec.slide_count = assets.slide_count
          }
        }

        books.push(normalizeBookRecord(rec))
      }
    }

    // 防半残数据保护：若新目录比现有目录骤减超过一半，拒绝覆盖
    const existing = await loadEdgeCatalog(env)
    if (existing.catalog.total > 100 && books.length < existing.catalog.total * 0.5) {
      throw new Error(`incomplete upstream catalog (${books.length} vs ${existing.catalog.total})`)
    }

    const updatedCatalog: CatalogFile = {
      updated: formatUtcMinute(),
      total: books.length,
      books,
    }
    const revised = books.filter((b) => b.revised).length

    await env.CATALOG_KV.put(KV_CATALOG_KEY, JSON.stringify(updatedCatalog))
    await env.CATALOG_KV.put(
      KV_SYNC_STATE_KEY,
      JSON.stringify({
        etag: upstreamEtag,
        checkedAt: new Date().toISOString(),
        updatedAt: updatedCatalog.updated,
        total: books.length,
      } satisfies EdgeSyncState),
    )
    primeCatalogMemory(updatedCatalog, "kv")

    return {
      ok: true,
      total: books.length,
      revised,
      etag: upstreamEtag,
      durationMs: Date.now() - started,
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    try {
      const prev = (await env.CATALOG_KV.get<EdgeSyncState>(KV_SYNC_STATE_KEY, "json")) ?? {}
      await env.CATALOG_KV.put(
        KV_SYNC_STATE_KEY,
        JSON.stringify({ ...prev, checkedAt: new Date().toISOString(), lastError: error }),
      )
    } catch {
      // 忽略
    }
    return { ok: false, error, durationMs: Date.now() - started }
  }
}
