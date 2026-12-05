"use client"

// 教材全功能在线预览器（全面适配 Cloudflare Pages + Workers 与移动端）：
// 1. 静态壳路由感知：同时兼容 SSR params 与 Cloudflare 静态壳 /preview/_shell 重写（直接读取 URL 真实教材 ID）
// 2. 移动端智能切换：自动检测 navigator.pdfViewerEnabled 与窄屏设备，移动端默认启用 pdf.js 流式阅读器（彻底解决手机端 iframe 空白/乱弹下载问题）
// 3. 阅读体验增强：
//    - 单次 /api/book/:id 元数据请求（消除原版重复拉取）
//    - 草稿式页码输入框（修复原版无法退格清空数字的输入死锁）
//    - 下一页后台静默预取（doc.getPage(page + 1)），翻页丝滑无闪烁
//    - 自动解析 PDF 书签章节目录（doc.getOutline()），一键跳章
//    - 自动记忆每本书上次阅读页码（localStorage）
//    - 支持旋转（90°）、适应宽度、全屏模式与配套听力面板
//    - 下载按钮接入全局多线程分块下载器与进度托盘（DownloadTray）

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import {
  ArrowClockwise,
  ArrowLeft,
  ArrowsHorizontal,
  ArrowsIn,
  ArrowsOut,
  DownloadSimple,
  FileAudio,
  FileText,
  Globe,
  Images,
  ListBullets,
  Minus,
  Pause,
  Play,
  Plus,
  WarningCircle,
} from "@phosphor-icons/react/dist/ssr"
import type { PDFDocumentProxy } from "pdfjs-dist"
import { DownloadTray } from "@/components/textbooks/download-tray"
import { LangToggle, useLang } from "@/components/textbooks/lang"
import { ThemeToggle } from "@/components/textbooks/theme-toggle"
import { apiUrl } from "@/lib/api-base"
import { triggerBookDownload } from "@/lib/download-client"

interface BookChapterItem {
  title: string
  depth: number
  page: number | null
}

interface BookDetail {
  id: string
  title?: string
  size?: number
  audios?: { title: string; url: string }[]
  chapters?: BookChapterItem[]
  resType?: "student" | "teacher" | "resource" | "thematic"
  slidesBase?: string | null
  slideCount?: number
}

interface OutlineItem {
  title: string
  dest: string | unknown[] | null
  items?: OutlineItem[]
}

interface FlatOutline {
  title: string
  depth: number
  dest: string | unknown[] | null
  page?: number | null
}

type Mode = "pdf" | "slides" | "none"

const READER_PREF_KEY = "tb-reader-mode"
const PAGE_MEM_PREFIX = "tb-page:"

function detectInitialNativeMode(): boolean {
  if (typeof window === "undefined") return false
  try {
    const saved = localStorage.getItem(READER_PREF_KEY)
    if (saved === "native") return true
    if (saved === "flow") return false
  } catch {
    // 忽略隐私模式异常
  }
  const nav = window.navigator as Navigator & { pdfViewerEnabled?: boolean }
  if (nav.pdfViewerEnabled === false) return false
  if (window.innerWidth < 768) return false
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent)) return false
  return true
}

