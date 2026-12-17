"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { Cookie } from "lucide-react"
import { Button } from "@/components/ui/button"

// Bump the version when the cookie policy changes so everyone sees the notice again.
export const COOKIE_NOTICE_KEY = "brothereye.cookie-notice"
const COOKIE_NOTICE_VERSION = "2026-12-17"

/**
 * Information notice, not a consent prompt: BrotherEye only sets strictly
 * necessary cookies (session + CSRF), which do not require consent. The
 * acknowledgement is stored in localStorage, not in a cookie.
 */
export function CookieNotice() {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    try {
      setVisible(localStorage.getItem(COOKIE_NOTICE_KEY) !== COOKIE_NOTICE_VERSION)
    } catch {
      setVisible(true)
    }
  }, [])

  if (!visible) return null

  const dismiss = () => {
    try {
      localStorage.setItem(COOKIE_NOTICE_KEY, COOKIE_NOTICE_VERSION)
    } catch {
      // Storage blocked: hide for this page view only.
    }
    setVisible(false)
  }

  return (
    <div
      role="region"
      aria-label="Cookie notice"
      className="fixed inset-x-3 bottom-3 z-[60] mx-auto max-w-2xl rounded-lg border border-border bg-card p-4 shadow-lg sm:inset-x-6"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <Cookie className="hidden h-5 w-5 shrink-0 text-primary sm:block" aria-hidden="true" />
        <p className="flex-1 text-sm text-card-foreground">
          BrotherEye uses only strictly necessary cookies to keep you signed in and to protect forms against
          cross-site attacks. No analytics, advertising or tracking cookies.{" "}
          <Link href="/cookies" className="font-medium text-primary underline underline-offset-2">
            Read the cookie policy
          </Link>
        </p>
        <Button size="sm" onClick={dismiss} className="shrink-0">
          Got it
        </Button>
      </div>
    </div>
  )
}
