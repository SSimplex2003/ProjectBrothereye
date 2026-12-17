"use client"

// Landing page: the only page a visitor sees without signing in (besides
// /login and /cookies). Static content only - it loads no data from the API
// beyond "am I signed in?" to choose between "Sign in" and "Open dashboard".

import Link from "next/link"
import { useEffect, useState } from "react"
import { ArrowRight, Cctv, Cpu, FileSpreadsheet, Fingerprint, KeyRound, Lock, Network, ShieldCheck, Timer } from "lucide-react"
import { useAuth } from "@/components/auth-provider"
import { BrandMark, Wordmark } from "@/components/brand"
import { Button } from "@/components/ui/button"

const ACTIONS = ["SCREWING", "PLACE_PART", "MEASURE", "CUTTING", "MILLING"]

function useClock() {
  const [now, setNow] = useState<Date | null>(null)
  useEffect(() => {
    setNow(new Date())
    const t = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(t)
  }, [])
  return now
}

/** A stylised camera tile: what an operator station looks like to BrotherEye. */
function FeedMock() {
  const now = useClock()
  const [i, setI] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setI((n) => (n + 1) % ACTIONS.length), 2600)
    return () => clearInterval(t)
  }, [])
  const stamp = now ? now.toISOString().replace("T", " ").slice(0, 19) : "---- -- -- --:--:--"

  return (
    <div className="frame-corners relative aspect-[4/3] w-full overflow-hidden rounded-md border border-border bg-[#08090b]">
      <div className="bg-grid absolute inset-0 opacity-60" />
      {/* scan line */}
      <div className="animate-scan pointer-events-none absolute inset-x-0 top-0 h-1/4 bg-gradient-to-b from-transparent via-primary/[0.07] to-transparent" />

      {/* workbench + operator, drawn as a pose skeleton */}
      <svg viewBox="0 0 400 300" className="absolute inset-0 h-full w-full" aria-hidden="true">
        <rect x="40" y="214" width="320" height="10" fill="#1d2026" />
        <rect x="60" y="224" width="8" height="60" fill="#16181c" />
        <rect x="332" y="224" width="8" height="60" fill="#16181c" />
        <rect x="236" y="196" width="46" height="18" fill="#22262d" />
        <g stroke="#e8e6e1" strokeWidth="2.2" strokeLinecap="round" opacity="0.9">
          <line x1="190" y1="92" x2="190" y2="150" />
          <line x1="190" y1="104" x2="226" y2="132" />
          <line x1="226" y1="132" x2="252" y2="190" />
          <line x1="190" y1="104" x2="158" y2="138" />
          <line x1="158" y1="138" x2="176" y2="184" />
          <line x1="190" y1="150" x2="176" y2="212" />
          <line x1="190" y1="150" x2="206" y2="212" />
        </g>
        <g fill="var(--primary)">
          {[
            [190, 76], [190, 104], [226, 132], [252, 190], [158, 138], [176, 184], [190, 150], [176, 212], [206, 212],
          ].map(([x, y]) => (
            <circle key={`${x}-${y}`} cx={x} cy={y} r="3.2" />
          ))}
        </g>
        <circle cx="190" cy="76" r="13" fill="none" stroke="#e8e6e1" strokeWidth="2.2" opacity="0.9" />
        {/* detection box */}
        <rect x="140" y="56" width="132" height="164" fill="none" stroke="var(--status-working)" strokeWidth="1.5" strokeDasharray="5 4" />
        {/* hands zone */}
        <rect x="226" y="172" width="64" height="40" fill="var(--primary)" fillOpacity="0.08" stroke="var(--primary)" strokeWidth="1.2" />
      </svg>

      {/* overlays */}
      <div className="absolute left-3 top-3 flex items-center gap-2 font-mono text-[10px] tracking-wider text-[#e8e6e1]">
        <span className="animate-rec inline-block h-2 w-2 rounded-full bg-[#ff5c4d]" />
        CAM-02 · STATION 4
      </div>
      <div className="absolute right-3 top-3 font-mono text-[10px] tabular-nums tracking-wider text-[#8b9099]">{stamp}</div>
      <div
        className="absolute font-mono text-[10px] tracking-wider"
        style={{ left: "35%", top: "13%", transform: "translateY(-120%)" }}
      >
        <span className="bg-[var(--status-working)] px-1.5 py-0.5 text-[#06140d]">OP-03 · 0.94</span>
      </div>
      <div className="absolute inset-x-0 bottom-0 flex items-center justify-between border-t border-white/10 bg-black/60 px-3 py-2 font-mono text-[10px] tracking-wider backdrop-blur-sm">
        <span className="text-[#8b9099]">
          ACTION <span className="ml-1 text-primary">{ACTIONS[i]}</span>
        </span>
        <span className="text-[#8b9099]">
          CYCLE <span className="ml-1 tabular-nums text-[#e8e6e1]">00:41</span> / 00:45
        </span>
        <span className="hidden text-[#3ddc97] sm:inline">● WORKING</span>
      </div>
    </div>
  )
}

