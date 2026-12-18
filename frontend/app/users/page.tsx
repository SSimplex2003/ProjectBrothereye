"use client"

import { useState } from "react"
import useSWR from "swr"
import { Copy, Loader2, MailPlus, ShieldAlert, Trash2, X } from "lucide-react"
import { PageHeader } from "@/components/page-header"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { useToast } from "@/components/ui/use-toast"
import { useAuth } from "@/components/auth-provider"
import {
  ApiError,
  ROLE_LABEL,
  inviteViewer,
  listMembers,
  removeViewer,
  revokeInvite,
  setViewerActive,
  setViewerCameraAccess,
  type ManagedUser,
  type PendingInvitation,
} from "@/lib/auth-client"

function formatDate(value: string | null) {
  return value ? new Date(value).toLocaleString() : "Never"
}

const errText = (err: unknown) => (err instanceof ApiError ? err.message : "Try again.")

function InviteForm({ onInvited }: { onInvited: () => void }) {
  const { toast } = useToast()
  const [email, setEmail] = useState("")
  const [busy, setBusy] = useState(false)
  const [link, setLink] = useState<{ email: string; url: string; mailError: boolean } | null>(null)

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setLink(null)
    try {
      const result = await inviteViewer(email)
      if (result.emailed) {
        toast({ title: "Invitation sent", description: `${result.invitation.email} will receive a single-use link.` })
      } else if (result.invite_url) {
        setLink({ email: result.invitation.email, url: result.invite_url, mailError: Boolean(result.mail_error) })
      }
      setEmail("")
      onInvited()
    } catch (err) {
      toast({ title: "Invitation failed", description: errText(err), variant: "destructive" })
    } finally {
      setBusy(false)
    }
  }

  async function copy() {
    if (!link) return
    try {
      await navigator.clipboard.writeText(link.url)
      toast({ title: "Link copied" })
    } catch {
      toast({ title: "Copy failed", description: "Select the link and copy it by hand.", variant: "destructive" })
    }
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-3">
        <div className="min-w-64 flex-1 space-y-1.5">
          <Label htmlFor="invite-email">Invite a viewer by email</Label>
          <Input id="invite-email" type="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" />
        </div>
        <Button type="submit" disabled={busy}>
          {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <MailPlus className="mr-2 h-4 w-4" aria-hidden="true" />}
          Send invitation
        </Button>
      </form>
      {link && (
        <div role="status" className="mt-4 space-y-2 rounded-md border border-primary/30 bg-primary/10 p-3 text-sm">
          <div className="flex items-start justify-between gap-2">
            <p>
              {link.mailError ? "The email could not be sent." : "Email is not set up on this server."} Give this single-use link to{" "}
              <strong>{link.email}</strong> yourself, privately. It is shown only once.
            </p>
            <button type="button" onClick={() => setLink(null)} aria-label="Hide link" className="text-muted-foreground hover:text-foreground">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="flex gap-2">
            <Input readOnly value={link.url} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} aria-label="Invitation link" />
            <Button type="button" variant="outline" onClick={copy}>
              <Copy className="mr-2 h-4 w-4" aria-hidden="true" /> Copy
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

export default function UsersPage() {
  const { user } = useAuth()
  const { toast } = useToast()
  const isAdmin = user?.role === "admin"
  const { data, error, mutate, isLoading } = useSWR(isAdmin ? "org-members" : null, listMembers)

  async function toggle(target: ManagedUser, active: boolean) {
    try {
      await setViewerActive(target.id, active)
      await mutate()
      toast({ title: active ? "Viewer activated" : "Viewer deactivated", description: active ? undefined : `${target.email} was signed out.` })
    } catch (err) {
      toast({ title: "Update failed", description: errText(err), variant: "destructive" })
    }
  }

  async function toggleCameras(target: ManagedUser, allowed: boolean) {
    try {
      await setViewerCameraAccess(target.id, allowed)
      await mutate()
      toast({
        title: allowed ? "Camera access granted" : "Camera access removed",
        description: allowed ? `${target.email} can now see cameras.` : `${target.email} no longer sees cameras; open streams were closed.`,
      })
    } catch (err) {
      toast({ title: "Update failed", description: errText(err), variant: "destructive" })
    }
  }

  async function remove(target: ManagedUser) {
    if (!window.confirm(`Remove ${target.email}? Their account is deleted and they are signed out.`)) return
    try {
      await removeViewer(target.id)
      await mutate()
      toast({ title: "Viewer removed", description: target.email })
    } catch (err) {
      toast({ title: "Remove failed", description: errText(err), variant: "destructive" })
    }
  }

  async function revoke(invite: PendingInvitation) {
    try {
      await revokeInvite(invite.id)
      await mutate()
      toast({ title: "Invitation revoked", description: `The link sent to ${invite.email} no longer works.` })
    } catch (err) {
      toast({ title: "Revoke failed", description: errText(err), variant: "destructive" })
    }
  }

  if (!isAdmin) {
    return (
      <div>
        <PageHeader title="Members" />
        <div className="flex items-center gap-3 p-8 text-muted-foreground">
          <ShieldAlert className="h-5 w-5" aria-hidden="true" /> Only your organization&apos;s administrator can manage members.
        </div>
      </div>
    )
  }

  return (
    <div>
      <PageHeader
        title="Members"
        description={`People in ${user.organization.name}. Viewers join only through an invitation; they handle alerts and upload schedules, and see cameras only if you allow it.`}
      />
      <div className="space-y-6 p-4 sm:p-6 lg:p-8">
        <InviteForm onInvited={() => mutate()} />

        {error && <p role="alert" className="text-destructive">Could not load members.</p>}
        {isLoading && <p className="text-muted-foreground">Loading…</p>}

        {data && data.invitations.length > 0 && (
          <section>
            <h2 className="label-mono mb-2">Pending invitations</h2>
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-border bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3">Email</th>
                    <th className="px-4 py-3">Sent</th>
                    <th className="px-4 py-3">Expires</th>
                    <th className="px-4 py-3"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {data.invitations.map((inv) => (
                    <tr key={inv.id} className="border-b border-border last:border-0">
                      <td className="px-4 py-3 font-medium">{inv.email}</td>
                      <td className="px-4 py-3 text-muted-foreground">{formatDate(inv.created_at)}</td>
                      <td className="px-4 py-3 text-muted-foreground">{formatDate(inv.expires_at)}</td>
                      <td className="px-4 py-3 text-right">
                        <Button variant="ghost" size="sm" onClick={() => revoke(inv)}>
                          Revoke
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {data && (
          <section>
            <h2 className="label-mono mb-2">Members</h2>
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-border bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3">Email</th>
                    <th className="px-4 py-3">Role</th>
                    <th className="px-4 py-3">2FA</th>
                    <th className="px-4 py-3">Last sign-in</th>
                    <th className="px-4 py-3">Cameras</th>
                    <th className="px-4 py-3">Active</th>
                    <th className="px-4 py-3"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {data.members.map((u) => {
                    const self = u.id === user.id
                    const isViewer = u.role === "viewer"
                    return (
                      <tr key={u.id} className="border-b border-border last:border-0">
                        <td className="px-4 py-3 font-medium">
                          {u.email}
                          {self && <span className="ml-2 text-xs text-muted-foreground">(you)</span>}
                        </td>
                        <td className="px-4 py-3">
                          <Badge variant={isViewer ? "outline" : "secondary"}>{ROLE_LABEL[u.role]}</Badge>
                        </td>
                        <td className="px-4 py-3">{u.mfa_enabled ? <Badge>On</Badge> : <Badge variant="outline">Off</Badge>}</td>
                        <td className="px-4 py-3 text-muted-foreground">{formatDate(u.last_login_at)}</td>
                        <td className="px-4 py-3">
                          {isViewer ? (
                            <div className="flex items-center gap-2">
                              <Switch
                                checked={u.can_view_cameras}
                                aria-label={`${u.can_view_cameras ? "Remove camera access for" : "Give camera access to"} ${u.email}`}
                                onCheckedChange={(checked) => toggleCameras(u, checked)}
                              />
                              {!u.can_view_cameras && u.camera_access_requested_at && <Badge>Requested</Badge>}
                            </div>
                          ) : (
                            <span className="text-muted-foreground">Always</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {isViewer ? (
                            <Switch
                              checked={u.is_active}
                              aria-label={`${u.is_active ? "Deactivate" : "Activate"} ${u.email}`}
                              onCheckedChange={(checked) => toggle(u, checked)}
                            />
                          ) : (
                            <span className="text-muted-foreground">Always</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {isViewer && (
                            <Button variant="ghost" size="sm" onClick={() => remove(u)} aria-label={`Remove ${u.email}`}>
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
