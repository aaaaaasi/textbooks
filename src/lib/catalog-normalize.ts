import type { ResType } from "./res-type"

export interface NormalizableBook {
  id: string
  title: string
  stage: string
  grade: string
  subject: string
  version: string
  volume: string
  revised?: boolean
  res_type?: ResType
  container?: string | null
  thumb?: string
  slides?: string
  slide_count?: number
}

const ARABIC_TO_CN: Record<string, string> = {
  "1": "一",
  "2": "二",
  "3": "三",
  "4": "四",
  "5": "五",
  "6": "六",
  "7": "七",
  "8": "八",
  "9": "九",
  "10": "十",
  "11": "十一",
  "12": "十二",
}

const CN_NUM_ORDER: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
  十一: 11,
  十二: 12,
}

/** 清理书名前缀（课标修订说明、义务教育/普通高中教科书统一前缀），用于卡片展示与排序 */
export function cleanBookTitle(title: string): string {
  return (
    title
      .replace(/^[（(]根据\s*2022\s*年版课程标准修订[）)]\s*/, "")
      .replace(/^(?:义务教育教科书|义务教育实验教科书|普通高中教科书)\s*[·•・.]?\s*/, "")
      .trim() || title
  )
}

/**
 * 从教材标题中提取标准化的册次信息：
 * 修复上游标签树缺失「下册」（939 本）与高中「必修/选择性必修」（516 本）册次的问题。
 */
export function inferVolumeFromTitle(title: string, stage = ""): string {
  const t = title.trim()
  if (!t) return ""

  // 1. 高中 必修 / 选择性必修 / 选修 系列（含数字册号与中文册号）
  const hsMatch = t.match(
    /(选择性必修|必修|选修)\s*(第[一二三四五六七八九十]+册|[上中下]册|全一册|1[0-2]|[1-9])(?![0-9])/,
  )
  if (hsMatch) {
    const prefix = hsMatch[1]
    const rawSub = hsMatch[2]
    if (/^\d+$/.test(rawSub)) {
      const cn = ARABIC_TO_CN[rawSub]
      return cn ? `${prefix}第${cn}册` : `${prefix}${rawSub}`
    }
    return `${prefix}${rawSub}`
  }

  if (stage === "高中" || t.includes("普通高中教科书")) {
    if (t.includes("选择性必修")) {
      if (/[（(]上(?:册)?[）)]/.test(t)) return "选择性必修上册"
      if (/[（(]中(?:册)?[）)]/.test(t)) return "选择性必修中册"
      if (/[（(]下(?:册)?[）)]/.test(t)) return "选择性必修下册"
      return "选择性必修"
    }
    if (t.includes("必修")) {
      if (/[（(]上(?:册)?[）)]/.test(t)) return "必修上册"
      if (/[（(]下(?:册)?[）)]/.test(t)) return "必修下册"
      return "必修"
    }
  }

  // 2. 常规册次（全一册、上/中/下册、第N册）
  const stdMatch = t.match(/(全一册|上册|中册|下册|第[一二三四五六七八九十]+册)/)
  if (stdMatch) return stdMatch[1]

  return ""
}

/** 归一化现有册次字符串（如 "必修 第一册" → "必修第一册"，"选择性必修1" → "选择性必修第一册"） */
export function normalizeVolumeLabel(volume: string, title = "", stage = ""): string {
  const cleaned = volume.replace(/\s+/g, "").trim()
  const inferred = inferVolumeFromTitle(title, stage)

  // 高中教材若原册次为空或仅标了宽泛的「上册/第一册」，优先采用带「必修/选择性必修」的精确册次
  if (
    inferred &&
    (!cleaned ||
      ((stage === "高中" || title.includes("普通高中教科书")) &&
        /^(?:选择性必修|必修|选修)/.test(inferred) &&
        !/^(?:选择性必修|必修|选修)/.test(cleaned)))
  ) {
    return inferred
  }

  if (!cleaned) return inferred

  const numMatch = cleaned.match(/^(选择性必修|必修|选修)(1[0-2]|[1-9])$/)
  if (numMatch) {
    const cn = ARABIC_TO_CN[numMatch[2]]
    return cn ? `${numMatch[1]}第${cn}册` : cleaned
  }
  return cleaned
}

/** 自然册次排序权重：上册→中册→下册→全一册→第一..六册→必修→选择性必修 */
export function volumeRank(vol: string): number {
  if (!vol) return 999
  const fixed: Record<string, number> = {
    上册: 1,
    中册: 2,
    下册: 3,
    全一册: 4,
  }
  if (fixed[vol] !== undefined) return fixed[vol]

  const ordMatch = vol.match(/^第([一二三四五六七八九十]+)册$/)
  if (ordMatch) return 10 + (CN_NUM_ORDER[ordMatch[1]] ?? 20)

  const hsSubRank = (sub: string): number => {
    if (!sub) return 0
    if (sub === "上册") return 1
    if (sub === "中册") return 2
    if (sub === "下册") return 3
    if (sub === "全一册") return 4
    const m = sub.match(/^第([一二三四五六七八九十]+)册$/)
    if (m) return 5 + (CN_NUM_ORDER[m[1]] ?? 20)
    return 30
  }

  if (vol.startsWith("必修")) return 40 + hsSubRank(vol.slice(2))
  if (vol.startsWith("选择性必修")) return 70 + hsSubRank(vol.slice(5))
  if (vol.startsWith("选修")) return 100 + hsSubRank(vol.slice(2))
  return 200
}

/** 标准化单条教材目录记录（幂等、无损） */
export function normalizeBookRecord<T extends NormalizableBook>(rec: T): T {
  const volume = normalizeVolumeLabel(rec.volume ?? "", rec.title ?? "", rec.stage ?? "")
  let stage = rec.stage ?? ""
  if (!stage && rec.title?.includes("普通高中")) {
    stage = "高中"
  } else if (!stage && /(?:盲校|聋校|培智学校)/.test(rec.title ?? "")) {
    stage = "特殊教育"
  }
  if (volume === rec.volume && stage === rec.stage) return rec
  return { ...rec, stage, volume }
}
