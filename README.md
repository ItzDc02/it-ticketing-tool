# QueueDesk — IT Ticketing Tool

QueueDesk is a lightweight, open-source ticketing tool for a small internal IT team. It deliberately covers the core service-desk loop instead of trying to clone every Jira feature:

1. An employee creates a ticket.
2. The ticket lands in an **unassigned bucket**.
3. IT gets pinged in **Google Chat** and/or by **email**.
4. An agent assigns the ticket to themselves or a teammate.
5. The agent works it through a simple status workflow.
6. The ticket is resolved with a visible resolution note, then closed or reopened by the requester.

## What is included in v0.1

- Employee ticket creation with category, priority, location, and device/asset fields
- Unassigned bucket, assigned-to-me queue, all-open queue, my-requests view, board view, and archive
- Search and filters for status, priority, and category
- Assign to me, assign to another configured agent, or return a ticket to the bucket
- Workflow: `New → Triaged → In Progress → Waiting → Resolved → Closed`, with reopening
- Public comments and agent-only internal notes
- Activity history for creation, assignment, status, priority, and category changes
- Priority-based target due times: critical 4h, high 8h, medium 24h, low 72h
- Queue counts, overdue count, and resolved-today count
- Google Chat incoming-webhook pings with agent mentions and one thread per ticket
- Email notifications through either:
  - a JSON email webhook, useful for Google Apps Script or another automation endpoint, or
  - SMTP through the optional `nodemailer` dependency
- SQLite storage, so a small team does not need a separate database server
- Demo mode for local evaluation and proxy mode for production behind Google Workspace SSO
- Docker and Docker Compose files
- Automated smoke test covering creation, assignment, internal-note privacy, resolution, closure, and notifications

## Why not copy all of Jira?

Jira's useful core is not the enormous configuration surface. It is the issue record, reporter, assignee, priority, status transitions, comments, and resolution. Jira Service Management adds the service-desk layer: request types, agent queues, and SLA targets.

QueueDesk keeps those ideas and leaves out sprints, epics, custom workflow builders, marketplace apps, and project-planning features that an internal IT queue usually does not need.

If you want a full self-hosted Jira-style project-management product instead of a focused IT queue, look at Plane or OpenProject. They are much larger systems to operate. QueueDesk is for the narrower job: **log it, ping IT, assign it, fix it, close it**.

## Run the demo

Requirements: Node.js 24 or newer.

```bash
git clone https://github.com/ItzDc02/it-ticketing-tool.git
cd it-ticketing-tool
npm start
```

Open <http://localhost:3000>.

Demo mode seeds a few sample tickets and includes a user switcher in the sidebar:

- Demo Requester
- IT Agent 1
- IT Agent 2
- IT Admin

Use the requester to create a ticket, then switch to an agent to see it in the unassigned bucket and assign it to yourself.

> Demo mode has no real authentication. Run it only on your own machine, or as a clearly labelled personal sample-data demo. Never use demo mode for an office rollout or real ticket data.

### Hosted personal demo on Vercel

This repository includes `api/index.js` and `vercel.json`, so it can be imported into Vercel as a personal demo. Use the default demo settings for a quick functionality check.

On Vercel, QueueDesk stores its demo SQLite database under `/tmp`. That storage is temporary: sample data can reset when the function instance is replaced, and separate instances do not share one durable database. This is suitable only for trying the interface and workflow. It is not suitable for employees, real tickets, or office data.

## Configure agents and notifications

Copy the example environment file:

```bash
cp .env.example .env
```

Set at least:

```dotenv
ALLOWED_EMAIL_DOMAINS=example.com
AGENT_EMAILS=agent1@example.com,agent2@example.com
ADMIN_EMAILS=admin@example.com
GOOGLE_CHAT_WEBHOOK_URL=https://chat.googleapis.com/v1/spaces/.../messages?key=...&token=...
GOOGLE_CHAT_MENTION=agents
NOTIFY_EMAILS=agent1@example.com,agent2@example.com
```

See [docs/NOTIFICATIONS.md](docs/NOTIFICATIONS.md) for Google Chat webhook creation, mention behavior, email webhook payloads, a Google Apps Script example, and SMTP notes.

## Production shape

For a real workplace deployment:

```text
Employee browser
      |
      v
HTTPS reverse proxy with Google Workspace SSO
      |
      v
QueueDesk in AUTH_MODE=proxy
      |
      +--> SQLite database on a backed-up volume
      +--> Google Chat incoming webhook
      +--> Email webhook or SMTP
```

QueueDesk trusts identity headers only in `AUTH_MODE=proxy`. That mode must sit behind an SSO proxy that strips client-supplied identity headers and sets its own after authentication. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Docker

For a local demo container:

```bash
docker compose up --build
```

The Compose file defaults to demo mode bound to localhost. Change the environment before using it for a real team.

## Tests

```bash
npm test
```

The smoke test starts the real server with a temporary SQLite database and mock Google Chat/email webhooks. It verifies the unassigned bucket, self-assignment, status changes, internal-note privacy, resolution, requester closure, mentions, threading, and email recipients.

## Project layout

```text
src/server.js          API, SQLite schema, workflow, auth modes, notifications
public/index.html      App shell
public/styles.css      UI styling
public/app.js          Browser application
test/smoke.test.js     End-to-end smoke test
docs/NOTIFICATIONS.md  Google Chat and email setup
docs/DEPLOYMENT.md     SSO, hosting, backups, and security notes
docs/RESEARCH.md       Jira/JSM concepts adapted and deliberate scope choices
```

## Roadmap

- File and screenshot attachments with malware/type checks
- Email-to-ticket intake
- SLA pause rules for `Waiting`, business-hours calendars, and escalation pings
- Saved queues and bulk assignment
- Asset lookup and links to endpoint-management tools
- Approval requests for access and purchases
- Reports: first response, resolution time, reopen rate, category trends
- Native Google OAuth as an alternative to an SSO reverse proxy
- PostgreSQL option for larger deployments

## Security and privacy notes

- Never commit `.env`, webhook URLs, SMTP passwords, or a production database.
- Google Chat webhook URLs contain a secret token. Treat them like passwords.
- Notification messages intentionally omit the full ticket description.
- Tell employees not to put passwords, patient data, customer secrets, or other sensitive material into tickets.
- Back up the SQLite database and test restores.
- Put production behind HTTPS and company SSO, and restrict agent/admin emails to the IT team.

## License

MIT. See [LICENSE](LICENSE).
