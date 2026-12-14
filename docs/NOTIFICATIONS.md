# Google Chat and email notifications

QueueDesk can ping the IT team when:

- a new ticket enters the unassigned bucket;
- a ticket is assigned;
- a ticket status changes;
- a public comment is added.

Internal notes do not trigger notifications.

Notification text includes the ticket key, title, priority, category, status, requester, assignee, and a link back to QueueDesk. It intentionally does **not** include the full ticket description, which reduces the chance of sensitive details spreading into chat or email.

## Option 1: Google Chat space ping

This is the fastest setup for a Google Workspace team.

### Create the webhook

1. Create or choose a Google Chat space for IT tickets, for example `IT Tickets`.
2. Add every IT agent who should receive pings to that space.
3. Open Google Chat in a desktop browser. Webhooks cannot be configured from the mobile app.
4. Open the space, click the arrow beside the space title, and choose **Apps & integrations**.
5. Click **Add webhooks**.
6. Name it `QueueDesk` and save.
7. Open the webhook's menu and choose **Copy link**.

If **Add webhooks** is unavailable, a Google Workspace admin may need to allow incoming webhooks for the organization.

### Configure QueueDesk

Put the copied URL in `.env`:

```dotenv
APP_BASE_URL=https://tickets.example.com
AGENT_EMAILS=agent1@example.com,agent2@example.com
GOOGLE_CHAT_WEBHOOK_URL=https://chat.googleapis.com/v1/spaces/SPACE/messages?key=KEY&token=TOKEN
GOOGLE_CHAT_MENTION=agents
```

Mention modes:

| Value | Behavior |
| --- | --- |
| `agents` | Mentions each configured agent by email on a new ticket. Assignment and update pings mention the assignee. |
| `all` | Mentions everyone in the Chat space on a new ticket. Useful only for a small IT-only space. |
| `none` | Posts the message without mentions. |

QueueDesk uses the ticket key as the Google Chat thread key, so updates for `IT-1001` collect in one thread instead of scattering across the space.

### Protect the webhook URL

The URL contains a secret token. Anyone who has it can post into that space.

- Keep it only in `.env` or your deployment secret manager.
- Never commit it to GitHub.
- Rotate/recreate it if it leaks.
- Do not paste it into tickets, chat messages, screenshots, or issue reports.

## Option 2: Email through a webhook

Set:

```dotenv
EMAIL_WEBHOOK_URL=https://your-automation-endpoint.example/send-ticket-email
EMAIL_WEBHOOK_TOKEN=replace-with-a-long-random-secret
NOTIFY_EMAILS=agent1@example.com,agent2@example.com
```

QueueDesk sends a JSON `POST` like this:

```json
{
  "to": ["agent1@example.com", "agent2@example.com"],
  "subject": "[IT-1001] New unassigned IT ticket: VPN disconnects",
  "text": "New unassigned IT ticket...\n\nOpen ticket: https://tickets.example.com/?ticket=1",
  "event": "ticket_created",
  "ticket": {
    "id": 1,
    "key": "IT-1001",
    "title": "VPN disconnects",
    "priority": "high",
    "status": "new",
    "requesterEmail": "employee@example.com",
    "assigneeEmail": null
  }
}
```

If `EMAIL_WEBHOOK_TOKEN` is set, QueueDesk sends it as:

```http
Authorization: Bearer <token>
```

Your endpoint should verify that token before sending mail.

### Google Apps Script example

A small Apps Script web app can receive the JSON and send mail from a Google Workspace account. This is convenient for a pilot, but review your organization's Apps Script and data-handling policies before production use.

```javascript
const EXPECTED_TOKEN = 'replace-with-the-same-long-random-secret';

function doPost(e) {
  const auth = e.parameter.token || '';
  // Apps Script web apps do not reliably expose every request header.
  // For a pilot, append ?token=... to EMAIL_WEBHOOK_URL and check it here.
  if (auth !== EXPECTED_TOKEN) {
    return ContentService.createTextOutput('Forbidden');
  }

  const payload = JSON.parse(e.postData.contents);
  MailApp.sendEmail({
    to: payload.to.join(','),
    subject: payload.subject,
    body: payload.text,
    name: 'QueueDesk',
  });
  return ContentService.createTextOutput('OK');
}
```

Deploy it as a web app with access restricted as tightly as your Workspace allows. Because the token would be in the URL in this pilot pattern, treat the full `EMAIL_WEBHOOK_URL` as a secret and rotate it if exposed.

For a stronger production setup, prefer SMTP relay, a transactional email provider, or the Gmail API with a service account and domain-wide delegation approved by a Workspace super admin. Domain-wide delegation is powerful, so scope it narrowly to `gmail.send` and protect the service-account key like a password.

## Option 3: SMTP

Install dependencies, then configure:

```bash
npm install
```

```dotenv
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=helpdesk@example.com
SMTP_PASS=replace-me
SMTP_FROM=IT Helpdesk <helpdesk@example.com>
NOTIFY_EMAILS=agent1@example.com,agent2@example.com
```

Use port `465` with `SMTP_SECURE=true` only if your provider requires implicit TLS. For Google Workspace, an admin-approved SMTP relay or Gmail API setup is usually cleaner than storing a person's mailbox password or app password in a server environment file.

## Who gets email?

| Event | Recipients |
| --- | --- |
| New ticket | `NOTIFY_EMAILS`, or all configured agents if `NOTIFY_EMAILS` is empty |
| Assigned | The new assignee |
| Status changed | Requester and assignee, excluding the person who made the change |
| Public comment | Requester and assignee, excluding the commenter |

## Test notifications

Sign in as an agent and call:

```bash
curl -X POST http://localhost:3000/api/notifications/test
```

In demo mode, first choose an agent in the UI so the browser has the demo cookie, or use your browser's developer tools to call the endpoint. In production proxy mode, call it through the SSO-protected URL.

A failed Google Chat or email ping does not block ticket creation. QueueDesk records each attempt in the `notification_attempts` SQLite table with the channel, recipient, status, and error.
