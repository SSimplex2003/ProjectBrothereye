// lib/stream-server.ts - camera video and AI events, as seen from the browser.
//
// The browser never contacts the AI server or a camera. Every URL here is a
// same-origin /api/stream/* path; the API checks that the signed-in user owns
// the camera before relaying anything (another user's camera answers 404).

import { apiFetch } from "@/lib/auth-client"

// =====================
// TYPES
// =====================

export interface StreamCamera {
  id: string
  label: string
  /** The camera's source URL (may carry credentials). Only the organization's administrator receives it. */
  source?: string | number
  location?: string | null
  connected: boolean
  fps: number
  error: string | null
  started_at: string | null
  zone?: [number, number, number, number] // [x, y, width, height]
  db_id?: number
}

export interface StreamCameraCreate {
  id: string
  source: string | number
  label?: string
  zone?: [number, number, number, number]
}

export interface CameraEvent {
  camera_id: string
  worker_name: string | null
  activity_type: string
  confidence: number
  event_time: string
  start_time?: string
  end_time?: string
  duration_minutes?: number
  is_log?: boolean
}

// =====================
// URL HELPERS
// =====================

const enc = encodeURIComponent

/** AI-annotated MJPEG stream of one of your cameras. */
export function getStreamUrl(cameraId: string): string {
  return `/api/stream/video/${enc(cameraId)}`
}

export function getSnapshotUrl(cameraId: string): string {
  return `/api/stream/snapshot/${enc(cameraId)}`
}

const RELAY = /^\/api\/stream\/(video|rtsp|snapshot)\/([^/?#]+)$/
const LEGACY_AI_URL = /^https?:\/\/[^/]+\/stream\/([^/?#]+)$/

/**
 * Turns whatever a station or camera record holds into a URL the browser may
 * load: always a same-origin relay path, never a raw camera or AI-server address
 * (those can carry credentials and are not reachable anyway). null = nothing to show.
 */
export function viewerUrl(streamUrl: string | null | undefined, mode?: string): string | null {
  if (!streamUrl) return null
  let name: string | null = null
  const relay = RELAY.exec(streamUrl)
  if (relay) name = decodeURIComponent(relay[2])
  const legacy = !relay && LEGACY_AI_URL.exec(streamUrl)
  if (legacy) name = decodeURIComponent(legacy[1])
  if (!name) return null
  return mode === "rtsp" ? `/api/stream/rtsp/${enc(name)}` : getStreamUrl(name)
}

// =====================
// API HELPERS
// =====================

export async function fetchStreamCameras(): Promise<StreamCamera[]> {
  const res = await apiFetch("/api/stream/cameras")
  if (!res.ok) throw new Error("Failed to fetch cameras")
  const data = await res.json()
  return data.cameras || []
}

export async function fetchStreamEvents(cameraId?: string): Promise<CameraEvent[]> {
  const url = cameraId ? `/api/stream/events/${enc(cameraId)}` : "/api/stream/events"
  const res = await apiFetch(url)
  if (!res.ok) throw new Error("Failed to fetch events")
  const data = await res.json()
  return data.events || []
}
