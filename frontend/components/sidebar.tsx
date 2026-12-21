"use client"

import { cn } from "@/lib/utils"
import { useTheme } from "@/components/theme-provider"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { Wordmark } from "@/components/brand"
import { Activity, History, LayoutDashboard, Factory, Calendar, Bell, Video, Moon, Sun, RotateCw, Menu, X, UserRound, Users, LogOut, UserCheck, SlidersHorizontal } from "lucide-react"
import { useAuth } from "@/components/auth-provider"
import { ROLE_LABEL, canSeeCameras } from "@/lib/auth-client"
import { Button } from "@/components/ui/button"
import { useEffect, useState } from "react"

const navItems = [
  // grouped visually below: monitor / configure / review
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { href: "/operators", label: "Operators", icon: UserCheck },
  { href: "/live", label: "Live Operators", icon: Activity },
  { href: "/alerts", label: "Alerts", icon: Bell },
  { href: "/stations", label: "Stations", icon: Factory },
  { href: "/cameras", label: "AI Cameras", icon: Video },
  { href: "/planning", label: "Planning", icon: Calendar },
  { href: "/cycles", label: "Cycle Templates", icon: RotateCw },
  { href: "/settings/monitoring", label: "Monitoring", icon: SlidersHorizontal },
  { href: "/history", label: "History & Summary", icon: History },
]

const accountItems = [
  { href: "/account", label: "Account", icon: UserRound, adminOnly: false },
  { href: "/users", label: "Members", icon: Users, adminOnly: true },
]

export function Sidebar() {
  const pathname = usePathname()
  const { theme, setTheme } = useTheme()
  const [mounted, setMounted] = useState(false)
  const [isOpen, setIsOpen] = useState(false)
  const { user, signOut } = useAuth()

  useEffect(() => {
    setMounted(true)
  }, [])

  // Close sidebar when route changes on mobile
  useEffect(() => {
    setIsOpen(false)
  }, [pathname])

  return (
    <>
      {/* Mobile Header */}
      <header className="fixed top-0 left-0 right-0 z-50 flex h-14 items-center justify-between border-b border-border bg-sidebar/95 px-4 backdrop-blur lg:hidden">
        <Link href="/dashboard" aria-label="BrotherEye dashboard">
          <Wordmark />
        </Link>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setIsOpen(!isOpen)}
          className="h-9 w-9 p-0"
        >
          {isOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
        </Button>
      </header>

      {/* Mobile Overlay */}
      {isOpen && (
        <div 
          className="fixed inset-0 z-40 bg-black/60 lg:hidden"
          onClick={() => setIsOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside className={cn(
        "fixed left-0 top-0 z-50 h-screen w-64 border-r border-border bg-sidebar transition-transform duration-300",
        "lg:translate-x-0",
        isOpen ? "translate-x-0" : "-translate-x-full"
      )}>
        <div className="flex h-full flex-col">
          <div className="flex h-16 items-center border-b border-border px-5">
            <Link href="/dashboard" aria-label="BrotherEye dashboard">
              <Wordmark sub="Line monitor" />
            </Link>
          </div>
          <nav className="flex-1 overflow-y-auto px-3 py-4" aria-label="Main">
            <p className="label-mono px-3 pb-2">Monitor</p>
            {navItems.slice(0, 4).map((item) => (
              <NavLink key={item.href} {...item} pathname={pathname} />
            ))}
            <p className="label-mono px-3 pb-2 pt-5">Configure</p>
            {navItems.slice(4, 9).filter((item) => item.href !== "/cameras" || canSeeCameras(user)).map((item) => (
              <NavLink key={item.href} {...item} pathname={pathname} />
            ))}
            <p className="label-mono px-3 pb-2 pt-5">Review</p>
            {navItems.slice(9).map((item) => (
              <NavLink key={item.href} {...item} pathname={pathname} />
            ))}
            <p className="label-mono px-3 pb-2 pt-5">You</p>
            {accountItems
              .filter((item) => !item.adminOnly || user?.role === "admin")
              .map((item) => (
                <NavLink key={item.href} {...item} pathname={pathname} />
              ))}
          </nav>
          <div className="space-y-3 border-t border-border p-4">
            <div className="flex items-center justify-between">
              <span className="label-mono">Theme</span>
              {mounted && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                  className="h-8 w-8 p-0 bg-transparent"
                >
                  {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                  <span className="sr-only">Switch to {theme === 'dark' ? 'light' : 'dark'} theme</span>
                </Button>
              )}
            </div>
            {user && (
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground" title={user.email}>
                    {user.email}
                  </p>
                  <p className="truncate text-xs text-muted-foreground" title={user.organization.name}>
                    {user.organization.name}
                  </p>
                  <p className="label-mono mt-0.5 !text-[0.625rem]">{ROLE_LABEL[user.role]}</p>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => signOut()}
                  className="h-8 w-8 shrink-0 p-0"
                  title="Sign out"
                  aria-label="Sign out"
                >
                  <LogOut className="h-4 w-4" />
                </Button>
              </div>
            )}
          </div>
        </div>
      </aside>
    </>
  )
}

function NavLink({
  href,
  label,
  icon: Icon,
  pathname,
}: {
  href: string
  label: string
  icon: typeof LayoutDashboard
  pathname: string
}) {
  const isActive = pathname === href || pathname.startsWith(`${href}/`)
  return (
    <Link
      href={href}
      aria-current={isActive ? "page" : undefined}
      className={cn(
        "relative flex items-center gap-3 rounded-md px-3 py-2 text-[13px] font-medium transition-colors",
        isActive
          ? "bg-accent text-foreground before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[2px] before:bg-primary"
          : "text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      <Icon className={cn("h-4 w-4 shrink-0", isActive && "text-primary")} />
      <span className="truncate">{label}</span>
    </Link>
  )
}
