"use client"

// 客户端极速并发分块下载引擎（一键直下 + 多本同时并行下载 + 适配 Cloudflare Workers 边缘架构）：
//
// 1. 一键直下（不弹「选择保存位置」模态框阻塞交互）：
//    - 点击任意教材下载按钮立即在后台启动下载并展示进度托盘；
//    - 下载完成后自动触发浏览器默认下载目录保存（Blob <a download>），并短暂保留 Blob 链接供一键再次保存。
// 2. 全局公平并发分块调度器（支持多本教材真正同时并行下载）：
//    - 全局最多 6 个并发分块连接，单本最多 4 并发 × 4MB Range 分块；
//    - 下载第 1 本时点击第 2、3 本立即并发启动，按任务轮转公平分配连接槽位，绝不互相阻塞或饿死；
//    - 在 Cloudflare Workers 上每块 4MB 仅消耗 1 次上游子请求与 <4MB 内存，可命中边缘缓存。
// 3. 单块独立重试 + 单流断点续传兜底 + 并发保存防拦截错峰触发。

import { apiUrl } from "./api-base"
import { useDownloadStore } from "./download-store"

export interface StreamOptions {
  taskId: string
  url: string
  suggestedName: string
  signal: AbortSignal
  onProgress?: (received: number, total: number) => void
}

const MAX_RESUMES = 3
const PARALLEL_THRESHOLD_BYTES = 5 * 1024 * 1024
const PARALLEL_CHUNK_BYTES = 4 * 1024 * 1024
const MAX_GLOBAL_CHUNK_SLOTS = 6
const MAX_TASK_CONCURRENCY = 4

function isAbort(e: unknown): boolean {
  return (
    (e instanceof DOMException && e.name === "AbortError") ||
    (e as { name?: string })?.name === "AbortError"
  )
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export function cleanDownloadName(name: string): string {
  const base = name.replace(/[\\/:*?"<>|\r\n]+/g, " ").replace(/\s+/g, " ").trim() || "textbook"
  return base.toLowerCase().endsWith(".pdf") ? base : `${base}.pdf`
}

// ---- 全局公平轮转分块槽位调度器（确保多本同时下载时每本都能立刻并发推进） ----

interface SlotWaiter {
  taskId: string
  signal: AbortSignal
  resolve: () => void
  reject: (err: unknown) => void
  onAbort: () => void
}

class FairChunkScheduler {
  private active = 0
  private readonly queues = new Map<string, SlotWaiter[]>()
  private readonly taskOrder: string[] = []
  private rrCursor = 0

  acquire(taskId: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"))
    }
    if (this.active < MAX_GLOBAL_CHUNK_SLOTS) {
      this.active++
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      let q = this.queues.get(taskId)
      if (!q) {
        q = []
        this.queues.set(taskId, q)
        this.taskOrder.push(taskId)
      }
      const waiter: SlotWaiter = {
        taskId,
        signal,
        resolve,
        reject,
        onAbort: () => {
          const list = this.queues.get(taskId)
          if (list) {
            const idx = list.indexOf(waiter)
            if (idx !== -1) list.splice(idx, 1)
            if (list.length === 0) this.removeTaskQueue(taskId)
          }
          reject(new DOMException("Aborted", "AbortError"))
        },
      }
      signal.addEventListener("abort", waiter.onAbort, { once: true })
      q.push(waiter)
    })
  }

  release(): void {
    this.active = Math.max(0, this.active - 1)
    while (this.active < MAX_GLOBAL_CHUNK_SLOTS && this.taskOrder.length > 0) {
      const idx = this.rrCursor % this.taskOrder.length
      const taskId = this.taskOrder[idx]
      const q = this.queues.get(taskId)
      if (!q || q.length === 0) {
        this.removeTaskQueue(taskId)
        continue
      }
      const waiter = q.shift()!
      waiter.signal.removeEventListener("abort", waiter.onAbort)
      if (q.length === 0) {
        this.removeTaskQueue(taskId)
      } else {
        this.rrCursor = (idx + 1) % this.taskOrder.length
      }
      if (waiter.signal.aborted) continue
      this.active++
      waiter.resolve()
    }
  }

  private removeTaskQueue(taskId: string) {
    this.queues.delete(taskId)
    const pos = this.taskOrder.indexOf(taskId)
    if (pos !== -1) {
      this.taskOrder.splice(pos, 1)
      if (this.rrCursor > pos) this.rrCursor--
      if (this.taskOrder.length === 0) this.rrCursor = 0
    }
  }
}

const chunkScheduler = new FairChunkScheduler()

// ---- 并发浏览器保存队列（错峰 260ms 触发，防止多本同时下完被浏览器防多文件下载策略吞掉） ----

let saveChain: Promise<void> = Promise.resolve()

export function triggerAnchorSave(blobUrl: string, suggestedName: string): void {
  const a = document.createElement("a")
  a.href = blobUrl
  a.download = suggestedName
  a.rel = "noopener"
  a.style.display = "none"
  document.body.appendChild(a)
  a.click()
  a.remove()
}

function enqueueAutoSave(blobUrl: string, suggestedName: string): void {
  saveChain = saveChain
    .then(async () => {
      triggerAnchorSave(blobUrl, suggestedName)
      await sleep(260)
    })
    .catch(() => {})
}

// ---- Range 探测与并发分块下载 ----

async function probeRangeCapability(
  url: string,
  signal: AbortSignal,
): Promise<{ total: number; rangeSupported: boolean } | null> {
  try {
    const res = await fetch(url, { method: "HEAD", signal })
    if (!res.ok) return null
    const total = Number(res.headers.get("content-length") ?? 0)
    const rangeSupported = (res.headers.get("accept-ranges") ?? "").toLowerCase().includes("bytes")
    if (total > 0) return { total, rangeSupported }
  } catch (e) {
    if (isAbort(e)) throw e
  }
  return null
}

async function fetchRangePart(
  taskId: string,
  url: string,
  start: number,
  end: number,
  signal: AbortSignal,
  onDelta: (bytes: number) => void,
): Promise<Uint8Array> {
  const expected = end - start + 1
  let lastErr: unknown = new Error("分块下载失败")

  for (let attempt = 0; attempt <= MAX_RESUMES; attempt++) {
    if (attempt > 0) await sleep(350 * attempt)
    let countedThisAttempt = 0
    await chunkScheduler.acquire(taskId, signal)
    try {
      const res = await fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
        signal,
      })
      if (res.status !== 206 || !res.body) {
        res.body?.cancel().catch(() => {})
        throw new Error(`HTTP ${res.status}`)
      }

      const out = new Uint8Array(expected)
      let offset = 0
      const reader = res.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (offset + value.byteLength > expected) {
            throw new Error("分块超出预期长度")
          }
          out.set(value, offset)
          offset += value.byteLength
          countedThisAttempt += value.byteLength
          onDelta(value.byteLength)
        }
      } catch (e) {
        reader.cancel().catch(() => {})
        throw e
      }

      if (offset !== expected) {
        throw new Error(`分块不完整 (${offset}/${expected})`)
      }
      return out
    } catch (e) {
      if (countedThisAttempt > 0) onDelta(-countedThisAttempt)
      if (isAbort(e)) throw e
      lastErr = e
    } finally {
      chunkScheduler.release()
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("分块重试耗尽")
}

