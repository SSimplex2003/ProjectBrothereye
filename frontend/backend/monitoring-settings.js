// backend/monitoring-settings.js - per-organization monitoring thresholds.
// Defaults live in config/monitoring-defaults.json, shared with the AI server.
// What each setting does is documented in docs/ai/monitoring-settings.md.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"

const here = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULTS = Object.freeze(
  JSON.parse(fs.readFileSync(path.resolve(here, "..", "..", "config", "monitoring-defaults.json"), "utf8")),
)

const secs = (min, max) => z.number().finite().min(min).max(max)
const label = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/)
const severity = z.enum(["Low", "Medium", "High"])

export const SettingsPatch = z
  .object({
    idle_after_s: secs(2, 600),
    work_confirm_n: z.number().int().min(1).max(30),
    work_confirm_window_s: secs(0.2, 10),
    tracking_lost_after_s: secs(1, 120),
    away_after_s: secs(5, 3600),
    max_prediction_age_s: secs(1, 120),
    camera_timeout_s: secs(1, 300),
    camera_frozen_s: secs(2, 600),
    min_action_confidence: z.number().min(0).max(1),
    min_identity_confidence: z.number().min(0.5).max(1),
    assignment_identity_confidence: z.number().min(0).max(1),
    work_actions: z.array(label).min(1).max(50),
    nonwork_actions: z.array(label).max(50),
    inactivity_alert_after_s: secs(30, 86400),
    inactivity_alert_severity: severity,
    technical_alert_severity: severity,
    suppress_alerts_on_break: z.boolean(),
    suppress_alerts_outside_shift: z.boolean(),
    break_suggest_after_s: secs(30, 86400),
    shift_grace_s: secs(0, 14400),
    timezone: z.string().refine((tz) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: tz })
        return true
      } catch {
        return false
      }
    }, "unknown time zone"),
    expected_break_minutes: z.number().int().min(1).max(480),
    scheduled_breaks: z
      .array(
        z
          .object({
            start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM"),
            minutes: z.number().int().min(1).max(480),
            name: z.string().trim().max(40).optional(),
          })
          .strict(),
      )
      .max(12),
    notify_inactivity: z.boolean(),
    notify_technical: z.boolean(),
    data_retention_days: z.number().int().min(7).max(3650),
    action_infer_every: z.number().int().min(1).max(60),
    tool_infer_every: z.number().int().min(1).max(60),
  })
  .partial()
  .strict()

/** Stored overrides merged over the defaults. */
export async function loadSettings(pool, org) {
  const r = await pool.query("SELECT settings FROM monitoring_settings WHERE organization_id = $1", [org])
  return { ...DEFAULTS, ...(r.rows[0]?.settings ?? {}) }
}

/** Validates a patch; returns { ok, settings | error }. */
export function validatePatch(body) {
  const parsed = SettingsPatch.safeParse(body ?? {})
  if (!parsed.success) {
    const i = parsed.error.issues[0]
    return { ok: false, error: `${i.path.join(".") || "settings"}: ${i.message}` }
  }
  return { ok: true, settings: parsed.data }
}
