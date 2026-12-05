import assert from "node:assert/strict"
import fs from "node:fs"
import { describe, it, beforeEach } from "node:test"

import { inferVolumeFromTitle, normalizeBookRecord, volumeRank } from "../src/lib/catalog-normalize"
import { charToPinyin, toPinyin } from "../src/lib/pinyin"
import { searchBooks, splitHighlightSegments } from "../src/lib/search"
import { labelGrade, labelSubject, labelVolume } from "../src/lib/i18n"
import { buildNdAuthHeader, selectAudioPlayback } from "../src/lib/smartedu"
import { clearCatalogMemory } from "../src/lib/edge/catalog-provider"
import type { CatalogFile } from "../src/lib/catalog"
import type { CloudflareEnv, ExecutionContextLike, KVNamespaceLike, R2BucketLike } from "../src/lib/edge/types"
import worker from "../src/worker"
import { onRequest as pagesApiHandler } from "../functions/api/[[route]]"
import { onRequest as pagesPreviewHandler } from "../functions/preview/[id]"

const catalogRaw = JSON.parse(fs.readFileSync("data/catalog.json", "utf8")) as CatalogFile

// ---- 模拟 Cloudflare Edge Cache / KV / R2 / Static Assets 环境 ----

function createMockCache(): Cache {
  const store = new Map<string, Response>()
  return {
    async match(req: RequestInfo | URL) {
      const key = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url
      const hit = store.get(key)
      return hit ? hit.clone() : undefined
    },
    async put(req: RequestInfo | URL, res: Response) {
      if (res.status === 206) {
        throw new TypeError("Cannot cache response with status 206")
      }
      const key = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url
      store.set(key, res.clone())
    },
    async delete(req: RequestInfo | URL) {
      const key = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url
      return store.delete(key)
    },
    async add() {},
    async addAll() {},
    async keys() {
      return []
    },
    async matchAll() {
      return []
    },
  } as Cache
}

function createMockKV(): KVNamespaceLike {
  const map = new Map<string, string>()
  return {
    async get(key: string, type?: "text" | "json" | "arrayBuffer") {
      const val = map.get(key) ?? null
      if (val === null) return null as never
      if (type === "json") return JSON.parse(val) as never
      if (type === "arrayBuffer") return new TextEncoder().encode(val).buffer as never
      return val as never
    },
    async put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream) {
      if (typeof value === "string") {
        map.set(key, value)
      } else if (value instanceof ArrayBuffer) {
        map.set(key, new TextDecoder().decode(value))
      } else if (ArrayBuffer.isView(value)) {
        map.set(key, new TextDecoder().decode(value))
      }
    },
    async delete(key: string) {
      map.delete(key)
    },
  }
}

function createMockR2(): R2BucketLike {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string }>()
  return {
    async head(key: string) {
      const hit = objects.get(key)
      if (!hit) return null
      return {
        key,
        size: hit.bytes.byteLength,
        etag: `"r2-${key}"`,
        httpEtag: `"r2-${key}"`,
        httpMetadata: { contentType: hit.contentType },
      }
    },
    async get(key: string, options?: { range?: { offset?: number; length?: number; suffix?: number } | Headers }) {
      const hit = objects.get(key)
      if (!hit) return null
      let slice = hit.bytes
      let rangeMeta: { offset: number; length: number } | undefined
      if (options?.range && !(options.range instanceof Headers)) {
        const offset = options.range.offset ?? 0
        const length = options.range.length ?? hit.bytes.byteLength - offset
        slice = hit.bytes.slice(offset, offset + length)
        rangeMeta = { offset, length: slice.byteLength }
      }
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(slice)
          ctrl.close()
        },
      })
      return {
        key,
        size: hit.bytes.byteLength,
        etag: `"r2-${key}"`,
        httpEtag: `"r2-${key}"`,
        range: rangeMeta,
        httpMetadata: { contentType: hit.contentType },
        body: stream,
        async arrayBuffer() {
          return new Uint8Array(slice).buffer
        },
      }
    },
    async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob, opts) {
      let bytes: Uint8Array
      if (typeof value === "string") {
        bytes = new TextEncoder().encode(value)
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value)
      } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      } else if (value instanceof Blob) {
        bytes = new Uint8Array(await value.arrayBuffer())
      } else {
        const chunks: Uint8Array[] = []
        const reader = (value as ReadableStream<Uint8Array>).getReader()
        for (;;) {
          const { done, value: ch } = await reader.read()
          if (done) break
          chunks.push(ch)
        }
        const total = chunks.reduce((s, c) => s + c.byteLength, 0)
        bytes = new Uint8Array(total)
        let off = 0
        for (const c of chunks) {
          bytes.set(c, off)
          off += c.byteLength
        }
      }
      objects.set(key, { bytes, contentType: opts?.httpMetadata?.contentType })
      return {
        key,
        size: bytes.byteLength,
        etag: `"r2-${key}"`,
        httpEtag: `"r2-${key}"`,
      }
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k)
    },
  }
}

