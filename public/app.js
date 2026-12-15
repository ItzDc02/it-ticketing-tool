'use strict';

const state = {
  me: null,
  agents: [],
  options: { statuses: [], priorities: [], categories: [] },
  view: 'unassigned',
  tickets: [],
  selectedTicket: null,
  suppressTicketClickUntil: 0,
  refreshSequence: 0,
  ticketHistoryPushed: false,
  commentDraft: null,
};

const STATUS_TRANSITIONS = {
  new: ['triaged', 'in_progress', 'waiting', 'resolved', 'closed'],
  triaged: ['new', 'in_progress', 'waiting', 'resolved', 'closed'],
  in_progress: ['triaged', 'waiting', 'resolved', 'closed'],
  waiting: ['in_progress', 'resolved', 'closed'],
  resolved: ['closed', 'in_progress'],
  closed: ['in_progress'],
};

const viewCopy = {
  unassigned: ['IT queue', 'Unassigned bucket', 'Tickets waiting for an IT agent to pick them up.'],
  mine: ['My work', 'Assigned to me', 'Open tickets currently owned by you.'],
  'all-open': ['IT queue', 'All open tickets', 'Every ticket that still needs attention.'],
  'my-requests': ['Requests', 'My requests', 'Tickets you created and their current status.'],
  board: ['Workflow', 'Ticket board', 'Drag a ticket between columns to update its status.'],
  all: ['Archive', 'All tickets', 'Open, resolved, and closed tickets.'],
};

const els = Object.fromEntries([
  'openCreateButton', 'refreshButton', 'demoSwitcher', 'demoUserSelect', 'userAvatar', 'userName',
  'userEmail', 'userRole', 'viewEyebrow', 'viewTitle', 'viewSubtitle', 'notificationState',
  'statsSection', 'statUnassigned', 'statMine', 'statAllOpen', 'statOverdue', 'unassignedCount',
  'mineCount', 'allOpenCount', 'searchInput', 'statusFilter', 'priorityFilter', 'categoryFilter',
  'ticketList', 'board', 'emptyState', 'listNotice', 'clearFiltersButton', 'createDialog', 'createForm', 'createCategory',
  'ticketDialog', 'ticketDetail', 'toast',
].map((id) => [id, document.getElementById(id)]));

init().catch(showError);

async function init() {
  bindEvents();
  await loadMe();
  populateOptions();
  els.openCreateButton.disabled = false;
  if (!isAgent()) state.view = 'my-requests';
  updateViewChrome();
  await refresh();
  const ticketId = new URLSearchParams(location.search).get('ticket');
  if (ticketId) {
    try {
      await openTicket(Number(ticketId), { pushHistory: false });
    } catch (error) {
      history.replaceState(null, '', '/');
      showError(error);
    }
  }
}