const STEPS = [
  {
    n: "01",
    icon: Cctv,
    title: "Connect the cameras you have",
    body: "RTSP, HTTP or USB. Streams are pulled on your own network and never leave it - there is no cloud service to sign up for.",
  },
  {
    n: "02",
    icon: Cpu,
    title: "The model watches the work",
    body: "Pose estimation finds each operator; an action classifier trained on your own footage recognises screwing, placing parts, measuring, cutting and milling.",
  },
  {
    n: "03",
    icon: Timer,
    title: "The line reports itself",
    body: "Live operator status, cycle times against your templates, alerts for overruns and idle stations, shift planning and history you can export.",
  },
]

const SECURITY = [
  { icon: Network, title: "One door, TLS 1.3", body: "A single HTTPS port. The database, API and AI server listen on loopback only." },
  { icon: Lock, title: "Cameras stay private", body: "A camera, its stream and its events are visible only to the account that added it." },
  { icon: KeyRound, title: "Accounts done properly", body: "Argon2id passwords, server-side sessions, CSRF tokens, rate-limited sign-in." },
  { icon: Fingerprint, title: "Two-factor sign-in", body: "Optional TOTP codes from any authenticator app, with replay protection." },
  { icon: FileSpreadsheet, title: "CSV in, nothing else", body: "One upload, CSV only - type, name and content are checked before parsing." },
  { icon: ShieldCheck, title: "Nothing phones home", body: "No analytics, no CDN, no external fonts. The page may only talk to itself." },
]