describe("Catalog Normalization & 100% Pinyin Coverage", () => {
  it("covers 100% of unique CJK characters in the 3,579-book catalog", () => {
    const rawStr = JSON.stringify(catalogRaw)
    const chars = [...new Set(rawStr.match(/[\u4e00-\u9fff]/g) ?? [])]
    assert.ok(chars.length > 700)
    const missing = chars.filter((c) => !charToPinyin(c))
    assert.deepEqual(missing, [], `Missing pinyin for characters: ${missing.join("")}`)
  })

  it("handles polyphonic textbook phrases accurately", () => {
    assert.equal(toPinyin("重庆大学版").full, "chongqingdaxueban")
    assert.equal(toPinyin("音乐七年级").full, "yinyueqinianji")
    assert.equal(toPinyin("湘少版").full, "xiangshaoban")
  })

  it("infers missing 下册 and 高中必修/选择性必修 volumes and sorts naturally", () => {
    assert.equal(inferVolumeFromTitle("义务教育教科书·语文七年级下册", "初中"), "下册")
    assert.equal(inferVolumeFromTitle("普通高中教科书·数学（A版）必修 第一册", "高中"), "必修第一册")
    assert.equal(inferVolumeFromTitle("普通高中教科书·化学选择性必修1 化学反应原理", "高中"), "选择性必修第一册")

    const ordered = ["选择性必修第一册", "下册", "第三册", "上册", "第二册", "第一册", "必修第一册"].sort(
      (a, b) => volumeRank(a) - volumeRank(b),
    )
    assert.deepEqual(ordered, [
      "上册",
      "下册",
      "第一册",
      "第二册",
      "第三册",
      "必修第一册",
      "选择性必修第一册",
    ])

    const norm = normalizeBookRecord({
      id: "test-1",
      title: "普通高中教科书·物理必修 第二册",
      stage: "高中",
      grade: "",
      subject: "物理",
      version: "人教版",
      volume: "",
      revised: false,
    })
    assert.equal(norm.volume, "必修第二册")
    assert.equal(labelVolume("必修第二册", "en"), "Compulsory 2")
    assert.equal(labelSubject("生物学", "en"), "Biology")
    assert.equal(labelGrade("七至九年级", "en"), "Grades 7-9")
  })
})

