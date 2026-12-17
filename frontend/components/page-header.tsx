import type React from "react"
interface PageHeaderProps {
  title: string
  description?: string
  children?: React.ReactNode
}

export function PageHeader({ title, description, children }: PageHeaderProps) {
  return (
    <div className="flex flex-col justify-between gap-3 border-b border-border px-4 py-5 sm:flex-row sm:items-end sm:px-6 sm:py-6 lg:px-8">
      <div className="min-w-0">
        <h1 className="truncate text-xl font-semibold tracking-tight text-foreground sm:text-[26px]">{title}</h1>
        {description && <p className="mt-1 line-clamp-1 text-xs text-muted-foreground sm:text-sm">{description}</p>}
      </div>
      {children && <div className="flex shrink-0 flex-wrap items-center gap-2 sm:gap-3">{children}</div>}
    </div>
  )
}
