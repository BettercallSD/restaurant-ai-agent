# API

Status: Phases 10-14 implemented the routes below, with real authentication/authorization, zod
validation, rate limiting, the AI tool layer, session transcript/end, and AI action log retrieval —
verified against a real Postgres test database via Supertest (`tests/integration/*.test.js`) and
manually against a running server (login, token reuse, cross-tenant and cross-session access
attempts, injection/XSS/mass-assignment payloads, the full agentic check→book→confirm flow, and —
new this phase — confirming live that a raw bearer token never appears in a log line).

Base path: `/api/v1`. All request/response bodies are JSON. Resources are nested under the
restaurant they belong to: `/restaurants/:restaurantId/...`.

## Auth
- `POST /auth/login` — `{ email, password }` → `{ success, token, user, restaurants }`.
  Rate-limited (10/15min). Same `UNAUTHORIZED` error for a wrong password or an unknown email — a
  login attempt never reveals which one.

Protected routes take `Authorization: Bearer <token>` — either a staff JWT from `/auth/login`, or
an AI session token (`aiToken`) from creating a session (see below). See `SECURITY.md` for the
full authorization model.

## Health
- `GET /health` (outside `/api/v1`) — liveness check, no restaurant scope, no auth.
  `{ success: true, status: "ok" }`.

## Restaurant / menu / tables — public, no auth
A restaurant's own info/menu/tables are treated like its public website (`DECISIONS.md`).
- `GET /restaurants/:restaurantId` → `{ success, restaurant: { id, name, phone, address, openingHours, timezone } }`
- `GET /restaurants/:restaurantId/tables` → `{ success, tables: [{ id, label, capacity }] }`
- `GET /restaurants/:restaurantId/menu` (optional `?categoryId=`) →
  `{ success, categories: [{ id, name, items: [{ id, name, description, priceCents, isAvailable }] }] }`

Staff-only writes (`POST .../tables`, `POST .../menu-items`, `PATCH .../menu-items/:id`) and a
dashboard reservation-list view aren't built yet — they're the next thing this auth layer enables,
not blocked on anything further; just not required to demo the agentic core.

## Reservations — requires auth
`Authorization: Bearer <token>` required (staff JWT, with a `restaurant_users` row for this
restaurant; or an AI session token issued for this restaurant). Rate-limited (60/15min on
create/modify/cancel).
- `POST /restaurants/:restaurantId/reservations` — requires `Idempotency-Key` header.
  Body: `{ customer: { phone, name? }, date, time, partySize, specialRequests? }` (zod-validated:
  `date` must be `YYYY-MM-DD`, `time` must be `HH:mm`, `partySize` 1-50).
  → 201 `{ success, reservation: { id, status, date, time, partySize, specialRequests, tables } }`,
  or 409 `RESERVATION_UNAVAILABLE` with an `alternatives` array.
- `GET /restaurants/:restaurantId/reservations?date=YYYY-MM-DD` — **staff only** (an AI session
  token gets 403). Dashboard list, `date` optional:
  `{ success, reservations: [{ id, date, time, partySize, status, specialRequests, customer: { name, phone }, tables: ['T3'] }] }`
- `GET /restaurants/:restaurantId/reservations/:reservationId`
- `PATCH /restaurants/:restaurantId/reservations/:reservationId` — any of `{ date, time, partySize }`
- `POST /restaurants/:restaurantId/reservations/:reservationId/status` — **staff only**. Record
  what happened: `{ status: 'CONFIRMED' | 'COMPLETED' | 'NO_SHOW' }`. `NO_SHOW` is only accepted
  once the booking's start time has passed (409 `RESERVATION_NOT_STARTED`). Same no-op, conflict
  and audit behaviour as the order endpoint; completing or no-showing a booking also retires its
  waiting reminder text (`docs/MESSAGES.md`).
- `POST /restaurants/:restaurantId/reservations/:reservationId/cancel` — idempotent

## Orders — requires auth
Same auth/rate-limit model as reservations.
- `POST /restaurants/:restaurantId/orders` — requires `Idempotency-Key` header.
  Body: `{ customer: { phone, name? }, items: [{ menuItemId, quantity }], reservationId? }`
  (`menuItemId`/`reservationId` must be valid UUIDs; `quantity` 1-20).
  → 201 `{ success, order: { id, status, reservationId, items, subtotalCents, totalCents } }`
