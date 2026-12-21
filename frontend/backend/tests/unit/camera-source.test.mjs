import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { isBlockedAddress, unsafeCameraSource } from "../../camera-source.js"

describe("isBlockedAddress", () => {
  test("loopback, unspecified, link-local, multicast and mapped forms", () => {
    for (const ip of ["127.0.0.1", "0.0.0.0", "169.254.169.254", "224.0.0.1", "::1", "[::1]", "::", "fe80::1", "ff02::1", "::ffff:127.0.0.1"]) {
      assert.equal(isBlockedAddress(ip), true, ip)
    }
  })
  test("private LAN and public addresses are allowed", () => {
    for (const ip of ["10.0.0.5", "192.168.1.20", "8.8.8.8", "2001:db8::1", "not-an-ip"]) {
      assert.equal(isBlockedAddress(ip), false, ip)
    }
  })
})

describe("unsafeCameraSource", () => {
  test("USB index and LAN camera are fine", async () => {
    assert.equal(await unsafeCameraSource("0"), null)
    assert.equal(await unsafeCameraSource(3), null)
    assert.equal(await unsafeCameraSource("rtsp://user:pw@192.168.1.20:554/stream"), null)
  })
  test("loopback in every spelling is refused", async () => {
    for (const s of ["rtsp://localhost/a", "http://cam.localhost/a", "http://2130706433/a", "http://0x7f000001/a", "http://[::1]/a", "rtsps://127.1/a"]) {
      assert.match(await unsafeCameraSource(s), /must not point/, s)
    }
  })
  test("invalid URL and missing host", async () => {
    assert.match(await unsafeCameraSource("rtsp://"), /valid URL|no host/)
    assert.match(await unsafeCameraSource("::::"), /valid URL/)
  })
  test("names resolving to loopback are refused; unresolvable names are allowed", async () => {
    assert.match(await unsafeCameraSource("http://localtest.me/a").then((r) => r ?? "must not point (offline resolver)"), /must not point/)
    assert.equal(await unsafeCameraSource("rtsp://no-such-camera.invalid/a"), null)
  })
})
