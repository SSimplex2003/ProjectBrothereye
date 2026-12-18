# Rate Limiting

Code: `frontend/backend/auth/rate-limit.js` (limiter), `routes.js` and `middleware.js` (where it is applied).

## How the limiter works

A sliding-window counter kept in the backend's memory, like the reference project's `SlidingWindowLimiter`.
For each key it stores the timestamps of recent events. A request is refused while `max` events fall inside the
last `window`. The wait it reports (`Retry-After`) is the time until the oldest of those events leaves the window.
Idle keys are swept every few minutes.

Because the state is in memory, limits **reset when the backend restarts** and are **not shared** between
several backend processes.

## Limits

| Scope | Key | Limit | What counts | Reset early by |
|---|---|---|---|---|
| Login, per IP | `ip:<client ip>` | 20 / 15 min (`RATE_LOGIN_IP_MAX`) | Failed logins only | — |
| Login, per email | `email:<normalised email>` | 5 / 15 min (`RATE_LOGIN_EMAIL_MAX`) | Failed logins only | A successful login |
| Registration, per IP | `ip:<client ip>` | 10 / hour (`RATE_REGISTER_IP_MAX`) | Every attempt | — |
| Password change, 2FA enable/disable, per user | `user:<id>` | 5 / 15 min | Wrong current password or wrong code | A successful action |
| Whole API, per IP | `ip:<client ip>` | 1000 / min (`RATE_API_PER_MIN`) | Every `/api/*` request | — |

For login, both the IP and the email limit are checked **before** the password is verified; if either is used up,
the request is refused even with the correct password. The longer of the two waits is returned.

The per-email limit stops guessing against one account from many IPs; the per-IP limit stops one IP from
trying many accounts. Neither locks an account permanently, so an attacker cannot lock users out for longer than
the window.

## Response

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 840
Content-Type: application/json

{"error":"Too many attempts. Try again later.","retry_after":840}
```

The sign-in page turns this into *Too many attempts. Try again in 14 minutes.* Each refusal is written to the
audit log with `"outcome":"blocked"`.

## Client IP

The key uses Express's `req.ip`. The API only accepts connections from the HTTPS gateway on the same machine, which
replaces any `X-Forwarded-For` the client sent with the real TCP peer address. With the default
`TRUST_PROXY=loopback`, Express believes that header only when the request comes from loopback - that is, from the
gateway - so a client cannot fake its IP to dodge the limits.

## Testing a limit

```powershell
cd frontend/backend
npm run test:auth
```

The last checks of the suite make six failed logins for one email and expect the sixth, and then a correct
password, to get `429`. See [Testing](../development/testing.md).
