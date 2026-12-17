'use strict';

(() => {
  const API = '/api/v1';
  const REFRESH_MS = 15000;
  const STORAGE_KEY = 'servora.dashboard';

  const $ = (id) => document.getElementById(id);

  const state = {
    token: null,
    restaurantId: null,
    restaurant: null,
    date: null,
    activeTab: 'reservations',
    selectedCallId: null,
    timer: null,
    orders: [],
    orderFilter: 'ALL',
    orderQuery: '',
    orderView: 'cards',
    expandedOrders: new Set(),
    // New-order alert: which orders this page has already seen, and which arrived since the last
    // time someone acknowledged the banner.
    alertDate: null,
    knownOrderIds: new Set(),
    freshOrders: new Set(),
    alertSound: false,
    messageFilter: 'ALL',
    noticeKind: 'DISPATCHED',
    insightDays: 7,
    reservationList: [],
    reservationView: 'list',
    tables: [],
    customerQuery: '',
    customerVip: false,
    selectedCustomerId: null,
    customerDirty: false,
    customerJustSaved: false,
    knownFinishedMessages: new Set(),
    finishedBaselineDone: false,
  };

  // --- orders: labels and the flow (the server enforces the same rules) ---
  // Each restaurant uses one of two flows (restaurants.order_flow):
  //   SIMPLE (default): New -> Done. For small kitchens where nobody taps "accepted" / "cooking".
  //   FULL: New -> Accepted -> Cooking -> Completed. For restaurants with a separate kitchen that
  //         wants every step tracked. Kept complete below so it can be switched on per restaurant.
  const ORDER_TONE = { PENDING: 'new', CONFIRMED: 'info', PREPARING: 'warn', COMPLETED: 'ok', CANCELLED: 'bad' };
  const ORDER_LABEL_FULL = { PENDING: 'New', CONFIRMED: 'Accepted', PREPARING: 'Cooking', COMPLETED: 'Completed', CANCELLED: 'Cancelled' };
  const ORDER_LABEL_SIMPLE = { PENDING: 'New', CONFIRMED: 'Accepted', PREPARING: 'Cooking', COMPLETED: 'Done', CANCELLED: 'Cancelled' };
  const ORDER_NEXT_FULL = {
    PENDING: { label: 'Accept order', to: 'CONFIRMED' },
    CONFIRMED: { label: 'Start cooking', to: 'PREPARING' },
    PREPARING: { label: 'Mark completed', to: 'COMPLETED' },
  };
  // In the simple flow every active order is finished in one tap (the server allows it from any
  // active status, so an order already moved on under the full flow can still be closed).
  const ORDER_NEXT_SIMPLE = {
    PENDING: { label: 'Mark done', to: 'COMPLETED' },
    CONFIRMED: { label: 'Mark done', to: 'COMPLETED' },
    PREPARING: { label: 'Mark done', to: 'COMPLETED' },
  };
  const ORDER_FILTERS_FULL = ['ALL', 'PENDING', 'CONFIRMED', 'PREPARING', 'COMPLETED', 'CANCELLED'];
  const ORDER_FILTERS_SIMPLE = ['ALL', 'PENDING', 'COMPLETED', 'CANCELLED'];
  const ORDER_ACTIVE = new Set(['PENDING', 'CONFIRMED', 'PREPARING']);
  const CARD_LINES_SHOWN = 3;
  const VIEW_KEY = 'servora.orderView';

  // --- session storage (cleared when the tab closes; the staff JWT is short-lived anyway) ---
  function saveAuth() {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ token: state.token, restaurantId: state.restaurantId }));
    } catch { /* storage unavailable: stay signed in for this page load only */ }
  }
  function loadAuth() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
      if (saved && saved.token && saved.restaurantId) {
        state.token = saved.token;
        state.restaurantId = saved.restaurantId;
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }
  function clearAuth() {
    try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  }

  // --- API ---
  class SessionExpired extends Error {}

  async function api(path, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    const res = await fetch(API + path, { ...options, headers });
    if (res.status === 401 && state.token) throw new SessionExpired();
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok || !body || body.success === false) {
      throw new Error((body && body.error && body.error.message) || `Request failed (${res.status})`);
    }
    return body;
  }

  // --- formatting ---
  function todayIn(timeZone) {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  }
  /** The restaurant's current local wall-clock time as 'YYYY-MM-DD HH:mm:ss', like stored bookings. */
  function nowLocal(timeZone) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(new Date());
    const get = (type) => parts.find((p) => p.type === type).value;
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
  }
  function formatTime(hhmmss) {
    const [h, m] = String(hhmmss).split(':').map(Number);
    const suffix = h >= 12 ? 'PM' : 'AM';
    return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${suffix}`;
  }
  function formatMoney(paisa) {
    return `Rs ${(paisa / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  }
  function formatDateTime(iso) {
    const opts = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
    if (state.restaurant && state.restaurant.timezone) opts.timeZone = state.restaurant.timezone;
    return new Intl.DateTimeFormat('en-US', opts).format(new Date(iso));
  }

  const STATUS_TONE = {
    CONFIRMED: 'ok', COMPLETED: 'ok', SUCCESS: 'ok',
    PENDING: 'warn', PREPARING: 'warn', ACTIVE: 'warn',
    CANCELLED: 'bad', NO_SHOW: 'bad', ABANDONED: 'bad', FAILURE: 'bad',
    READY: 'warn', SENDING: 'warn', SENT: 'ok', FAILED: 'bad',
  };

  // --- DOM helpers (all user/customer text goes through textContent, never innerHTML) ---
  function el(tag, { text, className, attrs } = {}, children = []) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (attrs) Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, v));
    children.forEach((child) => node.appendChild(child));
    return node;
  }
  function pill(status) {
    return el('span', { text: status, className: `pill pill-${STATUS_TONE[status] || 'neutral'}` });
  }
  function td(content, className) {
    const cell = el('td', { className });
    if (content instanceof Node) cell.appendChild(content);
    else cell.textContent = content === null || content === undefined || content === '' ? '–' : String(content);
    return cell;
  }
  function fillTable(tbodyId, emptyId, rows) {
    const tbody = $(tbodyId);
    tbody.replaceChildren(...rows);
    $(emptyId).hidden = rows.length > 0;
  }
  function showError(message) {
    const banner = $('app-error');
    banner.textContent = message || '';
    banner.hidden = !message;
  }

  // --- views ---
  function showLogin(message) {
    stopRefresh();
    $('app-view').hidden = true;
    $('login-view').hidden = false;
    $('login-error').textContent = message || '';
  }

  /**
   * The AI phone agent is on hold (docs/DECISIONS.md), so its tab and counter are hidden unless the
   * restaurant has switched it on (restaurants.ai_agent_enabled). Nothing is removed: the data and
   * endpoints are unchanged.
   */
  const aiAgentOn = () => Boolean(state.restaurant && state.restaurant.aiAgentEnabled);
  /** Confirmation calls are also on hold: until a restaurant asks for them, only texts are shown. */
  const callsOn = () => Boolean(state.restaurant && state.restaurant.confirmationCallEnabled);
  function applyFeatureFlags() {
    const calls = callsOn();
    $('messages-channel-th').hidden = !calls;
    $('messages-body-th').textContent = calls ? 'Message / call script' : 'Message';
    $('messages-note').textContent = state.restaurant && state.restaurant.autoSendEnabled
      ? 'Who each text is for and where it stands. Automatic sending is ON for this restaurant: due texts are handed to your n8n workflow within about a minute. Sent means n8n said it sent it; it cannot tell whether the phone received it. Failed texts show why. Quick notices from the Notify tab show as Sent once staff hand them off from their own phone.'
      : 'Who each text is for and where it stands. Automatic sending is OFF for this restaurant, so automatic texts stay pending and nothing is sent by itself. Quick notices from the Notify tab show as Sent once staff hand them off from their own phone.';
    const on = aiAgentOn();
    $('tab-calls-button').hidden = !on;
    $('stat-calls-card').hidden = !on;
    if (!on && state.activeTab === 'calls') document.querySelector('.tab[data-tab="reservations"]').click();
  }

  async function showApp() {
    $('login-view').hidden = true;
    $('app-view').hidden = false;
    const { restaurant } = await api(`/restaurants/${state.restaurantId}`);
    state.restaurant = restaurant;
    $('restaurant-name').textContent = restaurant.name;
    $('restaurant-meta').textContent = [restaurant.address, restaurant.phone].filter(Boolean).join(' · ');
    applyFeatureFlags();
    try { state.tables = (await api(`/restaurants/${state.restaurantId}/tables`)).tables; } catch (err) { if (err instanceof SessionExpired) throw err; state.tables = []; }
    if (!state.date) state.date = todayIn(restaurant.timezone);
    $('date-input').value = state.date;
    await refresh();
    startRefresh();
  }

  // --- data ---
  // --- status changes (staff only; the server checks every transition) ---
  // No success toast: in a busy service every tap would add one, and the card changing is the feedback.
  // A failed action still gets a toast, because staff need to know it did not happen.
  async function changeStatus(path, body, button) {
    if (button) button.disabled = true;
    try {
      await api(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined });
      showError('');
    } catch (err) {
      if (err instanceof SessionExpired) return signOut('Your session expired. Please sign in again.');
      showToast({ kind: 'error', icon: 'alert', title: 'Could not update', message: err.message, duration: 10000 });
    }
    await refresh();
  }

  function actionButton(label, className, onClick) {
    const button = el('button', { text: label, className, attrs: { type: 'button' } });
    button.addEventListener('click', () => onClick(button));
    return button;
  }


  function reservationActions(r) {
    const base = `/restaurants/${state.restaurantId}/reservations/${r.id}`;
    const buttons = [];
    if (r.status === 'PENDING') {
      buttons.push(actionButton('Confirm', 'btn-small', (b) => changeStatus(`${base}/status`, { status: 'CONFIRMED' }, b)));
    }
    if (r.status === 'CONFIRMED') {
      const started = `${r.date} ${r.time}` <= nowLocal(state.restaurant.timezone);
      buttons.push(actionButton('Completed', 'btn-small', (b) => changeStatus(`${base}/status`, { status: 'COMPLETED' }, b)));
      const noShow = actionButton('No-show', 'btn-small', (b) => changeStatus(`${base}/status`, { status: 'NO_SHOW' }, b));
      if (!started) {
        noShow.disabled = true;
        noShow.title = 'Available once the booking time has passed';
      }
      buttons.push(noShow);
    }
    return buttons.length ? el('div', { className: 'row-actions' }, buttons) : '';
  }

  async function loadReservations() {
    const { reservations } = await api(`/restaurants/${state.restaurantId}/reservations?date=${state.date}`);
    const rows = reservations.map((r) =>
      el('tr', {}, [
        td(formatTime(r.time)),
        td(r.customer.name),
        td(r.customer.phone),
        td(r.partySize, 'num'),
        td(r.tables.join(', ')),
        td(pill(r.status)),
        td(r.specialRequests, 'wrap'),
        td(reservationActions(r)),
      ])
    );
    fillTable('reservations-body', 'reservations-empty', rows);
    state.reservationList = reservations;
    renderTableBoard();
    const active = reservations.filter((r) => r.status !== 'CANCELLED' && r.status !== 'NO_SHOW');
    $('stat-reservations').textContent = active.length;
    $('stat-guests').textContent = active.reduce((sum, r) => sum + r.partySize, 0);
  }

  // --- table board: each table with the day's bookings, and whether it is booked right now ---
  // "Booked now" means a booking covers this moment on the clock. We do not know whether the guests
  // have actually arrived or left, so the board never says "occupied" or "seated".
  const toMinutes = (hhmmss) => Number(hhmmss.slice(0, 2)) * 60 + Number(hhmmss.slice(3, 5));
  const clockLabel = (minutes) => formatTime(`${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}:00`);
  const LIVE_BOOKING = new Set(['PENDING', 'CONFIRMED']);

  function tableState(bookings, isToday, nowMinutes) {
    const live = bookings.filter((b) => LIVE_BOOKING.has(b.status));
    if (isToday) {
      const current = live.find((b) => toMinutes(b.time) <= nowMinutes && nowMinutes < toMinutes(b.time) + b.durationMinutes);
      if (current) return { tone: 'warn', label: `Booked now, until ${clockLabel(toMinutes(current.time) + current.durationMinutes)}` };
      const next = live.find((b) => toMinutes(b.time) > nowMinutes);
      return next ? { tone: 'ok', label: `Free until ${formatTime(next.time)}` } : { tone: 'ok', label: 'Free' };
    }
    return live.length ? { tone: 'info', label: plural(live.length, 'booking', 'bookings') } : { tone: 'ok', label: 'Free' };
  }

  function boardCard(title, subtitle, bookings, stateInfo) {
    const rows = bookings.map((b) =>
      el('div', { className: `board-booking${LIVE_BOOKING.has(b.status) ? '' : ' board-booking-done'}` }, [
        el('span', { className: 'board-time', text: `${formatTime(b.time)}–${clockLabel(toMinutes(b.time) + b.durationMinutes)}` }),
        el('span', { className: 'board-who', text: `${b.customer.name || 'Guest'} · ${b.partySize}` }),
        pill(b.status),
      ])
    );
    return el('div', { className: 'board-card' }, [
      el('div', { className: 'order-head' }, [el('strong', { text: title }), el('span', { className: 'muted', text: subtitle })]),
      ...(stateInfo ? [el('span', { className: `pill pill-${stateInfo.tone} board-state`, text: stateInfo.label })] : []),
      ...(rows.length ? rows : [el('p', { className: 'muted', text: 'No bookings.' })]),
    ]);
  }

  function renderTableBoard() {
    const board = $('table-board');
    const showBoard = state.reservationView === 'board';
    board.hidden = !showBoard;
    $('reservations-table').hidden = showBoard;
    $('reservations-empty').hidden = showBoard || state.reservationList.length > 0;
    if (!showBoard) return;
    const tz = state.restaurant ? state.restaurant.timezone : 'Asia/Kathmandu';
    const isToday = state.date === todayIn(tz);
    const nowMinutes = toMinutes(nowLocal(tz).slice(11)) % 1440; // some browsers write midnight as 24:00
    const byTime = (a, b) => a.time.localeCompare(b.time);
    const shown = state.reservationList.filter((r) => r.status !== 'CANCELLED');
    const known = new Set(state.tables.map((t) => t.id));
    const cards = state.tables.map((t) => {
      const mine = shown.filter((r) => r.tableIds.includes(t.id)).sort(byTime);
      return boardCard(t.label, `seats ${t.capacity}`, mine, tableState(mine, isToday, nowMinutes));
    });
    // A booking on a table that is no longer active still has to be visible somewhere.
    const orphans = shown.filter((r) => r.tableIds.length === 0 || r.tableIds.some((id) => !known.has(id)));
    if (orphans.length) cards.push(boardCard('Other tables', 'not on the board', orphans.sort(byTime), null));
    board.replaceChildren(...(cards.length ? cards : [el('p', { className: 'empty', text: 'No tables set up yet.' })]));
  }

  function setReservationView(view) {
    state.reservationView = view;
    try { sessionStorage.setItem('servora.reservationView', view); } catch { /* ignore */ }
    $('resv-view-list').classList.toggle('active', view === 'list');
    $('resv-view-list').setAttribute('aria-pressed', String(view === 'list'));
    $('resv-view-board').classList.toggle('active', view === 'board');
    $('resv-view-board').setAttribute('aria-pressed', String(view === 'board'));
    renderTableBoard();
  }

  // --- messages: who has been sent an automated text, and who is still pending ---
  // "Pending" (stored as READY) means drafted and waiting to be sent. Today nothing sends or calls
  // anyone, so everything is pending; a status only moves on once a provider is connected.
  const MESSAGE_STATUS_LABEL = { READY: 'Pending', SENDING: 'Sending', SENT: 'Sent', FAILED: 'Failed', SUPERSEDED: 'Replaced' };
  const MESSAGE_FILTERS = [
    { key: 'ALL', label: 'All', statuses: 'READY,SENDING,SENT,FAILED', count: (c) => c.READY + c.SENDING + c.SENT + c.FAILED },
    { key: 'PENDING', label: 'Pending', statuses: 'READY,SENDING', count: (c) => c.READY + c.SENDING },
    { key: 'SENT', label: 'Sent', statuses: 'SENT', count: (c) => c.SENT },
    { key: 'FAILED', label: 'Failed', statuses: 'FAILED', count: (c) => c.FAILED },
    { key: 'REPLACED', label: 'Replaced', statuses: 'SUPERSEDED', count: (c) => c.SUPERSEDED },
  ];
  const MESSAGE_KIND_LABEL = { CONFIRMATION: 'Confirmation', REMINDER: 'Reminder', DISPATCHED: 'Order dispatched', DELAYED: 'Order delayed' };
  const VIA_LABEL = { SMS: 'text', WHATSAPP: 'WhatsApp', CALL: 'call', OTHER: 'another app' };
  const messagePill = (status) => el('span', { text: MESSAGE_STATUS_LABEL[status] || status, className: `pill pill-${STATUS_TONE[status] || 'neutral'}` });

  /** "Sent Dec 17, 5:47 PM", or "Sent by hand via WhatsApp, ..." for a quick notice. */
  function sentLine(m) {
    const when = formatDateTime(m.sentAt);
    return m.manual && m.sentVia ? `Sent by hand via ${VIA_LABEL[m.sentVia] || m.sentVia} · ${when}` : `Sent ${when}`;
  }

  /** The text or call script, plus the last provider error and attempt count once something has been tried. */
  function messageCell(m) {
    const parts = [el('div', { text: m.body })];
    if (m.attempts > 0) parts.push(el('div', { className: 'muted', text: `Attempts: ${m.attempts}` }));
    if (m.lastError) parts.push(el('div', { className: 'muted', text: `Last error: ${m.lastError}` }));
    return el('div', {}, parts);
  }

  function renderMessageFilters(counts) {
    const chips = MESSAGE_FILTERS.map((f) => {
      const chip = el(
        'button',
        { className: `chip${state.messageFilter === f.key ? ' active' : ''}`, attrs: { type: 'button', 'aria-pressed': String(state.messageFilter === f.key) } },
        [document.createTextNode(f.label), el('span', { text: f.count(counts), className: 'count' })]
      );
      chip.addEventListener('click', () => {
        state.messageFilter = f.key;
        loadMessages().catch((err) => showError(err.message));
      });
      return chip;
    });
    $('message-filters').replaceChildren(...chips);
  }

  async function loadMessages() {
    // With confirmation calls on hold, only texts are listed (any earlier call drafts stay stored but hidden).
    const channel = callsOn() ? '' : 'channel=SMS';
    const filter = MESSAGE_FILTERS.find((f) => f.key === state.messageFilter) || MESSAGE_FILTERS[0];
    const [{ counts, unseenFailed }, { messages }] = await Promise.all([
      api(`/restaurants/${state.restaurantId}/messages/counts${channel ? `?${channel}` : ''}`),
      api(`/restaurants/${state.restaurantId}/messages?status=${filter.statuses}${channel ? `&${channel}` : ''}`),
    ]);
    renderMessageFilters(counts);
    // Looking at the Failed list is what clears the red number: it counts failed texts nobody has
    // looked at yet, like an unread count, and comes back when a new text fails.
    let unseen = unseenFailed;
    if (unseen > 0 && state.messageFilter === 'FAILED' && state.activeTab === 'messages') {
      await api(`/restaurants/${state.restaurantId}/messages/acknowledge-failed${channel ? `?${channel}` : ''}`, { method: 'POST' });
      unseen = 0;
    }
    $('tab-messages-button').replaceChildren(
      document.createTextNode('Messages'),
      ...(unseen > 0 ? [el('span', { className: 'tab-badge', text: unseen, attrs: { 'aria-label': `${unseen} failed, not yet seen` } })] : [])
    );
    const rows = messages.map((m) =>
      el('tr', {}, [
        td(el('div', {}, [el('strong', { text: m.guestName || 'Guest' }), el('div', { className: 'muted', text: m.toPhone })])),
        td(m.manual ? el('span', { className: 'muted', text: 'Quick notice' }) : `${m.bookingDate} ${formatTime(m.bookingTime)} · ${m.partySize} ${m.partySize === 1 ? 'guest' : 'guests'}`),
        td(`${m.sendAt.slice(0, 10)} ${formatTime(m.sendAt.slice(11))}`),
        ...(callsOn() ? [td(m.channel === 'VOICE' ? 'Call' : 'Text')] : []),
        td(MESSAGE_KIND_LABEL[m.kind] || m.kind),
        td(el('div', {}, [messagePill(m.status), ...(m.sentAt ? [el('div', { className: 'muted', text: sentLine(m) })] : [])])),
        td(messageCell(m), 'wrap'),
      ])
    );
    fillTable('messages-body', 'messages-empty', rows);
    $('messages-empty').textContent = state.messageFilter === 'ALL' ? 'No messages yet.' : 'Nothing in this list.';
  }

  // --- search: one box across guests, bookings and orders (any date) ---
  let searchTimer = null;
  let searchSeq = 0;

  function closeSearch() {
    $('search-results').hidden = true;
    $('search-results').replaceChildren();
  }

  function goToDate(date) {
    if (!date) return;
    state.date = date;
    $('date-input').value = date;
  }

  function searchHit(title, detail, onPick) {
    const hit = el('button', { className: 'search-hit', attrs: { type: 'button' } }, [
      el('strong', { text: title }),
      el('span', { className: 'muted', text: detail }),
    ]);
    hit.addEventListener('click', () => {
      closeSearch();
      $('global-search').value = '';
      onPick();
    });
    return hit;
  }

  function showTab(name) { document.querySelector(`.tab[data-tab="${name}"]`).click(); }

  function renderSearch({ customers, reservations, orders }, query) {
    const box = $('search-results');
    const groups = [];
    const group = (title, hits) => { if (hits.length) groups.push(el('div', { className: 'search-group' }, [el('h4', { text: title }), ...hits])); };
    group('Guests', customers.map((c) =>
      searchHit(`${c.name || 'Guest'}${c.isVip ? ' ★' : ''}`, c.phone, () => { showTab('customers'); selectCustomer(c.id).catch((err) => showError(err.message)); })));
    group('Bookings', reservations.map((r) =>
      searchHit(`${r.customer.name || 'Guest'} · ${r.date} ${formatTime(r.time)}`, `${plural(r.partySize, 'guest', 'guests')} · ${r.status}`, () => { goToDate(r.date); showTab('reservations'); refresh(); })));
    group('Orders', orders.map((o) =>
      searchHit(`${o.orderNumber ? `#${o.orderNumber}` : 'Order'} · ${o.customer.name || 'Guest'}`, `${o.orderDate || ''} · ${formatMoney(o.totalCents)} · ${o.status}`, () => {
        goToDate(o.orderDate);
        showTab('orders');
        state.orderFilter = 'ALL';
        $('order-search').value = o.orderNumber ? `#${o.orderNumber}` : '';
        state.orderQuery = $('order-search').value;
        refresh();
      })));
    box.replaceChildren(...(groups.length ? groups : [el('p', { className: 'muted search-none', text: `Nothing found for "${query}".` })]));
    box.hidden = false;
  }

  async function runSearch() {
    const q = $('global-search').value.trim();
    if (!q) return closeSearch();
    // The same rule as the server: 2+ characters, or a number / "#12" for an order.
    if (q.length < 2 && !/^\d+$/.test(q)) return closeSearch();
    const mine = ++searchSeq;
    try {
      const results = await api(`/restaurants/${state.restaurantId}/search?q=${encodeURIComponent(q)}`);
      if (mine === searchSeq) renderSearch(results, q); // ignore an answer that a newer search has overtaken
    } catch (err) {
      if (err instanceof SessionExpired) return signOut('Your session expired. Please sign in again.');
      if (mine === searchSeq) {
        $('search-results').replaceChildren(el('p', { className: 'muted search-none', text: err.message }));
        $('search-results').hidden = false;
      }
    }
  }

  // --- insights: counts for the last day, week or month (no money: that stays in the restaurant's POS) ---
  const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const hourLabel = (h) => `${((h + 11) % 12) + 1} ${h >= 12 ? 'PM' : 'AM'}`;
  const percent = (value) => (value === null || value === undefined ? '–' : `${value}%`);

  function tile(label, value, hint) {
    return el('div', { className: 'stat' }, [
      el('span', { className: 'stat-label', text: label }),
      el('span', { className: 'stat-value', text: value }),
      ...(hint ? [el('span', { className: 'muted stat-hint', text: hint })] : []),
    ]);
  }

  /** Horizontal bars. The width is set through the style object (allowed by the page's CSP), never an inline attribute. */
  function barChart(container, rows, empty) {
    const max = Math.max(1, ...rows.map((r) => r.value));
    const nodes = rows.map((r) => {
      const fill = el('span', { className: 'bar-fill' });
      fill.style.setProperty('width', `${Math.round((r.value / max) * 100)}%`);
      return el('div', { className: 'bar-row' }, [
        el('span', { className: 'bar-label', text: r.label }),
        el('span', { className: 'bar-track' }, [fill]),
        el('span', { className: 'bar-value', text: r.value }),
      ]);
    });
    container.replaceChildren(...(nodes.length ? nodes : [el('p', { className: 'muted', text: empty })]));
  }

  async function loadInsights() {
    const { insights: i } = await api(`/restaurants/${state.restaurantId}/insights?days=${state.insightDays}`);
    $('insight-range-label').textContent = i.range.from === i.range.to ? i.range.to : `${i.range.from} to ${i.range.to}`;
    $('insight-tiles').replaceChildren(
      tile('Bookings', i.bookings.total, `${plural(i.bookings.guests, 'guest', 'guests')} expected`),
      tile('No-show rate', percent(i.bookings.noShowRate), 'of bookings with a result'),
      tile('Cancellations', percent(i.bookings.cancellationRate), 'of all bookings'),
      tile('Average party', i.bookings.averagePartySize === null ? '–' : i.bookings.averagePartySize),
      tile('New guests', i.newGuests),
      tile('Orders', i.orders.total, `${i.orders.byStatus.COMPLETED} done`),
      tile('Texts sent', i.messages.sent, `${i.messages.quickNoticesHandedOff} by hand`),
      tile('Texts waiting', i.messages.pending),
      tile('Texts failed', i.messages.failed)
    );
    barChart($('chart-hours'), i.busiestHours.map((h) => ({ label: hourLabel(h.hour), value: h.bookings })), 'No bookings in this range.');
    barChart($('chart-weekdays'), i.byWeekday.map((d) => ({ label: WEEKDAY_NAMES[d.weekday], value: d.bookings })), '');
    const statusLabel = { COMPLETED: 'Came', CONFIRMED: 'Confirmed', PENDING: 'Pending', NO_SHOW: 'No-show', CANCELLED: 'Cancelled' };
    barChart(
      $('chart-status'),
      Object.entries(statusLabel).map(([key, label]) => ({ label, value: i.bookings.byStatus[key] })),
      ''
    );
  }

  // --- customers: who the guests are, how often they come, VIP flag and a private note ---
  // Staff only (the server refuses an AI session). Everything shown is set with textContent.
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const lastSeen = (c) => [c.lastBookingDate, c.lastOrderDate].filter(Boolean).sort().pop() || null;

  function customerRow(c) {
    const stats = [plural(c.visits, 'visit', 'visits')];
    if (c.noShows) stats.push(plural(c.noShows, 'no-show', 'no-shows'));
    if (c.orders) stats.push(plural(c.orders, 'order', 'orders'));
    const seen = lastSeen(c);
    stats.push(seen ? `last ${seen}` : 'new');
    const row = el('button', { className: `customer-row${state.selectedCustomerId === c.id ? ' selected' : ''}`, attrs: { type: 'button' } }, [
      el('span', { className: 'customer-main' }, [
        el('strong', { text: c.name || 'Guest' }),
        ...(c.isVip ? [el('span', { className: 'vip-badge', text: 'VIP', attrs: { title: 'VIP' } })] : []),
        el('span', { className: 'muted', text: c.phone }),
      ]),
      el('span', { className: 'muted customer-stats', text: stats.join(' · ') }),
    ]);
    row.addEventListener('click', () => selectCustomer(c.id));
    return row;
  }

  async function loadCustomers() {
    const params = new URLSearchParams({ limit: '100' });
    if (state.customerQuery) params.set('q', state.customerQuery);
    if (state.customerVip) params.set('vip', 'true');
    const { customers } = await api(`/restaurants/${state.restaurantId}/customers?${params}`);
    $('customers-body').replaceChildren(...customers.map(customerRow));
    $('customers-empty').hidden = customers.length > 0;
    $('customers-empty').textContent = state.customerQuery || state.customerVip ? 'No guests match.' : 'No guests yet. They appear here after their first booking or order.';
    if (state.selectedCustomerId) await loadCustomerDetail();
  }

  async function selectCustomer(id) {
    state.selectedCustomerId = id;
    state.customerDirty = false;
    document.querySelectorAll('.customer-row').forEach((r) => r.classList.remove('selected'));
    await loadCustomerDetail();
    await loadCustomers();
  }

  async function loadCustomerDetail() {
    const panel = $('customer-detail');
    if (!state.selectedCustomerId) { panel.hidden = true; return; }
    // Don't redraw while there are unsaved edits: the 15-second refresh would wipe them.
    if (state.customerDirty && !panel.hidden) return;
    try {
      const data = await api(`/restaurants/${state.restaurantId}/customers/${state.selectedCustomerId}`);
      renderCustomerDetail(data);
    } catch (err) {
      if (err instanceof SessionExpired) throw err;
      state.selectedCustomerId = null;
      panel.hidden = true;
    }
  }

  function historyBlock(title, rows, empty) {
    return el('div', { className: 'history-block' }, [
      el('h4', { text: title }),
      ...(rows.length ? rows : [el('p', { className: 'muted', text: empty })]),
    ]);
  }

  function renderCustomerDetail({ customer: c, reservations, orders, messages }) {
    const panel = $('customer-detail');
    const nameInput = el('input', { className: 'detail-input', attrs: { type: 'text', maxlength: '80', 'aria-label': 'Name', placeholder: 'Name' } });
    nameInput.value = c.name || '';
    const vip = el('input', { attrs: { type: 'checkbox', id: 'customer-vip' } });
    vip.checked = c.isVip;
    const notes = el('textarea', { className: 'detail-notes', attrs: { maxlength: '500', rows: '3', 'aria-label': 'Private note', placeholder: 'Private note (allergies, favourite table, ...)' } });
    notes.value = c.notes || '';
    const status = el('span', { className: 'muted', text: state.customerJustSaved ? 'Saved' : '', attrs: { role: 'status' } });
    state.customerJustSaved = false;
    state.customerDirty = false;
    const markDirty = () => { state.customerDirty = true; status.textContent = ''; };
    nameInput.addEventListener('input', markDirty);
    notes.addEventListener('input', markDirty);
    vip.addEventListener('change', markDirty);
    const save = actionButton('Save', 'btn-action btn-small', async (button) => {
      button.disabled = true;
      status.textContent = '';
      try {
        await api(`/restaurants/${state.restaurantId}/customers/${c.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ isVip: vip.checked, notes: notes.value.trim(), name: nameInput.value.trim() }),
        });
        state.customerDirty = false;
        state.customerJustSaved = true;
        await loadCustomers();
      } catch (err) {
        if (err instanceof SessionExpired) return signOut('Your session expired. Please sign in again.');
        status.textContent = err.message;
      } finally {
        button.disabled = false;
      }
    });
    const notify = actionButton('Send a notice', 'btn-small', () => {
      document.querySelector('.tab[data-tab="notify"]').click();
      $('notify-phone').value = c.phone;
      $('notify-phone').focus();
    });
    const close = actionButton('Close', 'btn-link', () => { state.selectedCustomerId = null; state.customerDirty = false; panel.hidden = true; loadCustomers().catch(() => {}); });

    const reservationRows = reservations.map((r) =>
      el('div', { className: 'history-row' }, [
        el('span', { text: `${r.date} ${formatTime(r.time)} · ${plural(r.partySize, 'guest', 'guests')}${r.tables.length ? ` · ${r.tables.join(', ')}` : ''}` }),
        pill(r.status),
      ])
    );
    const orderRows = orders.map((o) =>
      el('div', { className: 'history-row' }, [
        el('span', { text: `${o.orderNumber ? `#${o.orderNumber}` : 'Order'} · ${o.orderDate || ''} · ${formatMoney(o.totalCents)}` }),
        orderPill(o.status),
      ])
    );
    const messageRows = messages.map((m) =>
      el('div', { className: 'history-row' }, [
        el('span', { text: `${MESSAGE_KIND_LABEL[m.kind] || m.kind}${m.manual && m.sentVia ? ` · by hand via ${VIA_LABEL[m.sentVia] || m.sentVia}` : ''}` }),
        messagePill(m.status),
      ])
    );

    panel.replaceChildren(
      el('div', { className: 'detail-head' }, [el('strong', { text: c.name || 'Guest' }), close]),
      el('div', { className: 'muted', text: c.phone }),
      el('div', { className: 'detail-stats' }, [
        el('span', { text: plural(c.visits, 'visit', 'visits') }),
        el('span', { text: plural(c.noShows, 'no-show', 'no-shows') }),
        el('span', { text: plural(c.cancellations, 'cancellation', 'cancellations') }),
        el('span', { text: plural(c.orders, 'order', 'orders') }),
      ]),
      nameInput,
      el('label', { className: 'detail-vip' }, [vip, document.createTextNode(' VIP guest')]),
      notes,
      el('div', { className: 'detail-actions' }, [save, notify, status]),
      historyBlock('Bookings', reservationRows, 'No bookings yet.'),
      historyBlock('Orders', orderRows, 'No orders yet.'),
      historyBlock('Messages', messageRows, 'Nothing sent yet.')
    );
    panel.hidden = false;
  }

  let customerSearchTimer = null;
  function onCustomerSearch() {
    clearTimeout(customerSearchTimer);
    customerSearchTimer = setTimeout(() => {
      state.customerQuery = $('customer-search').value.trim();
      loadCustomers().catch((err) => showError(err.message));
    }, 250);
  }

  // --- notify: quick notices that staff send by hand from the restaurant's own phone ---
  // The server writes the wording and keeps the record. Each button below is a plain link (sms:,
  // https://wa.me/..., tel:) so the phone opens its own app straight from the tap; that is also what
  // keeps phone browsers from blocking it. Tapping records "handed off". We can't see whether the
  // staff member pressed Send in the other app, so the record says what we know and no more.
  const waDigits = (phone) => phone.replace(/\D/g, '');
  function handoffLinks(m) {
    const text = encodeURIComponent(m.body);
    return [
      { via: 'SMS', label: 'Text', href: `sms:${m.toPhone}?&body=${text}` },
      { via: 'WHATSAPP', label: 'WhatsApp', href: `https://wa.me/${waDigits(m.toPhone)}?text=${text}`, external: true },
      { via: 'CALL', label: 'Call', href: `tel:${m.toPhone}` },
    ];
  }

  async function recordHandoff(id, via) {
    try {
      await api(`/restaurants/${state.restaurantId}/messages/${id}/mark-sent`, { method: 'POST', body: JSON.stringify({ via }) });
    } catch (err) {
      if (err instanceof SessionExpired) return signOut('Your session expired. Please sign in again.');
      showToast({ kind: 'error', icon: 'alert', title: 'Could not record it', message: err.message, duration: 10000 });
    }
    await refresh();
  }

  async function discardNotice(id, button) {
    button.disabled = true;
    try {
      await api(`/restaurants/${state.restaurantId}/messages/${id}/discard`, { method: 'POST' });
    } catch (err) {
      if (err instanceof SessionExpired) return signOut('Your session expired. Please sign in again.');
      showToast({ kind: 'error', icon: 'alert', title: 'Could not discard', message: err.message, duration: 10000 });
    }
    await refresh();
  }

  async function copyNotice(m, button) {
    try {
      await navigator.clipboard.writeText(m.body);
    } catch {
      showToast({ kind: 'error', icon: 'alert', title: 'Could not copy', message: 'This browser blocked copying. Select the text and copy it by hand.', duration: 10000 });
      return;
    }
    button.textContent = 'Copied';
    await recordHandoff(m.id, 'OTHER');
  }

  function noticeCard(m) {
    const links = handoffLinks(m).map((l) => {
      const a = el('a', { text: l.label, className: 'btn-action btn-small', attrs: { href: l.href } });
      if (l.external) { a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer'); }
      a.addEventListener('click', () => { recordHandoff(m.id, l.via); });
      return a;
    });
    const copy = actionButton('Copy', 'btn-small', (button) => copyNotice(m, button));
    const discard = actionButton('Discard', 'btn-link danger', (button) => discardNotice(m.id, button));
    return el('div', { className: 'notice-card' }, [
      el('div', { className: 'order-head' }, [
        el('strong', { text: m.guestName || m.toPhone }),
        el('span', { className: 'muted', text: m.guestName ? m.toPhone : MESSAGE_KIND_LABEL[m.kind] }),
      ]),
      el('p', { className: 'notice-body', text: m.body }),
      el('div', { className: 'order-actions' }, [...links, copy, discard]),
    ]);
  }

  async function loadNotices() {
    const { messages } = await api(`/restaurants/${state.restaurantId}/messages?manual=true&status=READY,SENT`);
    const waiting = messages.filter((m) => m.status === 'READY');
    const handedOff = messages.filter((m) => m.status === 'SENT').slice(0, 20);
    $('notice-ready').replaceChildren(...waiting.map(noticeCard));
    $('notice-ready-empty').hidden = waiting.length > 0;
    $('tab-notify-button').replaceChildren(
      document.createTextNode('Notify'),
      ...(waiting.length > 0 ? [el('span', { className: 'tab-badge tab-badge-soft', text: waiting.length, attrs: { 'aria-label': `${waiting.length} waiting to be sent` } })] : [])
    );
    $('notice-sent').replaceChildren(...handedOff.map(handoffItem));
    $('notice-sent-empty').hidden = handedOff.length > 0;
  }

  /** One handed-off message, as a block rather than a table row so it wraps on a phone. */
  function handoffItem(m) {
    const kind = MESSAGE_KIND_LABEL[m.kind] || m.kind;
    return el('div', { className: 'handoff-item' }, [
      el('div', { className: 'order-head' }, [el('strong', { text: m.guestName || m.toPhone }), el('span', { className: 'muted', text: sentLine(m) })]),
      el('div', { className: 'muted', text: m.guestName ? `${kind} · ${m.toPhone}` : kind }),
      el('p', { className: 'notice-body', text: m.body }),
    ]);
  }

  function setNoticeKind(kind) {
    state.noticeKind = kind;
    document.querySelectorAll('#notify-kind .seg').forEach((b) => {
      const on = b.dataset.kind === kind;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    $('notify-amount-field').hidden = kind !== 'DISPATCHED';
    $('notify-minutes-label').textContent = kind === 'DISPATCHED' ? 'Arrives in (minutes)' : 'Extra minutes needed';
  }

  function showNoticeError(message) {
    $('notify-error').textContent = message || '';
    $('notify-error').hidden = !message;
  }

  /**
   * The same phone rules the server applies (src/services/phoneNumber.js), so a mistake is caught
   * here before anything is sent. Without a country code a number is a Nepal number and may not
   * have more than 10 digits. The server checks again; this is only the quick, friendly version.
   * Returns a message, or '' when the number is fine.
   */
  function phoneProblem(value) {
    const stripped = String(value || '').replace(/[\s\-.()]/g, '');
    if (!stripped) return "Enter the customer's phone number.";
    if (!/^\+?\d+$/.test(stripped)) return 'Use digits only: enter a Nepal number like 9841234567, or a full number starting with +.';
    let digits;
    if (stripped.startsWith('+')) digits = stripped.slice(1);
    else if (stripped.startsWith('00')) digits = stripped.slice(2);
    else if (stripped.startsWith('977') && stripped.length > 10) digits = stripped;
    else {
      const n = stripped.length;
      if (n > 10) return `That is ${n} digits. Without +977 a Nepal number has at most 10 digits (like 9841234567). If it includes the country code, start it with +977.`;
      if (stripped.startsWith('9')) return /^9\d{9}$/.test(stripped) ? '' : `A Nepal mobile number has 10 digits (like 9841234567). This has ${n}.`;
      if (stripped.startsWith('0')) return /^0\d{7,9}$/.test(stripped) ? '' : 'A landline starts with 0 and has 8 to 10 digits in all (like 01-4123456).';
      return 'A Nepal number starts with 9 (mobile) or 0 (landline). For another country, start with + and the country code.';
    }
    if (digits.startsWith('977')) {
      let national = digits.slice(3);
      if (national.startsWith('0')) national = national.slice(1);
      return /^9\d{9}$/.test(national) || /^[1-9]\d{7}$/.test(national)
        ? ''
        : `After +977 a Nepal number has 10 digits (mobile) or 8 (landline, without the 0). This has ${national.length}.`;
    }
    return digits.startsWith('0') || digits.length < 8 || digits.length > 15
      ? 'A full international number has 8 to 15 digits after the +, and does not start with 0.'
      : '';
  }

  async function submitNotice(event) {
    event.preventDefault();
    showNoticeError('');
    try {
      const minutes = Number($('notify-minutes').value);
      const amountText = $('notify-amount').value.trim();
      const phoneIssue = phoneProblem($('notify-phone').value);
      if (phoneIssue) return showNoticeError(phoneIssue);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) return showNoticeError('Enter the minutes as a whole number from 1 to 240.');
      const amount = amountText ? Number(amountText) : undefined;
      if (amount !== undefined && (!Number.isInteger(amount) || amount < 1)) return showNoticeError('Enter the total as a whole number of rupees, or leave it empty.');

      const body = { phone: $('notify-phone').value.trim(), kind: state.noticeKind, minutes };
      const name = $('notify-name').value.trim();
      if (name) body.name = name;
      if (state.noticeKind === 'DISPATCHED' && amount !== undefined) body.amount = amount;

      await api(`/restaurants/${state.restaurantId}/messages/quick`, { method: 'POST', body: JSON.stringify(body) });
      $('notify-phone').value = '';
      $('notify-name').value = '';
      $('notify-amount').value = '';
      $('notify-phone').focus();
      await refresh();
    } catch (err) {
      // A session that ran out is handled like everywhere else; anything else is shown in the form
      // so the staff member can fix it and try again, never a silent failure.
      if (err instanceof SessionExpired) return signOut('Your session expired. Please sign in again.');
      showNoticeError(err && err.message ? err.message : 'Something went wrong. Please try again.');
    }
  }

  // --- printing: a kitchen ticket for one order, and the day's bookings on one sheet ---
  // Built from the data already on the page, shown only while the browser's print dialog is open
  // (the print stylesheet hides everything else). All text goes in through textContent.
  function printNode(node) {
    const area = $('print-area');
    area.replaceChildren(node);
    document.body.classList.add('printing');
    const done = () => {
      document.body.classList.remove('printing');
      area.replaceChildren();
    };
    window.addEventListener('afterprint', done, { once: true });
    try {
      window.print();
    } catch (err) {
      done();
      showToast({ kind: 'error', icon: 'alert', title: 'Could not print', message: 'This browser blocked printing.', duration: 8000 });
    }
  }

  function printTicket(o) {
    const lines = o.items.map((i) =>
      el('li', {}, [el('span', { className: 'ticket-qty', text: `${i.quantity}×` }), el('span', { text: i.name })])
    );
    printNode(
      el('div', { className: 'print-ticket' }, [
        el('div', { className: 'ticket-restaurant', text: state.restaurant ? state.restaurant.name : '' }),
        el('div', { className: 'ticket-number', text: `Order ${shortId(o)}` }),
        el('div', { text: formatDateTime(o.createdAt) }),
        ...(o.tables.length ? [el('div', { text: `Table ${o.tables.join(', ')}` })] : []),
        el('div', { className: 'ticket-who', text: [o.customer.name, o.customer.phone].filter(Boolean).join(' · ') }),
        el('ul', { className: 'ticket-lines' }, lines),
        el('div', { className: 'ticket-total', text: `Total ${formatMoney(o.totalCents)}` }),
      ])
    );
  }

  function printDaySheet() {
    const live = state.reservationList.filter((r) => r.status !== 'CANCELLED');
    const rows = live.map((r) =>
      el('tr', {}, [
        td(formatTime(r.time)),
        td(r.customer.name),
        td(r.customer.phone),
        td(r.partySize, 'num'),
        td(r.tables.join(', ')),
        td(r.specialRequests, 'wrap'),
        td(r.status),
      ])
    );
    const guests = live.reduce((sum, r) => sum + r.partySize, 0);
    printNode(
      el('div', { className: 'print-sheet' }, [
        el('h1', { text: `${state.restaurant ? state.restaurant.name : ''} · bookings for ${state.date}` }),
        el('p', { text: `${plural(live.length, 'booking', 'bookings')} · ${plural(guests, 'guest', 'guests')}` }),
        el('table', { className: 'data' }, [
          el('thead', {}, [el('tr', {}, ['Time', 'Name', 'Phone', 'Party', 'Tables', 'Notes', 'Status'].map((h) => el('th', { text: h })))]),
          el('tbody', {}, rows),
        ]),
        ...(rows.length ? [] : [el('p', { text: 'No bookings for this day.' })]),
      ])
    );
  }

  // --- orders ---
  // Staff say "order 12" over the phone: the number restarts every day (the list is filtered by date).
  // An order from before numbering existed falls back to the old short code.
  const shortId = (o) => (o.orderNumber ? `#${o.orderNumber}` : `#${o.id.slice(0, 6).toUpperCase()}`);
  const isFullFlow = () => Boolean(state.restaurant) && state.restaurant.orderFlow === 'FULL';
  const orderLabel = (status) => (isFullFlow() ? ORDER_LABEL_FULL : ORDER_LABEL_SIMPLE)[status] || status;
  const nextStep = (status) => (isFullFlow() ? ORDER_NEXT_FULL : ORDER_NEXT_SIMPLE)[status];
  const orderPill = (status) => el('span', { text: orderLabel(status), className: `pill pill-${ORDER_TONE[status] || 'neutral'}` });

  /** Active orders first, oldest at the top (the one waiting longest); finished ones after, newest first. */
  function sortOrders(list) {
    return [...list].sort((a, b) => {
      const aActive = ORDER_ACTIVE.has(a.status);
      const bActive = ORDER_ACTIVE.has(b.status);
      if (aActive !== bActive) return aActive ? -1 : 1;
      const diff = new Date(a.createdAt) - new Date(b.createdAt);
      return aActive ? diff : -diff;
    });
  }

  function matchesOrder(o, query) {
    if (!query) return true;
    const haystack = [o.customer.name, o.customer.phone, shortId(o), ...o.items.map((i) => i.name)].join(' ').toLowerCase();
    return haystack.includes(query);
  }


  function orderActions(o) {
    const base = `/restaurants/${state.restaurantId}/orders/${o.id}`;
    const nodes = [];
    const next = nextStep(o.status);
    if (next) nodes.push(actionButton(next.label, 'btn-action', (b) => changeStatus(`${base}/status`, { status: next.to }, b)));
    nodes.push(actionButton('Print', 'btn-link', () => printTicket(o)));
    if (o.status === 'PENDING' || o.status === 'CONFIRMED') {
      nodes.push(
        actionButton('Cancel', 'btn-link danger', (b) => {
          if (window.confirm(`Cancel this order for ${o.customer.name || 'this guest'}?`)) changeStatus(`${base}/cancel`, null, b);
        })
      );
    }
    return nodes;
  }

  function orderCard(o) {
    const expanded = state.expandedOrders.has(o.id);
    const lines = expanded ? o.items : o.items.slice(0, CARD_LINES_SHOWN);
    const meta = [formatDateTime(o.createdAt), o.tables.length ? `Table ${o.tables.join(', ')}` : null].filter(Boolean).join(' · ');
    const children = [
      el('div', { className: 'order-head' }, [el('strong', { text: o.customer.name || 'Guest' }), el('span', { text: shortId(o), className: 'muted' })]),
      el('div', { className: 'order-meta muted' }, [el('span', { text: meta }), el('span', { text: o.customer.phone })]),
      el(
        'ul',
        { className: 'order-lines' },
        lines.map((i) => el('li', {}, [el('span', { text: `${i.quantity}× ${i.name}` }), el('span', { text: formatMoney(i.lineTotalCents), className: 'price' })]))
      ),
    ];
    if (o.items.length > CARD_LINES_SHOWN) {
      children.push(
        actionButton(expanded ? 'Show less' : `See ${o.items.length - CARD_LINES_SHOWN} more`, 'btn-link', () => {
          if (expanded) state.expandedOrders.delete(o.id);
          else state.expandedOrders.add(o.id);
          renderOrders();
        })
      );
    }
    children.push(
      el('div', { className: 'order-foot' }, [
        el('span', { text: formatMoney(o.totalCents), className: 'order-total' }),
        orderPill(o.status),
      ]),
      el('div', { className: 'order-actions' }, orderActions(o))
    );
    const fresh = state.freshOrders.has(o.id) && o.status === 'PENDING';
    return el('article', { className: `order-card order-card-${ORDER_TONE[o.status] || 'neutral'}${fresh ? ' order-card-fresh' : ''}` }, children);
  }

  function orderRow(o) {
    return el('tr', {}, [
      td(shortId(o)),
      td(formatDateTime(o.createdAt)),
      td(o.customer.name),
      td(o.customer.phone),
      td(o.items.map((i) => `${i.quantity}× ${i.name}`).join(', '), 'wrap'),
      td(formatMoney(o.totalCents), 'num'),
      td(orderPill(o.status)),
      td(el('div', { className: 'row-actions' }, orderActions(o))),
    ]);
  }

  function renderOrderFilters() {
    const counts = { ALL: state.orders.length };
    state.orders.forEach((o) => { counts[o.status] = (counts[o.status] || 0) + 1; });
    // The steps the flow uses, plus any middle status that still has orders (flow switched mid-day),
    // always in the natural order.
    const used = isFullFlow() ? ORDER_FILTERS_FULL : ORDER_FILTERS_SIMPLE;
    const keys = ORDER_FILTERS_FULL.filter((key) => used.includes(key) || counts[key]);
    const chips = keys.map((key) => {
      const chip = el(
        'button',
        { className: `chip${state.orderFilter === key ? ' active' : ''}`, attrs: { type: 'button', 'aria-pressed': String(state.orderFilter === key) } },
        [document.createTextNode(key === 'ALL' ? 'All' : orderLabel(key)), el('span', { text: counts[key] || 0, className: 'count' })]
      );
      chip.addEventListener('click', () => {
        state.orderFilter = key;
        renderOrders();
      });
      return chip;
    });
    $('order-filters').replaceChildren(...chips);
  }

  function renderOrders() {
    renderOrderFilters();
    const query = state.orderQuery.trim().toLowerCase();
    const shown = sortOrders(state.orders).filter((o) => (state.orderFilter === 'ALL' || o.status === state.orderFilter) && matchesOrder(o, query));

    const cards = state.orderView === 'cards';
    $('orders-cards').hidden = !cards;
    $('orders-table').hidden = cards;
    $('view-cards').classList.toggle('active', cards);
    $('view-cards').setAttribute('aria-pressed', String(cards));
    $('view-table').classList.toggle('active', !cards);
    $('view-table').setAttribute('aria-pressed', String(!cards));

    $('orders-cards').replaceChildren(...(cards ? shown.map(orderCard) : []));
    $('orders-body').replaceChildren(...(cards ? [] : shown.map(orderRow)));
    const empty = $('orders-empty');
    empty.hidden = shown.length > 0;
    empty.textContent = state.orders.length === 0 ? 'No orders for this date yet.' : 'No orders match this filter.';
  }

  async function loadOrders() {
    const { orders } = await api(`/restaurants/${state.restaurantId}/orders?date=${state.date}`);
    state.orders = orders;
    detectNewOrders(orders);
    renderOrders();
    const active = orders.filter((o) => o.status !== 'CANCELLED');
    $('stat-orders').textContent = active.length;
    $('stat-revenue').textContent = formatMoney(active.reduce((sum, o) => sum + o.totalCents, 0));
  }

  // --- toast notifications (top right) ---
  // Static icons, built with createElementNS so no HTML string is ever parsed.
  const ICON_SHAPES = {
    check: [['path', { d: 'M22 11.08V12a10 10 0 1 1-5.93-9.14' }], ['polyline', { points: '22 4 12 14.01 9 11.01' }]],
    chat: [['path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }]],
    alert: [['circle', { cx: 12, cy: 12, r: 10 }], ['line', { x1: 12, y1: 8, x2: 12, y2: 12 }], ['line', { x1: 12, y1: 16, x2: 12.01, y2: 16 }]],
    bell: [['path', { d: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9' }], ['path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }]],
    x: [['line', { x1: 18, y1: 6, x2: 6, y2: 18 }], ['line', { x1: 6, y1: 6, x2: 18, y2: 18 }]],
  };
  function svgIcon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    (ICON_SHAPES[name] || []).forEach(([tag, attrs]) => {
      const shape = document.createElementNS(ns, tag);
      Object.entries(attrs).forEach(([k, v]) => shape.setAttribute(k, String(v)));
      svg.appendChild(shape);
    });
    return svg;
  }

  // A short stack: four on a computer, two on a phone, so toasts never take over the screen.
  const toastLimit = () => (window.matchMedia && window.matchMedia('(max-width: 760px)').matches ? 2 : 4);
  const REDUCED_MOTION = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function relativeTime(since) {
    const seconds = Math.max(0, Math.round((Date.now() - since) / 1000));
    if (seconds < 10) return 'just now';
    if (seconds < 60) return `${seconds} secs ago`;
    const minutes = Math.round(seconds / 60);
    return `${minutes} ${minutes === 1 ? 'min' : 'mins'} ago`;
  }

  /**
   * kind: success | info | new | warn | error. A toast slides in, shows how long ago it happened,
   * and goes away by itself after `duration` ms unless it is `sticky` (new orders and failures stay
   * until someone dismisses them). Hovering pauses the countdown. `onClick` runs when the card is
   * clicked; `onDismiss` runs once when it goes away for any reason.
   */
  function showToast({ kind = 'info', icon = 'chat', title, message, sticky = false, duration = 7000, onClick, onDismiss }) {
    const region = $('toasts');
    const created = Date.now();
    const timeEl = el('span', { className: 'toast-time', text: 'just now' });
    const close = el('button', { className: 'toast-close', attrs: { type: 'button', 'aria-label': 'Dismiss notification' } }, [svgIcon('x')]);
    const node = el('div', { className: `toast toast-${kind}${onClick ? ' clickable' : ''}`, attrs: { role: kind === 'error' ? 'alert' : 'status' } }, [
      el('span', { className: 'toast-icon' }, [svgIcon(icon)]),
      el('div', { className: 'toast-body' }, [
        el('div', { className: 'toast-head' }, [el('strong', { className: 'toast-title', text: title }), timeEl]),
        el('div', { className: 'toast-message', text: message || '' }),
      ]),
      close,
    ]);
    node._created = created;
    node._timeEl = timeEl;

    let timer = null;
    let remaining = duration;
    let startedAt = 0;
    let gone = false;
    const startTimer = () => {
      if (sticky || gone) return;
      startedAt = Date.now();
      timer = setTimeout(dismiss, remaining);
    };
    function dismiss() {
      if (gone) return;
      gone = true;
      clearTimeout(timer);
      node.classList.add('toast-leaving');
      setTimeout(() => node.remove(), REDUCED_MOTION ? 0 : 240);
      if (onDismiss) onDismiss();
    }

    if (!sticky) {
      node.style.setProperty('--toast-duration', `${duration}ms`);
      node.appendChild(el('span', { className: 'toast-progress' }));
      node.addEventListener('mouseenter', () => {
        clearTimeout(timer);
        remaining = Math.max(1500, remaining - (Date.now() - startedAt));
        node.classList.add('paused');
      });
      node.addEventListener('mouseleave', () => {
        node.classList.remove('paused');
        startTimer();
      });
    }
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      dismiss();
    });

    // On a phone, swiping a toast to the right dismisses it.
    let startX = null;
    let swiped = false;
    node.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'touch') startX = event.clientX;
    });
    node.addEventListener('pointermove', (event) => {
      if (startX === null) return;
      const dx = Math.max(0, event.clientX - startX);
      if (dx > 10) swiped = true;
      node.style.transform = `translateX(${dx}px)`;
      node.style.opacity = String(Math.max(0.3, 1 - dx / 220));
    });
    const endSwipe = (event) => {
      if (startX === null) return;
      const dx = event.clientX - startX;
      startX = null;
      if (dx > 70) {
        dismiss();
      } else {
        node.style.transform = '';
        node.style.opacity = '';
      }
    };
    node.addEventListener('pointerup', endSwipe);
    node.addEventListener('pointercancel', endSwipe);

    if (onClick) {
      node.addEventListener('click', () => {
        if (swiped) { swiped = false; return; }
        onClick();
        dismiss();
      });
    }

    region.appendChild(node);
    // Keep the stack short: the oldest toast makes way for a new one.
    // Toasts that are already sliding out do not count, and each pass really removes one from the
    // count (dismiss marks it as leaving straight away), so this always ends.
    const stillShown = () => [...region.children].filter((n) => !n.classList.contains('toast-leaving'));
    while (stillShown().length > toastLimit()) stillShown()[0].querySelector('.toast-close').click();
    startTimer();
    return { dismiss };
  }

  function updateToastTimes() {
    document.querySelectorAll('#toasts .toast').forEach((node) => {
      if (node._timeEl) node._timeEl.textContent = relativeTime(node._created);
    });
  }
  setInterval(updateToastTimes, 10000);

  // --- new-order alert ---
  // The page polls (see REFRESH_MS), so an alert can lag by up to one refresh. A browser may
  // throttle a tab that is hidden, so the dashboard is meant to stay open on a visible screen.
  const BASE_TITLE = document.title;
  const SOUND_KEY = 'servora.alertSound';
  let audioContext = null;

  function playChime() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioContext = audioContext || new Ctx();
      if (audioContext.state === 'suspended') audioContext.resume();
      const start = audioContext.currentTime;
      [[880, 0], [1175, 0.2]].forEach(([frequency, delay]) => {
        const oscillator = audioContext.createOscillator();
        const gain = audioContext.createGain();
        oscillator.type = 'sine';
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0.0001, start + delay);
        gain.gain.exponentialRampToValueAtTime(0.25, start + delay + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + delay + 0.18);
        oscillator.connect(gain);
        gain.connect(audioContext.destination);
        oscillator.start(start + delay);
        oscillator.stop(start + delay + 0.2);
      });
    } catch { /* sound is a convenience; never let it break the page */ }
  }

  /** The page title carries the number of new orders nobody has looked at yet. */
  function renderAlertTitle() {
    const count = state.freshOrders.size;
    document.title = count > 0 ? `(${count}) New order · ${BASE_TITLE}` : BASE_TITLE;
  }

  /** Someone has seen (or dismissed) the notification for these orders: stop highlighting their cards. */
  function acknowledgeOrders(ids) {
    ids.forEach((id) => state.freshOrders.delete(id));
    renderAlertTitle();
    renderOrders();
  }

  function orderSummary(o) {
    const items = o.items.map((i) => `${i.quantity}× ${i.name}`).join(', ');
    const short = items.length > 70 ? `${items.slice(0, 67)}…` : items;
    return `${o.customer.name || 'Guest'} · ${short} · ${formatMoney(o.totalCents)}`;
  }

  /** One persistent toast per new order (a single one if several arrive at once). */
  function announceNewOrders(arrivals) {
    const open = () => document.querySelector('.tab[data-tab="orders"]').click();
    if (arrivals.length <= 3) {
      arrivals.forEach((o) => {
        showToast({
          kind: 'new', icon: 'bell', title: 'New order', message: orderSummary(o), sticky: true,
          onClick: open, onDismiss: () => acknowledgeOrders([o.id]),
        });
      });
      return;
    }
    const ids = arrivals.map((o) => o.id);
    showToast({
      kind: 'new', icon: 'bell', title: `${arrivals.length} new orders`, sticky: true,
      message: arrivals.slice(0, 3).map((o) => o.customer.name || 'Guest').join(', ') + ', …',
      onClick: open, onDismiss: () => acknowledgeOrders(ids),
    });
  }

  /**
   * Called with each refresh of the selected date's orders. The first load for a date only records
   * what is already there (so opening the page never alerts), and only orders that arrive after
   * that, and are still New, count as new.
   */
  function detectNewOrders(orders) {
    if (state.alertDate !== state.date) {
      state.alertDate = state.date;
      state.knownOrderIds = new Set(orders.map((o) => o.id));
      state.freshOrders.clear();
      renderAlertTitle();
      return;
    }
    const arrivals = orders.filter((o) => !state.knownOrderIds.has(o.id) && o.status === 'PENDING');
    orders.forEach((o) => state.knownOrderIds.add(o.id));
    // An order that is no longer New (someone dealt with it) stops being "fresh".
    state.freshOrders.forEach((id) => {
      const order = orders.find((o) => o.id === id);
      if (!order || order.status !== 'PENDING') state.freshOrders.delete(id);
    });
    arrivals.forEach((o) => state.freshOrders.add(o.id));
    renderAlertTitle();
    if (arrivals.length > 0) {
      announceNewOrders(arrivals);
      if (state.alertSound) playChime();
    }
  }

  /**
   * Only FAILED texts (or calls) raise a notification: a sent text is the normal case, and in a busy
   * restaurant there could be hundreds of them, so they never pop up (the Messages tab lists them,
   * and the tab shows a red count of failures). The first load only records what has already
   * failed; after that, each new failure raises a toast, grouped into one when several fail together.
   */
  async function loadMessageEvents() {
    const channel = callsOn() ? '' : '&channel=SMS';
    const { messages } = await api(`/restaurants/${state.restaurantId}/messages?status=FAILED${channel}`);
    if (!state.finishedBaselineDone) {
      state.knownFinishedMessages = new Set(messages.map((m) => m.id));
      state.finishedBaselineDone = true;
      return;
    }
    const fresh = messages.filter((m) => !state.knownFinishedMessages.has(m.id));
    fresh.forEach((m) => state.knownFinishedMessages.add(m.id));
    if (fresh.length === 0) return;

    const openFailed = () => {
      state.messageFilter = 'FAILED';
      document.querySelector('.tab[data-tab="messages"]').click();
      loadMessages().catch((err) => showError(err.message));
    };
    if (fresh.length === 1) {
      const m = fresh[0];
      const tries = m.attempts > 0 ? ` (${m.attempts} ${m.attempts === 1 ? 'attempt' : 'attempts'})` : '';
      showToast({
        kind: 'error', icon: 'alert', sticky: true, onClick: openFailed,
        title: m.channel === 'VOICE' ? 'Call failed' : 'Text failed',
        message: `${m.guestName || 'Guest'}: ${m.lastError || 'could not be sent'}${tries}`,
      });
      return;
    }
    showToast({
      kind: 'error', icon: 'alert', sticky: true, onClick: openFailed,
      title: `${fresh.length} messages failed`,
      message: `${fresh.slice(0, 3).map((m) => m.guestName || 'Guest').join(', ')}${fresh.length > 3 ? ', …' : ''}. Tap to see them.`,
    });
  }

  function setAlertSound(on, { announce } = {}) {
    state.alertSound = on;
    try { localStorage.setItem(SOUND_KEY, on ? '1' : '0'); } catch { /* ignore */ }
    const button = $('alert-toggle');
    button.textContent = on ? 'Sound: on' : 'Sound: off';
    button.setAttribute('aria-pressed', String(on));
    if (on && announce) playChime(); // also proves it works, and satisfies the browser's "user gesture" rule
  }

  /**
   * CSV of every order on the selected date. Cells that start with = + - @ could be run as
   * formulas by a spreadsheet, and names are typed by callers, so those are prefixed with an
   * apostrophe. Phone numbers (digits, a leading +) are left as they are.
   */
  function csvCell(value) {
    let text = String(value === null || value === undefined ? '' : value);
    if (/^[=+\-@\t\r]/.test(text) && !/^[+\-]?[0-9][0-9 ()-]*$/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }
  function exportOrders() {
    const header = ['Order', 'Placed', 'Name', 'Phone', 'Table', 'Items', 'Total (Rs)', 'Status'];
    const rows = sortOrders(state.orders).map((o) => [
      shortId(o),
      formatDateTime(o.createdAt),
      o.customer.name,
      o.customer.phone,
      o.tables.join(' '),
      o.items.map((i) => `${i.quantity}x ${i.name}`).join('; '),
      (o.totalCents / 100).toFixed(2),
      orderLabel(o.status),
    ]);
    const csv = [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' }));
    const link = el('a', { attrs: { href: url, download: `orders-${state.date}.csv` } });
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function loadCalls() {
    const { sessions } = await api(`/restaurants/${state.restaurantId}/sessions`);
    const rows = sessions.map((s) => {
      const row = el('tr', { className: 'selectable' }, [
        td(formatDateTime(s.startedAt)),
        td(s.customerPhone || 'Unknown caller'),
        td(pill(s.status)),
        td(s.actionCount, 'num'),
      ]);
      if (s.id === state.selectedCallId) row.classList.add('selected');
      row.addEventListener('click', () => selectCall(s.id));
      return row;
    });
    fillTable('calls-body', 'calls-empty', rows);
    $('stat-calls').textContent = sessions.length;
  }

  async function selectCall(sessionId) {
    state.selectedCallId = sessionId;
    document.querySelectorAll('#calls-body tr').forEach((row) => row.classList.remove('selected'));
    await Promise.all([loadCalls(), loadCallDetail()]);
  }

  async function loadCallDetail() {
    if (!state.selectedCallId) return;
    const base = `/restaurants/${state.restaurantId}/sessions/${state.selectedCallId}`;
    const [{ messages }, { actions }] = await Promise.all([api(`${base}/messages`), api(`${base}/ai-actions`)]);

    const transcript = el('div', { className: 'transcript' },
      messages.length
        ? messages.map((m) => el('div', { className: `bubble bubble-${m.role}` }, [
            el('span', { className: 'bubble-role', text: m.role === 'ai' ? 'Servora' : m.role === 'customer' ? 'Caller' : 'System' }),
            document.createTextNode(m.content),
          ]))
        : [el('p', { className: 'muted', text: 'No transcript recorded for this call.' })]
    );

    const actionList = el('ul', { className: 'actions' },
      actions.length
        ? actions.map((a) => el('li', { className: 'action' }, [
            el('div', { className: 'action-head' }, [
              el('span', { text: a.toolName }),
              el('span', {}, [pill(a.status), document.createTextNode(a.durationMs !== null ? ` ${a.durationMs} ms` : '')]),
            ]),
            el('pre', { text: `input:  ${JSON.stringify(a.sanitizedInput)}\nresult: ${JSON.stringify(a.sanitizedResult)}` }),
          ]))
        : [el('li', { className: 'muted', text: 'No AI actions on this call.' })]
    );

    $('call-detail').replaceChildren(
      el('h3', { text: 'Transcript' }), transcript,
      el('h3', { text: 'AI actions' }), actionList
    );
  }

  async function refresh() {
    try {
      await Promise.all([
        loadReservations(),
        loadOrders(),
        aiAgentOn() ? loadCalls() : null,
        aiAgentOn() ? loadCallDetail() : null,
        loadMessages(),
        loadNotices(),
        state.activeTab === 'customers' ? loadCustomers() : null,
        state.activeTab === 'insights' ? loadInsights() : null,
        loadMessageEvents(),
      ]);
      showError('');
    } catch (err) {
      if (err instanceof SessionExpired) return signOut('Your session expired. Please sign in again.');
      showError(err.message);
    }
  }

  function startRefresh() {
    stopRefresh();
    state.timer = setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  }
  function stopRefresh() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  function signOut(message) {
    clearAuth();
    Object.assign(state, {
      token: null, restaurantId: null, restaurant: null, date: null, selectedCallId: null,
      alertDate: null, knownOrderIds: new Set(), freshOrders: new Set(),
      knownFinishedMessages: new Set(), finishedBaselineDone: false,
      customerQuery: '', customerVip: false, selectedCustomerId: null, insightDays: 7,
    });
    $('toasts').replaceChildren();
    document.title = BASE_TITLE;
    showLogin(message);
  }

  // --- events ---
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    $('login-error').textContent = '';
    try {
      const body = await api('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: $('login-email').value.trim(), password: $('login-password').value }),
      });
      if (!body.restaurants || body.restaurants.length === 0) {
        $('login-error').textContent = 'This account is not linked to any restaurant.';
        return;
      }
      state.token = body.token;
      state.restaurantId = body.restaurants[0].restaurantId;
      saveAuth();
      $('login-password').value = '';
      await showApp();
    } catch (err) {
      $('login-error').textContent = err.message;
    }
  });

  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.activeTab = tab.dataset.tab;
      // On a phone the tab bar scrolls sideways; keep the chosen tab in view.
      if (tab.scrollIntoView) tab.scrollIntoView({ block: 'nearest', inline: 'center' });
      if (state.activeTab === 'customers') loadCustomers().catch((err) => showError(err.message));
      if (state.activeTab === 'insights') loadInsights().catch((err) => showError(err.message));
      document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
      document.querySelectorAll('.tab-panel').forEach((panel) => {
        panel.hidden = panel.id !== `tab-${state.activeTab}`;
      });
    });
  });

  function setOrderView(view) {
    state.orderView = view;
    try { sessionStorage.setItem(VIEW_KEY, view); } catch { /* ignore */ }
    renderOrders();
  }
  try {
    const savedView = sessionStorage.getItem(VIEW_KEY);
    if (savedView === 'cards' || savedView === 'table') state.orderView = savedView;
  } catch { /* ignore */ }
  $('view-cards').addEventListener('click', () => setOrderView('cards'));
  $('view-table').addEventListener('click', () => setOrderView('table'));
  $('order-search').addEventListener('input', () => {
    state.orderQuery = $('order-search').value;
    renderOrders();
  });
  $('export-orders').addEventListener('click', exportOrders);
  $('print-day').addEventListener('click', printDaySheet);
  $('resv-view-list').addEventListener('click', () => setReservationView('list'));
  $('resv-view-board').addEventListener('click', () => setReservationView('board'));
  try {
    const savedResvView = sessionStorage.getItem('servora.reservationView');
    if (savedResvView === 'list' || savedResvView === 'board') setReservationView(savedResvView);
  } catch { /* ignore */ }
  document.querySelectorAll('#insight-range .seg').forEach((b) =>
    b.addEventListener('click', () => {
      state.insightDays = Number(b.dataset.days);
      document.querySelectorAll('#insight-range .seg').forEach((o) => {
        o.classList.toggle('active', o === b);
        o.setAttribute('aria-pressed', String(o === b));
      });
      loadInsights().catch((err) => showError(err.message));
    })
  );
  $('global-search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    if (!$('global-search').value.trim()) { searchSeq += 1; return closeSearch(); }
    searchTimer = setTimeout(runSearch, 250);
  });
  $('global-search').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { $('global-search').value = ''; searchSeq += 1; closeSearch(); }
  });
  document.addEventListener('click', (event) => {
    if (!event.target.closest('.global-search')) closeSearch();
  });
  $('customer-search').addEventListener('input', onCustomerSearch);
  $('customer-vip-filter').addEventListener('click', () => {
    state.customerVip = !state.customerVip;
    $('customer-vip-filter').classList.toggle('active', state.customerVip);
    $('customer-vip-filter').setAttribute('aria-pressed', String(state.customerVip));
    loadCustomers().catch((err) => showError(err.message));
  });
  $('notify-form').addEventListener('submit', submitNotice);
  // While typing, warn as soon as the number can't be right (for example 11 digits with no +977),
  // but stay quiet about a number that is just not finished yet.
  $('notify-phone').addEventListener('input', () => {
    const value = $('notify-phone').value;
    const stripped = value.replace(/[\s\-.()]/g, '');
    const tooLong = !stripped.startsWith('+') && !stripped.startsWith('00') && !(stripped.startsWith('977') && stripped.length > 10) && stripped.length > 10;
    showNoticeError(tooLong || /[^\d+\s\-.()]/.test(value) ? phoneProblem(value) : '');
  });
  document.querySelectorAll('#notify-kind .seg').forEach((b) => b.addEventListener('click', () => setNoticeKind(b.dataset.kind)));
  setNoticeKind('DISPATCHED');
  $('alert-toggle').addEventListener('click', () => setAlertSound(!state.alertSound, { announce: true }));
  try { setAlertSound(localStorage.getItem(SOUND_KEY) === '1'); } catch { setAlertSound(false); }
  // After a reload the browser keeps sound locked until the page is touched once.
  document.addEventListener('click', () => { if (state.alertSound && audioContext && audioContext.state === 'suspended') audioContext.resume(); }, { once: true });

  $('date-input').addEventListener('change', () => {
    if ($('date-input').value) {
      state.date = $('date-input').value;
      refresh();
    }
  });
  $('refresh-btn').addEventListener('click', refresh);
  $('logout-btn').addEventListener('click', () => signOut());

  // --- boot ---
  if (loadAuth()) {
    showApp().catch((err) => {
      if (err instanceof SessionExpired) signOut('Your session expired. Please sign in again.');
      else signOut(err.message);
    });
  } else {
    showLogin();
  }

  // Lets a phone offer "Add to Home Screen". The worker caches nothing (see sw.js).
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => { /* optional */ }); });
  }
})();
