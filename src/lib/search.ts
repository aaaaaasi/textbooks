// 智能教材检索引擎（浏览器 / Cloudflare Workers / Node.js 全平台通用，零外部依赖）：
// - 中文无空格复合词切分（「九年级物理」「人教版八上数学」「外研版七下英语」）
// - 学制/年级/册次/版别/学科口语别名归一（「初三→九年级」「八上→八年级+上册」「道法→道德与法治」「部编版→统编版」「选必一→选择性必修第一册」「高一→高中必修」）
// - 中英跨语言检索（「Grade 9 Physics」「Senior High Math」「Compulsory 1」）
// - 全拼与拼音首字母检索（「wuli」「jiunianjiwuli」「jnjwl」「rjb」）
// - 同音错别字与英文拼写纠错（「北师大板→北师大版」「物里→物理」「phisics→physics」）
// - 多信号相关性排序（字段命中权重 + 学生教材优先 + 2022 新课标优先 + 主流版别加权）

import { cleanBookTitle, normalizeVolumeLabel, volumeRank } from "./catalog-normalize"
import { isPinyinSyllable, toPinyin } from "./pinyin"
import { resTypeOf, type ResType } from "./res-type"

export interface SearchableBook {
  id: string
  title: string
  stage: string
  grade: string
  subject: string
  version: string
  volume: string
  revised: boolean
  res_type?: ResType
  thumb?: string
  slides?: string
  slide_count?: number
}

export interface SearchFilters {
  stage?: string
  type?: string
  subject?: string
  grade?: string
  volume?: string
  version?: string
  revisedOnly?: boolean
}

export interface SearchOutput<T extends SearchableBook> {
  items: T[]
  /** 若触发了拼写/同音纠错，返回纠错后的可读提示词 */
  correctedQuery: string | null
  /** 是否触发了放宽匹配（部分词命中） */
  relaxed: boolean
  /** 用于标题高亮的词元列表 */
  highlightTerms: string[]
}

interface QueryGroup {
  /** 原始词元（用于高亮或纠错展示） */
  raw: string
  /** 任一候选命中即视为该组通过 */
  candidates: string[]
  /** 特殊意图标记 */
  intent?: "revised" | "hs_compulsory" | "hs_elective" | "type_teacher" | "type_resource" | "type_thematic"
  /** 是否纯拉丁字母/数字（可走拼音与首字母通道） */
  isLatin: boolean
  /** 音节边界精确拼音模式（如 "|wu|li|"），避免跨音节误匹配 */
  syllableKey?: string
}

interface IndexedBook<T extends SearchableBook> {
  book: T
  cleanTitle: string
  titleLower: string
  cleanTitleLower: string
  subjectLower: string
  gradeLower: string
  stageLower: string
  versionLower: string
  volumeLower: string
  resType: ResType
  combinedText: string
  pyFull: string
  pyAlt: string
  pySyllables: string
  pyAltSyllables: string
  pyInitials: string
  pyAltInitials: string
  subjectPy: string
  versionPy: string
}

const STAGE_RANK: Record<string, number> = {
  小学: 1,
  "小学（五•四学制）": 2,
  初中: 3,
  "初中（五•四学制）": 4,
  高中: 5,
  特殊教育: 6,
}

const GRADE_ORDER = [
  "一年级",
  "一至二年级",
  "二年级",
  "三年级",
  "三至四年级",
  "四年级",
  "五年级",
  "五至六年级",
  "六年级",
  "七年级",
  "七至九年级",
  "八年级",
  "九年级",
  "高一年级",
  "高一",
  "高二年级",
  "高二",
  "高三年级",
  "高三",
]

export function gradeOrderOf(g: string): number {
  const idx = GRADE_ORDER.indexOf(g)
  return idx === -1 ? 50 : idx
}

export function stageOrderOf(s: string): number {
  return STAGE_RANK[s] ?? 9
}

export function stageMatchesTab(stageField: string, tab: string): boolean {
  if (!tab || tab === "全部" || tab === "all") return true
  if (tab === "特殊教育") return stageField === "特殊教育"
  return stageField.startsWith(tab)
}

const CN_DIGIT_MAP: Record<string, string> = {
  "1": "一",
  "2": "二",
  "3": "三",
  "4": "四",
  "5": "五",
  "6": "六",
  "7": "七",
  "8": "八",
  "9": "九",
}

// 英文长短语预先归并为规范中文词（空白包裹防粘连）
const EN_PHRASE_RULES: [RegExp, string][] = [
  [/\bphysical\s+education\b/g, " 体育与健康 "],
  [/\binformation\s+technology\b/g, " 信息科技 "],
  [/\bgeneral\s+technology\b/g, " 通用技术 "],
  [/\bmoral(?:ity)?\s*(?:and|&)?\s*(?:rule\s+of\s+)?law\b/g, " 道德与法治 "],
  [/\bfine\s+arts?\b/g, " 美术 "],
  [/\bmental\s+health\b/g, " 心理健康 "],
  [/\bspecial\s+ed(?:ucation)?\.?\b/g, " 特殊教育 "],
  [/\bprimary\s+school\b/g, " 小学 "],
  [/\belementary\s+school\b/g, " 小学 "],
  [/\bjunior\s+high(?:\s+school)?\b/g, " 初中 "],
  [/\bmiddle\s+school\b/g, " 初中 "],
  [/\bsenior\s+high(?:\s+school)?\b/g, " 高中 "],
  [/\bhigh\s+school\b/g, " 高中 "],
  [/\belective\s+compulsory\s*([1-9]|1[0-2])\b/g, " 选择性必修$1 "],
  [/\bcompulsory\s*([1-6])\b/g, " 必修$1 "],
  [/\b(?:grade|gr\.?|g)\s*(9|nine)\b/g, " 九年级 "],
  [/\b(?:grade|gr\.?|g)\s*(8|eight)\b/g, " 八年级 "],
  [/\b(?:grade|gr\.?|g)\s*(7|seven)\b/g, " 七年级 "],
  [/\b(?:grade|gr\.?|g)\s*(6|six)\b/g, " 六年级 "],
  [/\b(?:grade|gr\.?|g)\s*(5|five)\b/g, " 五年级 "],
  [/\b(?:grade|gr\.?|g)\s*(4|four)\b/g, " 四年级 "],
  [/\b(?:grade|gr\.?|g)\s*(3|three)\b/g, " 三年级 "],
  [/\b(?:grade|gr\.?|g)\s*(2|two)\b/g, " 二年级 "],
  [/\b(?:grade|gr\.?|g)\s*(1|one)\b/g, " 一年级 "],
  [/\bsenior\s*(1|one)\b/g, " 高一 "],
  [/\bsenior\s*(2|two)\b/g, " 高二 "],
  [/\bsenior\s*(3|three)\b/g, " 高三 "],
  [/\bvol(?:ume)?\.?\s*(1|one|i)\b/g, " 上册 "],
  [/\bvol(?:ume)?\.?\s*(2|two|ii)\b/g, " 下册 "],
]

