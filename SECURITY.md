# Security policy

QueueDesk is a small internal tool. Treat ticket data, webhook URLs, SMTP credentials, and the SQLite database as sensitive.

## Reporting a vulnerability

Please do not open a public issue with exploit details, secrets, ticket data, or a live webhook URL. Contact the repository owner privately with:

- the affected version or commit;
- steps to reproduce;
- impact;
- any suggested fix.

## Deployment reminders

- Never expose `AUTH_MODE=demo` beyond localhost.
- In `AUTH_MODE=proxy`, only the SSO reverse proxy should be able to reach QueueDesk.
- The proxy must strip client-supplied identity headers and set trusted headers itself.
- Keep `.env`, webhook URLs, SMTP passwords, and database files out of Git.
- Back up and encrypt the SQLite database.
- Tell users not to place passwords, MFA codes, patient data, customer secrets, or other sensitive material in tickets.
