# Closed-Realm Server Production Deployment Assets (`deploy/`)

Standalone, sanitized deployment templates and backup automation for running the Diablo II 1.13c Closed-Realm Server (`realm-server/`) behind a local Nginx TLS reverse proxy.

For full cutover, smoke testing, and rollback procedures, see:
- [`docs/realm-server/cutover-runbook.md`](../docs/realm-server/cutover-runbook.md)
- [`docs/realm-server/rollback-plan.md`](../docs/realm-server/rollback-plan.md)

---

## 1. File Inventory & Installation Paths

| Repo File | Target Host Path | Owner / Mode | Purpose |
| --- | --- | --- | --- |
| `deploy/d2-realm.service` | `/etc/systemd/system/d2-realm.service` | `root:root` `0644` | Hardened `systemd` unit (`User=d2realm`, graceful `SIGTERM` 30s stop, `ProtectSystem=strict`, journald logging). |
| `deploy/nginx-d2-realm.conf` | `/etc/nginx/sites-available/d2-realm.conf` | `root:root` `0644` | TLS 1.2/1.3 reverse proxy for `/api/v1/`, `/ws/chat`, `/ws/game`, static `dist/`, per-IP `limit_conn`, and explicit `/admin` denial (`404`). |
| `deploy/config.example.json` | `/etc/d2-realm/config.json` | `root:d2realm` `0640` | Mode A daemon config (loopback `:8443` behind Nginx, loopback `:9090` admin listener, **no embedded token**). |
| *(operator-generated)* | `/etc/d2-realm/admins.json` | `root:d2realm` `0640` | Recommended multi-admin hashed accounts file (`version: 1`, `scrypt-v1` / `sha256-salted-v1`, RBAC roles & permission overrides). |
| *(operator-generated)* | `/etc/d2-realm/realm.env` | `root:root` `0600` | Holds `REALM_ADMIN_ACCOUNTS_FILE=/etc/d2-realm/admins.json` and/or legacy `REALM_ADMIN_TOKEN=<secret>` loaded by `systemd` `EnvironmentFile=` before privilege drop. |
| `deploy/backup-realm-data.sh` | `/opt/diablo2-web/deploy/backup-realm-data.sh` | `root:root` `0755` | Atomic, `.d2s`/JSON-verified backup & retention cleanup script for `/srv/d2-realm/data`. |

---

## 2. Placeholder & Secret Checklist

Replace every placeholder before enabling the service or Nginx site:

- **`deploy/nginx-d2-realm.conf`**:
  - `<REALM_DOMAIN>` — public HTTPS domain serving the web client and realm API/WS.
  - `<TLS_CERT_PATH>` / `<TLS_KEY_PATH>` — TLS fullchain and private key paths.
- **`deploy/config.example.json` → `/etc/d2-realm/config.json`**:
  - Replace `"https://realm.example.com"` in `corsAllowedOrigins` with `https://<REALM_DOMAIN>` (exact origin only; `*` is forbidden).
  - Adjust `trustedProxyHops` if an upstream CDN or L7 load balancer sits in front of Nginx.
  - Tune `maxWorkers` / `maxGamesPerWorker` for host CPU sizing.
  - **Keep `"token"` omitted from `config.json`** — `realm-server` fails closed unless `REALM_ADMIN_ACCOUNTS_FILE` (or inline `admin.accounts`) or legacy `REALM_ADMIN_TOKEN` is configured. Note that `admin.actorHeader` (`"x-admin-actor"`) is retained in `config.example.json` for backward compatibility only and is ignored for audit `actor` binding (audit `actor` is always bound to the authenticated admin ID, or `legacy-admin` for legacy single-token auth).