// 英文单词 → 中文候选
const EN_WORD_SYNONYMS: Record<string, string[]> = {
  chinese: ["语文", "生活语文"],
  mandarin: ["语文"],
  math: ["数学", "生活数学"],
  maths: ["数学", "生活数学"],
  mathematics: ["数学", "生活数学"],
  english: ["英语"],
  physics: ["物理"],
  chemistry: ["化学"],
  biology: ["生物学", "生物"],
  bio: ["生物学", "生物"],
  history: ["历史", "中国历史", "世界历史"],
  geography: ["地理", "地理图册"],
  geo: ["地理", "地理图册"],
  politics: ["道德与法治", "思想政治"],
  civics: ["道德与法治", "思想政治"],
  science: ["科学"],
  music: ["音乐", "艺术·音乐"],
  art: ["美术", "艺术", "艺术·美术"],
  arts: ["美术", "艺术", "艺术·美术"],
  dance: ["舞蹈", "艺术·舞蹈"],
  drama: ["戏剧"],
  pe: ["体育与健康"],
  sports: ["体育与健康"],
  it: ["信息科技", "信息技术"],
  computer: ["信息科技", "信息技术"],
  ai: ["人工智能"],
  japanese: ["日语"],
  russian: ["俄语"],
  french: ["法语"],
  german: ["德语"],
  spanish: ["西班牙语"],
  labor: ["劳动"],
  calligraphy: ["书法", "写字"],
  handwriting: ["写字", "书法"],
  primary: ["小学"],
  junior: ["初中"],
  senior: ["高中"],
  teacher: ["教师用书"],
  pep: ["（pep）", "pep", "人教版（主编：吴欣）"],
}

// 中文领域词典（按最长优先切分无空格复合词，并映射同义词组）
interface LexiconEntry {
  term: string
  groups: Omit<QueryGroup, "isLatin">[]
}