function bindEvents() {
  document.querySelectorAll('[data-view]').forEach((button) => {
    button.addEventListener('click', async () => {
      state.view = button.dataset.view;
      updateViewChrome();
      await refresh().catch(showError);
    });
  });

  els.openCreateButton.addEventListener('click', () => els.createDialog.showModal());
  els.refreshButton.addEventListener('click', () => refresh().catch(showError));
  els.clearFiltersButton.addEventListener('click', () => {
    clearFilters();
    refresh().catch(showError);
  });
  els.createDialog.addEventListener('close', () => els.createForm.reset());
  [els.createForm.elements.title, els.createForm.elements.description].forEach((input) => {
    input.addEventListener('input', () => input.setCustomValidity(''));
  });

  document.querySelectorAll('[data-close-dialog]').forEach((button) => {
    button.addEventListener('click', () => button.closest('dialog').close());
  });

  els.createForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const titleInput = els.createForm.elements.title;
    const descriptionInput = els.createForm.elements.description;
    titleInput.setCustomValidity(titleInput.value.trim().length >= 8 ? '' : 'Title must be at least 8 characters.');
    descriptionInput.setCustomValidity(descriptionInput.value.trim().length >= 10 ? '' : 'Details must be at least 10 characters.');
    if (!els.createForm.reportValidity()) return;
    const submit = els.createForm.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const payload = Object.fromEntries(new FormData(els.createForm).entries());
      const { ticket } = await api('/api/tickets', { method: 'POST', body: payload });
      els.createForm.reset();
      els.createDialog.close();
      clearFilters();
      state.view = isAgent() ? 'unassigned' : 'my-requests';
      updateViewChrome();
      await refresh();
      showToast(`${ticket.key} created and placed in the unassigned bucket.`);
      await openTicket(ticket.id);
    } catch (error) {
      showError(error);
    } finally {
      submit.disabled = false;
    }
  });

  let searchTimer;
  els.searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => refresh().catch(showError), 250);
  });
  [els.statusFilter, els.priorityFilter, els.categoryFilter].forEach((select) => {
    select.addEventListener('change', () => refresh().catch(showError));
  });

  els.demoUserSelect.addEventListener('change', async () => {
    const previousEmail = state.me?.email;
    try {
      await api('/api/session', { method: 'POST', body: { email: els.demoUserSelect.value } });
      if (els.ticketDialog.open) els.ticketDialog.close();
      state.selectedTicket = null;
      state.commentDraft = null;
      state.ticketHistoryPushed = false;
      history.replaceState(null, '', '/');
      clearFilters();
      await loadMe();
      populateOptions();
      state.view = isAgent() ? 'unassigned' : 'my-requests';
      updateViewChrome();
      await refresh();
      showToast(`Now viewing as ${state.me.name}.`);
    } catch (error) {
      if (previousEmail) els.demoUserSelect.value = previousEmail;
      showError(error);
    }
  });

  els.ticketDialog.addEventListener('close', () => {
    moveToastToBody();
    state.commentDraft = null;
    // Esc and other native closes land here without going through the ×
    // handler. If opening pushed a history entry, step back over it (like ×)
    // instead of replaceState-ing it to '/', which would leave [/ , /] and
    // swallow the user's next Back press. Popstate-initiated closes arrive
    // with the flag already cleared and no ticket param, so they skip both
    // branches; direct-link opens never set the flag and just replace.
    const historyPushed = state.ticketHistoryPushed;
    state.ticketHistoryPushed = false;
    if (historyPushed) {
      history.back();
    } else if (new URLSearchParams(location.search).has('ticket')) {
      history.replaceState(null, '', '/');
    }
  });
  els.createDialog.addEventListener('close', moveToastToBody);

  window.addEventListener('popstate', async () => {
    const ticketId = new URLSearchParams(location.search).get('ticket');
    state.ticketHistoryPushed = false;
    if (ticketId) {
      try {
        await openTicket(Number(ticketId), { pushHistory: false });
        // We arrived on the pushed ticket entry (e.g. Forward after ×), so
        // closing should step back over it just like a fresh open.
        state.ticketHistoryPushed = true;
      } catch (error) {
        showError(error);
      }
    } else if (els.ticketDialog.open) {
      els.ticketDialog.close();
    }
  });
}

async function loadMe() {
  const data = await api('/api/me');
  state.me = data.user;
  state.agents = data.agents;
  state.options = data.options;

  els.userAvatar.textContent = initials(state.me.name);
  els.userName.textContent = state.me.name;
  els.userEmail.textContent = state.me.email;
  els.userRole.textContent = state.me.role;
  els.statsSection.hidden = !isAgent();

  const channels = [];
  if (data.notifications.googleChatConfigured) channels.push('Google Chat');
  if (data.notifications.emailConfigured) channels.push('email');
  els.notificationState.hidden = !isAgent();
  els.notificationState.textContent = channels.length
    ? `Pings: ${channels.join(' + ')}`
    : 'Pings not configured';

  if (data.authMode === 'demo') {
    els.demoSwitcher.hidden = false;
    els.demoUserSelect.innerHTML = data.demoUsers.map((user) => (
      `<option value="${escapeHtml(user.email)}" ${user.email === state.me.email ? 'selected' : ''}>${escapeHtml(user.name)} (${escapeHtml(user.role)})</option>`
    )).join('');
  } else {
    els.demoSwitcher.hidden = true;
  }
}

function populateOptions() {
  fillSelect(els.statusFilter, state.options.statuses, 'Any status');
  fillSelect(els.priorityFilter, state.options.priorities, 'Any priority');
  fillSelect(els.categoryFilter, state.options.categories, 'Any category');
  els.createCategory.innerHTML = state.options.categories.map((category) => (
    `<option value="${category}">${label(category)}</option>`
  )).join('');
  updateStatusFilterOptions();
}

