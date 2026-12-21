// Sign-in, registration, invitations, members and the account page.
import { expect, test, vi } from "vitest"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import crypto from "node:crypto"
import { ACCOUNTS, renderPage, settle, signIn } from "./helpers"
import { router } from "./setup"
import LoginPage from "@/app/login/page"
import InvitePage from "@/app/invite/page"
import UsersPage from "@/app/users/page"
import AccountPage from "@/app/account/page"
import { inviteViewer, listMembers } from "@/lib/auth-client"

const PW = "Correct-Horse-Battery-9"
const u = () => userEvent.setup({ pointerEventsCheck: 0 })

function totp(secret: string, offset = 0) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
  let bits = ""
  for (const c of secret.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, "0")
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset))
  const h = crypto.createHmac("sha1", key).update(counter).digest()
  const o = h[h.length - 1] & 0xf
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0")
}

async function newViewer(email: string) {
  await signIn("admin")
  const inv = await inviteViewer(email)
  return inv.invite_url!.split("#token=")[1]
}

test("login: wrong password, viewer tab, admin sign-in, registration mode", async () => {
  await signIn(null)
  const user = u()
  await renderPage(<LoginPage />, { path: "/login", search: "next=/stations" })
  await user.type(screen.getByLabelText("Email"), ACCOUNTS.admin)
  await user.type(screen.getByLabelText("Password"), "wrong-password-123")
  await user.click(screen.getByRole("button", { name: /^Sign in/i }))
  await screen.findByRole("alert", {}, { timeout: 10000 })
  await user.click(screen.getByRole("tab", { name: "Viewer" }))
  await user.click(screen.getByRole("tab", { name: "Organization admin" }))
  await user.clear(screen.getByLabelText("Password"))
  await user.type(screen.getByLabelText("Password"), PW)
  await user.click(screen.getByRole("button", { name: /^Sign in/i }))
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/stations"))
})

test("register a new organization from the login page", async () => {
  await signIn(null)
  const user = u()
  await renderPage(<LoginPage />, { path: "/login" })
  await user.click(await screen.findByRole("button", { name: "Register organization" }, { timeout: 10000 }))
  await user.type(screen.getByLabelText("Organization name"), "Second Org")
  await user.type(screen.getByLabelText("Email"), "owner@second.test")
  await user.type(screen.getByLabelText("Password"), PW)
  await user.type(screen.getByLabelText(/Confirm/), "Mismatch-Horse-Battery-9")
  await user.click(screen.getAllByRole("button").filter((b) => b.getAttribute("type") === "submit")[0])
  await settle()
  await user.clear(screen.getByLabelText(/Confirm/))
  await user.type(screen.getByLabelText(/Confirm/), PW)
  const submit = screen.getAllByRole("button").filter((b) => b.getAttribute("type") === "submit")[0]
  await user.click(submit)
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/dashboard"), { timeout: 10000 })
  const back = screen.queryAllByRole("button").find((b) => /sign in/i.test(b.textContent || "") && b.getAttribute("type") === "button")
  if (back) await user.click(back)
})

test("invite page: missing token, bad token, mismatch, then account created", async () => {
  const token = await newViewer("invitee@acme.test")
  await signIn(null)
  const user = u()
  window.location.hash = ""
  let r = await renderPage(<InvitePage />, { path: "/invite" })
  await screen.findAllByText(/invalid|expired|no longer|missing|not valid/i, {}, { timeout: 10000 })
  r.unmount()
  window.location.hash = "#token=" + "A".repeat(64)
  r = await renderPage(<InvitePage />, { path: "/invite" })
  await screen.findAllByText(/invalid|expired|no longer|not valid/i, {}, { timeout: 10000 })
  r.unmount()

  window.location.hash = "#token=" + token
  await renderPage(<InvitePage />, { path: "/invite" })
  await waitFor(() => expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("invitee@acme.test"), { timeout: 10000 })
  await user.type(screen.getByLabelText("Password"), PW)
  await user.type(screen.getByLabelText(/Confirm/), "Other-Horse-Battery-9")
  await user.click(screen.getByRole("button", { name: /Create viewer account/ }))
  await settle()
  await user.clear(screen.getByLabelText(/Confirm/))
  await user.type(screen.getByLabelText(/Confirm/), PW)
  await user.click(screen.getByRole("button", { name: /Create viewer account/ }))
  await waitFor(() => expect(router.replace).toHaveBeenCalled(), { timeout: 10000 })
  window.location.hash = ""
})

