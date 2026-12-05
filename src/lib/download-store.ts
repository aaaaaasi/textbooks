"use client"

import { create } from "zustand"

export type TaskStatus = "active" | "done" | "error" | "cancelled"

export interface DownloadTask {
  id: string
  name: string
  suggestedName: string
  received: number
  total: number
  speedBps: number
  etaSec: number | null
  startedAt: number
  lastTickAt: number
  lastTickBytes: number
  status: TaskStatus
  blobUrl?: string
  error?: string
}

interface DownloadState {
  tasks: Record<string, DownloadTask>
  collapsed: boolean
  setCollapsed: (v: boolean) => void
  expand: () => void
  start: (id: string, name: string, suggestedName: string) => void
  progress: (id: string, received: number, total: number) => void
  finish: (id: string, blobUrl?: string) => void
  fail: (id: string, error: string) => void
  cancel: (id: string) => void
  remove: (id: string) => void
  clearFinished: () => void
}

function revokeIfNeeded(url?: string) {
  if (!url) return
  try {
    URL.revokeObjectURL(url)
  } catch {
    // 忽略
  }
}

export const useDownloadStore = create<DownloadState>((set) => ({
  tasks: {},
  collapsed: false,
  setCollapsed: (v) => set({ collapsed: v }),
  expand: () => set({ collapsed: false }),
  start: (id, name, suggestedName) =>
    set((s) => {
      const cur = s.tasks[id]
      if (cur && cur.status === "active") return { ...s, collapsed: false }
      revokeIfNeeded(cur?.blobUrl)
      const now = Date.now()
      return {
        collapsed: false,
        tasks: {
          ...s.tasks,
          [id]: {
            id,
            name,
            suggestedName,
            received: 0,
            total: 0,
            speedBps: 0,
            etaSec: null,
            startedAt: now,
            lastTickAt: now,
            lastTickBytes: 0,
            status: "active",
          },
        },
      }
    }),
  progress: (id, received, total) =>
    set((s) => {
      const cur = s.tasks[id]
      if (!cur || cur.status !== "active") return s
      const now = Date.now()
      const dtMs = now - cur.lastTickAt
      let speedBps = cur.speedBps
      let lastTickAt = cur.lastTickAt
      let lastTickBytes = cur.lastTickBytes

      // 每 >=250ms 用指数滑动平均平滑网速估算，避免数值抖动
      if (dtMs >= 250 && received >= cur.lastTickBytes) {
        const instant = ((received - cur.lastTickBytes) * 1000) / dtMs
        speedBps = cur.speedBps > 0 ? cur.speedBps * 0.65 + instant * 0.35 : instant
        lastTickAt = now
        lastTickBytes = received
      } else if (speedBps === 0 && now > cur.startedAt) {
        speedBps = (received * 1000) / Math.max(1, now - cur.startedAt)
      }

      const remaining = total > received ? total - received : 0
      const etaSec =
        speedBps > 1024 && remaining > 0 ? Math.max(1, Math.ceil(remaining / speedBps)) : null

      return {
        tasks: {
          ...s.tasks,
          [id]: {
            ...cur,
            received,
            total,
            speedBps,
            etaSec,
            lastTickAt,
            lastTickBytes,
          },
        },
      }
    }),
  finish: (id, blobUrl) =>
    set((s) => {
      const cur = s.tasks[id]
      if (!cur) return s
      return {
        tasks: {
          ...s.tasks,
          [id]: {
            ...cur,
            status: "done",
            received: cur.total || cur.received,
            speedBps: 0,
            etaSec: null,
            blobUrl,
          },
        },
      }
    }),
  fail: (id, error) =>
    set((s) => {
      const cur = s.tasks[id]
      if (!cur) return s
      return {
        tasks: {
          ...s.tasks,
          [id]: { ...cur, status: "error", error, speedBps: 0, etaSec: null },
        },
      }
    }),
  cancel: (id) =>
    set((s) => {
      const cur = s.tasks[id]
      if (!cur) return s
      return {
        tasks: {
          ...s.tasks,
          [id]: { ...cur, status: "cancelled", speedBps: 0, etaSec: null },
        },
      }
    }),
  remove: (id) =>
    set((s) => {
      revokeIfNeeded(s.tasks[id]?.blobUrl)
      const tasks = { ...s.tasks }
      delete tasks[id]
      return { tasks }
    }),
  clearFinished: () =>
    set((s) => {
      const tasks: Record<string, DownloadTask> = {}
      for (const t of Object.values(s.tasks)) {
        if (t.status === "active") tasks[t.id] = t
        else revokeIfNeeded(t.blobUrl)
      }
      return { tasks }
    }),
}))