function buildLexicon(): LexiconEntry[] {
  const entries: LexiconEntry[] = []
  const add = (term: string, candidates: string[], intent?: QueryGroup["intent"]) => {
    entries.push({ term, groups: [{ raw: term, candidates, intent }] })
  }
  const addMulti = (term: string, groups: Omit<QueryGroup, "isLatin">[]) => {
    entries.push({ term, groups })
  }

  // 1. 年级 + 册次连写简称（如「八上」「七下」「九全」「初三下」「初二上」）
  const cnGrades: [string, string][] = [
    ["一", "一年级"],
    ["二", "二年级"],
    ["三", "三年级"],
    ["四", "四年级"],
    ["五", "五年级"],
    ["六", "六年级"],
    ["七", "七年级"],
    ["八", "八年级"],
    ["九", "九年级"],
  ]
  for (const [shortG, fullG] of cnGrades) {
    addMulti(`${shortG}上册`, [
      { raw: fullG, candidates: [fullG] },
      { raw: "上册", candidates: ["上册"] },
    ])
    addMulti(`${shortG}下册`, [
      { raw: fullG, candidates: [fullG] },
      { raw: "下册", candidates: ["下册"] },
    ])
    addMulti(`${shortG}上`, [
      { raw: fullG, candidates: [fullG] },
      { raw: "上册", candidates: ["上册"] },
    ])
    addMulti(`${shortG}下`, [
      { raw: fullG, candidates: [fullG] },
      { raw: "下册", candidates: ["下册"] },
    ])
    addMulti(`${shortG}全`, [
      { raw: fullG, candidates: [fullG] },
      { raw: "全一册", candidates: ["全一册"] },
    ])
  }

  const jrMap: [string, string][] = [
    ["初一", "七年级"],
    ["初二", "八年级"],
    ["初三", "九年级"],
    ["小一", "一年级"],
    ["小二", "二年级"],
    ["小三", "三年级"],
    ["小四", "四年级"],
    ["小五", "五年级"],
    ["小六", "六年级"],
  ]
  for (const [alias, fullG] of jrMap) {
    add(alias, [fullG])
    addMulti(`${alias}上册`, [
      { raw: fullG, candidates: [fullG] },
      { raw: "上册", candidates: ["上册"] },
    ])
    addMulti(`${alias}下册`, [
      { raw: fullG, candidates: [fullG] },
      { raw: "下册", candidates: ["下册"] },
    ])
    addMulti(`${alias}上`, [
      { raw: fullG, candidates: [fullG] },
      { raw: "上册", candidates: ["上册"] },
    ])
    addMulti(`${alias}下`, [
      { raw: fullG, candidates: [fullG] },
      { raw: "下册", candidates: ["下册"] },
    ])
    addMulti(`${alias}全`, [
      { raw: fullG, candidates: [fullG] },
      { raw: "全一册", candidates: ["全一册"] },
    ])
  }

  // 标准年级与跨年级
  for (const [, fullG] of cnGrades) add(fullG, [fullG])
  add("一至二年级", ["一至二年级", "一年级", "二年级"])
  add("三至四年级", ["三至四年级", "三年级", "四年级"])
  add("五至六年级", ["五至六年级", "五年级", "六年级"])
  add("七至九年级", ["七至九年级", "七年级", "八年级", "九年级"])

  // 高中年级（高中教材多数无 grade 字段，高一对应必修，高二/高三对应选择性必修）
  add("高一年级", ["高一年级", "高一"], "hs_compulsory")
  add("高一", ["高一年级", "高一"], "hs_compulsory")
  add("高二年级", ["高二年级", "高二"], "hs_elective")
  add("高二", ["高二年级", "高二"], "hs_elective")
  add("高三年级", ["高三年级", "高三"], "hs_elective")
  add("高三", ["高三年级", "高三"], "hs_elective")

  // 2. 高中必修 / 选择性必修册次与简称
  const hsNums: [string, string][] = [
    ["1", "一"],
    ["2", "二"],
    ["3", "三"],
    ["4", "四"],
    ["5", "五"],
    ["6", "六"],
    ["7", "七"],
    ["8", "八"],
    ["9", "九"],
    ["10", "十"],
    ["11", "十一"],
  ]
  for (const [arab, cn] of hsNums) {
    const elecCands =
      arab === "1"
        ? [`选择性必修第${cn}册`, `选择性必修${arab}`, "选择性必修上册"]
        : arab === "2"
          ? [`选择性必修第${cn}册`, `选择性必修${arab}`, "选择性必修中册", "选择性必修下册"]
          : [`选择性必修第${cn}册`, `选择性必修${arab}`]
    add(`选择性必修第${cn}册`, elecCands)
    add(`选择性必修${cn}`, elecCands)
    add(`选择性必修${arab}`, elecCands)
    add(`选必第${cn}册`, elecCands)
    add(`选必${cn}`, elecCands)
    add(`选必${arab}`, elecCands)

    if (Number(arab) <= 6) {
      const compCands =
        arab === "1"
          ? [`必修第${cn}册`, `必修${arab}`, "必修上册"]
          : arab === "2"
            ? [`必修第${cn}册`, `必修${arab}`, "必修下册"]
            : [`必修第${cn}册`, `必修${arab}`]
      add(`必修第${cn}册`, compCands)
      add(`必修${cn}`, compCands)
      add(`必修${arab}`, compCands)
    }
  }
  add("选择性必修上册", ["选择性必修上册", "选择性必修第一册", "选择性必修（上）"])
  add("选择性必修中册", ["选择性必修中册", "选择性必修第二册"])
  add("选择性必修下册", ["选择性必修下册", "选择性必修（下）"])
  add("选择性必修", ["选择性必修"])
  add("选必上", ["选择性必修上册", "选择性必修第一册"])
  add("选必中", ["选择性必修中册"])
  add("选必下", ["选择性必修下册"])
  add("选必", ["选择性必修"])
  add("必修上册", ["必修上册", "必修第一册", "必修（上）"])
  add("必修下册", ["必修下册", "必修第二册", "必修（下）"])
  add("必修上", ["必修上册", "必修第一册"])
  add("必修下", ["必修下册", "必修第二册"])
  add("高中必修", ["必修"], "hs_compulsory")
  add("必修", ["必修"])

  // 常规册次
  for (const v of ["全一册", "上册", "中册", "下册", "第一册", "第二册", "第三册", "第四册", "第五册", "第六册"]) {
    add(v, [v])
  }

  // 3. 学段与学制
  add("五四学制", ["五•四学制", "五四学制"])
  add("五四制", ["五•四学制", "五四学制"])
  add("特殊教育", ["特殊教育"])
  add("特教", ["特殊教育"])
  add("盲校", ["盲校", "特殊教育"])
  add("聋校", ["聋校", "特殊教育"])
  add("培智", ["培智", "生活语文", "生活数学", "生活适应", "特殊教育"])
  add("小学", ["小学"])
  add("初中", ["初中"])
  add("高中", ["高中"])

  // 4. 学科与常见简称
  const subjectAliases: [string, string[]][] = [
    ["道德与法治", ["道德与法治"]],
    ["道法", ["道德与法治"]],
    ["思想政治", ["思想政治", "道德与法治"]],
    ["思政", ["思想政治", "道德与法治"]],
    ["政治", ["思想政治", "道德与法治"]],
    ["品德", ["道德与法治"]],
    ["体育与健康", ["体育与健康"]],
    ["体育", ["体育与健康"]],
    ["信息科技", ["信息科技", "信息技术"]],
    ["信息技术", ["信息技术", "信息科技"]],
    ["计算机", ["信息科技", "信息技术"]],
    ["通用技术", ["通用技术"]],
    ["通技", ["通用技术"]],
    ["心理健康", ["心理健康"]],
    ["生物学", ["生物学", "生物"]],
    ["生物", ["生物学", "生物"]],
    ["地理图册", ["地理图册"]],
    ["中国历史", ["中国历史", "历史"]],
    ["世界历史", ["世界历史", "历史"]],
    ["书法练习指导", ["书法练习指导", "书法"]],
    ["书法", ["书法", "写字"]],
    ["写字", ["写字", "书法"]],
    ["生活语文", ["生活语文"]],
    ["生活数学", ["生活数学"]],
    ["生活适应", ["生活适应"]],
    ["沟通与交往", ["沟通与交往"]],
    ["西班牙语", ["西班牙语"]],
    ["人工智能", ["人工智能"]],
    ["语文", ["语文"]],
    ["数学", ["数学"]],
    ["英语", ["英语"]],
    ["外语", ["英语", "日语", "俄语", "法语", "德语", "西班牙语"]],
    ["物理", ["物理"]],
    ["化学", ["化学"]],
    ["历史", ["历史"]],
    ["地理", ["地理"]],
    ["科学", ["科学"]],
    ["音乐", ["音乐"]],
    ["美术", ["美术"]],
    ["艺术", ["艺术", "美术", "音乐"]],
    ["舞蹈", ["舞蹈"]],
    ["戏剧", ["戏剧"]],
    ["影视", ["影视"]],
    ["劳动", ["劳动"]],
    ["美工", ["美工"]],
    ["律动", ["律动"]],
    ["日语", ["日语"]],
    ["俄语", ["俄语"]],
    ["法语", ["法语"]],
    ["德语", ["德语"]],
  ]
  for (const [term, cands] of subjectAliases) add(term, cands)

  // 5. 版别 / 出版社简称归一
  const versionAliases: [string, string[]][] = [
    ["统编版", ["统编版"]],
    ["统编", ["统编版"]],
    ["部编版", ["统编版", "人教版"]],
    ["部编", ["统编版", "人教版"]],
    ["人教a版", ["人教a版", "（a版）"]],
    ["人教b版", ["人教版（b版）", "（b版）"]],
    ["人教鄂教版", ["人教鄂教版"]],
    ["人教中图版", ["人教中图版"]],
    ["人教大同版", ["人教大同版"]],
    ["人教版", ["人教版", "人教a版", "统编版"]],
    ["人教", ["人教版", "人教a版", "统编版"]],
    ["人美版", ["人美版"]],
    ["人音版", ["人音版"]],
    ["北师大版", ["北师大版"]],
    ["北师版", ["北师大版"]],
    ["北师大", ["北师大版"]],
    ["北师", ["北师大版"]],
    ["外研社版", ["外研社版", "教科外研社版"]],
    ["外研版", ["外研社版", "教科外研社版"]],
    ["外研社", ["外研社版", "教科外研社版"]],
    ["外研", ["外研社版", "教科外研社版"]],
    ["华东师大版", ["华东师大版"]],
    ["华中师大版", ["华中师大版"]],
    ["华师大版", ["华东师大版", "华中师大版"]],
    ["华师版", ["华东师大版", "华中师大版"]],
    ["沪科技粤教版", ["沪科技粤教版"]],
    ["沪科技版", ["沪科技版", "沪科技粤教版"]],
    ["沪科教版", ["沪科教版"]],
    ["沪科版", ["沪科技版", "沪科教版", "沪科技粤教版"]],
    ["沪科", ["沪科技版", "沪科教版", "沪科技粤教版"]],
    ["沪外教版", ["沪外教版", "粤教沪外教版"]],
    ["沪教版", ["沪教版", "沪外教版"]],
    ["沪教", ["沪教版", "沪外教版"]],
    ["苏教版", ["苏教版"]],
    ["苏教", ["苏教版"]],
    ["苏科版", ["苏科版"]],
    ["苏少版", ["苏少版"]],
    ["浙教版", ["浙教版"]],
    ["浙教", ["浙教版"]],
    ["浙科版", ["浙科版"]],
    ["湘教版", ["湘教版", "鲁教湘教版"]],
    ["湘教", ["湘教版", "鲁教湘教版"]],
    ["湘少版", ["湘少版"]],
    ["湘科版", ["湘科版"]],
    ["湘美版", ["湘美版"]],
    ["湘文艺版", ["湘文艺版"]],
    ["鲁教湘教版", ["鲁教湘教版"]],
    ["鲁教版", ["鲁教版", "鲁教湘教版"]],
    ["鲁教", ["鲁教版", "鲁教湘教版"]],
    ["鲁科版", ["鲁科版"]],
    ["鲁美版", ["鲁美版"]],
    ["冀教版", ["冀教版"]],
    ["冀教", ["冀教版"]],
    ["冀人版", ["冀人版"]],
    ["冀少版", ["冀少版"]],
    ["粤教版", ["粤教版", "粤教科技版", "粤教粤科版", "粤教花城版"]],
    ["粤教", ["粤教版", "粤教科技版", "粤教粤科版", "粤教花城版"]],
    ["青岛版", ["青岛版"]],
    ["青岛", ["青岛版"]],
    ["北京版", ["北京版"]],
    ["译林版", ["译林版"]],
    ["译林", ["译林版"]],
    ["科普版", ["科普版"]],
    ["科学社版", ["科学社版"]],
    ["教科版", ["教科版"]],
    ["川教版", ["川教版"]],
    ["闽教版", ["闽教版"]],
    ["陕旅版", ["陕旅版"]],
    ["重庆大学版", ["重庆大学版"]],
    ["重大版", ["重庆大学版"]],
    ["清华大学版", ["清华大学版"]],
    ["清华版", ["清华大学版"]],
    ["商务星球版", ["商务星球版"]],
    ["星球版", ["商务星球版"]],
    ["中图版", ["中图版", "中图中华地图版", "中华中图版"]],
    ["中图", ["中图版", "中图中华地图版", "中华中图版"]],
    ["西南大学版", ["西南大学版"]],
    ["西师版", ["西南大学版"]],
    ["辽宁师大版", ["辽宁师大版"]],
    ["辽师版", ["辽宁师大版"]],
    ["接力社版", ["接力社版"]],
    ["接力版", ["接力社版"]],
    ["大象社版", ["大象社版"]],
    ["大象版", ["大象社版"]],
    ["鄂教版", ["鄂教版", "人教鄂教版"]],
    ["晋教版", ["晋教版"]],
    ["桂教版", ["桂教版"]],
    ["豫科版", ["豫科版"]],
    ["济南版", ["济南版"]],
  ]
  for (const [term, cands] of versionAliases) add(term, cands)

  // 6. 新课标 / 资源类型意图词
  add("2022修订版", ["2022"], "revised")
  add("2022修订", ["2022"], "revised")
  add("2022课标", ["2022"], "revised")
  add("2022版", ["2022"], "revised")
  add("新课标", ["2022"], "revised")
  add("修订版", ["2022"], "revised")
  add("新版", ["2022"], "revised")
  add("教师教学用书", ["教师用书", "教师教学用书"], "type_teacher")
  add("教师用书", ["教师用书", "教师教学用书"], "type_teacher")
  add("教参", ["教师用书", "教师教学用书"], "type_teacher")
  add("教学指南", ["教学指南", "指南"], "type_resource")
  add("课件", ["课件"], "type_resource")
  add("专题课", ["专题"], "type_thematic")

  // 按词长降序排列，确保最长前缀优先匹配（如「选择性必修第一册」先于「必修」与「第一册」）
  entries.sort((a, b) => b.term.length - a.term.length)
  return entries
}