// Open-only views can never contain resolved/closed tickets, so offering
// those statuses there only produces an impossible empty result.
function updateStatusFilterOptions() {
  const openOnly = ['unassigned', 'mine', 'all-open'].includes(state.view);
  [...els.statusFilter.options].forEach((option) => {
    if (['resolved', 'closed'].includes(option.value)) option.disabled = openOnly;
  });
  if (openOnly && ['resolved', 'closed'].includes(els.statusFilter.value)) {
    els.statusFilter.value = '';
  }
}

function fillSelect(select, values, firstLabel) {
  const current = select.value;
  select.innerHTML = `<option value="">${firstLabel}</option>` + values.map((value) => (
    `<option value="${value}">${label(value)}</option>`
  )).join('');
  select.value = current;
}

function clearFilters() {
  els.searchInput.value = '';
  els.statusFilter.value = '';
  els.priorityFilter.value = '';
  els.categoryFilter.value = '';
}

async function refresh() {
  const sequence = ++state.refreshSequence;
  const params = new URLSearchParams({ view: state.view === 'board' ? 'all' : state.view });
  if (els.statusFilter.value) params.set('status', els.statusFilter.value);
  if (els.priorityFilter.value) params.set('priority', els.priorityFilter.value);
  if (els.categoryFilter.value) params.set('category', els.categoryFilter.value);
  if (els.searchInput.value.trim()) params.set('q', els.searchInput.value.trim());

  els.refreshButton.disabled = true;
  try {
    const requests = [api(`/api/tickets?${params}`)];
    if (isAgent()) requests.push(api('/api/stats'));
    const [ticketResult, stats] = await Promise.all(requests);
    if (sequence !== state.refreshSequence) return;
    state.tickets = ticketResult.tickets;
    els.listNotice.hidden = !ticketResult.truncated;
    els.listNotice.textContent = ticketResult.truncated
      ? `Showing the first ${ticketResult.tickets.length} of ${ticketResult.total} matching tickets. Narrow the search or filters to see the rest.`
      : '';
    if (stats) renderStats(stats);
    renderTickets();

    if (els.ticketDialog.open && state.selectedTicket) {
      const { ticket } = await api(`/api/tickets/${state.selectedTicket.id}`);
      if (sequence !== state.refreshSequence) return;
      state.selectedTicket = ticket;
      renderTicketDetail(ticket);
    }
  } finally {
    if (sequence === state.refreshSequence) els.refreshButton.disabled = false;
  }
}

function renderStats(stats) {
  els.statUnassigned.textContent = stats.unassigned;
  els.statMine.textContent = stats.mine;
  els.statAllOpen.textContent = stats.allOpen;
  els.statOverdue.textContent = stats.overdue;
  els.unassignedCount.textContent = stats.unassigned;
  els.mineCount.textContent = stats.mine;
  els.allOpenCount.textContent = stats.allOpen;
}

function renderTickets() {
  const boardMode = state.view === 'board';
  els.ticketList.hidden = boardMode;
  els.board.hidden = !boardMode;
  els.emptyState.hidden = state.tickets.length > 0;

  if (boardMode) {
    els.board.innerHTML = state.options.statuses.map((status) => {
      const tickets = state.tickets.filter((ticket) => ticket.status === status);
      return `
        <section class="board-column" data-status="${status}" aria-label="${label(status)} column">
          <h2><span>${label(status)}</span><span>${tickets.length}</span></h2>
          <div class="board-cards">
            ${tickets.length ? tickets.map((ticket) => `
              <button
                class="board-card"
                type="button"
                data-ticket-id="${ticket.id}"
                data-status="${ticket.status}"
                aria-label="${ticket.key}: ${escapeHtml(ticket.title)}. Drag to another column to change status, or press Enter to open."
              >
                <span class="ticket-key">${ticket.key}</span>
                <strong>${escapeHtml(ticket.title)}</strong>
                <span>${label(ticket.priority)} · ${escapeHtml(ticket.assigneeName || 'Unassigned')}</span>
              </button>
            `).join('') : '<p class="board-empty">Drop tickets here</p>'}
          </div>
        </section>`;
    }).join('');
  } else {
    els.ticketList.innerHTML = state.tickets.map(ticketCard).join('');
  }

  document.querySelectorAll('[data-ticket-id]').forEach((card) => {
    card.addEventListener('click', () => {
      if (Date.now() < state.suppressTicketClickUntil) return;
      openTicket(Number(card.dataset.ticketId)).catch(showError);
    });
  });
}