export default function LandingPage() {
  const { user } = useAuth()

  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* nav */}
      <header className="sticky top-0 z-40 border-b border-border bg-background/85 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-5">
          <Link href="/" aria-label="BrotherEye home">
            <Wordmark />
          </Link>
          <nav className="flex items-center gap-1 sm:gap-2" aria-label="Landing">
            <a href="#how" className="hidden rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground sm:block">
              How it works
            </a>
            <a href="#security" className="hidden rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground sm:block">
              Security
            </a>
            <Button asChild size="sm" className="ml-2 font-semibold">
              <Link href={user ? "/dashboard" : "/login"}>
                {user ? "Open dashboard" : "Sign in"}
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </Button>
          </nav>
        </div>
      </header>

      {/* hero */}
      <section className="relative overflow-hidden border-b border-border">
        <div className="bg-grid absolute inset-0 [mask-image:radial-gradient(ellipse_at_30%_40%,black,transparent_75%)]" />
        <div className="relative mx-auto grid max-w-6xl items-center gap-12 px-5 py-16 sm:py-24 lg:grid-cols-[1.05fr_1fr]">
          <div>
            <p className="label-mono flex items-center gap-2">
              <span className="inline-block h-1.5 w-1.5 bg-primary" />
              On-premise computer vision for assembly lines
            </p>
            <h1 className="mt-5 text-[40px] font-semibold leading-[1.04] tracking-[-0.035em] sm:text-[56px]">
              Every station.
              <br />
              Every cycle.
              <br />
              <span className="text-primary">Seen.</span>
            </h1>
            <p className="mt-6 max-w-xl text-[15px] leading-relaxed text-muted-foreground sm:text-base">
              BrotherEye watches the line through your existing cameras, recognises what each operator is doing and turns
              it into live status, cycle times and alerts - without a single frame leaving your network.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Button asChild size="lg" className="h-11 px-5 font-semibold">
                <Link href={user ? "/dashboard" : "/login"}>
                  {user ? "Open the dashboard" : "Sign in to BrotherEye"}
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </Button>
              <a href="#how" className="text-sm font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
                See how it works
              </a>
            </div>
            <dl className="mt-12 grid max-w-lg grid-cols-3 border-t border-border pt-5">
              {[
                ["Pose", "17-point skeleton"],
                ["Actions", "5 trained classes"],
                ["Network", "LAN only"],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt className="label-mono">{k}</dt>
                  <dd className="mt-1 text-sm font-medium">{v}</dd>
                </div>
              ))}
            </dl>
          </div>
          <FeedMock />
        </div>
      </section>

      {/* how it works */}
      <section id="how" className="border-b border-border">
        <div className="mx-auto max-w-6xl px-5 py-20">
          <p className="label-mono">How it works</p>
          <h2 className="mt-3 max-w-2xl text-3xl font-semibold tracking-tight">From camera to cycle time, on one machine.</h2>
          <ol className="mt-12 grid gap-px overflow-hidden rounded-lg border border-border bg-border md:grid-cols-3">
            {STEPS.map(({ n, icon: Icon, title, body }) => (
              <li key={n} className="bg-card p-6 sm:p-8">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-sm text-primary">{n}</span>
                  <Icon className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                </div>
                <h3 className="mt-8 text-lg font-semibold">{title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{body}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* security */}
      <section id="security" className="border-b border-border bg-card/40">
        <div className="mx-auto grid max-w-6xl gap-12 px-5 py-20 lg:grid-cols-[1fr_2fr]">
          <div>
            <p className="label-mono">Security</p>
            <h2 className="mt-3 text-3xl font-semibold tracking-tight">Built to stay inside the building.</h2>
            <p className="mt-4 text-sm leading-relaxed text-muted-foreground">
              Video of people at work is sensitive. BrotherEye is designed so that the network sees one encrypted port, and
              every person sees only what they are allowed to.
            </p>
          </div>
          <ul className="grid gap-x-8 gap-y-8 sm:grid-cols-2">
            {SECURITY.map(({ icon: Icon, title, body }) => (
              <li key={title} className="flex gap-4">
                <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border bg-background">
                  <Icon className="h-4 w-4 text-primary" aria-hidden="true" />
                </span>
                <div>
                  <h3 className="text-sm font-semibold">{title}</h3>
                  <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{body}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* closing */}
      <section>
        <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-6 px-5 py-16 sm:flex-row sm:items-center">
          <div className="flex items-center gap-4">
            <BrandMark className="h-10 w-10 text-foreground" />
            <p className="text-xl font-semibold tracking-tight">Ready when the shift starts.</p>
          </div>
          <Button asChild size="lg" className="h-11 px-5 font-semibold">
            <Link href={user ? "/dashboard" : "/login"}>
              {user ? "Open the dashboard" : "Sign in"}
              <ArrowRight className="h-4 w-4" />
            </Link>
          </Button>
        </div>
      </section>

      <footer className="border-t border-border">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-5 py-6">
          <span className="label-mono">BrotherEye · operator monitoring</span>
          <Link href="/cookies" className="text-xs text-muted-foreground hover:text-foreground">
            Cookie policy
          </Link>
        </div>
      </footer>
    </div>
  )
}