const LEXICON = buildLexicon()

interface PinyinLexiconEntry {
  py: string
  term: string
  groups: Omit<QueryGroup, "isLatin">[]
}

/** 拼音词典（供 wu'li / wu li / jiunianjiwuli / renjiaoban 等拼音输入直达规范中文词元与高亮） */
const PINYIN_LEXICON: PinyinLexiconEntry[] = (() => {
  const byPy = new Map<string, PinyinLexiconEntry>()
  for (const entry of LEXICON) {
    // 跳过含数字或过短别名，保留 2 字及以上规范词条
    if (entry.term.length < 2 || /[0-9a-z]/i.test(entry.term)) continue
    const py = toPinyin(entry.term).full
    if (!py || py.length < 4 || EN_WORD_SYNONYMS[py]) continue
    const existing = byPy.get(py)
    // 同音冲突时优先更规范/词长更短的标准词（如「物理」优先于偏僻简称）
    if (!existing || entry.term.length < existing.term.length) {
      byPy.set(py, { py, term: entry.term, groups: entry.groups })
    }
  }
  return [...byPy.values()].sort((a, b) => b.py.length - a.py.length)
})()

/** 将一段纯拉丁拼音串按最长前缀完整切分为拼音词典词元组；若无法完全覆盖则返回 null */
function matchFullPinyinLexicon(latin: string): QueryGroup[] | null {
  if (!latin || latin.length < 4 || EN_WORD_SYNONYMS[latin]) return null
  const out: QueryGroup[] = []
  let i = 0
  while (i < latin.length) {
    let hit: PinyinLexiconEntry | null = null
    for (const entry of PINYIN_LEXICON) {
      if (latin.startsWith(entry.py, i)) {
        hit = entry
        break
      }
    }
    if (!hit) return null
    for (const g of hit.groups) {
      out.push({ ...g, isLatin: false })
    }
    i += hit.py.length
  }
  return out.length > 0 ? out : null
}

