"use client"

import { useState } from "react"
import { Building2, KeyRound, Loader2, LogOut, ShieldCheck, ShieldOff, UserRound, Video } from "lucide-react"
import { PageHeader } from "@/components/page-header"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { useAuth } from "@/components/auth-provider"
import { ApiError, ROLE_LABEL, requestCameraAccess, changePassword, disableMfa, enableMfa, renameOrganization, startMfaSetup } from "@/lib/auth-client"

const ROLE_TEXT = {
  admin: "You own this organization: you manage its data and invite its viewers.",
  viewer: "You see this organization's stations, planning and history, handle its alerts, export CSVs and upload schedules. Anything else is changed by its administrator.",
} as const

function errorText(err: unknown) {
  if (err instanceof ApiError) return err.fieldErrors.length ? err.fieldErrors.map((f) => f.message).join(" ") : err.message
  return "Something went wrong. Try again."
}

function Section({ icon: Icon, title, description, children }: { icon: typeof KeyRound; title: string; description: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-border bg-card p-5 sm:p-6">
      <div className="mb-4 flex items-start gap-3">
        <Icon className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
        <div>
          <h2 className="font-semibold text-card-foreground">{title}</h2>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
      </div>
      {children}
    </section>
  )
}

function Message({ kind, text }: { kind: "error" | "ok"; text: string }) {
  return (
    <div
      role={kind === "error" ? "alert" : "status"}
      className={
        kind === "error"
          ? "rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          : "rounded-md border border-primary/30 bg-primary/10 px-3 py-2 text-sm text-foreground"
      }
    >
      {text}
    </div>
  )
}

