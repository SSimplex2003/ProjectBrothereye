"use client"

import { usePathname } from "next/navigation"
import { Sidebar } from "@/components/sidebar"
import { AlertNotificationProvider } from "@/components/alert-notification-provider"
import { isPublicPath } from "@/lib/auth-client"

/** Signed-in pages get the sidebar and alert polling; the landing, sign-in and cookie pages stand alone. */
export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const isPublic = isPublicPath(pathname)

  if (isPublic) return <>{children}</>

  return (
    <AlertNotificationProvider>
      <Sidebar />
      <main className="lg:ml-64 pt-14 lg:pt-0">{children}</main>
    </AlertNotificationProvider>
  )
}