let boardDragCandidate = null;

els.board.addEventListener('contextmenu', (event) => {
  if (event.target.closest('.board-card')) event.preventDefault();
});

els.board.addEventListener('pointerdown', (event) => {
  if (!isAgent() || event.button > 0 || boardDragCandidate) return;
  const card = event.target.closest('.board-card');
  if (!card) return;

  const ticket = state.tickets.find((item) => item.id === Number(card.dataset.ticketId));
  if (!ticket) return;

  boardDragCandidate = {
    ticket,
    card,
    pointerId: event.pointerId,
    pointerType: event.pointerType,
    startX: event.clientX,
    startY: event.clientY,
    offsetX: 0,
    offsetY: 0,
    active: false,
    dropStatus: null,
    ghost: null,
    timer: null,
  };

  if (event.pointerType === 'touch') {
    boardDragCandidate.timer = setTimeout(() => {
      if (boardDragCandidate?.ticket.id === ticket.id) {
        activateBoardDrag(boardDragCandidate.startX, boardDragCandidate.startY);
      }
    }, 280);
  }
});

document.addEventListener('pointermove', (event) => {
  const candidate = boardDragCandidate;
  if (!candidate || event.pointerId !== candidate.pointerId) return;

  const distance = Math.hypot(event.clientX - candidate.startX, event.clientY - candidate.startY);
  if (!candidate.active) {
    if (candidate.pointerType === 'touch') {
      if (distance > 12) cancelBoardDragCandidate();
      return;
    }
    if (distance < 8) return;
    activateBoardDrag(event.clientX, event.clientY);
  }

  if (!candidate.active) return;
  event.preventDefault();
  autoScrollBoard(event.clientX);
  positionBoardDragGhost(event.clientX, event.clientY);
  updateBoardDropTarget(event.clientX, event.clientY);
}, { passive: false });

document.addEventListener('pointerup', (event) => {
  const candidate = boardDragCandidate;
  if (!candidate || event.pointerId !== candidate.pointerId) return;

  const { ticket, dropStatus, active } = candidate;
  cleanupBoardDrag();
  boardDragCandidate = null;

  if (!active) return;
  state.suppressTicketClickUntil = Date.now() + 350;
  if (dropStatus && dropStatus !== ticket.status) {
    moveTicketToStatus(ticket, dropStatus).catch(showError);
  }
});

document.addEventListener('pointercancel', (event) => {
  if (!boardDragCandidate || event.pointerId !== boardDragCandidate.pointerId) return;
  cleanupBoardDrag();
  boardDragCandidate = null;
});

// Cards allow pan-x/pan-y so a swipe scrolls the board; once a long-press
// drag is active, stop the browser from taking the gesture over as a scroll
// (which would fire pointercancel and kill the drag).
document.addEventListener('touchmove', (event) => {
  if (boardDragCandidate?.active) event.preventDefault();
}, { passive: false });

window.addEventListener('blur', () => {
  if (!boardDragCandidate) return;
  cleanupBoardDrag();
  boardDragCandidate = null;
});

function autoScrollBoard(clientX) {
  const rect = els.board.getBoundingClientRect();
  const edge = 72;
  if (clientX < rect.left + edge) els.board.scrollLeft -= 18;
  else if (clientX > rect.right - edge) els.board.scrollLeft += 18;
}

function activateBoardDrag(clientX, clientY) {
  const candidate = boardDragCandidate;
  if (!candidate || candidate.active) return;

  clearTimeout(candidate.timer);
  candidate.active = true;

  const rect = candidate.card.getBoundingClientRect();
  candidate.offsetX = clientX - rect.left;
  candidate.offsetY = clientY - rect.top;
  candidate.card.classList.add('dragging');

  const ghost = candidate.card.cloneNode(true);
  ghost.classList.add('board-drag-ghost');
  ghost.style.width = `${rect.width}px`;
  document.body.appendChild(ghost);
  candidate.ghost = ghost;
  positionBoardDragGhost(clientX, clientY);

  document.querySelectorAll('.board-column').forEach((column) => {
    const status = column.dataset.status;
    column.classList.toggle('drop-allowed', canMoveTicket(candidate.ticket, status));
    column.classList.toggle('drop-blocked', status !== candidate.ticket.status && !canMoveTicket(candidate.ticket, status));
    column.classList.toggle('drop-current', status === candidate.ticket.status);
  });
  document.body.classList.add('board-dragging');
}

