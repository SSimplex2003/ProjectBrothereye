// Scheduled break windows as typed on Settings -> Monitoring.
export type ScheduledBreak = { start: string; minutes: number; name?: string }

/** "12:00 30 Lunch; 15:00 15" <-> [{start, minutes, name}] */
export function formatBreaks(v: unknown): string {
  if (!Array.isArray(v)) return String(v ?? "")
  return (v as ScheduledBreak[]).map((b) => [b.start, b.minutes, b.name].filter((x) => x !== undefined && x !== "").join(" ")).join("; ")
}
export function parseBreaks(v: unknown): ScheduledBreak[] {
  if (Array.isArray(v)) return v as ScheduledBreak[]
  return String(v ?? "")
    .split(";")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const [start, minutes, ...name] = x.split(/\s+/)
      return { start, minutes: Number(minutes), ...(name.length ? { name: name.join(" ") } : {}) }
    })
}