describe("Smart Textbook Search Engine", () => {
  const books = catalogRaw.books

  it("resolves unspaced Chinese compound queries and colloquial aliases", () => {
    const cases: [string, (top: (typeof books)[number]) => boolean][] = [
      ["九年级物理", (b) => b.subject === "物理" && b.grade === "九年级" && b.version === "人教版"],
      ["初三物理", (b) => b.subject === "物理" && b.grade === "九年级"],
      ["9年级物理", (b) => b.subject === "物理" && b.grade === "九年级"],
      ["八上数学", (b) => b.subject === "数学" && b.grade === "八年级" && b.volume === "上册"],
      ["七下语文", (b) => b.subject === "语文" && b.grade === "七年级" && b.volume === "下册"],
      ["道法七上", (b) => b.subject === "道德与法治" && b.grade === "七年级" && b.volume === "上册"],
      ["部编版语文", (b) => b.subject === "语文" && b.version === "统编版"],
      ["人教版九年级物理", (b) => b.id === "ed5f6a59-0cc5-47e9-adc3-0033711700ea"],
      ["高一数学", (b) => b.stage === "高中" && b.subject === "数学" && b.volume === "必修第一册"],
      ["选必1化学", (b) => b.stage === "高中" && b.subject === "化学" && b.volume === "选择性必修第一册"],
      ["PEP四上", (b) => b.subject === "英语" && b.grade === "四年级" && b.volume === "上册"],
    ]

    for (const [q, check] of cases) {
      const res = searchBooks(books, q)
      assert.ok(res.items.length > 0, `Expected hits for query: ${q}`)
      assert.ok(check(res.items[0]), `Unexpected top result for ${q}: ${JSON.stringify(res.items[0])}`)
    }
  })

  it("supports full Pinyin, Pinyin initials, English queries, and spellcheck typo recovery", () => {
    assert.ok(searchBooks(books, "jiunianjiwuli").items.some((b) => b.subject === "物理" && b.grade === "九年级"))
    assert.ok(searchBooks(books, "jnjwl").items.some((b) => b.subject === "物理" && b.grade === "九年级"))
    assert.ok(searchBooks(books, "Grade 9 Physics").items.some((b) => b.subject === "物理" && b.grade === "九年级"))
    assert.ok(searchBooks(books, "Senior High Biology").items.some((b) => b.subject === "生物学"))

    // 英文拼写纠错与中文同音笔误纠错
    const typoEn = searchBooks(books, "phisics")
    assert.ok(typoEn.items.length > 0)
    assert.equal(typoEn.correctedQuery, "physics")

    const typoZh = searchBooks(books, "物里九年级")
    assert.ok(typoZh.items.length > 0)
    assert.equal(typoZh.correctedQuery, "物理 九年级")

    const typoPub = searchBooks(books, "北师大板数学")
    assert.ok(typoPub.items.length > 0)
    assert.equal(typoPub.items[0].version, "北师大版")

    const segs = splitHighlightSegments("物理九年级全一册", ["物理", "九年级"])
    assert.equal(segs.filter((s) => s.hit).length, 2)
  })
})