function positionBoardDragGhost(clientX, clientY) {
  const candidate = boardDragCandidate;
  if (!candidate?.ghost) return;
  candidate.ghost.style.left = `${clientX - candidate.offsetX}px`;
  candidate.ghost.style.top = `${clientY - candidate.offsetY}px`;
}

function updateBoardDropTarget(clientX, clientY) {
  const candidate = boardDragCandidate;
  if (!candidate?.active) return;

  const column = document.elementFromPoint(clientX, clientY)?.closest('.board-column');
  const status = column?.dataset.status || null;
  candidate.dropStatus = status && canMoveTicket(candidate.ticket, status) ? status : null;

  document.querySelectorAll('.board-column').forEach((item) => {
    item.classList.toggle('drag-over', item === column && item.dataset.status === candidate.dropStatus);
  });
}

function canMoveTicket(ticket, status) {
  return status !== ticket.status && (STATUS_TRANSITIONS[ticket.status] || []).includes(status);
}

function cancelBoardDragCandidate() {
  if (!boardDragCandidate) return;
  clearTimeout(boardDragCandidate.timer);
  boardDragCandidate = null;
}

function cleanupBoardDrag() {
  const candidate = boardDragCandidate;
  if (!candidate) return;
  clearTimeout(candidate.timer);
  candidate.card.classList.remove('dragging');
  candidate.ghost?.remove();
  document.body.classList.remove('board-dragging');
  document.querySelectorAll('.board-column').forEach((column) => {
    column.classList.remove('drag-over', 'drop-allowed', 'drop-blocked', 'drop-current');
  });
}

// The server requires a resolution note of 5-2000 characters (after
// trimming). Hint that up front and re-prompt with the entered text intact
// on an invalid length instead of losing it; Cancel returns null.
function promptResolution(initialValue = '') {
  let value = initialValue;
  let message = 'Resolution note for the requester (5–2000 characters):';
  while (true) {
    const entered = window.prompt(message, value);
    if (entered === null) return null;
    value = entered;
    const trimmed = entered.trim();
    if (trimmed.length >= 5 && trimmed.length <= 2000) return trimmed;
    message = 'Resolution note must be 5–2000 characters. Please edit it:';
  }
}

async function moveTicketToStatus(ticket, status) {
  let resolution;
  if (status === 'resolved') {
    resolution = promptResolution();
    if (resolution === null) return;
  }

  const previousStatus = ticket.status;
  ticket.status = status;
  renderTickets();

  try {
    const { ticket: updatedTicket } = await api(`/api/tickets/${ticket.id}`, {
      method: 'PATCH',
      body: { status, resolution },
    });
    state.tickets = state.tickets.map((item) => (item.id === updatedTicket.id ? updatedTicket : item));
    await refresh();
    document.querySelector(`.board-card[data-ticket-id="${updatedTicket.id}"]`)?.focus({ preventScroll: true });
    showToast(`${updatedTicket.key} moved to ${label(status)}.`);
  } catch (error) {
    ticket.status = previousStatus;
    renderTickets();
    throw error;
  }
}

function ticketCard(ticket) {
  return `
    <button class="ticket-card" type="button" data-ticket-id="${ticket.id}">
      <span>
        <span class="ticket-meta">
          <span class="ticket-key">${ticket.key}</span>
          <span class="pill ${ticket.priority}">${label(ticket.priority)}</span>
          <span class="pill status">${label(ticket.status)}</span>
          <span class="pill">${label(ticket.category)}</span>
          ${ticket.overdue ? '<span class="pill overdue">Overdue</span>' : ''}
        </span>
        <h2>${escapeHtml(ticket.title)}</h2>
        <p>${escapeHtml(ticket.description)}</p>
      </span>
      <span class="ticket-side">
        <span class="assignee ${ticket.assigneeEmail ? '' : 'unassigned'}">${escapeHtml(ticket.assigneeName || 'Unassigned')}</span>
        <span>Requester: ${escapeHtml(ticket.requesterName)}</span>
        <span>Created ${formatDate(ticket.createdAt)}</span>
        <span>Due ${formatDate(ticket.dueAt)}</span>
      </span>
    </button>`;
}

