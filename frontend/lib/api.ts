import { API_BASE, apiFetch } from "@/lib/auth-client"

// =====================
// EXISTING TYPES
// =====================

export interface WorkerCurrentState {
  worker_name: string
  current_activity: string
  session_start_time: string
  last_event_time: string
}

export interface ActivityLog {
  id: number
  worker_name: string
  activity_type: string
  start_time: string
  end_time: string | null
  duration_seconds: number
  duration_minutes: number
}

export interface ActivitySummary {
  worker_name: string
  activity_type: string
  total_seconds: number
  total_minutes: number
}

// =====================
// NEW TYPES
// =====================

export interface Camera {
  id: number
  name: string
  location: string | null
  stream_url: string
  mode: "mjpeg" | "hls" | "webrtc" | "rtsp"
  notes: string | null
  created_at: string
}

export interface Station {
  id: number
  name: string
  station_type: string
  has_robot: boolean
  is_active: boolean
  notes: string | null
  cycle_template_id: number | null
  template_name?: string
  tolerance_percent?: number
  expected_cycle_seconds?: number
  camera_id: number | null
  camera_mode: "mjpeg" | "hls" | "webrtc" | "rtsp"
  camera_stream_url: string | null
  expected_operator_name: string | null
  camera_name?: string
  camera_stream_url_effective?: string
  camera_stream_url_default?: string
  show_stream: boolean
}

export interface Shift {
  id: number
  shift_name: string
  start_time: string
  end_time: string
}

export interface StationPlan {
  id: number
  plan_date: string
  shift_id: number
  station_id: number
  worker_name: string | null
  station_name?: string
  station_type?: string
  shift_name?: string
  shift_start?: string
  shift_end?: string
}

export interface PlanningImportRow {
  date: string
  operator_name: string | null
  station_name: string
  shift_number: number
}

export interface CycleTemplate {
  id: number
  station_type: string
  template_name: string
  tolerance_percent: number
  total_expected_seconds?: number
}

export interface CycleStep {
  id: number
  template_id: number
  step_name: string
  expected_seconds: number
  step_order: number
}

export interface Alert {
  id: number
  plan_date: string
  station_id: number
  shift_id: number
  worker_name: string | null
  alert_type: string
  severity: string
  message: string
  status: "Open" | "Acknowledged" | "Resolved"
  created_at: string
  updated_at: string
  station_name?: string
  shift_name?: string
  /** "operator" (inactivity) or "technical" (camera / AI) for monitoring alerts; null for legacy ones */
  category?: string | null
}

export interface StationMetric {
  station_id: number
  station_name: string
  station_type: string
  shift_id: number | null
  shift_name: string | null
  worker_name: string | null
  expected_cycle_seconds: number
  tolerance_percent: number
  work_minutes: number
  break_minutes: number
  estimated_cycles: number
  avg_cycle_seconds: number
  open_alerts_count: number
}

// =====================
// EXISTING FETCHERS
// =====================

export async function fetchWorkers(): Promise<string[]> {
  const res = await apiFetch(`${API_BASE}/api/workers`)
  if (!res.ok) throw new Error("Failed to fetch workers")
  return res.json()
}

export async function fetchCurrentWorkers(): Promise<WorkerCurrentState[]> {
  const res = await apiFetch(`${API_BASE}/api/workers/current`)
  if (!res.ok) throw new Error("Failed to fetch current workers")
  return res.json()
}

export async function fetchActivity(
  workerName: string, 
  startDate: string, 
  endDate?: string
): Promise<ActivityLog[]> {
  const params = new URLSearchParams({ worker_name: workerName })
  if (endDate && endDate !== startDate) {
    params.append("start_date", startDate)
    params.append("end_date", endDate)
  } else {
    params.append("date", startDate)
  }
  const res = await apiFetch(`${API_BASE}/api/activity?${params.toString()}`)
  if (!res.ok) throw new Error("Failed to fetch activity")
  return res.json()
}

export async function fetchSummary(startDate: string, endDate?: string): Promise<ActivitySummary[]> {
  const params = new URLSearchParams()
  if (endDate && endDate !== startDate) {
    params.append("start_date", startDate)
    params.append("end_date", endDate)
  } else {
    params.append("date", startDate)
  }
  const res = await apiFetch(`${API_BASE}/api/summary?${params.toString()}`)
  if (!res.ok) throw new Error("Failed to fetch summary")
  return res.json()
}

