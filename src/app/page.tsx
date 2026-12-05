"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowsCounterClockwise,
  BookOpen,
  Check,
  CircleNotch,
  DownloadSimple,
  MagnifyingGlass,
  X,
} from "@phosphor-icons/react/dist/ssr"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { BookDialog } from "@/components/textbooks/book-dialog"
import { DownloadTray } from "@/components/textbooks/download-tray"
import { LangToggle, useLang } from "@/components/textbooks/lang"
import { ThemeToggle } from "@/components/textbooks/theme-toggle"
import { useDownloadStore } from "@/lib/download-store"
import { triggerBookDownload } from "@/lib/download-client"
import { resTypeOf, type ResType } from "@/lib/res-type"
import type { BookRecord, CatalogFile } from "@/lib/catalog"
import { cleanBookTitle, normalizeBookRecord, normalizeVolumeLabel, volumeRank } from "@/lib/catalog-normalize"
import { apiUrl } from "@/lib/api-base"
import { getCoverSrc, loadStaticCoverSet } from "@/lib/static-covers"
import {
  gradeOrderOf,
  searchBooks,
  splitHighlightSegments,
  stageMatchesTab,
} from "@/lib/search"
import {
  labelGrade,
  labelSubject,
  labelVolume,
  QUICK_SEARCH_CHIPS,
  STAGE_KEY,
  TYPE_KEY,
} from "@/lib/i18n"

const STAGE_TABS = ["全部", "小学", "初中", "高中", "特殊教育"] as const
const TYPE_VALUES: ResType[] = ["student", "teacher", "resource", "thematic"]
const PAGE_STEP = 60

const prefetchedBookIds = new Set<string>()
function prefetchBookMeta(id: string) {
  if (prefetchedBookIds.has(id) || prefetchedBookIds.size > 40) return
  prefetchedBookIds.add(id)
  fetch(apiUrl(`/api/book/${id}`)).catch(() => {})
}

function uniqSorted(arr: string[], rank?: (s: string) => number): string[] {
  return Array.from(new Set(arr.filter(Boolean))).sort((a, b) =>
    rank ? rank(a) - rank(b) : a.localeCompare(b, "zh"),
  )
}

/** 封面图：优先命中 Cloudflare Static Assets 零 Worker 成本直出，其余走多层边缘缓存路由 */
function Cover({
  id,
  title,
  staticCovers,
}: {
  id: string
  title: string
  staticCovers: ReadonlySet<string> | null
}) {
  const { t } = useLang()
  const primarySrc = getCoverSrc(id, staticCovers)
  const [fallbackApi, setFallbackApi] = useState(false)
  const [ok, setOk] = useState(true)
  const src = fallbackApi ? apiUrl(`/api/cover/${id}`) : primarySrc

  if (!ok) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-muted">
        <span className="text-2xl font-medium text-muted-foreground/70">
          {cleanBookTitle(title).slice(0, 1)}
        </span>
      </div>
    )
  }
  return (
    <img
      src={src}
      alt={t("coverOf", { title: cleanBookTitle(title) })}
      loading="lazy"
      decoding="async"
      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
      onError={() => {
        if (!fallbackApi && primarySrc.startsWith("/covers/")) {
          setFallbackApi(true)
        } else {
          setOk(false)
        }
      }}
    />
  )
}

/** 安全高亮书名中的检索命中词 */
function HighlightTitle({ text, terms }: { text: string; terms: readonly string[] }) {
  const segs = useMemo(() => splitHighlightSegments(text, terms), [text, terms])
  return (
    <>
      {segs.map((seg, idx) =>
        seg.hit ? (
          <mark
            key={idx}
            className="rounded-[2px] bg-primary/15 px-0.5 text-foreground font-semibold"
          >
            {seg.text}
          </mark>
        ) : (
          <span key={idx}>{seg.text}</span>
        ),
      )}
    </>
  )
}

