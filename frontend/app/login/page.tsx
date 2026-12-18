"use client"

import { Suspense, useEffect, useState } from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Loader2, ShieldCheck } from "lucide-react"
import { Wordmark } from "@/components/brand"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useAuth } from "@/components/auth-provider"
import { ApiError, getAuthConfig, login, registerOrganization, type AuthConfig } from "@/lib/auth-client"
import { safeNext } from "@/lib/safe-next"

// Three ways in: an organization's administrator signs in, a viewer signs in,
// or someone registers a new organization (and becomes its administrator).
// Viewers have no sign-up here: they join through an invitation link (/invite).
type Mode = "admin" | "viewer" | "register"

const COPY: Record<Mode, { eyebrow: string; title: string; lead: string }> = {
  admin: {
    eyebrow: "Organization admin",
    title: "Sign in as administrator",
    lead: "Manage your organization's cameras, stations, planning and viewers.",
  },
  viewer: {
    eyebrow: "Viewer",
    title: "Sign in as viewer",
    lead: "Follow your organization's line, read-only. Viewer accounts are created from an invitation email.",
  },
  register: {
    eyebrow: "New organization",
    title: "Register your organization",
    lead: "You become its administrator. Your organization starts empty and nobody else can see its data.",
  },
}

/** Only same-site relative paths are allowed as a post-login destination (no open redirect). */
function LoginCard() {
  const router = useRouter()
  const params = useSearchParams()
  const { user, refresh } = useAuth()
  const next = safeNext(params.get("next"))

  const [mode, setMode] = useState<Mode>("admin")
  const [config, setConfig] = useState<AuthConfig | null>(null)
  const [configError, setConfigError] = useState(false)
  const [organizationName, setOrganizationName] = useState("")
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [confirm, setConfirm] = useState("")
  const [code, setCode] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    getAuthConfig()
      .then(setConfig)
      .catch(() => setConfigError(true))
  }, [])

  // Already signed in (e.g. opened /login in a second tab): go straight in.
  useEffect(() => {
    if (user) router.replace(next)
  }, [user, next, router])

  const minLength = config?.password_min_length ?? 12
  const maxLength = config?.password_max_length ?? 128
  const registrationOpen = config?.registration_open ?? false
  const registering = mode === "register"

  function switchMode(m: Mode) {
    setMode(m)
    setError(null)
    setPassword("")
    setConfirm("")
    setCode("")
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (registering && password !== confirm) {
      setError("The passwords do not match.")
      return
    }
    setBusy(true)
    try {
      if (registering) await registerOrganization(organizationName, email, password)
      else await login(email, password, mode, code.trim() || undefined)
      await refresh()
      router.replace(registering ? "/dashboard" : next)
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.fieldErrors.length ? err.fieldErrors.map((f) => f.message).join(" ") : err.message)
      } else {
        setError("Cannot reach the BrotherEye API. Check that it is running.")
      }
    } finally {
      setBusy(false)
    }
  }

  const copy = COPY[mode]

  return (
    <div className="w-full max-w-[400px]">
      <Tabs value={mode} onValueChange={(v) => switchMode(v as Mode)} className="mb-7">
        <TabsList className="w-full" aria-label="Account type">
          <TabsTrigger value="admin">Organization admin</TabsTrigger>
          <TabsTrigger value="viewer">Viewer</TabsTrigger>
        </TabsList>
      </Tabs>

      <div className="mb-7">
        <p className="label-mono mb-3">{copy.eyebrow}</p>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">{copy.title}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{copy.lead}</p>
      </div>

      {configError && (
        <div role="alert" className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          Cannot reach the BrotherEye API. Check that the backend is running.
        </div>
      )}
      {error && (
        <div role="alert" className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      <form onSubmit={onSubmit} className="space-y-4">
        {registering && (
          <div className="space-y-1.5">
            <Label htmlFor="organization">Organization name</Label>
            <Input
              id="organization"
              autoComplete="organization"
              required
              minLength={2}
              maxLength={120}
              value={organizationName}
              onChange={(e) => setOrganizationName(e.target.value)}
            />
          </div>
        )}

        <div className="space-y-1.5">
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            type="email"
            autoComplete="username"
            required
            maxLength={254}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="password">Password</Label>
          <Input
            id="password"
            type="password"
            autoComplete={registering ? "new-password" : "current-password"}
            required
            minLength={registering ? minLength : undefined}
            maxLength={maxLength}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {registering && (
            <p className="text-xs text-muted-foreground">At least {minLength} characters. A long passphrase works best.</p>
          )}
        </div>

        {registering ? (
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
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor="code">
              Authentication code <span className="font-normal text-muted-foreground">(optional)</span>
            </Label>
            <Input
              id="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              placeholder="Only if two-factor is on"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            />
          </div>
        )}

        <Button type="submit" className="w-full font-semibold" disabled={busy || configError}>
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
          {registering ? "Register organization" : "Sign in"}
        </Button>
      </form>

      <div className="mt-5 text-center text-sm text-muted-foreground">
        {registering ? (
          <>
            Already registered?{" "}
            <button type="button" onClick={() => switchMode("admin")} className="font-medium text-primary hover:underline">
              Sign in
            </button>
          </>
        ) : mode === "viewer" ? (
          "No viewer account? Ask your organization's administrator for an invitation."
        ) : registrationOpen ? (
          <>
            New to BrotherEye?{" "}
            <button type="button" onClick={() => switchMode("register")} className="font-medium text-primary hover:underline">
              Register organization
            </button>
          </>
        ) : (
          "Registration of new organizations is closed."
        )}
      </div>
    </div>
  )
}

export default function LoginPage() {
  return (
    <div className="grid min-h-screen bg-background lg:grid-cols-[1.1fr_1fr]">
      {/* brand panel */}
      <aside className="relative hidden overflow-hidden border-r border-border bg-sidebar lg:flex lg:flex-col lg:justify-between lg:p-10">
        <div className="bg-grid absolute inset-0 [mask-image:linear-gradient(to_bottom,black,transparent_85%)]" />
        <Link href="/" className="relative" aria-label="BrotherEye home">
          <Wordmark sub="Line monitor" />
        </Link>
        <div className="relative max-w-md">
          <p className="label-mono">Restricted system</p>
          <p className="mt-4 text-[34px] font-semibold leading-[1.1] tracking-[-0.03em] text-foreground">
            Sign in to see your line.
            <br />
            <span className="text-muted-foreground">Only your line.</span>
          </p>
          <ul className="mt-8 space-y-3 text-sm text-muted-foreground">
            <li className="flex items-center gap-3">
              <span className="h-px w-5 bg-primary" /> Each organization sees only its own data
            </li>
            <li className="flex items-center gap-3">
              <span className="h-px w-5 bg-primary" /> Encrypted end to end on your own network
            </li>
            <li className="flex items-center gap-3">
              <span className="h-px w-5 bg-primary" /> Every sign-in is rate limited and audited
            </li>
          </ul>
        </div>
        <p className="label-mono relative">Authorised personnel only</p>
      </aside>

      <div className="flex min-h-screen flex-col">
        <header className="flex h-14 items-center justify-between px-5 lg:hidden">
          <Link href="/" aria-label="BrotherEye home">
            <Wordmark />
          </Link>
        </header>
        <main className="flex flex-1 items-center justify-center px-5 py-10">
          <Suspense fallback={<Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />}>
            <LoginCard />
          </Suspense>
        </main>
        <footer className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 px-4 pb-6 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" /> Strictly necessary cookies only
          </span>
          <Link href="/cookies" className="underline underline-offset-2 hover:text-foreground">
            Cookie policy
          </Link>
        </footer>
      </div>
    </div>
  )
}
