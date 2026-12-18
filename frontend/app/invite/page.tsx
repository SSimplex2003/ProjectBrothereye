"use client"

// /invite#token=... - where an invitation email leads. The token travels in the
// URL fragment, which browsers never send to a server, so it stays out of logs
// and Referer headers. This page reads it, shows which organization the
// invitation is for, and creates the viewer account once a password is chosen.

import { useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { Loader2, ShieldCheck } from "lucide-react"
import { Wordmark } from "@/components/brand"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useAuth } from "@/components/auth-provider"
import { ApiError, acceptInvite, getAuthConfig, inspectInvite, type InviteDetails } from "@/lib/auth-client"

function readToken() {
  if (typeof window === "undefined") return null
  const match = window.location.hash.match(/^#token=([A-Za-z0-9_-]{64})$/)
  return match ? match[1] : null
}

function errorText(err: unknown) {
  if (err instanceof ApiError) return err.fieldErrors.length ? err.fieldErrors.map((f) => f.message).join(" ") : err.message
  return "Cannot reach the BrotherEye API. Check that it is running."
}

export default function InvitePage() {
  const router = useRouter()
  const { refresh } = useAuth()
  const [token, setToken] = useState<string | null>(null)
  const [invite, setInvite] = useState<InviteDetails | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [password, setPassword] = useState("")
  const [confirm, setConfirm] = useState("")
  const [minLength, setMinLength] = useState(12)
  const [maxLength, setMaxLength] = useState(128)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // Read once (React runs effects twice in development) and keep it in memory only.
  const tokenRef = useRef<string | null>(null)

  useEffect(() => {
    if (!tokenRef.current) tokenRef.current = readToken()
    const t = tokenRef.current
    setToken(t)
    // Take the secret out of the address bar and history straight away; a reload
    // then needs the link again, which is the safer trade.
    if (t && window.location.hash) window.history.replaceState(null, "", "/invite")
    if (!t) {
      setLoadError("This invitation link is incomplete. Open the link from your invitation email again.")
      return
    }
    inspectInvite(t)
      .then(setInvite)
      .catch((err) => setLoadError(errorText(err)))
    getAuthConfig()
      .then((c) => {
        setMinLength(c.password_min_length)
        setMaxLength(c.password_max_length)
      })
      .catch(() => {})
  }, [])

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (!token) return
    if (password !== confirm) {
      setError("The passwords do not match.")
      return
    }
    setBusy(true)
    try {
      await acceptInvite(token, password)
      await refresh()
      router.replace("/dashboard")
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <header className="flex h-14 items-center px-5">
        <Link href="/" aria-label="BrotherEye home">
          <Wordmark />
        </Link>
      </header>
      <main className="flex flex-1 items-center justify-center px-5 py-10">
        <div className="w-full max-w-[400px]">
          <p className="label-mono mb-3">Invitation</p>
          {!invite && !loadError && (
            <div className="flex items-center gap-2 text-muted-foreground" aria-busy="true">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Checking your invitation…
            </div>
          )}

          {loadError && (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">Invitation not valid</h1>
              <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {loadError}
              </div>
              <p className="mt-5 text-sm text-muted-foreground">
                Already have an account?{" "}
                <Link href="/login" className="font-medium text-primary hover:underline">
                  Sign in
                </Link>
              </p>
            </>
          )}

          {invite && (
            <>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">Join {invite.organization_name}</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                You are invited as a viewer: you will see this organization&apos;s line, read-only. Choose a password to
                create your account.
              </p>

              {error && (
                <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  {error}
                </div>
              )}

              <form onSubmit={onSubmit} className="mt-6 space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="email">Email</Label>
                  <Input id="email" type="email" autoComplete="username" value={invite.email} readOnly disabled />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="password">Password</Label>
                  <Input
                    id="password"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={minLength}
                    maxLength={maxLength}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <p className="text-xs text-muted-foreground">At least {minLength} characters. A long passphrase works best.</p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="confirm">Confirm password</Label>
                  <Input
                    id="confirm"
                    type="password"
                    autoComplete="new-password"
                    required
                    maxLength={maxLength}
                    value={confirm}
                    onChange={(e) => setConfirm(e.target.value)}
                  />
                </div>
                <Button type="submit" className="w-full font-semibold" disabled={busy}>
                  {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
                  Create viewer account
                </Button>
              </form>
              <p className="mt-4 text-xs text-muted-foreground">
                This link works once and expires on {new Date(invite.expires_at).toLocaleString()}. You can turn on two-factor
                authentication from your account page afterwards.
              </p>
            </>
          )}
        </div>
      </main>
      <footer className="flex items-center justify-center gap-4 px-4 pb-6 text-xs text-muted-foreground">
        <span className="flex items-center gap-1">
          <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" /> Strictly necessary cookies only
        </span>
        <Link href="/cookies" className="underline underline-offset-2 hover:text-foreground">
          Cookie policy
        </Link>
      </footer>
    </div>
  )
}
