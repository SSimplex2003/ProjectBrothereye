# BrotherEye Documentation

Start with **Getting started** if you are running BrotherEye for the first time.

| Folder | Page | What it covers |
|---|---|---|
| `getting-started/` | [Installation](getting-started/installation.md) | Prerequisites, starting everything, trusting the certificate, creating the first admin account |
| | [Configuration](getting-started/configuration.md) | Secrets and every environment variable for the gateway, the API and the AI server |
| `deployment/` | [Production](deployment/production.md) | `start-prod.ps1`, LAN access, firewall, certificates, backups, upgrading an older install |
| `architecture/` | [System overview](architecture/overview.md) | Gateway, API, AI server and database, request and video flow, repository layout |
| | [AI pipeline](architecture/ai-pipeline.md) | Detection layers, fusion rule, cycle and workflow tracking |
| `security/` | [Security overview](security/README.md) | What is reachable, threat model, known limitations, production checklist |
| | [Network and TLS](security/network-and-tls.md) | The HTTPS gateway, loopback-only services, certificates, firewall |
| | [Authentication](security/authentication.md) | Organizations, roles, registration, invitations, login, password hashing, two-factor |
| | [Sessions, cookies and CSRF](security/sessions-and-cookies.md) | Session lifetime, cookie flags, CSRF tokens, same-origin guard, cookie policy |
| | [Access control and data](security/access-control.md) | Camera ownership, roles, the CSV-only upload, SQL injection, hidden assets |
| | [Rate limiting](security/rate-limiting.md) | Limits per route, keys, 429 responses |
| | [Hardening](security/hardening.md) | Security headers, CSP, input validation, error handling, audit log |
| `api/` | [Backend API](api/backend-api.md) | Auth, data, camera/video and CSV import endpoints with their roles |
| | [AI server API](api/ai-server.md) | Internal AI server: token, streams, cameras, events, workflows |
| `ai/` | [Training guide](ai/training.md) | Building the dataset and training the tool and action classifiers |
| `ai/` | [AI overhaul](ai/overhaul.md) | Root causes, operator-monitoring design, checklist, measured results, limitations |
| `ai/` | [Monitoring settings](ai/monitoring-settings.md) | Every operator-monitoring threshold and how it affects tracking and alerts |
| `integrations/` | [Cameras](integrations/cameras.md) | USB, RTSP and HTTP sources, RTSP URL patterns, ownership |
| | [n8n](integrations/n8n.md) | Optional webhook forwarding of activity events |
| `development/` | [Testing](development/testing.md), [Organizations](development/organizations.md) | Security suite, attack suite (SQLi, XSS, account switching, IDOR), static scan, AI server auth test, model evaluation |
