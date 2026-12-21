// Every test file: fetch goes to the real test API with its own cookie jar,
// Next's router is a spy, and the browser APIs jsdom lacks are stubbed.
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeAll, vi, inject } from "vitest"
import { cleanup } from "@testing-library/react"

const BASE = inject("apiBase")
const realFetch = globalThis.fetch
export const jar: Record<string, string> = {}

globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  let url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  if (url.startsWith("/")) url = BASE + url
  url = url.replace(/^http:\/\/localhost(:\d+)?\//, BASE + "/")
  const headers = new Headers(init.headers)
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ")
  if (cookie) headers.set("Cookie", cookie)
  const method = (init.method ?? "GET").toUpperCase()
  if (method !== "GET" && method !== "HEAD") headers.set("Origin", BASE)
  const { credentials: _c, cache: _k, ...rest } = init
  // jsdom's File/Blob are not Node's: send their bytes, as a browser would.
  if (rest.body && typeof rest.body === "object" && typeof (rest.body as Blob).arrayBuffer === "function") {
    rest.body = Buffer.from(await (rest.body as Blob).arrayBuffer())
  }
  const res = await realFetch(url, { ...rest, headers })
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [kv] = c.split(";")
    const i = kv.indexOf("=")
    const k = kv.slice(0, i)
    const v = kv.slice(i + 1)
    if (!v || /Max-Age=0/i.test(c)) delete jar[k]
    else jar[k] = v
  }
  return res
}) as typeof fetch

export const router = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }
export const nav = { pathname: "/", params: {} as Record<string, string>, search: new URLSearchParams() }

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => nav.pathname,
  useParams: () => nav.params,
  useSearchParams: () => nav.search,
  redirect: vi.fn(),
  notFound: vi.fn(),
}))

vi.mock("next/link", async () => {
  const React = await import("react")
  return {
    default: React.forwardRef(function Link({ href, children, prefetch: _p, ...rest }: any, ref: any) {
      return React.createElement("a", { href: typeof href === "string" ? href : href?.pathname, ref, ...rest }, children)
    }),
  }
})

// Node 26 defines its own (unconfigured) localStorage that hides jsdom's: replace both.
class MemoryStorage {
  private m = new Map<string, string>()
  get length() { return this.m.size }
  key(i: number) { return [...this.m.keys()][i] ?? null }
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null }
  setItem(k: string, v: string) { this.m.set(k, String(v)) }
  removeItem(k: string) { this.m.delete(k) }
  clear() { this.m.clear() }
}
for (const name of ["localStorage", "sessionStorage"]) {
  const store = new MemoryStorage()
  Object.defineProperty(globalThis, name, { value: store, configurable: true, writable: true })
  Object.defineProperty(window, name, { value: store, configurable: true, writable: true })
}

class RO {
  observe() {}
  unobserve() {}
  disconnect() {}
}
// @ts-expect-error test stub
globalThis.ResizeObserver ??= RO
// @ts-expect-error test stub
globalThis.IntersectionObserver ??= class extends RO {}
window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as any
Element.prototype.scrollIntoView ??= function () {}
Element.prototype.hasPointerCapture ??= () => false
Element.prototype.releasePointerCapture ??= function () {}
window.HTMLElement.prototype.scrollTo ??= function () {}
// jsdom has no blob URLs, and Vitest 5's own createObjectURL cannot read jsdom 31 Blobs.
URL.createObjectURL = () => "blob:test"
URL.revokeObjectURL ??= () => {}

const assign = vi.fn()
Object.defineProperty(window, "location", { value: { ...window.location, assign, replace: vi.fn(), reload: vi.fn(), pathname: "/", search: "", href: "http://localhost/", origin: "http://localhost" }, writable: true })

afterEach(() => {
  cleanup()
  router.push.mockClear()
  router.replace.mockClear()
})