- **`/etc/d2-realm/admins.json` (Recommended Multi-Admin RBAC)** — generate salted secret hashes using `tools/admin-hash-secret.ts` (passes secrets strictly via `--stdin` or `REALM_ADMIN_SECRET_INPUT`, never raw CLI flags):
  ```bash
  sudo install -d -m 0750 -o root -g d2realm /etc/d2-realm

  # Generate hashed entries (example: superadmin, moderator, viewer, and least-privilege Prometheus scraper)
  OPS_SECRET="$(openssl rand -base64 32)"
  printf '%s' "$OPS_SECRET" | npx tsx tools/admin-hash-secret.ts --id=ops-root --role=superadmin --display-name="Realm Superadmin" --stdin
  unset OPS_SECRET

  PROM_SECRET="$(openssl rand -base64 32)"
  printf '%s' "$PROM_SECRET" | npx tsx tools/admin-hash-secret.ts \
    --id=prom-scraper --role=viewer --scheme=sha256-salted-v1 \
    --deny=overview:read,audit:read,rooms:read,players:read,accounts:read,saves:read,motd:read,world_events:read \
    --stdin
  unset PROM_SECRET
  ```
  Wrap the generated JSON account objects in `{"version":1,"accounts":[...]}` at `/etc/d2-realm/admins.json` (`chown root:d2realm`, `chmod 0640`; server rejects symlinks/non-regular files and warns if permissions are world-accessible or group-writable).
- **`/etc/d2-realm/realm.env`** (create strictly `0600`, zero whitespace/control characters):
  ```bash
  # Pure multi-admin mode (recommended):
  printf 'REALM_ADMIN_ACCOUNTS_FILE=/etc/d2-realm/admins.json\n' | sudo tee /etc/d2-realm/realm.env > /dev/null
  sudo chown root:root /etc/d2-realm/realm.env
  sudo chmod 0600 /etc/d2-realm/realm.env

  # Or legacy single-token mode (maps to superadmin principal "legacy-admin"):
  # ADMIN_GEN="$(openssl rand -base64 32)" && test -n "$ADMIN_GEN"
  # printf 'REALM_ADMIN_TOKEN=%s\n' "$ADMIN_GEN" | sudo tee /etc/d2-realm/realm.env > /dev/null
  # unset ADMIN_GEN
  ```

---

## 3. Loopback-Only Admin (`:9090`), Multi-Admin RBAC & Prometheus Scraping

The Admin UI (`/admin/`), Admin JSON API (`/admin/api/*`), and Prometheus endpoint (`/admin/metrics`) listen strictly on `127.0.0.1:9090`. Nginx explicitly returns `404` for `/admin` and never proxies `:9090`.

### 3.1 Multi-Admin RBAC Roles & Credential Format

- **Bearer credential format:** `Authorization: Bearer <ADMIN_ID>:<ADMIN_SECRET>` (or `Authorization: Bearer $ADMIN_CRED`), or legacy `Authorization: Bearer <ADMIN_TOKEN>`.
- **Built-in roles** (customizable per account with `allowPermissions` and `denyPermissions`, where **deny always wins**):
  - `viewer` (9 read-only permissions): `overview:read`, `metrics:read`, `audit:read`, `rooms:read`, `players:read`, `accounts:read`, `saves:read`, `motd:read`, `world_events:read`.
  - `moderator` (15 permissions): all `viewer` permissions + `players:kick`, `players:ban`, `broadcast:send`, `motd:write`, `rooms:close`, `rooms:control` (non-sandbox controls only).
  - `superadmin` (all 20 permissions): all `moderator` permissions + `rooms:control_sandbox`, `players:password_reset`, `saves:write`, `world_events:write`, `server:drain`.
- **Unforgeable audit trail:** Every mutating call and every `403 INSUFFICIENT_PERMISSION` denial is durably `fsync`-logged with `actor` bound strictly to the authenticated principal ID (`<ADMIN_ID>`, or `legacy-admin` for legacy single-token requests) and `role`. Client `X-Admin-Actor` headers are ignored.

### 3.2 Zero-Downtime Migration from Legacy `REALM_ADMIN_TOKEN`

