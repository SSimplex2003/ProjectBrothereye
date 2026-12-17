"use client"

import useSWR from "swr"
import { ShieldAlert } from "lucide-react"
import { PageHeader } from "@/components/page-header"
import { Badge } from "@/components/ui/badge"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useToast } from "@/components/ui/use-toast"
import { useAuth } from "@/components/auth-provider"
import { ApiError, listUsers, updateUser, type ManagedUser, type Role } from "@/lib/auth-client"

function formatDate(value: string | null) {
  return value ? new Date(value).toLocaleString() : "Never"
}

export default function UsersPage() {
  const { user } = useAuth()
  const { toast } = useToast()
  const isAdmin = user?.role === "admin"
  const { data, error, mutate, isLoading } = useSWR(isAdmin ? "auth-users" : null, listUsers)

  async function change(target: ManagedUser, patch: { role?: Role; is_active?: boolean }) {
    try {
      const updated = await updateUser(target.id, patch)
      mutate((list) => list?.map((u) => (u.id === updated.id ? updated : u)), { revalidate: false })
      toast({ title: "User updated", description: `${updated.email} was signed out so the change applies now.` })
    } catch (err) {
      toast({ title: "Update failed", description: err instanceof ApiError ? err.message : "Try again.", variant: "destructive" })
    }
  }

  if (!isAdmin) {
    return (
      <div>
        <PageHeader title="Users" />
        <div className="flex items-center gap-3 p-8 text-muted-foreground">
          <ShieldAlert className="h-5 w-5" aria-hidden="true" /> Only administrators can manage users.
        </div>
      </div>
    )
  }

  return (
    <div>
      <PageHeader title="Users" description="Roles and access. Changes sign the affected user out immediately." />
      <div className="p-4 sm:p-6 lg:p-8">
        <div className="mb-4 grid gap-2 text-sm text-muted-foreground sm:grid-cols-3">
          <p><strong className="text-foreground">Admin</strong> - everything, including this page.</p>
          <p><strong className="text-foreground">Operator</strong> - view, create, edit and delete monitoring data.</p>
          <p><strong className="text-foreground">Viewer</strong> - read-only. New sign-ups start here.</p>
        </div>

        {error && <p role="alert" className="text-destructive">Could not load users.</p>}
        {isLoading && <p className="text-muted-foreground">Loading…</p>}

        {data && (
          <div className="overflow-x-auto rounded-xl border border-border bg-card">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-border bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-4 py-3">Email</th>
                  <th className="px-4 py-3">Role</th>
                  <th className="px-4 py-3">2FA</th>
                  <th className="px-4 py-3">Last sign-in</th>
                  <th className="px-4 py-3">Active</th>
                </tr>
              </thead>
              <tbody>
                {data.map((u) => {
                  const self = u.id === user?.id
                  return (
                    <tr key={u.id} className="border-b border-border last:border-0">
                      <td className="px-4 py-3 font-medium">
                        {u.email}
                        {self && <span className="ml-2 text-xs text-muted-foreground">(you)</span>}
                      </td>
                      <td className="px-4 py-3">
                        <Select value={u.role} disabled={self} onValueChange={(role) => change(u, { role: role as Role })}>
                          <SelectTrigger className="h-8 w-32" aria-label={`Role for ${u.email}`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="admin">Admin</SelectItem>
                            <SelectItem value="operator">Operator</SelectItem>
                            <SelectItem value="viewer">Viewer</SelectItem>
                          </SelectContent>
                        </Select>
                      </td>
                      <td className="px-4 py-3">
                        {u.mfa_enabled ? <Badge>On</Badge> : <Badge variant="outline">Off</Badge>}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{formatDate(u.last_login_at)}</td>
                      <td className="px-4 py-3">
                        <Switch
                          checked={u.is_active}
                          disabled={self}
                          aria-label={`${u.is_active ? "Deactivate" : "Activate"} ${u.email}`}
                          onCheckedChange={(checked) => change(u, { is_active: checked })}
                        />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
