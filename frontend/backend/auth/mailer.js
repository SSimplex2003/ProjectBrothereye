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
      tls: { minVersion: s.tlsMinVersion },
      auth: s.user ? { user: s.user, pass: s.password } : undefined,
    })
  }
  return transport
}

export function mailConfigured() {
  return Boolean(authConfig.smtp.host && authConfig.smtp.from)
}

/** Sends the invitation. Resolves true when the mail server accepted it. */
export async function sendInvite({ to, organizationName, inviterEmail, url, expiresAt }) {
  const t = mailConfigured() ? getTransport() : null
  if (!t) return false
  const expires = new Date(expiresAt).toUTCString()
  const text = [
    `${inviterEmail} invited you to view ${organizationName} on BrotherEye.`,
    "",
    "Open this link to create your viewer account (it works once):",
    url,
    "",
    `The link expires on ${expires}.`,
    "If you were not expecting this, ignore this email: no account is created until the link is used.",
  ].join("\n")
  await t.sendMail({
    from: authConfig.smtp.from,
    to,
    subject: `You're invited to ${organizationName} on BrotherEye`,
    text,
  })
  return true
}
