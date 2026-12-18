"use client"

import { useState } from "react"
import { Maximize2, Minimize2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"

import { viewerUrl } from "@/lib/stream-server"

interface LiveStreamViewerProps {
  cameraName: string
  streamUrl: string | null
  mode: "mjpeg" | "hls" | "webrtc" | "rtsp"
  isFullscreen?: boolean
  onFullscreenChange?: (isFullscreen: boolean) => void
  cameraId?: number
}

export function LiveStreamViewer({
  cameraName,
  streamUrl,
  mode,
  isFullscreen = false,
  onFullscreenChange,
  cameraId,
}: LiveStreamViewerProps) {
  const [imageError, setImageError] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  void cameraId

  // Only same-origin, owner-checked relay URLs are ever loaded (see viewerUrl).
  const effectiveUrl = viewerUrl(streamUrl, mode)

  if (!effectiveUrl) {
    return (
      <div className="flex items-center justify-center bg-muted rounded-lg py-24">
        <div className="text-center">
          <p className="text-muted-foreground mb-2">No camera configured</p>
          <p className="text-sm text-muted-foreground/70">Pick one of your cameras for this view</p>
        </div>
      </div>
    )
  }

  const getModeLabel = (streamMode: string) => {
    if (streamMode === "mjpeg") return "MJPEG"
    if (streamMode === "hls") return "HLS"
    if (streamMode === "rtsp") return "RTSP"
    return "WebRTC"
  }

  const content = (
    <div className="relative w-full h-full bg-black rounded-lg overflow-hidden flex items-center justify-center">
      {(

        <>
          {isLoading && (
            <div className="absolute inset-0 flex items-center justify-center bg-muted z-10">
              <div className="text-center">
                <div className="animate-spin rounded-full h-8 w-8 border border-primary/50 border-t-primary mx-auto mb-2" />
                <p className="text-sm text-muted-foreground">Loading stream...</p>
              </div>
            </div>
          )}
          <img
            src={effectiveUrl}
            alt={`Live feed: ${cameraName}`}
            onLoad={() => setIsLoading(false)}
            onError={() => {
              setImageError(true)
              setIsLoading(false)
            }}
            className="w-full h-full object-contain"
          />
          {imageError && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/80 z-20">
              <div className="text-center px-4">
                <p className="text-red-400 mb-2">Failed to load stream</p>
                <p className="text-xs text-red-300">The camera or the AI server is offline.</p>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )

  if (isFullscreen) {
    return (
      <div className="fixed inset-0 z-50 flex flex-col bg-background">
        <div className="flex items-center justify-between p-4 border-b border-border">
          <div>
            <h2 className="text-lg font-semibold text-foreground">{cameraName}</h2>
            <p className="text-xs text-muted-foreground">{getModeLabel(mode)} Stream</p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => onFullscreenChange?.(false)}
          >
            <Minimize2 className="h-4 w-4" />
          </Button>
        </div>
        <div className="flex-1 overflow-hidden p-4">
          {content}
        </div>
      </div>
    )
  }

  return (
    <div className="w-full space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="font-semibold text-foreground">{cameraName}</h3>
          <p className="text-xs text-muted-foreground">{getModeLabel(mode)} Stream</p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="secondary" className="bg-status-working/20 text-status-working">
            Live
          </Badge>
          {onFullscreenChange && (
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              onClick={() => onFullscreenChange(true)}
            >
              <Maximize2 className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>
      <div className="aspect-video w-full">
        {content}
      </div>
    </div>
  )
}
