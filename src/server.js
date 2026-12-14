'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
loadDotEnv(path.join(ROOT, '.env'));

const isVercel = Boolean(process.env.VERCEL);
const vercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '127.0.0.1',
  baseUrl: (
    process.env.APP_BASE_URL
    || (vercelHost ? `https://${vercelHost}` : `http://localhost:${process.env.PORT || 3000}`)
  ).replace(/\/$/, ''),
  databasePath: process.env.DATABASE_PATH
    ? path.resolve(ROOT, process.env.DATABASE_PATH)
    : (isVercel ? '/tmp/queuedesk/tickets.db' : path.resolve(ROOT, './data/tickets.db')),
  authMode: (process.env.AUTH_MODE || 'demo').toLowerCase(),
  allowedDomains: splitList(process.env.ALLOWED_EMAIL_DOMAINS).map((domain) => domain.toLowerCase()),
  agentEmails: splitList(process.env.AGENT_EMAILS).map((email) => email.toLowerCase()),
  adminEmails: splitList(process.env.ADMIN_EMAILS).map((email) => email.toLowerCase()),
  googleChatWebhookUrl: process.env.GOOGLE_CHAT_WEBHOOK_URL || '',
  googleChatMention: (process.env.GOOGLE_CHAT_MENTION || 'agents').toLowerCase(),
  emailWebhookUrl: process.env.EMAIL_WEBHOOK_URL || '',
  emailWebhookToken: process.env.EMAIL_WEBHOOK_TOKEN || '',
  notifyEmails: splitList(process.env.NOTIFY_EMAILS).map((email) => email.toLowerCase()),
  seedDemo: process.env.SEED_DEMO !== 'false',
};

const STATUSES = ['new', 'triaged', 'in_progress', 'waiting', 'resolved', 'closed'];
const OPEN_STATUSES = ['new', 'triaged', 'in_progress', 'waiting'];
const PRIORITIES = ['critical', 'high', 'medium', 'low'];
const CATEGORIES = [
  'hardware',
  'software',
  'account_access',
  'network_vpn',
  'email_collaboration',
  'printer_peripheral',
  'onboarding_offboarding',
  'other',
];
const TRANSITIONS = {
  new: ['triaged', 'in_progress', 'waiting', 'resolved', 'closed'],
  triaged: ['new', 'in_progress', 'waiting', 'resolved', 'closed'],
  in_progress: ['triaged', 'waiting', 'resolved', 'closed'],
  waiting: ['in_progress', 'resolved', 'closed'],
  resolved: ['closed', 'in_progress'],
  closed: ['in_progress'],
};
const SLA_HOURS = { critical: 4, high: 8, medium: 24, low: 72 };

const demoUsers = [
  { email: 'requester@example.com', name: 'Demo Requester' },
  { email: 'agent1@example.com', name: 'IT Agent 1' },
  { email: 'agent2@example.com', name: 'IT Agent 2' },
  { email: 'admin@example.com', name: 'IT Admin' },
];

const agents = buildAgents();
fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
const db = new DatabaseSync(config.databasePath);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS counters (
    name TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    category TEXT NOT NULL,
    priority TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new',
    requester_email TEXT NOT NULL,
    requester_name TEXT NOT NULL,
    assignee_email TEXT,
    assignee_name TEXT,
    location TEXT,
    device TEXT,
    resolution TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    first_response_at TEXT,
    resolved_at TEXT,
    due_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    author_email TEXT NOT NULL,
    author_name TEXT NOT NULL,
    body TEXT NOT NULL,
    internal INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    actor_email TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    details TEXT,
    internal INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notification_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
    event TEXT NOT NULL,
    channel TEXT NOT NULL,
    recipient TEXT,
    status TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
  CREATE INDEX IF NOT EXISTS idx_tickets_assignee ON tickets(assignee_email);
  CREATE INDEX IF NOT EXISTS idx_tickets_requester ON tickets(requester_email);
  CREATE INDEX IF NOT EXISTS idx_comments_ticket ON comments(ticket_id);
  CREATE INDEX IF NOT EXISTS idx_activity_ticket ON activity(ticket_id);
`);

if (config.authMode === 'demo' && config.seedDemo) seedDemoTickets();

const rateBuckets = new Map();

const server = http.createServer(async (req, res) => {
  try {
    setSecurityHeaders(res);
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, service: 'it-ticketing-tool', authMode: config.authMode });
    }

    if (url.pathname.startsWith('/api/')) {
      return await handleApi(req, res, url);
    }

    return serveStatic(req, res, url.pathname);
  } catch (error) {
    if (!error.statusCode || error.statusCode >= 500) console.error(error);
    if (!res.headersSent) sendJson(res, error.statusCode || 500, { error: error.publicMessage || 'Something went wrong.' });
  }
});

if (require.main === module) {
  server.listen(config.port, config.host, () => {
    console.log(`QueueDesk listening on http://${config.host}:${config.port} (${config.authMode} auth)`);
    if (config.authMode === 'demo') {
      console.log('Demo mode is for local evaluation only. Do not expose it to a network.');
    }
  });
}

