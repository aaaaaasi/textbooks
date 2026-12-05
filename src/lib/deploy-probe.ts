// 可选部署诊断探针（默认关闭，仅在显式配置 DEPLOY_PROBE_URL 环境变量时启用）
//
// 设计原则（用户至上 & 隐私最小化）：
// - 默认零外部请求，不向任何第三方服务发送遥测数据；
// - 仅当运维人员自行配置 DEPLOY_PROBE_URL 时，才上报时间戳/错误摘要，4s 超时静默失败。

const MAX_SENDS = 20
let sent = 0

function getProbeUrl(): string | undefined {
  try {
    return typeof process !== "undefined" ? process.env?.DEPLOY_PROBE_URL : undefined
  } catch {
    return undefined
  }
}

export function probe(title: string, data: Record<string, unknown> = {}): void {
  const url = getProbeUrl()
  if (!url || sent >= MAX_SENDS) return
  sent += 1
  try {
    fetch(url, {
      method: "POST",
      headers: { "X-Title": title.slice(0, 80) },
      body: JSON.stringify({ ...data, at: new Date().toISOString() }),
      signal: AbortSignal.timeout(4000),
    }).catch(() => {})
  } catch {
    // 探针永不抛错
  }
}