describe("Cloudflare Workers + Pages Functions Runtime Simulation", () => {
  const pendingPromises: Promise<unknown>[] = []
  let env: CloudflareEnv
  let ctx: ExecutionContextLike

  beforeEach(() => {
    clearCatalogMemory()
    pendingPromises.length = 0
    ;(globalThis as Record<string, unknown>).WebSocketPair = function MockWebSocketPair() {}
    ;(globalThis as Record<string, unknown>).caches = { default: createMockCache() }

    const sampleCatalog: CatalogFile = {
      updated: catalogRaw.updated,
      total: 50,
      books: catalogRaw.books.slice(0, 50),
    }

    const kv = createMockKV()
    const r2 = createMockR2()

    env = {
      CATALOG_KV: kv,
      CACHE_BUCKET: r2,
      ADMIN_TOKEN: "secret-admin",
      ASSETS: {
        async fetch(input: RequestInfo | URL) {
          const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
          if (u.pathname === "/catalog.json") {
            return new Response(JSON.stringify(sampleCatalog), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          }
          if (u.pathname === "/preview/_shell/index.html") {
            return new Response("<!doctype html><html><body>Preview Shell</body></html>", {
              status: 200,
              headers: { "Content-Type": "text/html; charset=utf-8" },
            })
          }
          if (u.pathname === "/covers/bdc00134-465d-454b-a541-dcd0cec4d86e.jpg") {
            return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
              status: 200,
              headers: { "Content-Type": "image/jpeg", "Content-Length": "4" },
            })
          }
          return new Response("Not Found", { status: 404 })
        },
      },
    }

    ctx = {
      waitUntil(p: Promise<unknown>) {
        pendingPromises.push(p)
      },
    }
  })

  it("serves /api/health, /api/catalog (with ETag 304), and /api/search on Workers", async () => {
    const healthRes = await worker.fetch(new Request("https://textbooks.workers.dev/api/health"), env, ctx)
    assert.equal(healthRes.status, 200)
    const health = (await healthRes.json()) as { ok: boolean; runtime: string; catalog: { total: number } }
    assert.equal(health.ok, true)
    assert.equal(health.runtime, "cloudflare-workers")
    assert.equal(health.catalog.total, 50)
    assert.equal(healthRes.headers.get("referrer-policy"), "no-referrer")

    const catRes = await worker.fetch(new Request("https://textbooks.workers.dev/api/catalog"), env, ctx)
    assert.equal(catRes.status, 200)
    const etag = catRes.headers.get("etag")
    assert.ok(etag)

    const notModRes = await worker.fetch(
      new Request("https://textbooks.workers.dev/api/catalog", { headers: { "If-None-Match": etag! } }),
      env,
      ctx,
    )
    assert.equal(notModRes.status, 304)

    const searchRes = await worker.fetch(
      new Request("https://textbooks.workers.dev/api/search?q=%E4%B8%80%E4%B8%8B%E8%AF%AD%E6%96%87"),
      env,
      ctx,
    )
    assert.equal(searchRes.status, 200)
    const searchJson = (await searchRes.json()) as { total: number; items: { subject: string; volume: string }[] }
    assert.ok(searchJson.total >= 1)
    assert.equal(searchJson.items[0].subject, "语文")
    assert.equal(searchJson.items[0].volume, "下册")
  })

  it("serves /preview/:id dynamic URLs via static shell on both Workers and Pages Functions", async () => {
    const req = new Request("https://textbooks.workers.dev/preview/ed5f6a59-0cc5-47e9-adc3-0033711700ea")
    const workerRes = await worker.fetch(req, env, ctx)
    assert.equal(workerRes.status, 200)
    assert.match(await workerRes.text(), /Preview Shell/)

    const pagesRes = await pagesPreviewHandler({
      request: req,
      env,
      params: { id: "ed5f6a59-0cc5-47e9-adc3-0033711700ea" },
      waitUntil: ctx.waitUntil,
      passThroughOnException() {},
      async next() {
        return new Response("Fallback", { status: 404 })
      },
    })
    assert.equal(pagesRes.status, 200)
    assert.match(await pagesRes.text(), /Preview Shell/)
  })

  it("serves static covers and rich typographic SVG fallback covers without Node fs", async () => {
    const staticCover = await worker.fetch(
      new Request("https://textbooks.workers.dev/api/cover/bdc00134-465d-454b-a541-dcd0cec4d86e"),
      env,
      ctx,
    )
    assert.equal(staticCover.status, 200)
    assert.equal(staticCover.headers.get("x-cache-source"), "static-assets")
    assert.equal((await staticCover.arrayBuffer()).byteLength, 4)

    // Mock upstream unreachable -> typographic SVG placeholder with book title
    const origFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(null, { status: 403 })
    try {
      const svgRes = await worker.fetch(
        new Request("https://textbooks.workers.dev/api/cover/1e04e52e-41df-4689-b12a-f3b7315a4243"),
        env,
        ctx,
      )
      assert.equal(svgRes.status, 200)
      assert.match(svgRes.headers.get("content-type") ?? "", /image\/svg\+xml/)
      const svgText = await svgRes.text()
      assert.match(svgText, /道德与法治/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it("supports HEAD, R2 Range 206, Edge Range Cache, 416, and Proxy Range 206 audio streaming", async () => {
    const testId = "1e04e52e-41df-4689-b12a-f3b7315a4243"
    const fakePdf = new TextEncoder().encode("%PDF-1.7-MOCK-CONTENT-0123456789ABCDEF%%EOF")

    await env.CATALOG_KV!.put(
      `pdf-resolve:v1:${testId}`,
      JSON.stringify({
        urls: ["https://r1-ndr.ykt.cbern.com.cn/edu/mock.pdf"],
        size: fakePdf.byteLength,
        name: "道德与法治一年级下册",
      }),
    )

    const origFetch = globalThis.fetch
    let upstreamCalls = 0
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      upstreamCalls++
      const range = new Headers(init?.headers).get("Range")
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range)!
        const start = Number(m[1])
        const end = m[2] ? Number(m[2]) : fakePdf.byteLength - 1
        const chunk = fakePdf.slice(start, end + 1)
        return new Response(chunk, {
          status: 206,
          headers: {
            "Content-Type": "application/pdf",
            "Content-Length": String(chunk.byteLength),
            "Content-Range": `bytes ${start}-${end}/${fakePdf.byteLength}`,
            "Accept-Ranges": "bytes",
          },
        })
      }
      return new Response(fakePdf, {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Length": String(fakePdf.byteLength),
        },
      })
    }

    try {
      // 1. HEAD probe
      const headRes = await worker.fetch(
        new Request(`https://textbooks.workers.dev/api/download/${testId}`, { method: "HEAD" }),
        env,
        ctx,
      )
      assert.equal(headRes.status, 200)
      assert.equal(headRes.headers.get("content-length"), String(fakePdf.byteLength))
      assert.equal(headRes.headers.get("accept-ranges"), "bytes")

      // 2. First Range GET -> upstream-range, cached in Edge Cache
      const r1 = await worker.fetch(
        new Request(`https://textbooks.workers.dev/api/download/${testId}`, {
          headers: { Range: "bytes=0-7" },
        }),
        env,
        ctx,
      )
      await Promise.all(pendingPromises)
      assert.equal(r1.status, 206)
      assert.equal(await r1.text(), "%PDF-1.7")
      assert.equal(upstreamCalls, 1)

      // 3. Second identical Range GET -> hits Cloudflare Edge Cache (0 upstream subrequests!)
      const r2Hit = await worker.fetch(
        new Request(`https://textbooks.workers.dev/api/download/${testId}`, {
          headers: { Range: "bytes=0-7" },
        }),
        env,
        ctx,
      )
      assert.equal(r2Hit.status, 206)
      assert.equal(r2Hit.headers.get("x-cache-source"), "edge-range-cache")
      assert.equal(await r2Hit.text(), "%PDF-1.7")
      assert.equal(upstreamCalls, 1)

      // 4. Out-of-bounds Range -> 416
      const r416 = await worker.fetch(
        new Request(`https://textbooks.workers.dev/api/download/${testId}`, {
          headers: { Range: "bytes=99999-100000" },
        }),
        env,
        ctx,
      )
      assert.equal(r416.status, 416)

      // 5. Full GET -> streams and tees to R2 bucket in background
      const fullRes = await worker.fetch(
        new Request(`https://textbooks.workers.dev/api/download/${testId}`),
        env,
        ctx,
      )
      assert.equal(fullRes.status, 200)
      assert.equal((await fullRes.arrayBuffer()).byteLength, fakePdf.byteLength)
      await Promise.all(pendingPromises)

      // 6. Subsequent Range GET from R2 bucket directly
      const r2Range = await worker.fetch(
        new Request(`https://textbooks.workers.dev/api/download/${testId}`, {
          headers: { Range: "bytes=9-20" },
        }),
        env,
        ctx,
      )
      assert.equal(r2Range.status, 206)
      assert.equal(r2Range.headers.get("x-cache-source"), "r2-range")
      assert.equal(await r2Range.text(), "MOCK-CONTENT")

      // 7. Pages Functions /api/proxy blocks non-whitelisted domains & supports Range 206 for audio
      const blocked = await pagesApiHandler({
        request: new Request("https://textbooks.pages.dev/api/proxy?url=https://evil.example.com/a.mp3"),
        env,
        params: { route: ["proxy"] },
        waitUntil: ctx.waitUntil,
        passThroughOnException() {},
        async next() {
          return new Response("next")
        },
      })
      assert.equal(blocked.status, 400)

      const audioRes = await pagesApiHandler({
        request: new Request(
          "https://textbooks.pages.dev/api/proxy?url=" +
            encodeURIComponent("https://r1-ndr.ykt.cbern.com.cn/audio/unit1.mp3"),
          { headers: { Range: "bytes=0-3" } },
        ),
        env,
        params: { route: ["proxy"] },
        waitUntil: ctx.waitUntil,
        passThroughOnException() {},
        async next() {
          return new Response("next")
        },
      })
      assert.equal(audioRes.status, 206)
      assert.equal(audioRes.headers.get("accept-ranges"), "bytes")
      assert.match(audioRes.headers.get("cache-control") ?? "", /immutable/)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it("handles apostrophe and space-separated Pinyin queries accurately (wu'li, shu'xue, yu'wen)", () => {
    const books = catalogRaw.books
    for (const q of ["wu'li", "wu li", "wuli"]) {
      const r = searchBooks(books, q)
      assert.ok(r.items.length > 0, `Expected hits for ${q}`)
      assert.equal(r.relaxed, false, `Should not relax for ${q}`)
      assert.equal(r.items[0].subject, "物理", `Expected 物理 for ${q}, got ${r.items[0].subject}`)
    }
    for (const q of ["shu'xue", "shu xue"]) {
      const r = searchBooks(books, q)
      assert.equal(r.items[0].subject, "数学", `Expected 数学 for ${q}, got ${r.items[0].subject}`)
    }
    for (const q of ["yu'wen", "yu wen"]) {
      const r = searchBooks(books, q)
      assert.equal(r.items[0].subject, "语文", `Expected 语文 for ${q}, got ${r.items[0].subject}`)
    }
    const combo = searchBooks(books, "jiu'nian'ji wu'li")
    assert.ok(combo.items.length > 0)
    assert.equal(combo.items[0].subject, "物理")
    assert.equal(combo.items[0].grade, "九年级")
  })

  it("matches tchMaterial-parser audio playback priority and HMAC-SHA256 X-ND-AUTH signing", async () => {
    const picked = selectAudioPlayback([
      {
        ti_file_flag: "source",
        ti_format: "mp3",
        ti_is_source_file: true,
        ti_storage: "cs_path:${ref-path}/edu_product/esp/listening/a.pkg/Section A, 2b.mp3",
      },
      {
        ti_file_flag: "href",
        ti_format: "mp3",
        ti_storage: "cs_path:${ref-path}/edu_product/esp/listening/a.t/transcode/audios/a.mp3",
      },
    ])
    assert.deepEqual(picked, {
      url: "https://r1-ndr.ykt.cbern.com.cn/edu_product/esp/listening/a.t/transcode/audios/a.mp3",
      format: "mp3",
    })

    const clipOnly = selectAudioPlayback([
      { ti_file_flag: "href", ti_format: "m3u8", ti_storage: "https://example.com/v.m3u8" },
      {
        ti_file_flag: "href-clip",
        ti_format: "mp3",
        ti_storage: "cs_path:${ref-path}/edu_product/esp/listening/clip.mp3",
      },
    ])
    assert.equal(clipOnly?.url, "https://r1-ndr.ykt.cbern.com.cn/edu_product/esp/listening/clip.mp3")

    const auth = await buildNdAuthHeader(
      "https://r1-ndr-private.ykt.cbern.com.cn/edu/%E7%89%A9%E7%90%86.pdf",
      "GET",
      { access_token: "tok123", mac_key: "secret-key", diff: 0 },
      "1700000000000:ABCDEFGH",
    )
    assert.match(auth, /^MAC id="tok123",nonce="1700000000000:ABCDEFGH",mac="[A-Za-z0-9+/=]{40,}"$/)
  })

  it("applies immutable long-term caching for legacy non-revised editions on /api/download", async () => {
    const legacyBook = catalogRaw.books.find((b) => !b.revised)
    assert.ok(legacyBook)
    const legacyCatalog: CatalogFile = {
      updated: catalogRaw.updated,
      total: 1,
      books: [legacyBook!],
    }
    const legacyEnv: CloudflareEnv = {
      ...env,
      ASSETS: {
        async fetch() {
          return new Response(JSON.stringify(legacyCatalog), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        },
      },
    }
    await legacyEnv.CATALOG_KV!.put(
      `pdf-resolve:v1:${legacyBook!.id}`,
      JSON.stringify({
        urls: ["https://r1-ndr.ykt.cbern.com.cn/edu/legacy.pdf"],
        size: 1024,
        name: legacyBook!.title,
      }),
    )
    clearCatalogMemory()
    const headRes = await worker.fetch(
      new Request(`https://textbooks.workers.dev/api/download/${legacyBook!.id}`, { method: "HEAD" }),
      legacyEnv,
      ctx,
    )
    assert.equal(headRes.status, 200)
    assert.match(headRes.headers.get("cache-control") ?? "", /max-age=2592000/)
    assert.match(headRes.headers.get("cache-control") ?? "", /immutable/)
    assert.equal(headRes.headers.get("x-edition-cache"), "legacy-immutable")
  })
})