// =====================
// CAMERAS FETCHERS
// =====================

export async function fetchCameras(): Promise<Camera[]> {
  const res = await apiFetch(`${API_BASE}/api/cameras`)
  if (!res.ok) throw new Error("Failed to fetch cameras")
  return res.json()
}

export async function fetchCamera(id: number): Promise<Camera> {
  const res = await apiFetch(`${API_BASE}/api/cameras/${id}`)
  if (!res.ok) throw new Error("Failed to fetch camera")
  return res.json()
}

export async function createCamera(camera: Omit<Camera, "id" | "created_at">): Promise<Camera> {
  const res = await apiFetch(`${API_BASE}/api/cameras`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(camera),
  })
  if (!res.ok) {
    const error = await res.json()
    throw new Error(error.error || "Failed to create camera")
  }
  return res.json()
}

export async function updateCamera(id: number, camera: Partial<Omit<Camera, "id" | "created_at">>): Promise<Camera> {
  const res = await apiFetch(`${API_BASE}/api/cameras/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(camera),
  })
  if (!res.ok) {
    const error = await res.json()
    throw new Error(error.error || "Failed to update camera")
  }
  return res.json()
}

export async function deleteCamera(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/cameras/${id}`, { method: "DELETE" })
  if (!res.ok) throw new Error("Failed to delete camera")
}

// =====================
// STATIONS FETCHERS
// =====================

export async function fetchStations(): Promise<Station[]> {
  const res = await apiFetch(`${API_BASE}/api/stations`)
  if (!res.ok) throw new Error("Failed to fetch stations")
  return res.json()
}

export async function fetchStation(id: number): Promise<Station> {
  const res = await apiFetch(`${API_BASE}/api/stations/${id}`)
  if (!res.ok) throw new Error("Failed to fetch station")
  return res.json()
}

export async function createStation(station: Omit<Station, "id">): Promise<Station> {
  const res = await apiFetch(`${API_BASE}/api/stations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(station),
  })
  if (!res.ok) {
    const error = await res.json()
    throw new Error(error.error || "Failed to create station")
  }
  return res.json()
}

export async function updateStation(id: number, station: Partial<Station>): Promise<Station> {
  const res = await apiFetch(`${API_BASE}/api/stations/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(station),
  })
  if (!res.ok) {
    const error = await res.json()
    throw new Error(error.error || "Failed to update station")
  }
  return res.json()
}

export async function deleteStation(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/stations/${id}`, { method: "DELETE" })
  if (!res.ok) throw new Error("Failed to delete station")
}

// =====================
// SHIFTS FETCHERS
// =====================

export async function fetchShifts(): Promise<Shift[]> {
  const res = await apiFetch(`${API_BASE}/api/shifts`)
  if (!res.ok) throw new Error("Failed to fetch shifts")
  return res.json()
}

export async function createShift(shift: Omit<Shift, "id">): Promise<Shift> {
  const res = await apiFetch(`${API_BASE}/api/shifts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(shift),
  })
  if (!res.ok) throw new Error("Failed to create shift")
  return res.json()
}

export async function updateShift(id: number, shift: Partial<Shift>): Promise<Shift> {
  const res = await apiFetch(`${API_BASE}/api/shifts/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(shift),
  })
  if (!res.ok) throw new Error("Failed to update shift")
  return res.json()
}

export async function deleteShift(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/shifts/${id}`, { method: "DELETE" })
  if (!res.ok) throw new Error("Failed to delete shift")
}

// =====================
// PLANNING FETCHERS
// =====================

export async function fetchPlanning(date: string): Promise<StationPlan[]> {
  const res = await apiFetch(`${API_BASE}/api/planning?date=${date}`)
  if (!res.ok) throw new Error("Failed to fetch planning")
  return res.json()
}

export async function createOrUpdatePlanning(plan: Omit<StationPlan, "id">): Promise<StationPlan> {
  const res = await apiFetch(`${API_BASE}/api/planning`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(plan),
  })
  if (!res.ok) {
    const error = await res.json()
    throw new Error(error.error || "Failed to save planning")
  }
  return res.json()
}