async function openTicket(id, { pushHistory = true } = {}) {
  const { ticket } = await api(`/api/tickets/${id}`);
  if (state.commentDraft && state.commentDraft.ticketId !== ticket.id) {
    state.commentDraft = null;
  }
  state.selectedTicket = ticket;
  renderTicketDetail(ticket);
  if (!els.ticketDialog.open) els.ticketDialog.showModal();
  const ticketUrl = `/?ticket=${ticket.id}`;
  if (pushHistory && `${location.pathname}${location.search}` !== ticketUrl) {
    history.pushState({ ticketId: ticket.id }, '', ticketUrl);
    state.ticketHistoryPushed = true;
  } else if (!pushHistory) {
    history.replaceState({ ticketId: ticket.id }, '', ticketUrl);
  }
}

function renderTicketDetail(ticket) {
  const previousScrollTop = els.ticketDialog.open ? els.ticketDialog.scrollTop : 0;
  const previousFocusId = els.ticketDetail.contains(document.activeElement)
    ? document.activeElement.id
    : '';
  const agent = isAgent();
  const commentDraft = state.commentDraft?.ticketId === ticket.id ? state.commentDraft : null;
  const assigneeOptions = [
    '<option value="">Unassigned bucket</option>',
    ...state.agents.map((agentUser) => `<option value="${escapeHtml(agentUser.email)}" ${agentUser.email === ticket.assigneeEmail ? 'selected' : ''}>${escapeHtml(agentUser.name)}</option>`),
  ].join('');

  els.ticketDetail.innerHTML = `
    <div class="dialog-header">
      <div>
        <p class="eyebrow">${ticket.key} · ${label(ticket.category)}</p>
        <h2>${escapeHtml(ticket.title)}</h2>
      </div>
      <button class="icon-button" id="closeTicketButton" type="button" aria-label="Close">×</button>
    </div>

    <div class="detail-grid">
      <div>
        <div class="ticket-meta">
          <span class="pill ${ticket.priority}">${label(ticket.priority)} priority</span>
          <span class="pill status">${label(ticket.status)}</span>
          ${ticket.overdue ? '<span class="pill overdue">Overdue</span>' : ''}
        </div>
        <p class="detail-description">${escapeHtml(ticket.description)}</p>
        ${ticket.resolution ? `<div class="resolution-box"><strong>${['resolved', 'closed'].includes(ticket.status) ? 'Resolution' : 'Previous resolution'}</strong>${escapeHtml(ticket.resolution)}</div>` : ''}

        <h3 class="section-title">Comments</h3>
        <div>
          ${ticket.comments.length ? ticket.comments.map(commentHtml).join('') : '<p class="subtitle">No comments yet.</p>'}
        </div>

        ${ticket.status === 'closed'
          ? '<p class="form-note">This ticket is closed. Reopen it before adding another comment.</p>'
          : `<form class="comment-form" id="commentForm">
              <label>
                <span>Add a comment</span>
                <textarea name="body" required maxlength="5000" rows="4" placeholder="Update the requester or add working notes…">${commentDraft ? escapeHtml(commentDraft.body) : ''}</textarea>
              </label>
              ${!agent && ticket.status === 'resolved' ? '<p class="form-note">Adding a comment will reopen this ticket for IT.</p>' : ''}
              ${agent ? `<label class="checkbox-row"><input type="checkbox" name="internal" ${commentDraft?.internal ? 'checked' : ''}> Internal note — only IT agents can see this</label>` : ''}
              <div class="dialog-actions">
                <button class="primary-button" type="submit">Add comment</button>
              </div>
            </form>`}

        <h3 class="section-title">Activity</h3>
        <div class="activity-list">
          ${ticket.activity.map((entry) => `
            <div><span>${escapeHtml(entry.details || entry.action)} <strong>${escapeHtml(entry.actorName)}</strong></span><span>${formatDate(entry.createdAt)}</span></div>
          `).join('')}
        </div>
      </div>

      <aside class="detail-panel">
        ${agent && !['resolved', 'closed'].includes(ticket.status) && ticket.assigneeEmail !== state.me.email ? '<button class="primary-button" id="assignToMeButton" type="button">Assign to me</button>' : ''}
        ${agent ? `
          <label>Assignee
            <select id="assigneeSelect" ${['resolved', 'closed'].includes(ticket.status) ? 'disabled title="Reopen this ticket before changing its assignee"' : ''}>${assigneeOptions}</select>
          </label>
          <label>Status
            <select id="statusSelect">
              ${state.options.statuses.map((status) => `<option value="${status}" ${status === ticket.status ? 'selected' : ''} ${status !== ticket.status && !(STATUS_TRANSITIONS[ticket.status] || []).includes(status) ? 'disabled' : ''}>${label(status)}</option>`).join('')}
            </select>
          </label>
          <label>Priority
            <select id="prioritySelect">
              ${state.options.priorities.map((priority) => `<option value="${priority}" ${priority === ticket.priority ? 'selected' : ''}>${label(priority)}</option>`).join('')}
            </select>
          </label>
          <label>Category
            <select id="categorySelect">
              ${state.options.categories.map((category) => `<option value="${category}" ${category === ticket.category ? 'selected' : ''}>${label(category)}</option>`).join('')}
            </select>
          </label>
        ` : `
          <dl class="detail-facts">
            <div><dt>Status</dt><dd>${label(ticket.status)}</dd></div>
            <div><dt>Assignee</dt><dd>${escapeHtml(ticket.assigneeName || 'Waiting in the unassigned bucket')}</dd></div>
          </dl>
          ${ticket.status === 'resolved' ? '<button class="primary-button" id="closeResolvedButton" type="button">Confirm resolved and close</button><button class="secondary-button" id="reopenButton" type="button">Still broken — reopen</button>' : ''}
          ${ticket.status === 'closed' ? '<button class="secondary-button" id="reopenButton" type="button">Reopen ticket</button>' : ''}
        `}
        <dl class="detail-facts">
          <div><dt>Requester</dt><dd>${escapeHtml(ticket.requesterName)}<br>${escapeHtml(ticket.requesterEmail)}</dd></div>
          <div><dt>Created</dt><dd>${formatDate(ticket.createdAt)}</dd></div>
          <div><dt>Target due</dt><dd>${formatDate(ticket.dueAt)}</dd></div>
          <div><dt>Location</dt><dd>${escapeHtml(ticket.location || 'Not provided')}</dd></div>
          <div><dt>Device / asset</dt><dd>${escapeHtml(ticket.device || 'Not provided')}</dd></div>
        </dl>
      </aside>
    </div>`;

  if (els.ticketDialog.open) {
    els.ticketDialog.scrollTop = previousScrollTop;
    if (previousFocusId) document.getElementById(previousFocusId)?.focus({ preventScroll: true });
  }

  document.getElementById('closeTicketButton').addEventListener('click', () => {
    if (state.ticketHistoryPushed) {
      // Clear first so the close handler (or a stray Esc before popstate
      // lands) doesn't step back a second time.
      state.ticketHistoryPushed = false;
      history.back();
    } else {
      els.ticketDialog.close();
    }
  });

  document.getElementById('commentForm')?.addEventListener('input', (event) => {
    event.currentTarget.elements.body.setCustomValidity('');
    state.commentDraft = {
      ticketId: ticket.id,
      body: event.currentTarget.elements.body.value,
      internal: event.currentTarget.elements.internal?.checked || false,
    };
  });

  document.getElementById('commentForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const textarea = event.currentTarget.elements.body;
    textarea.setCustomValidity(textarea.value.trim() ? '' : 'Comment cannot be blank.');
    if (!event.currentTarget.reportValidity()) return;
    const submit = event.currentTarget.querySelector('[type="submit"]');
    if (submit.disabled) return;
    submit.disabled = true;
    const form = new FormData(event.currentTarget);
    try {
      const { ticket: updated } = await api(`/api/tickets/${ticket.id}/comments`, {
        method: 'POST',
        body: { body: form.get('body'), internal: form.get('internal') === 'on' },
      });
      state.commentDraft = null;
      state.selectedTicket = updated;
      renderTicketDetail(updated);
      await refresh();
      showToast('Comment added.');
    } catch (error) {
      showError(error);
    } finally {
      submit.disabled = false;
    }
  });

  if (agent) {
    document.getElementById('assignToMeButton')?.addEventListener('click', async () => {
      await mutateTicket(`/api/tickets/${ticket.id}/assign-to-me`, { method: 'POST', body: {} }, `${ticket.key} is now assigned to you.`);
    });
    document.getElementById('assigneeSelect').addEventListener('change', async (event) => {
      await mutateTicket(`/api/tickets/${ticket.id}`, {
        method: 'PATCH', body: { assigneeEmail: event.target.value || null },
      }, event.target.value ? 'Assignee updated.' : 'Ticket returned to the unassigned bucket.');
    });
    document.getElementById('statusSelect').addEventListener('change', async (event) => {
      const status = event.target.value;
      let resolution;
      if (status === 'resolved') {
        resolution = promptResolution(ticket.resolution || '');
        if (resolution === null) {
          event.target.value = ticket.status;
          return;
        }
      }
      await mutateTicket(`/api/tickets/${ticket.id}`, {
        method: 'PATCH', body: { status, resolution },
      }, `Status changed to ${label(status)}.`);
    });
    document.getElementById('prioritySelect').addEventListener('change', async (event) => {
      await mutateTicket(`/api/tickets/${ticket.id}`, {
        method: 'PATCH', body: { priority: event.target.value },
      }, 'Priority updated.');
    });
    document.getElementById('categorySelect').addEventListener('change', async (event) => {
      await mutateTicket(`/api/tickets/${ticket.id}`, {
        method: 'PATCH', body: { category: event.target.value },
      }, 'Category updated.');
    });
  } else {
    document.getElementById('closeResolvedButton')?.addEventListener('click', async () => {
      await mutateTicket(`/api/tickets/${ticket.id}`, { method: 'PATCH', body: { status: 'closed' } }, 'Ticket closed. Thanks for confirming.');
    });
    document.getElementById('reopenButton')?.addEventListener('click', async () => {
      await mutateTicket(`/api/tickets/${ticket.id}`, { method: 'PATCH', body: { status: 'in_progress' } }, 'Ticket reopened.');
    });
  }
}

