# QueueDesk — IT Ticketing Tool

QueueDesk is a lightweight, open-source ticketing tool for internal IT support teams. Employees create tickets, new tickets enter an unassigned bucket, and IT agents pick them up and work them through a simple status workflow.

**Live demo:** https://it-ticketing-tool-weld.vercel.app/

The hosted demo uses sample data and a demo user switcher. Its temporary storage may reset, so do not enter real ticket or personal information there.

## How it works

1. An employee creates a ticket.
2. The ticket appears in the **Unassigned bucket**.
3. IT receives a Google Chat and/or email notification when notifications are configured.
4. An agent assigns the ticket to themselves or another configured agent.
5. The agent updates the status, comments, and adds internal notes as needed.
6. The ticket is resolved with a resolution note, then closed or reopened by the requester.

## Features

- Ticket creation with category, priority, location, and device/asset fields
- Unassigned, assigned-to-me, all-open, my-requests, board, and archive views
- Drag-and-drop ticket board that updates ticket status when a card is moved between columns
- Search and filters by status, priority, and category
- Assign to me, assign to another agent, or return a ticket to the unassigned bucket
- Status workflow: `New → Triaged → In Progress → Waiting → Resolved → Closed`
- Reopening for resolved and closed tickets
- Public comments and agent-only internal notes
- Ticket activity history
- Priority-based target due times:
  - Critical: 4 hours
  - High: 8 hours
  - Medium: 24 hours
  - Low: 72 hours
- Queue and overdue counts
- Google Chat notifications with agent mentions and one thread per ticket
- Email notifications through a JSON webhook or SMTP
- SQLite storage with no separate database server required
- Demo mode for evaluation and proxy mode for authenticated deployments
- Docker and Docker Compose support

## Quick start

Requirements: Node.js 24.

```bash
git clone https://github.com/ItzDc02/it-ticketing-tool.git
cd it-ticketing-tool
npm start
```

Open http://localhost:3000.

Demo mode includes sample tickets and these switchable users:

- Demo Requester
- IT Agent 1
- IT Agent 2
- IT Admin

Create a ticket as the requester, switch to an agent, and assign it from the unassigned bucket.

> Demo mode does not provide real authentication. Use it only for evaluation with sample data.

## Configuration

Copy the example environment file:

```bash
cp .env.example .env
```

Important settings:

| Variable | Purpose |
| --- | --- |
| `AUTH_MODE` | `demo` for evaluation or `proxy` for authenticated deployment |
| `APP_BASE_URL` | Public base URL used in notification links |
| `DATABASE_PATH` | Path to the SQLite database file |
| `ALLOWED_EMAIL_DOMAINS` | Email domains allowed in proxy mode |
| `AGENT_EMAILS` | Users who can work the ticket queue |
| `ADMIN_EMAILS` | Users with admin access |
| `AGENTS_JSON` | Optional agent display names |
| `GOOGLE_CHAT_WEBHOOK_URL` | Google Chat incoming webhook URL |
| `GOOGLE_CHAT_MENTION` | `agents`, `all`, or `none` |
| `EMAIL_WEBHOOK_URL` | Endpoint that receives email notification payloads |
| `EMAIL_WEBHOOK_TOKEN` | Optional bearer token for the email webhook |
| `NOTIFY_EMAILS` | Recipients for new-ticket email notifications |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | SMTP email settings |

See [docs/NOTIFICATIONS.md](docs/NOTIFICATIONS.md) for Google Chat and email setup details.

## Authentication modes

### Demo mode

`AUTH_MODE=demo` enables sample users and the sidebar user switcher. It is intended for local evaluation and the hosted sample-data demo.

### Proxy mode

`AUTH_MODE=proxy` is intended for deployment behind an HTTPS reverse proxy that authenticates users and passes trusted identity headers to QueueDesk. Agent and admin access is controlled with `AGENT_EMAILS` and `ADMIN_EMAILS`.

The proxy must remove client-supplied identity headers and set its own after authentication. QueueDesk should not be exposed directly to users in proxy mode. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for deployment and backup guidance.

## Docker

Run the local demo container with:

```bash
docker compose up --build
```

The included Compose configuration binds the demo to localhost. Review the environment settings before using Docker for an authenticated deployment.

## Vercel demo

The repository includes `api/index.js` and `vercel.json` for deploying the sample-data demo to Vercel. In that environment, QueueDesk stores SQLite data under `/tmp`, which is temporary and may reset when the function instance changes.

Use a persistent database volume and proxy mode for a real deployment.

## Tests

```bash
npm test
```

The smoke test starts QueueDesk with a temporary SQLite database and mock notification webhooks. It covers ticket creation, the unassigned bucket, self-assignment, status changes, internal-note privacy, resolution, requester closure, Google Chat mentions/threading, and email recipients.

## Project structure

```text
api/index.js            Vercel entrypoint
src/server.js           API, database, workflow, authentication, notifications
public/index.html       Application shell
public/styles.css       User interface styling
public/app.js           Browser application
test/smoke.test.js      End-to-end smoke test
docs/NOTIFICATIONS.md   Google Chat and email notification setup
docs/DEPLOYMENT.md      Deployment, authentication, and backup guidance
docs/RESEARCH.md        Design scope and workflow background
```

## Security notes

- Never commit `.env`, webhook URLs, SMTP passwords, or a production database.
- Treat Google Chat webhook URLs as secrets.
- Notification messages omit the full ticket description.
- Back up the SQLite database and test restores for persistent deployments.
- Use HTTPS and authenticated proxy mode for real users and ticket data.

## License

MIT. See [LICENSE](LICENSE).