function PasswordForm() {
  const [current, setCurrent] = useState("")
  const [next, setNext] = useState("")
  const [confirm, setConfirm] = useState("")
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: "error" | "ok"; text: string } | null>(null)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setMsg(null)
    if (next !== confirm) return setMsg({ kind: "error", text: "The new passwords do not match." })
    setBusy(true)
    try {
      await changePassword(current, next)
      setCurrent("")
      setNext("")
      setConfirm("")
      setMsg({ kind: "ok", text: "Password changed. Every other session on other devices has been signed out." })
    } catch (err) {
      setMsg({ kind: "error", text: errorText(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} className="grid max-w-md gap-3">
      {msg && <Message {...msg} />}
      <div className="space-y-1.5">
        <Label htmlFor="current-password">Current password</Label>
        <Input id="current-password" type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="new-password">New password</Label>
        <Input id="new-password" type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={next} onChange={(e) => setNext(e.target.value)} />
        <p className="text-xs text-muted-foreground">At least 12 characters. A long passphrase works best.</p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="confirm-password">Confirm new password</Label>
        <Input id="confirm-password" type="password" autoComplete="new-password" required maxLength={128} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
      </div>
      <div>
        <Button type="submit" disabled={busy}>
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
          Change password
        </Button>
      </div>
    </form>
  )
}

function TwoFactor() {
  const { user, refresh } = useAuth()
  const [setup, setSetup] = useState<{ secret: string; otpauth_uri: string } | null>(null)
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: "error" | "ok"; text: string } | null>(null)
  const enabled = Boolean(user?.mfa_enabled)

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setMsg(null)
    try {
      await action()
    } catch (err) {
      setMsg({ kind: "error", text: errorText(err) })
    } finally {
      setBusy(false)
    }
  }

  const codeInput = (
    <div className="space-y-1.5">
      <Label htmlFor="totp">6-digit code from your authenticator app</Label>
      <Input
        id="totp"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]{6}"
        maxLength={6}
        required
        className="max-w-[10rem] font-mono tracking-widest"
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
      />
    </div>
  )

  if (enabled) {
    return (
      <form
        className="grid max-w-md gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          run(async () => {
            await disableMfa(code)
            setCode("")
            await refresh()
            setMsg({ kind: "ok", text: "Two-factor authentication is now off." })
          })
        }}
      >
        {msg && <Message {...msg} />}
        <p className="text-sm">
          <Badge className="mr-2">On</Badge>
          Signing in asks for a code from your authenticator app.
        </p>
        {codeInput}
        <div>
          <Button type="submit" variant="outline" disabled={busy}>
            <ShieldOff className="mr-2 h-4 w-4" aria-hidden="true" /> Turn off two-factor
          </Button>
        </div>
      </form>
    )
  }

  if (!setup) {
    return (
      <div className="grid max-w-md gap-3">
        {msg && <Message {...msg} />}
        <p className="text-sm text-muted-foreground">
          Add a second step to sign-in with any TOTP authenticator app (Microsoft Authenticator, Google Authenticator,
          1Password, Bitwarden, …).
        </p>
        <div>
          <Button disabled={busy} onClick={() => run(async () => setSetup(await startMfaSetup()))}>
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
            Set up two-factor
          </Button>
        </div>
      </div>
    )
  }

  return (
    <form
      className="grid max-w-md gap-3"
      onSubmit={(e) => {
        e.preventDefault()
        run(async () => {
          await enableMfa(code)
          setCode("")
          setSetup(null)
          await refresh()
          setMsg({ kind: "ok", text: "Two-factor authentication is on. You will need a code each time you sign in." })
        })
      }}
    >
      {msg && <Message {...msg} />}
      <ol className="list-decimal space-y-2 pl-5 text-sm">
        <li>
          In your authenticator app choose <em>add account → enter a setup key</em>, and enter this key (time-based):
          <code className="mt-1 block break-all rounded-md border border-border bg-muted px-2 py-1.5 font-mono text-xs">{setup.secret}</code>
          <span className="text-xs text-muted-foreground">
            Or open this link on the device with the app:{" "}
            <a href={setup.otpauth_uri} className="text-primary underline underline-offset-2">
              add to authenticator
            </a>
          </span>
        </li>
        <li>Enter the 6-digit code the app shows to confirm.</li>
      </ol>
      {codeInput}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>
          <ShieldCheck className="mr-2 h-4 w-4" aria-hidden="true" /> Confirm and turn on
        </Button>
        <Button type="button" variant="ghost" onClick={() => setSetup(null)}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

function OrganizationForm({ current }: { current: string }) {
  const { refresh } = useAuth()
  const [name, setName] = useState(current)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: "error" | "ok"; text: string } | null>(null)

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    setMsg(null)
    setBusy(true)
    try {
      await renameOrganization(name)
      await refresh()
      setMsg({ kind: "ok", text: "Organization renamed." })
    } catch (err) {
      setMsg({ kind: "error", text: errorText(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3">
      {msg && <Message kind={msg.kind} text={msg.text} />}
      <div className="space-y-1.5">
        <Label htmlFor="org-name">Organization name</Label>
        <div className="flex flex-wrap gap-2">
          <Input id="org-name" className="max-w-sm" required minLength={2} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
          <Button type="submit" variant="outline" disabled={busy || name.trim() === current}>
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
            Rename
          </Button>
        </div>
      </div>
    </form>
  )
}

function CameraAccess() {
  const { user, refresh } = useAuth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!user) return null
  if (user.camera_access) return <p className="text-sm">Your administrator has given you camera access.</p>
  if (user.camera_access_requested) return <p className="text-sm">Request sent. Your administrator will see it on the Members page.</p>
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">You do not see cameras or their video until your administrator allows it.</p>
      <Button
        disabled={busy}
        onClick={async () => {
          setBusy(true)
          setError(null)
          try {
            await requestCameraAccess()
            await refresh()
          } catch (e) {
            setError(errorText(e))
          } finally {
            setBusy(false)
          }
        }}
      >
        {busy ? "Sending..." : "Ask for camera access"}
      </Button>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  )
}

export default function AccountPage() {
  const { user, signOut } = useAuth()
  if (!user) return null

  return (
    <div>
      <PageHeader title="Account" description="Your profile, password, two-factor authentication and sessions" />
      <div className="mx-auto grid max-w-4xl gap-6 p-4 sm:p-6 lg:p-8">
        <Section icon={UserRound} title="Profile" description="The account you are signed in with.">
          <dl className="grid gap-2 text-sm sm:grid-cols-[8rem_1fr]">
            <dt className="text-muted-foreground">Email</dt>
            <dd className="font-medium">{user.email}</dd>
            <dt className="text-muted-foreground">Organization</dt>
            <dd className="font-medium">{user.organization.name}</dd>
            <dt className="text-muted-foreground">Role</dt>
            <dd>
              <Badge variant="secondary">{ROLE_LABEL[user.role]}</Badge>
              <span className="ml-2 text-muted-foreground">{ROLE_TEXT[user.role]}</span>
            </dd>
          </dl>
        </Section>

        {user.role === "viewer" && (
          <Section icon={Video} title="Camera access" description="Cameras are shown to viewers only with the administrator's permission.">
            <CameraAccess />
          </Section>
        )}

        {user.role === "admin" && (
          <Section icon={Building2} title="Organization" description="Shown to your viewers and in invitation emails.">
            <OrganizationForm current={user.organization.name} />
          </Section>
        )}

        <Section icon={KeyRound} title="Password" description="Changing it signs out your other sessions.">
          <PasswordForm />
        </Section>

        <Section icon={ShieldCheck} title="Two-factor authentication" description="A time-based one-time code on top of your password.">
          <TwoFactor />
        </Section>

        <Section icon={LogOut} title="Sessions" description="Sessions end after 15 minutes of inactivity or 12 hours after sign-in.">
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => signOut(false)}>
              Sign out
            </Button>
            <Button variant="outline" onClick={() => signOut(true)}>
              Sign out everywhere
            </Button>
          </div>
        </Section>
      </div>
    </div>
  )
}