function resolveClientBookId(fallbackParamId?: string | null): string | null {
  if (typeof window !== "undefined") {
    const url = new URL(window.location.href)
    const qId = url.searchParams.get("id")
    if (qId && qId !== "_shell") return qId
    const m = /^\/preview\/([^/?#]+)/.exec(url.pathname)
    if (m && m[1] && m[1] !== "_shell") {
      return decodeURIComponent(m[1])
    }
  }
  if (fallbackParamId && fallbackParamId !== "_shell") return fallbackParamId
  return null
}

function flattenOutline(items: OutlineItem[], depth = 0, acc: FlatOutline[] = []): FlatOutline[] {
  for (const it of items) {
    if (it.title?.trim()) {
      acc.push({ title: it.title.trim(), depth, dest: it.dest })
    }
    if (it.items?.length && depth < 2) {
      flattenOutline(it.items, depth + 1, acc)
    }
  }
  return acc
}

export function PreviewClient({ params }: { params: Promise<{ id: string }> }) {
  const { t } = useLang()
  const [id, setId] = useState<string | null>(null)
  const [book, setBook] = useState<BookDetail | null>(null)
  const [mode, setMode] = useState<Mode | null>(null)
  const [native, setNative] = useState<boolean>(false)
  const [title, setTitle] = useState<string>("")

  const [numPages, setNumPages] = useState(0)
  const [page, setPage] = useState(1)
  const [pageDraft, setPageDraft] = useState("1")
  const [loaded, setLoaded] = useState(0)
  const [total, setTotal] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [rotation, setRotation] = useState(0)
  const [renderTick, setRenderTick] = useState(0)
  const [loadTick, setLoadTick] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [rendering, setRendering] = useState(false)

  const [outline, setOutline] = useState<FlatOutline[]>([])
  const [showToc, setShowToc] = useState(false)
  const [showAudio, setShowAudio] = useState(false)
  const [playingAudioIdx, setPlayingAudioIdx] = useState<number | null>(null)
  const [isFullscreen, setIsFullscreen] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const docRef = useRef<PDFDocumentProxy | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const renderTaskRef = useRef<{ cancel: () => void } | null>(null)
  const fitScaleRef = useRef(1)

  // 解析真实教材 ID 与设备默认阅读器模式
  useEffect(() => {
    let alive = true
    const immediate = resolveClientBookId(null)
    const initialNative = detectInitialNativeMode()
    if (immediate) {
      setId(immediate)
      setNative(initialNative)
    } else {
      params.then((p) => {
        if (!alive) return
        setId(resolveClientBookId(p.id))
        setNative(initialNative)
      })
    }
    return () => {
      alive = false
    }
  }, [params])

  // 全屏状态同步
  useEffect(() => {
    const onFsChange = () => setIsFullscreen(!!document.fullscreenElement)
    document.addEventListener("fullscreenchange", onFsChange)
    return () => document.removeEventListener("fullscreenchange", onFsChange)
  }, [])

  // 单次统一拉取教材元数据（标题、PDF 大小、幻灯片信息、配套音频）
  useEffect(() => {
    if (!id) return
    let alive = true
    fetch(apiUrl(`/api/book/${id}`))
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: BookDetail) => {
        if (!alive) return
        setBook(d)
        if (d.title) setTitle(d.title)
        setMode(
          d.slidesBase && (d.slideCount ?? 0) > 0
            ? "slides"
            : d.resType === "student" || !d.resType || (d.size ?? 0) > 0
              ? "pdf"
              : "none",
        )
      })
      .catch(() => {
        if (!alive) return
        // 元数据瞬时不可达时默认尝试 PDF 流
        setMode("pdf")
      })
    return () => {
      alive = false
    }
  }, [id])

  const go = useCallback(
    (n: number) => {
      const clamped = Math.min(numPages || 1, Math.max(1, Math.trunc(n)))
      setPage(clamped)
      setPageDraft(String(clamped))
      wrapRef.current?.scrollTo({ top: 0 })
      if (id) {
        try {
          localStorage.setItem(`${PAGE_MEM_PREFIX}${id}`, String(clamped))
        } catch {
          // 忽略
        }
      }
    },
    [numPages, id],
  )

  // 打开 PDF 文档（Range 分块渐进加载 + 恢复上次阅读页 + 解析目录书签）
  useEffect(() => {
    if (!id || mode !== "pdf" || native) return
    let cancelled = false
    setError(null)
    setLoaded(0)
    setTotal(0)
    setNumPages(0)
    setOutline([])
    docRef.current = null

    ;(async () => {
      try {
        const pdfjs = await import("pdfjs-dist")
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs"
        const task = pdfjs.getDocument({
          url: apiUrl(`/api/download/${id}?inline=1`),
          rangeChunkSize: 524288,
          cMapUrl: "/cmaps/",
          cMapPacked: true,
        })
        task.onProgress = ({ loaded: l, total: tot }: { loaded: number; total: number }) => {
          if (!cancelled) {
            setLoaded(l)
            setTotal(tot)
          }
        }
        const doc = await task.promise
        if (cancelled) {
          doc.destroy()
          return
        }
        docRef.current = doc
        setNumPages(doc.numPages)

        // 恢复上次阅读页码
        let initialPage = 1
        try {
          const savedPage = Number.parseInt(localStorage.getItem(`${PAGE_MEM_PREFIX}${id}`) ?? "1", 10)
          if (Number.isFinite(savedPage) && savedPage >= 1 && savedPage <= doc.numPages) {
            initialPage = savedPage
          }
        } catch {
          // 忽略
        }
        setPage(initialPage)
        setPageDraft(String(initialPage))

        // 异步解析 PDF 内置书签目录（若无内置书签则自动使用官方 ebook_mapping 章节目录）
        doc
          .getOutline()
          .then((raw) => {
            if (!cancelled && Array.isArray(raw) && raw.length > 0) {
              setOutline(flattenOutline(raw as OutlineItem[]))
            }
          })
          .catch(() => {})

        const firstPage = await doc.getPage(initialPage)
        if (cancelled) return
        const vp = firstPage.getViewport({ scale: 1, rotation })
        const w = wrapRef.current?.clientWidth ?? 800
        fitScaleRef.current = Math.min(2.2, Math.max(0.4, (w - 32) / vp.width))
        setRenderTick((tk) => tk + 1)
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "加载失败")
      }
    })()

    return () => {
      cancelled = true
      renderTaskRef.current?.cancel()
      docRef.current?.destroy()
      docRef.current = null
    }
    // rotation 变更仅重渲染当前页，不重新打开文档
  }, [id, loadTick, native, mode])

  // 渲染当前页 + 后台静默预热下一页（翻页零等待）
  useEffect(() => {
    const doc = docRef.current
    const canvas = canvasRef.current
    if (!doc || !canvas || numPages === 0 || mode !== "pdf" || native) return
    let cancelled = false
    setRendering(true)
    renderTaskRef.current?.cancel()

    ;(async () => {
      try {
        const p = await doc.getPage(page)
        if (cancelled) return
        const scale = fitScaleRef.current * zoom
        const vp = p.getViewport({ scale, rotation })
        const dpr = Math.min(2, window.devicePixelRatio || 1)
        canvas.width = Math.floor(vp.width * dpr)
        canvas.height = Math.floor(vp.height * dpr)
        canvas.style.width = `${Math.floor(vp.width)}px`
        canvas.style.height = `${Math.floor(vp.height)}px`
        const ctx = canvas.getContext("2d")
        if (!ctx) return
        const task = p.render({
          canvasContext: ctx,
          viewport: vp,
          transform: [dpr, 0, 0, dpr, 0, 0],
        })
        renderTaskRef.current = task
        await task.promise
        if (!cancelled) {
          setRendering(false)
          // 静默预取下一页，提升连续阅读流畅度
          if (page < numPages) {
            doc.getPage(page + 1).catch(() => {})
          }
        }
      } catch (e) {
        const name = (e as { name?: string })?.name
        if (!cancelled && name !== "RenderingCancelledException") {
          setRendering(false)
          setError(t("renderFail"))
        } else if (name === "RenderingCancelledException") {
          setRendering(false)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [page, zoom, rotation, renderTick, numPages, native, mode, t])

  // 容器尺寸变化时重算自适应宽度缩放
  useEffect(() => {
    const el = wrapRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    let timer: ReturnType<typeof setTimeout>
    const ro = new ResizeObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const doc = docRef.current
        if (!doc) return
        doc
          .getPage(page)
          .then((p) => {
            const vp = p.getViewport({ scale: 1, rotation })
            fitScaleRef.current = Math.min(2.2, Math.max(0.4, (el.clientWidth - 32) / vp.width))
            setRenderTick((tk) => tk + 1)
          })
          .catch(() => {})
      }, 150)
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      clearTimeout(timer)
    }
  }, [page, rotation])

  // 键盘快捷键（左右方向键 / PageUp / PageDown 翻页，但不在输入框聚焦时拦截）
  useEffect(() => {
    if (mode !== "pdf" || native) return
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === "INPUT" || tag === "TEXTAREA") return
      if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault()
        go(page - 1)
      } else if (e.key === "ArrowRight" || e.key === "PageDown") {
        e.preventDefault()
        go(page + 1)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [go, page, mode, native])

  async function jumpToOutlineItem(item: FlatOutline) {
    if (typeof item.page === "number" && item.page >= 1) {
      go(item.page)
      setShowToc(false)
      return
    }
    const doc = docRef.current
    if (!doc || !item.dest) return
    try {
      const destArray =
        typeof item.dest === "string" ? await doc.getDestination(item.dest) : item.dest
      if (Array.isArray(destArray) && destArray[0]) {
        const pageIndex = await doc.getPageIndex(destArray[0] as never)
        go(pageIndex + 1)
        setShowToc(false)
      }
    } catch {
      // 个别异常书签忽略
    }
  }

  function toggleReaderMode() {
    setNative((cur) => {
      const next = !cur
      try {
        localStorage.setItem(READER_PREF_KEY, next ? "native" : "flow")
      } catch {
        // 忽略
      }
      return next
    })
  }

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      rootRef.current?.requestFullscreen?.().catch(() => {})
    } else {
      document.exitFullscreen?.().catch(() => {})
    }
  }

  function commitPageDraft() {
    const n = Number.parseInt(pageDraft.trim(), 10)
    if (Number.isFinite(n) && n >= 1) {
      go(n)
    } else {
      setPageDraft(String(page))
    }
  }

  const effectiveOutline: FlatOutline[] =
    outline.length > 0
      ? outline
      : (book?.chapters ?? []).map((c) => ({
          title: c.title,
          depth: c.depth,
          dest: null,
          page: c.page,
        }))

  const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0
  const loading = mode === "pdf" && !native && numPages === 0 && !error
  const displayTitle = title || t("previewTitle")
  const audios = book?.audios ?? []
  const activeAudio =
    playingAudioIdx !== null && audios[playingAudioIdx] ? audios[playingAudioIdx] : null

  return (
    <div ref={rootRef} className="min-h-[100dvh] flex flex-col bg-muted/50 dark:bg-background">
      {/* 顶部工具栏 */}
      <header className="relative shrink-0 border-b bg-background z-20">
        <div className="h-12 px-3 flex items-center gap-1.5 sm:gap-2">
          <Link
            href="/"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-muted transition-colors"
            aria-label={t("backHome")}
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <h1 className="flex-1 min-w-0 truncate text-sm font-medium" title={displayTitle}>
            {displayTitle}
          </h1>

          {mode === "pdf" &&
            (native ? (
              <a
                href={apiUrl(`/api/download/${id ?? ""}?inline=1`)}
                target="_blank"
                rel="noreferrer"
                className="hidden sm:inline-flex h-8 items-center rounded-md border px-2.5 text-[13px] text-muted-foreground hover:bg-muted transition-colors"
              >
                {t("openNew")}
              </a>
            ) : (
              <>
                {/* 章节目录按钮 */}
                {effectiveOutline.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowToc((v) => !v)
                      setShowAudio(false)
                    }}
                    className={`inline-flex h-8 items-center gap-1 rounded-md border px-2 text-[13px] transition-colors ${
                      showToc ? "bg-primary text-primary-foreground border-primary" : "text-muted-foreground hover:bg-muted"
                    }`}
                    title={t("toc")}
                    aria-label={t("toc")}
                  >
                    <ListBullets className="h-4 w-4" />
                    <span className="hidden md:inline">{t("toc")}</span>
                  </button>
                )}

                {/* 页码控制器（草稿输入，支持完整退格编辑与回车跳转） */}
                <div className="flex items-center rounded-md border text-[13px] tabular-nums">
                  <button
                    type="button"
                    className="h-8 w-7 sm:w-8 inline-flex items-center justify-center hover:bg-muted rounded-l-md disabled:opacity-40 transition-colors"
                    onClick={() => go(page - 1)}
                    disabled={page <= 1 || !numPages}
                    aria-label={t("prevPage")}
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <input
                    value={pageDraft}
                    inputMode="numeric"
                    onChange={(e) => setPageDraft(e.target.value.replace(/[^\d]/g, ""))}
                    onBlur={commitPageDraft}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.currentTarget.blur()
                        commitPageDraft()
                      }
                    }}
                    className="w-10 h-8 text-center bg-transparent outline-none"
                    aria-label={t("pageInput")}
                  />
                  <span className="pr-2 text-muted-foreground">/ {numPages || "…"}</span>
                  <button
                    type="button"
                    className="h-8 w-7 sm:w-8 inline-flex items-center justify-center hover:bg-muted rounded-r-md disabled:opacity-40 transition-colors"
                    onClick={() => go(page + 1)}
                    disabled={page >= numPages || !numPages}
                    aria-label={t("nextPage")}
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>

                {/* 缩放 + 适应宽度 + 旋转 */}
                <div className="hidden sm:flex items-center rounded-md border text-[13px]">
                  <button
                    type="button"
                    className="h-8 w-8 inline-flex items-center justify-center hover:bg-muted rounded-l-md disabled:opacity-40 transition-colors"
                    onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.15).toFixed(2)))}
                    disabled={zoom <= 0.5}
                    aria-label={t("zoomOut")}
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoom(1)}
                    className="w-12 h-8 text-center tabular-nums text-muted-foreground hover:bg-muted transition-colors"
                    title={t("fitWidth")}
                  >
                    {Math.round(zoom * 100)}%
                  </button>
                  <button
                    type="button"
                    className="h-8 w-8 inline-flex items-center justify-center hover:bg-muted disabled:opacity-40 transition-colors"
                    onClick={() => setZoom((z) => Math.min(2.5, +(z + 0.15).toFixed(2)))}
                    disabled={zoom >= 2.5}
                    aria-label={t("zoomIn")}
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    className="h-8 w-8 inline-flex items-center justify-center border-l hover:bg-muted rounded-r-md transition-colors text-muted-foreground"
                    onClick={() => setRotation((r) => (r + 90) % 360)}
                    aria-label={t("rotatePage")}
                    title={t("rotatePage")}
                  >
                    <ArrowClockwise className="h-3.5 w-3.5" />
                  </button>
                </div>
              </>
            ))}

          {/* 配套听力抽屉按钮 */}
          {audios.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setShowAudio((v) => !v)
                setShowToc(false)
              }}
              className={`inline-flex h-8 items-center gap-1 rounded-md border px-2 text-[13px] transition-colors ${
                showAudio ? "bg-primary text-primary-foreground border-primary" : "text-muted-foreground hover:bg-muted"
              }`}
              title={t("audios", { n: audios.length })}
            >
              <FileAudio className="h-4 w-4" />
              <span className="hidden lg:inline">{t("audioList")}</span>
            </button>
          )}

          {/* 预览模式切换（原生 / 流式阅读器） */}
          {mode === "pdf" && (
            <button
              type="button"
              onClick={toggleReaderMode}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[13px] text-muted-foreground hover:bg-muted transition-colors"
              title={native ? t("switchToFlow") : t("switchToNative")}
            >
              {native ? <FileText className="h-4 w-4" /> : <Globe className="h-4 w-4" />}
              <span className="hidden md:inline">{native ? t("flowReader") : t("nativePreview")}</span>
            </button>
          )}

          {mode === "slides" && (
            <span className="inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[13px] text-muted-foreground">
              <Images className="h-4 w-4" aria-hidden />
              <span className="hidden sm:inline">{t("slidesReader")}</span>
            </span>
          )}

          {/* 全屏切换 */}
          <button
            type="button"
            onClick={toggleFullscreen}
            className="hidden sm:inline-flex h-8 w-8 items-center justify-center rounded-md border text-muted-foreground hover:bg-muted transition-colors"
            aria-label={isFullscreen ? t("exitFullscreen") : t("fullscreen")}
            title={isFullscreen ? t("exitFullscreen") : t("fullscreen")}
          >
            {isFullscreen ? <ArrowsIn className="h-4 w-4" /> : <ArrowsOut className="h-4 w-4" />}
          </button>

          <ThemeToggle />
          <LangToggle />

          {/* 极速流式下载（带分块进度条与断点续传） */}
          {id && mode === "pdf" && (
            <button
              type="button"
              onClick={() => triggerBookDownload(id, displayTitle, t("dlFailed"))}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-[13px] font-medium text-primary-foreground hover:opacity-90 active:scale-[0.98] transition-all"
            >
              <DownloadSimple className="h-4 w-4" />
              <span className="hidden sm:inline">{t("download")}</span>
            </button>
          )}
        </div>

        {/* 字节级渐进加载进度条 */}
        {mode === "pdf" && !native && total > 0 && pct < 100 && (
          <div
            className="absolute bottom-0 left-0 h-[2px] bg-primary transition-all duration-300"
            style={{ width: `${pct}%` }}
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
          />
        )}

        {/* 浮层面板：PDF 章节目录（内置书签或官方 ebook_mapping 章节目录） */}
        {showToc && effectiveOutline.length > 0 && (
          <div className="absolute left-3 top-13 z-30 w-72 max-h-[70vh] overflow-y-auto rounded-lg border bg-popover p-2 shadow-lg">
            <ul className="space-y-0.5 text-xs">
              {effectiveOutline.map((item, idx) => (
                <li key={idx}>
                  <button
                    type="button"
                    onClick={() => jumpToOutlineItem(item)}
                    style={{ paddingLeft: `${8 + item.depth * 12}px` }}
                    className="w-full flex items-center justify-between gap-2 text-left py-1.5 pr-2 rounded hover:bg-muted transition-colors"
                    title={item.title}
                  >
                    <span className="truncate">{item.title}</span>
                    {typeof item.page === "number" && (
                      <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                        P{item.page}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* 浮层面板：教材配套听力边看边听 */}
        {showAudio && audios.length > 0 && (
          <div className="absolute right-3 top-13 z-30 w-80 max-w-[calc(100vw-1.5rem)] max-h-[70vh] flex flex-col rounded-lg border bg-popover p-2.5 shadow-lg">
            <div className="text-xs font-medium mb-2 px-1">{t("audios", { n: audios.length })}</div>
            {activeAudio && (
              <div className="mb-2 rounded-md border bg-muted/40 p-2 space-y-1">
                <div className="text-[11px] font-medium truncate text-primary">{activeAudio.title}</div>
                <audio
                  key={activeAudio.url}
                  src={apiUrl(`/api/proxy?url=${encodeURIComponent(activeAudio.url)}`)}
                  controls
                  autoPlay
                  onEnded={() =>
                    setPlayingAudioIdx((cur) =>
                      cur !== null && cur + 1 < audios.length ? cur + 1 : null,
                    )
                  }
                  className="h-8 w-full"
                />
              </div>
            )}
            <ul className="overflow-y-auto space-y-1 text-xs">
              {audios.map((a, idx) => {
                const isCur = playingAudioIdx === idx
                return (
                  <li
                    key={idx}
                    className={`flex items-center gap-1.5 rounded px-2 py-1.5 ${
                      isCur ? "bg-primary/10 font-medium" : "hover:bg-muted"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setPlayingAudioIdx(isCur ? null : idx)}
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-primary hover:bg-muted"
                      aria-label={isCur ? t("pauseAudio") : t("playAudio")}
                    >
                      {isCur ? <Pause className="h-3.5 w-3.5" weight="fill" /> : <Play className="h-3.5 w-3.5" weight="fill" />}
                    </button>
                    <span className="flex-1 truncate" title={a.title}>
                      {a.title}
                    </span>
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </header>

      {/* 阅读主视图 */}
      {mode === "pdf" ? (
        native ? (
          id && (
            <iframe
              key={id}
              src={apiUrl(`/api/download/${id}?inline=1`)}
              title={t("nativeFrameTitle")}
              className="flex-1 w-full bg-background"
            />
          )
        ) : (
          <div ref={wrapRef} className="flex-1 overflow-auto">
            <div className="mx-auto w-fit px-3 sm:px-4 py-4 sm:py-6">
              {error ? (
                <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                  <p>{t("loadFail", { msg: error })}</p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setError(null)
                        docRef.current?.destroy()
                        docRef.current = null
                        setNumPages(0)
                        setLoadTick((tk) => tk + 1)
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border px-3 h-8 hover:bg-muted transition-colors"
                    >
                      <ArrowClockwise className="h-4 w-4" />
                      {t("retry")}
                    </button>
                    <button
                      type="button"
                      onClick={toggleReaderMode}
                      className="inline-flex items-center gap-1.5 rounded-md border px-3 h-8 hover:bg-muted transition-colors"
                    >
                      <ArrowsHorizontal className="h-4 w-4" />
                      {t("nativePreview")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="relative">
                  <canvas
                    ref={canvasRef}
                    className="block rounded-sm bg-white shadow-[0_18px_44px_-20px_rgba(41,37,36,0.45)]"
                  />
                  {(loading || rendering) && (
                    <div className="absolute inset-0 flex items-center justify-center" aria-hidden>
                      <div className="rounded-md bg-background/90 border px-3 py-1.5 text-xs text-muted-foreground">
                        {loading ? t("loadingPct", { n: pct }) : t("rendering")}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )
      ) : mode === "slides" && book?.slidesBase ? (
        <SlidesReader base={book.slidesBase} totalCount={Math.min(book.slideCount ?? 0, 240)} />
      ) : mode === "none" ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 text-sm text-muted-foreground px-4 text-center">
          <WarningCircle className="h-6 w-6" aria-hidden />
          <p>{t("noPreview")}</p>
        </div>
      ) : (
        <div className="flex-1 flex items-center justify-center">
          <div className="rounded-md bg-background/90 border px-3 py-1.5 text-xs text-muted-foreground">
            {t("loading")}…
          </div>
        </div>
      )}

      <DownloadTray />
    </div>
  )
}

/** 逐页幻灯片阅读器：r1 → r2 → /api/proxy 三级镜像自动降级 + 快速跳页定位 */
function SlidesReader({ base, totalCount }: { base: string; totalCount: number }) {
  const { t } = useLang()
  const [maxUsable, setMaxUsable] = useState<number>(Number.MAX_SAFE_INTEGER)
  const [firstReady, setFirstReady] = useState(false)
  const [prevBase, setPrevBase] = useState(base)

  if (prevBase !== base) {
    setPrevBase(base)
    setFirstReady(false)
    setMaxUsable(Number.MAX_SAFE_INTEGER)
  }

  const count = Math.min(totalCount, maxUsable)
  if (count < 1) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-sm text-muted-foreground px-4 text-center">
        <WarningCircle className="h-6 w-6" aria-hidden />
        <p>{t("noPreview")}</p>
      </div>
    )
  }

  return (
    <div className="flex-1 overflow-auto">
      <div className="mx-auto w-fit max-w-full px-4 py-6 space-y-4">
        {Array.from({ length: count }, (_, i) => i + 1).map((n) => (
          <SlideImg
            key={n}
            n={n}
            base={base}
            total={totalCount}
            onFirstReady={() => setFirstReady(true)}
            onBroken={() => setMaxUsable((m) => Math.min(m, n - 1))}
            showSkeleton={n === 1 && !firstReady}
          />
        ))}
        {count < totalCount && (
          <p className="text-center text-xs text-muted-foreground pb-4">
            {t("slideOf", { cur: count, total: totalCount })}
          </p>
        )}
      </div>
      {!firstReady && count > 0 && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 rounded-md bg-background/90 border px-3 py-1.5 text-xs text-muted-foreground shadow-sm">
          {t("loading")}…
        </div>
      )}
    </div>
  )
}

function SlideImg({
  n,
  base,
  total,
  onFirstReady,
  onBroken,
  showSkeleton,
}: {
  n: number
  base: string
  total: number
  onFirstReady: () => void
  onBroken: () => void
  showSkeleton: boolean
}) {
  const { t } = useLang()
  const [step, setStep] = useState(0) // 0=r1 直连，1=r2 镜像直连，2=本站边缘代理，3=终止
  const src =
    step === 0
      ? `https://r1-ndr.ykt.cbern.com.cn/${base}/${n}.jpg`
      : step === 1
        ? `https://r2-ndr.ykt.cbern.com.cn/${base}/${n}.jpg`
        : apiUrl(`/api/proxy?url=${encodeURIComponent(`https://r1-ndr.ykt.cbern.com.cn/${base}/${n}.jpg`)}`)

  if (step >= 3) return null

  return (
    <div id={`slide-${n}`} className="relative">
      {showSkeleton && <div className="absolute inset-0 rounded-md bg-muted animate-pulse" aria-hidden />}
      <img
        src={src}
        alt={t("slideOf", { cur: n, total })}
        loading={n <= 3 ? "eager" : "lazy"}
        referrerPolicy="no-referrer"
        onLoad={n === 1 ? onFirstReady : undefined}
        onError={() => (step < 2 ? setStep((s) => s + 1) : onBroken())}
        className="block w-full max-w-3xl rounded-sm bg-white shadow-[0_18px_44px_-20px_rgba(41,37,36,0.45)]"
      />
      <span className="absolute top-2 right-2 rounded bg-background/85 border px-1.5 text-[10px] tabular-nums text-muted-foreground">
        {n}/{total}
      </span>
    </div>
  )
}
