"use client"

import {
  ArrowClockwise,
  CaretDown,
  CaretUp,
  CheckCircle,
  CircleNotch,
  DownloadSimple,
  X,
  XCircle,
} from "@phosphor-icons/react/dist/ssr"
import { Progress } from "@/components/ui/progress"
import { Button } from "@/components/ui/button"
import { useDownloadStore } from "@/lib/download-store"
import {
  cancelAllDownloads,
  cancelDownload,
  formatSize,
  formatSpeed,
  triggerAnchorSave,
  triggerBookDownload,
} from "@/lib/download-client"
import { useLang } from "@/components/textbooks/lang"

export function DownloadTray() {
  const { t } = useLang()
  const tasks = useDownloadStore((s) => s.tasks)
  const collapsed = useDownloadStore((s) => s.collapsed)
  const setCollapsed = useDownloadStore((s) => s.setCollapsed)
  const remove = useDownloadStore((s) => s.remove)
  const clearFinished = useDownloadStore((s) => s.clearFinished)

  const list = Object.values(tasks).sort((a, b) => b.startedAt - a.startedAt)
  if (list.length === 0) return null

  const activeCount = list.filter((tk) => tk.status === "active").length
  const failedList = list.filter((tk) => tk.status === "error")
  const finished = list.filter((tk) => tk.status !== "active")

  return (
    <div className="fixed bottom-4 right-4 z-50 w-[21rem] max-w-[calc(100vw-2rem)] rounded-lg border bg-popover shadow-lg">
      <div className="flex items-center gap-1.5 px-3.5 py-2.5 border-b">
        {activeCount > 0 && <CircleNotch className="h-4 w-4 animate-spin text-primary shrink-0" aria-hidden />}
        <span className="text-sm font-medium flex-1 truncate">
          {activeCount > 0 ? t("trayActive", { n: activeCount }) : t("trayDone")}
        </span>
        {activeCount > 1 && (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground"
            onClick={cancelAllDownloads}
          >
            {t("cancelAll")}
          </Button>
        )}
        {failedList.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-primary"
            onClick={() => {
              for (const tk of failedList) {
                void triggerBookDownload(tk.id, tk.name, t("dlFailed"))
              }
            }}
          >
            {t("retryFailed")}
          </Button>
        )}
        {finished.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground"
            onClick={clearFinished}
          >
            {t("clear")}
          </Button>
        )}
        <button
          type="button"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted transition-colors"
          onClick={() => setCollapsed(!collapsed)}
          aria-label={collapsed ? t("expandTray") : t("collapseTray")}
        >
          {collapsed ? <CaretUp className="h-3.5 w-3.5" /> : <CaretDown className="h-3.5 w-3.5" />}
        </button>
      </div>

      {!collapsed && (
        <ul className="max-h-72 overflow-y-auto p-2 space-y-2">
          {list.slice(0, 16).map((task) => {
            const pct = task.total > 0 ? Math.min(100, Math.round((task.received / task.total) * 100)) : 0
            const speedText = formatSpeed(task.speedBps)
            return (
              <li key={task.id} className="rounded-md border px-2.5 py-2">
                <div className="flex items-center gap-1.5">
                  <span className="flex-1 min-w-0 text-xs font-medium truncate" title={task.name}>
                    {task.name}
                  </span>
                  {task.status === "active" && (
                    <button
                      type="button"
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                      onClick={() => {
                        cancelDownload(task.id)
                        useDownloadStore.getState().cancel(task.id)
                      }}
                      aria-label={t("cancelDownload")}
                      title={t("cancelDownload")}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {task.status === "done" && task.blobUrl && (
                    <button
                      type="button"
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                      onClick={() => triggerAnchorSave(task.blobUrl!, task.suggestedName)}
                      aria-label={t("saveAgain")}
                      title={t("saveAgain")}
                    >
                      <DownloadSimple className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {task.status === "done" && (
                    <CheckCircle className="h-4 w-4 shrink-0 text-primary" aria-hidden />
                  )}
                  {(task.status === "error" || task.status === "cancelled") && (
                    <button
                      type="button"
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                      onClick={() => triggerBookDownload(task.id, task.name, t("dlFailed"))}
                      aria-label={t("retryDownload")}
                      title={t("retryDownload")}
                    >
                      <ArrowClockwise className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {task.status === "error" && (
                    <XCircle className="h-4 w-4 shrink-0 text-destructive" aria-label={t("dlFailed")} />
                  )}
                  {task.status !== "active" && (
                    <button
                      type="button"
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                      onClick={() => remove(task.id)}
                      aria-label={t("removeRecord")}
                      title={t("removeRecord")}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                {task.status === "active" && (
                  <>
                    <Progress value={pct} className="h-1.5 mt-2" aria-label={t("progressAria", { n: pct })} />
                    <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-muted-foreground tabular-nums">
                      <span>
                        {formatSize(task.received)}
                        {task.total ? ` / ${formatSize(task.total)}` : ""} · {pct}%
                      </span>
                      <span>
                        {[
                          speedText,
                          task.etaSec ? t("etaRemaining", { s: task.etaSec }) : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </div>
                  </>
                )}

                {task.status === "done" && (
                  <div className="mt-1 text-[10px] text-muted-foreground">
                    {t("doneSize", { size: formatSize(task.received) })}
                  </div>
                )}
                {task.status === "error" && (
                  <div className="mt-1 text-[10px] text-destructive truncate" title={task.error}>
                    {task.error ?? t("dlFailed")}
                  </div>
                )}
                {task.status === "cancelled" && (
                  <div className="mt-1 text-[10px] text-muted-foreground">{t("cancelled")}</div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
