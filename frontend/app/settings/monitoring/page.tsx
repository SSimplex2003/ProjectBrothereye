"use client"

import { useEffect, useState } from "react"
import useSWR from "swr"
import { PageHeader } from "@/components/page-header"
import { useAuth } from "@/components/auth-provider"
import { canEdit } from "@/lib/auth-client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { useToast } from "@/hooks/use-toast"
import { fetchMonitoringSettings, saveMonitoringSettings, type MonitoringSettings } from "@/lib/api"
import { formatBreaks, parseBreaks } from "@/lib/scheduled-breaks"

type Kind = "number" | "boolean" | "list" | "text" | "severity" | "breaks"
// What each setting does; also documented in docs/ai/monitoring-settings.md.
const FIELDS: { key: string; label: string; kind: Kind; help: string; group: string }[] = [
  { group: "Activity", key: "idle_after_s", label: "Idle after (s)", kind: "number", help: "No confident work evidence for this long while present: WORKING ends (back-dated to the last work evidence). Short pauses below it stay WORKING." },
  { group: "Activity", key: "work_confirm_n", label: "Work confirmations", kind: "number", help: "Confident work detections needed within the confirmation window before WORKING starts. Higher = fewer false starts, slower reaction." },
  { group: "Activity", key: "work_confirm_window_s", label: "Confirmation window (s)", kind: "number", help: "Window for the confirmations above; keeps start latency at or below this value." },
  { group: "Activity", key: "tracking_lost_after_s", label: "Tracking lost after (s)", kind: "number", help: "Operator not detected for this long: TRACKING_LOST (counted as unknown, not as work)." },
  { group: "Activity", key: "away_after_s", label: "Away after (s)", kind: "number", help: "Not detected for this long: AWAY." },
  { group: "Activity", key: "max_prediction_age_s", label: "Max prediction age (s)", kind: "number", help: "An open status counts only this long past its last AI evidence. Protects against stale predictions adding working time." },
  { group: "Activity", key: "min_action_confidence", label: "Min action confidence", kind: "number", help: "Predictions below this are uncertain: the operator becomes UNKNOWN instead of WORKING or IDLE." },
  { group: "Activity", key: "work_actions", label: "Work actions", kind: "list", help: "Recognised actions that count as work (comma separated)." },
  { group: "Activity", key: "nonwork_actions", label: "Non-work actions", kind: "list", help: "Confident actions that mean present but not working (IDLE)." },
  { group: "Identity", key: "min_identity_confidence", label: "Min identity confidence", kind: "number", help: "A person is attributed to an operator only at or above this confidence; otherwise they stay an unidentified track." },
  { group: "Identity", key: "assignment_identity_confidence", label: "Assignment confidence", kind: "number", help: "Confidence given to attribution by shift planning (exactly one person and one planned operator at the workstation)." },
  { group: "Cameras", key: "camera_timeout_s", label: "Camera timeout (s)", kind: "number", help: "No frames for this long: camera offline, technical alert, operator time becomes unobservable." },
  { group: "Cameras", key: "camera_frozen_s", label: "Frozen picture after (s)", kind: "number", help: "Identical picture for this long: camera frozen." },
  { group: "Alerts", key: "inactivity_alert_after_s", label: "Inactivity alert after (s)", kind: "number", help: "Present but idle for this long during a shift: one low-priority alert, updated and auto-resolved." },
  { group: "Alerts", key: "inactivity_alert_severity", label: "Inactivity severity", kind: "severity", help: "Low by default: inactivity may be a legitimate pause." },
  { group: "Alerts", key: "technical_alert_severity", label: "Technical severity", kind: "severity", help: "Camera offline / frozen / AI stale." },
  { group: "Alerts", key: "suppress_alerts_on_break", label: "No inactivity alerts during breaks", kind: "boolean", help: "" },
  { group: "Alerts", key: "suppress_alerts_outside_shift", label: "No inactivity alerts outside shifts", kind: "boolean", help: "" },
  { group: "Breaks & shifts", key: "scheduled_breaks", label: "Scheduled breaks", kind: "breaks", help: "Start (HH:MM), minutes and optional name, separated by ';', e.g. 12:00 30 Lunch; 15:00 15. No inactivity alerts during these windows; AI-suggested breaks in them are marked scheduled." },
  { group: "Breaks & shifts", key: "expected_break_minutes", label: "Expected break length (min)", kind: "number", help: "Breaks longer than this are flagged on the operator page for review (never as misconduct)." },
  { group: "Breaks & shifts", key: "break_suggest_after_s", label: "Suggest a break after (s)", kind: "number", help: "Away this long during a shift: a break is suggested for review. It never counts as a break until confirmed." },
  { group: "Breaks & shifts", key: "shift_grace_s", label: "Shift grace (s)", kind: "number", help: "After the planned shift end plus this grace, an absent operator is SHIFT_ENDED." },
  { group: "Breaks & shifts", key: "timezone", label: "Time zone", kind: "text", help: "IANA name, e.g. Europe/Bucharest. Used for shift times and day boundaries." },
  { group: "Alerts", key: "notify_inactivity", label: "Pop-up for inactivity alerts", kind: "boolean", help: "Show a dashboard notification when an inactivity alert opens. Off by default: inactivity may be a legitimate pause." },
  { group: "Alerts", key: "notify_technical", label: "Pop-up for technical alerts", kind: "boolean", help: "Show a dashboard notification when a camera goes offline or freezes, or the AI stops updating." },
  { group: "AI & data", key: "action_infer_every", label: "Action model every N frames", kind: "number", help: "Lower = faster reaction to action changes, more GPU load. Status timing does not depend on it." },
  { group: "AI & data", key: "tool_infer_every", label: "Tool model every N frames", kind: "number", help: "Lower = more tool detections, more GPU load." },
  { group: "AI & data", key: "data_retention_days", label: "Data retention (days)", kind: "number", help: "Status history, tracks and recognised actions older than this are deleted." },
]