async function mutateTicket(path, options, message) {
  const controls = [...els.ticketDetail.querySelectorAll('.detail-panel button, .detail-panel select')];
  controls.forEach((control) => { control.disabled = true; });
  try {
    const { ticket } = await api(path, options);
    state.selectedTicket = ticket;
    renderTicketDetail(ticket);
    await refresh();
    showToast(message);
  } catch (error) {
    showError(error);
    if (state.selectedTicket) renderTicketDetail(state.selectedTicket);
  }
}

function commentHtml(comment) {
  return `
    <article class="comment ${comment.internal ? 'internal' : ''}">
      <header>
        <strong>${escapeHtml(comment.authorName)}${comment.internal ? ' · Internal note' : ''}</strong>
        <span>${formatDate(comment.createdAt)}</span>
      </header>
      <p>${escapeHtml(comment.body)}</p>
    </article>`;
}

function updateViewChrome() {
  document.querySelectorAll('[data-view]').forEach((button) => {
    const active = button.dataset.view === state.view;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
    if (!isAgent() && ['unassigned', 'mine', 'all-open', 'board', 'all'].includes(button.dataset.view)) {
      button.hidden = true;
    } else {
      button.hidden = false;
    }
  });
  updateStatusFilterOptions();
  const [eyebrow, title, subtitle] = viewCopy[state.view];
  els.viewEyebrow.textContent = eyebrow;
  els.viewTitle.textContent = title;
  els.viewSubtitle.textContent = subtitle;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    method: options.method || 'GET',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed with HTTP ${response.status}`);
  return data;
}

function isAgent() {
  return state.me && ['agent', 'admin'].includes(state.me.role);
}

function label(value) {
  return String(value || '')
    .replaceAll('_', ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
    .replace(/\bVpn\b/g, 'VPN')
    .replace(/\bIt\b/g, 'IT');
}

function initials(name) {
  return String(name || '?').split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}),
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

let toastTimer;
function moveToastToBody() {
  if (els.toast.parentElement !== document.body) document.body.appendChild(els.toast);
}

function showToast(message, isError = false) {
  clearTimeout(toastTimer);
  const openDialog = document.querySelector('dialog[open]');
  if (openDialog && els.toast.parentElement !== openDialog) openDialog.appendChild(els.toast);
  if (!openDialog) moveToastToBody();
  els.toast.textContent = message;
  els.toast.classList.toggle('error', isError);
  els.toast.hidden = false;
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, 4500);
}

function showError(error) {
  console.error(error);
  showToast(error.message || 'Something went wrong.', true);
}