1. **Step 1 — Hybrid Mode:** Generate `/etc/d2-realm/admins.json` (`root:d2realm`, `0640`), add `REALM_ADMIN_ACCOUNTS_FILE=/etc/d2-realm/admins.json` alongside existing `REALM_ADMIN_TOKEN=<SECRET>` in `/etc/d2-realm/realm.env`, and restart `d2-realm.service`. Both credentials work concurrently; audit entries record `legacy-admin` for legacy token calls and `<ADMIN_ID>` for multi-admin calls.
2. **Step 2 — Cutover Clients & Prometheus:** Update operators to sign in with `<ADMIN_ID>:<ADMIN_SECRET>` (verified via `GET /admin/api/me`), and replace `/etc/prometheus/secrets/d2-realm-admin.token` with `<PROM_ID>:<PROM_SECRET>` for a least-privilege `metrics:read`-only account.
3. **Step 3 — Remove Legacy Token:** Remove `REALM_ADMIN_TOKEN` from `/etc/d2-realm/realm.env` and restart `d2-realm.service` (or pass `--admin-accounts-file=/etc/d2-realm/admins.json` via CLI).

### 3.3 Operator Tunnel & Local Prometheus Scrape

- **Operator Admin UI access via SSH tunnel:**
  ```bash
  ssh -N -L 9090:127.0.0.1:9090 <OPS_USER>@<PROD_HOST>
  # Then open http://127.0.0.1:9090/admin/ locally
  ```
- **Local Prometheus scrape config** (use `credentials_file`, never inline tokens in `prometheus.yml`):
  ```yaml
  scrape_configs:
    - job_name: d2_realm
      metrics_path: /admin/metrics
      scrape_interval: 15s
      static_configs:
        - targets: ['127.0.0.1:9090']
      authorization:
        type: Bearer
        credentials_file: /etc/prometheus/secrets/d2-realm-admin.token
  ```
  Store the single-line Bearer credential (`<PROM_ID>:<PROM_SECRET>` for a least-privilege `metrics:read`-only account, or legacy raw token without `REALM_ADMIN_TOKEN=` prefix) in `/etc/prometheus/secrets/d2-realm-admin.token` (`chown prometheus:prometheus`, `chmod 0600`).

---

## 4. Post-Deploy Verification (`tools/verify-deploy.ts`)

Run credential-free health and WebSocket handshake probes (`/api/v1/health`, `/ws/chat`, `/ws/game`):

```bash
# Public HTTPS static + realm checks through Nginx
npx tsx tools/verify-deploy.ts --host=https://<REALM_DOMAIN> --check-realm

# Direct loopback realm-only probe (before opening Nginx traffic)
npx tsx tools/verify-deploy.ts --realm-only --realm-url=http://127.0.0.1:8443
```

---

## 5. Automated Backups (`deploy/backup-realm-data.sh`)

`deploy/backup-realm-data.sh` stages authoritative subdirectories (`meta`, `accounts`, `chars`, `backups`, `ladder`, `sessions`, `audit`), excludes `locks/` and `*.tmp.*`, rejects symlinks and special files, validates every `.d2s` (size `765..32768`, magic, version `96`, header `fileSize`, rotating checksum), `.json`, and `audit/admin-audit.ndjson`, writes an atomic `.tar.gz` + `.sha256` sidecar (`0600`), verifies the archive and SHA-256 on disk, and only then prunes older managed backups.

- **Dry-run sanity check:**
  ```bash
  sudo -u d2realm /opt/diablo2-web/deploy/backup-realm-data.sh \
    --data-dir /srv/d2-realm/data \
    --backup-dir /srv/backups/d2-realm \
    --dry-run
  ```
- **Example `cron` schedule** (`/etc/cron.d/d2-realm-backup`, every 6 hours, keep 14 days / 30 backups):
  ```cron
  15 */6 * * * d2realm /opt/diablo2-web/deploy/backup-realm-data.sh --data-dir /srv/d2-realm/data --backup-dir /srv/backups/d2-realm --retention-days 14 --retention-count 30 >> /var/log/d2-realm-backup.log 2>&1
  ```
- **Alternative `systemd` timer**: pair a `Type=oneshot` unit (`User=d2realm`, `ExecStart=/opt/diablo2-web/deploy/backup-realm-data.sh`) with `OnCalendar=*-*-* 00/6:15:00` and `Persistent=true`, and ship `/srv/backups/d2-realm/*.tar.gz` + `.sha256` off-host.
