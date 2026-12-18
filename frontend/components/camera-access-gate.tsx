"use client"

// Shown instead of camera pages to a viewer the administrator has not given
// camera access. The server refuses those requests anyway (403); this explains
// why and lets the viewer ask for access.

import { useState } from "react"
import { VideoOff } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useAuth } from "@/components/auth-provider"
import { canSeeCameras, requestCameraAccess } from "@/lib/auth-client"

export function CameraAccessGate({ children }: { children: React.ReactNode }) {
  const { user, refresh } = useAuth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!user) return null
  if (canSeeCameras(user)) return <>{children}</>

  async function ask() {
    setBusy(true)
    setError(null)
    try {
      await requestCameraAccess()
      await refresh()
    } catch {
      setError("The request could not be sent. Try again in a moment.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-[60vh] items-center justify-center p-6">
      <div className="max-w-md rounded-lg border border-border bg-card p-8 text-center">
        <VideoOff className="mx-auto h-10 w-10 text-muted-foreground" />
        <h1 className="mt-4 text-xl font-semibold">No camera access</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          As a viewer you see your organization&apos;s stations, planning, alerts and history. Cameras and their video are
          shown only if your administrator allows it.
        </p>
        {user.camera_access_requested ? (
          <p className="mt-6 text-sm font-medium">Request sent. Your administrator will see it on the Members page.</p>
        ) : (
          <Button className="mt-6" onClick={ask} disabled={busy}>
            {busy ? "Sending..." : "Ask for camera access"}
          </Button>
        )}
        {error && <p className="mt-3 text-sm text-destructive">{error}</p>}
      </div>
    </div>
  )
}
