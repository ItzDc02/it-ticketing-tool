# Deployment and security

QueueDesk is small enough for one internal VM, a small cloud instance, or a container host. The important part is not compute. It is identity, HTTPS, backups, and keeping secrets out of Git.

## Recommended production architecture

```text
Employees and IT agents
          |
          | HTTPS + Google Workspace SSO
          v
Reverse proxy / identity-aware proxy
          |
          | trusted identity headers, private network only
          v
QueueDesk (AUTH_MODE=proxy)
          |
          +--> SQLite file on persistent, backed-up storage
          +--> Google Chat webhook
          +--> Email webhook or SMTP
```

Examples of the proxy layer include oauth2-proxy, Cloudflare Access, Google Cloud IAP, or another identity-aware gateway your organization already uses.

## Authentication modes

### Demo mode

```dotenv
AUTH_MODE=demo
```

- Includes a user switcher.
- Seeds sample tickets when the database is empty.
- Has no real authentication.
- Use only on localhost for evaluation.

### Proxy mode

```dotenv
AUTH_MODE=proxy
ALLOWED_EMAIL_DOMAINS=example.com
AGENT_EMAILS=agent1@example.com,agent2@example.com
ADMIN_EMAILS=admin@example.com
```

QueueDesk reads the authenticated email from one of these headers:

- `X-Auth-Request-Email`
- `X-Forwarded-Email`
- `X-Authenticated-Email`

It reads a display name from `X-Auth-Request-User` or `X-Forwarded-User` when present.

Your proxy must:

1. Authenticate the user with company SSO.
2. Remove any identity headers supplied by the browser/client.
3. Set its own trusted identity headers.
4. Be the only network path to QueueDesk.

Do not expose QueueDesk directly to the internet in proxy mode. If clients can reach it without the proxy, they can spoof identity headers.

## Environment checklist

```dotenv
PORT=3000
HOST=127.0.0.1
APP_BASE_URL=https://tickets.example.com
DATABASE_PATH=/var/lib/queuedesk/tickets.db
AUTH_MODE=proxy
ALLOWED_EMAIL_DOMAINS=example.com
AGENT_EMAILS=agent1@example.com,agent2@example.com
ADMIN_EMAILS=admin@example.com
GOOGLE_CHAT_WEBHOOK_URL=...
GOOGLE_CHAT_MENTION=agents
NOTIFY_EMAILS=agent1@example.com,agent2@example.com
```

Keep `HOST=127.0.0.1` when the reverse proxy runs on the same machine. In Docker, bind the published port to localhost or a private interface and let the proxy be the public entry point.

## Docker

Build and run:

```bash
docker compose up --build -d
```

Before production use, edit `docker-compose.yml` or supply environment variables through your deployment system:

- set `AUTH_MODE=proxy`;
- set the real `APP_BASE_URL`;
- set allowed domains and agent/admin emails;
- inject webhook and SMTP secrets from a secret manager;
- publish the port only to the reverse proxy/private network;
- keep the named volume for `/app/data`.

## Backups

The SQLite database is the system of record. Back it up like one.

Minimum practice:

- Daily automated backup of the database file or Docker volume.
- Keep backups outside the same VM/disk.
- Encrypt backups.
- Test a restore before the team depends on the tool.
- Decide retention for closed tickets, comments, activity, and notification attempts.

For a live SQLite backup, use SQLite's backup mechanism or stop writes briefly. Copying only the `.db` file while WAL writes are active can miss recent transactions if the `-wal` file is not handled correctly.

## Access control model

| Role | Can do |
| --- | --- |
| Requester | Create tickets, view own tickets, comment publicly, close a resolved ticket, reopen a resolved/closed ticket |
| Agent | View all tickets, assign tickets, change status/priority/category, add public comments and internal notes |
| Admin | Agent access; reserved for future administration features |

Requesters cannot view another employee's ticket or agent-only internal notes.

## Data-handling guidance

Tickets often attract screenshots, asset tags, error messages, and accidental secrets. Set expectations early:

- No passwords or MFA codes in tickets.
- No patient, customer, payment, or other regulated data unless your compliance team approves the system for it.
- Redact screenshots before attaching them once attachments are added.
- Keep Google Chat and email notifications short; QueueDesk already omits the full description.
- Review who is in the IT Chat space and who receives notification email.
- Remove departed agents from `AGENT_EMAILS`, `ADMIN_EMAILS`, `NOTIFY_EMAILS`, and the Chat space during offboarding.

## Operational checks

- `GET /api/health` returns service health and auth mode.
- Notification failures are stored in `notification_attempts` and do not block ticket creation.
- Put the app behind normal VM/container monitoring and log collection.
- Patch Node.js and the host OS.
- Rotate webhook URLs and SMTP credentials if staff with access leave or a secret may have leaked.

## Scaling limits

SQLite is a good fit for a small internal team and a single app instance. Move to PostgreSQL and a shared session/auth design before running multiple app replicas or supporting a large multi-site service desk.
