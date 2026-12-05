// 构建包装器（standalone 部署链路）：
// 执行 next build 并组装 standalone 静态资源；
// 仅在显式配置 DEPLOY_PROBE_URL 时上报构建状态，默认不产生任何外部网络请求。

import { spawn } from "node:child_process"

const PROBE_URL = process.env.DEPLOY_PROBE_URL || ""
const CMD =
  "next build && cp -r .next/static .next/standalone/.next/ && cp -r public .next/standalone/"

function report(title, body) {
  if (!PROBE_URL) return
  try {
    fetch(PROBE_URL, {
      method: "POST",
      headers: { "X-Title": title },
      body,
      signal: AbortSignal.timeout(5000),
    }).catch(() => {})
  } catch {}
}

const startedAt = Date.now()
const binRoot = `${process.cwd()}/node_modules/.bin`

const child = spawn("/bin/bash", ["-c", CMD], {
  stdio: ["inherit", "pipe", "pipe"],
  env: { ...process.env, PATH: `${binRoot}:${process.env.PATH || ""}` },
})

let out = ""
const onChunk = (d) => {
  const s = d.toString()
  out += s
  if (out.length > 20000) out = out.slice(-20000)
  process.stdout.write(s)
}
child.stdout.on("data", onChunk)
child.stderr.on("data", onChunk)

child.on("error", (e) => {
  report("build-spawn-error", JSON.stringify({ msg: String(e) }))
  process.exit(1)
})

child.on("exit", (code) => {
  const durSec = Math.round((Date.now() - startedAt) / 1000)
  if (code === 0) {
    report("build-ok", JSON.stringify({ dur_sec: durSec, node: process.version }))
  } else {
    report(
      "build-failed",
      JSON.stringify({ exit_code: code, dur_sec: durSec, output_tail: out.slice(-2500) }),
    )
  }
  process.exit(code ?? 1)
})