/** 归一化用户输入（大小写、全半角、拼音隔音符、阿拉伯年级数字等） */
function normalizeRawQuery(q: string): string {
  let s = q
    .normalize("NFKC")
    .toLowerCase()
    // 英文所有格 teacher's → teacher
    .replace(/\b([a-z]+)['’]s\b/g, "$1")

  // 汉语拼音隔音符（如 wu'li / xi'an / shu'xue / jiu'nian'ji）保留音节结构标记，不按空白拆碎
  let prev = ""
  while (s !== prev) {
    prev = s
    s = s.replace(/([a-z])['’]+([a-z])/g, "$1'$2")
  }

  s = s.replace(/[·•・\-_/\\，,。；;：:！!？?（）()【】[\]「」『』"“”]+/g, " ")
  // 孤立单引号（不在两个字母之间）转为空白
  s = s.replace(/(?<![a-z])['’]+|['’]+(?![a-z])/g, " ")

  // 常见输入法同音笔误归一：「人教板 / 北师大板 / 外研板 / 部编板」→「…版」
  s = s.replace(/(统编|部编|人教|北师大?|外研社?|沪科教?|沪教|苏教|苏科|浙教|浙科|湘教|鲁教|鲁科|冀教|粤教|青岛|译林|科普|教科|中图)板/g, "$1版")

  // 阿拉伯数字年级归一：9年级 → 九年级，7-9年级 → 七至九年级
  s = s.replace(/([1-9])\s*(?:至|到|~)\s*([1-9])\s*年级/g, (_, a: string, b: string) => {
    return ` ${CN_DIGIT_MAP[a] ?? a}至${CN_DIGIT_MAP[b] ?? b}年级 `
  })
  s = s.replace(/(?<![0-9])([1-9])\s*年级/g, (_, d: string) => ` ${CN_DIGIT_MAP[d] ?? d}年级 `)

  // 英文长短语替换
  s = ` ${s} `
  for (const [re, rep] of EN_PHRASE_RULES) {
    s = s.replace(re, rep)
  }
  return s.replace(/\s+/g, " ").trim()
}

/** 将带隔音符的拉丁词或纯拉丁词解析为 QueryGroup */
function parseLatinToken(rawToken: string): QueryGroup[] {
  const hasApostrophe = rawToken.includes("'")
  const parts = hasApostrophe ? rawToken.split("'").filter(Boolean) : [rawToken]
  const joined = parts.join("")

  const enSyns = EN_WORD_SYNONYMS[joined]
  if (enSyns) {
    return [{ raw: joined, candidates: [joined, ...enSyns], isLatin: true }]
  }
  if (joined === "2022" || joined === "2024") {
    return [{ raw: joined, candidates: [joined], intent: "revised", isLatin: true }]
  }

  // 优先尝试拼音词典完整切分（wu'li → wuli → 物理，jiu'nian'ji'wu'li → 九年级 + 物理）
  const pyGroups = matchFullPinyinLexicon(joined)
  if (pyGroups) return pyGroups

  // 带隔音符的未收录拼音（如 xi'an）：保留精确音节边界模式 "|xi|an|"
  if (hasApostrophe && parts.length >= 2) {
    return [
      {
        raw: joined,
        candidates: [joined],
        isLatin: true,
        syllableKey: `|${parts.join("|")}|`,
      },
    ]
  }
  return [{ raw: joined, candidates: [joined], isLatin: true }]
}

/** 将一段无空格 token 拆解为结构化 QueryGroup 列表 */
function segmentChunk(chunk: string): QueryGroup[] {
  // 纯拉丁字母数字词（允许内含拼音隔音符 '）
  if (/^[a-z0-9']+$/.test(chunk)) {
    return parseLatinToken(chunk)
  }

  const out: QueryGroup[] = []
  let i = 0
  let unknownBuf = ""

  const flushUnknown = () => {
    const trimmed = unknownBuf.trim()
    unknownBuf = ""
    if (!trimmed) return
    // 剔除无检索区分度的停用修饰词（「义务教育」「教科书」「课本」「教材」「的」）
    const stripped = trimmed.replace(/^(?:的|课本|教材|电子课本|电子教材|教科书|义务教育)+$/g, "")
    if (!stripped) return
    out.push({
      raw: stripped,
      candidates: [stripped],
      isLatin: /^[a-z0-9]+$/.test(stripped),
    })
  }

  while (i < chunk.length) {
    // 处理内嵌英文/拼音/数字段（如 "pep四上"、"wu'li九年级"、"人教a版"）
    if (/[a-z0-9]/.test(chunk[i])) {
      let matchedLex = false
      for (const entry of LEXICON) {
        if (chunk.startsWith(entry.term, i)) {
          flushUnknown()
          for (const g of entry.groups) out.push({ ...g, isLatin: false })
          i += entry.term.length
          matchedLex = true
          break
        }
      }
      if (matchedLex) continue

      flushUnknown()
      let end = i + 1
      while (end < chunk.length && /[a-z0-9']/.test(chunk[end])) end++
      const word = chunk.slice(i, end).replace(/^'+|'+$/g, "")
      if (word) {
        out.push(...parseLatinToken(word))
      }
      i = end
      continue
    }

    let matched = false
    for (const entry of LEXICON) {
      if (chunk.startsWith(entry.term, i)) {
        flushUnknown()
        for (const g of entry.groups) out.push({ ...g, isLatin: false })
        i += entry.term.length
        matched = true
        break
      }
    }
    if (!matched) {
      unknownBuf += chunk[i]
      i += 1
    }
  }

  flushUnknown()
  return out
}

/** 合并空格分隔的连续单音节拼音（如 "wu li" → "wu'li"，"shu xue" → "shu'xue"，"ren jiao ban wu li" → "ren'jiao'ban'wu'li"） */
function mergeSpacedPinyinTokens(tokens: string[]): string[] {
  const merged: string[] = []
  let i = 0
  while (i < tokens.length) {
    if (
      /^[a-z]+$/.test(tokens[i]) &&
      !EN_WORD_SYNONYMS[tokens[i]] &&
      isPinyinSyllable(tokens[i])
    ) {
      let j = i + 1
      while (
        j < tokens.length &&
        /^[a-z]+$/.test(tokens[j]) &&
        !EN_WORD_SYNONYMS[tokens[j]] &&
        isPinyinSyllable(tokens[j])
      ) {
        j++
      }
      if (j - i >= 2) {
        merged.push(tokens.slice(i, j).join("'"))
        i = j
        continue
      }
    }
    merged.push(tokens[i])
    i++
  }
  return merged
}

/** 解析查询为结构化词元组 */
export function parseSearchQuery(query: string): QueryGroup[] {
  const norm = normalizeRawQuery(query)
  if (!norm) return []
  const rawTokens = norm.split(" ").filter(Boolean)
  const tokens = mergeSpacedPinyinTokens(rawTokens)
  const groups: QueryGroup[] = []
  for (const part of tokens) {
    groups.push(...segmentChunk(part))
  }
  return groups
}

// ---- 索引构建与缓存 ----

const indexCache = new WeakMap< readonly SearchableBook[], IndexedBook<SearchableBook>[] >()

function getIndexedBooks<T extends SearchableBook>(books: readonly T[]): IndexedBook<T>[] {
  const hit = indexCache.get(books)
  if (hit) return hit as IndexedBook<T>[]

  const indexed: IndexedBook<T>[] = books.map((book) => {
    const clean = cleanBookTitle(book.title)
    const vol = normalizeVolumeLabel(book.volume ?? "", book.title ?? "", book.stage ?? "")
    const titleLower = book.title.toLowerCase()
    const cleanTitleLower = clean.toLowerCase()
    const subjectLower = (book.subject ?? "").toLowerCase()
    const gradeLower = (book.grade ?? "").toLowerCase()
    const stageLower = (book.stage ?? "").toLowerCase()
    const versionLower = (book.version ?? "").toLowerCase()
    const volumeLower = vol.toLowerCase()
    const rt = resTypeOf(book)

    const combinedText = `${titleLower} ${versionLower} ${subjectLower} ${gradeLower} ${volumeLower} ${stageLower}`
    const pyMain = toPinyin(`${clean} ${book.version} ${book.grade} ${vol} ${book.stage}`)
    // 反向语序拼音索引：支持 "jiunianjiwuli" / "jnjwl" 命中标题为「物理九年级」的教材
    const pyReverse = toPinyin(`${book.stage}${book.grade}${book.subject}${vol}${book.version}`)
    const subjectPy = toPinyin(book.subject ?? "").full
    const versionPy = toPinyin(book.version ?? "").full

    return {
      book,
      cleanTitle: clean,
      titleLower,
      cleanTitleLower,
      subjectLower,
      gradeLower,
      stageLower,
      versionLower,
      volumeLower,
      resType: rt,
      combinedText,
      pyFull: pyMain.full,
      pyAlt: pyReverse.full,
      pySyllables: `|${pyMain.syllables.join("|")}|`,
      pyAltSyllables: `|${pyReverse.syllables.join("|")}|`,
      pyInitials: pyMain.initials,
      pyAltInitials: pyReverse.initials,
      subjectPy,
      versionPy,
    }
  })

  indexCache.set(books, indexed as IndexedBook<SearchableBook>[])
  return indexed
}

// ---- 编辑距离与纠错词表 ----

function editDistanceAtMost(a: string, b: string, maxDist: number): number {
  if (a === b) return 0
  const la = a.length
  const lb = b.length
  if (Math.abs(la - lb) > maxDist) return maxDist + 1

  const prev = new Array<number>(lb + 1)
  const curr = new Array<number>(lb + 1)
  let prevPrev = new Array<number>(lb + 1)
  for (let j = 0; j <= lb; j++) prev[j] = j

  for (let i = 1; i <= la; i++) {
    curr[0] = i
    let rowMin = curr[0]
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
      // 相邻换位（Damerau-Levenshtein，如 histroy → history）
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, prevPrev[j - 2] + 1)
      }
      curr[j] = val
      if (val < rowMin) rowMin = val
    }
    if (rowMin > maxDist) return maxDist + 1
    const tmp = prevPrev
    prevPrev = prev
    for (let j = 0; j <= lb; j++) prev[j] = curr[j]
    curr.fill(0)
    void tmp
  }
  return prev[lb]
}

interface SpellCandidate {
  display: string
  py: string
  groups: Omit<QueryGroup, "isLatin">[]
}

const SPELL_CANDIDATES: SpellCandidate[] = (() => {
  const list: SpellCandidate[] = []
  for (const entry of LEXICON) {
    if (entry.term.length >= 2) {
      list.push({
        display: entry.term,
        py: toPinyin(entry.term).full,
        groups: entry.groups,
      })
    }
  }
  for (const [enWord, zhCands] of Object.entries(EN_WORD_SYNONYMS)) {
    if (enWord.length >= 4) {
      list.push({
        display: enWord,
        py: enWord,
        groups: [{ raw: enWord, candidates: [enWord, ...zhCands] }],
      })
    }
  }
  return list
})()

/** 对未命中的词元尝试同音字/拼写纠错 */
function trySpellCorrect(groups: QueryGroup[]): { fixed: QueryGroup[]; changed: boolean; label: string } {
  const fixed: QueryGroup[] = []
  const labels: string[] = []
  let changed = false

  for (const g of groups) {
    // 已知标准词条（多候选或特殊意图）无需纠错
    if (g.candidates.length > 1 || g.intent) {
      fixed.push(g)
      labels.push(g.raw)
      continue
    }

    const token = g.raw
    const tokenPy = g.isLatin ? token : toPinyin(token).full
    if (tokenPy.length < 3) {
      fixed.push(g)
      labels.push(g.raw)
      continue
    }

    const maxDist = tokenPy.length >= 7 ? 2 : 1
    let best: { cand: SpellCandidate; dist: number } | null = null

    for (const cand of SPELL_CANDIDATES) {
      // 中文同音纠错要求字数接近（如「北师大板」→「北师大版」，「物里」→「物理」）
      if (!g.isLatin && Math.abs(cand.display.length - token.length) > 1) continue
      const d = editDistanceAtMost(tokenPy, cand.py, maxDist)
      if (d <= maxDist) {
        if (!best || d < best.dist || (d === best.dist && cand.display.length > best.cand.display.length)) {
          best = { cand, dist: d }
        }
      }
    }

    if (best && best.cand.display !== token) {
      changed = true
      labels.push(best.cand.display)
      for (const ng of best.cand.groups) {
        fixed.push({ ...ng, isLatin: /^[a-z0-9]+$/.test(ng.raw) })
      }
    } else {
      fixed.push(g)
      labels.push(token)
    }
  }

  return { fixed, changed, label: labels.join(" ") }
}

// ---- 单组评分（>0 表示命中，分值越高相关性越强） ----

function scoreGroup<T extends SearchableBook>(doc: IndexedBook<T>, g: QueryGroup): number {
  let best = 0

  if (g.intent === "revised") {
    if (doc.book.revised) return 26
  }
  if (g.intent === "hs_compulsory") {
    if (
      doc.stageLower === "高中" &&
      (doc.volumeLower.startsWith("必修") || (!doc.volumeLower.startsWith("选择性必修") && doc.titleLower.includes("必修")))
    ) {
      best = Math.max(best, 34)
    }
  }
  if (g.intent === "hs_elective") {
    if (doc.stageLower === "高中" && doc.volumeLower.startsWith("选择性必修")) {
      best = Math.max(best, 34)
    }
  }
  if (g.intent === "type_teacher" && doc.resType === "teacher") best = Math.max(best, 32)
  if (g.intent === "type_resource" && doc.resType === "resource") best = Math.max(best, 30)
  if (g.intent === "type_thematic" && doc.resType === "thematic") best = Math.max(best, 30)

  for (const cand of g.candidates) {
    const c = cand.toLowerCase()
    if (!c) continue

    if (doc.subjectLower === c) best = Math.max(best, 48)
    else if (doc.subjectLower.includes(c)) best = Math.max(best, 38)

    if (doc.gradeLower === c) best = Math.max(best, 42)
    else if (doc.gradeLower && doc.gradeLower.includes(c)) best = Math.max(best, 32)

    if (doc.versionLower === c) best = Math.max(best, 38)
    else if (doc.versionLower.includes(c)) best = Math.max(best, 32)

    if (doc.volumeLower === c) best = Math.max(best, 34)
    else if (doc.volumeLower.includes(c)) best = Math.max(best, 26)

    if (doc.stageLower === c || doc.stageLower.startsWith(c)) best = Math.max(best, 22)

    if (doc.cleanTitleLower.includes(c)) best = Math.max(best, 28)
    else if (doc.titleLower.includes(c)) best = Math.max(best, 20)
    else if (doc.combinedText.includes(c)) best = Math.max(best, 16)
  }

  // 拉丁字母词元：支持全拼、音节边界匹配与拼音首字母匹配
  if (best === 0 && g.isLatin && g.raw.length >= 2) {
    const raw = g.raw
    if (doc.subjectPy === raw) best = 46
    else if (doc.versionPy === raw || doc.versionPy.startsWith(raw)) best = 36
    else if (
      g.syllableKey &&
      (doc.pySyllables.includes(g.syllableKey) || doc.pyAltSyllables.includes(g.syllableKey))
    ) {
      best = 34
    } else if (doc.pySyllables.includes(`|${raw}|`) || doc.pyAltSyllables.includes(`|${raw}|`)) {
      best = 28
    } else if (!g.syllableKey && raw.length >= 3 && (doc.pyFull.includes(raw) || doc.pyAlt.includes(raw))) {
      best = 24
    } else if (!g.syllableKey && (doc.pyInitials.includes(raw) || doc.pyAltInitials.includes(raw))) {
      best = 18
    }
  }

  return best
}

function defaultCompare<T extends SearchableBook>(a: IndexedBook<T>, b: IndexedBook<T>): number {
  const tr = (a.resType === "student" ? 0 : 1) - (b.resType === "student" ? 0 : 1)
  if (tr !== 0) return tr
  if (a.book.revised !== b.book.revised) return a.book.revised ? -1 : 1
  const st = stageOrderOf(a.book.stage) - stageOrderOf(b.book.stage)
  if (st !== 0) return st
  const gr = gradeOrderOf(a.book.grade) - gradeOrderOf(b.book.grade)
  if (gr !== 0) return gr
  const vr =
    volumeRank(normalizeVolumeLabel(a.book.volume, a.book.title, a.book.stage)) -
    volumeRank(normalizeVolumeLabel(b.book.volume, b.book.title, b.book.stage))
  if (vr !== 0) return vr
  return a.cleanTitle.localeCompare(b.cleanTitle, "zh")
}

function passesFilters<T extends SearchableBook>(doc: IndexedBook<T>, f?: SearchFilters): boolean {
  if (!f) return true
  if (f.stage && !stageMatchesTab(doc.book.stage, f.stage)) return false
  if (f.type && f.type !== "all" && doc.resType !== f.type) return false
  if (f.subject && f.subject !== "all" && doc.book.subject !== f.subject) return false
  if (f.grade && f.grade !== "all" && doc.book.grade !== f.grade) return false
  if (f.volume && f.volume !== "all" && normalizeVolumeLabel(doc.book.volume, doc.book.title, doc.book.stage) !== f.volume) {
    return false
  }
  if (f.version && f.version !== "all" && doc.book.version !== f.version) return false
  if (f.revisedOnly && !doc.book.revised) return false
  return true
}

function evaluateGroups<T extends SearchableBook>(
  pool: IndexedBook<T>[],
  groups: QueryGroup[],
  requireAll: boolean,
): { doc: IndexedBook<T>; score: number }[] {
  const wantNonStudent = groups.some(
    (g) => g.intent === "type_teacher" || g.intent === "type_resource" || g.intent === "type_thematic",
  )
  const scored: { doc: IndexedBook<T>; score: number }[] = []

  for (const doc of pool) {
    let total = 0
    let matchedCount = 0
    let missed = false

    for (const g of groups) {
      const s = scoreGroup(doc, g)
      if (s > 0) {
        total += s
        matchedCount += 1
      } else if (requireAll) {
        missed = true
        break
      }
    }

    if (requireAll && missed) continue
    if (!requireAll && matchedCount < Math.max(1, groups.length - 1)) continue

    // 质量先验加权（Google PageRank 思想的领域信号：学生正版教材 + 新课标修订 + 统编/人教主流版别微调）
    if (!wantNonStudent && doc.resType === "student") total += 12
    if (doc.book.revised) total += 6
    if (doc.book.version === "统编版" || doc.book.version === "人教版" || doc.book.version === "人教A版") {
      total += 3
    }

    scored.push({ doc, score: total })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return defaultCompare(a.doc, b.doc)
  })
  return scored
}

function collectHighlightTerms(groups: QueryGroup[]): string[] {
  const set = new Set<string>()
  for (const g of groups) {
    for (const c of g.candidates) {
      const trimmed = c.trim()
      if (trimmed.length >= 1 && !/^[0-9]+$/.test(trimmed)) {
        set.add(trimmed)
      }
    }
  }
  return [...set].sort((a, b) => b.length - a.length)
}

/**
 * 核心检索入口：支持结构化筛选 + 多路智能搜索 + 自动纠错回退。
 */
export function searchBooks<T extends SearchableBook>(
  books: readonly T[],
  query: string,
  filters?: SearchFilters,
): SearchOutput<T> {
  const indexed = getIndexedBooks(books)
  const pool = indexed.filter((d) => passesFilters(d, filters))

  const trimmed = query.trim()
  if (!trimmed) {
    const sorted = [...pool].sort(defaultCompare)
    return {
      items: sorted.map((d) => d.book),
      correctedQuery: null,
      relaxed: false,
      highlightTerms: [],
    }
  }

  const groups = parseSearchQuery(trimmed)
  if (groups.length === 0) {
    const sorted = [...pool].sort(defaultCompare)
    return {
      items: sorted.map((d) => d.book),
      correctedQuery: null,
      relaxed: false,
      highlightTerms: [],
    }
  }

  // 第一轮：精确全词元命中
  const strictHits = evaluateGroups(pool, groups, true)
  if (strictHits.length > 0) {
    return {
      items: strictHits.map((x) => x.doc.book),
      correctedQuery: null,
      relaxed: false,
      highlightTerms: collectHighlightTerms(groups),
    }
  }

  // 第二轮：同音错别字 / 英文拼写纠错（如「北师大板」→「北师大版」，「phisics」→「physics」）
  const spell = trySpellCorrect(groups)
  if (spell.changed) {
    const correctedHits = evaluateGroups(pool, spell.fixed, true)
    if (correctedHits.length > 0) {
      return {
        items: correctedHits.map((x) => x.doc.book),
        correctedQuery: spell.label,
        relaxed: false,
        highlightTerms: collectHighlightTerms(spell.fixed),
      }
    }
  }

  // 第三轮：多词查询放宽匹配（允许缺失 1 个限定词，避免零结果死胡同）
  const activeGroups = spell.changed ? spell.fixed : groups
  if (activeGroups.length >= 2) {
    const relaxedHits = evaluateGroups(pool, activeGroups, false)
    if (relaxedHits.length > 0) {
      return {
        items: relaxedHits.map((x) => x.doc.book),
        correctedQuery: spell.changed ? spell.label : null,
        relaxed: true,
        highlightTerms: collectHighlightTerms(activeGroups),
      }
    }
  }

  return {
    items: [],
    correctedQuery: null,
    relaxed: false,
    highlightTerms: [],
  }
}

/** 将标题按命中词切分为片段，供前端安全高亮渲染（无 dangerouslySetInnerHTML） */
export function splitHighlightSegments(
  text: string,
  terms: readonly string[],
): { text: string; hit: boolean }[] {
  if (!text || terms.length === 0) return [{ text, hit: false }]
  const escaped = terms
    .filter((t) => t.length >= 1)
    .slice(0, 12)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  if (escaped.length === 0) return [{ text, hit: false }]

  const re = new RegExp(`(${escaped.join("|")})`, "gi")
  const parts = text.split(re)
  const out: { text: string; hit: boolean }[] = []
  const lowerSet = new Set(terms.map((t) => t.toLowerCase()))

  for (const part of parts) {
    if (!part) continue
    out.push({ text: part, hit: lowerSet.has(part.toLowerCase()) })
  }
  return out.length > 0 ? out : [{ text, hit: false }]
}
