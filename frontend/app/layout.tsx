import type React from "react"
import type { Metadata } from "next"
// IBM Plex (SIL Open Font License), bundled with the app and served from our own
// origin: no font CDN, nothing loaded from a third party.
import "@fontsource/ibm-plex-sans/400.css"
import "@fontsource/ibm-plex-sans/500.css"
import "@fontsource/ibm-plex-sans/600.css"
import "@fontsource/ibm-plex-sans/700.css"
import "@fontsource/ibm-plex-mono/400.css"
import "@fontsource/ibm-plex-mono/500.css"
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
    <html lang="en" suppressHydrationWarning className="dark bg-background">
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
