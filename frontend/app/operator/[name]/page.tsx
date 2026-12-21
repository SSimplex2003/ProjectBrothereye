"use client"

import { use, useMemo, useState } from "react"
import useSWR from "swr"
import { useRouter } from "next/navigation"
import { ArrowLeft, RefreshCw, User, Coffee, LogOut, LogIn, Check, X } from "lucide-react"
import { PageHeader } from "@/components/page-header"
import { useAuth } from "@/components/auth-provider"
import { canEdit, canHandleAlerts, listMembers } from "@/lib/auth-client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useToast } from "@/hooks/use-toast"
import {
  correctOperatorPeriod,
  fetchMonitoringSettings,
  linkOperatorAccount,
  fetchOperatorActions,
  fetchOperatorSummary,
  fetchOperatorTimeline,
  fetchOperatorTransitions,
  fetchOperators,
  operatorCommand,
  reviewBreak,
  updateAlertStatus,
  type OperatorStatus,
  type TimeTotals,
} from "@/lib/api"
import {
  CATEGORY_LABEL,
  OperatorStatusBadge,
  STATUS_LABEL,
  StatusTimeline,
  formatClock,
  formatDuration,
} from "@/components/operators/status"

const CATEGORIES: (keyof TimeTotals)[] = ["active", "idle", "break", "away", "unknown"]
const CORRECTABLE: OperatorStatus[] = ["WORKING", "IDLE", "ON_BREAK", "AWAY", "SHIFT_ENDED", "UNKNOWN"]

