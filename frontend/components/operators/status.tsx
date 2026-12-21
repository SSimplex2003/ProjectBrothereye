import { cn } from "@/lib/utils"
import type { OperatorStatus, TimelineSegment, TimeTotals } from "@/lib/api"

export const STATUS_LABEL: Record<string, string> = {
  WORKING: "Working",
  IDLE: "Idle",
  ON_BREAK: "On break",
  AWAY: "Away",
  SHIFT_ENDED: "Shift ended",
  UNKNOWN: "Unknown",
  TRACKING_LOST: "Tracking lost",
  CAMERA_OFFLINE: "Camera offline",
  UNOBSERVED: "Not observed",
}

// Colours come from the theme's status tokens (globals.css).
const STATUS_CLASS: Record<string, string> = {
  WORKING: "bg-status-working/20 text-status-working border-status-working/30",
  IDLE: "bg-status-idle/20 text-status-idle border-status-idle/30",
  ON_BREAK: "bg-status-break/20 text-status-break border-status-break/30",
  AWAY: "bg-muted text-foreground border-border",
  SHIFT_ENDED: "bg-muted text-muted-foreground border-border",
  CAMERA_OFFLINE: "bg-status-offline/20 text-status-offline border-status-offline/30",
}

const BAR_CLASS: Record<string, string> = {
  WORKING: "bg-status-working",
  IDLE: "bg-status-idle",
  ON_BREAK: "bg-status-break",
  AWAY: "bg-foreground/40",
  SHIFT_ENDED: "bg-foreground/20",
  CAMERA_OFFLINE: "bg-status-offline",
  TRACKING_LOST: "bg-muted-foreground/40",
  UNKNOWN: "bg-muted-foreground/30",
  UNOBSERVED: "bg-muted",
}

export const CATEGORY_LABEL: Record<keyof TimeTotals, string> = {
  active: "Active work",
  idle: "Idle",
  break: "Confirmed breaks",
  away: "Away",
  unknown: "Unknown / unobservable",
}

export function OperatorStatusBadge({ status, stale, className }: { status: OperatorStatus | string; stale?: boolean; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        STATUS_CLASS[status] ?? "bg-muted text-muted-foreground border-border",
        className,
      )}
      title={stale ? "No fresh AI evidence: the last reported status is not trusted" : undefined}
    >
      {STATUS_LABEL[status] ?? status}
      {stale && <span className="opacity-80">(no fresh data)</span>}
    </span>
  )
}

/** 3725 -> "1h 2m 5s"; second-level precision. */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "–"
  const s = Math.round(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  if (h > 0) return `${h}h ${m}m ${r}s`
  if (m > 0) return `${m}m ${r}s`
  return `${r}s`
}

export function formatClock(iso: string | null | undefined): string {
  if (!iso) return "–"
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
}

/** Horizontal bar of the day's status periods, proportional to time. */
export function StatusTimeline({ segments }: { segments: TimelineSegment[] }) {
  const total = segments.reduce((a, s) => a + s.seconds, 0)
  if (!total) return <p className="text-sm text-muted-foreground">No status recorded yet.</p>
  return (
    <div className="flex h-6 w-full overflow-hidden rounded-md border border-border" role="img" aria-label="Status timeline">
      {segments.map((s, i) => (
        <div
          key={`${s.start}-${i}`}
          className={cn("h-full", BAR_CLASS[s.status] ?? "bg-muted")}
          style={{ width: `${(s.seconds / total) * 100}%` }}
          title={`${STATUS_LABEL[s.status] ?? s.status}: ${formatClock(s.start)} – ${formatClock(s.end)} (${formatDuration(s.seconds)})`}
        />
      ))}
    </div>
  )
}
