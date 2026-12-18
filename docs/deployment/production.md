# Production Deployment

`start-prod.ps1` runs BrotherEye for real use on one Windows machine. Compared with `start-all.ps1` (development):

| | Development (`start-all.ps1`) | Production (`start-prod.ps1`) |
|---|---|---|
| Dashboard | `next dev`, hot reload | optimised `next build`, no source maps |
| Database | container `factory-manager-db`, `127.0.0.1:5432`, user `postgres` / dev password | container `brothereye-db` (`prod/docker-compose.yml`), `127.0.0.1:5433`, user `brothereye`, random password, hardened container |
| `NODE_ENV` | development | `production` (`AUTH_SECRET` mandatory) |
| HSTS | off | on |
| Reachable from | this computer | this computer; with `-Lan` the gateway (only) from the network |

Both use the same secrets (`.secrets\brothereye.env`) and certificates (`certs\`), and both serve HTTPS only.

## First start

```powershell
.\start-prod.ps1
```

1. Creates missing secrets and certificates (as in development).
2. Starts `brothereye-db`. On the very first start Docker creates the volume `brothereye-prod_brothereye-prod-data` and sets the
   `brothereye` user's password from `PROD_DB_PASSWORD`. Later starts reuse it.
3. Runs the migrations, installs npm packages if missing, and builds the dashboard if there is no build yet
   (`-Build` forces a rebuild, needed after updating the code).
4. Starts the AI server, the API and the gateway. Ctrl+C stops them; the database keeps running
   (`docker compose -f prod\docker-compose.yml stop` stops it).

Open <https://localhost:8443>, create the administrator account, and turn on two-factor authentication for it
(Account page).

## Serving other machines on the LAN

By default nothing listens on the network. To let operators use the dashboard from their own PCs:

1. **Certificate for the address they will type** (an IP or DNS name). This re-creates the CA, so trust the new one
   everywhere:

   ```powershell
   powershell -File ops\new-certs.ps1 -Force -Names 192.168.1.20,brothereye.lan
   ```

2. **Start with `-Lan`** - the gateway listens on `0.0.0.0:443`; the API, AI server and database stay on loopback:

   ```powershell
   .\start-prod.ps1 -Lan
   ```

3. **Firewall** (elevated PowerShell): allow the gateway on the *Private* network profile only, and block the
   internal ports as a second layer:

   ```powershell
   powershell -File ops\firewall.ps1 -AllowGatewayFromLan
   ```

   Windows must classify the factory network as **Private** (Settings → Network → Properties); on a *Public*
   network the gateway stays blocked.

4. **Trust `certs\ca.crt` on each client.** On Windows copy `ca.crt` over and double-click it → *Install
   Certificate* → *Current User* → *Trusted Root Certification Authorities*, or run `ops\trust-ca.ps1` there with
   the file next to it. Because of the CA's name constraints, clients that trust it only accept it for this server.

5. The administrator opens `https://192.168.1.20` (or the name) and chooses *Register organization*. Everyone else
   is invited from **Members**: they get a single-use link and choose their own password. Once your organization
   exists, close registration with `ALLOW_REGISTRATION=false` (set it in the shell before `start-prod.ps1`), so
   nobody else can create an organization on this server.

   To email invitations, set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` and `SMTP_FROM` (and `APP_URL`,
   the address colleagues use, for example `https://192.168.1.20`) in `.secrets\brothereye.env`. The mail server
   must offer STARTTLS (or implicit TLS with `SMTP_SECURE=true`). Without SMTP the admin is shown each link once and
   passes it on.

## What to back up

| What | Why |
|---|---|
| `.secrets\brothereye.env` | `AUTH_SECRET` decrypts 2FA secrets; `PROD_DB_PASSWORD` opens the database. |
| `certs\ca.key`, `certs\ca.crt` | Lets you renew the server certificate without re-trusting a new CA on every client. Keep offline. |
| Docker volume `brothereye-prod_brothereye-prod-data` | All data. `docker exec brothereye-db pg_dump -U brothereye factory_manager > backup.sql` |
| `AI\runs\` | Trained models and learned workflows, if you retrained or taught workflows on site. |

Keep backups encrypted: they contain password hashes, camera URLs (with camera passwords) and the keys above.

## Renewing the certificate

The gateway certificate is valid for 397 days. Renew it with the existing CA, giving the same `-Names` as when the
CA was created (its name constraints allow only those):

```powershell
powershell -File ops\new-certs.ps1 -ServerOnly -Names 192.168.1.20,brothereye.lan
```

Clients do not need to change anything. `-Force` instead re-creates the CA too, which means trusting the new
`ca.crt` everywhere again; that is required when the server gets a new name or address.

## Upgrading an existing installation

- **Older development database published on `0.0.0.0:5432`:** `start-all.ps1` warns about it. Recreate the container
  so it only listens on loopback; the data volume is kept:

  ```powershell
  docker rm -f factory-manager-db
  ```

  then run `start-all.ps1` again.
- **Cameras added before accounts existed** are given to the first administrator by migration
  `006_camera_owner.sql`. Stations that pointed straight at the AI server (`http://host:5000/stream/X`) are rewritten
  to the relay (`/api/stream/video/X`); any other stored station URL is cleared and must be re-selected.
- **Moving data from development to production:** `pg_dump` from `factory-manager-db`, `psql` into `brothereye-db`
  as `brothereye`, then start production (migrations are idempotent).
- Old bookmarks to `http://localhost:3000` stop working: the dashboard is at `https://localhost:8443` (or
  `https://<server>` with `-Lan`), and `/dashboard` is the dashboard's home; `/` is the landing page.

## Running as a service

`start-prod.ps1` runs in a console. To start BrotherEye with Windows, create a Task Scheduler task that runs
`powershell -ExecutionPolicy Bypass -File <repo>\start-prod.ps1 -Lan` at system start under the account that owns
`.secrets\` and `certs\` (the key files are readable by that account only). Redirect its output to a file to keep
the audit log.
