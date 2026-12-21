"use client"

import { useState } from "react"
import Link from "next/link"
import useSWR from "swr"
import { RefreshCw, UserPlus, Archive, Coffee } from "lucide-react"
import { PageHeader } from "@/components/page-header"
import { useAuth } from "@/components/auth-provider"
import { canEdit } from "@/lib/auth-client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Checkbox } from "@/components/ui/checkbox"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useToast } from "@/hooks/use-toast"
import { archiveOperator, fetchMyOperator, fetchOperators, myBreak, registerOperator } from "@/lib/api"
import { OperatorStatusBadge, formatClock, formatDuration } from "@/components/operators/status"

export default function OperatorsPage() {
  const { user } = useAuth()
  const editable = canEdit(user)
  const { toast } = useToast()
  const { data: operators, error, isLoading, mutate } = useSWR("operators", () => fetchOperators(), { refreshInterval: 3000 })
  const [name, setName] = useState("")
  const [code, setCode] = useState("")
  const [consent, setConsent] = useState(false)
  const [busy, setBusy] = useState(false)
  const { data: me, mutate: refreshMe } = useSWR("me-operator", fetchMyOperator, { refreshInterval: 10000, shouldRetryOnError: false })

  async function toggleMyBreak() {
    const onBreak = !!me?.break
    try {
      await myBreak(onBreak ? "end" : "start", onBreak ? undefined : { break_type: "unscheduled" })
      toast({ title: onBreak ? "Break ended" : "Break started" })
      refreshMe()
      mutate()
    } catch (err) {
      toast({ title: "Not changed", description: (err as Error).message, variant: "destructive" })
    }
  }
  const [filterText, setFilterText] = useState("")
  const [filterStatus, setFilterStatus] = useState("")
  const [filterPlace, setFilterPlace] = useState("")
  const places = [...new Set((operators ?? []).flatMap((o) => [o.station_name, o.camera_name ?? o.camera_ai_id]).filter(Boolean) as string[])].sort()
  const shown = (operators ?? []).filter(
    (o) =>
      (!filterText || `${o.display_name} ${o.employee_code ?? ""}`.toLowerCase().includes(filterText.toLowerCase())) &&
      (!filterStatus || o.status === filterStatus) &&
      (!filterPlace || o.station_name === filterPlace || (o.camera_name ?? o.camera_ai_id) === filterPlace),
  )

  async function register(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      await registerOperator({ display_name: name, employee_code: code || undefined, biometric_consent: consent })
      toast({ title: "Operator registered", description: name })
      setName("")
      setCode("")
      setConsent(false)
      mutate()
    } catch (err) {
      toast({ title: "Could not register", description: (err as Error).message, variant: "destructive" })
    } finally {
      setBusy(false)
    }
  }

  async function archive(id: number, display: string) {
    if (!window.confirm(`Archive ${display}? Their history is kept; biometric data is deleted.`)) return
    try {
      await archiveOperator(id)
      toast({ title: "Operator archived", description: display })
      mutate()
    } catch (err) {
      toast({ title: "Could not archive", description: (err as Error).message, variant: "destructive" })
    }
  }

  const now = Date.now()

  return (
    <div className="min-h-screen bg-background">
      <PageHeader title="Operators" description="Registered operators and their live status. The AI never registers people on its own.">
        <Button variant="outline" size="sm" onClick={() => mutate()} className="gap-2 bg-transparent">
          <RefreshCw className="h-4 w-4" />
          Refresh
        </Button>
      </PageHeader>

      <div className="space-y-6 p-8">
        {me?.operator && (
          <Card>
            <CardHeader>
              <CardTitle>My break</CardTitle>
              <CardDescription>
                Signed in as operator {me.operator.display_name}
                {me.break ? ` · on break since ${formatClock(me.break.start_ts)}` : me.status ? ` · ${me.status}` : ""}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button onClick={toggleMyBreak} className="gap-2">
                <Coffee className="h-4 w-4" /> {me.break ? "End my break" : "Start my break"}
              </Button>
            </CardContent>
          </Card>
        )}
        {error && (
          <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 text-destructive">
            Failed to load operators: {(error as Error).message}
          </div>
        )}

        <Card>
          <CardHeader>
            <CardTitle>Live status</CardTitle>
            <CardDescription>
              Status comes from confident AI evidence. Without fresh evidence an operator is shown as unknown, never as working.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
            {operators && operators.length === 0 && (
              <p className="text-sm text-muted-foreground">No operators registered yet{editable ? ": register one below." : "."}</p>
            )}
            {operators && operators.length > 0 && (
              <div className="mb-4 flex flex-wrap gap-2">
                <Input aria-label="Filter by name" placeholder="Name or code" className="w-48" value={filterText} onChange={(e) => setFilterText(e.target.value)} />
                <select aria-label="Filter by status" className="h-9 rounded-md border border-input bg-transparent px-2 text-sm" value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}>
                  <option value="">All statuses</option>
                  {["WORKING", "IDLE", "ON_BREAK", "AWAY", "SHIFT_ENDED", "UNKNOWN", "TRACKING_LOST", "CAMERA_OFFLINE"].map((st) => (
                    <option key={st} value={st}>{st}</option>
                  ))}
                </select>
                <select aria-label="Filter by workstation or camera" className="h-9 rounded-md border border-input bg-transparent px-2 text-sm" value={filterPlace} onChange={(e) => setFilterPlace(e.target.value)}>
                  <option value="">All workstations / cameras</option>
                  {places.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </div>
            )}
            {operators && operators.length > 0 && (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Operator</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Action</TableHead>
                    <TableHead>For</TableHead>
                    <TableHead>Last work</TableHead>
                    <TableHead>Station / camera</TableHead>
                    <TableHead>Alerts</TableHead>
                    {editable && <TableHead className="sr-only">Manage</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shown.map((op) => (
                    <TableRow key={op.id}>
                      <TableCell>
                        <Link href={`/operator/${encodeURIComponent(op.display_name)}`} className="font-medium hover:underline">
                          {op.display_name}
                        </Link>
                        <div className="font-mono text-xs text-muted-foreground">
                          #{op.id}
                          {op.employee_code ? ` · ${op.employee_code}` : ""}
                        </div>
                      </TableCell>
                      <TableCell>
                        <OperatorStatusBadge status={op.status} stale={op.stale} />
                      </TableCell>
                      <TableCell className="text-sm">
                        {op.action ?? "–"}
                        {op.confidence != null && <span className="ml-1 text-xs text-muted-foreground">{Math.round(op.confidence * 100)}%</span>}
                      </TableCell>
                      <TableCell className="font-mono text-sm">
                        {op.status_since ? formatDuration((now - new Date(op.status_since).getTime()) / 1000) : "–"}
                      </TableCell>
                      <TableCell className="font-mono text-sm">{formatClock(op.last_work_ts)}</TableCell>
                      <TableCell className="text-sm">{[op.station_name, op.camera_name ?? op.camera_ai_id].filter(Boolean).join(" / ") || "–"}</TableCell>
                      <TableCell className="text-sm">{op.open_alerts || "–"}</TableCell>
                      {editable && (
                        <TableCell>
                          <Button variant="ghost" size="sm" onClick={() => archive(op.id, op.display_name)} aria-label={`Archive ${op.display_name}`}>
                            <Archive className="h-4 w-4" />
                          </Button>
                        </TableCell>
                      )}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        {editable && (
          <Card>
            <CardHeader>
              <CardTitle>Register an operator</CardTitle>
              <CardDescription>
                Use the same name as in the shift planning: the AI attributes a workstation&apos;s person to the operator planned there.
                Biometric identification (Phase 2) is only used for operators who gave consent.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={register} className="grid gap-4 md:grid-cols-4 md:items-end">
                <div className="space-y-2">
                  <Label htmlFor="op-name">Name</Label>
                  <Input id="op-name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="op-code">Employee code (optional)</Label>
                  <Input id="op-code" value={code} onChange={(e) => setCode(e.target.value)} maxLength={50} />
                </div>
                <div className="flex items-center gap-2">
                  <Checkbox id="op-consent" checked={consent} onCheckedChange={(v) => setConsent(v === true)} />
                  <Label htmlFor="op-consent">Biometric consent recorded</Label>
                </div>
                <Button type="submit" disabled={busy || !name.trim()} className="gap-2">
                  <UserPlus className="h-4 w-4" />
                  Register
                </Button>
              </form>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  )
}