export default function Home() {
  const { lang, t } = useLang()
  const [catalog, setCatalog] = useState<CatalogFile | null>(null)
  const [staticCovers, setStaticCovers] = useState<ReadonlySet<string> | null>(null)
  const [loadErr, setLoadErr] = useState(false)

  const [query, setQuery] = useState("")
  const [stage, setStage] = useState<string>("全部")
  const [type, setType] = useState<string>("all")
  const [subject, setSubject] = useState("all")
  const [grade, setGrade] = useState("all")
  const [volume, setVolume] = useState("all")
  const [version, setVersion] = useState("all")
  const [revisedOnly, setRevisedOnly] = useState(false)
  const [urlReady, setUrlReady] = useState(false)
  const [visible, setVisible] = useState(PAGE_STEP)
  const [selected, setSelected] = useState<BookRecord | null>(null)

  const filterKey = `${query}|${stage}|${type}|${subject}|${grade}|${volume}|${version}|${revisedOnly}`
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey)
  if (prevFilterKey !== filterKey) {
    setPrevFilterKey(filterKey)
    if (visible !== PAGE_STEP) setVisible(PAGE_STEP)
  }

  const searchInputRef = useRef<HTMLInputElement>(null)
  const tasks = useDownloadStore((s) => s.tasks)

  // 客户端水合后从地址栏恢复检索与筛选参数（避免静态导出首屏 Hydration Mismatch）
  useEffect(() => {
    try {
      const sp = new URLSearchParams(window.location.search)
      const q = sp.get("q")
      const st = sp.get("stage")
      const tp = sp.get("type")
      const sb = sp.get("subject")
      const gr = sp.get("grade")
      const vl = sp.get("volume")
      const vr = sp.get("version")
      const rv = sp.get("revised")
      if (q) setQuery(q)
      if (st) setStage(st)
      if (tp) setType(tp)
      if (sb) setSubject(sb)
      if (gr) setGrade(gr)
      if (vl) setVolume(vl)
      if (vr) setVersion(vr)
      if (rv === "1" || rv === "true") setRevisedOnly(true)
    } catch {
      // 忽略受限环境
    } finally {
      setUrlReady(true)
    }
  }, [])

  // 并行加载全量目录与静态封面清单（优先 /api/catalog，失败自动回退静态 /catalog.json）
  useEffect(() => {
    let alive = true
    const catPromise = fetch(apiUrl("/api/catalog")).then((r) =>
      r.ok
        ? r.json()
        : fetch("/catalog.json").then((r2) => (r2.ok ? r2.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
    )
    Promise.all([catPromise, loadStaticCoverSet()])
      .then(([d, coverSet]: [CatalogFile, Set<string>]) => {
        if (!alive) return
        const books = (d.books ?? []).map((b) => normalizeBookRecord(b))
        setStaticCovers(coverSet)
        setCatalog({ ...d, total: books.length, books })
      })
      .catch(() => alive && setLoadErr(true))
    return () => {
      alive = false
    }
  }, [])

  // 全局键盘快捷键：按 `/` 或 `⌘K / Ctrl+K` 聚焦搜索框，`Esc` 清空/失焦
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const inInput =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      } else if (!inInput && e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        searchInputRef.current?.focus()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  // 同步当前检索与筛选条件到地址栏（支持书签收藏与链接直接分享）
  useEffect(() => {
    if (!urlReady) return
    try {
      const sp = new URLSearchParams()
      if (query.trim()) sp.set("q", query.trim())
      if (stage !== "全部") sp.set("stage", stage)
      if (type !== "all") sp.set("type", type)
      if (subject !== "all") sp.set("subject", subject)
      if (grade !== "all") sp.set("grade", grade)
      if (volume !== "all") sp.set("volume", volume)
      if (version !== "all") sp.set("version", version)
      if (revisedOnly) sp.set("revised", "1")
      const qs = sp.toString()
      const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}`
      if (nextUrl !== `${window.location.pathname}${window.location.search}`) {
        window.history.replaceState(null, "", nextUrl)
      }
    } catch {
      // 忽略受限环境
    }
  }, [urlReady, query, stage, type, subject, grade, volume, version, revisedOnly])

  const books = useMemo(() => catalog?.books ?? [], [catalog])

  const stageBooks = useMemo(
    () => books.filter((b) => stageMatchesTab(b.stage, stage)),
    [books, stage],
  )

  // 级联筛选项：学科/年级双向约束，册次按自然课程序列排序（上册→下册→第一..六册→必修→选择性必修）
  const subjectOpts = useMemo(
    () => uniqSorted(stageBooks.filter((b) => grade === "all" || b.grade === grade).map((b) => b.subject)),
    [stageBooks, grade],
  )
  const gradeOpts = useMemo(
    () =>
      uniqSorted(
        stageBooks.filter((b) => subject === "all" || b.subject === subject).map((b) => b.grade),
        gradeOrderOf,
      ),
    [stageBooks, subject],
  )
  const volumeOpts = useMemo(
    () =>
      uniqSorted(
        stageBooks
          .filter(
            (b) =>
              (subject === "all" || b.subject === subject) &&
              (grade === "all" || b.grade === grade),
          )
          .map((b) => normalizeVolumeLabel(b.volume, b.title, b.stage)),
        volumeRank,
      ),
    [stageBooks, subject, grade],
  )
  const versionOpts = useMemo(
    () =>
      uniqSorted(
        stageBooks
          .filter(
            (b) =>
              (subject === "all" || b.subject === subject) &&
              (grade === "all" || b.grade === grade) &&
              (volume === "all" || normalizeVolumeLabel(b.volume, b.title, b.stage) === volume),
          )
          .map((b) => b.version),
      ),
    [stageBooks, subject, grade, volume],
  )

  // 目录加载完成后，若上游筛选收敛导致当前子选项已不存在，渲染期即时复位
  if (catalog) {
    if (subject !== "all" && !subjectOpts.includes(subject)) setSubject("all")
    if (grade !== "all" && !gradeOpts.includes(grade)) setGrade("all")
    if (volume !== "all" && !volumeOpts.includes(volume)) setVolume("all")
    if (version !== "all" && !versionOpts.includes(version)) setVersion("all")
  }

  const searchResult = useMemo(
    () =>
      searchBooks(books, query, {
        stage,
        type,
        subject,
        grade,
        volume,
        version,
        revisedOnly,
      }),
    [books, query, stage, type, subject, grade, volume, version, revisedOnly],
  )

  const filtered = searchResult.items
  const revisedCount = useMemo(() => books.filter((b) => b.revised).length, [books])
  const hasFilter =
    subject !== "all" ||
    grade !== "all" ||
    volume !== "all" ||
    version !== "all" ||
    revisedOnly ||
    type !== "all" ||
    query.trim() !== ""

  function resetFilters() {
    setQuery("")
    setSubject("all")
    setGrade("all")
    setVolume("all")
    setVersion("all")
    setType("all")
    setRevisedOnly(false)
  }

  function handleDownload(id: string, name: string) {
    void triggerBookDownload(id, name, t("dlFailed"))
  }

  const activeCount = Object.values(tasks).filter((t2) => t2.status === "active").length
  const quickChips = QUICK_SEARCH_CHIPS[lang]

  return (
    <div className="min-h-[100dvh] flex flex-col bg-background">
      {/* 页头：品牌标识、实时统计、主题与中英切换 */}
      <header className="border-b bg-card">
        <div className="max-w-7xl mx-auto px-4 h-14 flex items-center gap-2.5">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <BookOpen className="h-4 w-4" weight="bold" aria-hidden />
          </span>
          <span className="font-brand text-[17px] font-semibold tracking-wide">{t("brand")}</span>
          <span className="h-4 w-px bg-border hidden sm:block" aria-hidden />
          <span className="text-xs text-muted-foreground hidden sm:inline">{t("platform")}</span>
          <span className="ml-auto flex items-center gap-2 sm:gap-2.5 text-xs text-muted-foreground tabular-nums">
            {catalog && (
              <span className="hidden md:inline">
                {t("stats", { total: catalog.total, revised: revisedCount })}
              </span>
            )}
            {catalog?.updated && (
              <span className="hidden lg:inline text-muted-foreground/70">
                {t("catalogUpdated", { time: catalog.updated })}
              </span>
            )}
            <ThemeToggle />
            <LangToggle />
          </span>
        </div>
      </header>

      {/* 吸顶工具栏：智能搜索 + 快捷热词 + 级联筛选 */}
      <div className="sticky top-0 z-30 border-b bg-background/95 backdrop-blur-xs">
        <div className="max-w-7xl mx-auto px-4 py-3 flex flex-col gap-2.5">
          <div className="flex items-center gap-3">
            <div className="relative flex-1 max-w-xl">
              <MagnifyingGlass
                className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none"
                aria-hidden
              />
              <Input
                ref={searchInputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    if (query) setQuery("")
                    else e.currentTarget.blur()
                  }
                }}
                placeholder={t("searchPlaceholder")}
                className="h-10 pl-9 pr-9 rounded-md bg-card text-[15px]"
                aria-label={t("searchLabel")}
              />
              {query ? (
                <button
                  type="button"
                  onClick={() => {
                    setQuery("")
                    searchInputRef.current?.focus()
                  }}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  aria-label={t("clearSearch")}
                  title={t("clearSearch")}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : (
                <kbd
                  aria-hidden
                  className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 hidden sm:inline-flex h-5 items-center rounded border bg-muted/60 px-1.5 font-mono text-[10px] text-muted-foreground"
                >
                  /
                </kbd>
              )}
            </div>

            <label className="flex items-center gap-2 text-[13px] text-muted-foreground cursor-pointer select-none ml-auto shrink-0">
              <Switch
                checked={revisedOnly}
                onCheckedChange={setRevisedOnly}
                aria-label={t("revisedOnlyAria")}
              />
              <span className="hidden xs:inline sm:inline">{t("revisedOnly")}</span>
            </label>

            <span className="text-xs text-muted-foreground tabular-nums hidden sm:block w-20 text-right shrink-0">
              {t("countBooks", { n: filtered.length })}
              {activeCount > 0 && (
                <span className="block text-primary">{t("downloading", { n: activeCount })}</span>
              )}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div
              className="flex rounded-md border p-0.5 gap-0.5 overflow-x-auto max-w-full"
              role="tablist"
              aria-label={t("stageAria")}
            >
              {STAGE_TABS.map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setStage(tab)}
                  className={`px-3 h-8 rounded-[5px] text-[13px] whitespace-nowrap transition-colors ${
                    stage === tab
                      ? "bg-primary text-primary-foreground font-medium"
                      : "hover:bg-accent hover:text-accent-foreground text-muted-foreground"
                  }`}
                  aria-pressed={stage === tab}
                >
                  {t(STAGE_KEY[tab])}
                </button>
              ))}
            </div>

            <Select value={type} onValueChange={setType}>
              <SelectTrigger className="w-[8.5rem] h-9 rounded-md" aria-label={t("filterType")}>
                <SelectValue placeholder={t("filterType")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("allTypes")}</SelectItem>
                {TYPE_VALUES.map((tp) => (
                  <SelectItem key={tp} value={tp}>
                    {t(TYPE_KEY[tp])}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={subject} onValueChange={setSubject}>
              <SelectTrigger className="w-[9rem] h-9 rounded-md" aria-label={t("filterSubject")}>
                <SelectValue placeholder={t("filterSubject")} />
              </SelectTrigger>
              <SelectContent className="max-h-72">
                <SelectItem value="all">{t("allSubjects")}</SelectItem>
                {subjectOpts.map((s) => (
                  <SelectItem key={s} value={s}>
                    {labelSubject(s, lang)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={grade} onValueChange={setGrade}>
              <SelectTrigger className="w-[8.5rem] h-9 rounded-md" aria-label={t("filterGrade")}>
                <SelectValue placeholder={t("filterGrade")} />
              </SelectTrigger>
              <SelectContent className="max-h-72">
                <SelectItem value="all">{t("allGrades")}</SelectItem>
                {gradeOpts.map((g) => (
                  <SelectItem key={g} value={g}>
                    {labelGrade(g, lang)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={volume} onValueChange={setVolume}>
              <SelectTrigger className="w-[8.5rem] h-9 rounded-md" aria-label={t("filterVolume")}>
                <SelectValue placeholder={t("filterVolume")} />
              </SelectTrigger>
              <SelectContent className="max-h-72">
                <SelectItem value="all">{t("allVolumes")}</SelectItem>
                {volumeOpts.map((v) => (
                  <SelectItem key={v} value={v}>
                    {labelVolume(v, lang)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={version} onValueChange={setVersion}>
              <SelectTrigger className="w-[9.5rem] h-9 rounded-md" aria-label={t("filterVersionAria")}>
                <SelectValue placeholder={t("filterVersion")} />
              </SelectTrigger>
              <SelectContent className="max-h-72">
                <SelectItem value="all">{t("allVersions")}</SelectItem>
                {versionOpts.map((v) => (
                  <SelectItem key={v} value={v}>
                    {v}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {hasFilter && (
              <button
                type="button"
                onClick={resetFilters}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground h-8 px-2 rounded-md hover:bg-muted transition-colors"
              >
                <ArrowsCounterClockwise className="h-3.5 w-3.5" aria-hidden />
                {t("reset")}
              </button>
            )}
          </div>

          {/* 快捷检索词胶囊（未输入关键词时展示，一键直达高频组合） */}
          {!query.trim() && (
            <div className="hidden sm:flex items-center gap-1.5 text-xs text-muted-foreground overflow-x-auto">
              <span className="shrink-0 text-[11px] text-muted-foreground/80">{t("quickSearchLabel")}：</span>
              {quickChips.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  onClick={() => setQuery(chip)}
                  className="shrink-0 rounded-full border bg-card px-2.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                >
                  {chip}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 结果列表区 */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-6">
        {loadErr ? (
          <div className="py-24 text-center text-sm text-muted-foreground">{t("loadErr")}</div>
        ) : !catalog ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-x-4 gap-y-6">
            {Array.from({ length: 10 }).map((_, i) => (
              <div key={i}>
                <Skeleton className="aspect-[3/4] rounded-md" />
                <Skeleton className="h-3.5 w-4/5 mt-2.5" />
                <Skeleton className="h-3 w-3/5 mt-1.5" />
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="py-24 flex flex-col items-center gap-4 text-center">
            <span className="flex h-12 w-12 items-center justify-center rounded-full bg-muted">
              <MagnifyingGlass className="h-5 w-5 text-muted-foreground" aria-hidden />
            </span>
            <div>
              <p className="text-sm font-medium">{t("noMatch")}</p>
              <p className="mt-1 text-[13px] text-muted-foreground">{t("noMatchHint")}</p>
            </div>
            <div className="flex flex-wrap justify-center gap-1.5 max-w-md">
              {quickChips.slice(0, 4).map((chip) => (
                <button
                  key={chip}
                  type="button"
                  onClick={() => {
                    resetFilters()
                    setQuery(chip)
                  }}
                  className="rounded-full border bg-card px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  {chip}
                </button>
              ))}
            </div>
            <Button variant="outline" size="sm" onClick={resetFilters} className="rounded-md">
              {t("resetFilters")}
            </Button>
          </div>
        ) : (
          <>
            {(searchResult.correctedQuery || searchResult.relaxed) && (
              <div className="mb-4 flex items-center gap-2 rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-muted-foreground">
                <MagnifyingGlass className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
                <span>
                  {searchResult.correctedQuery
                    ? t("correctedHint", { q: searchResult.correctedQuery })
                    : t("relaxedHint")}
                </span>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-x-4 gap-y-6">
              {filtered.slice(0, visible).map((b) => {
                const rt = resTypeOf(b)
                const clean = cleanBookTitle(b.title)
                const normVol = normalizeVolumeLabel(b.volume, b.title, b.stage)
                const dlTask = tasks[b.id]
                const dlPct =
                  dlTask && dlTask.total > 0
                    ? Math.min(100, Math.round((dlTask.received / dlTask.total) * 100))
                    : 0
                return (
                  <article
                    key={b.id}
                    className="group cursor-pointer"
                    onClick={() => setSelected(b)}
                    onMouseEnter={() => prefetchBookMeta(b.id)}
                    aria-label={t("viewDetail", { title: clean })}
                  >
                    <div className="relative aspect-[3/4] overflow-hidden rounded-lg border bg-muted transition-[transform,box-shadow] duration-300 group-hover:-translate-y-0.5 group-hover:shadow-[0_16px_32px_-18px_rgba(41,37,36,0.35)]">
                      <Cover id={b.id} title={b.title} staticCovers={staticCovers} />
                    </div>
                    <div className="pt-2">
                      <div className="flex items-start gap-1.5">
                        {b.revised && (
                          <span className="shrink-0 mt-[2px] rounded-[4px] border border-primary/25 bg-primary/10 px-1 text-[10px] leading-[15px] font-medium text-primary">
                            {t("badgeRevised")}
                          </span>
                        )}
                        {rt !== "student" && (
                          <span className="shrink-0 mt-[2px] rounded-[4px] border bg-muted px-1 text-[10px] leading-[15px] text-muted-foreground">
                            {t(TYPE_KEY[rt])}
                          </span>
                        )}
                        <h3 className="text-[13px] font-medium leading-snug line-clamp-2" title={b.title}>
                          <HighlightTitle text={clean} terms={searchResult.highlightTerms} />
                        </h3>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground truncate">
                        {[
                          b.version,
                          labelGrade(b.grade, lang),
                          labelVolume(normVol, lang),
                        ]
                          .filter(Boolean)
                          .join(" ")}
                      </p>
                    </div>
                    <div className="mt-2 flex gap-1.5" onClick={(e) => e.stopPropagation()}>
                      <Button
                        variant="outline"
                        size="sm"
                        className="flex-1 h-8 rounded-md bg-card active:scale-[0.98]"
                        onClick={() => window.open(`/preview/${b.id}`, "_blank", "noopener")}
                      >
                        <BookOpen className="mr-1 h-3.5 w-3.5" aria-hidden />
                        {t("read")}
                      </Button>
                      {rt === "student" && (
                        <Button
                          size="sm"
                          variant={dlTask?.status === "active" ? "secondary" : "default"}
                          className="flex-1 h-8 rounded-md active:scale-[0.98] tabular-nums"
                          onClick={() => handleDownload(b.id, b.title)}
                        >
                          {dlTask?.status === "active" ? (
                            <>
                              <CircleNotch className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden />
                              {dlPct > 0 ? `${dlPct}%` : "…"}
                            </>
                          ) : dlTask?.status === "done" ? (
                            <>
                              <Check className="mr-1 h-3.5 w-3.5" aria-hidden />
                              {t("downloaded")}
                            </>
                          ) : (
                            <>
                              <DownloadSimple className="mr-1 h-3.5 w-3.5" aria-hidden />
                              {t("download")}
                            </>
                          )}
                        </Button>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>

            {visible < filtered.length && (
              <div className="mt-10 text-center">
                <Button
                  variant="outline"
                  onClick={() => setVisible((v) => v + PAGE_STEP)}
                  className="px-10 rounded-md"
                >
                  {t("loadMore", { n: filtered.length - visible })}
                </Button>
              </div>
            )}
          </>
        )}
      </main>

      <footer className="mt-auto border-t bg-card">
        <div className="max-w-7xl mx-auto px-4 py-4 flex flex-col sm:flex-row items-center gap-1.5 sm:gap-2 justify-between text-xs text-muted-foreground">
          <span>{t("footerNote")}</span>
          <span className="tabular-nums">
            {catalog?.updated ? t("catalogUpdated", { time: catalog.updated }) : ""}
          </span>
        </div>
      </footer>

      <BookDialog
        id={selected?.id ?? null}
        meta={selected}
        onClose={() => setSelected(null)}
        onDownload={handleDownload}
      />
      <DownloadTray />
    </div>
  )
}