export async function deletePlanning(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/planning/${id}`, { method: "DELETE" })
  if (!res.ok) throw new Error("Failed to delete planning")
}

export interface BulkImportResult {
  success: boolean
  imported: number
  stations_created: number
  errors?: string[]
}

// Planning CSV upload. The server (backend/csv-import.js) is the authority and
// re-checks everything; these client checks only give a faster, friendlier error.
export const CSV_MAX_BYTES = 1024 * 1024
const CSV_BROWSER_TYPES = new Set(["text/csv", "application/vnd.ms-excel", ""]) // Windows/Excel report .csv as vnd.ms-excel

export function checkCsvFile(file: File): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9 _()-]{0,120}\.csv$/i.test(file.name)) {
    return "Only .csv files with a plain name (letters, digits, space, _ - ( )) can be imported."
  }
  if (!CSV_BROWSER_TYPES.has(file.type)) return `"${file.type}" is not a CSV file.`
  if (file.size === 0) return "The file is empty."
  if (file.size > CSV_MAX_BYTES) return "The file is larger than 1 MB."
  return null
}

export interface CsvPreview {
  file: string
  rows: PlanningImportRow[]
  errors: string[]
}

async function postPlanningCsv(file: File, dryRun: boolean) {
  const problem = checkCsvFile(file)
  if (problem) throw new Error(problem)
  const res = await apiFetch(`${API_BASE}/api/planning/import-csv${dryRun ? "?dry_run=1" : ""}`, {
    method: "POST",
    headers: { "Content-Type": "text/csv", "X-File-Name": encodeURIComponent(file.name) },
    body: file,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const details = Array.isArray(data.errors) && data.errors.length ? ` (${data.errors.slice(0, 3).join("; ")})` : ""
    throw new Error((data.error || "The file was refused") + details)
  }
  return data
}

/** Validates the CSV on the server and returns the rows it would import. Writes nothing. */
export async function previewPlanningCsv(file: File): Promise<CsvPreview> {
  return postPlanningCsv(file, true)
}

export async function importPlanningCsv(file: File): Promise<BulkImportResult> {
  return postPlanningCsv(file, false)
}

// =====================
// CYCLE TEMPLATES FETCHERS
// =====================

export async function fetchCycleTemplates(stationType?: string): Promise<CycleTemplate[]> {
  const url = stationType 
    ? `${API_BASE}/api/cycle-templates?station_type=${encodeURIComponent(stationType)}`
    : `${API_BASE}/api/cycle-templates`
  const res = await apiFetch(url)
  if (!res.ok) throw new Error("Failed to fetch cycle templates")
  return res.json()
}

export async function createCycleTemplate(template: Omit<CycleTemplate, "id">): Promise<CycleTemplate> {
  const res = await apiFetch(`${API_BASE}/api/cycle-templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(template),
  })
  if (!res.ok) throw new Error("Failed to create cycle template")
  return res.json()
}

export async function updateCycleTemplate(id: number, template: Partial<CycleTemplate>): Promise<CycleTemplate> {
  const res = await apiFetch(`${API_BASE}/api/cycle-templates/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(template),
  })
  if (!res.ok) throw new Error("Failed to update cycle template")
  return res.json()
}

export async function deleteCycleTemplate(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/cycle-templates/${id}`, { method: "DELETE" })
  if (!res.ok) throw new Error("Failed to delete cycle template")
}

export async function fetchCycleSteps(templateId: number): Promise<CycleStep[]> {
  const res = await apiFetch(`${API_BASE}/api/cycle-templates/${templateId}/steps`)
  if (!res.ok) throw new Error("Failed to fetch cycle steps")
  return res.json()
}

export async function createCycleStep(templateId: number, step: Omit<CycleStep, "id" | "template_id">): Promise<CycleStep> {
  const res = await apiFetch(`${API_BASE}/api/cycle-templates/${templateId}/steps`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(step),
  })
  if (!res.ok) throw new Error("Failed to create cycle step")
  return res.json()
}

export async function updateCycleStep(id: number, step: Partial<CycleStep>): Promise<CycleStep> {
  const res = await apiFetch(`${API_BASE}/api/cycle-steps/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(step),
  })
  if (!res.ok) throw new Error("Failed to update cycle step")
  return res.json()
}

export async function deleteCycleStep(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/cycle-steps/${id}`, { method: "DELETE" })
  if (!res.ok) throw new Error("Failed to delete cycle step")
}

// =====================
// ALERTS FETCHERS
// =====================

export async function fetchAlerts(date?: string, status?: string): Promise<Alert[]> {
  const params = new URLSearchParams()
  if (date) params.append("date", date)
  if (status) params.append("status", status)
  const url = `${API_BASE}/api/alerts${params.toString() ? `?${params.toString()}` : ""}`
  const res = await apiFetch(url)
  if (!res.ok) throw new Error("Failed to fetch alerts")
  return res.json()
}

