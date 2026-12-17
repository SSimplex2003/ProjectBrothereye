import type { Metadata } from "next"
import Link from "next/link"
import { ArrowLeft } from "lucide-react"
import { Wordmark } from "@/components/brand"

export const metadata: Metadata = { title: "Cookie policy" }

const LAST_UPDATED = "17 December 2026"

const cookies = [
  {
    name: "be_sid",
    httpsName: "__Host-be_sid",
    purpose: "Keeps you signed in. Holds a random session identifier; your account details stay on the server.",
    setBy: "BrotherEye API, when you sign in",
    lifetime:
      "Until you close the browser. The server also ends the session after 15 minutes without activity, 12 hours after sign-in, or when you sign out.",
  },
  {
    name: "be_csrf",
    httpsName: "__Host-be_csrf",
    purpose:
      "Protects the sign-in and account-creation forms against cross-site request forgery. Holds a random token.",
    setBy: "BrotherEye API, when the sign-in page loads",
    lifetime: "Until you close the browser.",
  },
]

const storage = [
  { key: "theme", purpose: "Remembers whether you chose the light or dark theme.", lifetime: "Until you clear site data." },
  {
    key: "brothereye.cookie-notice",
    purpose: "Remembers that you dismissed the cookie notice, so it is not shown on every page.",
    lifetime: "Until you clear site data.",
  },
]

export default function CookiePolicyPage() {
  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between px-4">
          <Link href="/" aria-label="BrotherEye home">
            <Wordmark />
          </Link>
          <Link href="/" className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-3xl space-y-8 px-4 py-10 text-sm leading-relaxed text-foreground">
        <div>
          <h1 className="text-2xl font-semibold">Cookie Policy</h1>
          <p className="mt-1 text-muted-foreground">Last updated: {LAST_UPDATED}</p>
        </div>

        <section className="space-y-2">
          <h2 className="text-lg font-semibold">Summary</h2>
          <p>
            BrotherEye uses <strong>only strictly necessary cookies</strong>: one to keep you signed in and one to
            protect the sign-in form. There are no analytics, advertising, social-media or other third-party cookies,
            and nothing is used to track you across websites. Because these cookies are essential for the service you
            asked for, they do not require consent; the notice at the bottom of the screen is there to inform you.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Cookies we set</h2>
          <p className="text-muted-foreground">
            BrotherEye is always served over HTTPS, so the cookie names carry the <code>__Host-</code> prefix, which
            the browser only accepts for secure, host-only cookies (<code>be_sid</code> / <code>be_csrf</code> without
            the prefix only appear when a developer runs the API on its own for tests).
          </p>
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-left">
              <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">Name</th>
                  <th className="px-3 py-2">Purpose</th>
                  <th className="px-3 py-2">Set by</th>
                  <th className="px-3 py-2">Lifetime</th>
                </tr>
              </thead>
              <tbody>
                {cookies.map((c) => (
                  <tr key={c.name} className="border-t border-border align-top">
                    <td className="px-3 py-2 font-mono text-xs">
                      {c.name}
                      <br />
                      <span className="text-muted-foreground">{c.httpsName}</span>
                    </td>
                    <td className="px-3 py-2">{c.purpose}</td>
                    <td className="px-3 py-2">{c.setBy}</td>
                    <td className="px-3 py-2">{c.lifetime}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="space-y-2">
          <h2 className="text-lg font-semibold">How the cookies are protected</h2>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              <strong>HttpOnly</strong>: scripts on the page cannot read them, so an injected script cannot steal your
              session.
            </li>
            <li>
              <strong>SameSite=Strict</strong>: the browser never sends them with requests started by another website.
            </li>
            <li>
              <strong>Secure</strong> (over HTTPS): they are only ever sent over an encrypted connection.
            </li>
            <li>
              <strong>No stored secrets</strong>: the cookies hold random values only. The server keeps a hash of the
              session identifier, never the identifier itself.
            </li>
          </ul>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Other storage in your browser</h2>
          <p>
            Two preferences are kept in your browser&apos;s local storage. They are never sent to the server and are not
            cookies.
          </p>
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-left">
              <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">Key</th>
                  <th className="px-3 py-2">Purpose</th>
                  <th className="px-3 py-2">Lifetime</th>
                </tr>
              </thead>
              <tbody>
                {storage.map((s) => (
                  <tr key={s.key} className="border-t border-border align-top">
                    <td className="px-3 py-2 font-mono text-xs">{s.key}</td>
                    <td className="px-3 py-2">{s.purpose}</td>
                    <td className="px-3 py-2">{s.lifetime}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="space-y-2">
          <h2 className="text-lg font-semibold">Managing cookies</h2>
          <p>
            You can delete or block cookies in your browser settings. If you block the cookies above you will not be
            able to sign in, because BrotherEye cannot work without them. Signing out deletes the session cookie and ends
            the session on the server immediately.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-lg font-semibold">Camera data</h2>
          <p>
            This policy covers cookies and browser storage only. How camera footage and worker activity data are
            collected and retained is a matter for your organisation&apos;s own privacy notice.
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-lg font-semibold">Changes</h2>
          <p>
            If the cookies we use change, this page and its date are updated and the cookie notice is shown again.
          </p>
        </section>
      </main>
    </div>
  )
}
