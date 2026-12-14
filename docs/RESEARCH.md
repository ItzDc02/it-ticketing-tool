# Research notes: what QueueDesk borrows from Jira

QueueDesk is not affiliated with Atlassian and does not copy Jira's interface or code. It adapts the service-desk concepts that matter for a small IT team.

## Jira concepts worth keeping

Atlassian describes a Jira workflow as statuses, transitions, assignees, and resolutions:

- **Status** says where the work is.
- **Transition** controls how it moves.
- **Assignee** names the responsible person.
- **Resolution** explains why the work finished.

QueueDesk uses that model directly:

| Concept | QueueDesk implementation |
| --- | --- |
| Issue | Ticket with a stable key such as `IT-1001` |
| Reporter | Requester name and email |
| Assignee | One configured IT agent, or null while unassigned |
| Priority | Critical, high, medium, low |
| Status | New, triaged, in progress, waiting, resolved, closed |
| Transition rules | Server-enforced allowed status changes |
| Resolution | Required note when an agent resolves a ticket |
| Comments | Public requester updates plus agent-only internal notes |
| History | Activity log for important changes |

## Jira Service Management concepts worth keeping

Jira Service Management is the closer reference for IT support. Its useful ideas are:

- a simple request portal for employees;
- request types/categories so IT can triage quickly;
- agent queues, including an unassigned queue;
- SLA targets for response and resolution;
- separation between requester view and agent workspace.

QueueDesk implements a focused version:

- employee create-ticket form;
- IT categories such as hardware, software, account access, network/VPN, and onboarding/offboarding;
- unassigned, mine, all-open, board, and archive queues;
- priority-based due targets;
- requester-only access to their own tickets;
- internal notes hidden from requesters.

## Concepts deliberately left out of v0.1

- Sprints, backlogs, epics, story points, and release planning
- Custom issue types and custom workflow builders
- Marketplace apps and complex permission schemes
- Gantt charts, budgets, and portfolio reporting
- A knowledge base and asset-management database
- Multi-project administration

Those features help large product organizations, but they slow down a small IT queue and increase the amount of software a team must secure and maintain.

## Build versus adopt

Open-source tools such as Plane and OpenProject are credible Jira alternatives for broader project management. They bring many more features, services, and operational choices.

QueueDesk is the opposite trade:

- one Node.js process;
- one SQLite database;
- no build step;
- a narrow IT-ticket workflow;
- Google Chat and email pings built in;
- code a small team can read and modify.

That trade is good when the requirement is only logging, assigning, and tracking IT issues. It is the wrong trade if the team needs software-delivery planning, complex approvals, asset management, or a mature ITSM suite on day one.

## Notification design

Google Chat incoming webhooks are one-way notifications into a specific space. That fits ticket pings well: QueueDesk posts a short message, mentions agents, links back to the ticket, and threads updates by ticket key. It does not try to turn Chat into the ticketing database.

Email remains useful for requester updates and for teams that do not watch Chat. QueueDesk therefore supports both channels and records delivery attempts without letting a notification failure block ticket creation.

## References

- Atlassian, “Building workflow awesome”: https://confluence.atlassian.com/jirasoftware/blog/2015/09/building-workflow-awesome
- Atlassian, Jira Service Management service desk overview: https://www.atlassian.com/software/jira/service-management/service-desk
- Google, “Build a Google Chat app as a webhook”: https://developers.google.com/workspace/chat/quickstart/webhooks
- Google, “Format messages” for Google Chat mentions: https://developers.google.com/workspace/chat/format-messages
