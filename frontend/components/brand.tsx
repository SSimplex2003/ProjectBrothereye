import { cn } from "@/lib/utils"

/**
 * BrotherEye mark: a camera reticle - focus brackets around a pupil - drawn
 * with strokes only, so it stays crisp at 16 px and takes the text colour.
 */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" fill="none" aria-hidden="true" className={cn("h-6 w-6", className)}>
      <path d="M3 10V3h7M22 3h7v7M29 22v7h-7M10 29H3v-7" stroke="currentColor" strokeWidth="2.4" strokeLinecap="square" />
      <path d="M6.5 16c2.6-4.4 5.8-6.5 9.5-6.5s6.9 2.1 9.5 6.5c-2.6 4.4-5.8 6.5-9.5 6.5S9.1 20.4 6.5 16Z" stroke="currentColor" strokeWidth="2" />
      <circle cx="16" cy="16" r="3" fill="var(--primary)" />
    </svg>
  )
}

export function Wordmark({ className, sub }: { className?: string; sub?: string }) {
  return (
    <span className={cn("flex items-center gap-2.5", className)}>
      <BrandMark className="h-7 w-7 text-foreground" />
      <span className="flex flex-col leading-none">
        <span className="text-[15px] font-semibold tracking-tight text-foreground">
          Brother<span className="text-primary">Eye</span>
        </span>
        {sub && <span className="label-mono mt-1 !text-[0.625rem]">{sub}</span>}
      </span>
    </span>
  )
}