export default function OperatorDetailPage({ params }: { params: Promise<{ name: string }> }) {
  const { name } = use(params)
  const operatorName = decodeURIComponent(name)
  const router = useRouter()
  const { user } = useAuth()
  const editable = canEdit(user)
  const { data: members } = useSWR(editable ? "members" : null, listMembers, { shouldRetryOnError: false })
  const handlesAlerts = canHandleAlerts(user)
  const { toast } = useToast()
  const [date, setDate] = useState("")

  const { data: operators, error: listError, mutate: refreshOperators } = useSWR("operators-all", () => fetchOperators(true))
  const { data: monitoring } = useSWR("monitoring-settings", fetchMonitoringSettings, { shouldRetryOnError: false })
  const expectedBreakS = typeof monitoring?.settings.expected_break_minutes === "number" ? monitoring.settings.expected_break_minutes * 60 : null
  const op = useMemo(
    () => operators?.find((o) => o.display_name.toLowerCase() === operatorName.toLowerCase()),
    [operators, operatorName],
  )
  const key = op ? `${op.id}-${date}` : null
  const { data: summary, error: summaryError, mutate: refreshSummary } = useSWR(
    key && `op-summary-${key}`,
    () => fetchOperatorSummary(op!.id, date || undefined),
    { refreshInterval: 3000 },
  )
  const { data: timeline, mutate: refreshTimeline } = useSWR(key && `op-timeline-${key}`, () => fetchOperatorTimeline(op!.id, date || undefined), { refreshInterval: 5000 })
  const { data: transitions } = useSWR(key && `op-transitions-${key}`, () => fetchOperatorTransitions(op!.id, date || undefined), { refreshInterval: 10000 })
  const { data: actions } = useSWR(key && `op-actions-${key}`, () => fetchOperatorActions(op!.id, date || undefined), { refreshInterval: 10000 })

  const refresh = () => {
    refreshSummary()
    refreshTimeline()
  }

  async function run(label: string, fn: () => Promise<unknown>) {
    try {
      await fn()
      toast({ title: label })
      refresh()
    } catch (err) {
      toast({ title: `${label} failed`, description: (err as Error).message, variant: "destructive" })
    }
  }

  const [corr, setCorr] = useState({ start: "", end: "", status: "IDLE" as OperatorStatus, reason: "" })
  async function submitCorrection(e: React.FormEvent) {
    e.preventDefault()
    if (!op) return
    await run("Correction saved", () =>
      correctOperatorPeriod(op.id, {
        start_ts: new Date(corr.start).toISOString(),
        end_ts: new Date(corr.end).toISOString(),
        status: corr.status,
        reason: corr.reason,
      }),
    )
  }

  const onBreak = summary?.current.status === "ON_BREAK"
  const t = summary?.totals

  return (
    <div className="min-h-screen bg-background">
      <PageHeader title={operatorName} description="Status, working time and alerts from validated status intervals">
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => router.push("/operators")} className="gap-2">
            <ArrowLeft className="h-4 w-4" />
            Operators
          </Button>
          <Button variant="outline" size="sm" onClick={refresh} className="gap-2 bg-transparent">
            <RefreshCw className="h-4 w-4" />
            Refresh
          </Button>
        </div>
      </PageHeader>

      <div className="space-y-6 p-8">
        {(listError || summaryError) && (
          <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 text-destructive">
            Failed to load operator data. Make sure the backend API is running.
          </div>
        )}
        {operators && !op && (
          <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
            <User className="mb-4 h-12 w-12" />
            <p>{operatorName} is not a registered operator.</p>
            <p className="text-sm">Register them on the Operators page to track their time.</p>
          </div>
        )}

        {op && summary && t && (
          <>
            <div className="grid gap-6 lg:grid-cols-3">
              <Card>
                <CardHeader>
                  <CardTitle>Now</CardTitle>
                  <CardDescription>
                    #{op.id}
                    {op.employee_code ? ` · ${op.employee_code}` : ""}
                    {!op.active && " · archived"}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3 text-sm">
                  <OperatorStatusBadge status={summary.current.status} stale={summary.current.stale} />
                  <dl className="grid grid-cols-2 gap-2">
                    <dt className="text-muted-foreground">Action</dt>
                    <dd>
                      {summary.current.action ?? "–"}
                      {summary.current.confidence != null && ` (${Math.round(summary.current.confidence * 100)}%)`}
                    </dd>
                    <dt className="text-muted-foreground">Since</dt>
                    <dd className="font-mono">
                      {formatClock(summary.current.since)} · {formatDuration(summary.current.duration_s)}
                    </dd>
                    <dt className="text-muted-foreground">Last evidence</dt>
                    <dd className="font-mono">{formatClock(summary.current.last_evidence_ts)}</dd>
                    <dt className="text-muted-foreground">Last work</dt>
                    <dd className="font-mono">
                      {summary.last_work ? `${formatClock(summary.last_work.ts)} (${summary.last_work.action ?? "work"})` : "–"}
                    </dd>
                    <dt className="text-muted-foreground">Camera</dt>
                    <dd>{op.camera_name ?? summary.current.camera_ai_id ?? "–"}</dd>
                    <dt className="text-muted-foreground">Station</dt>
                    <dd>{op.station_name ?? summary.shifts[0]?.station_name ?? "–"}</dd>
                  </dl>
                  {editable && op.active && (
                    <div className="flex flex-wrap gap-2 pt-2">
                      {onBreak ? (
                        <Button size="sm" onClick={() => run("Break ended", () => operatorCommand(op.id, "breaks/end"))} className="gap-1">
                          <Coffee className="h-4 w-4" /> End break
                        </Button>
                      ) : (
                        <>
                          <Button size="sm" variant="outline" onClick={() => run("Break started", () => operatorCommand(op.id, "breaks/start", { break_type: "scheduled" }))} className="gap-1">
                            <Coffee className="h-4 w-4" /> Scheduled break
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => run("Break started", () => operatorCommand(op.id, "breaks/start", { break_type: "unscheduled" }))} className="gap-1">
                            <Coffee className="h-4 w-4" /> Unscheduled break
                          </Button>
                        </>
                      )}
                      {summary.current.status === "SHIFT_ENDED" ? (
                        <Button size="sm" variant="outline" onClick={() => run("Checked in", () => operatorCommand(op.id, "check-in"))} className="gap-1">
                          <LogIn className="h-4 w-4" /> Check in
                        </Button>
                      ) : (
                        <Button size="sm" variant="outline" onClick={() => run("Checked out", () => operatorCommand(op.id, "check-out"))} className="gap-1">
                          <LogOut className="h-4 w-4" /> Check out
                        </Button>
                      )}
                    </div>
                  )}
                  {editable && op.active && members && (
                    <div className="space-y-1 pt-2">
                      <Label htmlFor="op-account">Sign-in account (lets this operator start and end their own breaks)</Label>
                      <select
                        id="op-account"
                        className="h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm"
                        value={op.user_id ?? ""}
                        onChange={(e) =>
                          run(e.target.value ? "Account linked" : "Account unlinked", async () => {
                            await linkOperatorAccount(op.id, e.target.value ? Number(e.target.value) : null)
                            await refreshOperators()
                          })
                        }
                      >
                        <option value="">No account</option>
                        {members.members
                          .filter((m) => m.is_active)
                          .map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.email}
                            </option>
                          ))}
                      </select>
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card className="lg:col-span-2">
                <CardHeader>
                  <CardTitle>Time {summary.window.kind === "shift" ? "in shift" : "today"}</CardTitle>
                  <CardDescription>
                    {summary.shifts.length
                      ? summary.shifts.map((s) => `${s.shift_name}: ${formatClock(s.start_ts)}–${formatClock(s.end_ts)}`).join(", ")
                      : `No planned shift on ${summary.date}: showing the whole day (${summary.timezone})`}
                    . Categories add up to the elapsed {formatDuration(summary.elapsed_s)}.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
                    {CATEGORIES.map((c) => (
                      <div key={c} className="rounded-lg bg-muted/50 p-3">
                        <p className="text-xs text-muted-foreground">{CATEGORY_LABEL[c]}</p>
                        <p className="font-mono text-lg font-semibold" data-testid={`total-${c}`}>
                          {formatDuration(t[c])}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {summary.elapsed_s ? `${((t[c] / summary.elapsed_s) * 100).toFixed(1)}%` : "–"}
                        </p>
                      </div>
                    ))}
                  </div>
                  <p className="text-sm text-muted-foreground">
                    Breaks: {summary.breaks_count} · Open alerts: {summary.open_alerts}
                    {summary.shift_ended_s > 0 && ` · After check-out: ${formatDuration(summary.shift_ended_s)}`}
                  </p>
                  {timeline && <StatusTimeline segments={timeline.segments} />}
                  <div className="flex items-center gap-2">
                    <Label htmlFor="op-date" className="text-sm">Date</Label>
                    <Input id="op-date" type="date" value={date || summary.date} onChange={(e) => setDate(e.target.value)} className="w-44" />
                  </div>
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader>
                <CardTitle>Timeline</CardTitle>
                <CardDescription>Every status period with second-level timestamps</CardDescription>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Status</TableHead>
                      <TableHead>From</TableHead>
                      <TableHead>To</TableHead>
                      <TableHead>Duration</TableHead>
                      <TableHead>Action</TableHead>
                      <TableHead>Source</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(timeline?.segments ?? []).slice().reverse().map((s, i) => (
                      <TableRow key={`${s.start}-${i}`}>
                        <TableCell>{s.status === "UNOBSERVED" ? <span className="text-muted-foreground">{STATUS_LABEL.UNOBSERVED}</span> : <OperatorStatusBadge status={s.status} />}</TableCell>
                        <TableCell className="font-mono">{formatClock(s.start)}</TableCell>
                        <TableCell className="font-mono">{s.open ? "now" : formatClock(s.end)}</TableCell>
                        <TableCell className="font-mono">{formatDuration(s.seconds)}</TableCell>
                        <TableCell>{s.action ?? "–"}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{s.source ?? "–"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <div className="grid gap-6 lg:grid-cols-2">
              <Card>
                <CardHeader>
                  <CardTitle>Breaks</CardTitle>
                  <CardDescription>AI suggestions only count after a person confirms them</CardDescription>
                </CardHeader>
                <CardContent className="space-y-2">
                  {summary.breaks.length === 0 && <p className="text-sm text-muted-foreground">No breaks in this period.</p>}
                  {summary.breaks.map((b) => (
                    <div key={b.id} className="flex items-center justify-between rounded-md border border-border p-2 text-sm">
                      <span>
                        {b.break_type} · {b.origin.replace("_", " ")} · <strong>{b.confirmation_status}</strong>
                      </span>
                      <span className="font-mono">
                        {formatClock(b.start_ts)}–{b.end_ts ? formatClock(b.end_ts) : "now"}
                        {b.end_ts && ` (${formatDuration((new Date(b.end_ts).getTime() - new Date(b.start_ts).getTime()) / 1000)})`}
                        {expectedBreakS != null && (new Date(b.end_ts ?? Date.now()).getTime() - new Date(b.start_ts).getTime()) / 1000 > expectedBreakS && (
                          <span className="ml-1 text-xs text-amber-600" title="Longer than the expected break length in Monitoring settings: review, not misconduct">longer than expected</span>
                        )}
                      </span>
                      {editable && b.confirmation_status === "suggested" && (
                        <span className="flex gap-1">
                          <Button size="sm" variant="ghost" aria-label="Confirm break" onClick={() => run("Break confirmed", () => reviewBreak(b.id, "confirm"))}>
                            <Check className="h-4 w-4" />
                          </Button>
                          <Button size="sm" variant="ghost" aria-label="Reject break" onClick={() => run("Break rejected", () => reviewBreak(b.id, "reject"))}>
                            <X className="h-4 w-4" />
                          </Button>
                        </span>
                      )}
                    </div>
                  ))}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Alerts</CardTitle>
                  <CardDescription>Inactivity alerts are low priority: a pause can be legitimate. They are never a judgement of the operator.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-2">
                  {summary.alerts.length === 0 && <p className="text-sm text-muted-foreground">No alerts.</p>}
                  {summary.alerts.map((a) => (
                    <div key={a.id} className="space-y-1 rounded-md border border-border p-2 text-sm">
                      <div className="flex items-center justify-between">
                        <strong>{a.alert_type}</strong>
                        <span className="text-xs">{a.severity} · {a.status}</span>
                      </div>
                      <p>{a.message}</p>
                      <p className="font-mono text-xs text-muted-foreground">
                        inactive since {formatClock(a.inactivity_start_ts)} · detected {formatClock(a.detected_at ?? a.created_at)}
                        {a.duration_s != null && ` · ${formatDuration(a.duration_s)}`}
                        {a.last_action && ` · last: ${a.last_action} at ${formatClock(a.last_action_ts)}`}
                        {a.resolved_at && ` · resolved ${formatClock(a.resolved_at)}`}
                      </p>
                      {handlesAlerts && a.status !== "Resolved" && (
                        <div className="flex gap-2">
                          {a.status === "Open" && (
                            <Button size="sm" variant="outline" onClick={() => run("Alert acknowledged", () => updateAlertStatus(a.id, "Acknowledged"))}>
                              Acknowledge
                            </Button>
                          )}
                          <Button size="sm" variant="outline" onClick={() => run("Alert resolved", () => updateAlertStatus(a.id, "Resolved"))}>
                            Resolve
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}
                </CardContent>
              </Card>
            </div>

            <div className="grid gap-6 lg:grid-cols-2">
              <Card>
                <CardHeader>
                  <CardTitle>Recognised actions</CardTitle>
                  <CardDescription>Action segments from the AI, with confidence where available</CardDescription>
                </CardHeader>
                <CardContent className="max-h-80 space-y-1 overflow-y-auto text-sm">
                  {(actions ?? []).length === 0 && <p className="text-muted-foreground">No recognised actions in this period.</p>}
                  {(actions ?? []).map((a) => (
                    <div key={a.id} className="flex justify-between font-mono">
                      <span>{a.action}</span>
                      <span>
                        {formatClock(a.start_ts)}–{formatClock(a.end_ts)}
                      </span>
                    </div>
                  ))}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Status changes</CardTitle>
                  <CardDescription>Audit trail: who or what changed the status, and why</CardDescription>
                </CardHeader>
                <CardContent className="max-h-80 space-y-1 overflow-y-auto text-sm">
                  {(transitions ?? []).length === 0 && <p className="text-muted-foreground">No status changes in this period.</p>}
                  {(transitions ?? []).slice().reverse().map((tr) => (
                    <div key={tr.id} className="flex justify-between gap-2">
                      <span className="font-mono">{formatClock(tr.ts)}</span>
                      <span className="flex-1">
                        {tr.prev_status ? `${STATUS_LABEL[tr.prev_status] ?? tr.prev_status} → ` : ""}
                        {STATUS_LABEL[tr.new_status] ?? tr.new_status}
                        {tr.reason && <span className="text-muted-foreground"> · {tr.reason}</span>}
                      </span>
                      <span className="text-xs text-muted-foreground">{tr.source}</span>
                    </div>
                  ))}
                </CardContent>
              </Card>
            </div>

            {editable && (
              <Card>
                <CardHeader>
                  <CardTitle>Correct a period</CardTitle>
                  <CardDescription>
                    Replaces the status for a time range. The original records are kept and the correction is logged with your account.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <form onSubmit={submitCorrection} className="grid gap-3 md:grid-cols-5 md:items-end">
                    <div className="space-y-1">
                      <Label htmlFor="corr-start">From</Label>
                      <Input id="corr-start" type="datetime-local" step="1" required value={corr.start} onChange={(e) => setCorr({ ...corr, start: e.target.value })} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="corr-end">To</Label>
                      <Input id="corr-end" type="datetime-local" step="1" required value={corr.end} onChange={(e) => setCorr({ ...corr, end: e.target.value })} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="corr-status">Status</Label>
                      <select
                        id="corr-status"
                        className="h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm"
                        value={corr.status}
                        onChange={(e) => setCorr({ ...corr, status: e.target.value as OperatorStatus })}
                      >
                        {CORRECTABLE.map((s) => (
                          <option key={s} value={s}>
                            {STATUS_LABEL[s]}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="corr-reason">Reason</Label>
                      <Input id="corr-reason" required minLength={3} value={corr.reason} onChange={(e) => setCorr({ ...corr, reason: e.target.value })} />
                    </div>
                    <Button type="submit">Save correction</Button>
                  </form>
                </CardContent>
              </Card>
            )}
          </>
        )}
      </div>
    </div>
  )
}