export async function updateAlertStatus(id: number, status: "Open" | "Acknowledged" | "Resolved"): Promise<Alert> {
  const res = await apiFetch(`${API_BASE}/api/alerts/${id}/status`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  })
  if (!res.ok) throw new Error("Failed to update alert status")
  return res.json()
}

export async function recomputeAlerts(date: string): Promise<{ success: boolean; alerts_created: number }> {
  const res = await apiFetch(`${API_BASE}/api/alerts/recompute?date=${date}`, {
    method: "POST",
  })
  if (!res.ok) throw new Error("Failed to recompute alerts")
  return res.json()
}

// =====================
// METRICS FETCHERS
// =====================

export async function fetchStationMetrics(date: string, shiftId?: number): Promise<StationMetric[]> {
  const params = new URLSearchParams({ date })
  if (shiftId) params.append("shift_id", shiftId.toString())
  const res = await apiFetch(`${API_BASE}/api/stations/metrics?${params.toString()}`)
  if (!res.ok) throw new Error("Failed to fetch station metrics")
  return res.json()
}

// =====================
// DASHBOARD WIDGETS
// =====================

export type WidgetType = "stats" | "quick_links" | "camera_grid" | "operator_pie" | "alerts_list" | "live_operators"

export interface DashboardWidget {
  id: number
  user_id: string
  page_index: number
  position: number
  widget_type: WidgetType
  config: Record<string, unknown>
  created_at: string
  updated_at: string
}

export async function fetchDashboardWidgets(userId = "default"): Promise<DashboardWidget[]> {
  const res = await apiFetch(`${API_BASE}/api/dashboard/widgets?user_id=${encodeURIComponent(userId)}`)
  if (!res.ok) throw new Error("Failed to fetch dashboard widgets")
  return res.json()
}

export async function createDashboardWidget(widget: {
  user_id?: string
  page_index?: number
  position?: number
  widget_type: WidgetType
  config?: Record<string, unknown>
}): Promise<DashboardWidget> {
  const res = await apiFetch(`${API_BASE}/api/dashboard/widgets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(widget),
  })
  if (!res.ok) {
    const error = await res.json()
    throw new Error(error.error || "Failed to create widget")
  }
  return res.json()
}

export async function updateDashboardWidget(
  id: number,
  updates: Partial<Pick<DashboardWidget, "page_index" | "position" | "widget_type" | "config">>
): Promise<DashboardWidget> {
  const res = await apiFetch(`${API_BASE}/api/dashboard/widgets/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  })
  if (!res.ok) {
    const error = await res.json()
    throw new Error(error.error || "Failed to update widget")
  }
  return res.json()
}

export async function deleteDashboardWidget(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/dashboard/widgets/${id}`, { method: "DELETE" })
  if (!res.ok) throw new Error("Failed to delete widget")
}

export async function bulkReorderWidgets(
  widgets: Array<{ id: number; page_index: number; position: number }>
): Promise<{ success: boolean; updated: number }> {
  const res = await apiFetch(`${API_BASE}/api/dashboard/widgets/bulk-reorder`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ widgets }),
  })
  if (!res.ok) throw new Error("Failed to reorder widgets")
  return res.json()
}

// =====================
// CREATE MANUAL ALERT
// =====================

export async function createAlert(alert: {
  plan_date: string
  station_id?: number
  shift_id?: number
  worker_name?: string
  alert_type: string
  severity: "Info" | "Warning" | "Error"
  message: string
}): Promise<Alert> {
  const res = await apiFetch(`${API_BASE}/api/alerts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(alert),
  })
  if (!res.ok) {
    const error = await res.json()
    throw new Error(error.error || "Failed to create alert")
  }
  return res.json()
}

// =====================
// OPERATOR SCHEDULE
// =====================

export interface OperatorSchedule {
  worker_name: string
  date: string
  assignments: Array<{
    station_id: number
    station_name: string
    shift_id: number
    shift_name: string
    shift_start: string
    shift_end: string
  }>
}

export async function fetchOperatorSchedule(workerName: string, date: string): Promise<OperatorSchedule> {
  const res = await apiFetch(`${API_BASE}/api/workers/${encodeURIComponent(workerName)}/schedule?date=${date}`)
  if (!res.ok) throw new Error("Failed to fetch operator schedule")
  return res.json()
}

