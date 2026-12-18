// backend/camera-source.js
// The AI server opens whatever address a camera's source names. Because any
// organization's administrator can add cameras, a source must not point the AI
// server at this machine (its own API, the AI server, the database) or at
// link-local / cloud-metadata addresses (server-side request forgery).
// Private LAN addresses stay allowed: that is where IP cameras live.
import dns from "node:dns/promises"
import net from "node:net"

const BLOCKED_NAMES = /^(localhost|ip6-localhost|ip6-loopback)$|\.localhost$/i

/** True when an IP address is loopback, unspecified, link-local or multicast. */
export function isBlockedAddress(ip) {
  let a = String(ip).toLowerCase().replace(/^\[|\]$/g, "")
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) a = mapped[1]
  if (net.isIPv4(a)) {
    const [p, q] = a.split(".").map(Number)
    return p === 127 || p === 0 || (p === 169 && q === 254) || p >= 224
  }
  if (net.isIPv6(a)) {
    return a === "::" || a === "::1" || /^fe[89ab]/.test(a) || a.startsWith("ff")
  }
  return false
}

/**
 * Returns a reason string when the source is not allowed, otherwise null.
 * A USB device index ("0".."9") is always fine. Hostnames are resolved; if a
 * name does not resolve yet (camera offline) it is allowed, since the literal
 * checks already passed.
 */
export async function unsafeCameraSource(source) {
  const s = String(source).trim()
  if (/^[0-9]$/.test(s)) return null
  let host
  try {
    // rtsp:// is not a "special" URL scheme, so parse it as http:// to get the
    // same host normalisation (decimal/hex IPv4 forms become dotted quads).
    host = new URL(s.replace(/^rtsps?:/i, "http:")).hostname
  } catch {
    return "Camera source is not a valid URL"
  }
  host = host.replace(/^\[|\]$/g, "")
  if (!host) return "Camera source has no host"
  const reason = "Camera source must not point at this server, a loopback or a link-local address"
  if (BLOCKED_NAMES.test(host) || isBlockedAddress(host)) return reason
  if (net.isIP(host)) return null
  try {
    const addrs = await Promise.race([
      dns.lookup(host, { all: true, verbatim: true }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 2000)),
    ])
    if (addrs.some((x) => isBlockedAddress(x.address))) return reason
  } catch {
    // Unresolvable right now: allowed (the literal checks above already passed).
  }
  return null
}