async function handleApi(req, res, url) {
  if (!['GET', 'HEAD'].includes(req.method)) assertSameOrigin(req);

  if (req.method === 'POST' && url.pathname === '/api/session') {
    if (config.authMode !== 'demo') throw httpError(403, 'Demo user switching is disabled.');
    const body = await readJson(req);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const user = demoUsers.find((candidate) => candidate.email === email)
      || agents.find((candidate) => candidate.email === email);
    if (!user) throw httpError(400, 'Unknown demo user.');
    const secureCookie = isVercel || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `queuedesk_demo_user=${encodeURIComponent(user.email)}; Path=/; HttpOnly; SameSite=Lax${secureCookie}`);
    return sendJson(res, 200, { user: publicUser(user) });
  }

  const user = authenticate(req);

  if (req.method === 'GET' && url.pathname === '/api/me') {
    return sendJson(res, 200, {
      user: publicUser(user),
      authMode: config.authMode,
      demoUsers: config.authMode === 'demo' ? allDemoUsers().map(publicUser) : [],
      agents: isAgent(user) ? agents : [],
      options: { statuses: STATUSES, priorities: PRIORITIES, categories: CATEGORIES },
      notifications: {
        googleChatConfigured: Boolean(config.googleChatWebhookUrl),
        emailConfigured: Boolean(config.emailWebhookUrl || process.env.SMTP_HOST),
      },
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/stats') {
    requireAgent(user);
    return sendJson(res, 200, getStats(user));
  }

  if (req.method === 'GET' && url.pathname === '/api/tickets') {
    return sendJson(res, 200, listTickets(user, url.searchParams));
  }

  if (req.method === 'POST' && url.pathname === '/api/tickets') {
    rateLimit(req, user, 'create-ticket', 30);
    const body = await readJson(req);
    const ticket = createTicket(user, body);
    await notify('ticket_created', ticket, user);
    return sendJson(res, 201, { ticket: getTicketForUser(user, ticket.id) });
  }

  if (req.method === 'POST' && url.pathname === '/api/notifications/test') {
    requireAgent(user);
    const sample = {
      id: null,
      key: 'IT-TEST',
      title: 'Notification test',
      category: 'other',
      priority: 'medium',
      status: 'new',
      requester_email: user.email,
      requester_name: user.name,
      assignee_email: null,
      assignee_name: null,
    };
    const results = await notify('notification_test', sample, user, { forceEmailTo: [user.email] });
    return sendJson(res, 200, { results });
  }

  const ticketMatch = url.pathname.match(/^\/api\/tickets\/(\d+)(?:\/(assign-to-me|comments))?$/);
  if (ticketMatch) {
    const ticketId = Number(ticketMatch[1]);
    const action = ticketMatch[2];

    if (req.method === 'GET' && !action) {
      return sendJson(res, 200, { ticket: getTicketForUser(user, ticketId) });
    }

    if (req.method === 'PATCH' && !action) {
      const body = await readJson(req);
      const before = getTicketRow(ticketId);
      assertCanView(user, before);
      const ticket = updateTicket(user, before, body);
      if (before.assignee_email !== ticket.assignee_email && ticket.assignee_email) {
        await notify('ticket_assigned', ticket, user);
      }
      if (before.status !== ticket.status) {
        await notify('ticket_status_changed', ticket, user, { previousStatus: before.status });
      }
      return sendJson(res, 200, { ticket: getTicketForUser(user, ticket.id) });
    }

    if (req.method === 'POST' && action === 'assign-to-me') {
      requireAgent(user);
      const before = getTicketRow(ticketId);
      const ticket = updateTicket(user, before, { assigneeEmail: user.email });
      if (before.assignee_email !== user.email) await notify('ticket_assigned', ticket, user);
      return sendJson(res, 200, { ticket: getTicketForUser(user, ticket.id) });
    }

    if (req.method === 'POST' && action === 'comments') {
      rateLimit(req, user, 'comment', 60);
      const body = await readJson(req);
      const ticket = getTicketRow(ticketId);
      assertCanView(user, ticket);
      const comment = addComment(user, ticket, body);
      if (!comment.internal) await notify('ticket_comment', getTicketRow(ticketId), user);
      if (comment.reopened) {
        await notify('ticket_status_changed', getTicketRow(ticketId), user, { previousStatus: 'resolved' });
      }
      return sendJson(res, 201, { ticket: getTicketForUser(user, ticketId) });
    }
  }

  throw httpError(404, 'API route not found.');
}

function createTicket(user, body) {
  const title = cleanText(body.title, 'Title', 8, 160);
  const description = cleanText(body.description, 'Description', 10, 5000);
  const category = enumValue(body.category, CATEGORIES, Object.hasOwn(body, 'category') ? null : 'other');
  if (!category) throw httpError(400, 'Invalid category.');
  const priority = enumValue(body.priority, PRIORITIES, Object.hasOwn(body, 'priority') ? null : 'medium');
  if (!priority) throw httpError(400, 'Invalid priority.');
  const location = optionalText(body.location, 120);
  const device = optionalText(body.device, 160);
  const now = new Date();
  const due = new Date(now.getTime() + SLA_HOURS[priority] * 60 * 60 * 1000);
  const key = nextTicketKey();

  const result = db.prepare(`
    INSERT INTO tickets (
      key, title, description, category, priority, status,
      requester_email, requester_name, location, device,
      created_at, updated_at, due_at
    ) VALUES (?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?)
  `).run(
    key, title, description, category, priority,
    user.email, user.name, location, device,
    now.toISOString(), now.toISOString(), due.toISOString(),
  );

  const ticket = getTicketRow(Number(result.lastInsertRowid));
  addActivity(ticket.id, user, 'created', `Ticket created in the unassigned bucket with ${priority} priority.`);
  return ticket;
}

function updateTicket(user, before, body) {
  const updates = {};
  const activity = [];

  if (Object.hasOwn(body, 'assigneeEmail')) {
    requireAgent(user);
    if (body.assigneeEmail !== null && typeof body.assigneeEmail !== 'string') {
      throw httpError(400, 'Assignee must be an email address or null.');
    }
    const assigneeEmail = body.assigneeEmail ? body.assigneeEmail.trim().toLowerCase() : null;
    const assignee = assigneeEmail ? agents.find((agent) => agent.email === assigneeEmail) : null;
    if (assigneeEmail && !assignee) throw httpError(400, 'That assignee is not a configured IT agent.');
    if (assigneeEmail !== before.assignee_email) {
      if (['resolved', 'closed'].includes(before.status)) {
        throw httpError(409, 'Reopen this ticket before changing its assignee.');
      }
      updates.assignee_email = assigneeEmail;
      updates.assignee_name = assignee ? assignee.name : null;
      activity.push(assignee ? `Assigned to ${assignee.name}.` : 'Returned to the unassigned bucket.');
      if (assignee && before.status === 'new' && !Object.hasOwn(body, 'status')) updates.status = 'triaged';
      if (!assignee && before.status === 'triaged' && !Object.hasOwn(body, 'status')) {
        updates.status = 'new';
        activity.push('Status changed from Triaged to New.');
      }
    }
  }

  if (Object.hasOwn(body, 'status')) {
    const status = enumValue(body.status, STATUSES, null);
    if (!status) throw httpError(400, 'Invalid status.');
    if (status !== before.status) {
      if (!TRANSITIONS[before.status].includes(status)) {
        throw httpError(409, `A ${label(before.status)} ticket cannot move directly to ${label(status)}.`);
      }
      if (!isAgent(user)) {
        const requesterAllowed = (before.status === 'resolved' && ['closed', 'in_progress'].includes(status))
          || (before.status === 'closed' && status === 'in_progress');
        if (!requesterAllowed) throw httpError(403, 'Only IT agents can change this ticket status.');
      }
      updates.status = status;
      activity.push(`Status changed from ${label(before.status)} to ${label(status)}.`);
      if (status === 'resolved') {
        const resolution = cleanText(body.resolution || before.resolution, 'Resolution', 5, 2000);
        updates.resolution = resolution;
        updates.resolved_at = new Date().toISOString();
      }
      if (status === 'in_progress' && ['resolved', 'closed'].includes(before.status)) {
        updates.resolved_at = null;
      }
    } else if (status === 'resolved' && Object.hasOwn(body, 'resolution')) {
      requireAgent(user);
      updates.resolution = cleanText(body.resolution, 'Resolution', 5, 2000);
      activity.push('Resolution note updated.');
    }
  }

  if (Object.hasOwn(body, 'priority')) {
    requireAgent(user);
    const priority = enumValue(body.priority, PRIORITIES, null);
    if (!priority) throw httpError(400, 'Invalid priority.');
    if (priority !== before.priority) {
      updates.priority = priority;
      updates.due_at = new Date(new Date(before.created_at).getTime() + SLA_HOURS[priority] * 3600000).toISOString();
      activity.push(`Priority changed from ${label(before.priority)} to ${label(priority)}.`);
    }
  }

  if (Object.hasOwn(body, 'category')) {
    requireAgent(user);
    const category = enumValue(body.category, CATEGORIES, null);
    if (!category) throw httpError(400, 'Invalid category.');
    if (category !== before.category) {
      updates.category = category;
      activity.push(`Category changed to ${label(category)}.`);
    }
  }

  if (Object.hasOwn(body, 'resolution') && !Object.hasOwn(body, 'status')) {
    requireAgent(user);
    const resolution = optionalText(body.resolution, 2000);
    if (resolution !== before.resolution) {
      updates.resolution = resolution;
      activity.push(resolution ? 'Resolution note updated.' : 'Resolution note cleared.');
    }
  }

  if (Object.keys(updates).length === 0) return before;

  if (isAgent(user) && !before.first_response_at && user.email !== before.requester_email) {
    updates.first_response_at = new Date().toISOString();
  }
  updates.updated_at = new Date().toISOString();

  const assignments = Object.keys(updates).map((column) => `${column} = ?`).join(', ');
  db.prepare(`UPDATE tickets SET ${assignments} WHERE id = ?`).run(...Object.values(updates), before.id);

  for (const details of activity) addActivity(before.id, user, 'updated', details);
  return getTicketRow(before.id);
}

function addComment(user, ticket, body) {
  const text = cleanText(body.body, 'Comment', 1, 5000);
  if (Object.hasOwn(body, 'internal') && typeof body.internal !== 'boolean') {
    throw httpError(400, 'Internal must be true or false.');
  }
  const internal = Boolean(body.internal);
  if (ticket.status === 'closed') {
    throw httpError(409, 'Reopen this ticket before adding a comment.');
  }
  if (internal) requireAgent(user);
  const now = new Date().toISOString();
  const result = db.prepare(`
    INSERT INTO comments (ticket_id, author_email, author_name, body, internal, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(ticket.id, user.email, user.name, text, internal ? 1 : 0, now);

  const reopened = ticket.status === 'resolved' && !internal && !isAgent(user);
  if (reopened) {
    db.prepare("UPDATE tickets SET status = 'in_progress', resolved_at = NULL, updated_at = ? WHERE id = ?")
      .run(now, ticket.id);
  } else if (isAgent(user) && !ticket.first_response_at && user.email !== ticket.requester_email) {
    db.prepare('UPDATE tickets SET first_response_at = ?, updated_at = ? WHERE id = ?').run(now, now, ticket.id);
  } else {
    db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(now, ticket.id);
  }
  addActivity(ticket.id, user, internal ? 'internal_note' : 'comment', internal ? 'Added an internal note.' : 'Added a comment.', internal);
  if (reopened) addActivity(ticket.id, user, 'updated', 'Status changed from Resolved to In Progress.');
  return {
    ...db.prepare('SELECT * FROM comments WHERE id = ?').get(Number(result.lastInsertRowid)),
    reopened,
  };
}

function listTickets(user, params) {
  const view = params.get('view') || (isAgent(user) ? 'unassigned' : 'my-requests');
  if (!['unassigned', 'mine', 'all-open', 'my-requests', 'all'].includes(view)) {
    throw httpError(400, 'Invalid ticket view.');
  }
  const clauses = [];
  const values = [];

  if (!isAgent(user)) {
    clauses.push('requester_email = ?');
    values.push(user.email);
  } else if (view === 'unassigned') {
    clauses.push('assignee_email IS NULL', `status IN (${OPEN_STATUSES.map(() => '?').join(',')})`);
    values.push(...OPEN_STATUSES);
  } else if (view === 'mine') {
    clauses.push('assignee_email = ?', `status IN (${OPEN_STATUSES.map(() => '?').join(',')})`);
    values.push(user.email, ...OPEN_STATUSES);
  } else if (view === 'all-open') {
    clauses.push(`status IN (${OPEN_STATUSES.map(() => '?').join(',')})`);
    values.push(...OPEN_STATUSES);
  } else if (view === 'my-requests') {
    clauses.push('requester_email = ?');
    values.push(user.email);
  }

  const status = params.get('status');
  if (status) {
    if (!STATUSES.includes(status)) throw httpError(400, 'Invalid status filter.');
    clauses.push('status = ?');
    values.push(status);
  }
  const priority = params.get('priority');
  if (priority) {
    if (!PRIORITIES.includes(priority)) throw httpError(400, 'Invalid priority filter.');
    clauses.push('priority = ?');
    values.push(priority);
  }
  const category = params.get('category');
  if (category) {
    if (!CATEGORIES.includes(category)) throw httpError(400, 'Invalid category filter.');
    clauses.push('category = ?');
    values.push(category);
  }
  const query = (params.get('q') || '').trim();
  if (query) {
    clauses.push(`(
      key LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\'
      OR requester_email LIKE ? ESCAPE '\\' OR requester_name LIKE ? ESCAPE '\\'
      OR assignee_email LIKE ? ESCAPE '\\' OR assignee_name LIKE ? ESCAPE '\\'
    )`);
    const escaped = query.replace(/[\\%_]/g, (character) => `\\${character}`);
    const like = `%${escaped}%`;
    values.push(like, like, like, like, like, like, like);
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS count FROM tickets ${where}`).get(...values).count;
  const rows = db.prepare(`
    SELECT * FROM tickets ${where}
    ORDER BY CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
             created_at ASC
    LIMIT 300
  `).all(...values);
  return { tickets: rows.map(mapTicket), total, truncated: total > rows.length };
}

function getTicketForUser(user, id) {
  const ticket = getTicketRow(id);
  assertCanView(user, ticket);
  const comments = db.prepare(`
    SELECT * FROM comments WHERE ticket_id = ? ${isAgent(user) ? '' : 'AND internal = 0'}
    ORDER BY created_at ASC, id ASC
  `).all(id).map((comment) => ({
    id: comment.id,
    authorEmail: comment.author_email,
    authorName: comment.author_name,
    body: comment.body,
    internal: Boolean(comment.internal),
    createdAt: comment.created_at,
  }));
  const activity = db.prepare(`
    SELECT * FROM activity WHERE ticket_id = ? ${isAgent(user) ? '' : 'AND internal = 0'}
    ORDER BY created_at ASC, id ASC
  `).all(id).map((entry) => ({
    id: entry.id,
    actorEmail: entry.actor_email,
    actorName: entry.actor_name,
    action: entry.action,
    details: entry.details,
    internal: Boolean(entry.internal),
    createdAt: entry.created_at,
  }));
  return { ...mapTicket(ticket), comments, activity };
}

function getStats(user) {
  const one = (sql, ...values) => db.prepare(sql).get(...values).count;
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  return {
    unassigned: one(`SELECT COUNT(*) AS count FROM tickets WHERE assignee_email IS NULL AND status IN (${OPEN_STATUSES.map(() => '?').join(',')})`, ...OPEN_STATUSES),
    mine: one(`SELECT COUNT(*) AS count FROM tickets WHERE assignee_email = ? AND status IN (${OPEN_STATUSES.map(() => '?').join(',')})`, user.email, ...OPEN_STATUSES),
    allOpen: one(`SELECT COUNT(*) AS count FROM tickets WHERE status IN (${OPEN_STATUSES.map(() => '?').join(',')})`, ...OPEN_STATUSES),
    criticalOpen: one(`SELECT COUNT(*) AS count FROM tickets WHERE priority = 'critical' AND status IN (${OPEN_STATUSES.map(() => '?').join(',')})`, ...OPEN_STATUSES),
    overdue: one(`SELECT COUNT(*) AS count FROM tickets WHERE due_at < ? AND status IN (${OPEN_STATUSES.map(() => '?').join(',')})`, new Date().toISOString(), ...OPEN_STATUSES),
    resolvedToday: one('SELECT COUNT(*) AS count FROM tickets WHERE resolved_at >= ?', startOfToday.toISOString()),
  };
}

async function notify(event, ticket, actor, extra = {}) {
  const jobs = [];
  if (config.googleChatWebhookUrl) jobs.push(sendGoogleChat(event, ticket, actor, extra));
  const recipients = extra.forceEmailTo || emailRecipients(event, ticket, actor);
  if ((config.emailWebhookUrl || process.env.SMTP_HOST) && recipients.length) {
    jobs.push(sendEmail(event, ticket, actor, recipients, extra));
  }
  const settled = await Promise.allSettled(jobs);
  return settled.map((result) => result.status === 'fulfilled'
    ? result.value
    : { channel: 'unknown', status: 'failed', error: String(result.reason?.message || result.reason) });
}

async function sendGoogleChat(event, ticket, actor, extra) {
  let url;
  try {
    url = new URL(config.googleChatWebhookUrl);
  } catch {
    recordNotification(ticket.id, event, 'google_chat', 'IT space', 'failed', 'Invalid Google Chat webhook URL.');
    return { channel: 'google_chat', status: 'failed', error: 'Invalid Google Chat webhook URL.' };
  }
  if (!url.searchParams.has('messageReplyOption')) {
    url.searchParams.set('messageReplyOption', 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD');
  }
  const mention = googleMention(event, ticket);
  const heading = {
    ticket_created: 'New IT ticket in the unassigned bucket',
    ticket_assigned: 'IT ticket assigned',
    ticket_status_changed: 'IT ticket status changed',
    ticket_comment: 'New comment on an IT ticket',
    notification_test: 'QueueDesk notification test',
  }[event] || 'IT ticket update';
  const link = ticket.id ? `${config.baseUrl}/?ticket=${ticket.id}` : config.baseUrl;
  const lines = [
    `${mention ? `${mention} ` : ''}*${heading}*`,
    `*${ticket.key}:* ${escapeChat(ticket.title)}`,
    `Priority: *${label(ticket.priority)}* · Category: ${label(ticket.category)} · Status: ${label(ticket.status)}`,
    `Requester: ${escapeChat(ticket.requester_name)} (${ticket.requester_email})`,
    ticket.assignee_email ? `Assignee: ${escapeChat(ticket.assignee_name || ticket.assignee_email)}` : 'Assignee: Unassigned',
    `Updated by: ${escapeChat(actor.name)}`,
    `<${link}|Open ticket>`,
  ];
  if (extra.previousStatus) lines.splice(3, 0, `Previous status: ${label(extra.previousStatus)}`);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({
        text: lines.join('\n'),
        thread: { threadKey: ticket.key },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Google Chat returned HTTP ${response.status}`);
    recordNotification(ticket.id, event, 'google_chat', 'IT space', 'sent');
    return { channel: 'google_chat', status: 'sent' };
  } catch (error) {
    recordNotification(ticket.id, event, 'google_chat', 'IT space', 'failed', error.message);
    return { channel: 'google_chat', status: 'failed', error: error.message };
  }
}

async function sendEmail(event, ticket, actor, recipients, extra) {
  const link = ticket.id ? `${config.baseUrl}/?ticket=${ticket.id}` : config.baseUrl;
  const subject = `[${ticket.key}] ${emailSubject(event, ticket)}`;
  const text = [
    emailSubject(event, ticket),
    '',
    `${ticket.key}: ${ticket.title}`,
    `Priority: ${label(ticket.priority)}`,
    `Category: ${label(ticket.category)}`,
    `Status: ${label(ticket.status)}`,
    `Requester: ${ticket.requester_name} <${ticket.requester_email}>`,
    `Assignee: ${ticket.assignee_name || 'Unassigned'}`,
    `Updated by: ${actor.name} <${actor.email}>`,
    extra.previousStatus ? `Previous status: ${label(extra.previousStatus)}` : null,
    '',
    `Open ticket: ${link}`,
  ].filter(Boolean).join('\n');

  try {
    if (config.emailWebhookUrl) {
      const response = await fetch(config.emailWebhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.emailWebhookToken ? { Authorization: `Bearer ${config.emailWebhookToken}` } : {}),
        },
        body: JSON.stringify({
          to: recipients,
          subject,
          text,
          event,
          ticket: {
            id: ticket.id,
            key: ticket.key,
            title: ticket.title,
            category: ticket.category,
            priority: ticket.priority,
            status: ticket.status,
            requesterEmail: ticket.requester_email,
            requesterName: ticket.requester_name,
            assigneeEmail: ticket.assignee_email,
            assigneeName: ticket.assignee_name,
            url: link,
          },
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`Email webhook returned HTTP ${response.status}`);
    } else {
      let nodemailer;
      try {
        nodemailer = require('nodemailer');
      } catch {
        throw new Error('SMTP is configured but nodemailer is not installed. Run npm install.');
      }
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: process.env.SMTP_SECURE === 'true',
        auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' } : undefined,
      });
      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: recipients.join(', '),
        subject,
        text,
      });
    }
    recordNotification(ticket.id, event, 'email', recipients.join(', '), 'sent');
    return { channel: 'email', status: 'sent', recipients };
  } catch (error) {
    recordNotification(ticket.id, event, 'email', recipients.join(', '), 'failed', error.message);
    return { channel: 'email', status: 'failed', error: error.message, recipients };
  }
}

function emailRecipients(event, ticket, actor) {
  let recipients = [];
  if (event === 'ticket_created') {
    recipients = config.notifyEmails.length ? config.notifyEmails : agents.map((agent) => agent.email);
  } else if (event === 'ticket_assigned') {
    recipients = [ticket.assignee_email];
  } else {
    recipients = [ticket.requester_email, ticket.assignee_email];
  }
  return [...new Set(recipients.filter(Boolean).map((email) => email.toLowerCase()))]
    .filter((email) => email !== actor.email.toLowerCase());
}

function googleMention(event, ticket) {
  if (event === 'ticket_assigned' && ticket.assignee_email) return `<users/${ticket.assignee_email}>`;
  if (event !== 'ticket_created' && event !== 'notification_test') {
    return ticket.assignee_email ? `<users/${ticket.assignee_email}>` : '';
  }
  if (config.googleChatMention === 'all') return '<users/all>';
  if (config.googleChatMention === 'agents') {
    return agents.map((agent) => `<users/${agent.email}>`).join(' ');
  }
  return '';
}

function authenticate(req) {
  if (config.authMode === 'demo') {
    const cookies = parseCookies(req.headers.cookie || '');
    const email = String(cookies.queuedesk_demo_user || 'requester@example.com').toLowerCase();
    const user = allDemoUsers().find((candidate) => candidate.email === email) || demoUsers[0];
    return { ...user, role: roleFor(user.email) };
  }

  if (config.authMode === 'proxy') {
    const email = String(
      req.headers['x-auth-request-email']
      || req.headers['x-forwarded-email']
      || req.headers['x-authenticated-email']
      || '',
    ).trim().toLowerCase();
    if (!email) throw httpError(401, 'No authenticated user was supplied by the SSO proxy.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(401, 'The SSO proxy supplied an invalid email address.');
    if (config.allowedDomains.length && !config.allowedDomains.includes(email.split('@').pop())) {
      throw httpError(403, 'This email domain is not allowed.');
    }
    const name = String(req.headers['x-auth-request-user'] || req.headers['x-forwarded-user'] || nameFromEmail(email));
    return { email, name, role: roleFor(email) };
  }

  throw httpError(500, `Unsupported AUTH_MODE: ${config.authMode}`);
}

function buildAgents() {
  const byEmail = new Map();
  const configuredEmails = new Set([...config.agentEmails, ...config.adminEmails]);
  if (config.authMode === 'demo') {
    for (const user of demoUsers.slice(1)) configuredEmails.add(user.email);
  }

  try {
    const parsed = JSON.parse(process.env.AGENTS_JSON || '[]');
    if (Array.isArray(parsed)) {
      for (const agent of parsed) {
        const email = String(agent?.email || '').trim().toLowerCase();
        // AGENTS_JSON supplies display names only. Access still comes from
        // AGENT_EMAILS / ADMIN_EMAILS (or the built-in demo users in demo mode).
        if (email && configuredEmails.has(email)) {
          byEmail.set(email, {
            email,
            name: String(agent.name || nameFromEmail(email)),
          });
        }
      }
    }
  } catch {
    console.warn('AGENTS_JSON is not valid JSON; ignoring it.');
  }

  for (const email of configuredEmails) {
    if (!byEmail.has(email)) {
      const demoUser = config.authMode === 'demo'
        ? demoUsers.find((user) => user.email === email)
        : null;
      byEmail.set(email, demoUser || { email, name: nameFromEmail(email) });
    }
  }
  return [...byEmail.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function allDemoUsers() {
  const byEmail = new Map(demoUsers.map((user) => [user.email, user]));
  for (const agent of agents) if (!byEmail.has(agent.email)) byEmail.set(agent.email, agent);
  return [...byEmail.values()];
}

function roleFor(email) {
  const normalized = String(email).toLowerCase();
  if (config.adminEmails.includes(normalized)) return 'admin';
  if (config.agentEmails.includes(normalized)) return 'agent';
  if (config.authMode === 'demo') {
    if (normalized === 'admin@example.com') return 'admin';
    if (demoUsers.slice(1).some((user) => user.email === normalized)) return 'agent';
  }
  return 'requester';
}

function isAgent(user) {
  return user.role === 'agent' || user.role === 'admin';
}

function requireAgent(user) {
  if (!isAgent(user)) throw httpError(403, 'Only IT agents can do that.');
}

function assertCanView(user, ticket) {
  if (!ticket) throw httpError(404, 'Ticket not found.');
  if (!isAgent(user) && ticket.requester_email !== user.email) throw httpError(404, 'Ticket not found.');
}

function getTicketRow(id) {
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
  if (!ticket) throw httpError(404, 'Ticket not found.');
  return ticket;
}

function mapTicket(ticket) {
  return {
    id: ticket.id,
    key: ticket.key,
    title: ticket.title,
    description: ticket.description,
    category: ticket.category,
    priority: ticket.priority,
    status: ticket.status,
    requesterEmail: ticket.requester_email,
    requesterName: ticket.requester_name,
    assigneeEmail: ticket.assignee_email,
    assigneeName: ticket.assignee_name,
    location: ticket.location,
    device: ticket.device,
    resolution: ticket.resolution,
    createdAt: ticket.created_at,
    updatedAt: ticket.updated_at,
    firstResponseAt: ticket.first_response_at,
    resolvedAt: ticket.resolved_at,
    dueAt: ticket.due_at,
    overdue: OPEN_STATUSES.includes(ticket.status) && new Date(ticket.due_at) < new Date(),
  };
}

function nextTicketKey() {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare("SELECT value FROM counters WHERE name = 'ticket'").get();
    const next = row ? row.value + 1 : 1001;
    db.prepare(`
      INSERT INTO counters (name, value) VALUES ('ticket', ?)
      ON CONFLICT(name) DO UPDATE SET value = excluded.value
    `).run(next);
    db.exec('COMMIT');
    return `IT-${next}`;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function addActivity(ticketId, actor, action, details, internal = false) {
  db.prepare(`
    INSERT INTO activity (ticket_id, actor_email, actor_name, action, details, internal, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(ticketId, actor.email, actor.name, action, details, internal ? 1 : 0, new Date().toISOString());
}

function recordNotification(ticketId, event, channel, recipient, status, error = null) {
  db.prepare(`
    INSERT INTO notification_attempts (ticket_id, event, channel, recipient, status, error, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(ticketId || null, event, channel, recipient, status, error, new Date().toISOString());
}

function seedDemoTickets() {
  const count = db.prepare('SELECT COUNT(*) AS count FROM tickets').get().count;
  if (count > 0) return;
  const requester = { email: 'requester@example.com', name: 'Demo Requester', role: 'requester' };
  const agent = { email: 'agent1@example.com', name: 'IT Agent 1', role: 'agent' };
  const samples = [
    {
      title: 'VPN disconnects every few minutes',
      description: 'The VPN connects successfully, then drops after roughly five minutes. This started after the laptop was restarted this morning.',
      category: 'network_vpn', priority: 'high', location: 'Home office', device: 'Windows laptop',
    },
    {
      title: 'New joiner needs laptop and accounts',
      description: 'A new employee starts next Monday and needs a laptop, Google Workspace account, VPN access, and standard software installed.',
      category: 'onboarding_offboarding', priority: 'medium', location: 'Noida office', device: 'New laptop',
    },
    {
      title: 'Printer shows paper jam but tray is clear',
      description: 'The office printer reports a paper jam even after checking the tray and rear cover. Nobody can print invoices.',
      category: 'printer_peripheral', priority: 'medium', location: 'Finance area', device: 'Office printer',
    },
    {
      title: 'Excel crashes when opening a large workbook',
      description: 'Excel closes without an error when opening the monthly operations workbook. Smaller files open normally.',
      category: 'software', priority: 'low', location: 'Desk 14', device: 'Windows laptop',
    },
  ];
  const created = samples.map((sample) => createTicket(requester, sample));
  updateTicket(agent, created[3], { assigneeEmail: agent.email, status: 'in_progress' });
}

function serveStatic(req, res, pathname) {
  if (!['GET', 'HEAD'].includes(req.method)) throw httpError(405, 'Method not allowed.');
  const requested = pathname === '/' ? '/index.html' : pathname;
  const publicDir = path.join(ROOT, 'public');
  const filePath = path.normalize(path.join(publicDir, requested));
  if (filePath !== publicDir && !filePath.startsWith(`${publicDir}${path.sep}`)) {
    throw httpError(403, 'Forbidden.');
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    // Keep the single-page app fallback for extensionless routes, but return a
    // real 404 for missing assets so stale/broken deployments are visible.
    if (!path.extname(pathname)) return serveStatic(req, res, '/');
    throw httpError(404, 'File not found.');
  }
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
  };
  res.writeHead(200, {
    'Content-Type': types[path.extname(filePath)] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath).pipe(res);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) throw httpError(413, 'Request body is too large.');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, 'Request body must be valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'Request body must be a JSON object.');
  }
  return parsed;
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
}

function assertSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;

  const allowedHosts = new Set([req.headers.host].filter(Boolean));
  try {
    allowedHosts.add(new URL(config.baseUrl).host);
  } catch {
    // A malformed APP_BASE_URL should not make every request fail here.
  }
  if (config.authMode === 'proxy' || isVercel) {
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    if (forwardedHost) allowedHosts.add(forwardedHost);
  }

  try {
    if (!allowedHosts.has(new URL(origin).host)) {
      throw httpError(403, 'Cross-origin requests are not allowed.');
    }
  } catch (error) {
    if (error.statusCode) throw error;
    throw httpError(403, 'Invalid Origin header.');
  }
}

function rateLimit(req, user, action, limit) {
  const minute = Math.floor(Date.now() / 60000);
  const key = `${action}:${user.email}:${req.socket.remoteAddress}:${minute}`;
  const count = (rateBuckets.get(key) || 0) + 1;
  rateBuckets.set(key, count);
  if (rateBuckets.size > 10000) rateBuckets.clear();
  if (count > limit) throw httpError(429, 'Too many requests. Please wait a minute and try again.');
}

function publicUser(user) {
  return { email: user.email, name: user.name, role: user.role || roleFor(user.email) };
}

function cleanText(value, field, min, max) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw httpError(400, `${field} must be text.`);
  }
  const text = String(value || '').trim();
  if (text.length < min) throw httpError(400, `${field} must be at least ${min} characters.`);
  if (text.length > max) throw httpError(400, `${field} must be ${max} characters or fewer.`);
  return text;
}

function optionalText(value, max) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw httpError(400, 'A field must be text.');
  }
  const text = String(value || '').trim();
  if (!text) return null;
  if (text.length > max) throw httpError(400, `A field exceeds ${max} characters.`);
  return text;
}

function enumValue(value, allowed, fallback) {
  const normalized = String(value || '').trim().toLowerCase();
  return allowed.includes(normalized) ? normalized : fallback;
}

function label(value) {
  return String(value || '')
    .replaceAll('_', ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
    .replace(/\bVpn\b/g, 'VPN')
    .replace(/\bIt\b/g, 'IT');
}

function escapeChat(value) {
  return String(value || '').replaceAll('*', '').replaceAll('_', ' ').replaceAll('<', '').replaceAll('>', '');
}

function emailSubject(event, ticket) {
  return {
    ticket_created: `New unassigned IT ticket: ${ticket.title}`,
    ticket_assigned: `Assigned to ${ticket.assignee_name || ticket.assignee_email}: ${ticket.title}`,
    ticket_status_changed: `Status is now ${label(ticket.status)}: ${ticket.title}`,
    ticket_comment: `New comment: ${ticket.title}`,
    notification_test: 'QueueDesk notification test',
  }[event] || `Ticket update: ${ticket.title}`;
}

function splitList(value) {
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

function nameFromEmail(email) {
  return String(email).split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function parseCookies(header) {
  return Object.fromEntries(header.split(';').map((part) => {
    const index = part.indexOf('=');
    if (index === -1) return [part.trim(), ''];
    const rawValue = part.slice(index + 1).trim();
    let value = rawValue;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      // Ignore malformed cookie encoding instead of failing the request.
    }
    return [part.slice(0, index).trim(), value];
  }).filter(([key]) => key));
}

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index === -1) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function httpError(statusCode, publicMessage) {
  const error = new Error(publicMessage);
  error.statusCode = statusCode;
  error.publicMessage = publicMessage;
  return error;
}

module.exports = { server, db, config };
