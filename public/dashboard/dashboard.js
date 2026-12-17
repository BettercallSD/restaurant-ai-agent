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
    if (!state.date) state.date = todayIn(restaurant.timezone);
    $('date-input').value = state.date;
    await refresh();
    startRefresh();
  }

  // --- data ---
  // --- status changes (staff only; the server checks every transition) ---
  async function changeStatus(path, body, button) {
    if (button) button.disabled = true;
    try {
      await api(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined });
      showError('');
    } catch (err) {
      if (err instanceof SessionExpired) return signOut('Your session expired. Please sign in again.');
      showError(err.message);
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
    const active = reservations.filter((r) => r.status !== 'CANCELLED' && r.status !== 'NO_SHOW');
    $('stat-reservations').textContent = active.length;
    $('stat-guests').textContent = active.reduce((sum, r) => sum + r.partySize, 0);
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
  const messagePill = (status) => el('span', { text: MESSAGE_STATUS_LABEL[status] || status, className: `pill pill-${STATUS_TONE[status] || 'neutral'}` });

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
    const [{ counts }, { messages }] = await Promise.all([
      api(`/restaurants/${state.restaurantId}/messages/counts${channel ? `?${channel}` : ''}`),
      api(`/restaurants/${state.restaurantId}/messages?status=${filter.statuses}${channel ? `&${channel}` : ''}`),
    ]);
    renderMessageFilters(counts);
    const rows = messages.map((m) =>
      el('tr', {}, [
        td(el('div', {}, [el('strong', { text: m.guestName || 'Guest' }), el('div', { className: 'muted', text: m.toPhone })])),
        td(`${m.bookingDate} ${formatTime(m.bookingTime)} · ${m.partySize} ${m.partySize === 1 ? 'guest' : 'guests'}`),
        td(`${m.sendAt.slice(0, 10)} ${formatTime(m.sendAt.slice(11))}`),
        ...(callsOn() ? [td(m.channel === 'VOICE' ? 'Call' : 'Text')] : []),
        td(m.kind === 'CONFIRMATION' ? 'Confirmation' : 'Reminder'),
        td(el('div', {}, [messagePill(m.status), ...(m.sentAt ? [el('div', { className: 'muted', text: `Sent ${formatDateTime(m.sentAt)}` })] : [])])),
        td(messageCell(m), 'wrap'),
      ])
    );
    fillTable('messages-body', 'messages-empty', rows);
    $('messages-empty').textContent = state.messageFilter === 'ALL' ? 'No messages yet.' : 'Nothing in this list.';
  }

  // --- orders ---
  const shortId = (id) => `#${id.slice(0, 6).toUpperCase()}`;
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
    const haystack = [o.customer.name, o.customer.phone, shortId(o.id), ...o.items.map((i) => i.name)].join(' ').toLowerCase();
    return haystack.includes(query);
  }

  function orderActions(o) {
    const base = `/restaurants/${state.restaurantId}/orders/${o.id}`;
    const nodes = [];
    const next = nextStep(o.status);
    if (next) nodes.push(actionButton(next.label, 'btn-action', (b) => changeStatus(`${base}/status`, { status: next.to }, b)));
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
      el('div', { className: 'order-head' }, [el('strong', { text: o.customer.name || 'Guest' }), el('span', { text: shortId(o.id), className: 'muted' })]),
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
      td(shortId(o.id)),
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

  function renderAlertBanner() {
    const banner = $('new-order-banner');
    const count = state.freshOrders.size;
    banner.hidden = count === 0;
    document.title = count > 0 ? `(${count}) New order · ${BASE_TITLE}` : BASE_TITLE;
    if (count === 0) return;
    const names = state.orders
      .filter((o) => state.freshOrders.has(o.id))
      .map((o) => o.customer.name || 'Guest')
      .slice(0, 3)
      .join(', ');
    banner.textContent = `${count} new order${count === 1 ? '' : 's'}: ${names}. Tap to view.`;
  }

  function acknowledgeNewOrders() {
    state.freshOrders.clear();
    renderAlertBanner();
    renderOrders();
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
      renderAlertBanner();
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
    renderAlertBanner();
    if (arrivals.length > 0 && state.alertSound) playChime();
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
      shortId(o.id),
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
    Object.assign(state, { token: null, restaurantId: null, restaurant: null, date: null, selectedCallId: null });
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
  $('alert-toggle').addEventListener('click', () => setAlertSound(!state.alertSound, { announce: true }));
  $('new-order-banner').addEventListener('click', () => {
    acknowledgeNewOrders();
    document.querySelector('.tab[data-tab="orders"]').click();
  });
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
})();
