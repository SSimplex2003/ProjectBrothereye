/** @type {import('next').NextConfig} */


// Pages get a stricter, per-request nonce policy from proxy.ts. This fixed
// policy covers what proxy.ts does not run for (build chunks, the icon): it
// allows no script at all, since those responses are never HTML.
const staticContentSecurityPolicy = "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
  { key: "X-DNS-Prefetch-Control", value: "off" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()" },
]

const nextConfig = {
  poweredByHeader: false,
  // No framework badge in the corner during development.
  devIndicators: false,
  // Never ship source maps to the browser (they would expose the source code).
  productionBrowserSourceMaps: false,
  typescript: {
    ignoreBuildErrors: true,
  },
  images: {
    unoptimized: true,
  },
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      { source: "/_next/static/:path*", headers: [{ key: "Content-Security-Policy", value: staticContentSecurityPolicy }] },
      { source: "/icon.svg", headers: [{ key: "Content-Security-Policy", value: staticContentSecurityPolicy }] },
    ]
  },
}

export default nextConfig