// =====================
// OPERATOR PERFORMANCE / CYCLE RECORDS
// =====================

export interface OperatorCycleRecord {
  worker_name: string
  station_id: number
  station_name: string
  best_cycle_seconds: number
  avg_cycle_seconds: number
  total_cycles: number
  last_cycle_date: string
}

export async function fetchOperatorCycleRecords(workerName: string): Promise<OperatorCycleRecord[]> {
  const res = await apiFetch(`${API_BASE}/api/workers/${encodeURIComponent(workerName)}/cycle-records`)
  if (!res.ok) throw new Error("Failed to fetch operator cycle records")
  return res.json()
}

// =====================
// COMPLIANCE CHECK - Get all station assignments and presence status
// =====================

export interface ComplianceStatus {
  station_id: number
  station_name: string
  shift_id: number
  shift_name: string
  assigned_worker: string | null
  detected_worker: string | null
  status: "compliant" | "missing" | "wrong_operator" | "unassigned" | "not_active"
  last_detection_time: string | null
}

export async function fetchComplianceStatus(date: string, shiftId?: number): Promise<ComplianceStatus[]> {
  const params = new URLSearchParams({ date })
  if (shiftId) params.append("shift_id", shiftId.toString())
  const res = await apiFetch(`${API_BASE}/api/planning/compliance?${params.toString()}`)
  if (!res.ok) throw new Error("Failed to fetch compliance status")
  return res.json()
}

// =====================
// OVERTIME TRACKING
// =====================

export interface OvertimeRecord {
  worker_name: string
  date: string
  shift_name: string
  shift_end: string
  last_activity_time: string
  overtime_minutes: number
}

export async function fetchOvertimeRecords(date: string): Promise<OvertimeRecord[]> {
  const res = await apiFetch(`${API_BASE}/api/workers/overtime?date=${date}`)
  if (!res.ok) throw new Error("Failed to fetch overtime records")
  return res.json()
}

// =====================
// OPERATOR MONITORING (backend/operators.js)
// Every duration below is computed by the API from validated status intervals.
// =====================

export type OperatorStatus =
  | "WORKING" | "IDLE" | "ON_BREAK" | "AWAY" | "SHIFT_ENDED" | "UNKNOWN" | "TRACKING_LOST" | "CAMERA_OFFLINE"

export interface Operator {
  id: number
  display_name: string
  employee_code: string | null
  active: boolean
  biometric_consent: boolean
  created_at: string
  status: OperatorStatus
  reported_status: OperatorStatus | null
  stale: boolean
  status_since: string | null
  last_evidence_ts: string | null
  source: string | null
  action: string | null
  confidence: number | null
  camera_ai_id: string | null
  camera_name: string | null
  station_id: number | null
  station_name: string | null
  last_work_ts: string | null
  open_alerts: number
  /** Sign-in account linked for self-service breaks */
  user_id?: number | null
}

export interface MyOperator {
  operator: { id: number; display_name: string } | null
  status?: OperatorStatus
  since?: string | null
  break?: BreakSession | null
}

export interface TimeTotals {
  active: number
  idle: number
  break: number
  away: number
  unknown: number
}

export interface TimelineSegment {
  status: OperatorStatus | "UNOBSERVED"
  category: keyof TimeTotals
  start: string
  end: string
  seconds: number
  source: string | null
  action: string | null
  confidence: number | null
  reason: string | null
  open: boolean
}

export interface BreakSession {
  id: number
  operator_id: number
  shift_id: number | null
  break_type: "scheduled" | "unscheduled"
  origin: "manual" | "scheduled" | "ai_suggested"
  confirmation_status: "confirmed" | "suggested" | "rejected"
  start_ts: string
  end_ts: string | null
  notes: string | null
}

export interface OperatorAlert extends Alert {
  category?: string | null
  operator_id?: number | null
  camera_ai_id?: string | null
  operator_status?: string | null
  last_action?: string | null
  last_action_ts?: string | null
  inactivity_start_ts?: string | null
  detected_at?: string | null
  ai_confidence?: number | null
  duration_s?: number | null
  acknowledged_at?: string | null
  acknowledged_by?: string | null
  resolved_at?: string | null
  resolved_by?: string | null
}

