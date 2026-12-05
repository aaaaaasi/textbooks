import type { Metadata } from "next"
import { ThemeProvider } from "next-themes"
import "./globals.css"
import { Toaster } from "@/components/ui/toaster"
import { LanguageProvider } from "@/components/textbooks/lang"

export const metadata: Metadata = {
  title: "中小学电子教材库 · 检索、预览与极速下载",
  description:
    "收录国家中小学智慧教育平台全部电子教材，完整支持 2022 年版课程标准修订版，支持智能搜索、级联筛选、在线阅读、配套音频与分块加速下载。",
  keywords: ["电子教材", "义务教育教科书", "普通高中教科书", "2022课标", "智慧教育平台", "教材下载"],
  referrer: "no-referrer",
  icons: {
    icon: "/icon.svg",
  },
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://r1-ndr.ykt.cbern.com.cn" />
        <link rel="dns-prefetch" href="https://r2-ndr.ykt.cbern.com.cn" />
      </head>
      <body className="antialiased bg-background text-foreground">
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
          <LanguageProvider>
            {children}
            <Toaster />
          </LanguageProvider>
        </ThemeProvider>
      </body>
    </html>
  )
}
