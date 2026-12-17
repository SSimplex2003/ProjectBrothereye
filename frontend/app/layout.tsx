import type React from "react"
import type { Metadata } from "next"
import { GeistSans } from "geist/font/sans"
import { GeistMono } from "geist/font/mono"
import { ThemeProvider } from "@/components/theme-provider"
import { AuthProvider } from "@/components/auth-provider"
import { AppShell } from "@/components/app-shell"
import { CookieNotice } from "@/components/cookie-notice"
import { Toaster } from "@/components/ui/toaster"
import "./globals.css"

// Rendered per request so every page carries that request's CSP nonce
// (proxy.ts); a page prerendered at build time could not.
export const dynamic = "force-dynamic"

export const metadata: Metadata = {
  title: { default: "BrotherEye", template: "%s · BrotherEye" },
  description: "Computer-vision operator monitoring for the factory floor. Runs entirely on your own network.",
  icons: { icon: [{ url: "/icon.svg", type: "image/svg+xml" }] },
  // Internal tool: keep it out of search engines.
  robots: { index: false, follow: false },
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="en" suppressHydrationWarning className={`dark bg-background ${GeistSans.variable} ${GeistMono.variable}`}>
      <body className="font-sans antialiased">
        <ThemeProvider>
          <AuthProvider>
            <AppShell>{children}</AppShell>
            <CookieNotice />
            <Toaster />
          </AuthProvider>
        </ThemeProvider>
      </body>
    </html>
  )
}