export interface OperatorSummary {
  operator: { id: number; display_name: string; employee_code: string | null; active: boolean }
  date: string
  timezone: string
  window: { start: string; end: string; kind: "shift" | "day" }
  shifts: { shift_id: number; shift_name: string; station_id: number | null; station_name: string | null; start_ts: string; end_ts: string }[]
  totals: TimeTotals
  elapsed_s: number
  scheduled_s: number
  shift_ended_s: number
  breaks_count: number
  breaks: BreakSession[]
  current: {
    status: OperatorStatus
    reported_status?: OperatorStatus
    stale: boolean
    since: string | null
    action: string | null
    confidence: number | null
    camera_ai_id: string | null
    station_id: number | null
    last_evidence_ts: string | null
    duration_s: number | null
  }
  last_work: { action: string | null; confidence: number | null; ts: string } | null
  alerts: OperatorAlert[]
  open_alerts: number
}

export interface StateTransition {
  id: number
  prev_status: string | null
  new_status: string
  ts: string
  reason: string | null
  confidence: number | null
  action: string | null
  camera_ai_id: string | null
  source: string
  actor: string | null
}

export interface RecognizedAction {
  id: number
  action: string
  start_ts: string
  end_ts: string
  mean_confidence: number | null
  camera_ai_id: string
}

export type MonitoringSettings = Record<string, number | string | boolean | string[] | { start: string; minutes: number; name?: string }[]>

async function jsonOrThrow<T>(res: Response, fallback: string): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.error || fallback)
  }
  return res.json()
}

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body ?? {}),
})

export async function fetchOperators(includeArchived = false): Promise<Operator[]> {
  const res = await apiFetch(`${API_BASE}/api/operators${includeArchived ? "?include_archived=1" : ""}`)
  return jsonOrThrow(res, "Failed to fetch operators")
}

export async function registerOperator(data: { display_name: string; employee_code?: string; biometric_consent?: boolean }): Promise<Operator> {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/operators`, send("POST", data)), "Failed to register operator")
}

export async function archiveOperator(id: number): Promise<{ ok: boolean }> {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/operators/${id}`, { method: "DELETE" }), "Failed to archive operator")
}

export async function fetchOperatorSummary(id: number, date?: string): Promise<OperatorSummary> {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/operators/${id}/summary${date ? `?date=${date}` : ""}`), "Failed to fetch summary")
}

export async function fetchOperatorTimeline(id: number, date?: string): Promise<{ segments: TimelineSegment[]; window: { start: string; end: string } }> {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/operators/${id}/timeline${date ? `?date=${date}` : ""}`), "Failed to fetch timeline")
}

export async function fetchOperatorTransitions(id: number, date?: string): Promise<StateTransition[]> {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/operators/${id}/transitions${date ? `?date=${date}` : ""}`), "Failed to fetch transitions")
}

export async function fetchOperatorActions(id: number, date?: string): Promise<RecognizedAction[]> {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/operators/${id}/actions${date ? `?date=${date}` : ""}`), "Failed to fetch actions")
}

export async function operatorCommand(id: number, command: "breaks/start" | "breaks/end" | "check-out" | "check-in", body?: unknown) {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/operators/${id}/${command}`, send("POST", body)), "Action failed")
}

export async function fetchMyOperator(): Promise<MyOperator> {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/me/operator`), "Failed to fetch your operator record")
}

export async function myBreak(command: "start" | "end", body?: unknown) {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/me/breaks/${command}`, send("POST", body ?? {})), "Action failed")
}

export async function linkOperatorAccount(id: number, user_id: number | null): Promise<Operator> {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/operators/${id}`, send("PATCH", { user_id })), "Failed to link account")
}

export async function reviewBreak(id: number, action: "confirm" | "reject"): Promise<BreakSession> {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/breaks/${id}`, send("PUT", { action })), "Failed to update break")
}

export async function correctOperatorPeriod(id: number, data: { start_ts: string; end_ts: string; status: OperatorStatus; reason: string }) {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/operators/${id}/corrections`, send("POST", data)), "Failed to save correction")
}

export async function fetchMonitoringSettings(): Promise<{ settings: MonitoringSettings; defaults: MonitoringSettings }> {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/monitoring-settings`), "Failed to fetch settings")
}

export async function saveMonitoringSettings(patch: MonitoringSettings): Promise<{ settings: MonitoringSettings }> {
  return jsonOrThrow(await apiFetch(`${API_BASE}/api/monitoring-settings`, send("PUT", patch)), "Failed to save settings")
}
