'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

test('regression fixes for validation, search, workflow, and static files', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queuedesk-regression-'));
  const port = await freePort();
  const app = spawn(process.execPath, ['src/server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      APP_BASE_URL: 'https://tickets.example.com',
      DATABASE_PATH: path.join(tempDir, 'tickets.db'),
      AUTH_MODE: 'demo',
      SEED_DEMO: 'true',
      AGENTS_JSON: '[{"email":"display-only@example.com","name":"Display Only"}]',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(() => {
    app.kill('SIGTERM');
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await waitForHealth(port);
  const base = `http://127.0.0.1:${port}`;

  async function request(pathname, { method = 'GET', cookie = '', body, rawBody, headers = {} } = {}) {
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: {
        Origin: base,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body || rawBody ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: rawBody ?? (body ? JSON.stringify(body) : undefined),
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, text, headers: response.headers };
  }

  async function session(email) {
    const result = await request('/api/session', { method: 'POST', body: { email } });
    assert.equal(result.status, 200, result.text);
    return result.headers.get('set-cookie').split(';')[0];
  }

  const requester = await session('requester@example.com');
  const agent = await session('agent1@example.com');

  const displayOnly = await request('/api/session', {
    method: 'POST',
    body: { email: 'display-only@example.com' },
  });
  assert.equal(displayOnly.status, 400, 'AGENTS_JSON alone must not grant agent access');

  const nullBody = await request('/api/tickets', {
    method: 'POST',
    cookie: requester,
    rawBody: 'null',
  });
  assert.equal(nullBody.status, 400);

  const malformedCookie = await request('/api/me', {
    cookie: 'queuedesk_demo_user=%E0%A4%A',
  });
  assert.equal(malformedCookie.status, 200);

  const wildcardSearch = await request('/api/tickets?view=all&q=%25', { cookie: agent });
  assert.equal(wildcardSearch.data.tickets.length, 0, 'search % must be literal');

  const nameSearch = await request('/api/tickets?view=all&q=Demo%20Requester', { cookie: agent });
  assert.ok(nameSearch.data.tickets.length > 0, 'search should match requester names');

  const invalidEnum = await request('/api/tickets', {
    method: 'POST',
    cookie: requester,
    body: {
      title: 'Invalid enum regression ticket',
      description: 'Invalid category and priority should be rejected.',
      category: 'bogus',
      priority: 'urgent',
    },
  });
  assert.equal(invalidEnum.status, 400);

  const created = await request('/api/tickets', {
    method: 'POST',
    cookie: requester,
    body: {
      title: 'Workflow regression ticket',
      description: 'Checking resolution and assignment edge cases.',
      category: 'software',
      priority: 'medium',
    },
  });
  assert.equal(created.status, 201, created.text);
  const ticketId = created.data.ticket.id;

  const shortResolution = await request(`/api/tickets/${ticketId}`, {
    method: 'PATCH',
    cookie: agent,
    body: { status: 'resolved', resolution: 'bad' },
  });
  assert.equal(shortResolution.status, 400, 'resolution under 5 characters must be rejected');

  const longResolution = await request(`/api/tickets/${ticketId}`, {
    method: 'PATCH',
    cookie: agent,
    body: { status: 'resolved', resolution: 'x'.repeat(2001) },
  });
  assert.equal(longResolution.status, 400, 'resolution over 2000 characters must be rejected');

  const resolved = await request(`/api/tickets/${ticketId}`, {
    method: 'PATCH',
    cookie: agent,
    body: { status: 'resolved', resolution: 'Fixed during regression test.' },
  });
  assert.equal(resolved.status, 200, resolved.text);

  const updatedResolution = await request(`/api/tickets/${ticketId}`, {
    method: 'PATCH',
    cookie: agent,
    body: { status: 'resolved', resolution: 'Updated resolution note.' },
  });
  assert.equal(updatedResolution.data.ticket.resolution, 'Updated resolution note.');

  const assignResolved = await request(`/api/tickets/${ticketId}/assign-to-me`, {
    method: 'POST',
    cookie: agent,
    body: {},
  });
  assert.equal(assignResolved.status, 409);

  const requesterComment = await request(`/api/tickets/${ticketId}/comments`, {
    method: 'POST',
    cookie: requester,
    body: { body: 'This is still happening after the fix.', internal: false },
  });
  assert.equal(requesterComment.status, 201, requesterComment.text);
  assert.equal(requesterComment.data.ticket.status, 'in_progress', 'requester comment should reopen a resolved ticket');

  const returned = await request(`/api/tickets/${ticketId}`, {
    method: 'PATCH',
    cookie: agent,
    body: { assigneeEmail: 'agent1@example.com', status: 'triaged' },
  });
  assert.equal(returned.status, 200, returned.text);
  const backToBucket = await request(`/api/tickets/${ticketId}`, {
    method: 'PATCH',
    cookie: agent,
    body: { assigneeEmail: null },
  });
  assert.equal(backToBucket.data.ticket.status, 'new', 'returning a triaged ticket to the bucket should reset it to New');
  assert.equal(backToBucket.data.ticket.assigneeEmail, null);

  const closed = await request(`/api/tickets/${ticketId}`, {
    method: 'PATCH',
    cookie: agent,
    body: { status: 'closed' },
  });
  assert.equal(closed.status, 200, closed.text);
  const closedComment = await request(`/api/tickets/${ticketId}/comments`, {
    method: 'POST',
    cookie: agent,
    body: { body: 'Comment after closure', internal: false },
  });
  assert.equal(closedComment.status, 409);

  const listResult = await request('/api/tickets?view=all', { cookie: agent });
  assert.equal(typeof listResult.data.total, 'number');
  assert.equal(listResult.data.truncated, false);

  const invalidView = await request('/api/tickets?view=bogus', { cookie: requester });
  assert.equal(invalidView.status, 400);

  const missingAsset = await request('/definitely-missing.js');
  assert.equal(missingAsset.status, 404);

  const postStatic = await request('/app.js', { method: 'POST', body: {} });
  assert.equal(postStatic.status, 405);

  const publicOrigin = await request('/api/tickets', {
    method: 'POST',
    cookie: requester,
    headers: { Origin: 'https://tickets.example.com' },
    body: {
      title: 'Public origin regression ticket',
      description: 'APP_BASE_URL origin should be accepted behind a proxy.',
      category: 'other',
      priority: 'low',
    },
  });
  assert.equal(publicOrigin.status, 201, publicOrigin.text);

  // Client-side regression guards for fixes that need a browser to exercise
  // fully; these pin the served markup/CSS/JS the fixes depend on.
  const index = await request('/');
  assert.match(index.text, /id="openCreateButton"[^>]*\bdisabled\b/, 'create button starts disabled until options load');
  assert.ok(
    index.text.indexOf('id="emptyState"') < index.text.indexOf('id="board"'),
    'empty state sits above the board so an empty board search is visible',
  );

  const styles = await request('/styles.css');
  assert.match(styles.text, /\.board-card \{[^}]*touch-action: pan-x pan-y/, 'board cards must let swipes scroll');
  assert.match(styles.text, /max-height: calc\(100dvh - 36px\)/, 'dialogs need the dvh max-height fallback');

  const appJs = await request('/app.js');
  assert.match(appJs.text, /5–2000 characters/, 'resolution prompt must hint the server length limits');
  assert.match(appJs.text, /Previous resolution/, 'reopened tickets must label the old resolution as previous');
});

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

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}