async function parallelRangeDownload(opts: StreamOptions, total: number): Promise<Blob> {
  const partCount = Math.ceil(total / PARALLEL_CHUNK_BYTES)
  const parts: (Uint8Array | null)[] = new Array(partCount).fill(null)
  let nextIdx = 0
  let received = 0

  opts.onProgress?.(0, total)

  const onDelta = (delta: number) => {
    received = Math.max(0, Math.min(total, received + delta))
    opts.onProgress?.(received, total)
  }

  const worker = async () => {
    for (;;) {
      if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError")
      const idx = nextIdx++
      if (idx >= partCount) return
      const start = idx * PARALLEL_CHUNK_BYTES
      const end = Math.min(total, (idx + 1) * PARALLEL_CHUNK_BYTES) - 1
      parts[idx] = await fetchRangePart(opts.taskId, opts.url, start, end, opts.signal, onDelta)
    }
  }

  const concurrency = Math.min(MAX_TASK_CONCURRENCY, partCount)
  await Promise.all(Array.from({ length: concurrency }, () => worker()))

  return new Blob(parts.filter((p): p is Uint8Array => p !== null) as BlobPart[], {
    type: "application/pdf",
  })
}

// ---- 单流 + 断点续传兜底通道 ----

async function fetchOnce(url: string, signal: AbortSignal, from: number): Promise<Response> {
  const headers: Record<string, string> = from > 0 ? { Range: `bytes=${from}-` } : {}
  const res = await fetch(url, { signal, headers })
  if (!res.ok || !res.body) throw new Error(`下载失败（HTTP ${res.status}）`)
  return res
}

