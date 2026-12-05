"use client"

import { useEffect, useState } from "react"
import {
  BookOpen,
  Check,
  CircleNotch,
  DownloadSimple,
  FileAudio,
  Info,
  LinkSimple,
  Pause,
  Play,
  WarningCircle,
} from "@phosphor-icons/react/dist/ssr"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { formatSize } from "@/lib/download-client"
import { useDownloadStore } from "@/lib/download-store"
import { apiUrl } from "@/lib/api-base"
import { getCoverSrc } from "@/lib/static-covers"
import { useLang } from "@/components/textbooks/lang"
import { labelGrade, labelStage, labelSubject, labelVolume, TYPE_KEY } from "@/lib/i18n"

interface BookDetail {
  id: string
  title: string
  cover: string | null
  size: number
  audios: { title: string; url: string }[]
  resType?: "student" | "teacher" | "resource" | "thematic"
  slidesBase?: string | null
  slideCount?: number
}

interface Props {
  id: string | null
  meta: {
    stage: string
    grade: string
    subject: string
    version: string
    volume: string
    revised: boolean
  } | null
  onClose: () => void
  onDownload: (id: string, name: string) => void
}

export function BookDialog({ id, meta, onClose, onDownload }: Props) {
  const { lang, t } = useLang()
  const [detail, setDetail] = useState<BookDetail | null>(null)
  const [failed, setFailed] = useState(false)
  const [coverOk, setCoverOk] = useState(true)
  const [playingIdx, setPlayingIdx] = useState<number | null>(null)
  const [copied, setCopied] = useState(false)
  const [prevId, setPrevId] = useState<string | null>(id)

  if (prevId !== id) {
    setPrevId(id)
    setDetail(null)
    setFailed(false)
    setCoverOk(true)
    setPlayingIdx(null)
    setCopied(false)
  }

  useEffect(() => {
    if (!id) return
    let alive = true
    fetch(apiUrl(`/api/book/${id}`))
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: BookDetail) => {
        if (alive) setDetail(d)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [id])

  const loading = !!id && !detail && !failed
  const canDownload = !!detail && detail.size > 0
  const dlTask = useDownloadStore((s) => (id ? s.tasks[id] : undefined))
  const dlPct =
    dlTask && dlTask.total > 0 ? Math.min(100, Math.round((dlTask.received / dlTask.total) * 100)) : 0
  const activeAudio =
    playingIdx !== null && detail?.audios[playingIdx] ? detail.audios[playingIdx] : null

  function handleCopyLink() {
    if (!id) return
    const shareUrl = `${window.location.origin}/preview/${id}`
    navigator.clipboard?.writeText(shareUrl).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    }).catch(() => {})
  }

  return (
    <Dialog open={!!id} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto rounded-lg">
        <DialogHeader>
          <DialogTitle className="text-[15px] leading-snug pr-6 font-medium">
            {meta?.revised && (
              <span className="mr-2 inline-block align-middle rounded-[4px] border border-primary/25 bg-primary/10 px-1 py-px text-[10px] font-normal text-primary">
                {t("badgeRevised")}
              </span>
            )}
            {detail && detail.resType && detail.resType !== "student" && (
              <span className="mr-2 inline-block align-middle rounded-[4px] border bg-muted px-1 py-px text-[10px] font-normal text-muted-foreground">
                {t(TYPE_KEY[detail.resType])}
              </span>
            )}
            {detail?.title ?? t("detailTitle")}
          </DialogTitle>
          <DialogDescription className="sr-only">{t("detailDesc")}</DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex gap-4">
            <Skeleton className="h-44 w-32 shrink-0 rounded-md" />
            <div className="flex-1 space-y-3 pt-2">
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="h-9 w-full mt-4" />
            </div>
          </div>
        ) : detail ? (
          <div className="space-y-4">
            <div className="flex gap-4">
              <div className="w-32 shrink-0 aspect-[3/4] overflow-hidden rounded-lg border bg-muted flex items-center justify-center shadow-[0_10px_24px_-14px_rgba(41,37,36,0.3)]">
                {coverOk ? (
                  <img
                    src={getCoverSrc(detail.id)}
                    alt={t("coverOf", { title: detail.title })}
                    className="h-full w-full object-cover"
                    onError={(e) => {
                      const img = e.currentTarget
                      if (img.src.includes("/covers/")) {
                        img.src = apiUrl(`/api/cover/${detail.id}`)
                      } else {
                        setCoverOk(false)
                      }
                    }}
                  />
                ) : (
                  <span className="text-3xl font-medium text-muted-foreground/60">
                    {(detail.title || "·").slice(0, 1)}
                  </span>
                )}
              </div>
              <div className="flex-1 min-w-0 space-y-1.5 text-sm">
                {[
                  [t("fStage"), meta?.stage ? labelStage(meta.stage, lang) : ""],
                  [t("fGrade"), meta?.grade ? labelGrade(meta.grade, lang) : ""],
                  [t("fSubject"), meta?.subject ? labelSubject(meta.subject, lang) : ""],
                  [t("fVersion"), meta?.version],
                  [t("fVolume"), meta?.volume ? labelVolume(meta.volume, lang) : ""],
                  detail.size > 0 ? [t("fSize"), formatSize(detail.size)] : null,
                ]
                  .filter((row): row is [string, string] => !!row && !!row[1])
                  .map(([k, v]) => (
                    <div key={k} className="flex gap-3">
                      <span className="w-16 shrink-0 text-muted-foreground">{k}</span>
                      <span className="truncate">{v}</span>
                    </div>
                  ))}
              </div>
            </div>

            <div className="flex gap-2">
              {canDownload ? (
                <Button
                  variant={dlTask?.status === "active" ? "secondary" : "default"}
                  className="flex-1 rounded-md active:scale-[0.98] tabular-nums"
                  onClick={() => onDownload(detail.id, detail.title)}
                >
                  {dlTask?.status === "active" ? (
                    <>
                      <CircleNotch className="mr-1.5 h-4 w-4 animate-spin" aria-hidden />
                      {dlPct > 0 ? `${dlPct}%` : "…"}
                    </>
                  ) : dlTask?.status === "done" ? (
                    <>
                      <Check className="mr-1.5 h-4 w-4" aria-hidden />
                      {t("downloaded")}
                    </>
                  ) : (
                    <>
                      <DownloadSimple className="mr-1.5 h-4 w-4" aria-hidden />
                      {t("downloadPdf")}
                    </>
                  )}
                </Button>
              ) : (
                <div className="flex-1 flex items-center gap-1.5 rounded-md border bg-muted/50 px-3 text-xs text-muted-foreground">
                  <Info className="h-4 w-4 shrink-0" aria-hidden />
                  {t("noSourceFile")}
                </div>
              )}
              <Button
                variant="outline"
                className="flex-1 rounded-md bg-card active:scale-[0.98]"
                onClick={() => window.open(`/preview/${detail.id}`, "_blank", "noopener")}
              >
                <BookOpen className="mr-1.5 h-4 w-4" aria-hidden />
                {t("readOnline")}
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="shrink-0 rounded-md bg-card"
                onClick={handleCopyLink}
                aria-label={copied ? t("copiedLink") : t("copyLink")}
                title={copied ? t("copiedLink") : t("copyLink")}
              >
                {copied ? <Check className="h-4 w-4 text-primary" /> : <LinkSimple className="h-4 w-4" />}
              </Button>
            </div>

            {detail.audios.length > 0 && (
              <div>
                <Separator className="mb-3" />
                <div className="text-sm font-medium mb-2">{t("audios", { n: detail.audios.length })}</div>

                {activeAudio && (
                  <div className="mb-2.5 rounded-md border bg-muted/40 p-2 space-y-1.5">
                    <div className="text-xs font-medium truncate text-primary">{activeAudio.title}</div>
                    <audio
                      key={activeAudio.url}
                      src={apiUrl(`/api/proxy?url=${encodeURIComponent(activeAudio.url)}`)}
                      controls
                      autoPlay
                      onEnded={() =>
                        setPlayingIdx((cur) =>
                          cur !== null && cur + 1 < detail.audios.length ? cur + 1 : null,
                        )
                      }
                      className="h-8 w-full"
                    />
                  </div>
                )}

                <ScrollArea className="max-h-56">
                  <ul className="space-y-1 pr-3">
                    {detail.audios.map((a, i) => {
                      const isCur = playingIdx === i
                      return (
                        <li
                          key={i}
                          className={`flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm transition-colors ${
                            isCur ? "bg-primary/10 text-foreground" : "bg-muted/60"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => setPlayingIdx(isCur ? null : i)}
                            className="shrink-0 inline-flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted text-primary"
                            aria-label={`${isCur ? t("pauseAudio") : t("playAudio")}: ${a.title}`}
                            title={isCur ? t("pauseAudio") : t("playAudio")}
                          >
                            {isCur ? (
                              <Pause className="h-3.5 w-3.5" weight="fill" aria-hidden />
                            ) : (
                              <Play className="h-3.5 w-3.5" weight="fill" aria-hidden />
                            )}
                          </button>
                          <FileAudio className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                          <span className="flex-1 truncate" title={a.title}>
                            {a.title}
                          </span>
                          <a
                            href={apiUrl(
                              `/api/proxy?dl=1&name=${encodeURIComponent(
                                a.title.endsWith(".mp3") ? a.title : `${a.title}.mp3`,
                              )}&url=${encodeURIComponent(a.url)}`,
                            )}
                            className="shrink-0 inline-flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted"
                            aria-label={`${t("downloadAudio")}: ${a.title}`}
                            title={t("downloadAudio")}
                          >
                            <DownloadSimple className="h-3.5 w-3.5" aria-hidden />
                          </a>
                        </li>
                      )
                    })}
                  </ul>
                </ScrollArea>
              </div>
            )}
          </div>
        ) : (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <WarningCircle className="h-4 w-4" aria-hidden />
            {t("detailFail")}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