export default function MonitoringSettingsPage() {
  const { user } = useAuth()
  const editable = canEdit(user)
  const { toast } = useToast()
  const { data, mutate, error } = useSWR("monitoring-settings", fetchMonitoringSettings)
  const [form, setForm] = useState<MonitoringSettings>({})
  useEffect(() => {
    if (data) setForm(data.settings)
  }, [data])

  async function save(e: React.FormEvent) {
    e.preventDefault()
    const patch: MonitoringSettings = {}
    for (const f of FIELDS) {
      const v = form[f.key]
      if (v === undefined) continue
      patch[f.key] =
        f.kind === "number"
          ? Number(v)
          : f.kind === "list"
            ? String(Array.isArray(v) ? v.join(",") : v).split(",").map((x) => x.trim()).filter(Boolean)
            : f.kind === "breaks"
              ? parseBreaks(v)
              : v
    }
    try {
      await saveMonitoringSettings(patch)
      toast({ title: "Settings saved", description: "The AI server applies them within 30 seconds." })
      mutate()
    } catch (err) {
      toast({ title: "Not saved", description: (err as Error).message, variant: "destructive" })
    }
  }

  const groups = [...new Set(FIELDS.map((f) => f.group))]
  return (
    <div className="min-h-screen bg-background">
      <PageHeader title="Monitoring settings" description="Thresholds for activity, identity, alerts and breaks" />
      <div className="p-8">
        {error && <p className="text-destructive">Failed to load settings.</p>}
        {data && (
          <form onSubmit={save} className="space-y-6">
            {groups.map((g) => (
              <Card key={g}>
                <CardHeader>
                  <CardTitle>{g}</CardTitle>
                  {!editable && <CardDescription>Only the administrator can change these.</CardDescription>}
                </CardHeader>
                <CardContent className="grid gap-4 md:grid-cols-2">
                  {FIELDS.filter((f) => f.group === g).map((f) => {
                    const v = form[f.key]
                    const id = `set-${f.key}`
                    return (
                      <div key={f.key} className="space-y-1">
                        <Label htmlFor={id}>{f.label}</Label>
                        {f.kind === "boolean" ? (
                          <input id={id} type="checkbox" className="ml-2" disabled={!editable} checked={v === true} onChange={(e) => setForm({ ...form, [f.key]: e.target.checked })} />
                        ) : f.kind === "severity" ? (
                          <select id={id} disabled={!editable} className="h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm" value={String(v ?? "Low")} onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}>
                            {["Low", "Medium", "High"].map((s) => (
                              <option key={s}>{s}</option>
                            ))}
                          </select>
                        ) : (
                          <Input
                            id={id}
                            disabled={!editable}
                            type={f.kind === "number" ? "number" : "text"}
                            step="any"
                            value={f.kind === "breaks" ? formatBreaks(v) : Array.isArray(v) ? v.join(", ") : String(v ?? "")}
                            onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                          />
                        )}
                        {f.help && <p className="text-xs text-muted-foreground">{f.help}</p>}
                      </div>
                    )
                  })}
                </CardContent>
              </Card>
            ))}
            {editable && <Button type="submit">Save settings</Button>}
          </form>
        )}
      </div>
    </div>
  )
}
