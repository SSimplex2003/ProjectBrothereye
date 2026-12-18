"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react"
import { usePathname, useRouter } from "next/navigation"
import { BrandMark } from "@/components/brand"
import { isPublicPath, fetchMe, logout as apiLogout, type SessionUser } from "@/lib/auth-client"

interface AuthContextValue {
  user: SessionUser | null
  loading: boolean
  refresh: () => Promise<void>
  signOut: (everywhere?: boolean) => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>")
  return ctx
}

const isPublic = isPublicPath

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const router = useRouter()
  const [user, setUser] = useState<SessionUser | null>(null)
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    const me = await fetchMe(true)
    setUser(me?.user ?? null)
    setLoading(false)
    if (!me && !isPublic(window.location.pathname)) {
      const next = encodeURIComponent(window.location.pathname + window.location.search)
      router.replace(`/login?next=${next}`)
    }
  }, [router])

  // Re-validate on first load and whenever the user navigates to a protected page.
  useEffect(() => {
    if (isPublic(pathname)) {
      setLoading(false)
      fetchMe().then((me) => setUser(me?.user ?? null))
      return
    }
    refresh()
  }, [pathname, refresh])

  const signOut = useCallback(
    async (everywhere = false) => {
      try {
        await apiLogout(everywhere)
      } finally {
        setUser(null)
        router.replace("/login")
      }
    },
    [router],
  )

  const value = useMemo(() => ({ user, loading, refresh, signOut }), [user, loading, refresh, signOut])

  // Protected pages render only once a valid session is confirmed.
  if (!isPublic(pathname) && (loading || !user)) {
    return (
      <AuthContext.Provider value={value}>
        <div className="flex min-h-screen items-center justify-center bg-background" aria-busy="true">
          <div className="flex items-center gap-3 text-muted-foreground">
            <BrandMark className="h-6 w-6 animate-pulse text-foreground" />
            <span className="label-mono">Checking your session…</span>
          </div>
        </div>
      </AuthContext.Provider>
    )
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