function acceptsRanges(res: Response): boolean {
  return (res.headers.get("accept-ranges") ?? "").toLowerCase().includes("bytes")
}

async function readInto(
  body: ReadableStream<Uint8Array>,
  sink: (chunk: Uint8Array) => void,
  opts: StreamOptions,
  state: { received: number },
  total: number,
): Promise<void> {
  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      sink(value)
      state.received += value.byteLength
      opts.onProgress?.(state.received, total)
    }
  } catch (e) {
    reader.cancel().catch(() => {})
    throw e
  }
}

async function singleStreamDownload(opts: StreamOptions): Promise<Blob> {
  const chunks: Uint8Array[] = []
  const first = await fetchOnce(opts.url, opts.signal, 0)
  let curTotal = Number(first.headers.get("content-length") ?? 0)
  const resumeOK = acceptsRanges(first)
  const state = { received: 0 }
  let body: ReadableStream<Uint8Array> = first.body!
  let resumes = 0

  for (;;) {
    try {
      await readInto(body, (c) => chunks.push(c), opts, state, curTotal)
      break
    } catch (e) {
      if (isAbort(e)) throw e
      if (!resumeOK || resumes >= MAX_RESUMES) throw e
      resumes++
      await sleep(400 * resumes)
      const next = await fetchOnce(opts.url, opts.signal, state.received)
      if (next.status !== 206) {
        next.body?.cancel().catch(() => {})
        throw new Error("服务器不支持断点续传")
      }
      const crTotal = Number(next.headers.get("content-range")?.split("/")[1] ?? 0)
      if (crTotal > 0) curTotal = crTotal
      body = next.body!
    }
  }

  return new Blob(chunks as BlobPart[], { type: "application/pdf" })
}

export async function streamDownload(opts: StreamOptions): Promise<string> {
  const probed = await probeRangeCapability(opts.url, opts.signal)
  const blob =
    probed && probed.rangeSupported && probed.total >= PARALLEL_THRESHOLD_BYTES
      ? await parallelRangeDownload(opts, probed.total)
      : await singleStreamDownload(opts)

  const blobUrl = URL.createObjectURL(blob)
  enqueueAutoSave(blobUrl, opts.suggestedName)
  return blobUrl
}

// ---- 全局下载任务控制器（首页、详情弹窗、预览页与下载托盘并发共用） ----

const controllers = new Map<string, AbortController>()

export function registerController(id: string, c: AbortController): void {
  controllers.set(id, c)
}

export function unregisterController(id: string): void {
  controllers.delete(id)
}

export function cancelDownload(id: string): void {
  controllers.get(id)?.abort()
  controllers.delete(id)
}

export function cancelAllDownloads(): void {
  const store = useDownloadStore.getState()
  for (const [id, ctrl] of controllers.entries()) {
    ctrl.abort()
    store.cancel(id)
  }
  controllers.clear()
}

/** 统一拉起一本教材的一键直接下载（支持多本教材同时并行下载，不弹保存对话框） */
export async function triggerBookDownload(
  id: string,
  title: string,
  fallbackErrorMsg = "下载失败",
): Promise<void> {
  const store = useDownloadStore.getState()
  const cur = store.tasks[id]
  if (cur && cur.status === "active") {
    store.expand()
    return
  }

  // 若刚刚已下载完成且浏览器内存仍持有 Blob，秒级直接保存无需重新下载
  if (cur && cur.status === "done" && cur.blobUrl) {
    enqueueAutoSave(cur.blobUrl, cur.suggestedName)
    store.expand()
    return
  }

  const suggestedName = cleanDownloadName(title)
  const controller = new AbortController()
  registerController(id, controller)
  store.start(id, title, suggestedName)

  try {
    const blobUrl = await streamDownload({
      taskId: id,
      url: apiUrl(`/api/download/${id}`),
      suggestedName,
      signal: controller.signal,
      onProgress: (received, total) => useDownloadStore.getState().progress(id, received, total),
    })
    useDownloadStore.getState().finish(id, blobUrl)
  } catch (e) {
    if (isAbort(e)) {
      useDownloadStore.getState().cancel(id)
    } else {
      const msg = e instanceof Error ? e.message : fallbackErrorMsg
      useDownloadStore.getState().fail(id, msg || fallbackErrorMsg)
    }
  } finally {
    unregisterController(id)
  }
}

export function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "—"
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function formatSpeed(bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec < 1024) return ""
  if (bytesPerSec < 1024 * 1024) return `${Math.round(bytesPerSec / 1024)} KB/s`
  return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`
}
