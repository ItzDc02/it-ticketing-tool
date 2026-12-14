'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

test('ticket lifecycle, unassigned queue, assignment, privacy, and notifications', async (t) => {
  const notifications = [];
  const webhook = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    notifications.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await listen(webhook);
  const webhookPort = webhook.address().port;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queuedesk-test-'));
  const port = await freePort();
  const app = spawn(process.execPath, ['src/server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      APP_BASE_URL: `http://127.0.0.1:${port}`,
      DATABASE_PATH: path.join(tempDir, 'tickets.db'),
      AUTH_MODE: 'demo',
      SEED_DEMO: 'false',
      AGENT_EMAILS: 'agent1@example.com,agent2@example.com',
      ADMIN_EMAILS: 'admin@example.com',
      GOOGLE_CHAT_WEBHOOK_URL: `http://127.0.0.1:${webhookPort}/chat?key=test&token=secret`,
      GOOGLE_CHAT_MENTION: 'agents',
      EMAIL_WEBHOOK_URL: `http://127.0.0.1:${webhookPort}/email`,
      NOTIFY_EMAILS: 'agent1@example.com,agent2@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    app.kill('SIGTERM');
    await close(webhook);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await waitForHealth(port);

  const requester = client(port);
  await requester.post('/api/session', { email: 'requester@example.com' });
  const created = await requester.post('/api/tickets', {
    title: 'Laptop cannot connect to office Wi-Fi',
    description: 'The laptop sees the office network but fails after entering the correct credentials.',
    category: 'network_vpn',
    priority: 'high',
    location: 'Noida office',
    device: 'Windows laptop',
  });
  assert.equal(created.ticket.key, 'IT-1001');
  assert.equal(created.ticket.status, 'new');
  assert.equal(created.ticket.assigneeEmail, null);

  const agent = client(port);
  await agent.post('/api/session', { email: 'agent1@example.com' });
  const unassigned = await agent.get('/api/tickets?view=unassigned');
  assert.equal(unassigned.tickets.length, 1);
  assert.equal(unassigned.tickets[0].key, 'IT-1001');

  const assigned = await agent.post(`/api/tickets/${created.ticket.id}/assign-to-me`, {});
  assert.equal(assigned.ticket.assigneeEmail, 'agent1@example.com');
  assert.equal(assigned.ticket.status, 'triaged');

  const inProgress = await agent.patch(`/api/tickets/${created.ticket.id}`, { status: 'in_progress' });
  assert.equal(inProgress.ticket.status, 'in_progress');

  await agent.post(`/api/tickets/${created.ticket.id}/comments`, {
    body: 'Internal check: verify the device certificate before replying.',
    internal: true,
  });
  await agent.post(`/api/tickets/${created.ticket.id}/comments`, {
    body: 'I am checking the Wi-Fi certificate on your laptop.',
    internal: false,
  });

  const requesterView = await requester.get(`/api/tickets/${created.ticket.id}`);
  assert.equal(requesterView.ticket.comments.length, 1);
  assert.equal(requesterView.ticket.comments[0].internal, false);

  const resolved = await agent.patch(`/api/tickets/${created.ticket.id}`, {
    status: 'resolved',
    resolution: 'Renewed the expired device certificate and confirmed Wi-Fi reconnects automatically.',
  });
  assert.equal(resolved.ticket.status, 'resolved');
  assert.match(resolved.ticket.resolution, /certificate/);

  const closed = await requester.patch(`/api/tickets/${created.ticket.id}`, { status: 'closed' });
  assert.equal(closed.ticket.status, 'closed');

  const chatPings = notifications.filter((item) => item.url.startsWith('/chat'));
  const emailPings = notifications.filter((item) => item.url.startsWith('/email'));
  assert.ok(chatPings.length >= 3, 'expected Google Chat pings for create, assign, and updates');
  assert.match(chatPings[0].body.text, /<users\/agent1@example\.com>/);
  assert.match(chatPings[0].body.text, /IT-1001/);
  assert.equal(chatPings[0].body.thread.threadKey, 'IT-1001');
  assert.ok(emailPings.length >= 2, 'expected email pings');
  assert.deepEqual(emailPings[0].body.to, ['agent1@example.com', 'agent2@example.com']);
});

function client(port) {
  let cookie = '';
  async function request(method, pathname, body) {
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const data = await response.json();
    assert.equal(response.ok, true, JSON.stringify(data));
    return data;
  }
  return {
    get: (pathname) => request('GET', pathname),
    post: (pathname, body) => request('POST', pathname, body),
    patch: (pathname, body) => request('PATCH', pathname, body),
  };
}

async function waitForHealth(port) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return;
    } catch {
      // Server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Server did not become healthy in time.');
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function freePort() {
  const server = http.createServer();
  await listen(server);
  const { port } = server.address();
  await close(server);
  return port;
}
