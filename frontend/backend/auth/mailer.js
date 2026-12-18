// auth/mailer.js - sends viewer invitations by email (SMTP via nodemailer).
//
// With SMTP_HOST unset nothing is sent: sendInvite() returns false and the
// administrator is shown the link instead, to pass on themselves. The link is
// never written to the server log, because anyone holding it can create the
// account.

import nodemailer from "nodemailer"
import { authConfig } from "./config.js"

let transport = null

function getTransport() {
  const s = authConfig.smtp
  if (!s.host) return null
  if (!transport) {
    transport = nodemailer.createTransport({
      host: s.host,
      port: s.port,
      secure: s.secure,
      // Without implicit TLS, STARTTLS is mandatory: the link must never cross the network in clear text.
      requireTLS: !s.secure,
      // Verify the mail server's certificate and name: a man in the middle must not be
      // able to accept the connection and read the invitation link.
      tls: { minVersion: s.tlsMinVersion, rejectUnauthorized: true, servername: s.host },
      auth: s.user ? { user: s.user, pass: s.password } : undefined,
    })
  }
  return transport
}

export function mailConfigured() {
  return Boolean(authConfig.smtp.host && authConfig.smtp.from)
}

/** HTML-escape text that came from users (organization name, inviter email). */
const esc = (v) =>
  String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])

/** Sends the invitation. Resolves true when the mail server accepted it. */
export async function sendInvite({ to, organizationName, inviterEmail, url, expiresAt }) {
  const t = mailConfigured() ? getTransport() : null
  if (!t) return false
  const expires = new Date(expiresAt).toUTCString()
  const text = [
    `${inviterEmail} invited you to view ${organizationName} on BrotherEye.`,
    "",
    "Open this link to create your viewer account. It works once:",
    url,
    "",
    `The link expires on ${expires}.`,
    "You only choose a password: your email address is already set by the invitation.",
    "If you were not expecting this, ignore this email: no account is created until the link is used.",
  ].join("\n")
  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f2f0eb;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#1c1b19">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e3dfd6;border-radius:8px">
    <tr><td style="padding:28px 28px 8px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#c2570c">BrotherEye invitation</td></tr>
    <tr><td style="padding:0 28px;font-size:22px;font-weight:600">Join ${esc(organizationName)}</td></tr>
    <tr><td style="padding:12px 28px 0;font-size:15px;line-height:1.5">${esc(inviterEmail)} invited you to view <strong>${esc(organizationName)}</strong> on BrotherEye as a viewer. Choose a password to create your account; your email address is already set.</td></tr>
    <tr><td style="padding:24px 28px"><a href="${esc(url)}" style="display:inline-block;background:#c2570c;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:6px">Create my viewer account</a></td></tr>
    <tr><td style="padding:0 28px;font-size:13px;line-height:1.5;color:#5c5850">The link works once and expires on ${esc(expires)}. If the button does not work, copy this address into your browser:<br><span style="word-break:break-all;color:#1c1b19">${esc(url)}</span></td></tr>
    <tr><td style="padding:20px 28px 28px;font-size:12px;color:#8a857a">If you were not expecting this, ignore this email: no account is created until the link is used.</td></tr>
  </table>
</body></html>`
  await t.sendMail({
    from: authConfig.smtp.from,
    to,
    subject: `Invite to BrotherEye: join ${organizationName}`,
    text,
    html,
  })
  return true
}
