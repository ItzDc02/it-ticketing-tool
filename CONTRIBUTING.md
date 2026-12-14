# Contributing

Thanks for helping improve QueueDesk.

## Local setup

Requirements: Node.js 24 or newer.

```bash
npm test
npm start
```

Open <http://localhost:3000> and use the demo user switcher.

## Guidelines

- Keep the core workflow simple: create, unassigned bucket, assign, work, resolve, close.
- Do not commit `.env`, databases, webhook URLs, SMTP credentials, or real ticket data.
- Add or update tests for workflow, permission, and notification changes.
- Prefer small, readable changes over new framework layers.
- Update the README or docs when behavior or configuration changes.