- `GET /restaurants/:restaurantId/orders?date=YYYY-MM-DD` — **staff only**. Newest first; `date`
  (optional) is the order's creation day in the restaurant's own timezone:
  `{ success, orders: [{ id, reservationId, status, subtotalCents, totalCents, createdAt, customer: { name, phone }, tables: ['T3'], items: [{ menuItemId, name, quantity, unitPriceCents, lineTotalCents }] }] }`
  (`tables` are the labels of the linked booking's tables, empty when the order has no booking.)
- `GET /restaurants/:restaurantId/orders/:orderId`
- `PATCH /restaurants/:restaurantId/orders/:orderId` — `{ items: [...] }` (full replacement, only while `PENDING`)
- `POST /restaurants/:restaurantId/orders/:orderId/status` — **staff only** (no token 401, AI
  token 403). `{ status: 'CONFIRMED' | 'PREPARING' | 'COMPLETED' }`. The allowed changes depend on
  the restaurant's `order_flow` (returned as `orderFlow` by `GET /restaurants/:id`):
  `FULL` follows `PENDING → CONFIRMED → PREPARING → COMPLETED`; `SIMPLE` (the default) only
  accepts `COMPLETED`, from any active status (`CONFIRMED` / `PREPARING` are rejected). A change
  the flow does not allow is 409 `INVALID_ORDER_TRANSITION`; asking for the status it already has succeeds as a no-op; if someone
  else changed the order a moment earlier it is 409 `ORDER_STATUS_CHANGED`. Each change is written
  to `audit_logs`. Limit: 300 per 15 minutes per IP.
- `POST /restaurants/:restaurantId/orders/:orderId/cancel` — idempotent

## Conversation sessions — creation is public, everything else requires auth
- `POST /restaurants/:restaurantId/sessions` — **no auth required** (it's the credential-issuing
  endpoint — see `DECISIONS.md`). Rate-limited (30/15min). Body: `{ customerPhone?, channel? }` →
  `{ success, session: { id, restaurantId, channel, state, status }, aiToken }`.
- `GET /restaurants/:restaurantId/sessions` — **staff only**. The 50 most recent calls:
  `{ success, sessions: [{ id, customerPhone, channel, state, status, startedAt, endedAt, actionCount }] }`
- `GET /restaurants/:restaurantId/sessions/:sessionId` — requires the `aiToken` this exact session
  was issued (or a staff JWT for this restaurant); a different session's `aiToken` gets 404, not
  this session's data.
- `PATCH /restaurants/:restaurantId/sessions/:sessionId` — `{ state: { ...fields to merge } }`
- `POST /restaurants/:restaurantId/sessions/:sessionId/messages` — `{ role, content }`
- `GET /restaurants/:restaurantId/sessions/:sessionId/messages` — the full transcript in order:
  `{ success, messages: [{ role, content, createdAt }] }`
- `POST /restaurants/:restaurantId/sessions/:sessionId/end` — `{ status? }` (`COMPLETED` by
  default, or `ABANDONED`). Optional — an un-ended session is simply left `ACTIVE`, which is the
  documented default, not a bug; call this only when the telephony layer has a clean hangup signal.
  Ending a session **revokes its `aiToken`**: every later request with it gets 401.
- `GET /restaurants/:restaurantId/sessions/:sessionId/ai-actions` — the dashboard's "AI activity"
  trace: `{ success, actions: [{ id, toolName, status, durationMs, sanitizedInput, sanitizedResult, createdAt }] }`,
  in chronological order. Populated automatically by every `/ai/tools/*` call for this session.

## AI tools — AI session token only (staff JWT rejected with 403)
`POST /api/v1/ai/tools/<tool-name>`, one per tool in `AI_TOOLS.md` (`get-restaurant-info`,
`get-menu`, `check-item-availability`, `check-table-availability`, `find-alternative-times`,
`create-reservation`, `get-reservation`, `modify-reservation`, `cancel-reservation`,
`create-order`, `modify-order`, `cancel-order`, `transfer-to-human`). No `:restaurantId` in the
URL — it comes entirely from the AI session token, so there's no argument anywhere that could
redirect a call to a different restaurant. Rate-limited (300/15min — a single conversation turn
can involve several tool calls). Every call is logged to `ai_actions`, success or failure. See
`AI_TOOLS.md` for each tool's exact input/output shape.

## Messages (drafts) — staff only
- `GET /restaurants/:restaurantId/messages?status=&channel=&date=&manual=` — the outbox: who each text
  (and, for restaurants with confirmation calls on, each call draft) is for and where it stands.
  Nothing is sent or called yet (`docs/MESSAGES.md`). **Staff only** (no token 401, AI token 403).
  `status` is one value or a comma-separated list of `READY|SENDING|SENT|FAILED|SUPERSEDED`
  (for example `READY,SENDING` for "pending"); `channel` is `SMS|VOICE`; `date` filters on the day a
  draft is due; `manual=true` lists only quick notices, `manual=false` only the automatic ones. Pending drafts come first (soonest due), then the rest, most recent first; up to 500.
  → `{ success, messages: [{ id, reservationId, customerId, guestName, toPhone, bookingDate, bookingTime, partySize, kind, channel, language, body, segments, sendAt, status, attempts, providerRef, lastError, sentAt, acknowledgedAt, createdAt, manual, sentVia }] }`
  (`reservationId`, `bookingDate`, `bookingTime` and `partySize` are `null` for a quick notice.)
- `GET /restaurants/:restaurantId/messages/counts?channel=` — staff only. How many drafts are in each
  status, and how many failed ones nobody has looked at yet (the red number on the Messages tab):
  `{ success, counts: { READY, SENDING, SENT, FAILED, SUPERSEDED }, unseenFailed }`.
- `POST /restaurants/:restaurantId/messages/quick` — staff only. Writes a quick notice for a delivery
  customer (sent by hand from the restaurant's own phone; nothing is sent by the server). Body:
  `{ phone, name?, kind: DISPATCHED|DELAYED, minutes (1-240, whole), amount? (whole rupees, DISPATCHED only) }`.
  `phone` is a Nepal mobile (`9841234567`), a landline (`01-4123456`) or a full `+...` number, stored
  as `+977...`. Without a country code it may not exceed 10 digits; with `+977` the rest must be 10
  digits (mobile) or 8 (landline). A bad number is a `400` whose message says what is wrong. → `201 { success, message }` with `manual: true`, `status: READY`, `reservationId: null`.
  Rate-limited like the other staff actions.
- `POST /restaurants/:restaurantId/messages/:messageId/mark-sent` — staff only. `{ via: SMS|WHATSAPP|CALL|OTHER }`.
  Records that staff handed a waiting quick notice off (READY → SENT with `sentAt` and `sentVia`).
  Pressing the same way twice is fine; a different way after it was handed off, or a notice already
  discarded, is `409 MESSAGE_STATUS_CHANGED`. Only quick notices; an automatic message is a 404.
- `POST /restaurants/:restaurantId/messages/:messageId/discard` — staff only. Retires a waiting quick
  notice (READY → SUPERSEDED). Same 404 / 409 rules.
- `POST /restaurants/:restaurantId/messages/acknowledge-failed?channel=` — staff only. Marks every
  failed text not yet seen as seen (the dashboard calls it when someone opens the Failed list), for
  everyone using that restaurant's dashboard. → `{ success, acknowledged }`. A text that fails again
  later is unseen again.

## Staff dashboard (web page)
`GET /dashboard/` serves the staff dashboard (`public/dashboard/`), and `GET /` redirects there.
It's static HTML/JS that signs in with `POST /auth/login` and reads the staff-only list endpoints
above (reservations, orders, message drafts, and AI calls when `aiAgentEnabled` is on). Orders can be viewed as cards or a
table, filtered by status, searched and exported to CSV, with a new-order alert (banner, page-title
count, optional chime); staff move orders and bookings along with
buttons that call the status endpoints. Served with a strict same-origin Content-Security-Policy and `X-Frame-Options: DENY`.

## Not yet built
- `POST`/`PATCH` on tables and menu items (staff-only; the auth mechanism exists, the endpoints
  don't yet)

## Example (as implemented)

```
POST /api/v1/restaurants/dcadba63-.../reservations
Authorization: Bearer eyJhbGciOi...
Idempotency-Key: 3f9c2e1a-...
Content-Type: application/json

{
  "customer": { "name": "Saurav", "phone": "+977..." },
  "date": "2026-10-05",
  "time": "19:00",
  "partySize": 5
}
```

```json
{
  "success": true,
  "reservation": {
    "id": "8571a626-...",
    "status": "CONFIRMED",
    "date": "2026-10-05",
    "time": "19:00:00",
    "partySize": 5,
    "specialRequests": null,
    "tables": [{ "id": "...", "label": "T5", "capacity": 6 }]
  }
}
```