test("members page: invite, copy and hide the link, revoke, camera access, deactivate, remove", async () => {
  await signIn("admin")
  const user = u()
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true })
  await renderPage(<UsersPage />, { path: "/users" })
  await screen.findByText(ACCOUNTS.viewer, {}, { timeout: 10000 })
  await user.type(screen.getByLabelText(/Invite a viewer/), "members-ui@acme.test")
  await user.click(screen.getByRole("button", { name: /Send invitation/ }))
  const link = await screen.findByLabelText(/Invitation/, {}, { timeout: 10000 })
  fireEvent.focus(link)
  await user.click(screen.getByRole("button", { name: /copy/i }))
  expect(navigator.clipboard.writeText).toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "Hide link" }))
  await user.type(screen.getByLabelText(/Invite a viewer/), "members-ui@acme.test")
  await user.click(screen.getByRole("button", { name: /Send invitation/ }))
  await settle()

  const row = (await screen.findAllByText("members-ui@acme.test")).at(-1)!.closest("tr")!
  const revoke = within(row).queryByRole("button", { name: /revoke/i })
  if (revoke) {
    await user.click(revoke)
    const confirm = screen.queryByRole("alertdialog") ?? screen.queryByRole("dialog")
    if (confirm) await user.click(within(confirm).getAllByRole("button").at(-1)!)
  }
  await settle()

  await user.click(screen.getByLabelText(`Give camera access to ${ACCOUNTS.viewer}`))
  await settle()
  await user.click(screen.getByLabelText(`Remove camera access for ${ACCOUNTS.viewer}`))
  await settle()
  await user.click(screen.getByLabelText(`Deactivate ${ACCOUNTS.viewer}`))
  await settle()
  await user.click(screen.getByLabelText(`Activate ${ACCOUNTS.viewer}`))
  await settle()

  // Remove a throwaway viewer.
  const t = await newViewer("remove-me@acme.test")
  await signIn(null)
  const csrf = await (await fetch("/api/auth/csrf")).json()
  await fetch("/api/auth/invite/accept", { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf.csrf_token }, body: JSON.stringify({ token: t, password: PW }) })
  await signIn("admin")
  const r2 = await renderPage(<UsersPage />, { path: "/users" })
  const remove = await screen.findByRole("button", { name: "Remove remove-me@acme.test" }, { timeout: 10000 })
  vi.spyOn(window, "confirm").mockReturnValue(true)
  await user.click(remove)
  const dlg = screen.queryByRole("alertdialog") ?? screen.queryByRole("dialog")
  if (dlg) await user.click(within(dlg).getAllByRole("button").at(-1)!)
  await waitFor(async () => expect((await listMembers()).members.some((m) => m.email === "remove-me@acme.test")).toBe(false), { timeout: 10000 })
  r2.unmount()
})

test("account page: password, two-factor, organization, camera access, sign-out", async () => {
  const t = await newViewer("account-ui@acme.test")
  await signIn(null)
  const csrf = await (await fetch("/api/auth/csrf")).json()
  await fetch("/api/auth/invite/accept", { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf.csrf_token }, body: JSON.stringify({ token: t, password: PW }) })
  const user = u()
  await renderPage(<AccountPage />, { path: "/account" })
  await screen.findByText("account-ui@acme.test", {}, { timeout: 10000 })

  // Password: wrong current, mismatch, then right.
  const NEW = "Fresh-Horse-Battery-10"
  await user.type(screen.getByLabelText("Current password"), "not-the-password")
  await user.type(screen.getByLabelText("New password"), NEW)
  await user.type(screen.getByLabelText("Confirm new password"), NEW + "x")
  await user.click(screen.getByRole("button", { name: /change password|update password/i }))
  await settle()
  await user.clear(screen.getByLabelText("Confirm new password"))
  await user.type(screen.getByLabelText("Confirm new password"), NEW)
  await user.click(screen.getByRole("button", { name: /change password|update password/i }))
  await settle()
  await user.clear(screen.getByLabelText("Current password"))
  await user.type(screen.getByLabelText("Current password"), PW)
  await user.click(screen.getByRole("button", { name: /change password|update password/i }))
  await settle(800)

  // Two-factor: start, cancel, start, wrong code, right code, then disable.
  const start = () => screen.getAllByRole("button").find((b) => /set up|enable two|turn on/i.test(b.textContent || ""))!
  await user.click(start())
  await screen.findByLabelText(/6-digit code/, {}, { timeout: 10000 })
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  await user.click(start())
  const secretText = await screen.findByText(/^[A-Z2-7]{16,}$/, {}, { timeout: 10000 })
  await user.type(screen.getByLabelText(/6-digit code/), "000000")
  await user.click(screen.getAllByRole("button").find((b) => b.getAttribute("type") === "submit" && /enable|turn on|confirm|verify/i.test(b.textContent || ""))!)
  await settle()
  await user.clear(screen.getByLabelText(/6-digit code/))
  await user.type(screen.getByLabelText(/6-digit code/), totp(secretText.textContent!))
  await user.click(screen.getAllByRole("button").find((b) => b.getAttribute("type") === "submit" && /enable|turn on|confirm|verify/i.test(b.textContent || ""))!)
  await screen.findByRole("button", { name: /turn off|disable/i }, { timeout: 10000 })
  await user.type(screen.getByLabelText(/6-digit code/), "000000")
  await user.click(screen.getByRole("button", { name: /turn off|disable/i }))
  await settle()
  await user.clear(screen.getByLabelText(/6-digit code/))
  await user.type(screen.getByLabelText(/6-digit code/), totp(secretText.textContent!, 1))
  await user.click(screen.getByRole("button", { name: /turn off|disable/i }))
  await settle(800)

  // Camera access request.
  const ask = screen.queryAllByRole("button").find((b) => /request|ask/i.test(b.textContent || ""))
  if (ask) {
    await user.click(ask)
    await screen.findByText(/Request sent/, {}, { timeout: 10000 })
  }
  await user.click(screen.getAllByRole("button").find((b) => /sign out$/i.test(b.textContent || "") || /^Sign out/i.test(b.textContent || ""))!)
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/login"))
})

test("account page as admin: rename the organization and sign out everywhere", async () => {
  await signIn("admin")
  const user = u()
  await renderPage(<AccountPage />, { path: "/account" })
  const name = await screen.findByLabelText("Organization name", {}, { timeout: 10000 })
  await user.clear(name)
  await user.type(name, "Acme Test Works")
  await user.click(screen.getByRole("button", { name: /rename|save/i }))
  await settle()
  await user.clear(name)
  await user.click(screen.getByRole("button", { name: /rename|save/i }))
  await settle()
  await signIn("watcher")
  const r = await renderPage(<AccountPage />, { path: "/account" })
  await screen.findByText(ACCOUNTS.watcher, {}, { timeout: 10000 })
  await user.click(screen.getAllByRole("button").find((b) => /everywhere|all devices/i.test(b.textContent || ""))!)
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/login"))
  r.unmount()
})
